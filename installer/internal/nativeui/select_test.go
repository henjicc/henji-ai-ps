package nativeui

import (
	"errors"
	"fmt"
	"testing"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

func TestPsSelectFloatsWithoutPushingLayoutAndTogglesOnReclick(t *testing.T) {
	app := NewAppState(nil, nil, nil)
	selected := ui.NewSignal("a")

	tt := ui.NewTester(func() {
		ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill), s.Padding(20), s.Gap(12)).Children(func() {
			ui.Dynamic(func() {
				PsSelect(app, SelectOptions{
					Key:   "demo-select",
					Value: selected.Get(),
					Options: []SelectOption{
						{Value: "a", Label: "Option Alpha"},
						{Value: "b", Label: "Option Beta"},
						{Value: "c", Label: "Option Gamma"},
					},
					OnChange: func(v string) { selected.Set(v) },
				})
			})
			ui.Text("Below Anchor Sentinel").Style(s.FontSize(12))
		})
	}, 360, 480)
	tt.Frame()

	sentinelBefore, ok := tt.Find("Below Anchor Sentinel")
	if !ok {
		t.Fatal("sentinel not found before opening select")
	}

	// 1. Click trigger -> opens floating popover with running Enter animation & WITHOUT pushing sentinel downward.
	if err := tt.Click("Option Alpha"); err != nil {
		t.Fatalf("click trigger to open: %v", err)
	}
	tt.Frame()
	if !tt.Animating() {
		t.Fatal("expected PopoverTransition enter animation to be active right after opening")
	}
	tt.Advance(250 * time.Millisecond)
	if !tt.HasText("Option Beta") {
		t.Fatal("expected popover menu options to appear after clicking trigger")
	}
	sentinelOpen, ok := tt.Find("Below Anchor Sentinel")
	if !ok {
		t.Fatal("sentinel not found while select open")
	}
	if sentinelOpen.Y != sentinelBefore.Y {
		t.Fatalf("dropdown pushed layout down: sentinel Y changed from %.1f to %.1f", sentinelBefore.Y, sentinelOpen.Y)
	}

	// 2. Click trigger again -> MUST play Exit animation and close popover cleanly (not re-open!).
	if err := tt.Click("Option Alpha"); err != nil {
		t.Fatalf("click trigger to close: %v", err)
	}
	tt.Frame()
	if !tt.Animating() {
		t.Fatal("expected PopoverTransition exit animation to be active right after closing")
	}
	tt.Advance(250 * time.Millisecond)
	if tt.HasText("Option Beta") {
		t.Fatal("expected second click on trigger to close dropdown popover")
	}

	// 3. Re-open and select "Option Beta" -> updates value and closes popover.
	if err := tt.Click("Option Alpha"); err != nil {
		t.Fatalf("re-open trigger: %v", err)
	}
	tt.Advance(250 * time.Millisecond)
	if r, ok := tt.Find("Option Beta"); !ok {
		t.Fatal("Option Beta not found after reopen")
	} else {
		t.Logf("Option Beta rect: %+v", r)
	}
	if err := tt.Click("Option Beta"); err != nil {
		t.Fatalf("select option beta: %v", err)
	}
	tt.Advance(250 * time.Millisecond)
	if selected.Peek() != "b" {
		t.Fatalf("expected selected='b', got %q", selected.Peek())
	}
	if tt.HasText("Option Gamma") {
		t.Fatal("expected popover to close after selecting an option")
	}

	// 4. Open and click outside -> closes popover.
	if err := tt.Click("Option Beta"); err != nil {
		t.Fatalf("open before outside click: %v", err)
	}
	tt.Advance(250 * time.Millisecond)
	if !tt.HasText("Option Gamma") {
		t.Fatal("expected popover open before outside click")
	}
	tt.ClickAt(ui.Point{X: 340, Y: 460})
	tt.Advance(250 * time.Millisecond)
	if tt.HasText("Option Gamma") {
		t.Fatal("expected outside click to close dropdown popover")
	}
}

func TestPsSelectLiveUpdateKeepsOpenSearchAndScroll(t *testing.T) {
	app := NewAppState(nil, nil, nil)
	selected := ui.NewSignal("item-01")
	initial := make([]SelectOption, 0, 18)
	for i := 1; i <= 18; i++ {
		initial = append(initial, SelectOption{
			Value:      fmt.Sprintf("item-%02d", i),
			Label:      fmt.Sprintf("Model Item %02d", i),
			Group:      "ComfyUI",
			ProviderID: "comfyui",
		})
	}
	options := ui.NewSignalFunc(initial, nil)
	openCount := 0

	tt := ui.NewTester(func() {
		ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill), s.Padding(12), s.Gap(8)).Children(func() {
			PsSelect(app, SelectOptions{
				Key:            "live-select-demo",
				ValueFn:        selected.Get,
				OptionsFn:      options.Get,
				Searchable:     true,
				ShowGroupPills: true,
				OnOpen:         func() { openCount++ },
				OnChange:       func(v string) { selected.Set(v) },
			})
		})
	}, 360, 520)
	tt.SetReduceMotion(true)
	tt.Frame()

	// 1. Open dropdown -> OnOpen fires once.
	if err := tt.Click("Model Item 01"); err != nil {
		t.Fatalf("open dropdown: %v", err)
	}
	tt.Frame()
	if openCount != 1 {
		t.Fatalf("openCount = %d, want 1", openCount)
	}
	if !tt.HasText("Model Item 02") {
		t.Fatal("expected dropdown options to be visible")
	}

	// 2. Scroll down inside dropdown list and verify live update preserves open state & scroll offset.
	itemRect, ok := tt.Find("Model Item 03")
	if !ok {
		t.Fatal("Model Item 03 not found in open dropdown")
	}
	tt.Wheel(ui.Point{X: itemRect.X + itemRect.W/2, Y: itemRect.Y + itemRect.H/2}, 0, 120, true, 0)
	tt.Frame()
	scrollState := SmoothScrollFor("select-list-live-select-demo").State
	yBefore := scrollState.Y()
	if yBefore <= 0 {
		t.Fatalf("expected dropdown list to scroll down, Y=%v", yBefore)
	}

	// Update options while open: remove item-02, append a brand new ComfyUI workflow.
	updated := make([]SelectOption, 0, len(initial))
	for _, o := range initial {
		if o.Value != "item-02" {
			updated = append(updated, o)
		}
	}
	updated = append(updated, SelectOption{
		Value:      "comfyui:new_flow",
		Label:      "Fresh Workflow Live",
		Group:      "ComfyUI",
		ProviderID: "comfyui",
	})
	options.Set(updated)
	tt.Frame()

	if !tt.HasText("Fresh Workflow Live") {
		t.Fatalf("expected newly synced option to appear live while dropdown stays open; texts=%v", tt.Texts())
	}
	if tt.HasText("Model Item 02") {
		t.Fatal("expected deleted option to disappear immediately from open dropdown")
	}
	if yAfter := scrollState.Y(); yAfter != yBefore {
		t.Fatalf("scroll position lost on live update: before=%v after=%v", yBefore, yAfter)
	}

	// 3. Type search query, then update options again -> dropdown stays open and keeps query filtering.
	searchField, ok := tt.AccessByRole(ui.RoleTextField, "")
	if !ok {
		t.Fatal("expected search textfield inside open dropdown")
	}
	tt.ClickAt(ui.Point{
		X: searchField.Bounds.X + searchField.Bounds.W/2,
		Y: searchField.Bounds.Y + searchField.Bounds.H/2,
	})
	tt.Frame()
	tt.Type("Fresh")
	tt.Frame()
	if !tt.HasText("Fresh Workflow Live") || tt.HasText("Model Item 03") {
		t.Fatalf("search filter did not apply; texts=%v", tt.Texts())
	}

	updated2 := append(append([]SelectOption(nil), updated...), SelectOption{
		Value:      "comfyui:fresh_2",
		Label:      "Fresh Second Flow",
		Group:      "ComfyUI",
		ProviderID: "comfyui",
	})
	options.Set(updated2)
	tt.Frame()
	if !tt.HasText("Fresh Workflow Live") || !tt.HasText("Fresh Second Flow") || tt.HasText("Model Item 03") {
		t.Fatalf("search query was lost or failed to filter updated options; texts=%v", tt.Texts())
	}
}

func TestComfyAutoSyncTriggersGatingAndDeletedSelectionFallback(t *testing.T) {
	app := NewAppState(nil, nil, nil)
	type rpcCall struct {
		method string
		args   map[string]any
	}
	var calls []rpcCall
	failAutoSync := false
	app.rpcOverride = func(method string, args any, _ any) error {
		m, _ := args.(map[string]any)
		calls = append(calls, rpcCall{method: method, args: m})
		if method == "comfy.autoSync" && failAutoSync {
			return errors.New("connection refused")
		}
		return nil
	}
	autoSyncCalls := func() []rpcCall {
		var out []rpcCall
		for _, c := range calls {
			if c.method == "comfy.autoSync" {
				out = append(out, c)
			}
		}
		return out
	}

	makeSnap := func(enabled bool, baseURL string, models []SerializedModelSummary, defaultID string) *HostSnapshot {
		snap := sampleSnapshotForRootTest()
		snap.Settings.ComfyConfig.Enabled = enabled
		snap.Settings.ComfyConfig.BaseURL = baseURL
		snap.Settings.DefaultModelID = defaultID
		snap.VisibleModels = models
		snap.AllModels = models
		return snap
	}

	cloudModel := SerializedModelSummary{
		ID: "demo-model", Name: "Demo Image Model", Provider: "OpenAI", ProviderID: "openai",
		EditEnabled: true, GenerateEnabled: true,
	}
	comfyA := SerializedModelSummary{
		ID: "comfyui:wf_a", Name: "Comfy Flow A", Provider: "ComfyUI", ProviderID: "comfyui",
		EditEnabled: true, GenerateEnabled: true,
	}
	comfyB := SerializedModelSummary{
		ID: "comfyui:wf_b", Name: "Comfy Flow B", Provider: "ComfyUI", ProviderID: "comfyui",
		EditEnabled: true, GenerateEnabled: true,
	}

	// 1. Disabled ComfyUI or empty BaseURL must NOT trigger comfy.autoSync.
	app.Snapshot.Set(makeSnap(false, "http://127.0.0.1:8188", []SerializedModelSummary{cloudModel}, cloudModel.ID))
	tt := ui.NewTester(NewNativeCompanionView(app), 400, 720)
	tt.SetReduceMotion(true)
	tt.Frame()

	app.CollapseToBall()
	tt.Frame()
	app.ExpandFromBall()
	tt.Frame()
	if err := tt.Click("Demo Image Model"); err != nil {
		t.Fatalf("open disabled comfy model dropdown: %v", err)
	}
	tt.Frame()
	if n := len(autoSyncCalls()); n != 0 {
		t.Fatalf("disabled ComfyUI triggered %d comfy.autoSync calls, want 0", n)
	}
	// Close dropdown.
	if err := tt.Click("Demo Image Model"); err != nil {
		t.Fatalf("close dropdown: %v", err)
	}
	tt.Frame()

	app.Snapshot.Set(makeSnap(true, "   ", []SerializedModelSummary{cloudModel}, cloudModel.ID))
	tt.Frame()
	if app.TriggerComfyAutoSync(nil) || app.TriggerComfyAutoSyncOnDropdownOpen() {
		t.Fatal("blank ComfyUI baseUrl must not trigger comfy.autoSync")
	}

	// 2. Enabled ComfyUI with URL: expand from collapsed triggers default cooldown (nil args).
	app.Snapshot.Set(makeSnap(true, "http://127.0.0.1:8188", []SerializedModelSummary{comfyA, cloudModel}, comfyA.ID))
	tt.Frame()

	app.CollapseToBall()
	tt.Frame()
	app.ExpandFromBall()
	tt.Frame()
	gotSyncs := autoSyncCalls()
	if len(gotSyncs) != 1 {
		t.Fatalf("expand from collapsed comfy.autoSync calls=%d, want 1", len(gotSyncs))
	}
	if gotSyncs[0].args != nil {
		t.Fatalf("expand comfy.autoSync args=%v, want nil (reuse default 15s cooldown)", gotSyncs[0].args)
	}

	// 3. Opening Create model dropdown triggers explicit shorter minIntervalMs (not force),
	//    connection failure is silent (no toast, list preserved). Select Comfy Flow A, reopen.
	failAutoSync = true
	if err := tt.Click("Demo Image Model"); err != nil {
		t.Fatalf("open create model dropdown: %v", err)
	}
	tt.Frame()
	gotSyncs = autoSyncCalls()
	if len(gotSyncs) != 2 {
		t.Fatalf("dropdown open comfy.autoSync calls=%d, want 2", len(gotSyncs))
	}
	if gotSyncs[1].args["minIntervalMs"] != comfyDropdownAutoSyncMinIntervalMs {
		t.Fatalf("dropdown open minIntervalMs=%v, want %d", gotSyncs[1].args["minIntervalMs"], comfyDropdownAutoSyncMinIntervalMs)
	}
	if _, hasForce := gotSyncs[1].args["force"]; hasForce {
		t.Fatalf("dropdown open must not set force=true: %v", gotSyncs[1].args)
	}
	if len(app.Toasts.Peek()) != 0 {
		t.Fatalf("offline comfy.autoSync must stay silent, got toasts=%+v", app.Toasts.Peek())
	}
	if err := tt.Click("Comfy Flow A"); err != nil {
		t.Fatalf("select Comfy Flow A: %v", err)
	}
	tt.Frame()
	if err := tt.Click("Comfy Flow A"); err != nil {
		t.Fatalf("reopen create model dropdown on Comfy Flow A: %v", err)
	}
	tt.Frame()
	if !tt.HasText("Demo Image Model") {
		t.Fatal("dropdown must remain open with existing models after offline error")
	}

	// 4. Live snapshot removes selected comfyA and adds comfyB while dropdown is open:
	//    dropdown stays open, comfyA disappears, comfyB appears, selection falls back to DefaultModelID.
	app.Snapshot.Set(makeSnap(true, "http://127.0.0.1:8188", []SerializedModelSummary{cloudModel, comfyB}, cloudModel.ID))
	tt.Frame()
	if !tt.HasText("Comfy Flow B") {
		t.Fatalf("expected newly synced Comfy Flow B in open dropdown; texts=%v", tt.Texts())
	}
	if tt.HasText("Comfy Flow A") {
		t.Fatalf("expected deleted Comfy Flow A to vanish; texts=%v", tt.Texts())
	}
	// Close dropdown and verify the trigger label fell back to Demo Image Model.
	tt.Key(0, ui.KeyEscape)
	tt.Frame()
	if !tt.HasText("Demo Image Model") {
		t.Fatalf("expected selected model to fall back to Demo Image Model after comfyA deletion; texts=%v", tt.Texts())
	}
}
