package nativeui

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
)

func TestSettingsAutoSavesWithoutSaveButtons(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	var mu sync.Mutex
	calls := make([]struct {
		method string
		args   map[string]any
	}, 0)

	unified := UnifiedSettingsState{
		ProviderKeys: map[string]string{
			"custom": "old-key",
		},
		LlmProviders: []ManagedLlmProvider{
			{
				ID:                 "custom",
				DisplayName:        "自定义 OpenAI 兼容",
				BaseURL:            "https://old.example/v1",
				RequiresBaseURL:    true,
				BaseURLPlaceholder: "https://api.example.com/v1",
				HasKey:             true,
				Enabled:            true,
			},
		},
		ComfyToken: "old-token",
	}

	a.rpcOverride = func(method string, args any, out any) error {
		if method == "settings.getUnifiedState" {
			if dst, ok := out.(*UnifiedSettingsState); ok {
				*dst = unified
			}
			return nil
		}
		mu.Lock()
		m, _ := args.(map[string]any)
		calls = append(calls, struct {
			method string
			args   map[string]any
		}{method: method, args: m})
		mu.Unlock()
		return nil
	}

	snap := &HostSnapshot{
		Providers: []SerializedProviderInfo{
			{ID: "custom", LabelKey: "provider_custom", Enabled: true, HasKey: true},
		},
		Settings: HostSettingsSnapshot{Language: "zh"},
	}
	snap.Settings.ComfyConfig.Enabled = true
	snap.Settings.ComfyConfig.BaseURL = "http://127.0.0.1:8188"
	a.Snapshot.Set(snap)
	a.LocalOnboardingDismissed.Set(true)
	a.ShowSettings.Set(true)
	a.SettingsTab.Set(SettingsTabProviders)
	a.SettingsProviderID.Set("custom")

	sc := NewSettingsController()
	sc.debounceDelay = 25 * time.Millisecond
	a.SetFlushSettingsHandler(func() { sc.FlushPending(a) })

	tt := ui.NewTester(func() {
		RenderSettingsView(a, sc)
	}, 360, 680)
	tt.Frame()

	// Provider detail (API Key + Base URL) must contain zero "保存" buttons.
	if _, ok := tt.AccessByRole(ui.RoleButton, "保存"); ok {
		t.Fatal("provider detail settings must not render any 保存 button")
	}

	// Typing API Key & Base URL auto-saves on debounce without clicking any button.
	sc.APIKeyDraft.Set("sk-live-new-key")
	sc.scheduleSaveAPIKey(a, "custom", "sk-live-new-key")
	sc.BaseURLDraft.Set("https://new.example/v1")
	sc.scheduleSaveBaseURL(a, "custom", "https://new.example/v1")
	time.Sleep(80 * time.Millisecond)

	// Switching to ComfyUI detail and editing URL/Token flushes cleanly on CloseProviderDetail.
	a.OpenProviderDetail("comfyui")
	tt.Frame()
	if _, ok := tt.AccessByRole(ui.RoleButton, "保存"); ok {
		t.Fatal("ComfyUI detail settings must not render any 保存 button")
	}
	sc.ComfyURLDraft.Set("http://127.0.0.1:8199")
	sc.ComfyTokenDraft.Set("tok-xyz")
	a.CloseProviderDetail()

	mu.Lock()
	defer mu.Unlock()
	seen := map[string]string{}
	for _, c := range calls {
		switch c.method {
		case "settings.saveProviderApiKey":
			seen[c.method], _ = c.args["value"].(string)
		case "settings.saveLlmProviderBaseUrl":
			seen[c.method], _ = c.args["baseUrl"].(string)
		case "comfy.saveConfig":
			if u, ok := c.args["baseUrl"].(string); ok {
				seen[c.method] = u
			}
		case "comfy.saveToken":
			seen[c.method], _ = c.args["token"].(string)
		}
	}
	if seen["settings.saveProviderApiKey"] != "sk-live-new-key" {
		t.Fatalf("expected auto-saved API key, got %+v", seen)
	}
	if seen["settings.saveLlmProviderBaseUrl"] != "https://new.example/v1" {
		t.Fatalf("expected auto-saved Base URL, got %+v", seen)
	}
	if seen["comfy.saveConfig"] != "http://127.0.0.1:8199" {
		t.Fatalf("expected flushed ComfyUI URL on close, got %+v", seen)
	}
	if seen["comfy.saveToken"] != "tok-xyz" {
		t.Fatalf("expected flushed ComfyUI token on close, got %+v", seen)
	}
}

func TestSettingsFlushPendingSyncSavesBeforeShutdown(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	var mu sync.Mutex
	savedKey := ""
	a.rpcOverride = func(method string, args any, _ any) error {
		if method == "settings.saveProviderApiKey" {
			mu.Lock()
			m, _ := args.(map[string]any)
			savedKey, _ = m["value"].(string)
			mu.Unlock()
		}
		return nil
	}

	sc := NewSettingsController()
	a.SetFlushSettingsSyncHandler(func(ctx context.Context) { sc.FlushPendingSync(a, ctx) })
	a.SettingsProviderID.Set("custom")
	sc.APIKeyDraft.Set("sk-sync-before-close")
	sc.scheduleSaveAPIKey(a, "custom", "sk-sync-before-close")

	a.FlushSettingsSync(context.Background())

	mu.Lock()
	defer mu.Unlock()
	if savedKey != "sk-sync-before-close" {
		t.Fatalf("expected FlushSettingsSync to persist dirty API key immediately, got %q", savedKey)
	}
}
