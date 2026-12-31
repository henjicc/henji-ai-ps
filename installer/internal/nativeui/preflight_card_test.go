package nativeui

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

func TestBuildComfyWorkflowOpenURL(t *testing.T) {
	got, ok := buildComfyWorkflowOpenURL("http://127.0.0.1:8188/", "wf_custom_1")
	if !ok || got != "http://127.0.0.1:8188/?henjicc_open=wf_custom_1" {
		t.Fatalf("got (%q, %v), want valid comfy open url", got, ok)
	}

	// Strips existing query/fragment so tokens or extra params never leak into the browser URL.
	got, ok = buildComfyWorkflowOpenURL("https://comfy.example.com/sub/?token=secret#frag", "wf_a")
	if !ok || got != "https://comfy.example.com/sub/?henjicc_open=wf_a" {
		t.Fatalf("got (%q, %v), want stripped query/fragment", got, ok)
	}

	for _, bad := range []string{
		"",
		"javascript:alert(1)",
		"file:///C:/Windows/System32",
		"http://user:token@127.0.0.1:8188",
		"http://127.0.0.1:8188\r\nX-Test: 1",
	} {
		if u, ok := buildComfyWorkflowOpenURL(bad, "wf_1"); ok {
			t.Fatalf("expected invalid baseURL %q to be rejected, got %q", bad, u)
		}
	}
	if u, ok := buildComfyWorkflowOpenURL("http://127.0.0.1:8188", ""); ok {
		t.Fatalf("expected empty workflowID to be rejected, got %q", u)
	}
}

func TestRenderComfyPreflightCardOpenButtonVisibility(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	a.catalog = map[string]map[string]string{
		"zh": {
			"comfy_preflight_blocked_title":         "缺少依赖，无法生成",
			"comfy_preflight_missing_nodes":         "缺少节点：{nodes}",
			"comfy_preflight_fix_core":              "当前 ComfyUI 版本过旧，请更新到最新版后重启",
			"comfy_preflight_fix_core_with_version": "当前 ComfyUI 版本过旧（v{version}），请更新到最新版后重启",
			"comfy_preflight_fix_henjicc":           "请在管理器中更新痕迹节点并重启 ComfyUI",
			"comfy_preflight_fix_third_party":       "请在 ComfyUI 中打开此工作流，按提示安装缺失节点",
			"comfy_preflight_open_in_comfy":         "在 ComfyUI 中打开",
		},
	}
	snap := &HostSnapshot{Settings: HostSettingsSnapshot{Language: "zh"}}
	snap.Settings.ComfyConfig.BaseURL = "http://127.0.0.1:8188"
	a.Snapshot.Set(snap)

	preSig := ui.NewSignalFunc[*ComfyPreflightResult](&ComfyPreflightResult{
		OK:             false,
		MissingNodes:   []string{"Ideogram46Snapback"},
		ComfyUIVersion: "0.47.0",
		MissingNodesBySource: &ComfyPreflightMissingNodesBySource{
			Core: []string{"Ideogram46Snapback"},
		},
	}, nil)
	ovSig := ui.NewSignalFunc[map[string]string](map[string]string{}, nil)

	tt := ui.NewTester(func() {
		ui.Dynamic(func() {
			renderComfyPreflightCard(a, "henji_ideogram46_dual", preSig.Get(), ovSig, false, "", nil, nil)
		})
	}, 360, 400)
	defer tt.Close()
	tt.Frame()

	if !tt.HasText("当前 ComfyUI 版本过旧（v0.47.0），请更新到最新版后重启") {
		t.Fatal("expected core fix text with version")
	}
	if _, ok := tt.AccessByRole(ui.RoleButton, "在 ComfyUI 中打开"); ok {
		t.Fatal("expected Open in ComfyUI button hidden when no third-party nodes are missing")
	}

	preSig.Set(&ComfyPreflightResult{
		OK:           false,
		MissingNodes: []string{"ThirdPartyMagicNode"},
		MissingNodesBySource: &ComfyPreflightMissingNodesBySource{
			ThirdParty: []string{"ThirdPartyMagicNode"},
		},
	})
	tt.Frame()

	if !tt.HasText("请在 ComfyUI 中打开此工作流，按提示安装缺失节点") {
		t.Fatal("expected third-party fix text")
	}
	if _, ok := tt.AccessByRole(ui.RoleButton, "在 ComfyUI 中打开"); !ok {
		t.Fatal("expected Open in ComfyUI button visible when third-party nodes are missing")
	}
}
