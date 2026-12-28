package ui

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/bridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/datareset"
	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/downloader"
	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/matcher"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
	"github.com/henjicc/henji-ai-ps/installer/internal/userprefs"
)

func newTestApp() *App {
	app := NewApp(devsource.Config{}, psdeploy.PayloadSource{}, true)
	app.ActiveTab.Set("ps") // most cases cover a single page rather than the start page
	app.inspectPreflight = func() psdetect.PreflightEnv { return psdetect.PreflightEnv{WebView2Available: true} }
	return app
}

func withAppVersion(t *testing.T, v string) {
	t.Helper()
	orig := AppVersion
	AppVersion = v
	t.Cleanup(func() { AppVersion = orig })
}

func assertNoUntracked(t *testing.T, tester *mui.Tester) {
	t.Helper()
	if u := tester.Untracked(); len(u) > 0 {
		t.Fatalf("unexpected untracked signal reads: %v", u)
	}
}

func mustClick(t *testing.T, tester *mui.Tester, label string) {
	t.Helper()
	if err := tester.Click(label); err != nil {
		t.Fatalf("click %q: %v", label, err)
	}
	tester.Frame()
}

func makeSyntheticPS(t *testing.T, base, name, pluginVer string) string {
	t.Helper()
	dir := filepath.Join(base, name)
	_ = os.MkdirAll(filepath.Join(dir, "Plug-ins"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "Photoshop.exe"), []byte("fake-ps"), 0o644)
	if pluginVer != "" {
		pdir := filepath.Join(dir, "Plug-ins", psdetect.PluginFolderName)
		_ = os.MkdirAll(pdir, 0o755)
		_ = os.WriteFile(filepath.Join(pdir, "manifest.json"), []byte(`{"id":"`+psdetect.PluginID+`","version":"`+pluginVer+`"}`), 0o644)
	}
	return dir
}

func mustAddPS(t *testing.T, dir string) psdetect.PSInstance {
	t.Helper()
	inst, err := psdetect.AddFromPath(dir)
	if err != nil {
		t.Fatalf("AddFromPath(%s): %v", dir, err)
	}
	return inst
}

func TestCoreTabsAndDialogsRenderCleanly(t *testing.T) {
	app := newTestApp()
	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	for _, tab := range []string{"home", "ps", "comfy", "models"} {
		app.ActiveTab.Set(tab)
		tester.Frame()
	}
	app.PluginUpdate.Set(&updater.CheckResult{CurrentVersion: "1.0.0", LatestVersion: "1.1.0", HasUpdate: true, Channel: "stable"})
	app.ComfyPickerItems.Set([]comfydetect.ComfyCandidate{
		{RootDir: filepath.Join(t.TempDir(), "ComfyUI-A"), Kind: "源码 / Conda 环境", Version: "0.52.0"},
		{RootDir: filepath.Join(t.TempDir(), "ComfyUI-B"), Kind: "整合包环境", Running: true},
	})
	for _, modal := range []*mui.Signal[bool]{app.ComfyGuideOpen, app.ComfyPickerOpen, app.UninstallOpen, app.UpdateDialogOpen, app.ResetDialogOpen} {
		modal.Set(true)
		tester.Advance(200 * time.Millisecond)
		if modal == app.UpdateDialogOpen && !tester.HasText("v"+AppVersion) {
			t.Fatalf("expected about dialog to render current AppVersion v%s", AppVersion)
		}
		modal.Set(false)
		tester.Advance(200 * time.Millisecond)
	}
	if _, open := tester.AccessByRole(mui.RoleDialog, ""); open {
		t.Fatal("expected all AnimatedDialog instances to unmount after exit transition settles")
	}
	assertNoUntracked(t, tester)

	setup := NewSetupApp(SetupAppOptions{AppVersion: "1.1.0", DefaultDir: filepath.Join(t.TempDir(), "HenjiAI-PS"), OnExit: func() {}})
	setupTester := mui.NewTester(setup.View, 520, 380)
	defer setupTester.Close()
	setup.InstallDir.Set(`C:\`)
	setupTester.Frame()
	mustClick(t, setupTester, "立即安装")
	if setup.ErrorMsg.Peek() == "" {
		t.Fatal("expected drive root install target to be rejected")
	}
	assertNoUntracked(t, setupTester)

	uninst := NewUninstallApp(UninstallAppOptions{AppVersion: "1.1.0", OnExit: func() {}})
	uninstTester := mui.NewTester(uninst.View, 460, 280)
	defer uninstTester.Close()
	if uninst.RemovePrefs.Peek() {
		t.Fatal("expected RemovePrefs to default to unchecked")
	}
	assertNoUntracked(t, uninstTester)
}

func TestVectorAssetsSupported(t *testing.T) {
	for i, svg := range []*mui.SVG{
		svgBrandMark, svgBrandTile, svgPSTile, svgPS, svgComfy, svgComfyTile,
		svgModels, svgDownload, svgInfo, svgCopy, svgCheckMark, svgCheckCircle,
		svgArrowRight, svgPlus,
	} {
		if svg == nil || len(svg.Unsupported()) > 0 {
			t.Fatalf("svg[%d] invalid or has unsupported features", i)
		}
	}
	if len(WindowIconPNG()) == 0 {
		t.Fatal("expected non-empty rasterized window icon PNG")
	}
}

func TestBuildRestartNoticeInvariants(t *testing.T) {
	cases := []struct {
		name                             string
		psUpd, psRun, comfyUpd, comfyRun bool
		want, forbid                     []string
	}{
		{"no updates", false, true, false, true, nil, nil},
		{"ps only running", true, true, false, true, []string{"Photoshop", "重启"}, []string{"ComfyUI"}},
		{"ps only offline", true, false, false, true, []string{"Photoshop", "启动"}, []string{"重启", "ComfyUI"}},
		{"comfy only offline", false, true, true, false, []string{"ComfyUI", "启动"}, []string{"重启", "Photoshop"}},
		{"both running", true, true, true, true, []string{"Photoshop", "ComfyUI", "重启"}, nil},
	}
	for _, tc := range cases {
		got := BuildRestartNotice(tc.psUpd, tc.psRun, tc.comfyUpd, tc.comfyRun)
		if len(tc.want) == 0 && got != "" {
			t.Fatalf("%s: got %q, want empty", tc.name, got)
		}
		for _, sub := range tc.want {
			if !strings.Contains(got, sub) {
				t.Fatalf("%s: %q missing %q", tc.name, got, sub)
			}
		}
		for _, sub := range tc.forbid {
			if strings.Contains(got, sub) {
				t.Fatalf("%s: %q must not contain %q", tc.name, got, sub)
			}
		}
	}
}

func TestPSUninstallRequiresConfirmation(t *testing.T) {
	withAppVersion(t, "1.1.0")
	planCh := make(chan psdeploy.OpPlan, 4)

	app := newTestApp()
	app.discoverPS = func() []psdetect.PSInstance {
		return []psdetect.PSInstance{{
			ID: "ps-2026", Name: "Adobe Photoshop 2026", Version: "27.0.0",
			InstallDir: `C:\Program Files\Adobe\Adobe Photoshop 2026`, PluginsDir: `C:\Program Files\Adobe\Adobe Photoshop 2026\Plug-ins`,
			InstalledVersion: "1.1.0", Compatible: true,
		}}
	}
	app.executePSPlan = func(plan psdeploy.OpPlan, _ psdeploy.PayloadSource, _ bool) ([]psdeploy.OpResult, error) {
		planCh <- plan
		return nil, nil
	}
	app.RefreshPS()

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	mustClick(t, tester, "卸载")
	if !app.UninstallOpen.Peek() || len(planCh) != 0 {
		t.Fatalf("expected confirmation modal before delete, open=%v plans=%d", app.UninstallOpen.Peek(), len(planCh))
	}
	mustClick(t, tester, "取消")
	if app.UninstallOpen.Peek() || len(planCh) != 0 {
		t.Fatalf("expected cancel to abort delete, open=%v plans=%d", app.UninstallOpen.Peek(), len(planCh))
	}
	mustClick(t, tester, "卸载")
	mustClick(t, tester, "确认卸载")
	select {
	case plan := <-planCh:
		if len(plan.Actions) != 1 || plan.Actions[0].Kind != "uninstall" {
			t.Fatalf("expected single uninstall action, got %+v", plan)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for uninstall execution")
	}
	for deadline := time.Now().Add(time.Second); app.PsBusy.Peek() && time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
	}
	assertNoUntracked(t, tester)
}

func TestPSSelectionFooterAndCustomDirRefresh(t *testing.T) {
	withAppVersion(t, "1.1.0")
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)

	psDir := makeSyntheticPS(t, tmp, "Adobe Photoshop 2026", "")
	psDir2 := makeSyntheticPS(t, tmp, "Adobe Photoshop 2027", "")

	bridgeVer := psbridge.PinnedManifest().Version
	upToDateInst := mustAddPS(t, psDir)
	upToDateInst.BridgeInstalledVersion = bridgeVer
	app := newTestApp()
	app.NoPrefs = false
	app.installedCompanionVersion = func() string { return "1.1.0" }
	app.discoverPS = func() []psdetect.PSInstance { return []psdetect.PSInstance{upToDateInst} }
	app.upsertPSInstance(upToDateInst)
	app.RefreshPS()

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	// All PS up to date: custom dir preserved, unchecked by default, footer primary CTA hidden.
	if insts := app.PsInstances.Peek(); len(insts) != 1 || !samePathFold(insts[0].InstallDir, psDir) || insts[0].Selected {
		t.Fatalf("expected single unchecked up-to-date custom PS, got %+v", insts)
	}
	if tester.HasText("安装 (") || tester.HasText("更新 (") || tester.HasText("安装与更新 (") {
		t.Fatal("footer primary CTA must be hidden when all PS are up to date")
	}

	// Outdated PS bridge: RefreshPS preserves custom dir, auto-selects it, and shows update controls.
	outdatedInst := mustAddPS(t, psDir)
	outdatedInst.BridgeInstalledVersion = "0.1.0"
	app.discoverPS = func() []psdetect.PSInstance { return []psdetect.PSInstance{outdatedInst} }
	app.RefreshPS()
	tester.Frame()
	if insts := app.PsInstances.Peek(); len(insts) != 1 || !insts[0].Selected {
		t.Fatalf("expected outdated custom PS selected after refresh, got %+v", insts)
	}
	if !tester.HasText("更新") || !tester.HasExactText("更新") {
		t.Fatal("expected update CTA for outdated PS")
	}

	// Second custom dir + overlapping system discovery preserves both without duplicates.
	app.upsertPSInstance(mustAddPS(t, psDir2))
	app.discoverPS = func() []psdetect.PSInstance { return []psdetect.PSInstance{outdatedInst} }
	app.RefreshPS()
	tester.Frame()
	if got := app.PsInstances.Peek(); len(got) != 2 {
		t.Fatalf("expected 2 deduplicated custom PS dirs after refresh, got %d", len(got))
	}
	assertNoUntracked(t, tester)
}

func TestPSFilteringEmptyStatesAndManualReject(t *testing.T) {
	withAppVersion(t, "1.1.0")
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)

	dir2019 := makeSyntheticPS(t, tmp, "Adobe Photoshop 2019", "")
	dir2020 := makeSyntheticPS(t, tmp, "Adobe Photoshop 2020", "")
	dir2021 := makeSyntheticPS(t, tmp, "Adobe Photoshop 2021", "")
	dir2026 := makeSyntheticPS(t, tmp, "Adobe Photoshop 2026", "")
	dir2027 := makeSyntheticPS(t, tmp, "Adobe Photoshop 2027", "")
	dirUnknown := makeSyntheticPS(t, tmp, "GreenTool", "")

	// 1. Mixed discovery: 2021 (Companion), 2026, 2027 are compatible; 2019/2020 (< 22.0) are ignored.
	app := newTestApp()
	app.NoPrefs = false
	app.Prefs.AddCustomPSDir(dir2020)
	app.customPSDirs = []string{dir2020}
	app.discoverPS = func() []psdetect.PSInstance {
		return []psdetect.PSInstance{
			mustAddPS(t, dir2019),
			mustAddPS(t, dir2021),
			mustAddPS(t, dir2026),
			mustAddPS(t, dir2027),
		}
	}
	app.RefreshPS()

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	if got := app.PsInstances.Peek(); len(got) != 3 {
		t.Fatalf("expected 3 compatible instances (2021, 2026, 2027), got %d: %+v", len(got), got)
	}
	if unsup := app.PsUnsupported.Peek(); len(unsup) != 2 {
		t.Fatalf("expected 2 unsupported instances (2019 & 2020) tracked separately, got %d", len(unsup))
	}
	if tester.HasText("Adobe Photoshop 2019") || tester.HasText("Adobe Photoshop 2020") {
		t.Fatal("incompatible Photoshop versions (< 22.0) must never render in UI list")
	}
	if !tester.HasText("Adobe Photoshop 2021") || !tester.HasText("Adobe Photoshop 2026") || !tester.HasText("Adobe Photoshop 2027") {
		t.Fatal("expected compatible Photoshop 2021, 2026 & 2027 cards to render")
	}

	// Verify all supported Photoshop versions (2021, 2026, 2027) default to Companion edition.
	for _, inst := range app.PsInstances.Peek() {
		if inst.EffectiveEdition() != psdetect.EditionCompanion {
			t.Fatalf("expected PS %d to default to companion edition, got %q", inst.Major, inst.EffectiveEdition())
		}
	}

	// 2. Only old versions (< 2021) detected: empty state explicitly reports ignored old versions.
	app.Prefs.CustomPSDirs = nil
	app.customPSDirs = nil
	app.PsInstances.Set(nil)
	app.discoverPS = func() []psdetect.PSInstance {
		return []psdetect.PSInstance{
			mustAddPS(t, dir2019),
			mustAddPS(t, dir2020),
		}
	}
	app.RefreshPS()
	tester.Frame()

	if len(app.PsInstances.Peek()) != 0 || len(app.PsUnsupported.Peek()) != 2 {
		t.Fatalf("expected 0 compatible and 2 unsupported, got %d / %d", len(app.PsInstances.Peek()), len(app.PsUnsupported.Peek()))
	}
	if !tester.HasText("未检测到兼容的 Photoshop") || !tester.HasText("已忽略 2 个旧版本") {
		t.Fatal("expected incompatible-only empty state copy with ignored count")
	}
	if !tester.HasText("仅支持 Photoshop 2021 (22.0) 及以上") {
		t.Fatal("expected footer minimum-version hint when only old versions exist")
	}

	// 3. No PS detected at all: standard empty state with 2021 (22.0)+ hint.
	app.discoverPS = func() []psdetect.PSInstance { return nil }
	app.RefreshPS()
	tester.Frame()
	if !tester.HasText("未检测到 Photoshop") || !tester.HasText("Photoshop 2021 (22.0)+") {
		t.Fatal("expected no-PS empty state copy with Photoshop 2021 (22.0)+ hint")
	}

	// 4. Manual add & drag-drop reject old version (2020) and unknown-version folder without writing CustomPSDirs.
	if kind, reason := app.tryAddManualPS(mustAddPS(t, dir2020)); kind != manualPSRejectUnsupported || !strings.Contains(reason, "22.0") {
		t.Fatalf("expected PS 2020 manual add rejected as unsupported, got kind=%v reason=%q", kind, reason)
	}
	if kind, reason := app.tryAddManualPS(mustAddPS(t, dirUnknown)); kind != manualPSRejectUnknownVersion || !strings.Contains(reason, "无法识别") {
		t.Fatalf("expected unknown-version manual add rejected, got kind=%v reason=%q", kind, reason)
	}
	if len(app.PsInstances.Peek()) != 0 || len(app.Prefs.CustomPSDirs) != 0 || len(app.customPSDirs) != 0 {
		t.Fatalf("rejected manual adds must not enter PsInstances or CustomPSDirs: insts=%d prefs=%v mem=%v",
			len(app.PsInstances.Peek()), app.Prefs.CustomPSDirs, app.customPSDirs)
	}

	// Batch drag-drop: accepts 2021 & 2026, rejects 2020 and unknown, persists only compatible.
	toastMsg, statusMsg, clearStatus := app.applyDroppedPSFiles([]string{dir2020, dirUnknown, dir2021, dir2026})
	if clearStatus || !strings.Contains(toastMsg, "已添加 2 个兼容版本") || !strings.Contains(toastMsg, "1 个旧版本") || !strings.Contains(toastMsg, "1 个版本无法识别") {
		t.Fatalf("unexpected mixed drop feedback: toast=%q status=%q clear=%v", toastMsg, statusMsg, clearStatus)
	}
	if got := app.PsInstances.Peek(); len(got) != 2 {
		t.Fatalf("expected 2 compatible versions (2021 & 2026) added after mixed drop, got %+v", got)
	}
	if len(app.Prefs.CustomPSDirs) != 2 {
		t.Fatalf("expected 2 compatible dirs persisted in CustomPSDirs, got %v", app.Prefs.CustomPSDirs)
	}

	assertNoUntracked(t, tester)
}

func TestDesktopV2SharedModelsReadOnlyAndDownloadRoot(t *testing.T) {
	tmp := t.TempDir()
	comfyRoot := filepath.Join(tmp, "ComfyUI")
	ownModels := filepath.Join(comfyRoot, "models")
	sharedModels := filepath.Join(tmp, "ComfyUI-Shared", "models")
	for _, d := range []string{filepath.Join(comfyRoot, "custom_nodes"), ownModels, sharedModels} {
		_ = os.MkdirAll(d, 0o755)
	}

	app := newTestApp()
	wfIdx := -1
	for i, wf := range app.ManifestData.Workflows {
		if len(wf.Slots) >= 2 && wf.Slots[0].ModelID != wf.Slots[1].ModelID {
			wfIdx = i
			break
		}
	}
	if wfIdx < 0 {
		t.Fatal("expected at least one workflow with >= 2 distinct model slots")
	}
	pickedWf := app.ManifestData.Workflows[wfIdx]
	presentID := pickedWf.Slots[0].ModelID
	presentSpec := app.ManifestData.Models[presentID]
	presentPath := filepath.Join(sharedModels, filepath.FromSlash(presentSpec.Subdir), presentSpec.Filename)
	_ = os.MkdirAll(filepath.Dir(presentPath), 0o755)
	_ = os.WriteFile(presentPath, []byte("weight"), 0o644)

	desktopInst := comfydetect.ComfyInstance{
		RootDir: comfyRoot, Kind: "Comfy Desktop", CustomNodesDir: filepath.Join(comfyRoot, "custom_nodes"),
		ModelsDir: ownModels, DownloadModelsDir: sharedModels, SharedModelsDirs: []string{sharedModels},
		ExtraPathsFile: filepath.Join(comfyRoot, "extra_model_paths.yaml"), WorkflowStoreDir: filepath.Join(comfyRoot, "user", "default", "henjicc", "ps_workflows"),
		Endpoint: "http://127.0.0.1:8188",
	}
	app.inspectComfy = func(string, string, string) comfydetect.ComfyInstance { return desktopInst }
	dlDone := make(chan string, 2)
	app.downloadModel = func(_ context.Context, req downloader.Request) error {
		_ = os.MkdirAll(filepath.Dir(req.DestPath), 0o755)
		_ = os.WriteFile(req.DestPath, []byte("dl"), 0o644)
		dlDone <- req.DestPath
		return nil
	}

	app.SetComfyInstance(&desktopInst, false)
	app.RefreshComfy()
	app.ActiveTab.Set("comfy")
	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()
	tester.Frame()

	// 1. Shared models dir is read-only (not Managed) and renders no 移除 button.
	if mounted := app.ComfyMountedDirs.Peek(); len(mounted) != 1 || mounted[0].Managed || !samePathFold(mounted[0].BasePath, sharedModels) {
		t.Fatalf("expected 1 read-only shared mounted dir, got %+v", mounted)
	}
	if tester.HasExactText("移除") {
		t.Fatal("read-only shared model dir must not render 移除 button")
	}

	// 2. Shared model matches and missing model downloads into DownloadModelsDir.
	app.SelectedWfID.Set(pickedWf.ID)
	app.RefreshWorkflowMatches()
	app.ActiveTab.Set("models")
	tester.Frame()

	var matchedShared bool
	var missingSlot matcher.SlotMatchResult
	for _, sm := range app.SlotMatches.Peek() {
		if sm.Slot.ModelID == presentID && sm.Tier == matcher.TierMatched {
			matchedShared = true
		}
		if sm.Tier == matcher.TierMissing && missingSlot.Model.Filename == "" {
			missingSlot = sm
		}
	}
	if !matchedShared || missingSlot.Model.Filename == "" {
		t.Fatalf("expected shared model matched=%v and a missing slot", matchedShared)
	}
	mustClick(t, tester, strings.TrimSpace("下载 "+formatBytesGB(missingSlot.Model.SizeBytes)))
	select {
	case dest := <-dlDone:
		wantDest := filepath.Join(sharedModels, filepath.FromSlash(missingSlot.Model.Subdir), missingSlot.Model.Filename)
		if !samePathFold(dest, wantDest) {
			t.Fatalf("download DestPath = %q, want inside DownloadModelsDir %q", dest, wantDest)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for stubbed download worker")
	}

	// 3. Inaccessible DownloadModelsDir safely falls back to ownModels.
	desktopInst.DownloadModelsDir = filepath.Join(tmp, "not-a-dir")
	_ = os.WriteFile(desktopInst.DownloadModelsDir, []byte("x"), 0o644)
	if root, isShared := resolveDownloadModelsRoot(&desktopInst); isShared || !samePathFold(root, ownModels) {
		t.Fatalf("expected fallback to ModelsDir, got (%q, shared=%v)", root, isShared)
	}
	assertNoUntracked(t, tester)
}

func TestComfyNodeUpdateVisibilityAndEndpointGates(t *testing.T) {
	tmp := t.TempDir()
	inst := comfydetect.ComfyInstance{
		RootDir:          tmp,
		Kind:             "ComfyUI",
		CustomNodesDir:   filepath.Join(tmp, "custom_nodes"),
		ModelsDir:        filepath.Join(tmp, "models"),
		HenjiccDir:       filepath.Join(tmp, "custom_nodes", comfydetect.HenjiccNodeDirName),
		HenjiccInstalled: true,
		HenjiccVersion:   "1.0.0",
		Endpoint:         "http://127.0.0.1:8188",
		Running:          false,
	}

	app := newTestApp()
	app.SetComfyInstance(&inst, false)
	app.ActiveTab.Set("comfy")
	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()
	tester.Frame()

	// Installed node with no update: hide update button and show neutral up-to-date label.
	if _, hasUpdateBtn := tester.AccessByRole(mui.RoleButton, "更新节点"); hasUpdateBtn {
		t.Fatal("expected node update button to be hidden when already up to date")
	}
	if !tester.HasExactText("已是最新") {
		t.Fatal("expected up-to-date label when installed node has no update")
	}

	// Offline ComfyUI disables Open Web button; empty endpoint disables Test Connection too.
	if btn, ok := tester.AccessByRole(mui.RoleButton, "打开网页"); !ok || !btn.Disabled {
		t.Fatalf("expected Open Web button disabled while offline, ok=%v disabled=%v", ok, btn.Disabled)
	}
	app.ComfyEndpoint.Set("")
	tester.Frame()
	if btn, ok := tester.AccessByRole(mui.RoleButton, "测试连接"); !ok || !btn.Disabled {
		t.Fatalf("expected Test Connection disabled when endpoint is empty, ok=%v disabled=%v", ok, btn.Disabled)
	}

	// Node update available + running ComfyUI: update button appears and Open Web unlocks.
	app.NodeUpdate.Set(&updater.CheckResult{CurrentVersion: "1.0.0", LatestVersion: "1.1.0", HasUpdate: true})
	onlineInst := inst
	onlineInst.Running = true
	app.SetComfyInstance(&onlineInst, false)
	tester.Frame()
	if btn, ok := tester.AccessByRole(mui.RoleButton, "更新节点"); !ok || btn.Disabled {
		t.Fatalf("expected enabled node update button when update is available, ok=%v disabled=%v", ok, btn.Disabled)
	}
	if btn, ok := tester.AccessByRole(mui.RoleButton, "打开网页"); !ok || btn.Disabled {
		t.Fatalf("expected Open Web button enabled when running with valid endpoint, ok=%v disabled=%v", ok, btn.Disabled)
	}
	assertNoUntracked(t, tester)
}

func TestSilentUpdateFloatingCardAndDismissDedup(t *testing.T) {
	withAppVersion(t, "1.0.0")
	origDelay, origIntvl := updateInitialCheckDelay, updatePeriodicCheckIntvl
	updateInitialCheckDelay = 5 * time.Millisecond
	updatePeriodicCheckIntvl = 0
	t.Cleanup(func() {
		updateInitialCheckDelay = origDelay
		updatePeriodicCheckIntvl = origIntvl
	})

	nextVer := "1.1.0"
	checkedCh := make(chan string, 4)
	app := newTestApp()
	app.skipAutoScan = false
	app.discoverPS = func() []psdetect.PSInstance { return nil }
	app.discoverComfy = func(string) []comfydetect.ComfyInstance { return nil }
	app.checkPluginUpdate = func(_ context.Context, cur string) (*updater.CheckResult, error) {
		v := nextVer
		checkedCh <- v
		return &updater.CheckResult{CurrentVersion: cur, LatestVersion: v, HasUpdate: true, Channel: "stable"}, nil
	}

	var capturedCtx *mui.Context
	tester := mui.NewTester(func() {
		capturedCtx = mui.Current()
		app.View()
	}, 900, 600)
	defer tester.Close()

	waitCheck := func() {
		t.Helper()
		got := false
		for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
			tester.Frame()
			if !got {
				select {
				case <-checkedCh:
					got = true
				default:
				}
			}
			if got && !app.UpdateChecking.Peek() {
				tester.Advance(200 * time.Millisecond)
				return
			}
		}
		t.Fatalf("timed out waiting for silent update check (got=%v checking=%v)", got, app.UpdateChecking.Peek())
	}

	// 1. Startup silent check surfaces floating update card automatically.
	waitCheck()
	if !app.UpdateToastOpen.Peek() || !tester.HasText("v1.1.0") {
		t.Fatalf("expected floating update card to open for v1.1.0, open=%v", app.UpdateToastOpen.Peek())
	}

	// 2. Dismissing records dismissed version so repeated check for same version does not reopen.
	mustClick(t, tester, "关闭")
	tester.Advance(200 * time.Millisecond)
	if app.UpdateToastOpen.Peek() || app.DismissedPluginVer != "1.1.0" {
		t.Fatalf("expected dismiss to close card and remember v1.1.0, open=%v dismissed=%q", app.UpdateToastOpen.Peek(), app.DismissedPluginVer)
	}
	app.runUpdateCheck(capturedCtx, true)
	waitCheck()
	if app.UpdateToastOpen.Peek() {
		t.Fatal("expected dismissed version not to reopen floating update card")
	}

	// 3. Higher version reopens floating update card.
	nextVer = "1.2.0"
	app.runUpdateCheck(capturedCtx, true)
	waitCheck()
	if !app.UpdateToastOpen.Peek() || !tester.HasText("v1.2.0") {
		t.Fatalf("expected newer version v1.2.0 to reopen floating card, open=%v", app.UpdateToastOpen.Peek())
	}
	assertNoUntracked(t, tester)
}

func TestModelsSyncGatesAndOfflineOpenConfirmDialog(t *testing.T) {
	tmp := t.TempDir()
	modelsDir := filepath.Join(tmp, "models")
	storeDir := filepath.Join(tmp, "user", "default", "henjicc", "ps_workflows")
	_ = os.MkdirAll(modelsDir, 0o755)
	_ = os.MkdirAll(storeDir, 0o755)

	app := newTestApp()
	if len(app.ManifestData.Workflows) == 0 {
		t.Fatal("expected embedded workflows")
	}
	wf := app.ManifestData.Workflows[0]
	var reqFiles []string
	for _, slot := range wf.Slots {
		if slot.Optional {
			continue
		}
		spec := app.ManifestData.Models[slot.ModelID]
		p := filepath.Join(modelsDir, filepath.FromSlash(spec.Subdir), spec.Filename)
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		_ = os.WriteFile(p, []byte("weight"), 0o644)
		reqFiles = append(reqFiles, p)
	}
	if len(reqFiles) == 0 {
		t.Fatal("expected at least one required model slot")
	}

	// Case 1: weights ready, but ComfyUI-Henjicc node NOT installed -> Sync to PS disabled.
	inst := comfydetect.ComfyInstance{
		RootDir:          tmp,
		Kind:             "ComfyUI",
		ModelsDir:        modelsDir,
		WorkflowStoreDir: storeDir,
		Endpoint:         "http://127.0.0.1:8188",
		HenjiccInstalled: false,
		Running:          false,
	}
	app.SelectedWfID.Set(wf.ID)
	app.SetComfyInstance(&inst, false)
	app.ActiveTab.Set("models")

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()
	tester.Frame()

	if btn, ok := tester.AccessByRole(mui.RoleButton, "同步到 PS"); !ok || !btn.Disabled {
		t.Fatalf("expected Sync to PS disabled when node is not installed, ok=%v disabled=%v", ok, btn.Disabled)
	}

	// Case 2: node installed, but required weight missing -> Sync to PS disabled.
	_ = os.Remove(reqFiles[0])
	inst.HenjiccInstalled = true
	app.SetComfyInstance(&inst, false)
	tester.Frame()
	if btn, ok := tester.AccessByRole(mui.RoleButton, "同步到 PS"); !ok || !btn.Disabled {
		t.Fatalf("expected Sync to PS disabled when required weight is missing, ok=%v disabled=%v", ok, btn.Disabled)
	}

	// Case 3: node installed + all weights ready -> Sync to PS enabled, offline Open prompts confirm dialog.
	_ = os.WriteFile(reqFiles[0], []byte("weight"), 0o644)
	app.RefreshWorkflowMatches()
	tester.Frame()
	if btn, ok := tester.AccessByRole(mui.RoleButton, "同步到 PS"); !ok || btn.Disabled {
		t.Fatalf("expected Sync to PS enabled when node and weights are ready, ok=%v disabled=%v", ok, btn.Disabled)
	}

	mustClick(t, tester, "在 ComfyUI 中打开")
	tester.Advance(200 * time.Millisecond)
	if !app.OfflineOpenDialogOpen.Peek() {
		t.Fatal("expected offline Open in ComfyUI to trigger confirmation dialog")
	}
	mustClick(t, tester, "取消")
	tester.Advance(200 * time.Millisecond)
	if app.OfflineOpenDialogOpen.Peek() {
		t.Fatal("expected confirmation dialog to close on cancel")
	}

	// Case 4: already published & no template update -> hide bottom-right resync primary CTA,
	// and expose resync in left-list context menu.
	app.PublishedWfs.Set(map[string]bool{wf.ID: true})
	app.LocalWfStatus.Set(map[string]bridge.LocalWorkflowStatus{
		wf.ID: {Exists: true, InstalledVersion: wf.EffectiveTemplateVersion(), LatestVersion: wf.EffectiveTemplateVersion()},
	})
	tester.Frame()
	if _, hasResync := tester.AccessByRole(mui.RoleButton, "重新同步"); hasResync {
		t.Fatal("expected bottom-right resync button hidden when published with no template update")
	}
	if _, hasSync := tester.AccessByRole(mui.RoleButton, "同步到 PS"); hasSync {
		t.Fatal("expected bottom-right sync button hidden when published with no template update")
	}
	if _, hasOpen := tester.AccessByRole(mui.RoleButton, "在 ComfyUI 中打开"); !hasOpen {
		t.Fatal("expected Open in ComfyUI button to remain visible")
	}
	if err := tester.RightClick(wf.Name); err != nil {
		t.Fatalf("right-click workflow list item: %v", err)
	}
	tester.Advance(150 * time.Millisecond)
	if item, ok := tester.AccessByRole(mui.RoleMenuItem, "在 ComfyUI 中打开"); !ok || item.Disabled {
		t.Fatalf("expected enabled Open in ComfyUI context menu item, ok=%v disabled=%v", ok, item.Disabled)
	}
	if item, ok := tester.AccessByRole(mui.RoleMenuItem, "重新同步到 PS"); !ok || item.Disabled {
		t.Fatalf("expected enabled 重新同步到 PS context menu item, ok=%v disabled=%v", ok, item.Disabled)
	}
	tester.Key(0, mui.KeyEscape)
	tester.Advance(150 * time.Millisecond)

	// Case 5: template update available -> renders enabled "更新并同步" (and "备份并更新同步" when user-modified).
	app.LocalWfStatus.Set(map[string]bridge.LocalWorkflowStatus{
		wf.ID: {
			Exists:           true,
			InstalledVersion: 1,
			LatestVersion:    wf.EffectiveTemplateVersion() + 1,
			UpdateAvailable:  true,
		},
	})
	tester.Frame()
	if btn, ok := tester.AccessByRole(mui.RoleButton, "更新并同步"); !ok || btn.Disabled {
		t.Fatalf("expected enabled 更新并同步 button when template update is available, ok=%v disabled=%v", ok, btn.Disabled)
	}
	app.LocalWfStatus.Set(map[string]bridge.LocalWorkflowStatus{
		wf.ID: {
			Exists:           true,
			InstalledVersion: 1,
			LatestVersion:    wf.EffectiveTemplateVersion() + 1,
			UserModified:     true,
			UpdateAvailable:  true,
		},
	})
	tester.Frame()
	if btn, ok := tester.AccessByRole(mui.RoleButton, "备份并更新同步"); !ok || btn.Disabled {
		t.Fatalf("expected enabled 备份并更新同步 button when user-modified template has update, ok=%v disabled=%v", ok, btn.Disabled)
	}
	if _, hasDirectUpdate := tester.AccessByRole(mui.RoleButton, "更新并同步"); hasDirectUpdate {
		t.Fatal("expected direct 更新并同步 button hidden when user modified local workflow")
	}
	assertNoUntracked(t, tester)
}

func TestComfySyncAutoDetectNeverWritesAndAdoptsPSLoopback(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)

	comfyRoot := filepath.Join(tmp, "ComfyUI")
	for _, sub := range []string{"custom_nodes", "models"} {
		_ = os.MkdirAll(filepath.Join(comfyRoot, sub), 0o755)
	}
	_ = os.WriteFile(filepath.Join(comfyRoot, "main.py"), []byte(""), 0o644)

	makeStubInst := func(root, explicitEP string, running bool, liveEP string) comfydetect.ComfyInstance {
		ep := comfydetect.DefaultEndpoint
		if running && liveEP != "" {
			ep = liveEP
		} else if strings.TrimSpace(explicitEP) != "" {
			ep = strings.TrimSpace(explicitEP)
		}
		return comfydetect.ComfyInstance{
			RootDir:          root,
			Kind:             "ComfyUI",
			CustomNodesDir:   filepath.Join(root, "custom_nodes"),
			ModelsDir:        filepath.Join(root, "models"),
			ExtraPathsFile:   filepath.Join(root, "extra_model_paths.yaml"),
			WorkflowStoreDir: filepath.Join(root, "user", "default", "henjicc", "ps_workflows"),
			Endpoint:         ep,
			Running:          running,
		}
	}

	// 1. AutoDetectComfy must NEVER create comfyui-sync.json on startup scan.
	app := newTestApp()
	app.NoPrefs = false
	app.discoverComfy = func(string) []comfydetect.ComfyInstance {
		return []comfydetect.ComfyInstance{makeStubInst(comfyRoot, "", false, "")}
	}
	app.inspectComfy = func(root, explicitEP, _ string) comfydetect.ComfyInstance {
		return makeStubInst(root, explicitEP, false, "")
	}
	app.AutoDetectComfy()
	if _, ok := userprefs.LoadComfySync(); ok {
		t.Fatal("AutoDetectComfy must never create comfyui-sync.json")
	}

	// 2. PS plugin remote/LAN endpoint is neither adopted locally nor overwritten by RefreshComfy.
	if err := userprefs.SaveComfySync(userprefs.ComfySyncState{
		SchemaVersion:     userprefs.ComfySyncSchemaVersion,
		Endpoint:          "http://192.168.1.50:8188",
		EndpointUpdatedAt: 2000,
		UpdatedBy:         userprefs.ComfySyncByPSPlugin,
	}); err != nil {
		t.Fatalf("SaveComfySync remote: %v", err)
	}
	app.RefreshComfy()
	if app.ComfyEndpoint.Peek() == "http://192.168.1.50:8188" {
		t.Fatal("RefreshComfy must not adopt non-loopback remote endpoint as local ComfyUI")
	}
	if st, ok := userprefs.LoadComfySync(); !ok || st.Endpoint != "http://192.168.1.50:8188" || st.UpdatedBy != userprefs.ComfySyncByPSPlugin {
		t.Fatalf("RefreshComfy must not overwrite remote comfyui-sync.json, got %+v (ok=%v)", st, ok)
	}

	// 3. Newer PS plugin loopback endpoint is adopted when local ComfyUI has no running port conflict.
	if err := userprefs.SaveComfySync(userprefs.ComfySyncState{
		SchemaVersion:     userprefs.ComfySyncSchemaVersion,
		Endpoint:          "http://127.0.0.1:8199",
		EndpointUpdatedAt: 5000,
		UpdatedBy:         userprefs.ComfySyncByPSPlugin,
	}); err != nil {
		t.Fatalf("SaveComfySync loopback: %v", err)
	}
	app.RefreshComfy()
	if app.ComfyEndpoint.Peek() != "http://127.0.0.1:8199" {
		t.Fatalf("expected RefreshComfy to adopt PS loopback endpoint, got %q", app.ComfyEndpoint.Peek())
	}
	if app.Prefs.EndpointFor(comfyRoot) != "http://127.0.0.1:8199" || app.Prefs.ComfySyncSeenAt != 5000 {
		t.Fatalf("expected prefs to remember adopted endpoint & seen timestamp, got ep=%q seen=%d",
			app.Prefs.EndpointFor(comfyRoot), app.Prefs.ComfySyncSeenAt)
	}
	if st, ok := userprefs.LoadComfySync(); !ok || st.UpdatedBy != userprefs.ComfySyncByPSPlugin {
		t.Fatalf("RefreshComfy must not write back comfyui-sync.json, got %+v", st)
	}

	// 4. Active local ComfyUI running on another port blocks adopting a conflicting PS loopback port.
	if err := userprefs.SaveComfySync(userprefs.ComfySyncState{
		SchemaVersion:     userprefs.ComfySyncSchemaVersion,
		Endpoint:          "http://127.0.0.1:8200",
		EndpointUpdatedAt: 6000,
		UpdatedBy:         userprefs.ComfySyncByPSPlugin,
	}); err != nil {
		t.Fatalf("SaveComfySync conflicting loopback: %v", err)
	}
	app.inspectComfy = func(root, explicitEP, _ string) comfydetect.ComfyInstance {
		return makeStubInst(root, explicitEP, true, "http://127.0.0.1:8188")
	}
	app.RefreshComfy()
	if app.ComfyEndpoint.Peek() != "http://127.0.0.1:8188" {
		t.Fatalf("expected live running port 8188 to win on port conflict, got %q", app.ComfyEndpoint.Peek())
	}
	if app.Prefs.EndpointFor(comfyRoot) == "http://127.0.0.1:8200" {
		t.Fatal("must not persist conflicting PS loopback port while local ComfyUI runs on 8188")
	}
}

func TestComfySyncWritesOnTestConnectionAndWorkflowPublish(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)

	modelsDir := filepath.Join(tmp, "models")
	storeDir := filepath.Join(tmp, "user", "default", "henjicc", "ps_workflows")
	_ = os.MkdirAll(modelsDir, 0o755)
	_ = os.MkdirAll(storeDir, 0o755)

	app := newTestApp()
	app.NoPrefs = false
	wf := app.ManifestData.Workflows[0]
	for _, slot := range wf.Slots {
		if slot.Optional {
			continue
		}
		spec := app.ManifestData.Models[slot.ModelID]
		p := filepath.Join(modelsDir, filepath.FromSlash(spec.Subdir), spec.Filename)
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		_ = os.WriteFile(p, []byte("weight"), 0o644)
	}

	probeOnline := false
	baseInst := comfydetect.ComfyInstance{
		RootDir:          tmp,
		Kind:             "ComfyUI",
		ModelsDir:        modelsDir,
		ExtraPathsFile:   filepath.Join(tmp, "extra_model_paths.yaml"),
		WorkflowStoreDir: storeDir,
		Endpoint:         "http://127.0.0.1:8188",
		HenjiccInstalled: true,
	}
	app.inspectComfy = func(root, explicitEP, _ string) comfydetect.ComfyInstance {
		inst := baseInst
		inst.RootDir = root
		if strings.TrimSpace(explicitEP) != "" {
			inst.Endpoint = strings.TrimSpace(explicitEP)
		}
		inst.Running = probeOnline
		inst.BridgeAvailable = probeOnline
		return inst
	}
	app.SelectedWfID.Set(wf.ID)
	app.SetComfyInstance(&baseInst, false)
	app.ActiveTab.Set("comfy")

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()
	tester.Frame()

	// 1. Offline Test Connection must NOT write comfyui-sync.json.
	app.ComfyEndpoint.Set("http://127.0.0.1:8199/")
	tester.Frame()
	mustClick(t, tester, "测试连接")
	for deadline := time.Now().Add(2 * time.Second); app.ComfyScanning.Peek() && time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
	}
	tester.Frame()
	if _, ok := userprefs.LoadComfySync(); ok {
		t.Fatal("failed/offline Test Connection must not write comfyui-sync.json")
	}

	// 2. Successful Test Connection syncs endpoint without setting AutoEnableAt.
	probeOnline = true
	mustClick(t, tester, "测试连接")
	for deadline := time.Now().Add(2 * time.Second); app.ComfyScanning.Peek() && time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
	}
	tester.Frame()
	st, ok := userprefs.LoadComfySync()
	if !ok || st.Endpoint != "http://127.0.0.1:8199" || st.AutoEnableAt != 0 || st.UpdatedBy != userprefs.ComfySyncByInstaller {
		t.Fatalf("expected Test Connection to write endpoint without AutoEnableAt, got %+v (ok=%v)", st, ok)
	}

	// 3. Workflow publish (offline PublishOffline) persists ComfyEndpoint to Prefs AND sets AutoEnableAt.
	offlineInst := baseInst
	offlineInst.Endpoint = "http://127.0.0.1:8199"
	app.SetComfyInstance(&offlineInst, false)
	app.ComfyEndpoint.Set("http://127.0.0.1:8201/")
	app.ActiveTab.Set("models")
	tester.Frame()

	mustClick(t, tester, "同步到 PS")
	for deadline := time.Now().Add(2 * time.Second); app.ModelsBusy.Peek() && time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
	}
	tester.Frame()

	if gotEP := app.Prefs.EndpointFor(tmp); gotEP != "http://127.0.0.1:8201" {
		t.Fatalf("expected publishWorkflowToBridge to persist endpoint in Prefs, got %q", gotEP)
	}
	st, ok = userprefs.LoadComfySync()
	if !ok || st.Endpoint != "http://127.0.0.1:8201" || st.AutoEnableAt <= 0 || st.UpdatedBy != userprefs.ComfySyncByInstaller {
		t.Fatalf("expected publishWorkflowToBridge to write endpoint + AutoEnableAt, got %+v (ok=%v)", st, ok)
	}
	assertNoUntracked(t, tester)
}

func TestResetDialogFlowAndManagerMemoryReset(t *testing.T) {
	app := newTestApp()
	psRefreshed := 0
	comfyDetected := 0
	app.discoverPS = func() []psdetect.PSInstance {
		psRefreshed++
		return nil
	}
	app.discoverComfy = func(string) []comfydetect.ComfyInstance {
		comfyDetected++
		return nil
	}

	gotOptsCh := make(chan datareset.Options, 2)
	app.executeReset = func(opts datareset.Options) (datareset.Result, error) {
		gotOptsCh <- opts
		return datareset.Result{ManagerReset: opts.ResetManager}, nil
	}

	// Pre-populate manager memory state to confirm full cleanup on manager reset.
	app.Prefs = userprefs.Prefs{
		ComfyRoot:       `D:\FakeComfy`,
		CustomPSDirs:    []string{`D:\FakePS`},
		ComfySyncSeenAt: 999,
		ComfyEndpoints:  map[string]string{`d:\fakecomfy`: "http://127.0.0.1:8199"},
		ComfyLaunchers:  map[string]string{`d:\fakecomfy`: `D:\FakeComfy\run.bat`},
		ConfirmedModels: map[string]map[string]string{"wf1": {"slot1": "m.safetensors"}},
	}
	app.customPSDirs = []string{`D:\FakePS`}
	app.FuzzyConfirmed = map[string]map[string]string{"wf1": {"slot1": "m.safetensors"}}
	app.FuzzyDraft = map[string]*mui.Signal[string]{"wf1::slot1": mui.NewSignal("m.safetensors")}
	app.ComfyInstance.Set(&comfydetect.ComfyInstance{RootDir: `D:\FakeComfy`, Endpoint: "http://127.0.0.1:8199"})
	app.ComfyEndpoint.Set("http://127.0.0.1:8199")
	app.ComfyLauncherPick.Set("run.bat")
	app.PublishedWfs.Set(map[string]bool{"wf1": true})
	app.LocalWfStatus.Set(map[string]bridge.LocalWorkflowStatus{"wf1": {Exists: true}})
	app.DismissedPluginVer = "1.1.0"
	app.DismissedNodeVer = "1.2.0"

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()

	// 1. UpdateDownloading disables the "重置数据" button inside About & Update dialog.
	app.UpdateDialogOpen.Set(true)
	app.UpdateDownloading.Set(true)
	tester.Advance(200 * time.Millisecond)
	if btn, ok := tester.AccessByRole(mui.RoleButton, "重置数据"); !ok || !btn.Disabled {
		t.Fatalf("expected 重置数据 disabled while update downloading, ok=%v disabled=%v", ok, btn.Disabled)
	}
	app.UpdateDownloading.Set(false)
	tester.Frame()

	// 2. Clicking "重置数据" closes About dialog, resets checkboxes to false, and opens Reset dialog.
	app.ResetOptManager.Set(true) // ensure stale checked state is wiped on open
	mustClick(t, tester, "重置数据")
	tester.Advance(200 * time.Millisecond)
	if app.UpdateDialogOpen.Peek() || !app.ResetDialogOpen.Peek() {
		t.Fatalf("expected transition UpdateDialog->ResetDialog, update=%v reset=%v", app.UpdateDialogOpen.Peek(), app.ResetDialogOpen.Peek())
	}
	if app.ResetOptManager.Peek() || app.ResetOptPluginSettings.Peek() || app.ResetOptPluginAPIKeys.Peek() {
		t.Fatal("expected all reset options to default to false when opening dialog")
	}
	if btn, ok := tester.AccessByRole(mui.RoleButton, "重置"); !ok || !btn.Disabled {
		t.Fatalf("expected 确认重置 disabled when nothing is selected, ok=%v disabled=%v", ok, btn.Disabled)
	}

	// 3. Toggling high-risk API keys option switches button label to "重置" and enables it.
	mustClick(t, tester, "PS 插件 API Key")
	if btn, ok := tester.AccessByRole(mui.RoleButton, "重置"); !ok || btn.Disabled {
		t.Fatalf("expected enabled 重置 when API keys option is checked, ok=%v disabled=%v", ok, btn.Disabled)
	}
	// Uncheck API keys and check manager reset only.
	mustClick(t, tester, "PS 插件 API Key")
	mustClick(t, tester, "安装器设置与缓存")
	if btn, ok := tester.AccessByRole(mui.RoleButton, "重置"); !ok || btn.Disabled {
		t.Fatalf("expected enabled 确认重置 for manager reset, ok=%v disabled=%v", ok, btn.Disabled)
	}

	// 4. Confirming executes reset, wipes App memory state, and triggers RefreshPS + AutoDetectComfy.
	mustClick(t, tester, "重置")
	select {
	case got := <-gotOptsCh:
		if !got.ResetManager || got.ResetPluginSettings || got.ResetPluginAPIKeys {
			t.Fatalf("unexpected executeReset options: %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for executeReset")
	}
	for deadline := time.Now().Add(2 * time.Second); (app.ResetBusy.Peek() || app.ResetDialogOpen.Peek()) && time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
	}
	tester.Advance(200 * time.Millisecond)

	if app.ResetDialogOpen.Peek() {
		t.Fatal("expected reset dialog to close after success")
	}
	if app.Prefs.ComfyRoot != "" || len(app.Prefs.CustomPSDirs) != 0 {
		t.Fatalf("expected Prefs cleared, got %+v", app.Prefs)
	}
	if len(app.customPSDirs) != 0 || len(app.FuzzyConfirmed) != 0 || len(app.FuzzyDraft) != 0 {
		t.Fatalf("expected customPSDirs/FuzzyConfirmed/FuzzyDraft cleared")
	}
	if app.ComfyInstance.Peek() != nil || app.ComfyEndpoint.Peek() != comfydetect.DefaultEndpoint || app.ComfyLauncherPick.Peek() != "" {
		t.Fatalf("expected Comfy state reset, inst=%v ep=%q pick=%q", app.ComfyInstance.Peek(), app.ComfyEndpoint.Peek(), app.ComfyLauncherPick.Peek())
	}
	if len(app.PublishedWfs.Peek()) != 0 || len(app.LocalWfStatus.Peek()) != 0 || app.DismissedPluginVer != "" || app.DismissedNodeVer != "" {
		t.Fatalf("expected workflow status and dismissed versions cleared")
	}
	if psRefreshed == 0 || comfyDetected == 0 {
		t.Fatalf("expected RefreshPS (%d) and AutoDetectComfy (%d) to run after manager reset", psRefreshed, comfyDetected)
	}

	// 5. Verify warning notice and toast copy matrix across OS and PS running states.
	if got := resetPSWarningNotice(false, true, "windows"); got != "" {
		t.Fatalf("expected no warning when plugin unchecked, got %q", got)
	}
	if got := resetPSWarningNotice(true, true, "windows"); got != "重启 Photoshop 后生效" {
		t.Fatalf("unexpected running warning: %q", got)
	}
	if got := resetPSWarningNotice(true, false, "windows"); got != "" {
		t.Fatalf("expected no warning on Windows when PS offline, got %q", got)
	}
	if got := resetPSWarningNotice(true, false, "darwin"); got != "" {
		t.Fatalf("expected no warning on macOS when PS offline, got %q", got)
	}
	if got := resetPSWarningNotice(true, false, "linux"); got != "重启 Photoshop 后生效" {
		t.Fatalf("unexpected non-scanning OS warning: %q", got)
	}
	if got := buildResetToast(false, true); got != "已重置" {
		t.Fatalf("unexpected manager-only toast: %q", got)
	}
	if got := buildResetToast(true, true); got != "重启 Photoshop 后完成重置" {
		t.Fatalf("unexpected plugin running toast: %q", got)
	}
	if got := buildResetToast(true, false); got != "下次启动 Photoshop 时完成重置" {
		t.Fatalf("unexpected plugin offline toast: %q", got)
	}

	assertNoUntracked(t, tester)
}

func TestModelsInlineDownloadSharedWeightPauseResumeAndQueueCancel(t *testing.T) {
	tmp := t.TempDir()
	modelsDir := filepath.Join(tmp, "models")
	storeDir := filepath.Join(tmp, "user", "default", "henjicc", "ps_workflows")
	_ = os.MkdirAll(modelsDir, 0o755)
	_ = os.MkdirAll(storeDir, 0o755)

	app := newTestApp()

	// Dynamically locate two workflows that share a required model weight.
	var wfA, wfB manifest.WorkflowSpec
	var sharedModelID string
	usedBy := map[string][]manifest.WorkflowSpec{}
	for _, wf := range app.ManifestData.Workflows {
		seenInWf := map[string]bool{}
		for _, sl := range wf.Slots {
			if sl.Optional || seenInWf[sl.ModelID] {
				continue
			}
			seenInWf[sl.ModelID] = true
			usedBy[sl.ModelID] = append(usedBy[sl.ModelID], wf)
		}
	}
	for mid, wfs := range usedBy {
		if len(wfs) >= 2 {
			sharedModelID = mid
			wfA, wfB = wfs[0], wfs[1]
			break
		}
	}
	if sharedModelID == "" {
		t.Fatal("expected at least one shared model weight across workflows in manifest")
	}

	// Pre-populate every other required weight of wfA so only the shared weight is missing in wfA.
	for _, sl := range wfA.Slots {
		if sl.ModelID == sharedModelID {
			continue
		}
		spec := app.ManifestData.Models[sl.ModelID]
		p := filepath.Join(modelsDir, filepath.FromSlash(spec.Subdir), spec.Filename)
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		_ = os.WriteFile(p, []byte("ready"), 0o644)
	}
	sharedSpec := app.ManifestData.Models[sharedModelID]
	sharedDest := filepath.Join(modelsDir, filepath.FromSlash(sharedSpec.Subdir), sharedSpec.Filename)

	inst := comfydetect.ComfyInstance{
		RootDir:          tmp,
		Kind:             "ComfyUI",
		ModelsDir:        modelsDir,
		WorkflowStoreDir: storeDir,
		Endpoint:         "http://127.0.0.1:8188",
		HenjiccInstalled: true,
	}

	var mu sync.Mutex
	runCount := 0
	startedCh := make(chan int, 4)
	app.downloadModel = func(ctx context.Context, req downloader.Request) error {
		mu.Lock()
		runCount++
		cur := runCount
		mu.Unlock()

		_ = os.MkdirAll(filepath.Dir(req.DestPath), 0o755)
		partBytes := make([]byte, 4096)
		_ = os.WriteFile(req.DestPath+".part", partBytes, 0o644)

		total := req.ExpectedSize
		if total <= 0 {
			total = 10 * 1024 * 1024 * 1024
		}
		done := (total*42 + 99) / 100
		if req.OnProgress != nil {
			req.OnProgress(downloader.Progress{
				BytesDone:    done,
				TotalBytes:   total,
				SpeedBps:     18.5 * 1024 * 1024,
				ActiveMirror: "modelscope",
				Status:       downloader.StatusDownloading,
			})
		}
		startedCh <- cur
		<-ctx.Done()
		// Emit a stale progress update after cancellation to ensure it never overwrites Paused.
		if req.OnProgress != nil {
			req.OnProgress(downloader.Progress{
				BytesDone:    done + 1024,
				TotalBytes:   total,
				SpeedBps:     20 * 1024 * 1024,
				ActiveMirror: "modelscope",
				Status:       downloader.StatusDownloading,
			})
		}
		return ctx.Err()
	}

	app.SelectedWfID.Set(wfA.ID)
	app.SetComfyInstance(&inst, false)
	app.ActiveTab.Set("models")

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()
	tester.Frame()

	waitUntil := func(cond func() bool, msg string) {
		t.Helper()
		for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
			tester.Frame()
			if cond() {
				return
			}
		}
		t.Fatal(msg)
	}

	// 1. Click inline download button on the missing shared weight in wfA.
	dlBtnLabel := strings.TrimSpace("下载 " + formatBytesGB(sharedSpec.SizeBytes))
	mustClick(t, tester, dlBtnLabel)
	select {
	case <-startedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for download worker start")
	}
	waitUntil(func() bool {
		return tester.HasText("42%") && tester.HasText("18.5 MB/s")
	}, "expected inline card to display 42% progress and speed")

	// Queue dialog must NOT be forced open; footer button disables as "下载中".
	if app.QueueOpen.Peek() {
		t.Fatal("expected inline download not to force open the download queue modal")
	}
	if btn, ok := tester.AccessByRole(mui.RoleButton, "下载中"); !ok || !btn.Disabled {
		t.Fatalf("expected footer button to disable as 下载中 when all missing weights are active, ok=%v disabled=%v", ok, btn.Disabled)
	}
	if !tester.HasText("下载中 42%") {
		t.Fatal("expected workflow list item to show compact 下载中 42% status")
	}

	// 2. Switch to wfB (sharing the same weight) -> inline card must also show live progress & controls!
	app.SelectedWfID.Set(wfB.ID)
	app.RefreshWorkflowMatches()
	tester.Frame()
	if !tester.HasText("42%") || !tester.HasText("18.5 MB/s") {
		t.Fatal("expected shared weight in workflow B to display matching inline download progress")
	}

	// 3. Click inline Pause directly on wfB's weight card -> immediate Paused state with 继续 & 取消.
	mustClick(t, tester, "暂停")
	waitUntil(func() bool {
		dls := app.Downloads.Peek()
		return len(dls) == 1 && dls[0].Status == downloader.StatusPaused
	}, "expected inline Pause to transition task to Paused")
	if !app.dlMgr.WaitIdle(500 * time.Millisecond) {
		t.Fatal("expected worker to exit promptly after inline Pause")
	}
	tester.Frame()
	if _, ok := tester.AccessByRole(mui.RoleButton, "继续"); !ok {
		t.Fatal("expected inline 继续 button after pausing")
	}
	if _, ok := tester.AccessByRole(mui.RoleButton, "取消"); !ok {
		t.Fatal("expected inline 取消 button after pausing")
	}
	if !tester.HasText("已暂停") {
		t.Fatal("expected paused indicator text")
	}
	if _, err := os.Stat(sharedDest + ".part"); err != nil {
		t.Fatalf("expected .part file preserved after pause: %v", err)
	}

	// 4. Resume inline -> worker restarts cleanly.
	mustClick(t, tester, "继续")
	select {
	case n := <-startedCh:
		if n < 2 {
			t.Fatalf("expected resumed run count >= 2, got %d", n)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for resumed download worker")
	}
	waitUntil(func() bool {
		dls := app.Downloads.Peek()
		return len(dls) == 1 && dls[0].Status == downloader.StatusDownloading
	}, "expected resumed download to enter Downloading")

	// 5. Open download queue dialog, test Pause even when a progress tick lands between
	// PointerDown and PointerUp (verifying buttons are NOT recreated on progress updates),
	// then test Cancel -> clears queue, removes `.part`, restores badges.
	app.QueueOpen.Set(true)
	tester.Advance(200 * time.Millisecond)
	pauseRect, ok := tester.Find("暂停")
	if !ok {
		t.Fatal("expected 暂停 button inside download queue dialog")
	}
	pauseCenter := mui.Point{X: pauseRect.X + pauseRect.W/2, Y: pauseRect.Y + pauseRect.H/2}
	tester.Press(pauseCenter, 0)
	// Simulate an in-flight progress update arriving mid-click.
	curDls := append([]DownloadItem(nil), app.Downloads.Peek()...)
	curDls[0].BytesDone = (curDls[0].TotalBytes*48 + 99) / 100
	curDls[0].SpeedBps = 21.3 * 1024 * 1024
	app.Downloads.Set(curDls)
	tester.Frame()
	tester.Release(pauseCenter)
	tester.Frame()
	if !app.dlMgr.WaitIdle(500 * time.Millisecond) {
		t.Fatal("expected queue modal Pause to stop worker promptly even with mid-click progress update")
	}
	tester.Frame()
	if dls := app.Downloads.Peek(); len(dls) != 1 || dls[0].Status != downloader.StatusPaused {
		t.Fatalf("expected Paused status after queue modal Pause, got %+v", dls)
	}
	mustClick(t, tester, "取消")
	tester.Frame()
	if len(app.Downloads.Peek()) != 0 {
		t.Fatalf("expected queue emptied after Cancel, got %+v", app.Downloads.Peek())
	}
	if !tester.HasText("暂无下载任务") {
		t.Fatal("expected empty queue placeholder after canceling last task")
	}
	waitUntil(func() bool {
		_, err := os.Stat(sharedDest + ".part")
		return os.IsNotExist(err)
	}, "expected .part file deleted after Cancel")

	app.QueueOpen.Set(false)
	tester.Advance(200 * time.Millisecond)
	app.SelectedWfID.Set(wfA.ID)
	app.RefreshWorkflowMatches()
	tester.Frame()
	if _, ok := tester.AccessByRole(mui.RoleButton, dlBtnLabel); !ok {
		t.Fatalf("expected model slot card to restore %q button after Cancel", dlBtnLabel)
	}
	if downloadQueueBadge(app.Downloads.Peek()) != "" {
		t.Fatal("expected download queue badge to clear after Cancel")
	}
	assertNoUntracked(t, tester)
}

func TestModelsEnqueueAllMissingQueuedAndFailedCancel(t *testing.T) {
	tmp := t.TempDir()
	modelsDir := filepath.Join(tmp, "models")
	storeDir := filepath.Join(tmp, "user", "default", "henjicc", "ps_workflows")
	_ = os.MkdirAll(modelsDir, 0o755)
	_ = os.MkdirAll(storeDir, 0o755)

	app := newTestApp()
	var wf manifest.WorkflowSpec
	for _, cand := range app.ManifestData.Workflows {
		reqCount := 0
		for _, sl := range cand.Slots {
			if !sl.Optional {
				reqCount++
			}
		}
		if reqCount >= 2 {
			wf = cand
			break
		}
	}
	if wf.ID == "" {
		t.Fatal("expected workflow with at least 2 required slots")
	}

	inst := comfydetect.ComfyInstance{
		RootDir:          tmp,
		Kind:             "ComfyUI",
		ModelsDir:        modelsDir,
		WorkflowStoreDir: storeDir,
		Endpoint:         "http://127.0.0.1:8188",
		HenjiccInstalled: true,
	}

	var mu sync.Mutex
	failNext := false
	started := make(chan string, 4)
	app.downloadModel = func(ctx context.Context, req downloader.Request) error {
		mu.Lock()
		shouldFail := failNext
		mu.Unlock()
		if shouldFail {
			return errors.New("模拟镜像源超时")
		}
		started <- filepath.Base(req.DestPath)
		if req.OnProgress != nil {
			req.OnProgress(downloader.Progress{
				BytesDone:    100,
				TotalBytes:   1000,
				SpeedBps:     5 * 1024 * 1024,
				ActiveMirror: "hf-mirror",
				Status:       downloader.StatusDownloading,
			})
		}
		<-ctx.Done()
		return ctx.Err()
	}

	app.SelectedWfID.Set(wf.ID)
	app.SetComfyInstance(&inst, false)
	app.ActiveTab.Set("models")

	tester := mui.NewTester(app.View, 900, 600)
	defer tester.Close()
	tester.Frame()

	// 1. Click footer "下载缺少的模型" -> first slot Downloading, second slot Queued ("等待下载"), button disabled.
	mustClick(t, tester, "下载缺少的模型")
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for first queued model to start")
	}
	for deadline := time.Now().Add(time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
		if tester.HasText("等待下载") && tester.HasText("10%") {
			break
		}
	}
	if !tester.HasText("等待下载") {
		t.Fatal("expected second missing weight to render inline 等待下载 state")
	}
	if btn, ok := tester.AccessByRole(mui.RoleButton, "下载中"); !ok || !btn.Disabled {
		t.Fatalf("expected footer button disabled as 下载中 while all missing slots are queued/active, ok=%v disabled=%v", ok, btn.Disabled)
	}

	// Cancel all active/queued items via manager to prepare a clean failed-item UI check.
	for _, it := range app.Downloads.Peek() {
		app.dlMgr.Cancel(it.ID)
	}
	app.dlMgr.WaitIdle(500 * time.Millisecond)
	app.syncDownloadsFromManager()
	tester.Frame()

	// 2. Trigger a failed download and verify inline 重试 & 取消 controls.
	mu.Lock()
	failNext = true
	mu.Unlock()
	mustClick(t, tester, "下载缺少的模型")
	if !app.dlMgr.WaitIdle(2 * time.Second) {
		t.Fatal("timed out waiting for failed downloads to settle")
	}
	for deadline := time.Now().Add(time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
		if tester.HasText("模拟镜像源超时") {
			break
		}
	}
	if _, ok := tester.AccessByRole(mui.RoleButton, "重试"); !ok {
		t.Fatal("expected inline 重试 button on failed weight card")
	}
	if _, ok := tester.AccessByRole(mui.RoleButton, "取消"); !ok {
		t.Fatal("expected inline 取消 button on failed weight card")
	}
	assertNoUntracked(t, tester)
}

func TestComfyDeepProbeMultiInstancePickerAndStaleGuard(t *testing.T) {
	tmp := t.TempDir()
	rootA := filepath.Join(tmp, "ComfyUI-A")
	rootB := filepath.Join(tmp, "ComfyUI-B")
	for _, r := range []string{rootA, rootB} {
		_ = os.MkdirAll(filepath.Join(r, "custom_nodes"), 0o755)
		_ = os.MkdirAll(filepath.Join(r, "models"), 0o755)
	}

	app := newTestApp()
	app.ActiveTab.Set("comfy")
	app.inspectComfy = func(root, explicitEP, _ string) comfydetect.ComfyInstance {
		return comfydetect.ComfyInstance{
			RootDir:          root,
			Kind:             "整合包环境",
			CustomNodesDir:   filepath.Join(root, "custom_nodes"),
			ModelsDir:        filepath.Join(root, "models"),
			ExtraPathsFile:   filepath.Join(root, "extra_model_paths.yaml"),
			WorkflowStoreDir: filepath.Join(root, "user", "default", "henjicc", "ps_workflows"),
			Endpoint:         comfydetect.DefaultEndpoint,
		}
	}

	var capturedCtx *mui.Context
	tester := mui.NewTester(func() {
		capturedCtx = mui.Current()
		app.View()
	}, 900, 600)
	defer tester.Close()
	tester.Frame()

	// 1. Multi-instance probe opens picker dialog and selecting one connects it.
	app.probeComfy = func(_ context.Context, _ string) comfydetect.ProbeResult {
		return comfydetect.ProbeResult{
			Candidates: []comfydetect.ComfyCandidate{
				{RootDir: rootA, Kind: "源码 / Conda 环境", Version: "0.52.0", Running: true},
				{RootDir: rootB, Kind: "整合包环境", Version: "0.51.0", HenjiccInstalled: true},
			},
		}
	}
	app.probeAndSelectComfy(capturedCtx, tmp, false, false)
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
		if app.ComfyPickerOpen.Peek() && !app.ComfyScanning.Peek() {
			break
		}
	}
	tester.Advance(200 * time.Millisecond)
	if !app.ComfyPickerOpen.Peek() {
		t.Fatal("expected multi-instance probe to open ComfyPickerOpen dialog")
	}
	mustClick(t, tester, rootB)
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
		if cur := app.ComfyInstance.Peek(); cur != nil && samePathFold(cur.RootDir, rootB) {
			break
		}
	}
	tester.Advance(200 * time.Millisecond)
	if app.ComfyPickerOpen.Peek() {
		t.Fatal("expected selecting a candidate to close ComfyPickerOpen dialog")
	}
	if cur := app.ComfyInstance.Peek(); cur == nil || !samePathFold(cur.RootDir, rootB) {
		t.Fatalf("expected ComfyInstance set to %q, got %+v", rootB, cur)
	}

	// 2. Empty-dir failure reports diagnostic message without clearing connected ComfyInstance.
	app.probeComfy = func(_ context.Context, _ string) comfydetect.ProbeResult {
		return comfydetect.ProbeResult{
			Reason:  comfydetect.ProbeFailEmptyDir,
			Message: "所选目录为空，请选择已安装的 ComfyUI 目录",
		}
	}
	app.probeAndSelectComfy(capturedCtx, filepath.Join(tmp, "empty"), false, false)
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
		if !app.ComfyScanning.Peek() && app.ComfyStatusMsg.Peek() != "" {
			break
		}
	}
	if !strings.Contains(app.ComfyStatusMsg.Peek(), "为空") {
		t.Fatalf("expected empty-dir diagnostic status, got %q", app.ComfyStatusMsg.Peek())
	}
	if cur := app.ComfyInstance.Peek(); cur == nil || !samePathFold(cur.RootDir, rootB) {
		t.Fatalf("failed probe must preserve existing ComfyInstance %q, got %+v", rootB, cur)
	}

	// 3. Stale slow probe must not overwrite a newer probe result.
	releaseStale := make(chan struct{})
	staleStarted := make(chan struct{})
	app.probeComfy = func(_ context.Context, p string) comfydetect.ProbeResult {
		if p == "stale" {
			close(staleStarted)
			<-releaseStale
			return comfydetect.ProbeResult{Candidates: []comfydetect.ComfyCandidate{{RootDir: rootB, Kind: "旧结果"}}}
		}
		return comfydetect.ProbeResult{Candidates: []comfydetect.ComfyCandidate{{RootDir: rootA, Kind: "新结果"}}}
	}
	app.probeAndSelectComfy(capturedCtx, "stale", false, false)
	<-staleStarted
	app.probeAndSelectComfy(capturedCtx, "fresh", false, false)
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
		if cur := app.ComfyInstance.Peek(); cur != nil && samePathFold(cur.RootDir, rootA) && !app.ComfyScanning.Peek() {
			break
		}
	}
	close(releaseStale)
	time.Sleep(30 * time.Millisecond)
	tester.Frame()
	if cur := app.ComfyInstance.Peek(); cur == nil || !samePathFold(cur.RootDir, rootA) {
		t.Fatalf("stale probe overwrote newer selection: got %+v, want %q", cur, rootA)
	}

	// 4. First-launch AutoDetectComfy with multiple discovered instances exposes the header switcher button.
	app.ComfyInstance.Set(nil)
	app.Prefs.ComfyRoot = ""
	app.discoverComfy = func(string) []comfydetect.ComfyInstance {
		return []comfydetect.ComfyInstance{
			app.inspectComfy(rootA, "", ""),
			app.inspectComfy(rootB, "", ""),
		}
	}
	app.AutoDetectComfy()
	tester.Frame()
	if _, ok := tester.AccessByRole(mui.RoleButton, "切换实例 (2)"); !ok {
		t.Fatal("expected 切换实例 (2) header button when AutoDetectComfy discovers multiple instances")
	}
	assertNoUntracked(t, tester)
}

func TestNativeCompanionPreflightVersionDisplayLegacyUXPCleanupAndNoUACUpdate(t *testing.T) {
	withAppVersion(t, "1.1.0")
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)

	psDir := makeSyntheticPS(t, tmp, "Adobe Photoshop 2026", "0.2.3")
	inst := mustAddPS(t, psDir)
	inst.NeedsAdmin = true

	app := newTestApp()
	app.NoPrefs = false
	app.ActiveTab.Set("ps")
	app.installedCompanionVersion = func() string { return "1.1.0" }
	app.inspectPreflight = func() psdetect.PreflightEnv {
		return psdetect.PreflightEnv{
			WebView2Available:   false,
			CcxConflictDetected: true,
			CcxPluginInfoPath:   filepath.Join(tmp, "Adobe", "UXP", "PluginsInfo", "v1", "PS.json"),
		}
	}
	app.discoverPS = func() []psdetect.PSInstance { return []psdetect.PSInstance{inst} }
	app.RefreshPS()

	var capturedCtx *mui.Context
	tester := mui.NewTester(func() {
		capturedCtx = mui.Current()
		app.View()
	}, 900, 600)
	defer tester.Close()
	tester.Frame()

	// 1. Native Go companion requires zero WebView2: missing WebView2 must not show warning.
	if tester.HasText("WebView2") {
		t.Fatal("native companion installer must not warn about missing WebView2")
	}

	// 2. Upgrading legacy UXP to Companion installs bridge, removes old UXP folder, and cleans CCX.
	var capturedPlan psdeploy.OpPlan
	var capturedAdmin bool
	companionDeployed := false
	app.executePSPlan = func(plan psdeploy.OpPlan, _ psdeploy.PayloadSource, requireAdmin bool) ([]psdeploy.OpResult, error) {
		capturedPlan = plan
		capturedAdmin = requireAdmin
		return nil, nil
	}
	app.deployCompanion = func(psdeploy.PayloadSource) (string, error) {
		companionDeployed = true
		return filepath.Join(tmp, "henji-companion.exe"), nil
	}
	done := make(chan error, 1)
	app.runPSInstall(capturedCtx, func(err error) { done <- err })
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("legacy UXP -> companion install failed: %v", err)
			}
			goto afterInstall
		default:
		}
	}
	t.Fatal("timed out waiting for legacy UXP -> companion install")

afterInstall:
	if !companionDeployed || !capturedAdmin {
		t.Fatalf("expected companion deployed (%v) with admin (%v)", companionDeployed, capturedAdmin)
	}
	kinds := map[string]bool{}
	for _, act := range capturedPlan.Actions {
		kinds[act.Kind] = true
	}
	if !kinds["install_bridge"] || !kinds["uninstall"] || !kinds["clean_ccx"] {
		t.Fatalf("expected install_bridge + legacy UXP uninstall + clean_ccx, got actions %+v", capturedPlan.Actions)
	}

	// 3. Installed companion status displays product version (v1.1.0), not internal bridge version.
	instUpToDate := mustAddPS(t, makeSyntheticPS(t, tmp, "Adobe Photoshop 2025", ""))
	instUpToDate.BridgeInstalledVersion = psbridge.PinnedManifest().Version
	instUpToDate.NeedsAdmin = true
	if text, isUpd, isOK := app.psInstalledStatusText(instUpToDate); text != "已安装 v1.1.0" || isUpd || !isOK {
		t.Fatalf("expected 已安装 v1.1.0, got (%q, isUpd=%v, isOK=%v)", text, isUpd, isOK)
	}

	// 4. Companion-only update (bridge already pinned) skips PS file ops and requires no UAC.
	app.installedCompanionVersion = func() string { return "1.0.0" }
	app.inspectPreflight = func() psdetect.PreflightEnv { return psdetect.PreflightEnv{} }
	app.PsInstances.Set(nil)
	app.discoverPS = func() []psdetect.PSInstance { return []psdetect.PSInstance{instUpToDate} }
	app.RefreshPS()
	tester.Frame()
	if sum := app.selectedPSStats(); sum.SelectedUpdate != 1 || sum.NeedsAdmin {
		t.Fatalf("expected companion-only update with NeedsAdmin=false, got %+v", sum)
	}
	execCalled := false
	companionDeployed = false
	app.executePSPlan = func(psdeploy.OpPlan, psdeploy.PayloadSource, bool) ([]psdeploy.OpResult, error) {
		execCalled = true
		return nil, nil
	}
	done2 := make(chan error, 1)
	app.runPSInstall(capturedCtx, func(err error) { done2 <- err })
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		tester.Frame()
		select {
		case err := <-done2:
			if err != nil {
				t.Fatalf("companion-only update failed: %v", err)
			}
			goto afterUpdate
		default:
		}
	}
	t.Fatal("timed out waiting for companion-only update")

afterUpdate:
	if execCalled || !companionDeployed {
		t.Fatalf("expected companion-only update to skip executePSPlan (called=%v) and deploy companion (%v)", execCalled, companionDeployed)
	}
	assertNoUntracked(t, tester)
}
