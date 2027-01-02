package nativeui

import (
	"reflect"
	"testing"

	"github.com/egoist/mygo/ui"
)

func TestCreateRatioOptionsAndSubmitPayload(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	var lastRunArgs map[string]any
	a.rpcAsyncOverride = func(method string, args any, out any, onDone func(err error)) {
		if method == "create.run" {
			lastRunArgs, _ = args.(map[string]any)
			if onDone != nil {
				onDone(nil)
			}
		}
	}

	presets := []string{"1:1", "16:9"}
	a.Snapshot.Set(&HostSnapshot{
		VisibleModels: []SerializedModelSummary{
			{ID: "model-a", Name: "Model A", Provider: "Demo", ProviderID: "demo", GenerateEnabled: true},
			{ID: "model-b", Name: "Model B", Provider: "Demo", ProviderID: "demo", GenerateEnabled: true},
		},
		Settings: HostSettingsSnapshot{
			Language:       "zh",
			DefaultModelID: "model-a",
			RatioPresets:   presets,
		},
	})

	cc := NewCreateController()
	cc.ModelID.Set("model-a")
	cc.ControlsModelID.Set("model-a")

	// 1. uiState == nil in generate mode falls back to Settings.RatioPresets.
	d := computeCreateDerived(a, cc, true, false)
	if !reflect.DeepEqual(d.ratioOptions, presets) {
		t.Fatalf("nil uiState ratioOptions = %v, want %v", d.ratioOptions, presets)
	}

	// 2. Non-nil matching uiState with empty SupportedRatios hides ratio selector and omits stale outputAspectRatio.
	cc.OutputRatio.Set("16:9")
	cc.UIState.Set(&ResolvedModelUiState{
		ModelID:         "model-a",
		SupportedRatios: []string{},
	})
	d = computeCreateDerived(a, cc, true, false)
	if len(d.ratioOptions) != 0 {
		t.Fatalf("empty SupportedRatios ratioOptions = %v, want empty", d.ratioOptions)
	}
	if d.isExplicitRatio {
		t.Fatal("expected isExplicitRatio=false when ratio selector is hidden")
	}

	// Mount CreateView to verify rendering and create.run submission payload.
	tt := ui.NewTester(func() {
		RenderCreateView(a, cc, true, nil)
	}, 360, 680)
	defer tt.Close()
	tt.Frame()

	if tt.HasText(a.T("label_output_ratio")) {
		t.Fatal("expected output ratio label hidden when SupportedRatios is empty")
	}
	if err := tt.Click(a.T("btn_generate")); err != nil {
		t.Fatalf("click generate: %v", err)
	}
	tt.Frame()
	if lastRunArgs == nil {
		t.Fatal("expected create.run RPC call")
	}
	if _, hasRatio := lastRunArgs["outputAspectRatio"]; hasRatio {
		t.Fatalf("hidden ratio selector must not submit stale outputAspectRatio, got %v", lastRunArgs["outputAspectRatio"])
	}

	// 3. Matching uiState with explicit SupportedRatios uses it verbatim and submits selected ratio.
	cc.UIState.Set(&ResolvedModelUiState{
		ModelID:         "model-a",
		SupportedRatios: []string{"4:3"},
	})
	cc.OutputRatio.Set("4:3")
	tt.Frame()
	if !tt.HasText(a.T("label_output_ratio")) {
		t.Fatal("expected output ratio label visible when SupportedRatios is non-empty")
	}
	lastRunArgs = nil
	if err := tt.Click(a.T("btn_generate")); err != nil {
		t.Fatalf("click generate with explicit ratio: %v", err)
	}
	tt.Frame()
	if got := lastRunArgs["outputAspectRatio"]; got != "4:3" {
		t.Fatalf("submitted outputAspectRatio = %v, want 4:3", got)
	}

	// 4. While switching from model-a to model-b before model-b's uiState arrives,
	// do not reuse model-a's uiState or flash RatioPresets, and do not submit stale outputAspectRatio.
	cc.skipInitModel = "model-b"
	cc.ControlsModelID.Set("model-b")
	cc.ModelID.Set("model-b")
	tt.Frame()

	d = computeCreateDerived(a, cc, true, false)
	if len(d.ratioOptions) != 0 {
		t.Fatalf("transitioning model ratioOptions = %v, want empty", d.ratioOptions)
	}
	if tt.HasText(a.T("label_output_ratio")) {
		t.Fatal("expected output ratio label hidden while previous model uiState is still held")
	}
	lastRunArgs = nil
	if err := tt.Click(a.T("btn_generate")); err != nil {
		t.Fatalf("click generate during model switch: %v", err)
	}
	tt.Frame()
	if _, hasRatio := lastRunArgs["outputAspectRatio"]; hasRatio {
		t.Fatalf("model switch transition must not submit stale outputAspectRatio, got %v", lastRunArgs["outputAspectRatio"])
	}
}
