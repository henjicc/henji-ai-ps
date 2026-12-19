package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"

	"github.com/egoist/mygo"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/ui"
)

func main() {
	applyOpsPath := flag.String("apply-ps-ops", "", "internal elevated PS deployment plan JSON")
	probePSPath := flag.String("probe-ps", "", "probe a Photoshop path or portable folder and print JSON")
	probeComfyPath := flag.String("probe-comfy", "", "probe a ComfyUI path (or 'auto') and print JSON")
	flag.Parse()

	if *applyOpsPath != "" {
		os.Exit(runElevatedOps(*applyOpsPath))
	}
	if *probePSPath != "" {
		os.Exit(runProbePS(*probePSPath))
	}
	if *probeComfyPath != "" {
		os.Exit(runProbeComfy(*probeComfyPath))
	}

	releaseLock, ok := acquireSingleInstance(ui.AppTitle)
	if !ok {
		os.Exit(0)
	}
	defer releaseLock()

	devCfg := devsource.Load()
	payload := psdeploy.PayloadSource{
		ZipBytes: embeddedPluginZip(),
	}
	if devCfg.Enabled && devCfg.PluginDistDir != "" {
		payload.DistDir = devCfg.PluginDistDir
	}

	app := ui.NewApp(devCfg, payload, false)

	mygo.App.WhenReady(func() {
		win := mygo.NewWindow(mygo.WindowOptions{
			Title:           ui.AppTitle,
			Width:           900,
			Height:          600,
			MinWidth:        820,
			MinHeight:       540,
			BackgroundColor: "#19191F",
			TitleBarStyle:   mygo.TitleBarHidden,
			TitleBarHeight:  48,
			Content:         mui.View(app.View),
		})
		win.SetWindowButtonsTheme(mygo.ThemeDark)
		if iconPNG := ui.WindowIconPNG(); len(iconPNG) > 0 {
			_ = win.SetIcon(iconPNG)
		}
		app.Win = win
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}

func runElevatedOps(planPath string) int {
	raw, err := os.ReadFile(planPath)
	if err != nil {
		writeElevatedResult(planPath, nil, fmt.Errorf("读取安装计划失败：%w", err))
		return 1
	}
	var plan psdeploy.OpPlan
	if err := json.Unmarshal(raw, &plan); err != nil {
		writeElevatedResult(planPath, nil, fmt.Errorf("解析安装计划失败：%w", err))
		return 1
	}
	results, execErr := psdeploy.ExecutePlan(plan)
	writeElevatedResult(planPath, results, execErr)
	if execErr != nil {
		return 1
	}
	return 0
}

func writeElevatedResult(planPath string, results []psdeploy.OpResult, err error) {
	out := struct {
		Results []psdeploy.OpResult `json:"results"`
		Error   string              `json:"error,omitempty"`
	}{Results: results}
	if err != nil {
		out.Error = err.Error()
	}
	raw, _ := json.Marshal(out)
	_ = os.WriteFile(planPath+".result.json", raw, 0o644)
}

func runProbePS(target string) int {
	inst, err := psdetect.AddFromPath(target)
	if err != nil {
		fmt.Fprintf(os.Stderr, "probe failed: %v\n", err)
		return 1
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	_ = enc.Encode(inst)
	return 0
}

func runProbeComfy(target string) int {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if target == "auto" {
		_ = enc.Encode(comfydetect.DiscoverCommon(""))
		return 0
	}
	root, ok := comfydetect.ResolveComfyRoot(target)
	if !ok {
		fmt.Fprintf(os.Stderr, "probe comfy failed: not a ComfyUI directory\n")
		return 1
	}
	_ = enc.Encode(comfydetect.Inspect(root, ""))
	return 0
}
