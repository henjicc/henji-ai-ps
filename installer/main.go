package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"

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
	afterUpdate := flag.Bool("after-update", false, "wait briefly for previous installer instance to release mutex")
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

	var lockMu sync.Mutex
	releaseLock, ok := acquireSingleInstanceWithHandoff(ui.AppTitle, *afterUpdate)
	if !ok {
		os.Exit(0)
	}
	releaseCurrentLock := func() {
		lockMu.Lock()
		defer lockMu.Unlock()
		if releaseLock != nil {
			releaseLock()
			releaseLock = nil
		}
	}
	reacquireCurrentLock := func() {
		lockMu.Lock()
		defer lockMu.Unlock()
		if releaseLock == nil {
			if rel, acquired := acquireSingleInstanceWithHandoff(ui.AppTitle, false); acquired {
				releaseLock = rel
			}
		}
	}
	defer releaseCurrentLock()

	devCfg := devsource.Load()
	payload := psdeploy.PayloadSource{
		ZipBytes: embeddedPluginZip(),
	}
	if devCfg.Enabled && devCfg.PluginDistDir != "" {
		payload.DistDir = devCfg.PluginDistDir
	}

	app := ui.NewApp(devCfg, payload, false)
	app.ReleaseSingleInstance = releaseCurrentLock
	app.ReacquireSingleInstance = reacquireCurrentLock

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

func isElevatedPlanPathAllowed(planPath string) bool {
	absPlan, err := filepath.Abs(strings.TrimSpace(planPath))
	if err != nil {
		return false
	}
	if !strings.EqualFold(filepath.Base(absPlan), "plan.json") {
		return false
	}
	if fi, err := os.Lstat(absPlan); err != nil || fi.Mode()&os.ModeSymlink != 0 || fi.IsDir() {
		return false
	}
	parentDir := filepath.Dir(absPlan)
	parentName := strings.ToLower(filepath.Base(parentDir))
	if !strings.HasPrefix(parentName, "henji-ps-uac-") {
		return false
	}
	if pfi, err := os.Lstat(parentDir); err != nil || pfi.Mode()&os.ModeSymlink != 0 || !pfi.IsDir() {
		return false
	}
	// Accept either the elevated account's TempDir OR a standard (non-admin) Windows user's
	// AppData\Local\Temp\henji-ps-uac-*\plan.json so UAC runas under a separate admin account works.
	grandParent := filepath.Dir(parentDir)
	if absTmp, err := filepath.Abs(os.TempDir()); err == nil {
		if strings.EqualFold(filepath.Clean(grandParent), filepath.Clean(absTmp)) {
			return true
		}
	}
	normGP := strings.ToLower(filepath.ToSlash(filepath.Clean(grandParent)))
	return strings.HasSuffix(normGP, "/appdata/local/temp") || strings.HasSuffix(normGP, "/windows/temp")
}

func runElevatedOps(planPath string) int {
	if !isElevatedPlanPathAllowed(planPath) {
		fmt.Fprintf(os.Stderr, "refused elevated plan path outside UAC temp dir\n")
		return 1
	}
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
	if err := psdeploy.ValidatePlanActionPaths(plan); err != nil {
		writeElevatedResult(planPath, nil, fmt.Errorf("安装计划校验失败：%w", err))
		return 1
	}

	// Production security hardening: when running an official `-tags embed_payload` build,
	// NEVER trust caller-supplied `DistDir` or `ZipPath` under UAC elevation — always deploy
	// strictly from our own embedded plugin archive.
	devCfg := devsource.Load()
	embedded := embeddedPluginZip()
	if len(embedded) > 0 && !devCfg.Enabled {
		plan.DistDir = ""
		plan.ZipPath = ""
		f, tmpErr := os.CreateTemp("", "henji-elevated-plugin-*.zip")
		if tmpErr != nil {
			writeElevatedResult(planPath, nil, fmt.Errorf("准备内置插件载荷失败：%w", tmpErr))
			return 1
		}
		tmpZipPath := f.Name()
		defer os.Remove(tmpZipPath)
		if _, werr := f.Write(embedded); werr != nil {
			_ = f.Close()
			writeElevatedResult(planPath, nil, fmt.Errorf("写入内置插件载荷失败：%w", werr))
			return 1
		}
		if cerr := f.Close(); cerr != nil {
			writeElevatedResult(planPath, nil, fmt.Errorf("写入内置插件载荷失败：%w", cerr))
			return 1
		}
		plan.ZipPath = tmpZipPath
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
