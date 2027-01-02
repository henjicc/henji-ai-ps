package nativeui

import (
	"context"
	"encoding/json"
	"errors"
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

func TestRunningHubSiteSwitchDoesNotLeakUnsavedKey(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	var mu sync.Mutex
	type keySave struct {
		site string
		key  string
	}
	var keySaves []keySave
	var siteSaves []string
	releaseCNKeySave := make(chan struct{})
	cnSaveStarted := make(chan struct{}, 1)

	a.rpcAsyncOverride = func(method string, args any, out any, onDone func(err error)) {
		m, _ := args.(map[string]any)
		switch method {
		case "settings.getUnifiedState":
			if dst, ok := out.(*UnifiedSettingsState); ok {
				*dst = UnifiedSettingsState{ProviderKeys: map[string]string{}}
			}
			if onDone != nil {
				onDone(nil)
			}
		case "runninghub.getState":
			if dst, ok := out.(*RunningHubState); ok {
				*dst = RunningHubState{
					Site: RunningHubSiteCN,
					Keys: RunningHubKeys{CN: "cn-old", Intl: "intl-old"},
				}
			}
			if onDone != nil {
				onDone(nil)
			}
		case "runninghub.saveKey":
			site, _ := m["site"].(string)
			key, _ := m["key"].(string)
			mu.Lock()
			keySaves = append(keySaves, keySave{site: site, key: key})
			mu.Unlock()
			if site == RunningHubSiteCN {
				select {
				case cnSaveStarted <- struct{}{}:
				default:
				}
				// Delay CN key save response so it arrives AFTER user switched to intl
				// with a stale site="cn" payload.
				go func() {
					<-releaseCNKeySave
					if dst, ok := out.(*RunningHubState); ok {
						*dst = RunningHubState{
							Site: RunningHubSiteCN,
							Keys: RunningHubKeys{CN: key, Intl: "intl-old"},
						}
					}
					if onDone != nil {
						a.PostUI(func() { onDone(nil) })
					}
				}()
				return
			}
			if dst, ok := out.(*RunningHubState); ok {
				*dst = RunningHubState{
					Site: site,
					Keys: RunningHubKeys{CN: "cn-unsaved", Intl: key},
				}
			}
			if onDone != nil {
				onDone(nil)
			}
		case "runninghub.saveSite":
			site, _ := m["site"].(string)
			mu.Lock()
			siteSaves = append(siteSaves, site)
			mu.Unlock()
			if dst, ok := out.(*RunningHubState); ok {
				*dst = RunningHubState{
					Site: site,
					Keys: RunningHubKeys{CN: "cn-old", Intl: "intl-old"},
				}
			}
			if onDone != nil {
				onDone(nil)
			}
		default:
			if onDone != nil {
				onDone(nil)
			}
		}
	}
	a.rpcSyncOverride = func(_ context.Context, method string, args any, _ any) error {
		if method == "runninghub.saveKey" {
			m, _ := args.(map[string]any)
			site, _ := m["site"].(string)
			key, _ := m["key"].(string)
			mu.Lock()
			keySaves = append(keySaves, keySave{site: site, key: key})
			mu.Unlock()
		}
		return nil
	}

	snap := &HostSnapshot{
		Providers: []SerializedProviderInfo{
			{ID: "runninghub", LabelKey: "provider_runninghub", Enabled: true, HasKey: true},
		},
		Settings: HostSettingsSnapshot{Language: "zh"},
	}
	a.Snapshot.Set(snap)
	a.LocalOnboardingDismissed.Set(true)
	a.ShowSettings.Set(true)
	a.SettingsTab.Set(SettingsTabProviders)
	a.SettingsProviderID.Set("runninghub")

	sc := NewSettingsController()
	sc.debounceDelay = 5 * time.Second // must NOT auto-fire during switch
	a.SetFlushSettingsHandler(func() { sc.FlushPending(a) })
	a.SetFlushSettingsSyncHandler(func(ctx context.Context) { sc.FlushPendingSync(a, ctx) })

	tt := ui.NewTester(func() {
		RenderSettingsView(a, sc)
	}, 320, 640)
	defer tt.Close()
	tt.Frame()

	if sc.RunningHubKeyDraft.Peek() != "cn-old" {
		t.Fatalf("expected initial CN key draft 'cn-old', got %q", sc.RunningHubKeyDraft.Peek())
	}

	// User types unsaved CN key, then switches to intl before debounce fires.
	sc.RunningHubKeyDraft.Set("cn-unsaved")
	sc.scheduleSaveRunningHubKey(a, "cn-unsaved")
	sc.switchRunningHubSite(a, RunningHubSiteIntl)
	// Simulate an OnBlur firing right after site switch.
	sc.flushRunningHubKey(a)

	<-cnSaveStarted
	if sc.RunningHubSite.Peek() != RunningHubSiteIntl {
		t.Fatalf("expected site=intl after switch, got %q", sc.RunningHubSite.Peek())
	}
	if sc.RunningHubKeyDraft.Peek() != "intl-old" {
		t.Fatalf("expected intl draft 'intl-old' after switch, got %q", sc.RunningHubKeyDraft.Peek())
	}

	// Release delayed CN saveKey response; it must NOT revert site or overwrite intl draft.
	close(releaseCNKeySave)
	time.Sleep(40 * time.Millisecond)

	if sc.RunningHubSite.Peek() != RunningHubSiteIntl {
		t.Fatalf("stale CN saveKey response reverted site to %q", sc.RunningHubSite.Peek())
	}
	if sc.RunningHubKeyDraft.Peek() != "intl-old" {
		t.Fatalf("stale CN saveKey response clobbered intl draft: %q", sc.RunningHubKeyDraft.Peek())
	}

	// Now edit intl key and synchronously flush before shutdown.
	sc.RunningHubKeyDraft.Set("intl-unsaved")
	sc.scheduleSaveRunningHubKey(a, "intl-unsaved")
	a.FlushSettingsSync(context.Background())

	mu.Lock()
	defer mu.Unlock()
	var sawCN, sawIntl bool
	for _, ks := range keySaves {
		if ks.site == RunningHubSiteIntl && ks.key == "cn-unsaved" {
			t.Fatalf("CN draft leaked into intl site: %+v", keySaves)
		}
		if ks.site == RunningHubSiteCN && ks.key == "intl-unsaved" {
			t.Fatalf("intl draft leaked into CN site: %+v", keySaves)
		}
		if ks.site == RunningHubSiteCN && ks.key == "cn-unsaved" {
			sawCN = true
		}
		if ks.site == RunningHubSiteIntl && ks.key == "intl-unsaved" {
			sawIntl = true
		}
	}
	if !sawCN || !sawIntl {
		t.Fatalf("expected both cn-unsaved and intl-unsaved saved to their own sites, got %+v", keySaves)
	}
	if len(siteSaves) != 1 || siteSaves[0] != RunningHubSiteIntl {
		t.Fatalf("expected saveSite(intl), got %+v", siteSaves)
	}
}

func TestRunningHubMissingProtocolAndBalanceOmission(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	a.rpcOverride = func(method string, _ any, _ any) error {
		return errors.New("unknown rpc: " + method)
	}

	// Snapshot intentionally omits runninghub provider to simulate TS side not merged yet.
	a.Snapshot.Set(&HostSnapshot{
		Settings: HostSettingsSnapshot{Language: "zh"},
	})
	a.LocalOnboardingDismissed.Set(true)
	a.ShowSettings.Set(true)
	a.SettingsTab.Set(SettingsTabProviders)

	sc := NewSettingsController()
	tt := ui.NewTester(func() {
		RenderSettingsView(a, sc)
	}, 280, 600)
	defer tt.Close()
	tt.Frame()

	if !tt.HasText("RunningHub") {
		t.Fatal("expected RunningHub in provider list even when TS snapshot omits it")
	}
	for _, dark := range []bool{true, false} {
		svg := a.Icons.ProviderIcon("runninghub", dark)
		if svg == nil || len(svg.Unsupported()) > 0 {
			t.Fatalf("runninghub icon (dark=%v) missing or unsupported: svg=%v", dark, svg)
		}
	}

	a.OpenProviderDetail("runninghub")
	tt.Frame()
	if !tt.HasText("国内站") || !tt.HasText("国际站") {
		t.Fatal("expected Chinese site switcher labels in RunningHub detail")
	}

	// Verify English language switches labels cleanly without panic.
	a.Snapshot.Set(&HostSnapshot{
		Settings: HostSettingsSnapshot{Language: "en"},
	})
	tt.Frame()
	if !tt.HasText("China") || !tt.HasText("Global") {
		t.Fatal("expected English site switcher labels in RunningHub detail")
	}

	// Verify RunningHubBalance unmarshals mixed string/number fields and omits missing ones.
	var bal RunningHubBalance
	if err := json.Unmarshal([]byte(`{"site":"cn","points":88.5,"coins":"1200","runningTasks":0}`), &bal); err != nil {
		t.Fatalf("unmarshal RunningHubBalance: %v", err)
	}
	items := collectRunningHubBalanceItems(a, &bal)
	if len(items) != 3 {
		t.Fatalf("expected 3 non-empty balance items (money omitted), got %+v", items)
	}
	if items[0].Value != "88.5" || items[1].Value != "1200" || items[2].Value != "0" {
		t.Fatalf("unexpected balance values: %+v", items)
	}
}
