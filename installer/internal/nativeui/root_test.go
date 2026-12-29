package nativeui

import (
	"testing"

	"github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
)

func sampleSnapshotForRootTest() *HostSnapshot {
	docID := 101
	snap := &HostSnapshot{
		PluginVersion:          "0.3.0",
		HasAnyConfiguredEngine: true,
		OnboardingDismissed:    true,
		ActiveDocumentID:       &docID,
		CanvasRevision:         1,
		Providers: []SerializedProviderInfo{
			{ID: "openai", LabelKey: "provider_openai", Enabled: true, HasKey: true},
		},
		AllModels: []SerializedModelSummary{
			{
				ID:               "demo-model",
				Name:             "Demo Image Model",
				Provider:         "OpenAI",
				ProviderID:       "openai",
				EditEnabled:      true,
				GenerateEnabled:  true,
				RefImagesEnabled: true,
				MaxRefImages:     4,
			},
		},
		VisibleModels: []SerializedModelSummary{
			{
				ID:               "demo-model",
				Name:             "Demo Image Model",
				Provider:         "OpenAI",
				ProviderID:       "openai",
				EditEnabled:      true,
				GenerateEnabled:  true,
				RefImagesEnabled: true,
				MaxRefImages:     4,
			},
		},
		Tools: []SerializedToolDef{
			{ID: "image-erase", Name: "擦除"},
			{ID: "outpaint", Name: "扩图"},
			{ID: "image-upscale", Name: "高清放大"},
			{ID: "layer-decomposition", Name: "图层分离"},
			{ID: "quick-save", Name: "快速保存"},
		},
		Tasks: []SerializedTask{
			{
				TaskID:       "task-1",
				DocumentID:   101,
				DocumentName: "sample.psd",
				ModelID:      "demo-model",
				Prompt:       "test prompt",
				Status:       "completed",
				TargetCount:  1,
				CreatedAt:    1700000000000,
			},
		},
	}
	snap.Settings.Language = "zh"
	return snap
}

func TestNativeCompanionRootRendersAllViewsWithoutPanic(t *testing.T) {
	// Start with Snapshot == nil (exact cold-boot loading spinner state) and verify
	// reactive transition to Create tab when Snapshot arrives!
	app := NewAppState(nil, nil, nil)
	tt := ui.NewTester(NewNativeCompanionView(app), 400, 720)
	tt.Frame()

	// Snapshot arrives asynchronously after boot: must leave spinner and mount Tab bar + Create tab.
	app.Snapshot.Set(sampleSnapshotForRootTest())
	tt.Frame()
	if !tt.HasText("创作") || !tt.HasText("生成图像") {
		t.Fatalf("expected Create tab UI to mount reactively once Snapshot arrives; texts=%v", tt.Texts())
	}

	// 2. Tools tab
	app.SelectTab(TabTools)
	tt.Frame()
	if !tt.HasText("擦除") {
		t.Fatalf("expected Tools tab UI to mount reactively; texts=%v", tt.Texts())
	}

	// 3. Tasks tab
	app.SelectTab(TabTasks)
	tt.Frame()

	// 4. Settings overlay across General / Defaults / Providers / ComfyUI detail
	app.OpenSettings(SettingsTabGeneral, FilterAll, "")
	tt.Frame()
	app.OpenSettings(SettingsTabDefaults, FilterAll, "")
	tt.Frame()
	app.OpenSettings(SettingsTabProviders, FilterAll, "")
	tt.Frame()
	app.OpenSettings(SettingsTabProviders, FilterAll, "local")
	tt.Frame()
	app.CloseSettings()
	tt.Frame()

	// 5. Onboarding view
	app.ManualOnboarding.Set(true)
	tt.Frame()
	app.ManualOnboarding.Set(false)
	tt.Frame()

	// 6. Erase drawing & selection adjust full-panel overlays
	snap := *app.Snapshot.Peek()
	snap.EraseState.Active = true
	app.Snapshot.Set(&snap)
	tt.Frame()
	snap.EraseState.Active = false
	snap.EraseState.AdjustingSelection = true
	app.Snapshot.Set(&snap)
	tt.Frame()
	snap.EraseState.AdjustingSelection = false
	app.Snapshot.Set(&snap)
	tt.Frame()

	// 7. Interactive Lightbox overlay
	app.OpenLightbox([]LightboxItem{{Alt: "preview", CanPlace: true, CanRef: true, CanSave: true}}, 0)
	tt.Frame()
	if !tt.HasText("100%") {
		t.Fatalf("expected Lightbox HUD to mount reactively; texts=%v", tt.Texts())
	}
	app.Lightbox.Set(nil)
	tt.Frame()

	// 8. All 4 Photoshop brightness themes + floating ball collapse/expand
	for _, th := range []ThemeName{ThemeDarkest, ThemeDark, ThemeMedium, ThemeLight} {
		app.Theme.Set(th)
		tt.Frame()
	}
	app.Collapsed.Set(true)
	tt.Frame()
	app.ExpandFromBall()
	tt.Frame()

	// Check for any untracked signal reads across all visited views.
	if untracked := tt.Untracked(); len(untracked) > 0 {
		t.Logf("untracked signal reads (%d):", len(untracked))
		for _, u := range untracked {
			t.Logf("  %s", u)
		}
	}
}

func TestDirectionalNavigationAndCompactModelList(t *testing.T) {
	app := NewAppState(nil, nil, nil)
	snap := sampleSnapshotForRootTest()
	snap.AllModels = append(snap.AllModels,
		SerializedModelSummary{ID: "demo-m2", Name: "Demo Model 2", Provider: "OpenAI", ProviderID: "openai"},
		SerializedModelSummary{ID: "demo-hidden", Name: "Legacy Hidden Model", Provider: "OpenAI", ProviderID: "openai", DefaultHidden: true, Hidden: true},
	)
	tt := ui.NewTester(NewNativeCompanionView(app), 400, 720)
	app.Snapshot.Set(snap)
	tt.Frame()
	for range 25 {
		tt.Frame()
	}

	// 1. Horizontal tab switch right (Create -> Tools): dir = +1 and animates horizontally.
	app.SelectTab(TabTools)
	tt.Frame()
	if dir := app.TabSlideDir.Peek(); dir != 1 {
		t.Fatalf("Create -> Tools TabSlideDir = %v, want +1", dir)
	}
	if !tt.Animating() {
		t.Fatal("expected horizontal tab transition to animate on Create -> Tools")
	}
	for range 25 {
		tt.Frame()
	}

	// 2. Horizontal tab switch left (Tools -> Create): dir = -1.
	app.SelectTab(TabCreate)
	tt.Frame()
	if dir := app.TabSlideDir.Peek(); dir != -1 {
		t.Fatalf("Tools -> Create TabSlideDir = %v, want -1", dir)
	}
	if !tt.Animating() {
		t.Fatal("expected horizontal tab transition to animate on Tools -> Create")
	}
	for range 25 {
		tt.Frame()
	}

	// 3. Push Settings (leftward, dir = +1), switch Settings tabs horizontally, push Provider detail, pop back.
	app.OpenSettings(SettingsTabGeneral, FilterAll, "")
	tt.Frame()
	if dir := app.SurfaceSlideDir.Peek(); dir != 1 {
		t.Fatalf("OpenSettings SurfaceSlideDir = %v, want +1", dir)
	}
	if !tt.Animating() {
		t.Fatal("expected Settings push transition to animate")
	}
	for range 25 {
		tt.Frame()
	}

	app.SelectSettingsTab(SettingsTabProviders)
	tt.Frame()
	if dir := app.SettingsTabSlideDir.Peek(); dir != 1 {
		t.Fatalf("General -> Providers SettingsTabSlideDir = %v, want +1", dir)
	}
	for range 25 {
		tt.Frame()
	}

	// Push into OpenAI detail subpage (dir = +1) and verify compact model rows render.
	app.OpenProviderDetail("openai")
	tt.Frame()
	if dir := app.SettingsDetailSlideDir.Peek(); dir != 1 {
		t.Fatalf("OpenProviderDetail SettingsDetailSlideDir = %v, want +1", dir)
	}
	if !tt.HasText("Demo Image Model") || !tt.HasText("Demo Model 2") {
		t.Fatalf("expected compact model list rows in provider detail; texts=%v", tt.Texts())
	}
	for range 25 {
		tt.Frame()
	}

	// Pop Provider detail back to Providers list (rightward, dir = -1).
	app.CloseProviderDetail()
	tt.Frame()
	if dir := app.SettingsDetailSlideDir.Peek(); dir != -1 {
		t.Fatalf("CloseProviderDetail SettingsDetailSlideDir = %v, want -1", dir)
	}
	if !tt.Animating() {
		t.Fatal("expected provider detail pop transition to animate")
	}
	for range 25 {
		tt.Frame()
	}

	// Pop Settings back to Main Tabs (rightward, dir = -1).
	app.CloseSettings()
	tt.Frame()
	if dir := app.SurfaceSlideDir.Peek(); dir != -1 {
		t.Fatalf("CloseSettings SurfaceSlideDir = %v, want -1", dir)
	}
	if !tt.Animating() {
		t.Fatal("expected Settings pop transition to animate")
	}
}

func TestTitlebarHidesPSVersionWhenConnectedAndMiniDockDoesNotBounceOnTicks(t *testing.T) {
	app := NewAppState(nil, nil, nil)
	snap := sampleSnapshotForRootTest()
	snap.Tasks = []SerializedTask{
		{
			TaskID:       "run-1",
			DocumentID:   101,
			DocumentName: "sample.psd",
			ModelID:      "demo-model",
			Prompt:       "test",
			Status:       "running",
			Stage:        "generate",
			TargetCount:  1,
			CreatedAt:    1700000000000,
		},
	}
	app.NowTick.Set(1700000002000)
	app.Snapshot.Set(snap)
	app.reconcileTaskAttentionLocked(snap)
	app.BridgeStatus.Set(companion.BridgeStatus{Connected: false})

	tt := ui.NewTester(NewNativeCompanionView(app), 400, 720)
	tt.Frame()
	if !tt.HasText("未连接 Photoshop") {
		t.Fatalf("expected disconnected warning in titlebar; texts=%v", tt.Texts())
	}

	app.BridgeStatus.Set(companion.BridgeStatus{Connected: true, PSVersion: "22.5.9"})
	tt.Frame()
	if tt.HasText("PS 22.5.9") || tt.HasText("未连接 Photoshop") {
		t.Fatalf("expected clean titlebar without PS version when connected; texts=%v", tt.Texts())
	}

	// Let initial MiniDock enter settle, then tick NowTick and verify the dock label Y stays fixed (no collapse bounce).
	for range 25 {
		tt.Frame()
	}
	findPctRect := func() (ui.Rect, string, bool) {
		for _, txt := range tt.Texts() {
			if len(txt) > 0 && txt[len(txt)-1] == '%' {
				r, ok := tt.Find(txt)
				return r, txt, ok
			}
		}
		return ui.Rect{}, "", false
	}
	rBefore, txtBefore, ok := findPctRect()
	if !ok {
		t.Fatalf("expected MiniDock running percentage text; texts=%v", tt.Texts())
	}

	app.NowTick.Set(1700000008000)
	tt.Frame()
	rAfter, txtAfter, ok := findPctRect()
	if !ok {
		t.Fatalf("expected MiniDock running percentage text after tick; texts=%v", tt.Texts())
	}
	if txtAfter == txtBefore {
		t.Fatalf("expected percentage text to update on NowTick, stayed %q", txtAfter)
	}
	if rAfter.Y != rBefore.Y || rAfter.H != rBefore.H {
		t.Fatalf("mini-dock bounced on NowTick: rect changed from %+v to %+v", rBefore, rAfter)
	}
}

func TestTitlebarDragDoesNotBlurOnPressAndRestoresFocusOnRelease(t *testing.T) {
	app := NewAppState(nil, nil, nil)
	app.BridgeStatus.Set(companion.BridgeStatus{Connected: true})
	drag := &titlebarDragState{}

	tt := ui.NewTester(func() {
		renderTitlebarWithState(app, drag, func() {})
	}, 360, 120)
	tt.Frame()

	brandRect, ok := tt.Find("痕迹 AI")
	if !ok {
		t.Fatalf("expected titlebar brand text; texts=%v", tt.Texts())
	}
	start := ui.Point{X: brandRect.X + brandRect.W/2, Y: brandRect.Y + brandRect.H/2}

	// Mark a text input active so we can observe whether RestorePhotoshopFocus() fires.
	app.OnTextInputFocusChange(true)

	// 1. PointerPress on titlebar MUST activate drag and MUST NOT call RestorePhotoshopFocus()
	//    (on macOS NSPanel, resignKeyWindow on press emits SurfaceBlur -> PointerCancel).
	tt.Press(start, 0)
	tt.Frame()
	if !drag.active {
		t.Fatal("expected titlebar drag to be active after PointerPress")
	}
	app.focusMu.Lock()
	activeAfterPress := app.activeTextInputs
	app.focusMu.Unlock()
	if activeAfterPress != 1 {
		t.Fatalf("RestorePhotoshopFocus fired prematurely on PointerPress (activeTextInputs=%d, want 1)", activeAfterPress)
	}

	// 2. Reactive BridgeStatus rebuild mid-drag must preserve drag.active.
	app.BridgeStatus.Set(companion.BridgeStatus{Connected: true, DockEdge: "right"})
	tt.Frame()
	tt.MoveTo(ui.Point{X: start.X + 48, Y: start.Y + 24})
	tt.Frame()
	if !drag.active {
		t.Fatal("expected titlebar drag to remain active across BridgeStatus rebuild and PointerMove")
	}

	// 3. PointerRelease ends drag and cleanly restores Photoshop focus.
	tt.Release(ui.Point{X: start.X + 48, Y: start.Y + 24})
	tt.Frame()
	if drag.active {
		t.Fatal("expected titlebar drag to end after PointerRelease")
	}
	app.focusMu.Lock()
	activeAfterRelease := app.activeTextInputs
	app.focusMu.Unlock()
	if activeAfterRelease != 0 {
		t.Fatalf("expected RestorePhotoshopFocus to run on PointerRelease (activeTextInputs=%d, want 0)", activeAfterRelease)
	}
}
