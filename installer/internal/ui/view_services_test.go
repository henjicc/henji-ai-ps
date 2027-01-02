package ui

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
	"github.com/henjicc/henji-ai-ps/installer/internal/userprefs"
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
		svgBook, svgUpload, svgMoreHorizontal, svgChevronLeft, svgChevronRight, svgChevronDown,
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

func derivePrevMajorVersion(t *testing.T, ver string) string {
	t.Helper()
	core, err := updater.ParseSemverCore(ver)
	if err != nil {
		t.Fatalf("ParseSemverCore(%q): %v", ver, err)
	}
	if core.Minor > 0 {
		return fmt.Sprintf("%d.%d.1", core.Major, core.Minor-1)
	}
	if core.Major > 0 {
		return fmt.Sprintf("%d.9.1", core.Major-1)
	}
	t.Fatalf("cannot derive previous major.minor from %q", ver)
	return ""
}

func withReleaseHighlights(t *testing.T, h releaseHighlights) {
	t.Helper()
	orig := currentReleaseHighlights
	currentReleaseHighlights = h
	t.Cleanup(func() { currentReleaseHighlights = orig })
}

func TestWhatsNewDialogRendersQQGroupAndDismissesCleanly(t *testing.T) {
	app := newTestApp()
	openedURL := ""
	app.openURL = func(u string) { openedURL = u }
	prevMajor := derivePrevMajorVersion(t, AppVersion)
	app.SetPostUpdateState(prevMajor)

	tester := mui.NewTester(app.View, 960, 640)
	defer tester.Close()
	tester.Advance(200 * time.Millisecond)

	if !app.WhatsNewOpen.Peek() || app.WhatsNewKind.Peek() != whatsNewKindIntro {
		t.Fatalf("expected intro WhatsNew dialog open after cross-major SetPostUpdateState, open=%v kind=%q", app.WhatsNewOpen.Peek(), app.WhatsNewKind.Peek())
	}
	if !tester.HasText("加入 QQ 交流群") ||
		!tester.HasExactText(fmt.Sprintf("已从 v%s 更新到 v%s", prevMajor, AppVersion)) ||
		tester.HasText(fmt.Sprintf("v%s → v%s", prevMajor, AppVersion)) {
		t.Fatal("expected WhatsNew dialog to show two-line update header without version badge and QQ group panel")
	}
	if !tester.HasText(whatsNewSlides[0].Title) {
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
	if !tester.HasText(whatsNewSlides[1].Title) {
		t.Fatal("expected slide 2 after clicking 下一页")
	}
	mustClick(t, tester, "下一页")
	app.WhatsNewPhase.Set(3)
	tester.Advance(200 * time.Millisecond)
	if !tester.HasText(whatsNewSlides[2].Title) {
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
	mustClick(t, tester, whatsNewSlides[0].JumpLabel)
	tester.Advance(200 * time.Millisecond)
	if app.WhatsNewOpen.Peek() || app.ActiveTab.Peek() != "services" {
		t.Fatalf("expected direct-jump to close modal and open services, open=%v tab=%q", app.WhatsNewOpen.Peek(), app.ActiveTab.Peek())
	}
	assertNoUntracked(t, tester)
}

func TestWhatsNewStartupFirstInstallSecondLaunchAndPostUpdate(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)
	prevMajor := derivePrevMajorVersion(t, AppVersion)

	// NoPrefs / test mode must never auto-pop on startup.
	noPrefsApp := newTestApp()
	noPrefsApp.ActiveTab.Set("home")
	if noPrefsApp.ShouldShowWhatsNewOnStartup() {
		t.Fatal("expected ShouldShowWhatsNewOnStartup false in NoPrefs/test mode")
	}

	// 1. First install (on home onboarding tab, no installed PS, no prior seen version):
	// auto-pops once with welcome title, hides per-slide jump buttons, records seen on open,
	// and stays on home after closing.
	firstApp := newTestApp()
	defer firstApp.Close()
	firstApp.skipAutoScan = false
	firstApp.NoPrefs = false
	firstApp.Prefs = userprefs.Load()
	firstApp.ActiveTab.Set("home")

	if !firstApp.ShouldShowWhatsNewOnStartup() {
		t.Fatal("expected first install on home tab to show WhatsNew on startup")
	}
	// Open before window/View mounts so phase loop runs with nil UI context without error.
	firstApp.OpenWhatsNew()
	if firstApp.WhatsNewKind.Peek() != whatsNewKindIntro {
		t.Fatalf("expected first install to show intro dialog, got %q", firstApp.WhatsNewKind.Peek())
	}
	if got := userprefs.Load().LastSeenWhatsNewVersion; got != AppVersion {
		t.Fatalf("expected LastSeenWhatsNewVersion saved on open, got %q want %q", got, AppVersion)
	}

	tester := mui.NewTester(firstApp.View, 960, 640)
	defer tester.Close()
	tester.Advance(200 * time.Millisecond)

	if !firstApp.WhatsNewOpen.Peek() {
		t.Fatal("expected WhatsNew dialog open on first install")
	}
	if !tester.HasExactText("欢迎使用 "+AppTitle) || !tester.HasExactText("v"+AppVersion) {
		t.Fatal("expected welcome title with version badge on first install")
	}
	for i, slide := range whatsNewSlides {
		if slide.JumpLabel != "" && tester.HasText(slide.JumpLabel) {
			t.Fatalf("expected jump button %q hidden on first install slide %d", slide.JumpLabel, i)
		}
		if i < len(whatsNewSlides)-1 {
			mustClick(t, tester, "下一页")
			tester.Advance(200 * time.Millisecond)
		}
	}

	// Simulate closing via Esc / backdrop (signal set false without DismissWhatsNew).
	firstApp.WhatsNewOpen.Set(false)
	tester.Advance(200 * time.Millisecond)
	firstApp.mu.Lock()
	animAfterEsc := firstApp.whatsNewAnimStop != nil
	firstApp.mu.Unlock()
	if animAfterEsc {
		t.Fatal("expected phase loop stopped after closing dialog via Esc/backdrop")
	}
	if firstApp.ActiveTab.Peek() != "home" {
		t.Fatalf("expected closing first-install dialog to remain on home tab, got %q", firstApp.ActiveTab.Peek())
	}

	// Manual open from About dialog still works (and stays intro within first-install session).
	firstApp.UpdateDialogOpen.Set(true)
	tester.Advance(200 * time.Millisecond)
	mustClick(t, tester, "更新说明")
	tester.Advance(200 * time.Millisecond)
	if !firstApp.WhatsNewOpen.Peek() || firstApp.WhatsNewKind.Peek() != whatsNewKindIntro {
		t.Fatalf("expected manual open from About dialog during first install to open intro, open=%v kind=%q", firstApp.WhatsNewOpen.Peek(), firstApp.WhatsNewKind.Peek())
	}
	firstApp.DismissWhatsNew()
	tester.Advance(200 * time.Millisecond)
	assertNoUntracked(t, tester)

	// 2. Second launch of the same version must not auto-pop.
	secondApp := newTestApp()
	defer secondApp.Close()
	secondApp.skipAutoScan = false
	secondApp.NoPrefs = false
	secondApp.Prefs = userprefs.Load()
	secondApp.ActiveTab.Set("home")
	if secondApp.ShouldShowWhatsNewOnStartup() {
		t.Fatal("expected second launch of same version not to show WhatsNew")
	}

	// 3. Cross-major update launch (NewApp startup check + SetPostUpdateState + View render):
	// shows intro once with upgrade title and jump button, and stays closed once dismissed.
	oldPrefs := userprefs.Load()
	oldPrefs.LastSeenWhatsNewVersion = prevMajor
	if err := userprefs.Save(oldPrefs); err != nil {
		t.Fatalf("save old prefs: %v", err)
	}
	updateApp := newTestApp()
	defer updateApp.Close()
	updateApp.skipAutoScan = false
	updateApp.NoPrefs = false
	updateApp.Prefs = userprefs.Load()
	updateApp.ActiveTab.Set("ps")
	if updateApp.ShouldShowWhatsNewOnStartup() {
		updateApp.OpenWhatsNew()
	}
	updateApp.SetPostUpdateState(prevMajor)

	updateTester := mui.NewTester(updateApp.View, 960, 640)
	defer updateTester.Close()
	updateTester.Advance(200 * time.Millisecond)

	if !updateApp.WhatsNewOpen.Peek() || updateApp.WhatsNewKind.Peek() != whatsNewKindIntro {
		t.Fatalf("expected intro WhatsNew dialog open after cross-major update, open=%v kind=%q", updateApp.WhatsNewOpen.Peek(), updateApp.WhatsNewKind.Peek())
	}
	if !updateTester.HasExactText(fmt.Sprintf("已从 v%s 更新到 v%s", prevMajor, AppVersion)) ||
		updateTester.HasText(fmt.Sprintf("v%s → v%s", prevMajor, AppVersion)) {
		t.Fatal("expected two-line update title without version badge after cross-major update")
	}
	if !updateTester.HasText(whatsNewSlides[0].JumpLabel) {
		t.Fatal("expected jump button visible after cross-major update")
	}
	mustClick(t, updateTester, "关闭")
	updateTester.Advance(200 * time.Millisecond)
	if updateApp.WhatsNewOpen.Peek() {
		t.Fatal("expected WhatsNew dialog to stay closed after dismissal")
	}
	if got := userprefs.Load().LastSeenWhatsNewVersion; got != AppVersion {
		t.Fatalf("expected LastSeenWhatsNewVersion updated to %q, got %q", AppVersion, got)
	}
	assertNoUntracked(t, updateTester)
}

func TestWhatsNewMinorUpdateFallbackAndRunningHubJump(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)

	// Verify numeric MAJOR.MINOR comparison with v prefix and prerelease suffixes.
	if !sameMajorMinor("v0.4.1-beta.2", "0.4.10") {
		t.Fatal("expected v0.4.1-beta.2 and 0.4.10 to share major.minor")
	}
	if sameMajorMinor("v0.4.1", "0.10.1") {
		t.Fatal("expected 0.4.1 and 0.10.1 to have different major.minor")
	}
	if sameMajorMinor("not-a-version", "0.4.2") {
		t.Fatal("expected unparseable version not to match major.minor")
	}

	// Derive versions from currentReleaseHighlights so bumping AppVersion never breaks the test.
	h := currentReleaseHighlights
	hCore, err := updater.ParseSemverCore(h.Version)
	if err != nil || hCore.Patch <= 0 || len(h.Items) == 0 {
		t.Fatalf("invalid currentReleaseHighlights: version=%q items=%d err=%v", h.Version, len(h.Items), err)
	}
	withAppVersion(t, h.Version)
	sameMajorPrev := fmt.Sprintf("%d.%d.%d", hCore.Major, hCore.Minor, hCore.Patch-1)

	// 1. Same-major OTA update: simulate NewApp calling OpenWhatsNew with empty prior prefs
	// (starting intro + phase loop) before SetPostUpdateState supplies UpdatedFrom.
	otaApp := newTestApp()
	defer otaApp.Close()
	otaApp.skipAutoScan = false
	otaApp.NoPrefs = false
	otaApp.Prefs = userprefs.Load()
	var openedURLs []string
	otaApp.openURL = func(u string) { openedURLs = append(openedURLs, u) }

	if otaApp.ShouldShowWhatsNewOnStartup() {
		otaApp.OpenWhatsNew()
	}
	otaApp.SetPostUpdateState(sameMajorPrev)

	if otaApp.WhatsNewKind.Peek() != whatsNewKindMinor {
		t.Fatalf("expected minor dialog after same-major SetPostUpdateState, got %q", otaApp.WhatsNewKind.Peek())
	}
	otaApp.mu.Lock()
	animRunning := otaApp.whatsNewAnimStop != nil
	otaApp.mu.Unlock()
	if !animRunning {
		t.Fatal("expected phase loop running while minor update dialog is open")
	}

	otaTester := mui.NewTester(otaApp.View, 960, 640)
	defer otaTester.Close()
	otaTester.Advance(200 * time.Millisecond)

	if !otaTester.HasExactText(fmt.Sprintf("已从 v%s 更新到 v%s", sameMajorPrev, AppVersion)) ||
		otaTester.HasText(fmt.Sprintf("v%s → v%s", sameMajorPrev, AppVersion)) {
		t.Fatal("expected two-line minor update title without version badge")
	}
	if !otaTester.HasText(h.Items[0].Title) || !otaTester.HasText(h.Items[0].Desc) {
		t.Fatal("expected minor update dialog to render highlight title and description")
	}
	if h.Items[0].Notice != "" && !otaTester.HasText(h.Items[0].Notice) {
		t.Fatal("expected minor update dialog to render optional item notice")
	}
	if !otaTester.HasText("加入 QQ 交流群") || !otaTester.HasText("直接加群") {
		t.Fatal("expected minor update dialog to reuse the right-side QQ group QR panel")
	}
	if otaTester.HasText("加群反馈") || otaTester.HasText(whatsNewSlides[0].Title) {
		t.Fatal("minor update dialog must not render removed 加群反馈 button or intro slides")
	}
	if len(h.Items) == 1 && otaTester.HasText("1 / 1") {
		t.Fatal("single-page minor dialog must hide 1 / 1 page counter")
	}

	// Step animation phases 0..5 to ensure the configured scene renders cleanly across the loop.
	for phase := 0; phase < 6; phase++ {
		otaApp.WhatsNewPhase.Set(phase)
		otaTester.Advance(60 * time.Millisecond)
	}

	// Right-side "直接加群" opens QQ group without closing the dialog.
	mustClick(t, otaTester, "直接加群")
	if len(openedURLs) != 1 || openedURLs[0] != QQGroupURL {
		t.Fatalf("expected QQGroupURL opened, got %+v", openedURLs)
	}
	if !otaApp.WhatsNewOpen.Peek() {
		t.Fatal("expected clicking 直接加群 not to close minor dialog")
	}
	mustClick(t, otaTester, "查看完整更新日志")
	if len(openedURLs) != 2 || openedURLs[1] != ChangelogURL {
		t.Fatalf("expected ChangelogURL opened, got %+v", openedURLs)
	}
	for i := 1; i < len(h.Items); i++ {
		mustClick(t, otaTester, "下一页")
		otaTester.Advance(100 * time.Millisecond)
	}
	mustClick(t, otaTester, "知道了")
	otaTester.Advance(200 * time.Millisecond)
	if otaApp.WhatsNewOpen.Peek() {
		t.Fatal("expected minor dialog closed after clicking 知道了")
	}
	otaApp.mu.Lock()
	animAfterClose := otaApp.whatsNewAnimStop != nil
	otaApp.mu.Unlock()
	if animAfterClose {
		t.Fatal("expected phase loop stopped after dismissing minor dialog")
	}
	assertNoUntracked(t, otaTester)

	// 2. Same-version second launch does not auto-pop; manual open from About shows minor dialog.
	secondApp := newTestApp()
	defer secondApp.Close()
	secondApp.skipAutoScan = false
	secondApp.NoPrefs = false
	secondApp.Prefs = userprefs.Load()
	if secondApp.ShouldShowWhatsNewOnStartup() {
		t.Fatal("expected same-version second launch not to auto-pop")
	}
	secondTester := mui.NewTester(secondApp.View, 960, 640)
	defer secondTester.Close()
	secondApp.UpdateDialogOpen.Set(true)
	secondTester.Advance(200 * time.Millisecond)
	mustClick(t, secondTester, "更新说明")
	secondTester.Advance(200 * time.Millisecond)
	if !secondApp.WhatsNewOpen.Peek() || secondApp.WhatsNewKind.Peek() != whatsNewKindMinor {
		t.Fatalf("expected manual open on same-version relaunch to show minor dialog, open=%v kind=%q", secondApp.WhatsNewOpen.Peek(), secondApp.WhatsNewKind.Peek())
	}
	if !secondTester.HasText(h.Items[0].Title) ||
		!secondTester.HasExactText("已更新到 v"+AppVersion) ||
		secondTester.HasText("→") {
		t.Fatal("expected manual minor dialog to show current highlights and same-version two-line update title")
	}
	secondApp.DismissWhatsNew()
	secondTester.Advance(200 * time.Millisecond)
	assertNoUntracked(t, secondTester)

	// 3. Version mismatch (next patch without updated highlights) & x.y.0 must fall back to intro.
	t.Run("mismatch_and_zero_patch_fallback_to_intro", func(t *testing.T) {
		nextPatch := fmt.Sprintf("%d.%d.%d", hCore.Major, hCore.Minor, hCore.Patch+1)
		withAppVersion(t, nextPatch)
		mismatchApp := newTestApp()
		defer mismatchApp.Close()
		mismatchApp.SetPostUpdateState(h.Version)
		mt := mui.NewTester(mismatchApp.View, 960, 640)
		defer mt.Close()
		mt.Advance(200 * time.Millisecond)
		if mismatchApp.WhatsNewKind.Peek() != whatsNewKindIntro {
			t.Fatalf("expected version mismatch to fall back to intro, got %q", mismatchApp.WhatsNewKind.Peek())
		}
		if !mt.HasText(whatsNewSlides[0].Title) || mt.HasText(h.Items[0].Title) {
			t.Fatal("expected fallback intro without showing stale minor highlight content")
		}
		assertNoUntracked(t, mt)

		zeroPatch := fmt.Sprintf("%d.%d.0", hCore.Major, hCore.Minor)
		withAppVersion(t, zeroPatch)
		withReleaseHighlights(t, releaseHighlights{
			Version: zeroPatch,
			Items:   []releaseHighlightItem{{Title: "不应在 x.y.0 显示", Desc: "占位"}},
		})
		zeroApp := newTestApp()
		defer zeroApp.Close()
		zeroApp.SetPostUpdateState(fmt.Sprintf("%d.%d.0-beta.1", hCore.Major, hCore.Minor))
		if zeroApp.WhatsNewKind.Peek() != whatsNewKindIntro {
			t.Fatalf("expected x.y.0 to fall back to intro, got %q", zeroApp.WhatsNewKind.Peek())
		}
	})

	// 4. Item jump button "去配置" closes dialog, enters Services & Extensions, and selects RunningHub.
	t.Run("configure_button_selects_runninghub", func(t *testing.T) {
		rhSection := "prov:" + companionsync.RunningHubProviderID
		hasRealRHJump := false
		for _, item := range currentReleaseHighlights.Items {
			if item.ActionLabel == "去配置" && item.ActionTab == "services" && item.ActionSection == rhSection {
				hasRealRHJump = true
				break
			}
		}
		if !hasRealRHJump {
			withReleaseHighlights(t, releaseHighlights{
				Version: AppVersion,
				Items: []releaseHighlightItem{
					{
						Title:         "RunningHub",
						Desc:          "配置入口测试",
						ActionLabel:   "去配置",
						ActionTab:     "services",
						ActionSection: rhSection,
					},
				},
			})
		}

		jumpApp := newTestApp()
		defer jumpApp.Close()
		jumpApp.SetPostUpdateState(sameMajorPrev)
		jt := mui.NewTester(jumpApp.View, 960, 640)
		defer jt.Close()
		jt.Advance(200 * time.Millisecond)

		mustClick(t, jt, "去配置")
		jt.Advance(200 * time.Millisecond)
		if jumpApp.WhatsNewOpen.Peek() {
			t.Fatal("expected clicking 去配置 to close minor dialog")
		}
		if jumpApp.ActiveTab.Peek() != "services" {
			t.Fatalf("expected ActiveTab=services, got %q", jumpApp.ActiveTab.Peek())
		}
		if jumpApp.ServiceSection.Peek() != rhSection {
			t.Fatalf("expected ServiceSection=%q, got %q", rhSection, jumpApp.ServiceSection.Peek())
		}
		assertNoUntracked(t, jt)
	})

	// 5. Multi-page minor release supports pagination and nil-scene fallback stage.
	t.Run("multipage_and_nil_scene_fallback", func(t *testing.T) {
		withReleaseHighlights(t, releaseHighlights{
			Version: AppVersion,
			Items: []releaseHighlightItem{
				{Title: "小更新页一", Desc: "带动画场景", Scene: (*App).renderWhatsNewSceneRunningHub},
				{Title: "小更新页二", Desc: "无场景兜底"},
			},
		})
		mpApp := newTestApp()
		defer mpApp.Close()
		mpApp.SetPostUpdateState(sameMajorPrev)
		mpt := mui.NewTester(mpApp.View, 960, 640)
		defer mpt.Close()
		mpt.Advance(200 * time.Millisecond)

		if !mpt.HasText("1 / 2") || !mpt.HasText("小更新页一") {
			t.Fatal("expected multi-page minor dialog to show page counter 1 / 2 and first page")
		}
		mustClick(t, mpt, "下一页")
		mpt.Advance(200 * time.Millisecond)
		if !mpt.HasText("2 / 2") || !mpt.HasText("小更新页二") {
			t.Fatal("expected second page with nil-scene fallback to render cleanly")
		}
		mustClick(t, mpt, "知道了")
		mpt.Advance(200 * time.Millisecond)
		if mpApp.WhatsNewOpen.Peek() {
			t.Fatal("expected clicking 知道了 on last minor page to close dialog")
		}
		assertNoUntracked(t, mpt)
	})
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

func TestExtensionAutoSaveFlushesOnSwitchAndClose(t *testing.T) {
	tmp := t.TempDir()
	extDir := filepath.Join(tmp, "extensions")
	sec := &testMemSecrets{data: map[string][]byte{}}
	store := companionsync.NewStore(filepath.Join(tmp, "companion"), extDir, sec)

	pkgA := makeTestHJPSArchive(t, tmp, "save-a.hjps", `{
		"schemaVersion": 1,
		"id": "save-a",
		"name": "Save A",
		"version": "1.0.0",
		"settings": [
			{ "id": "baseUrl", "label": "URL", "type": "url" },
			{ "id": "apiKey", "label": "Key", "type": "password", "secret": true },
			{ "id": "extra", "label": "Extra", "type": "text", "advanced": true }
		]
	}`, `export default {};`)
	pkgB := makeTestHJPSArchive(t, tmp, "save-b.hjps", `{
		"schemaVersion": 1,
		"id": "save-b",
		"name": "Save B",
		"version": "1.0.0",
		"settings": [
			{ "id": "model", "label": "Model", "type": "text" }
		]
	}`, `export default {};`)

	instA, err := store.InstallArchive(pkgA)
	if err != nil {
		t.Fatal(err)
	}
	instB, err := store.InstallArchive(pkgB)
	if err != nil {
		t.Fatal(err)
	}

	app := newTestApp()
	app.SyncStore = store
	// Use a long debounce so timers will NOT fire on their own during the test;
	// persistence must happen synchronously on section switch and window close.
	app.extSaveDebounce = 30 * time.Second
	app.RefreshServices()

	// 1. Edit ext-a and immediately switch to ext-b before debounce expires.
	app.selectServiceSection("ext:save-a")
	app.extDraftSignal("save-a", instA.Manifest.Settings[0]).Set("https://api.example.com/v1")
	app.extDraftSignal("save-a", instA.Manifest.Settings[1]).Set("sk-last-keystroke")
	app.extDraftSignal("save-a", instA.Manifest.Settings[2]).Set("adv-val")
	app.scheduleExtensionSettingsSave(nil, instA.Manifest)

	app.selectServiceSection("ext:save-b")

	cfgA := store.GetExtensionConfig("save-a")
	if cfgA["baseUrl"] != "https://api.example.com/v1" || cfgA["extra"] != "adv-val" {
		t.Fatalf("expected save-a config flushed on switch, got %+v", cfgA)
	}
	if gotKey := store.GetExtensionSecret("save-a", "apiKey"); gotKey != "sk-last-keystroke" {
		t.Fatalf("expected save-a secret flushed on switch, got %q", gotKey)
	}

	// 2. Edit ext-b and immediately close the app before debounce expires.
	app.extDraftSignal("save-b", instB.Manifest.Settings[0]).Set("model-final")
	app.scheduleExtensionSettingsSave(nil, instB.Manifest)
	app.Close()

	cfgB := store.GetExtensionConfig("save-b")
	if cfgB["model"] != "model-final" {
		t.Fatalf("expected save-b config flushed on Close, got %+v", cfgB)
	}
}

func TestExtensionUsableDotState(t *testing.T) {
	tmp := t.TempDir()
	extDir := filepath.Join(tmp, "extensions")
	sec := &testMemSecrets{data: map[string][]byte{}}
	store := companionsync.NewStore(filepath.Join(tmp, "companion"), extDir, sec)

	app := newTestApp()
	app.SyncStore = store

	noAuthExt := companionsync.InstalledExtension{
		Enabled: true,
		Manifest: companionsync.ExtensionManifest{
			ID:   "offline-tool",
			Auth: companionsync.ExtensionAuth{Type: "none"},
		},
	}
	if !app.isExtensionUsable(noAuthExt) {
		t.Fatal("expected enabled no-auth extension to be usable")
	}
	noAuthExt.Enabled = false
	if app.isExtensionUsable(noAuthExt) {
		t.Fatal("expected disabled no-auth extension not to be usable")
	}

	webExt := companionsync.InstalledExtension{
		Enabled: true,
		Manifest: companionsync.ExtensionManifest{
			ID:   "web-ext",
			Auth: companionsync.ExtensionAuth{Type: "webLogin"},
		},
	}
	if app.isExtensionUsable(webExt) {
		t.Fatal("expected logged-out webLogin extension not to be usable")
	}
	if err := store.SaveExtensionSecret("web-ext", "web_cookies", `[{"name":"sid","value":"1"}]`); err != nil {
		t.Fatal(err)
	}
	if !app.isExtensionUsable(webExt) {
		t.Fatal("expected logged-in enabled webLogin extension to be usable")
	}
	webExt.Enabled = false
	if app.isExtensionUsable(webExt) {
		t.Fatal("expected logged-in disabled webLogin extension not to be usable")
	}

	oauthExt := companionsync.InstalledExtension{
		Enabled: true,
		Manifest: companionsync.ExtensionManifest{
			ID:          "oauth-ext",
			Auth:        companionsync.ExtensionAuth{Type: "mcp-oauth"},
			Permissions: companionsync.ExtensionPermissions{MCP: true},
		},
	}
	if app.isExtensionUsable(oauthExt) {
		t.Fatal("expected logged-out oauth extension not to be usable")
	}
	validTok, _ := json.Marshal(companionsync.MCPOAuthSession{
		AccessToken: "tok-1",
		ExpiresAt:   time.Now().Add(time.Hour).Unix(),
	})
	if err := store.SaveExtensionSecret("oauth-ext", "oauth_token", string(validTok)); err != nil {
		t.Fatal(err)
	}
	if !app.isExtensionUsable(oauthExt) {
		t.Fatal("expected valid oauth extension to be usable")
	}
	expiredTok, _ := json.Marshal(companionsync.MCPOAuthSession{
		AccessToken: "tok-old",
		ExpiresAt:   time.Now().Add(-time.Hour).Unix(),
	})
	if err := store.SaveExtensionSecret("oauth-ext", "oauth_token", string(expiredTok)); err != nil {
		t.Fatal(err)
	}
	if app.isExtensionUsable(oauthExt) {
		t.Fatal("expected expired oauth extension without refresh token not to be usable")
	}

	keyExt := companionsync.InstalledExtension{
		Enabled: true,
		Manifest: companionsync.ExtensionManifest{
			ID:   "key-ext",
			Auth: companionsync.ExtensionAuth{Type: "apiKey"},
			Settings: []companionsync.ExtensionSettingField{
				{ID: "apiKey", Type: "password", Secret: true},
			},
		},
	}
	if app.isExtensionUsable(keyExt) {
		t.Fatal("expected apiKey extension without secret not to be usable")
	}
	if err := store.SaveExtensionSecret("key-ext", "apiKey", "sk-123"); err != nil {
		t.Fatal(err)
	}
	if !app.isExtensionUsable(keyExt) {
		t.Fatal("expected apiKey extension with secret to be usable")
	}
}

func TestExtensionAuthExpiredPreservesCredentialsAndIgnoresTextErrors(t *testing.T) {
	tmp := t.TempDir()
	extDir := filepath.Join(tmp, "extensions")
	sec := &testMemSecrets{data: map[string][]byte{}}
	store := companionsync.NewStore(filepath.Join(tmp, "companion"), extDir, sec)

	pkg := makeTestHJPSArchive(t, tmp, "auth-ext.hjps", `{
		"schemaVersion": 1,
		"id": "auth-ext",
		"name": "Auth Ext",
		"version": "1.0.0",
		"auth": { "type": "webLogin", "loginUrl": "https://example.com/login" },
		"permissions": { "webLogin": true },
		"contributes": {
			"provider": { "id": "auth", "name": "Auth", "dynamicModels": true },
			"providerActions": [{ "id": "balance", "name": "Balance" }]
		}
	}`, `export default {};`)

	inst, err := store.InstallArchive(pkg)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveExtensionSecret("auth-ext", "web_cookies", `[{"name":"sid","value":"abc"}]`); err != nil {
		t.Fatal(err)
	}
	if err := exthost.WriteModelCache(extDir, "auth-ext", exthost.ModelCache{
		ExtVersion: "1.0.0",
		Models:     []exthost.ModelContrib{{ID: "m1", Name: "Model 1"}},
	}); err != nil {
		t.Fatal(err)
	}
	cachePath, err := exthost.ModelCachePath(extDir, "auth-ext")
	if err != nil {
		t.Fatal(err)
	}

	app := newTestApp()
	app.SyncStore = store
	app.RefreshServices()
	app.selectServiceSection("ext:auth-ext")

	waitIdle := func() {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			ml, ab, _, _ := app.extensionRuntimeSnapshot("auth-ext")
			if !ml && !ab {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("timed out waiting for extension async task")
	}

	// 1. listModels error containing "401" and login words must not change login state or delete credentials/cache.
	app.extRefreshFn = func(_ context.Context, _ exthost.ExtensionSpec) (*exthost.ModelCache, error) {
		return nil, errors.New("req 40100: unauthorized 未登录")
	}
	app.refreshExtensionModelsAsync(nil, "auth-ext")
	waitIdle()
	if !app.isExtensionLoggedIn(inst.Manifest) {
		t.Fatal("listModels error with 401 text must not mark extension logged out")
	}
	if !store.HasExtensionWebSession("auth-ext") {
		t.Fatal("listModels error must not delete stored credentials")
	}
	if _, err := os.Stat(cachePath); err != nil {
		t.Fatalf("listModels error must not delete model cache: %v", err)
	}

	// 2. runProviderAction error or failure message containing "401" (without authExpired: true) must not change login state.
	app.extInvokeFn = func(_ context.Context, _ exthost.ExtensionSpec, _ string, _ json.RawMessage) (json.RawMessage, error) {
		return nil, errors.New("trace 40199 failed")
	}
	app.runExtensionProviderAction(nil, "auth-ext", "balance")
	waitIdle()
	if !app.isExtensionLoggedIn(inst.Manifest) || !store.HasExtensionWebSession("auth-ext") {
		t.Fatal("provider action error containing 401 must not alter login state or credentials")
	}

	app.extInvokeFn = func(_ context.Context, _ exthost.ExtensionSpec, _ string, _ json.RawMessage) (json.RawMessage, error) {
		return json.RawMessage(`{"success":false,"message":"code 401 未登录"}`), nil
	}
	app.runExtensionProviderAction(nil, "auth-ext", "balance")
	waitIdle()
	if !app.isExtensionLoggedIn(inst.Manifest) || !store.HasExtensionWebSession("auth-ext") {
		t.Fatal("provider action text message containing 401 must not alter login state or credentials")
	}

	// 3. Structured authExpired: true switches UI state to logged out in memory without deleting credentials or model cache.
	app.extInvokeFn = func(_ context.Context, _ exthost.ExtensionSpec, _ string, _ json.RawMessage) (json.RawMessage, error) {
		return json.RawMessage(`{"success":false,"authExpired":true}`), nil
	}
	app.runExtensionProviderAction(nil, "auth-ext", "balance")
	waitIdle()
	if app.isExtensionLoggedIn(inst.Manifest) {
		t.Fatal("expected structured authExpired: true to switch login state to logged out")
	}
	if app.isExtensionUsable(*inst) {
		t.Fatal("expected extension not usable while authExpired is active")
	}
	if !store.HasExtensionWebSession("auth-ext") {
		t.Fatal("authExpired must not delete stored credentials")
	}
	if _, err := os.Stat(cachePath); err != nil {
		t.Fatalf("authExpired must not delete disk model cache: %v", err)
	}
	if models := app.mergedExtensionModels(*inst); len(models) != 1 || models[0].ID != "m1" {
		t.Fatalf("authExpired must keep cached models intact, got %+v", models)
	}

	// 4. Manual refresh success restores logged-in state.
	app.extInvokeFn = func(_ context.Context, _ exthost.ExtensionSpec, _ string, _ json.RawMessage) (json.RawMessage, error) {
		return json.RawMessage(`{"success":true,"details":[{"label":"Balance","value":"42"}]}`), nil
	}
	app.runExtensionProviderAction(nil, "auth-ext", "balance")
	waitIdle()
	if !app.isExtensionLoggedIn(inst.Manifest) {
		t.Fatal("expected successful provider action refresh to restore login state")
	}

	// 5. Model refresh success also restores logged-in state after authExpired.
	app.handleExtensionAuthExpired(nil, inst.Manifest)
	if app.isExtensionLoggedIn(inst.Manifest) {
		t.Fatal("expected authExpired active before model refresh")
	}
	app.extRefreshFn = func(_ context.Context, spec exthost.ExtensionSpec) (*exthost.ModelCache, error) {
		return &exthost.ModelCache{
			ExtVersion: spec.Version,
			Models:     []exthost.ModelContrib{{ID: "m1", Name: "Model 1"}},
		}, nil
	}
	app.refreshExtensionModelsAsync(nil, "auth-ext")
	waitIdle()
	if !app.isExtensionLoggedIn(inst.Manifest) {
		t.Fatal("expected successful model refresh to restore login state")
	}

	// 6. Re-login success restores logged-in state after authExpired.
	app.handleExtensionAuthExpired(nil, inst.Manifest)
	app.onExtensionLoginSuccess(nil, "auth-ext")
	waitIdle()
	if !app.isExtensionLoggedIn(inst.Manifest) {
		t.Fatal("expected re-login success to restore login state")
	}
}

func TestExtensionSelectSettingDropdownAndAutoSave(t *testing.T) {
	tmp := t.TempDir()
	extDir := filepath.Join(tmp, "extensions")
	sec := &testMemSecrets{data: map[string][]byte{}}
	store := companionsync.NewStore(filepath.Join(tmp, "companion"), extDir, sec)

	pkg := makeTestHJPSArchive(t, tmp, "select-ext.hjps", `{
		"schemaVersion": 1,
		"id": "select-ext",
		"name": "Select Ext",
		"version": "1.0.0",
		"settings": [
			{
				"id": "quality",
				"label": "Quality",
				"type": "select",
				"default": "standard",
				"options": ["standard", "hd"]
			},
			{
				"id": "mode",
				"label": "Mode",
				"type": "select",
				"default": "fast",
				"options": [
					{ "value": "fast", "label": "FastMode" },
					{ "value": "accurate", "label": "AccurateMode" }
				]
			}
		]
	}`, `export default {};`)

	if _, err := store.InstallArchive(pkg); err != nil {
		t.Fatal(err)
	}

	app := newTestApp()
	app.SyncStore = store
	app.RefreshServices()
	app.ActiveTab.Set("services")
	app.selectServiceSection("ext:select-ext")

	tester := mui.NewTester(app.View, 960, 640)
	defer tester.Close()
	tester.Advance(100 * time.Millisecond)

	// Open the object-option select dropdown ("Mode") and pick "AccurateMode" -> value "accurate" must auto-save.
	mustClick(t, tester, "Mode")
	tester.Advance(50 * time.Millisecond)
	mustClick(t, tester, "AccurateMode")
	tester.Advance(50 * time.Millisecond)

	// Open the string-option select dropdown ("Quality") and pick "hd" -> value "hd" must auto-save.
	mustClick(t, tester, "Quality")
	tester.Advance(50 * time.Millisecond)
	mustClick(t, tester, "hd")
	tester.Advance(50 * time.Millisecond)

	cfg := store.GetExtensionConfig("select-ext")
	if cfg["mode"] != "accurate" || cfg["quality"] != "hd" {
		t.Fatalf("expected select choices auto-saved to config, got %+v", cfg)
	}
	assertNoUntracked(t, tester)
}

func TestExtensionDetailDefaultHiddenGroupAndBulkScope(t *testing.T) {
	tmp := t.TempDir()
	extDir := filepath.Join(tmp, "extensions")
	sec := &testMemSecrets{data: map[string][]byte{}}
	store := companionsync.NewStore(filepath.Join(tmp, "companion"), extDir, sec)

	pkg := makeTestHJPSArchive(t, tmp, "dh-ui.hjps", `{
		"schemaVersion": 1,
		"id": "dh-ui",
		"name": "DH UI",
		"version": "1.0.0",
		"contributes": {
			"provider": { "id": "dh-ui", "name": "DH UI" },
			"models": [
				{ "id": "new-v2", "name": "Model V2", "kind": "image" },
				{ "id": "old-v1", "name": "Model V1", "kind": "image", "defaultHidden": true },
				{ "id": "old-up", "name": "Old Upscale", "kind": "upscale", "defaultHidden": true }
			]
		}
	}`, `export default {};`)

	inst, err := store.InstallArchive(pkg)
	if err != nil {
		t.Fatal(err)
	}

	app := newTestApp()
	app.SyncStore = store
	app.RefreshServices()
	app.ActiveTab.Set("services")
	app.selectServiceSection("ext:dh-ui")

	merged := app.mergedExtensionModels(*inst)
	idNew := companionsync.ExtensionModelFullID("dh-ui", "new-v2")
	idOld := companionsync.ExtensionModelFullID("dh-ui", "old-v1")
	idOldUp := companionsync.ExtensionModelFullID("dh-ui", "old-up")

	// When "其他模型" is collapsed, bulk All Off / All On must only touch primary models.
	app.ServiceOtherModelsOpen.Set(false)
	app.setAllExtensionModels(nil, "dh-ui", merged, false)
	if !store.HiddenImageModels()[idNew] {
		t.Fatal("expected primary model hidden on bulk off")
	}
	if store.ShownExtensionModels()[idOld] || store.HiddenImageModels()[idOld] {
		t.Fatal("expected collapsed defaultHidden model untouched on bulk off")
	}

	app.setAllExtensionModels(nil, "dh-ui", merged, true)
	if store.HiddenImageModels()[idNew] {
		t.Fatal("expected primary model visible on bulk on")
	}
	if store.ShownExtensionModels()[idOld] || store.ShownExtensionModels()[idOldUp] {
		t.Fatal("expected collapsed defaultHidden models untouched on bulk on")
	}

	// Render detail page, verify "其他模型 (2)" disclosure, expand it, and bulk enable all.
	tester := mui.NewTester(app.View, 960, 640)
	defer tester.Close()
	tester.Advance(100 * time.Millisecond)

	mustClick(t, tester, "其他模型 (2)")
	tester.Advance(50 * time.Millisecond)
	if !app.ServiceOtherModelsOpen.Peek() {
		t.Fatal("expected 其他模型 (2) group to open on click")
	}

	app.setAllExtensionModels(nil, "dh-ui", merged, true)
	shown := store.ShownExtensionModels()
	if !shown[idOld] || !shown[idOldUp] {
		t.Fatalf("expected expanded bulk on to enable defaultHidden models, got shown=%+v", shown)
	}

	// Toggle one defaultHidden model off: removed from shown, not added to hidden.
	app.toggleExtensionModel(nil, idOld, true, false)
	if store.ShownExtensionModels()[idOld] || store.HiddenImageModels()[idOld] {
		t.Fatalf("expected idOld removed from shown and absent from hidden; shown=%+v hidden=%+v", store.ShownExtensionModels(), store.HiddenImageModels())
	}
	assertNoUntracked(t, tester)
}

func TestRunningHubManagerSiteSwitchDualKeysAndNoEmptyModels(t *testing.T) {
	tmp := t.TempDir()
	sec := &testMemSecrets{data: map[string][]byte{}}
	store := companionsync.NewStore(filepath.Join(tmp, "companion"), filepath.Join(tmp, "extensions"), sec)

	app := newTestApp()
	app.SyncStore = store
	var openedURLs []string
	app.openURL = func(u string) { openedURLs = append(openedURLs, u) }
	app.RefreshServices()
	app.ActiveTab.Set("services")

	tester := mui.NewTester(app.View, 960, 640)
	defer tester.Close()

	mustClick(t, tester, "RunningHub")
	if app.ServiceSection.Peek() != "prov:runninghub" {
		t.Fatalf("expected prov:runninghub selected, got %q", app.ServiceSection.Peek())
	}

	// Must not render empty model sections or "0 个模型" when provider has no built-in models.
	for _, forbidden := range []string{"图像模型", "润色模型", "0 个模型", "暂无模型", "全开", "全关"} {
		if tester.HasText(forbidden) {
			t.Fatalf("RunningHub detail must not render %q", forbidden)
		}
	}

	// CN site portal URL.
	mustClick(t, tester, "获取 API KEY")
	if len(openedURLs) != 1 || openedURLs[0] != companionsync.RunningHubPortalURLCN {
		t.Fatalf("expected CN portal URL, got %+v", openedURLs)
	}

	// Unsaved CN draft must flush to CN and never leak to Intl when switching sites.
	app.ServiceAPIKeyDraft.Set("sk-rh-cn-1")
	mustClick(t, tester, "国际站")
	tester.Advance(50 * time.Millisecond)

	if app.ServiceRunningHubSite.Peek() != companionsync.RunningHubSiteIntl {
		t.Fatalf("expected site=intl, got %q", app.ServiceRunningHubSite.Peek())
	}
	if store.GetRunningHubSite() != companionsync.RunningHubSiteIntl {
		t.Fatalf("expected persisted site=intl, got %q", store.GetRunningHubSite())
	}
	if got := store.GetRunningHubAPIKey(companionsync.RunningHubSiteCN); got != "sk-rh-cn-1" {
		t.Fatalf("expected CN key saved before switch, got %q", got)
	}
	if got := store.GetRunningHubAPIKey(companionsync.RunningHubSiteIntl); got != "" {
		t.Fatalf("expected Intl key empty (no leakage), got %q", got)
	}
	if app.ServiceAPIKeyDraft.Peek() != "" {
		t.Fatalf("expected empty draft on intl site, got %q", app.ServiceAPIKeyDraft.Peek())
	}

	// Intl site portal URL.
	mustClick(t, tester, "获取 API KEY")
	if len(openedURLs) != 2 || openedURLs[1] != companionsync.RunningHubPortalURLIntl {
		t.Fatalf("expected Intl portal URL, got %+v", openedURLs)
	}

	// Save Intl key, switch back to CN, verify CN key restored cleanly.
	app.ServiceAPIKeyDraft.Set("sk-rh-intl-2")
	app.saveCurrentProviderAPIKey(nil, companionsync.RunningHubProviderID)
	mustClick(t, tester, "国内站")
	tester.Advance(50 * time.Millisecond)

	if store.GetRunningHubAPIKey(companionsync.RunningHubSiteIntl) != "sk-rh-intl-2" {
		t.Fatalf("expected intl key persisted, got %q", store.GetRunningHubAPIKey(companionsync.RunningHubSiteIntl))
	}
	if app.ServiceAPIKeyDraft.Peek() != "sk-rh-cn-1" {
		t.Fatalf("expected CN key restored on switch back, got %q", app.ServiceAPIKeyDraft.Peek())
	}

	assertNoUntracked(t, tester)
}
