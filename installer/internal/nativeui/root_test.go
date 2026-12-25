package nativeui

import (
	"testing"

	"github.com/egoist/mygo/ui"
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
			{ID: "ai-upscale", Name: "高清放大"},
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
	app := NewAppState(nil, nil, nil)
	app.Snapshot.Set(sampleSnapshotForRootTest())

	tt := ui.NewTester(NewNativeCompanionView(app), 400, 720)

	// 1. Create tab (default)
	tt.Frame()

	// 2. Tools tab
	app.SelectTab(TabTools)
	tt.Frame()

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
}
