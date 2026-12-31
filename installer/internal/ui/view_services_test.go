package ui

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	mui "github.com/egoist/mygo/ui"

	installerAssets "github.com/henjicc/henji-ai-ps/installer/assets"
	"github.com/henjicc/henji-ai-ps/installer/internal/companionsync"
	"github.com/henjicc/henji-ai-ps/installer/internal/exthost"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

type testMemSecrets struct {
	data map[string][]byte
}

func (m *testMemSecrets) Get(key string) ([]byte, error) {
	v, ok := m.data[key]
	if !ok {
		return nil, os.ErrNotExist
	}
	return append([]byte(nil), v...), nil
}

func (m *testMemSecrets) Set(key string, val []byte) error {
	m.data[key] = append([]byte(nil), val...)
	return nil
}

func (m *testMemSecrets) Delete(key string) error {
	delete(m.data, key)
	return nil
}

func TestNewVectorIconsAndProviderBrandSVGsSupported(t *testing.T) {
	for i, svg := range []*mui.SVG{
		svgEye, svgEyeOff, svgExternalLink, svgLink, svgPuzzle,
		svgBook, svgUpload, svgChevronLeft, svgChevronRight, svgChevronDown,
		svgQQGroupQR, svgHJPSFile,
	} {
		if svg == nil || len(svg.Unsupported()) > 0 {
			t.Fatalf("new svg[%d] invalid or has unsupported features", i)
		}
	}
	for _, p := range companionsync.CloudProviders() {
		svg := providerIconSVG(p.ID)
		if svg == nil || len(svg.Unsupported()) > 0 {
			t.Fatalf("provider %q SVG missing or has unsupported features", p.ID)
		}
	}
	hjpsRaw, err := installerAssets.FS.ReadFile("hjps-file.svg")
	if err != nil {
		t.Fatalf("read hjps-file.svg: %v", err)
	}
	hjpsSVG, err := mui.ParseSVG(hjpsRaw)
	if err != nil || len(hjpsSVG.Unsupported()) > 0 {
		t.Fatalf("hjps-file.svg invalid or unsupported features: err=%v unsup=%v", err, hjpsSVG.Unsupported())
	}
}

func TestCenteredTopTabsQuickJumpsAndServicesFlow(t *testing.T) {
	tmp := t.TempDir()
	sec := &testMemSecrets{data: map[string][]byte{}}
	store := companionsync.NewStore(filepath.Join(tmp, "companion"), filepath.Join(tmp, "extensions"), sec)

	app := newTestApp()
	app.SyncStore = store
	psDir := makeSyntheticPS(t, tmp, "Adobe Photoshop 2026", "")
	app.discoverPS = func() []psdetect.PSInstance { return []psdetect.PSInstance{mustAddPS(t, psDir)} }
	app.RefreshPS()
	app.RefreshServices()

	tester := mui.NewTester(app.View, 960, 640)
	defer tester.Close()

	if AppTitle != "痕迹AI - PS版" {
		t.Fatalf("AppTitle = %q, want 痕迹AI - PS版", AppTitle)
	}

	// Verify centered top tabs are clickable through the centered overlay container.
	mustClick(t, tester, "ComfyUI")
	if app.ActiveTab.Peek() != "comfy" {
		t.Fatalf("expected ActiveTab=comfy, got %q", app.ActiveTab.Peek())
	}
	if !tester.HasText("连接与环境") {
		t.Fatal("expected ComfyUI left rail to show 连接与环境")
	}

	mustClick(t, tester, "Photoshop")
	if app.ActiveTab.Peek() != "ps" {
		t.Fatalf("expected ActiveTab=ps, got %q", app.ActiveTab.Peek())
	}

	// Single-clicking anywhere on the PS card body toggles selection (no checkbox sniping required).
	if !app.PsInstances.Peek()[0].Selected {
		t.Fatal("expected actionable PS instance selected by default")
	}
	mustClick(t, tester, app.PsInstances.Peek()[0].Name)
	if app.PsInstances.Peek()[0].Selected {
		t.Fatal("expected clicking PS card body to deselect")
	}
	mustClick(t, tester, app.PsInstances.Peek()[0].Name)
	if !app.PsInstances.Peek()[0].Selected {
		t.Fatal("expected clicking PS card body again to re-select")
	}

	// Quick-jump card from Photoshop -> Services & Extensions.
	mustClick(t, tester, "配置模型与扩展")
	if app.ActiveTab.Peek() != "services" {
		t.Fatalf("expected quick-jump to services, got %q", app.ActiveTab.Peek())
	}

	// Switch to KIE, verify "获取 API KEY", toggle eye reveal, switch to 润色模型.
	mustClick(t, tester, "KIE")
	if app.ServiceSection.Peek() != "prov:kie" {
		t.Fatalf("expected prov:kie selected, got %q", app.ServiceSection.Peek())
	}
	if !tester.HasText("获取 API KEY") {
		t.Fatal("expected 获取 API KEY link under provider name")
	}
	mustClick(t, tester, "显示密钥")
	if !app.ServiceAPIKeyReveal.Peek() {
		t.Fatal("expected eye button to reveal API key")
	}
	mustClick(t, tester, "隐藏密钥")
	if app.ServiceAPIKeyReveal.Peek() {
		t.Fatal("expected eye button to mask API key again")
	}
	mustClick(t, tester, "润色模型")
	if app.ServiceSubTab.Peek() != "llm" {
		t.Fatalf("expected llm subtab, got %q", app.ServiceSubTab.Peek())
	}

	// Drop a valid .hjps archive and confirm installation through modal.
	hjpsPath := filepath.Join(tmp, "sample.hjps")
	f, err := os.Create(hjpsPath)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for name, body := range map[string]string{
		"manifest.json": `{"schemaVersion":1,"id":"sample-ext","name":"示例扩展","version":"1.0.0","author":"Test","permissions":{"mcp":true}}`,
		"connector.js":  `export default {};`,
	} {
		w, _ := zw.Create(name)
		_, _ = w.Write([]byte(body))
	}
	_ = zw.Close()
	_ = f.Close()

	app.inspectAndPromptExtensionInstall(nil, hjpsPath)
	tester.Advance(200 * time.Millisecond)
	if !app.ExtInstallOpen.Peek() {
		t.Fatal("expected extension install modal to open")
	}
	mustClick(t, tester, "确认安装")
	tester.Advance(200 * time.Millisecond)
	if exts := store.ListExtensions(); len(exts) != 1 || exts[0].Manifest.ID != "sample-ext" {
		t.Fatalf("expected sample-ext installed, got %+v", exts)
	}

	assertNoUntracked(t, tester)
}

func TestWhatsNewDialogRendersQQGroupAndDismissesCleanly(t *testing.T) {
	app := newTestApp()
	openedURL := ""
	app.openURL = func(u string) { openedURL = u }
	app.SetPostUpdateState("0.3.1")

	tester := mui.NewTester(app.View, 960, 640)
	defer tester.Close()
	tester.Advance(200 * time.Millisecond)

	if !app.WhatsNewOpen.Peek() {
		t.Fatal("expected WhatsNew dialog open after SetPostUpdateState")
	}
	if !tester.HasText("加入 QQ 交流群") || !tester.HasText("v0.3.1 → v"+AppVersion) {
		t.Fatal("expected WhatsNew dialog to show version transition and QQ group panel")
	}
	if !tester.HasText("全新 .hjps 扩展体系") {
		t.Fatal("expected slide 1 title on initial open")
	}
	mustClick(t, tester, "直接加群")
	if openedURL != QQGroupURL {
		t.Fatalf("openedURL = %q, want %q", openedURL, QQGroupURL)
	}

	// Step across all 3 animated showcase slides and verify each renders cleanly with phases.
	mustClick(t, tester, "下一页")
	app.WhatsNewPhase.Set(2)
	tester.Advance(200 * time.Millisecond)
	if !tester.HasText("更干净的三页签管理器") {
		t.Fatal("expected slide 2 after clicking 下一页")
	}
	mustClick(t, tester, "下一页")
	app.WhatsNewPhase.Set(3)
	tester.Advance(200 * time.Millisecond)
	if !tester.HasText("密钥与模型配置直通 PS 悬浮窗") {
		t.Fatal("expected slide 3 after clicking 下一页")
	}

	mustClick(t, tester, "开始使用")
	tester.Advance(200 * time.Millisecond)
	if app.WhatsNewOpen.Peek() {
		t.Fatal("expected WhatsNew dialog closed after clicking 开始使用")
	}

	// Direct-jump CTA from slide 1 switches straight to Services & Extensions.
	app.OpenWhatsNew()
	tester.Advance(200 * time.Millisecond)
	mustClick(t, tester, "去看看扩展")
	tester.Advance(200 * time.Millisecond)
	if app.WhatsNewOpen.Peek() || app.ActiveTab.Peek() != "services" {
		t.Fatalf("expected direct-jump to close modal and open services, open=%v tab=%q", app.WhatsNewOpen.Peek(), app.ActiveTab.Peek())
	}
	assertNoUntracked(t, tester)
}

func TestTopNoticeOverlayPersistentManualCloseAndAutoDismiss(t *testing.T) {
	app := newTestApp()
	tester := mui.NewTester(app.View, 960, 640)
	defer tester.Close()

	// 1. Persistent actionable notice stays visible and closes cleanly with exit animation when clicked.
	app.ShowTopNotice(nil, TopNotice{
		Kind:       "warning",
		Message:    "插件已更新，重启 Photoshop 后生效",
		ActionKind: "restart_ps",
		Persistent: true,
	})
	tester.Advance(250 * time.Millisecond)
	if !tester.HasText("插件已更新，重启 Photoshop 后生效") || !tester.HasText("重启 Photoshop") {
		t.Fatal("expected persistent top toast with restart action")
	}
	mustClick(t, tester, "关闭提示")
	tester.Advance(250 * time.Millisecond)
	if tester.HasText("插件已更新，重启 Photoshop 后生效") {
		t.Fatal("expected persistent top toast dismissed after clicking 关闭提示")
	}

	// 2. Non-persistent informational notice auto-dismisses cleanly after AutoHideDur.
	app.ShowTopNotice(nil, TopNotice{
		Kind:        "success",
		Message:     "已安装，打开 Photoshop「文件 → 自动 → 痕迹 AI」即可使用",
		Persistent:  false,
		AutoHideDur: 50 * time.Millisecond,
	})
	tester.Advance(10 * time.Millisecond)
	if !tester.HasText("已安装，打开 Photoshop「文件 → 自动 → 痕迹 AI」即可使用") {
		t.Fatal("expected timed top toast visible immediately")
	}
	deadline := time.Now().Add(2 * time.Second)
	for tester.HasText("已安装，打开 Photoshop「文件 → 自动 → 痕迹 AI」即可使用") && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
		tester.Advance(50 * time.Millisecond)
	}
	if tester.HasText("已安装，打开 Photoshop「文件 → 自动 → 痕迹 AI」即可使用") {
		t.Fatal("expected timed top toast to auto-dismiss with exit animation")
	}
	assertNoUntracked(t, tester)
}

func makeTestHJPSArchive(t *testing.T, dir, filename, manifestJSON, code string) string {
	t.Helper()
	p := filepath.Join(dir, filename)
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for name, body := range map[string]string{
		"manifest.json": manifestJSON,
		"connector.js":  code,
	} {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestExtensionModelsToggleLogoutCacheDeleteAndLifecycle(t *testing.T) {
	tmp := t.TempDir()
	extDir := filepath.Join(tmp, "extensions")
	sec := &testMemSecrets{data: map[string][]byte{}}
	store := companionsync.NewStore(filepath.Join(tmp, "companion"), extDir, sec)

	app := newTestApp()
	app.SyncStore = store

	var evicted []string
	app.extEvictFn = func(id string) { evicted = append(evicted, id) }

	pkgV1 := makeTestHJPSArchive(t, tmp, "acme-v1.hjps", `{
		"schemaVersion": 1,
		"id": "acme-ext",
		"name": "Acme",
		"version": "1.0.0",
		"author": "Acme",
		"trust": "official",
		"auth": { "type": "webLogin", "loginUrl": "https://example.com/login" },
		"permissions": { "webLogin": true },
		"contributes": {
			"provider": { "id": "acme", "name": "Acme", "dynamicModels": true },
			"models": [{ "id": "static/m1:v1", "name": "Static M1" }],
			"providerActions": [{ "id": "balance", "name": "查询余额" }]
		}
	}`, `export default {};`)

	prev, err := store.InspectArchive(pkgV1)
	if err != nil {
		t.Fatal(err)
	}
	inst, err := app.confirmInstallExtension(nil, prev)
	if err != nil {
		t.Fatal(err)
	}

	// Seed session + disk model cache with dynamic override and tool-kind model.
	if err := store.SaveExtensionSecret("acme-ext", "web_cookies", `[{"name":"sid","value":"1"}]`); err != nil {
		t.Fatal(err)
	}
	if err := exthost.WriteModelCache(extDir, "acme-ext", exthost.ModelCache{
		ExtVersion: "1.0.0",
		FetchedAt:  time.Now().UTC().Format(time.RFC3339),
		Models: []exthost.ModelContrib{
			{ID: "static/m1:v1", Name: "Dynamic M1", Kind: "image"},
			{ID: "dyn/up:4x", Name: "Dynamic Up", Kind: "upscale"},
		},
	}); err != nil {
		t.Fatal(err)
	}
	app.invalidateExtensionState(nil, "acme-ext", true)

	merged := app.mergedExtensionModels(*inst)
	if len(merged) != 2 || merged[0].Name != "Dynamic M1" || merged[1].Kind != "upscale" {
		t.Fatalf("unexpected merged models: %+v", merged)
	}

	// Render the extension detail page with merged models and provider actions to ensure clean reactive wiring.
	app.ActiveTab.Set("services")
	app.selectServiceSection("ext:acme-ext")
	tester := mui.NewTester(app.View, 960, 640)
	tester.Advance(100 * time.Millisecond)
	assertNoUntracked(t, tester)
	tester.Close()

	// Toggle all off, then one back on; hidden_models must store ext:<extId>:<modelId>.
	app.setAllExtensionModels(nil, "acme-ext", merged, false)
	id0 := companionsync.ExtensionModelFullID("acme-ext", "static/m1:v1")
	id1 := companionsync.ExtensionModelFullID("acme-ext", "dyn/up:4x")
	hidden := store.HiddenImageModels()
	if !hidden[id0] || !hidden[id1] {
		t.Fatalf("expected both ext models hidden, got %+v", hidden)
	}
	app.toggleImageModel(nil, id0, true)
	hidden = store.HiddenImageModels()
	if hidden[id0] || !hidden[id1] {
		t.Fatalf("expected only %s hidden, got %+v", id1, hidden)
	}

	// Logout must delete model cache file and clear cached models in memory.
	cachePath, err := exthost.ModelCachePath(extDir, "acme-ext")
	if err != nil {
		t.Fatal(err)
	}
	app.logoutExtension(nil, inst.Manifest, "webLogin")
	if store.HasExtensionWebSession("acme-ext") {
		t.Fatal("expected web session cleared on logout")
	}
	if _, statErr := os.Stat(cachePath); !os.IsNotExist(statErr) {
		t.Fatalf("expected model cache deleted on logout, stat err=%v", statErr)
	}
	if afterLogout := app.mergedExtensionModels(*inst); len(afterLogout) != 1 || afterLogout[0].Name != "Static M1" {
		t.Fatalf("expected fallback to static model after logout, got %+v", afterLogout)
	}

	// Upgrade install must evict existing instance.
	evicted = nil
	pkgV2 := makeTestHJPSArchive(t, tmp, "acme-v2.hjps", `{
		"schemaVersion": 1,
		"id": "acme-ext",
		"name": "Acme",
		"version": "2.0.0",
		"author": "Acme",
		"contributes": { "provider": { "id": "acme", "name": "Acme", "dynamicModels": true } }
	}`, `export default {};`)
	prev2, err := store.InspectArchive(pkgV2)
	if err != nil {
		t.Fatal(err)
	}
	inst2, err := app.confirmInstallExtension(nil, prev2)
	if err != nil {
		t.Fatal(err)
	}
	if len(evicted) == 0 || evicted[0] != "acme-ext" {
		t.Fatalf("expected Evict on upgrade install, got %+v", evicted)
	}

	// Uninstall must call Evict and delete both private data and model cache files.
	if err := exthost.SetDataKey(extDir, "acme-ext", "k", "v"); err != nil {
		t.Fatal(err)
	}
	if err := exthost.WriteModelCache(extDir, "acme-ext", exthost.ModelCache{
		ExtVersion: "2.0.0",
		Models:     []exthost.ModelContrib{{ID: "m", Name: "M"}},
	}); err != nil {
		t.Fatal(err)
	}
	dataPath, _ := exthost.DataFilePath(extDir, "acme-ext")
	evicted = nil
	if err := app.uninstallExtension(nil, *inst2); err != nil {
		t.Fatal(err)
	}
	if len(evicted) == 0 || evicted[0] != "acme-ext" {
		t.Fatalf("expected Evict on uninstall, got %+v", evicted)
	}
	if _, err := os.Stat(dataPath); !os.IsNotExist(err) {
		t.Fatalf("expected data file deleted on uninstall, err=%v", err)
	}
	if _, err := os.Stat(cachePath); !os.IsNotExist(err) {
		t.Fatalf("expected cache file deleted on uninstall, err=%v", err)
	}
}

func TestExtensionLateAsyncResultsDoNotLeakAcrossSwitchDisableOrUninstall(t *testing.T) {
	tmp := t.TempDir()
	extDir := filepath.Join(tmp, "extensions")
	sec := &testMemSecrets{data: map[string][]byte{}}
	store := companionsync.NewStore(filepath.Join(tmp, "companion"), extDir, sec)

	app := newTestApp()
	app.SyncStore = store

	pkgA := makeTestHJPSArchive(t, tmp, "ext-a.hjps", `{
		"schemaVersion": 1, "id": "ext-a", "name": "Ext A", "version": "1.0.0",
		"contributes": {
			"provider": { "id": "a", "name": "A", "dynamicModels": true },
			"providerActions": [{ "id": "bal", "name": "余额" }]
		}
	}`, `export default {};`)
	pkgB := makeTestHJPSArchive(t, tmp, "ext-b.hjps", `{
		"schemaVersion": 1, "id": "ext-b", "name": "Ext B", "version": "1.0.0",
		"contributes": {
			"provider": { "id": "b", "name": "B", "dynamicModels": true },
			"providerActions": [{ "id": "bal", "name": "余额" }]
		}
	}`, `export default {};`)

	instA, err := store.InstallArchive(pkgA)
	if err != nil {
		t.Fatal(err)
	}
	instB, err := store.InstallArchive(pkgB)
	if err != nil {
		t.Fatal(err)
	}
	app.RefreshServices()

	// 1. Switch from ext-a to ext-b while ext-a requests are in flight: results must never leak to ext-b.
	releaseSwitch := make(chan struct{})
	refreshDone := make(chan struct{})
	actionDone := make(chan struct{})
	app.extRefreshFn = func(_ context.Context, spec exthost.ExtensionSpec) (*exthost.ModelCache, error) {
		<-releaseSwitch
		defer close(refreshDone)
		return &exthost.ModelCache{
			ExtVersion: spec.Version,
			Models:     []exthost.ModelContrib{{ID: "a-only", Name: "Model A"}},
		}, nil
	}
	app.extInvokeFn = func(_ context.Context, _ exthost.ExtensionSpec, _ string, _ json.RawMessage) (json.RawMessage, error) {
		<-releaseSwitch
		defer close(actionDone)
		return json.RawMessage(`{"success":true,"message":"ok","details":[{"label":"余额","value":"99"}]}`), nil
	}

	app.selectServiceSection("ext:ext-a")
	app.refreshExtensionModelsAsync(nil, "ext-a")
	app.runExtensionProviderAction(nil, "ext-a", "bal")
	app.selectServiceSection("ext:ext-b")
	close(releaseSwitch)
	<-refreshDone
	<-actionDone
	// Allow post-return state update to complete.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		ml, ab, _, _ := app.extensionRuntimeSnapshot("ext-a")
		if !ml && !ab {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if modelsB := app.mergedExtensionModels(*instB); len(modelsB) != 0 {
		t.Fatalf("ext-a late models leaked into ext-b: %+v", modelsB)
	}
	if _, _, _, detailsB := app.extensionRuntimeSnapshot("ext-b"); len(detailsB) != 0 {
		t.Fatalf("ext-a late action details leaked into ext-b: %+v", detailsB)
	}

	// 2. Disable ext-a while requests are in flight: late results must be dropped.
	app.invalidateExtensionState(nil, "ext-a", true)
	app.selectServiceSection("ext:ext-a")
	startedDisable := make(chan struct{}, 2)
	releaseDisable := make(chan struct{})
	app.extRefreshFn = func(_ context.Context, spec exthost.ExtensionSpec) (*exthost.ModelCache, error) {
		startedDisable <- struct{}{}
		<-releaseDisable
		return &exthost.ModelCache{
			ExtVersion: spec.Version,
			Models:     []exthost.ModelContrib{{ID: "late-after-disable", Name: "Late"}},
		}, nil
	}
	app.extInvokeFn = func(_ context.Context, _ exthost.ExtensionSpec, _ string, _ json.RawMessage) (json.RawMessage, error) {
		startedDisable <- struct{}{}
		<-releaseDisable
		return json.RawMessage(`{"success":true,"details":[{"label":"状态","value":"stale"}]}`), nil
	}
	app.refreshExtensionModelsAsync(nil, "ext-a")
	app.runExtensionProviderAction(nil, "ext-a", "bal")
	<-startedDisable
	<-startedDisable

	app.setExtensionEnabled(nil, "ext-a", false)
	close(releaseDisable)
	time.Sleep(40 * time.Millisecond)
	if modelsA := app.mergedExtensionModels(*instA); len(modelsA) != 0 {
		t.Fatalf("late models applied after disable: %+v", modelsA)
	}
	if _, _, _, detailsA := app.extensionRuntimeSnapshot("ext-a"); len(detailsA) != 0 {
		t.Fatalf("late action details applied after disable: %+v", detailsA)
	}

	// 3. Uninstall ext-a while refresh is in flight: late result must be discarded and leave no cache file.
	app.setExtensionEnabled(nil, "ext-a", true)
	app.invalidateExtensionState(nil, "ext-a", true)
	startedUninstall := make(chan struct{}, 1)
	releaseUninstall := make(chan struct{})
	app.extRefreshFn = func(_ context.Context, spec exthost.ExtensionSpec) (*exthost.ModelCache, error) {
		startedUninstall <- struct{}{}
		<-releaseUninstall
		_ = exthost.WriteModelCache(extDir, spec.ID, exthost.ModelCache{
			ExtVersion: spec.Version,
			Models:     []exthost.ModelContrib{{ID: "late-after-uninstall", Name: "Ghost"}},
		})
		return &exthost.ModelCache{
			ExtVersion: spec.Version,
			Models:     []exthost.ModelContrib{{ID: "late-after-uninstall", Name: "Ghost"}},
		}, nil
	}
	app.refreshExtensionModelsAsync(nil, "ext-a")
	<-startedUninstall
	if err := app.uninstallExtension(nil, *instA); err != nil {
		t.Fatal(err)
	}
	close(releaseUninstall)
	time.Sleep(40 * time.Millisecond)
	if cp, err := exthost.ModelCachePath(extDir, "ext-a"); err == nil {
		if _, statErr := os.Stat(cp); !os.IsNotExist(statErr) {
			t.Fatalf("expected no residual model cache after late refresh on uninstalled ext, err=%v", statErr)
		}
	}

	// 4. Auto-refresh failure on open must not retry repeatedly (test on ext-b).
	var attempts atomic.Int32
	app.extRefreshFn = func(_ context.Context, _ exthost.ExtensionSpec) (*exthost.ModelCache, error) {
		attempts.Add(1)
		return nil, errors.New("network down")
	}
	app.onEnterExtensionDetail(nil, "ext-b")
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		ml, _, _, _ := app.extensionRuntimeSnapshot("ext-b")
		if attempts.Load() == 1 && !ml {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	app.onEnterExtensionDetail(nil, "ext-b")
	time.Sleep(30 * time.Millisecond)
	if got := attempts.Load(); got != 1 {
		t.Fatalf("expected failed auto-refresh to run once without retrying, got %d", got)
	}
}
