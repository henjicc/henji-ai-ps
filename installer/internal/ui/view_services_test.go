package ui

import (
	"archive/zip"
	"os"
	"path/filepath"
	"testing"
	"time"

	mui "github.com/egoist/mygo/ui"

	installerAssets "github.com/henjicc/henji-ai-ps/installer/assets"
	"github.com/henjicc/henji-ai-ps/installer/internal/companionsync"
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
