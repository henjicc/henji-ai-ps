package ui

import (
	"image/color"
	"strings"
	"testing"

	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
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
	tester.Frame()

	if len(WindowIconPNG()) == 0 {
		t.Fatal("expected rasterized window icon PNG")
	}
	if untracked := tester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads: %v", untracked)
	}
}

func TestCoachmarkBubbleTourFourSteps(t *testing.T) {
	app := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	// Seed realistic synthetic instances so Step 1 points at PS card and Step 3 points at node install CTA.
	app.PsInstances.Set([]psdetect.PSInstance{
		{
			ID:         "ps-demo-2026",
			Name:       "Adobe Photoshop 2026",
			Version:    "27.0.0",
			Kind:       "系统安装",
			InstallDir: `C:\Program Files\Adobe\Adobe Photoshop 2026`,
			PluginsDir: `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins`,
			Compatible: true,
			Selected:   true,
		},
	})
	app.SetComfyInstance(&comfydetect.ComfyInstance{
		RootDir: `D:\Demo\ComfyUI`,
		Kind:    "ComfyUI 便携版",
		Version: "0.3.20",
	}, false)

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	// Entry modal (Scheme A) remains intact.
	app.OnboardingOpen.Set(true)
	tester.Frame()
	if !tester.HasText("痕迹 AI · Photoshop 版") || !tester.HasText("单文件免安装") || !tester.HasText("安装插件") || !tester.HasText("云端或本地") || !tester.HasText("开始安装") {
		t.Fatal("expected first-launch single-file onboarding dialog (Scheme A) to render")
	}

	// Step 1: PS card spotlight + bubble below PS card.
	if err := tester.Click("开始安装"); err != nil {
		t.Fatalf("click 开始安装: %v", err)
	}
	tester.Frame()
	if app.ActiveTab.Peek() != "ps" || app.OnboardingStep.Peek() != 1 {
		t.Fatalf("expected step 1 on ps tab, got tab=%s step=%d", app.ActiveTab.Peek(), app.OnboardingStep.Peek())
	}
	if !tester.HasText("1/4") || !tester.HasText(coachmarkCopy(1)) || !tester.HasText("跳过") || !tester.HasText("下一步 ›") {
		t.Fatal("expected step 1 coachmark content")
	}
	psCardRect, ok := tester.Find("Adobe Photoshop 2026")
	if !ok {
		t.Fatal("expected PS instance card text")
	}
	step1Bubble, ok := tester.Find(coachmarkCopy(1))
	if !ok {
		t.Fatal("expected step 1 bubble text rect")
	}
	if step1Bubble.Y <= psCardRect.Y {
		t.Fatalf("expected step 1 bubble below PS card, card=%+v bubble=%+v", psCardRect, step1Bubble)
	}

	// Step 2: bubble moves to bottom-right directly ABOVE "一键安装".
	if err := tester.Click("下一步 ›"); err != nil {
		t.Fatalf("click 下一步 ›: %v", err)
	}
	tester.Frame()
	if app.ActiveTab.Peek() != "ps" || app.OnboardingStep.Peek() != 2 {
		t.Fatalf("expected step 2 on ps tab, got tab=%s step=%d", app.ActiveTab.Peek(), app.OnboardingStep.Peek())
	}
	if !tester.HasText("2/4") || !tester.HasText(coachmarkCopy(2)) || !tester.HasText("仅用云端，完成") || !tester.HasText("去接 ComfyUI ›") {
		t.Fatal("expected step 2 coachmark content")
	}
	installRect, ok := tester.Find("一键安装 (1)")
	if !ok {
		t.Fatal("expected 一键安装 (1) button")
	}
	step2Bubble, ok := tester.Find(coachmarkCopy(2))
	if !ok {
		t.Fatal("expected step 2 bubble text rect")
	}
	if step2Bubble.Y+step2Bubble.H >= installRect.Y {
		t.Fatalf("expected step 2 bubble above 一键安装 button, bubble=%+v btn=%+v", step2Bubble, installRect)
	}
	if step2Bubble.X <= step1Bubble.X+100 {
		t.Fatalf("expected step 2 bubble to shift right toward bottom-right CTA, step1=%+v step2=%+v", step1Bubble, step2Bubble)
	}

	// Step 3: auto-switch to ComfyUI tab, bubble points at 安装节点 button.
	if err := tester.Click("去接 ComfyUI ›"); err != nil {
		t.Fatalf("click 去接 ComfyUI ›: %v", err)
	}
	tester.Frame()
	if app.ActiveTab.Peek() != "comfy" || app.OnboardingStep.Peek() != 3 {
		t.Fatalf("expected step 3 on comfy tab, got tab=%s step=%d", app.ActiveTab.Peek(), app.OnboardingStep.Peek())
	}
	if !tester.HasText("3/4") || !tester.HasText(coachmarkCopy(3)) || !tester.HasText("上一步") || !tester.HasText("下一步 ›") {
		t.Fatal("expected step 3 coachmark content")
	}
	nodeBtnRect, ok := tester.Find("安装节点")
	if !ok {
		t.Fatal("expected 安装节点 button")
	}
	step3Bubble, ok := tester.Find(coachmarkCopy(3))
	if !ok {
		t.Fatal("expected step 3 bubble text rect")
	}
	if step3Bubble.Y <= nodeBtnRect.Y {
		t.Fatalf("expected step 3 bubble below 安装节点 button, btn=%+v bubble=%+v", nodeBtnRect, step3Bubble)
	}

	// Step 4: auto-switch to Models tab, bubble sits above bottom-right "同步到 PS".
	if err := tester.Click("下一步 ›"); err != nil {
		t.Fatalf("click 下一步 › from step 3: %v", err)
	}
	tester.Frame()
	if app.ActiveTab.Peek() != "models" || app.OnboardingStep.Peek() != 4 {
		t.Fatalf("expected step 4 on models tab, got tab=%s step=%d", app.ActiveTab.Peek(), app.OnboardingStep.Peek())
	}
	if !tester.HasText("4/4") || !tester.HasText(coachmarkCopy(4)) || !tester.HasText("上一步") || !tester.HasText("完成引导") {
		t.Fatal("expected step 4 coachmark content")
	}
	syncBtnRect, ok := tester.Find("同步到 PS")
	if !ok {
		t.Fatal("expected 同步到 PS button")
	}
	step4Bubble, ok := tester.Find(coachmarkCopy(4))
	if !ok {
		t.Fatal("expected step 4 bubble text rect")
	}
	if step4Bubble.Y+step4Bubble.H >= syncBtnRect.Y {
		t.Fatalf("expected step 4 bubble above 同步到 PS button, bubble=%+v btn=%+v", step4Bubble, syncBtnRect)
	}

	// Window resize must keep floating bubble safely within window bounds (no clipping).
	tester.Resize(680, 480)
	tester.Frame()
	resizedBubble, ok := tester.Find(coachmarkCopy(4))
	if !ok {
		t.Fatal("expected step 4 bubble visible after resize")
	}
	if resizedBubble.X < 0 || resizedBubble.Y < 0 || resizedBubble.X+resizedBubble.W > 680 || resizedBubble.Y+resizedBubble.H > 480 {
		t.Fatalf("expected resized bubble within 680x480 bounds, got %+v", resizedBubble)
	}
	tester.Resize(900, 600)
	tester.Frame()

	// Modal dialog temporarily pauses coachmark without losing current step.
	app.ComfyGuideOpen.Set(true)
	tester.Frame()
	if tester.HasText(coachmarkCopy(4)) {
		t.Fatal("expected coachmark to pause while modal dialog is open")
	}
	app.ComfyGuideOpen.Set(false)
	tester.Frame()
	if !tester.HasText(coachmarkCopy(4)) {
		t.Fatal("expected coachmark to resume after closing modal dialog")
	}

	// Manual sidebar switching keeps tour step synced.
	if err := tester.Click("Photoshop 插件"); err != nil {
		t.Fatalf("click Photoshop 插件 nav: %v", err)
	}
	tester.Frame()
	if app.OnboardingStep.Peek() != 1 || !tester.HasText(coachmarkCopy(1)) {
		t.Fatalf("expected manual switch to ps tab to sync to step 1, got %d", app.OnboardingStep.Peek())
	}

	// Escape cleanly exits the tour.
	tester.Key(0, mui.KeyEscape)
	tester.Frame()
	if app.OnboardingStep.Peek() != 0 || tester.HasText(coachmarkCopy(1)) {
		t.Fatalf("expected Escape to exit coachmark tour, step=%d", app.OnboardingStep.Peek())
	}

	// Empty states (0 PS instances, nil ComfyUI) also render Step 1 & Step 3 coachmarks safely.
	app.PsInstances.Set(nil)
	app.SetComfyInstance(nil, false)
	app.startGuidedStep(1)
	tester.Frame()
	if !tester.HasText(coachmarkCopy(1)) {
		t.Fatal("expected step 1 coachmark in empty PS state")
	}
	app.startGuidedStep(3)
	tester.Frame()
	if !tester.HasText(coachmarkCopy(3)) {
		t.Fatal("expected step 3 coachmark in empty ComfyUI state")
	}
	app.OnboardingStep.Set(0)
	tester.Frame()

	if untracked := tester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads during coachmark tour: %v", untracked)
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
