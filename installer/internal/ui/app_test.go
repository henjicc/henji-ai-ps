package ui

import (
	"image/color"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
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
	if found1 == nil || !found1.Selected || found1.InstalledVersion != "1.0.1" {
		t.Fatalf("expected psDir card kept selected with InstalledVersion=1.0.1, got %+v", found1)
	}
	if found2 == nil || found2.Selected || found2.InstalledVersion != "" {
		t.Fatalf("expected psDir2 card kept unchecked with empty InstalledVersion, got %+v", found2)
	}

	// Simulate uninstall: plugin manifest removed, RefreshPS must keep the card in place.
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
