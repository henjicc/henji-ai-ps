package ui

import (
	"context"
	"image/color"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	mui "github.com/egoist/mygo/ui"

	installerAssets "github.com/henjicc/henji-ai-ps/installer/assets"
	"github.com/henjicc/henji-ai-ps/installer/internal/appinstall"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/downloader"
	"github.com/henjicc/henji-ai-ps/installer/internal/matcher"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
	"github.com/henjicc/henji-ai-ps/installer/internal/userprefs"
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
	if !tester.HasText("工作流与模型") || !tester.HasText("Qwen Image 2.1 Turbo") || !tester.HasText("Krea 2 Turbo") || !tester.HasText("在 ComfyUI 中打开") {
		t.Fatal("expected Module C header, curated official model names, and open-in-ComfyUI action")
	}

	app.ComfyGuideOpen.Set(true)
	tester.Frame()
	if !tester.HasText("ComfyUI 工作流接入指南") || !tester.HasText("8 套官模") || !tester.HasText("复制 AI 指南 (MD)") {
		t.Fatal("expected visual ComfyUI authoring guide dialog with 8-workflow copy and Markdown copy button to render")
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

	// Entry modal (Scheme A) remains intact with installed-app OTA wording.
	app.OnboardingOpen.Set(true)
	tester.Frame()
	if !tester.HasText("痕迹 AI · Photoshop 版") || !tester.HasText("安装插件") || !tester.HasText("云端或本地") || !tester.HasText("一键自动更新") || !tester.HasText("原地升级 · 插件管理") || !tester.HasText("开始安装") {
		t.Fatal("expected first-launch onboarding dialog (Scheme A) with updated OTA tile copy to render")
	}
	if tester.HasText("单文件免安装") || tester.HasText("单文件管理") {
		t.Fatal("obsolete single-file wording should no longer appear in onboarding dialog")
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
		"svgInfo":              svgInfo,
		"svgCopy":              svgCopy,
		"svgCheckCircle":       svgCheckCircle,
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

	psNavRaw, err := installerAssets.FS.ReadFile("ps-nav.svg")
	if err != nil {
		t.Fatalf("read embedded ps-nav.svg: %v", err)
	}
	psNavStr := string(psNavRaw)
	if !strings.Contains(psNavStr, "#001E36") || !strings.Contains(psNavStr, "#31A8FF") {
		t.Fatalf("expected ps-nav.svg to use modern PS palette (#001E36 / #31A8FF), got: %s", psNavStr)
	}
	if strings.Contains(psNavStr, "currentColor") {
		t.Fatalf("expected ps-nav.svg not to fall back to monochrome currentColor: %s", psNavStr)
	}

	colorTiles := map[string]*mui.SVG{
		"svgBrandTile":         svgBrandTile,
		"svgPSTile":            svgPSTile,
		"svgPS":                svgPS,
		"svgComfyTile":         svgComfyTile,
		"svgCheckCircle":       svgCheckCircle,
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

func makeSyntheticPSDir(t *testing.T, base, folderName string) string {
	t.Helper()
	dir := filepath.Join(base, folderName)
	if err := os.MkdirAll(filepath.Join(dir, "Plug-ins"), 0o755); err != nil {
		t.Fatalf("mkdir synthetic PS dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "Photoshop.exe"), []byte("fake-ps-binary"), 0o644); err != nil {
		t.Fatalf("write synthetic Photoshop.exe: %v", err)
	}
	return dir
}

func writeSyntheticPSPluginManifest(t *testing.T, psDir, version string) {
	t.Helper()
	pluginDir := filepath.Join(psDir, "Plug-ins", psdetect.PluginFolderName)
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatalf("mkdir synthetic plugin dir: %v", err)
	}
	body := `{"id":"` + psdetect.PluginID + `","version":"` + version + `"}`
	if err := os.WriteFile(filepath.Join(pluginDir, "manifest.json"), []byte(body), 0o644); err != nil {
		t.Fatalf("write synthetic plugin manifest: %v", err)
	}
}

func TestRefreshPSPreservesCustomDirSelectionAndInstalledState(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)

	psDir := makeSyntheticPSDir(t, tmp, "Adobe Photoshop 2026")
	psDir2 := makeSyntheticPSDir(t, tmp, "Adobe Photoshop 2025")

	app := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	app.NoPrefs = false
	app.discoverPS = func() []psdetect.PSInstance { return nil }
	app.inspectPreflight = func() psdetect.PreflightEnv { return psdetect.PreflightEnv{WebView2Available: true} }

	inst1, err := psdetect.AddFromPath(psDir)
	if err != nil {
		t.Fatalf("AddFromPath(psDir) failed: %v", err)
	}
	inst2, err := psdetect.AddFromPath(psDir2)
	if err != nil {
		t.Fatalf("AddFromPath(psDir2) failed: %v", err)
	}
	app.upsertPSInstance(inst1)
	app.upsertPSInstance(inst2)
	app.setPSSelected(inst2.ID, false)

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()
	tester.Frame()

	if tester.HasText("未检测到 Photoshop") {
		t.Fatal("expected manually added portable Photoshop cards to render")
	}

	// Simulate successful install to psDir followed by RefreshPS (just like runPSInstall does).
	writeSyntheticPSPluginManifest(t, psDir, "1.0.1")
	app.RefreshPS()
	app.PsInstallDone.Set(true)
	tester.Frame()

	got := app.PsInstances.Peek()
	if len(got) != 2 {
		t.Fatalf("expected 2 custom PS instances preserved after RefreshPS, got %d: %+v", len(got), got)
	}
	if tester.HasText("未检测到 Photoshop") {
		t.Fatal("UI regressed to empty state '未检测到 Photoshop' after install + RefreshPS")
	}
	if !tester.HasText("已装 v1.0.1") || !tester.HasText("卸载") {
		t.Fatal("expected card to update in place with '已装 v1.0.1' and '卸载' button")
	}

	var found1, found2 *psdetect.PSInstance
	for i := range got {
		if samePathFold(got[i].InstallDir, psDir) {
			found1 = &got[i]
		} else if samePathFold(got[i].InstallDir, psDir2) {
			found2 = &got[i]
		}
	}
	if found1 == nil || found1.Selected || found1.InstalledVersion != "1.0.1" {
		t.Fatalf("expected up-to-date psDir card unchecked with InstalledVersion=1.0.1, got %+v", found1)
	}
	if found2 == nil || found2.Selected || found2.InstalledVersion != "" {
		t.Fatalf("expected psDir2 card kept unchecked with empty InstalledVersion, got %+v", found2)
	}

	// Simulate uninstall: plugin manifest removed, RefreshPS must keep the card in place
	// and restore default selection now that it needs installation again.
	if err := os.RemoveAll(filepath.Join(psDir, "Plug-ins", psdetect.PluginFolderName)); err != nil {
		t.Fatalf("remove plugin folder: %v", err)
	}
	app.PsInstallDone.Set(false)
	app.RefreshPS()
	tester.Frame()

	got = app.PsInstances.Peek()
	if len(got) != 2 {
		t.Fatalf("expected custom PS cards preserved after uninstall RefreshPS, got %d", len(got))
	}
	if tester.HasText("已装 v1.0.1") || tester.HasText("未检测到 Photoshop") {
		t.Fatal("expected card to remain visible without installed version badge after uninstall")
	}
	for _, item := range got {
		if samePathFold(item.InstallDir, psDir) && !item.Selected {
			t.Fatalf("expected uninstalled psDir card to default-select again, got %+v", item)
		}
	}

	// Deduplication: if system scan also reports psDir, RefreshPS must not produce duplicates.
	app.discoverPS = func() []psdetect.PSInstance {
		dup, derr := psdetect.AddFromPath(psDir)
		if derr != nil {
			t.Fatalf("AddFromPath dup: %v", derr)
		}
		return []psdetect.PSInstance{dup}
	}
	app.RefreshPS()
	if len(app.PsInstances.Peek()) != 2 {
		t.Fatalf("expected deduplicated 2 PS instances when discoverPS overlaps custom dir, got %d", len(app.PsInstances.Peek()))
	}

	// Simulated restart: fresh App loads persisted CustomPSDirs and recovers both portable dirs.
	app.discoverPS = func() []psdetect.PSInstance { return nil }
	restarted := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	restarted.Prefs = userprefs.Load()
	restarted.customPSDirs = restarted.Prefs.CustomPSDirsCopy()
	restarted.discoverPS = func() []psdetect.PSInstance { return nil }
	restarted.inspectPreflight = func() psdetect.PreflightEnv { return psdetect.PreflightEnv{WebView2Available: true} }
	restarted.RefreshPS()
	if len(restarted.PsInstances.Peek()) != 2 {
		t.Fatalf("expected restarted app to recover 2 persisted custom PS dirs, got %d", len(restarted.PsInstances.Peek()))
	}

	// If a custom directory is genuinely removed from disk, RefreshPS skips it cleanly.
	if err := os.RemoveAll(psDir2); err != nil {
		t.Fatalf("remove psDir2: %v", err)
	}
	restarted.RefreshPS()
	if len(restarted.PsInstances.Peek()) != 1 || !samePathFold(restarted.PsInstances.Peek()[0].InstallDir, psDir) {
		t.Fatalf("expected only existing custom PS dir to remain, got %+v", restarted.PsInstances.Peek())
	}
	if untracked := tester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads in PS refresh test: %v", untracked)
	}
}

func TestComfyInPlaceRefreshAndRestartRecovery(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)

	comfyRoot := filepath.Join(tmp, "CustomComfy")
	for _, sub := range []string{"custom_nodes", "models"} {
		if err := os.MkdirAll(filepath.Join(comfyRoot, sub), 0o755); err != nil {
			t.Fatalf("mkdir comfy sub %s: %v", sub, err)
		}
	}
	if err := os.WriteFile(filepath.Join(comfyRoot, "main.py"), []byte("# synthetic comfy\n"), 0o644); err != nil {
		t.Fatalf("write main.py: %v", err)
	}
	if err := os.WriteFile(filepath.Join(comfyRoot, "comfyui_version.py"), []byte("__version__ = \"0.49.0\"\n"), 0o644); err != nil {
		t.Fatalf("write comfyui_version.py: %v", err)
	}

	// Local mock endpoint avoids waiting on real network timeouts and verifies custom endpoint retention.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/system_stats" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"system":{"comfyui_version":"0.49.0"}}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	app := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	app.NoPrefs = false
	app.discoverComfy = func(string) []comfydetect.ComfyInstance { return nil }
	app.Prefs.SetEndpointFor(comfyRoot, srv.URL)
	app.refreshComfyRoot(comfyRoot, srv.URL, "", true)
	app.ActiveTab.Set("comfy")

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()
	tester.Frame()

	if tester.HasText("未检测到 ComfyUI") {
		t.Fatal("expected connected custom ComfyUI view, got empty state")
	}
	if !tester.HasText("安装节点") {
		t.Fatal("expected initial '安装节点' CTA before node deployment")
	}

	// Simulate ComfyUI-Henjicc node installation + in-place refresh.
	nodeDir := filepath.Join(comfyRoot, "custom_nodes", comfydetect.HenjiccNodeDirName)
	if err := os.MkdirAll(nodeDir, 0o755); err != nil {
		t.Fatalf("mkdir nodeDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nodeDir, "pyproject.toml"), []byte("[project]\nversion = \"2.1.0\"\n"), 0o644); err != nil {
		t.Fatalf("write pyproject.toml: %v", err)
	}

	refreshed := app.RefreshComfy()
	tester.Frame()
	if refreshed == nil || !samePathFold(refreshed.RootDir, comfyRoot) {
		t.Fatalf("expected RefreshComfy to keep custom root %q, got %+v", comfyRoot, refreshed)
	}
	if !refreshed.HenjiccInstalled || refreshed.HenjiccVersion != "2.1.0" {
		t.Fatalf("expected HenjiccInstalled=true v2.1.0 after RefreshComfy, got %+v", refreshed)
	}
	if refreshed.Endpoint != srv.URL {
		t.Fatalf("expected saved custom endpoint %q preserved after RefreshComfy, got %q", srv.URL, refreshed.Endpoint)
	}
	if tester.HasText("未检测到 ComfyUI") || !tester.HasText("v2.1.0") || !tester.HasText("更新节点") {
		t.Fatal("expected ComfyUI card to update in place to v2.1.0 and '更新节点'")
	}

	// Calling AutoDetectComfy while already connected must keep current ComfyInstance in place.
	app.AutoDetectComfy()
	if cur := app.ComfyInstance.Peek(); cur == nil || !samePathFold(cur.RootDir, comfyRoot) {
		t.Fatalf("expected AutoDetectComfy not to clear connected ComfyInstance, got %+v", cur)
	}

	// Simulated restart: fresh App loads Prefs.ComfyRoot and restores custom ComfyUI cleanly.
	restarted := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	restarted.Prefs = userprefs.Load()
	restarted.discoverComfy = func(string) []comfydetect.ComfyInstance { return nil }
	restarted.AutoDetectComfy()

	recovered := restarted.ComfyInstance.Peek()
	if recovered == nil || !samePathFold(recovered.RootDir, comfyRoot) {
		t.Fatalf("expected restarted app to recover ComfyRoot %q from prefs, got %+v", comfyRoot, recovered)
	}
	if !recovered.HenjiccInstalled || recovered.HenjiccVersion != "2.1.0" || recovered.Endpoint != srv.URL {
		t.Fatalf("expected recovered ComfyUI state with node v2.1.0 and endpoint %q, got %+v", srv.URL, recovered)
	}
	if untracked := tester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads in ComfyUI refresh test: %v", untracked)
	}
}

func TestBuildRestartNoticeAll16Combinations(t *testing.T) {
	type tc struct {
		psUpdated    bool
		psRunning    bool
		comfyUpdated bool
		comfyRunning bool
		want         string
		forbidSubstr string
	}

	cases := []tc{
		// Neither updated (4 combinations) -> always empty
		{false, false, false, false, "", ""},
		{false, false, false, true, "", ""},
		{false, true, false, false, "", ""},
		{false, true, false, true, "", ""},

		// Only PS updated (4 combinations) -> NEVER mention ComfyUI
		{true, true, false, false, "PS 插件已更新，请重启 Photoshop 使新版生效（增效工具 → 痕迹AI）", "ComfyUI"},
		{true, true, false, true, "PS 插件已更新，请重启 Photoshop 使新版生效（增效工具 → 痕迹AI）", "ComfyUI"},
		{true, false, false, false, "PS 插件已就绪，启动 Photoshop 即可使用（增效工具 → 痕迹AI）", "ComfyUI"},
		{true, false, false, true, "PS 插件已就绪，启动 Photoshop 即可使用（增效工具 → 痕迹AI）", "ComfyUI"},

		// Only ComfyUI updated (4 combinations) -> NEVER mention Photoshop
		{false, false, true, true, "ComfyUI-Henjicc 节点已更新，请重启 ComfyUI 使新版生效", "Photoshop"},
		{false, true, true, true, "ComfyUI-Henjicc 节点已更新，请重启 ComfyUI 使新版生效", "Photoshop"},
		{false, false, true, false, "ComfyUI-Henjicc 节点已部署，启动 ComfyUI 即可生效", "Photoshop"},
		{false, true, true, false, "ComfyUI-Henjicc 节点已部署，启动 ComfyUI 即可生效", "Photoshop"},

		// Both updated (4 combinations) -> precise restart vs launch per component
		{true, true, true, true, "PS 插件与 ComfyUI-Henjicc 节点已更新，请分别重启 Photoshop 与 ComfyUI 使新版生效", ""},
		{true, true, true, false, "PS 插件与 ComfyUI-Henjicc 节点已更新，请重启 Photoshop，启动 ComfyUI 即可生效", ""},
		{true, false, true, true, "PS 插件与 ComfyUI-Henjicc 节点已更新，请重启 ComfyUI，启动 Photoshop 即可生效", ""},
		{true, false, true, false, "PS 插件与 ComfyUI-Henjicc 节点已就绪，启动 Photoshop 与 ComfyUI 即可使用", ""},
	}

	if len(cases) != 16 {
		t.Fatalf("expected all 16 boolean combinations, got %d", len(cases))
	}
	for _, c := range cases {
		got := BuildRestartNotice(c.psUpdated, c.psRunning, c.comfyUpdated, c.comfyRunning)
		if got != c.want {
			t.Fatalf("BuildRestartNotice(ps=%v/%v, comfy=%v/%v) = %q, want %q",
				c.psUpdated, c.psRunning, c.comfyUpdated, c.comfyRunning, got, c.want)
		}
		if c.forbidSubstr != "" && strings.Contains(got, c.forbidSubstr) {
			t.Fatalf("BuildRestartNotice(ps=%v/%v, comfy=%v/%v) = %q must not mention %q",
				c.psUpdated, c.psRunning, c.comfyUpdated, c.comfyRunning, got, c.forbidSubstr)
		}
	}
}

func TestSetupWizardAndUninstallViews(t *testing.T) {
	// 1. Fresh install wizard (520x380)
	fresh := NewSetupApp(SetupAppOptions{
		AppVersion: "0.2.0",
		DefaultDir: `C:\Users\Demo\AppData\Local\HenjiAI-PS`,
		OnExit:     func() {},
	})
	freshTester := mui.NewTester(fresh.View, 520, 380)
	defer freshTester.Close()
	if !freshTester.HasText("安装痕迹 AI · Photoshop 版") || !freshTester.HasText("立即安装") || !freshTester.HasText("浏览…") || !freshTester.HasText("桌面快捷方式") || !freshTester.HasText("开始菜单快捷方式") {
		t.Fatal("expected fresh setup wizard controls to render")
	}
	if !fresh.CreateDesktop.Peek() || !fresh.CreateStartMenu.Peek() {
		t.Fatal("expected both shortcuts checked by default on fresh install")
	}
	// Attempting to install into drive root surfaces guard error cleanly without calling OnInstall.
	fresh.InstallDir.Set(`C:\`)
	freshTester.Frame()
	if err := freshTester.Click("立即安装"); err != nil {
		t.Fatalf("click 立即安装: %v", err)
	}
	freshTester.Frame()
	if !strings.Contains(fresh.ErrorMsg.Peek(), "根目录") {
		t.Fatalf("expected drive root rejection error, got %q", fresh.ErrorMsg.Peek())
	}
	if untracked := freshTester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads in fresh setup wizard: %v", untracked)
	}

	// 2. Overwrite upgrade wizard inherits existing shortcut flags and shows vOld -> vNew
	hasDesk, hasStart := false, true
	upgrade := NewSetupApp(SetupAppOptions{
		AppVersion: "0.2.0",
		ExistingRecord: &appinstall.InstallRecord{
			InstallLocation: `D:\Apps\HenjiAI-PS`,
			DisplayVersion:  "0.1.0",
		},
		HasDesktopLnk:   &hasDesk,
		HasStartMenuLnk: &hasStart,
		OnExit:          func() {},
	})
	upgradeTester := mui.NewTester(upgrade.View, 520, 380)
	defer upgradeTester.Close()
	if !upgradeTester.HasText("升级痕迹 AI · Photoshop 版 · v0.1.0 → v0.2.0") || !upgradeTester.HasText("立即升级") {
		t.Fatal("expected upgrade wizard heading and CTA")
	}
	if upgrade.CreateDesktop.Peek() != false || upgrade.CreateStartMenu.Peek() != true {
		t.Fatalf("expected upgrade wizard to mirror existing shortcut state, got desk=%v start=%v",
			upgrade.CreateDesktop.Peek(), upgrade.CreateStartMenu.Peek())
	}
	if untracked := upgradeTester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads in upgrade wizard: %v", untracked)
	}

	// 3. Same-version repair wizard
	repair := NewSetupApp(SetupAppOptions{
		AppVersion: "0.2.0",
		ExistingRecord: &appinstall.InstallRecord{
			InstallLocation: `D:\Apps\HenjiAI-PS`,
			DisplayVersion:  "0.2.0",
		},
		HasDesktopLnk:   &hasStart,
		HasStartMenuLnk: &hasStart,
		OnExit:          func() {},
	})
	repairTester := mui.NewTester(repair.View, 520, 380)
	defer repairTester.Close()
	if !repairTester.HasText("修复安装") || !repairTester.HasText("立即修复") {
		t.Fatal("expected same-version repair wizard heading and CTA")
	}
	if untracked := repairTester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads in repair wizard: %v", untracked)
	}

	// 4. Uninstall confirmation window (460x280)
	uninst := NewUninstallApp(UninstallAppOptions{
		AppVersion: "0.2.0",
		OnExit:     func() {},
	})
	uninstTester := mui.NewTester(uninst.View, 460, 280)
	defer uninstTester.Close()
	if !uninstTester.HasText("仅移除本工具，保留 Photoshop 插件、ComfyUI 节点与模型权重") ||
		!uninstTester.HasText("同时清除本地偏好设置") ||
		!uninstTester.HasText("取消") ||
		!uninstTester.HasText("卸载") {
		t.Fatal("expected uninstall confirmation copy and controls")
	}
	if uninst.RemovePrefs.Peek() {
		t.Fatal("expected RemovePrefs checkbox to default to unchecked")
	}
	if untracked := uninstTester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads in uninstall view: %v", untracked)
	}
}

func TestPostUpdateBannerAndOutdatedComponentControls(t *testing.T) {
	origVer := AppVersion
	AppVersion = "0.2.0"
	defer func() { AppVersion = origVer }()

	app := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	app.SetPostUpdateState("0.1.0")
	app.PsInstances.Set([]psdetect.PSInstance{
		{
			ID:               "ps-2026",
			Name:             "Adobe Photoshop 2026",
			Version:          "27.0.0",
			Kind:             "系统安装",
			InstallDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026`,
			PluginsDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins`,
			InstalledVersion: "0.1.0",
			Compatible:       true,
			Selected:         true,
		},
	})
	app.SetComfyInstance(&comfydetect.ComfyInstance{
		RootDir:          `D:\Demo\ComfyUI`,
		Kind:             "ComfyUI 便携版",
		HenjiccInstalled: true,
		HenjiccVersion:   "0.2.0",
	}, false)

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	// Case 1: Only PS plugin is outdated -> shows PS shortcut button, NEVER shows ComfyUI button.
	if !tester.HasText("已更新至 v0.2.0") || !tester.HasText("更新 PS 插件") {
		t.Fatal("expected post-update banner with PS plugin update shortcut")
	}
	if tester.HasText("更新 ComfyUI 节点") {
		t.Fatal("must NOT show ComfyUI node update button when ComfyUI node is up to date")
	}
	if !tester.HasText("可更新至 v0.2.0") || !tester.HasText("一键更新 (1)") {
		t.Fatal("expected PS card badge '可更新至 v0.2.0' and primary CTA '一键更新 (1)'")
	}

	// Case 2: PS updated to 0.2.0, ComfyUI node has update -> ONLY ComfyUI shortcut button shown.
	app.PsInstances.Set([]psdetect.PSInstance{
		{
			ID:               "ps-2026",
			Name:             "Adobe Photoshop 2026",
			Version:          "27.0.0",
			Kind:             "系统安装",
			InstallDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026`,
			PluginsDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins`,
			InstalledVersion: "0.2.0",
			Compatible:       true,
			Selected:         true,
		},
	})
	app.NodeUpdate.Set(&updater.CheckResult{
		CurrentVersion: "0.1.0",
		LatestVersion:  "0.2.0",
		HasUpdate:      true,
	})
	tester.Frame()
	if tester.HasText("更新 PS 插件") {
		t.Fatal("must NOT show PS plugin update button once PS plugin is current")
	}
	if !tester.HasText("更新 ComfyUI 节点") {
		t.Fatal("expected ComfyUI node update shortcut button when node update is available")
	}

	// Clicking ComfyUI shortcut switches tab to comfy and renders ComfyUI restart notice cleanly.
	if err := tester.Click("更新 ComfyUI 节点"); err != nil {
		t.Fatalf("click 更新 ComfyUI 节点: %v", err)
	}
	app.ComfyRestartNotice.Set(BuildRestartNotice(false, false, true, true))
	tester.Frame()
	if app.ActiveTab.Peek() != "comfy" {
		t.Fatalf("expected active tab comfy, got %s", app.ActiveTab.Peek())
	}
	if !tester.HasText("ComfyUI-Henjicc 节点已更新，请重启 ComfyUI 使新版生效") {
		t.Fatal("expected ComfyUI restart notice bar to render on ComfyUI page")
	}

	// Dismissing post-update banner hides it.
	if err := tester.Click("×"); err != nil {
		t.Fatalf("click banner close ×: %v", err)
	}
	tester.Frame()
	if tester.HasText("已更新至 v0.2.0") {
		t.Fatal("expected post-update banner to dismiss on × click")
	}
	if untracked := tester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads in post-update banner test: %v", untracked)
	}
}

func waitUntilPSIdle(t *testing.T, tester *mui.Tester, app *App) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tester.Frame()
		if !app.PsBusy.Peek() {
			tester.Frame()
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("timed out waiting for PS async operation to finish")
}

func TestPSCardActionsFooterVisibilityAndMixedCTA(t *testing.T) {
	origVer := AppVersion
	AppVersion = "0.2.0"
	defer func() { AppVersion = origVer }()

	app := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	app.inspectPreflight = func() psdetect.PreflightEnv { return psdetect.PreflightEnv{WebView2Available: true} }

	// 1. All compatible PS instances are already up to date -> default unchecked & NO footer primary CTA.
	app.discoverPS = func() []psdetect.PSInstance {
		return []psdetect.PSInstance{
			{
				ID:               "ps-2026",
				Name:             "Adobe Photoshop 2026",
				Version:          "27.0.0",
				Kind:             "系统安装",
				InstallDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026`,
				PluginsDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins`,
				InstalledVersion: "0.2.0",
				Compatible:       true,
				Selected:         true, // Simulates psdetect default; RefreshPS must clear it.
			},
		}
	}
	app.RefreshPS()

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	if insts := app.PsInstances.Peek(); len(insts) != 1 || insts[0].Selected {
		t.Fatalf("expected up-to-date PS to default to Selected=false, got %+v", insts)
	}
	if tester.HasText("一键安装") || tester.HasText("一键更新") || tester.HasText("安装与更新") {
		t.Fatalf("must hide footer primary CTA when all PS instances are up to date, texts=%v", tester.Texts())
	}
	if !tester.HasText("已全部安装最新版本") || !tester.HasText("已装 v0.2.0") || !tester.HasExactText("卸载") {
		t.Fatalf("expected up-to-date status copy and card uninstall button, texts=%v", tester.Texts())
	}
	if tester.HasExactText("安装") || tester.HasExactText("更新") {
		t.Fatalf("up-to-date card must not render 安装/更新 buttons, texts=%v", tester.Texts())
	}

	// 2. Outdated PS instance -> card displays "已装 v0.1.0 · 可更新至 v0.2.0", side-by-side "更新" + "卸载",
	// and footer shows "一键更新 (1)".
	var mu sync.Mutex
	var recorded []psdeploy.OpPlan
	app.executePSPlan = func(plan psdeploy.OpPlan, _ psdeploy.PayloadSource, _ bool) ([]psdeploy.OpResult, error) {
		mu.Lock()
		recorded = append(recorded, plan)
		mu.Unlock()
		return nil, nil
	}
	app.discoverPS = func() []psdetect.PSInstance {
		return []psdetect.PSInstance{
			{
				ID:               "ps-2026",
				Name:             "Adobe Photoshop 2026",
				Version:          "27.0.0",
				Kind:             "系统安装",
				InstallDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026`,
				PluginsDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins`,
				InstalledVersion: "0.1.0",
				Compatible:       true,
				Selected:         true,
			},
		}
	}
	app.RefreshPS()
	tester.Frame()

	if !tester.HasText("已装 v0.1.0 · 可更新至 v0.2.0") {
		t.Fatalf("expected combined outdated version status copy, texts=%v", tester.Texts())
	}
	if !tester.HasExactText("一键更新 (1)") {
		t.Fatalf("expected footer primary CTA '一键更新 (1)', texts=%v", tester.Texts())
	}
	updateRect, ok := tester.Find("更新")
	if !ok {
		t.Fatal("expected card-level '更新' button for outdated PS")
	}
	uninstallRect, ok := tester.Find("卸载")
	if !ok {
		t.Fatal("expected card-level '卸载' button next to '更新'")
	}
	if updateRect.X+updateRect.W >= uninstallRect.X {
		t.Fatalf("expected '更新' placed immediately left of '卸载' with visible gap, update=%+v uninstall=%+v", updateRect, uninstallRect)
	}

	// Clicking card-level "更新" triggers install plan for this PS instance directly.
	if err := tester.Click("更新"); err != nil {
		t.Fatalf("click card 更新: %v", err)
	}
	waitUntilPSIdle(t, tester, app)
	mu.Lock()
	if len(recorded) != 1 || len(recorded[0].Actions) != 1 || recorded[0].Actions[0].Kind != "install" {
		mu.Unlock()
		t.Fatalf("expected single install action from card 更新 click, got %+v", recorded)
	}
	mu.Unlock()

	// 3. Mixed selection (1 uninstalled + 1 outdated) -> footer shows "安装与更新 (2)";
	// unchecking all hides footer primary button cleanly.
	app.PsInstances.Set([]psdetect.PSInstance{
		{
			ID:               "ps-2026",
			Name:             "Adobe Photoshop 2026",
			Version:          "27.0.0",
			Kind:             "系统安装",
			InstallDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026`,
			PluginsDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins`,
			InstalledVersion: "0.1.0",
			Compatible:       true,
			Selected:         true,
		},
		{
			ID:         "ps-2025",
			Name:       "Adobe Photoshop 2025",
			Version:    "26.4.0",
			Kind:       "系统安装",
			InstallDir: `C:\Program Files\Adobe\Adobe Photoshop 2025`,
			PluginsDir: `C:\Program Files\Adobe\Adobe Photoshop 2025\Plug-ins`,
			Compatible: true,
			Selected:   true,
		},
	})
	tester.Frame()
	if !tester.HasExactText("安装与更新 (2)") || !tester.HasExactText("安装") || !tester.HasExactText("更新") {
		t.Fatalf("expected mixed CTA '安装与更新 (2)' and per-card buttons, texts=%v", tester.Texts())
	}

	app.setPSSelected("ps-2026", false)
	app.setPSSelected("ps-2025", false)
	tester.Frame()
	if tester.HasText("一键安装") || tester.HasText("一键更新") || tester.HasText("安装与更新") {
		t.Fatalf("expected footer primary button hidden when user unchecks all items, texts=%v", tester.Texts())
	}
	if !tester.HasText("勾选需要安装或更新的版本") {
		t.Fatalf("expected concise selection prompt when nothing is checked, texts=%v", tester.Texts())
	}

	if untracked := tester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads: %v", untracked)
	}
}

func TestPSUninstallTwoStepConfirmation(t *testing.T) {
	origVer := AppVersion
	AppVersion = "0.2.0"
	defer func() { AppVersion = origVer }()

	var mu sync.Mutex
	var plans []psdeploy.OpPlan

	app := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	app.inspectPreflight = func() psdetect.PreflightEnv { return psdetect.PreflightEnv{WebView2Available: true} }
	app.discoverPS = func() []psdetect.PSInstance {
		return []psdetect.PSInstance{
			{
				ID:               "ps-2026",
				Name:             "Adobe Photoshop 2026",
				Version:          "27.0.0",
				Kind:             "系统安装",
				InstallDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026`,
				PluginsDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins`,
				InstalledVersion: "0.2.0",
				Running:          true,
				Compatible:       true,
			},
		}
	}
	app.executePSPlan = func(plan psdeploy.OpPlan, _ psdeploy.PayloadSource, _ bool) ([]psdeploy.OpResult, error) {
		mu.Lock()
		plans = append(plans, plan)
		mu.Unlock()
		return nil, nil
	}
	app.RefreshPS()

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	// Clicking "卸载" opens confirmation dialog and MUST NOT run uninstall yet.
	if err := tester.Click("卸载"); err != nil {
		t.Fatalf("click 卸载: %v", err)
	}
	tester.Frame()
	if !app.UninstallOpen.Peek() {
		t.Fatal("expected uninstall confirmation dialog to open")
	}
	if !tester.HasText("卸载 Photoshop 插件") ||
		!tester.HasText("将从「Adobe Photoshop 2026」移除痕迹 AI 插件。") ||
		!tester.HasText("卸载后需重启 Photoshop 生效。") ||
		!tester.HasExactText("取消") ||
		!tester.HasExactText("确认卸载") {
		t.Fatalf("expected uninstall confirmation dialog contents, texts=%v", tester.Texts())
	}
	mu.Lock()
	if len(plans) != 0 {
		mu.Unlock()
		t.Fatalf("expected no uninstall execution before confirmation, got %+v", plans)
	}
	mu.Unlock()

	// Cancel closes dialog without uninstalling.
	if err := tester.Click("取消"); err != nil {
		t.Fatalf("click 取消: %v", err)
	}
	tester.Frame()
	if app.UninstallOpen.Peek() {
		t.Fatal("expected cancel to close uninstall dialog")
	}
	mu.Lock()
	if len(plans) != 0 {
		mu.Unlock()
		t.Fatalf("expected no uninstall execution after cancel, got %+v", plans)
	}
	mu.Unlock()

	// Re-open and click "确认卸载" -> executes uninstall plan.
	if err := tester.Click("卸载"); err != nil {
		t.Fatalf("click 卸载 second time: %v", err)
	}
	tester.Frame()
	if err := tester.Click("确认卸载"); err != nil {
		t.Fatalf("click 确认卸载: %v", err)
	}
	waitUntilPSIdle(t, tester, app)

	if app.UninstallOpen.Peek() {
		t.Fatal("expected dialog closed after confirming uninstall")
	}
	mu.Lock()
	if len(plans) != 1 || len(plans[0].Actions) != 1 || plans[0].Actions[0].Kind != "uninstall" ||
		plans[0].Actions[0].PluginsDir != `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins` {
		mu.Unlock()
		t.Fatalf("expected 1 uninstall plan for PS 2026, got %+v", plans)
	}
	mu.Unlock()

	if untracked := tester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads: %v", untracked)
	}
}

func TestPSCardContextMenuReinstallAndFolderActions(t *testing.T) {
	origVer := AppVersion
	AppVersion = "0.2.0"
	defer func() { AppVersion = origVer }()

	var mu sync.Mutex
	var plans []psdeploy.OpPlan
	var openedDirs []string

	app := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	app.inspectPreflight = func() psdetect.PreflightEnv { return psdetect.PreflightEnv{WebView2Available: true} }
	app.discoverPS = func() []psdetect.PSInstance {
		return []psdetect.PSInstance{
			{
				ID:               "ps-2026",
				Name:             "Adobe Photoshop 2026",
				Version:          "27.0.0",
				Kind:             "系统安装",
				InstallDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026`,
				PluginsDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins`,
				InstalledVersion: "0.2.0",
				Running:          true,
				Compatible:       true,
			},
		}
	}
	app.executePSPlan = func(plan psdeploy.OpPlan, _ psdeploy.PayloadSource, _ bool) ([]psdeploy.OpResult, error) {
		mu.Lock()
		plans = append(plans, plan)
		mu.Unlock()
		return nil, nil
	}
	app.openFolder = func(dir string) error {
		mu.Lock()
		openedDirs = append(openedDirs, dir)
		mu.Unlock()
		return nil
	}
	app.RefreshPS()

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	// 1. Right-click up-to-date card -> shows 重新安装, 打开安装目录, 卸载插件.
	if err := tester.RightClick("Adobe Photoshop 2026"); err != nil {
		t.Fatalf("right-click PS card: %v", err)
	}
	if !tester.HasExactText("重新安装") || !tester.HasExactText("打开安装目录") || !tester.HasExactText("卸载插件") {
		t.Fatalf("expected up-to-date context menu items, texts=%v", tester.Texts())
	}
	if tester.HasExactText("安装插件") || tester.HasExactText("更新插件") {
		t.Fatalf("unexpected install/update items in up-to-date context menu, texts=%v", tester.Texts())
	}

	// Click "打开安装目录".
	if err := tester.Click("打开安装目录"); err != nil {
		t.Fatalf("click 打开安装目录: %v", err)
	}
	tester.Frame()
	mu.Lock()
	if len(openedDirs) != 1 || openedDirs[0] != `C:\Program Files\Adobe\Adobe Photoshop 2026` {
		mu.Unlock()
		t.Fatalf("expected openFolder called with PS install dir, got %v", openedDirs)
	}
	mu.Unlock()

	// 2. Right-click again and choose "重新安装" -> runs install plan & sets restart notice for running PS.
	if err := tester.RightClick("Adobe Photoshop 2026"); err != nil {
		t.Fatalf("right-click PS card for reinstall: %v", err)
	}
	if err := tester.Click("重新安装"); err != nil {
		t.Fatalf("click 重新安装: %v", err)
	}
	waitUntilPSIdle(t, tester, app)

	mu.Lock()
	if len(plans) != 1 || len(plans[0].Actions) != 1 || plans[0].Actions[0].Kind != "install" {
		mu.Unlock()
		t.Fatalf("expected reinstall to execute install plan, got %+v", plans)
	}
	mu.Unlock()
	wantNotice := BuildRestartNotice(true, true, false, false)
	if app.PsRestartNotice.Peek() != wantNotice {
		t.Fatalf("expected restart notice %q after reinstall, got %q", wantNotice, app.PsRestartNotice.Peek())
	}

	// 3. Right-click -> "卸载插件" opens confirmation dialog instead of uninstalling directly.
	if err := tester.RightClick("Adobe Photoshop 2026"); err != nil {
		t.Fatalf("right-click PS card for uninstall: %v", err)
	}
	if err := tester.Click("卸载插件"); err != nil {
		t.Fatalf("click 卸载插件: %v", err)
	}
	tester.Frame()
	if !app.UninstallOpen.Peek() {
		t.Fatal("expected context menu 卸载插件 to open confirmation dialog")
	}
	app.UninstallOpen.Set(false)
	tester.Frame()

	// 4. Outdated card context menu includes both 更新插件 and 重新安装.
	app.PsInstances.Set([]psdetect.PSInstance{
		{
			ID:               "ps-2026",
			Name:             "Adobe Photoshop 2026",
			Version:          "27.0.0",
			Kind:             "系统安装",
			InstallDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026`,
			PluginsDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins`,
			InstalledVersion: "0.1.0",
			Compatible:       true,
			Selected:         true,
		},
	})
	tester.Frame()
	if err := tester.RightClick("Adobe Photoshop 2026"); err != nil {
		t.Fatalf("right-click outdated PS card: %v", err)
	}
	if !tester.HasExactText("更新插件") || !tester.HasExactText("重新安装") || !tester.HasExactText("打开安装目录") || !tester.HasExactText("卸载插件") {
		t.Fatalf("expected outdated context menu items, texts=%v", tester.Texts())
	}
	tester.Key(0, mui.KeyEscape)
	tester.Frame()

	// 5. Uninstalled card context menu includes 安装插件 and 打开安装目录 only.
	app.PsInstances.Set([]psdetect.PSInstance{
		{
			ID:         "ps-2026",
			Name:       "Adobe Photoshop 2026",
			Version:    "27.0.0",
			Kind:       "系统安装",
			InstallDir: `C:\Program Files\Adobe\Adobe Photoshop 2026`,
			PluginsDir: `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins`,
			Compatible: true,
			Selected:   true,
		},
	})
	tester.Frame()
	if err := tester.RightClick("Adobe Photoshop 2026"); err != nil {
		t.Fatalf("right-click uninstalled PS card: %v", err)
	}
	if !tester.HasExactText("安装插件") || !tester.HasExactText("打开安装目录") {
		t.Fatalf("expected uninstalled context menu items, texts=%v", tester.Texts())
	}
	if tester.HasExactText("重新安装") || tester.HasExactText("卸载插件") {
		t.Fatalf("unexpected reinstall/uninstall items on uninstalled PS card, texts=%v", tester.Texts())
	}
	tester.Key(0, mui.KeyEscape)
	tester.Frame()

	if untracked := tester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads in context menu test: %v", untracked)
	}
}

func TestCoachmarkSafeWhenAllPSUpToDateAndFooterButtonHidden(t *testing.T) {
	origVer := AppVersion
	AppVersion = "0.2.0"
	defer func() { AppVersion = origVer }()

	app := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	app.PsInstances.Set([]psdetect.PSInstance{
		{
			ID:               "ps-2026",
			Name:             "Adobe Photoshop 2026",
			Version:          "27.0.0",
			Kind:             "系统安装",
			InstallDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026`,
			PluginsDir:       `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins`,
			InstalledVersion: "0.2.0",
			Compatible:       true,
			Selected:         false,
		},
	})

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	if tester.HasText("一键安装") {
		t.Fatal("expected footer primary button hidden when all PS are up to date")
	}

	app.startGuidedStep(1)
	tester.Frame()
	step1Rect, ok := tester.Find(coachmarkCopy(1))
	if !ok {
		t.Fatal("expected step 1 coachmark visible when all PS are up to date")
	}
	if step1Rect.X < 0 || step1Rect.Y < 0 || step1Rect.X+step1Rect.W > 900 || step1Rect.Y+step1Rect.H > 600 {
		t.Fatalf("expected step 1 bubble inside window bounds, got %+v", step1Rect)
	}

	app.startGuidedStep(2)
	tester.Frame()
	step2Rect, ok := tester.Find(coachmarkCopy(2))
	if !ok {
		t.Fatal("expected step 2 coachmark visible safely even when footer primary button is hidden")
	}
	if step2Rect.X < 0 || step2Rect.Y < 0 || step2Rect.X+step2Rect.W > 900 || step2Rect.Y+step2Rect.H > 600 {
		t.Fatalf("expected step 2 bubble inside window bounds, got %+v", step2Rect)
	}

	app.OnboardingStep.Set(0)
	tester.Frame()
	if untracked := tester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads during up-to-date coachmark test: %v", untracked)
	}
}


func TestDesktopV2SharedModelsReadOnlyDisplayAndDownloadDestination(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("APPDATA", filepath.Join(tmp, "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(tmp, "Local"))

	comfyRoot := filepath.Join(tmp, "Comfy-Desktop", "ComfyUI-Installs", "default", "ComfyUI")
	ownModels := filepath.Join(comfyRoot, "models")
	sharedModels := filepath.Join(tmp, "Comfy-Desktop", "ComfyUI-Shared", "models")
	_ = os.MkdirAll(filepath.Join(comfyRoot, "custom_nodes"), 0o755)
	_ = os.MkdirAll(ownModels, 0o755)
	_ = os.MkdirAll(filepath.Join(sharedModels, "vae"), 0o755)
	_ = os.WriteFile(filepath.Join(sharedModels, "vae", "qwen_image_vae.safetensors"), []byte("vae"), 0o644)

	desktopInst := comfydetect.ComfyInstance{
		RootDir:           comfyRoot,
		Kind:              "Comfy Desktop",
		Version:           "0.51.0",
		CustomNodesDir:    filepath.Join(comfyRoot, "custom_nodes"),
		ModelsDir:         ownModels,
		DownloadModelsDir: sharedModels,
		SharedModelsDirs:  []string{sharedModels},
		ExtraPathsFile:    filepath.Join(comfyRoot, "extra_model_paths.yaml"),
		WorkflowStoreDir:  filepath.Join(comfyRoot, "user", "default", "henjicc", "ps_workflows"),
		Endpoint:          "http://127.0.0.1:8188",
		EndpointSource:    "桌面配置",
	}

	app := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	app.inspectComfy = func(string, string, string) comfydetect.ComfyInstance {
		return desktopInst
	}

	var dlMu sync.Mutex
	var downloadedPaths []string
	dlDone := make(chan string, 4)
	app.downloadModel = func(_ context.Context, req downloader.Request) error {
		if err := os.MkdirAll(filepath.Dir(req.DestPath), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(req.DestPath, []byte("downloaded"), 0o644); err != nil {
			return err
		}
		dlMu.Lock()
		downloadedPaths = append(downloadedPaths, req.DestPath)
		dlMu.Unlock()
		dlDone <- req.DestPath
		return nil
	}

	app.SetComfyInstance(&desktopInst, false)
	app.RefreshComfy()
	app.ActiveTab.Set("comfy")

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()
	tester.Frame()

	// 1. ComfyUI tab: shared model dir is merged as read-only ("桌面共享") with NO "移除" button.
	mounted := app.ComfyMountedDirs.Peek()
	if len(mounted) != 1 || mounted[0].Managed || mounted[0].Source != "桌面共享" || !samePathFold(mounted[0].BasePath, sharedModels) {
		t.Fatalf("expected 1 read-only shared mounted dir, got %+v", mounted)
	}
	if !tester.HasText("Comfy Desktop") || !tester.HasExactText("桌面共享") {
		t.Fatalf("expected Comfy Desktop card and read-only 桌面共享 label, texts=%v", tester.Texts())
	}
	if tester.HasExactText("移除") {
		t.Fatalf("read-only shared model directory must NOT render 移除 button, texts=%v", tester.Texts())
	}

	// 2. Models tab: weights inside ComfyUI-Shared/models are recognized and concise badge indicates shared download dir.
	app.SelectedWfID.Set("henji_krea2_aesthetic")
	app.RefreshWorkflowMatches()
	app.ActiveTab.Set("models")
	tester.Frame()

	if !tester.HasExactText("存入共享目录") {
		t.Fatalf("expected concise 存入共享目录 badge when DownloadModelsDir differs from ModelsDir, texts=%v", tester.Texts())
	}

	matches := app.SlotMatches.Peek()
	vaeMatched := false
	for _, sm := range matches {
		if sm.Slot.ModelID == "qwen_image_vae" && sm.Tier == matcher.TierMatched {
			vaeMatched = true
		}
	}
	if !vaeMatched {
		t.Fatalf("expected qwen_image_vae in ComfyUI-Shared/models to match as TierMatched, got %+v", matches)
	}

	// 3. Downloading a missing model lands inside DownloadModelsDir (sharedModels), NOT ownModels.
	var missingSlot matcher.SlotMatchResult
	for _, sm := range matches {
		if sm.Tier == matcher.TierMissing {
			missingSlot = sm
			break
		}
	}
	if missingSlot.Model.Filename == "" {
		t.Fatal("expected at least one missing model slot to test download destination")
	}
	dlBtnLabel := "下载"
	if sz := formatBytesGB(missingSlot.Model.SizeBytes); sz != "" {
		dlBtnLabel = "下载 " + sz
	}
	if err := tester.Click(dlBtnLabel); err != nil {
		t.Fatalf("click %q: %v", dlBtnLabel, err)
	}

	select {
	case dest := <-dlDone:
		wantDest := filepath.Join(sharedModels, filepath.FromSlash(missingSlot.Model.Subdir), missingSlot.Model.Filename)
		if !samePathFold(dest, wantDest) {
			t.Fatalf("download DestPath = %q, want inside DownloadModelsDir %q", dest, wantDest)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for stubbed download worker")
	}
	tester.Frame()

	// 4. Fallback safety: inaccessible or empty DownloadModelsDir safely falls back to inst.ModelsDir.
	blockingFile := filepath.Join(tmp, "not-a-dir")
	_ = os.WriteFile(blockingFile, []byte("file"), 0o644)
	inaccessibleInst := desktopInst
	inaccessibleInst.DownloadModelsDir = blockingFile
	if root, isShared := resolveDownloadModelsRoot(&inaccessibleInst); isShared || !samePathFold(root, ownModels) {
		t.Fatalf("expected inaccessible DownloadModelsDir to fall back to ModelsDir, got (%q, shared=%v)", root, isShared)
	}

	missingParentInst := desktopInst
	missingParentInst.DownloadModelsDir = filepath.Join(tmp, "absent-parent", "ComfyUI-Shared", "models")
	if root, isShared := resolveDownloadModelsRoot(&missingParentInst); isShared || !samePathFold(root, ownModels) {
		t.Fatalf("expected nonexistent parent DownloadModelsDir to fall back to ModelsDir, got (%q, shared=%v)", root, isShared)
	}

	sameDirInst := desktopInst
	sameDirInst.DownloadModelsDir = ""
	app.SetComfyInstance(&sameDirInst, false)
	tester.Frame()
	if tester.HasExactText("存入共享目录") {
		t.Fatal("must hide 存入共享目录 badge when DownloadModelsDir falls back to ModelsDir")
	}

	if untracked := tester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads: %v", untracked)
	}
}

func waitUntilUpdateCheckIdle(t *testing.T, tester *mui.Tester, app *App) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tester.Frame()
		if !app.UpdateChecking.Peek() {
			tester.Frame()
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("timed out waiting for update check to finish")
}

func TestRailAboutAndUpdateEntryAndDialog(t *testing.T) {
	if AppVersion != "0.1.2" {
		t.Fatalf("AppVersion = %q, want 0.1.2", AppVersion)
	}
	if appinstall.Publisher != AboutAuthorName {
		t.Fatalf("appinstall.Publisher = %q, want %q", appinstall.Publisher, AboutAuthorName)
	}

	app := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)

	var urlMu sync.Mutex
	var openedURLs []string
	app.openURL = func(u string) {
		urlMu.Lock()
		openedURLs = append(openedURLs, u)
		urlMu.Unlock()
	}

	var checkMu sync.Mutex
	checkCalls := 0
	app.checkPluginUpdate = func(_ context.Context, currentVersion string) (*updater.CheckResult, error) {
		checkMu.Lock()
		checkCalls++
		checkMu.Unlock()
		return &updater.CheckResult{
			CurrentVersion: currentVersion,
			LatestVersion:  currentVersion,
			HasUpdate:      false,
			Channel:        "stable",
		}, nil
	}

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()
	tester.Frame()

	// 1. Rail renders "关于与更新" directly below "下载队列" and calm bottom row with "痕继痕迹" & "引导".
	queueRect, ok := tester.Find("下载队列")
	if !ok {
		t.Fatal("expected 下载队列 card in rail")
	}
	aboutRect, ok := tester.Find("关于与更新")
	if !ok {
		t.Fatal("expected 关于与更新 card in rail")
	}
	if aboutRect.Y <= queueRect.Y {
		t.Fatalf("expected 关于与更新 below 下载队列, queue=%+v about=%+v", queueRect, aboutRect)
	}
	if !tester.HasExactText("v0.1.2") || !tester.HasExactText("痕继痕迹") || !tester.HasExactText("引导") {
		t.Fatalf("expected rail version badge and calm footer author/guide labels, texts=%v", tester.Texts())
	}

	// 2. Pre-check dialog state shows "检查更新", brand/author metadata, external links, and no duplicate "访问官网".
	app.UpdateDialogOpen.Set(true)
	tester.Frame()
	wantMeta := "v0.1.2 · GPL-3.0 · 痕继痕迹 (henjicc)"
	if !tester.HasExactText("关于与更新") ||
		!tester.HasExactText(AppTitle) ||
		!tester.HasText(wantMeta) ||
		!tester.HasExactText("产品官网") ||
		!tester.HasExactText("作者主页") ||
		!tester.HasExactText("GitHub") ||
		!tester.HasExactText("B站") ||
		!tester.HasExactText("重新引导") ||
		!tester.HasExactText("检查更新") {
		t.Fatalf("expected About & Update dialog contents in pre-check state, texts=%v", tester.Texts())
	}
	if tester.HasExactText("访问官网") {
		t.Fatalf("duplicate 访问官网 button should be removed from footer, texts=%v", tester.Texts())
	}

	// Click each external link button and verify exact public URLs.
	linkExpectations := []struct {
		label string
		url   string
	}{
		{"产品官网", "https://henjihenji.com/t/henji-ai-ps/"},
		{"作者主页", "https://www.henjihenji.com/"},
		{"GitHub", "https://github.com/henjicc/henji-ai-ps"},
		{"B站", "https://space.bilibili.com/39337803"},
	}
	for idx, tc := range linkExpectations {
		if err := tester.Click(tc.label); err != nil {
			t.Fatalf("click %s: %v", tc.label, err)
		}
		tester.Frame()
		urlMu.Lock()
		if len(openedURLs) != idx+1 || openedURLs[idx] != tc.url {
			urlMu.Unlock()
			t.Fatalf("after clicking %s, openedURLs = %v, want %q at index %d", tc.label, openedURLs, tc.url, idx)
		}
		urlMu.Unlock()
	}

	// 3. Close dialog and click rail "关于与更新" -> opens dialog & triggers automatic check once,
	//    then switches button label to "重新检查".
	if err := tester.Click("关闭"); err != nil {
		t.Fatalf("click 关闭: %v", err)
	}
	tester.Frame()
	if app.UpdateDialogOpen.Peek() {
		t.Fatal("expected dialog closed after clicking 关闭")
	}

	if err := tester.Click("关于与更新"); err != nil {
		t.Fatalf("click rail 关于与更新: %v", err)
	}
	waitUntilUpdateCheckIdle(t, tester, app)

	if !app.UpdateDialogOpen.Peek() {
		t.Fatal("expected clicking rail 关于与更新 to open dialog")
	}
	checkMu.Lock()
	gotCalls := checkCalls
	checkMu.Unlock()
	if gotCalls != 1 {
		t.Fatalf("expected 1 automatic update check on first open, got %d", gotCalls)
	}
	if !tester.HasText("已是最新版本 (v0.1.2)") || !tester.HasExactText("重新检查") {
		t.Fatalf("expected up-to-date status and 重新检查 button after check, texts=%v", tester.Texts())
	}

	// 4. Plugin update available -> rail badge shows "有新版", dialog shows release notes, "立即更新", and progress bar while downloading.
	app.PluginUpdate.Set(&updater.CheckResult{
		CurrentVersion: "0.1.2",
		LatestVersion:  "0.1.3",
		HasUpdate:      true,
		Channel:        "stable",
		Entry: &updater.ReleaseEntry{
			Version: "0.1.3",
			Notes:   "新增测试更新说明",
		},
		Asset: &updater.AssetSpec{
			Filename:  "HenjiAI-PS_0.1.3_windows-x64-installer.exe",
			SizeBytes: 1024,
			SHA256:    strings.Repeat("a", 64),
			URLs:      []string{"https://henjihenji.com/t/henji-ai-ps/demo.exe"},
		},
	})
	tester.Frame()
	if !tester.HasExactText("有新版") || !tester.HasText("最新正式版") || !tester.HasText("新增测试更新说明") || !tester.HasExactText("立即更新") {
		t.Fatalf("expected plugin update badge, release notes, and 立即更新 CTA, texts=%v", tester.Texts())
	}

	app.UpdateDownloading.Set(true)
	app.UpdateProgressPct.Set(42)
	app.UpdateStatusText.Set("正在下载更新… 42%")
	tester.Frame()
	if !tester.HasText("正在下载更新… 42%") || !tester.HasExactText("下载中 42%") {
		t.Fatalf("expected downloading status and progress button, texts=%v", tester.Texts())
	}
	app.UpdateDownloading.Set(false)
	app.UpdateStatusText.Set("")

	// 5. Node-only update available -> rail badge shows "节点新版" and dialog shows node update notice.
	app.PluginUpdate.Set(&updater.CheckResult{
		CurrentVersion: "0.1.2",
		LatestVersion:  "0.1.2",
		HasUpdate:      false,
		Channel:        "stable",
	})
	app.NodeUpdate.Set(&updater.CheckResult{
		CurrentVersion: "0.1.0",
		LatestVersion:  "0.2.0",
		HasUpdate:      true,
	})
	tester.Frame()
	if !tester.HasExactText("节点新版") || !tester.HasText("ComfyUI 节点可更新：v0.1.0 → v0.2.0") {
		t.Fatalf("expected node update badge and notice, texts=%v", tester.Texts())
	}

	if untracked := tester.Untracked(); len(untracked) > 0 {
		t.Fatalf("unexpected untracked signal reads in About & Update test: %v", untracked)
	}
}
