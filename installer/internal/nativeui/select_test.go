package nativeui

import (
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
