package ui

import (
	"image/color"
	"strings"
	"testing"

	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
)

func TestAllThreeModulesRenderWithoutPanic(t *testing.T) {
	app := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	if !tester.HasText("Photoshop 版") {
		t.Fatal("expected Photoshop Edition brand label in rail")
	}
	if !tester.HasText("Photoshop 插件") {
		t.Fatal("expected Module A header")
	}

	app.ActiveTab.Set("comfy")
	tester.Frame()
	if !tester.HasText("ComfyUI 接入") {
		t.Fatal("expected Module B header")
	}

	app.ActiveTab.Set("models")
	tester.Frame()
	if !tester.HasText("工作流与模型") || !tester.HasText("Krea 2 Turbo") || !tester.HasText("在 ComfyUI 中打开") {
		t.Fatal("expected Module C header, curated official model names, and open-in-ComfyUI action")
	}

	app.ComfyGuideOpen.Set(true)
	tester.Frame()
	if !tester.HasText("ComfyUI 工作流接入指南") || !tester.HasText("复制 AI 指南 (MD)") {
		t.Fatal("expected visual ComfyUI authoring guide dialog with Markdown copy button to render")
	}
	app.ComfyGuideOpen.Set(false)

	app.OnboardingOpen.Set(true)
	tester.Frame()
	if !tester.HasText("痕迹 AI · Photoshop 版") || !tester.HasText("单文件免安装") || !tester.HasText("安装插件") || !tester.HasText("云端或本地") || !tester.HasText("开始安装") {
		t.Fatal("expected first-launch single-file onboarding dialog (Scheme A) to render")
	}
	app.startGuidedStep(1)
	tester.Frame()
	if !tester.HasText("引导 1/3") {
		t.Fatal("expected active step 1 onboarding bar")
	}
	app.startGuidedStep(2)
	tester.Frame()
	if !tester.HasText("引导 2/3") {
		t.Fatal("expected active step 2 onboarding bar")
	}
	app.startGuidedStep(3)
	tester.Frame()
	if !tester.HasText("引导 3/3") {
		t.Fatal("expected active step 3 onboarding bar")
	}
	app.OnboardingStep.Set(0)

	if len(WindowIconPNG()) == 0 {
		t.Fatal("expected rasterized window icon PNG")
	}
}

func TestVectorAssetsSupportedAndMulticolor(t *testing.T) {
	allSVGs := map[string]*mui.SVG{
		"svgBrandMark":         svgBrandMark,
		"svgBrandTile":         svgBrandTile,
		"svgPSTile":            svgPSTile,
		"svgPS":                svgPS,
		"svgComfy":             svgComfy,
		"svgComfyTile":         svgComfyTile,
		"svgModels":            svgModels,
		"svgDownload":          svgDownload,
		"svgCopy":              svgCopy,
		"svgOnboardDualEngine": svgOnboardDualEngine,
		"svgOnboardPortable":   svgOnboardPortable,
	}
	for name, svg := range allSVGs {
		if svg == nil {
			t.Fatalf("%s is nil", name)
		}
		if unsup := svg.Unsupported(); len(unsup) > 0 {
			t.Fatalf("%s uses unsupported SVG features: %v", name, unsup)
		}
	}

	colorTiles := map[string]*mui.SVG{
		"svgBrandTile":         svgBrandTile,
		"svgPSTile":            svgPSTile,
		"svgComfyTile":         svgComfyTile,
		"svgOnboardDualEngine": svgOnboardDualEngine,
		"svgOnboardPortable":   svgOnboardPortable,
	}
	for name, svg := range colorTiles {
		img := svg.Image(64, 64, nil)
		if img == nil {
			t.Fatalf("%s rasterized to nil", name)
		}
		distinct := map[color.RGBA]struct{}{}
		b := img.Bounds()
		for y := b.Min.Y; y < b.Max.Y; y++ {
			for x := b.Min.X; x < b.Max.X; x++ {
				px := img.RGBAAt(x, y)
				if px.A > 200 {
					distinct[color.RGBA{R: px.R / 16, G: px.G / 16, B: px.B / 16, A: 255}] = struct{}{}
				}
			}
		}
		if len(distinct) < 2 {
			t.Fatalf("%s rendered as flat monochrome (%d distinct bucket); multi-color artwork broken", name, len(distinct))
		}
	}

	for _, required := range []string{"HenjiccSuperLoader", "HenjiccResolutionBoard", "HenjiccOutput", "output_mode", "Ctrl+S"} {
		if !strings.Contains(comfyAuthoringMarkdown, required) {
			t.Fatalf("comfyAuthoringMarkdown missing %q", required)
		}
	}
}
