package nativeui

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

func TestToolsViewSwitchToOutpaintNoPanic(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	snap := &HostSnapshot{
		Tools: []SerializedToolDef{
			{ID: "image-erase", Name: "AI 擦除"},
			{ID: "outpaint", Name: "AI 扩图"},
		},
		Providers: []SerializedProviderInfo{
			{ID: "kie", Enabled: true, HasKey: true},
		},
		VisibleModels: []SerializedModelSummary{
			{ID: "m1", Name: "Model 1", Provider: "KIE", ProviderID: "kie"},
		},
		Settings: HostSettingsSnapshot{Language: "zh"},
	}
	a.Snapshot.Set(snap)
	a.LocalOnboardingDismissed.Set(true)
	a.ActiveTab.Set(TabTools)

	tt := ui.NewTester(NewNativeCompanionView(a), 360, 680)
	tt.Frame()
	_ = tt.Image()

	// Exact user flow: open the Tool Selector dropdown and click "AI 扩图"
	if err := tt.Click("AI 擦除"); err != nil {
		t.Fatalf("click tool dropdown trigger: %v", err)
	}
	tt.Frame()
	if err := tt.Click("AI 扩图"); err != nil {
		t.Fatalf("click AI 扩图 option: %v", err)
	}
	tt.Frame()
	_ = tt.Image()
}

func TestOutpaintToolRendersModelControlsWithNilRatioField(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	snap := &HostSnapshot{
		Tools: []SerializedToolDef{
			{ID: "outpaint", Name: "AI 扩图"},
		},
		Settings: HostSettingsSnapshot{Language: "zh", ShowPriceEstimate: true},
	}
	a.Snapshot.Set(snap)
	tc := NewToolsController()
	tc.SelectedToolID.Set("outpaint")
	tc.OutpaintCanvas.Set(&OutpaintCanvasContext{
		DocumentID: 1, DocumentName: "doc.psd", Width: 1000, Height: 800,
		WorkingWidth: 1000, WorkingHeight: 800,
	})
	tc.OutpaintModels.Set([]OutpaintModelSummary{
		{ID: "m1", Name: "Model 1", Provider: "KIE", ProviderID: "kie"},
	})
	tc.OutpaintModelID.Set("m1")

	tt := ui.NewTester(func() {
		RenderToolsView(a, tc, true, func() {})
	}, 360, 680)

	// Regression guard: ShowQualitySelect=false must not dereference nil renderRatioField.
	tc.OutpaintUIState.Set(&ResolvedModelUiState{
		ModelID:             "m1",
		ShowQualitySelect:   false,
		Capabilities:        ModelCapabilities{Resolution: true, AspectRatio: true},
		ResolutionOptions:   []string{"1K", "2K"},
		EffectiveResolution: "1K",
	})
	tt.Frame()
	_ = tt.Image()

	// Also verify ShowQualitySelect=true renders full-width quality dropdown cleanly.
	tc.OutpaintUIState.Set(&ResolvedModelUiState{
		ModelID:           "m1",
		ShowQualitySelect: true,
		QualityOptions:    []string{"standard", "high"},
	})
	tt.Frame()
	_ = tt.Image()
}
