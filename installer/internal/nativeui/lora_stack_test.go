package nativeui

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

func TestFormatLoraDisplayLabels(t *testing.T) {
	paths := []string{
		`styles\film_grain.safetensors`,
		`flux/detail_sharp.safetensors`,
		`flux\portrait.safetensors`,
		`sdxl/Portrait.safetensors`,
		`portrait.ckpt`,
		`styles\film_grain.safetensors`, // duplicate exact path must not trigger folder prefix
	}

	got := formatLoraDisplayLabels(paths)

	cases := map[string]string{
		`styles\film_grain.safetensors`: `film_grain`,
		`flux/detail_sharp.safetensors`: `detail_sharp`,
		`flux\portrait.safetensors`:     `flux/portrait`,
		`sdxl/Portrait.safetensors`:     `sdxl/Portrait`,
		`portrait.ckpt`:                 `portrait`,
	}
	for raw, want := range cases {
		if got[raw] != want {
			t.Errorf("formatLoraDisplayLabels[%q] = %q, want %q", raw, got[raw], want)
		}
	}
}

func TestLoraStackRowMutations(t *testing.T) {
	opts := []ResolvedUiControlOption{
		{Value: "a.safetensors", Label: "a.safetensors"},
		{Value: "b.safetensors", Label: "b.safetensors"},
	}

	var items []LoraStackItem
	items, added := addLoraStackRow(items, opts, -2, 2, 2)
	if !added || len(items) != 1 || items[0].Name != "a.safetensors" || !items[0].Enabled || items[0].Strength != 1 {
		t.Fatalf("first add unexpected: added=%v items=%+v", added, items)
	}

	// Second add picks unused option "b.safetensors".
	items, added = addLoraStackRow(items, opts, -2, 2, 2)
	if !added || len(items) != 2 || items[1].Name != "b.safetensors" {
		t.Fatalf("second add unexpected: added=%v items=%+v", added, items)
	}

	// Reaching maxItems blocks adding.
	items, added = addLoraStackRow(items, opts, -2, 2, 2)
	if added || len(items) != 2 {
		t.Fatalf("add past maxItems should fail: added=%v len=%d", added, len(items))
	}

	// Empty options blocks adding.
	if _, ok := addLoraStackRow(nil, nil, -2, 2, 20); ok {
		t.Fatal("add with empty options should fail")
	}

	// Toggle, rename, strength clamp, remove.
	items = toggleLoraStackRow(items, 0, false)
	if items[0].Enabled {
		t.Fatal("toggleLoraStackRow did not disable row 0")
	}
	items = setLoraStackRowName(items, 0, "b.safetensors")
	if items[0].Name != "b.safetensors" {
		t.Fatalf("setLoraStackRowName failed: %+v", items[0])
	}
	items = setLoraStackRowStrength(items, 0, 9.5, -2, 2)
	if items[0].Strength != 2 {
		t.Fatalf("setLoraStackRowStrength did not clamp: %v", items[0].Strength)
	}
	items = removeLoraStackRow(items, 0)
	if len(items) != 1 || items[0].Name != "b.safetensors" {
		t.Fatalf("removeLoraStackRow unexpected: %+v", items)
	}

	// Round-trip JSON serialization.
	encoded := marshalLoraStackValue(items)
	decoded, ok := parseLoraStackValue(encoded)
	if !ok || len(decoded) != 1 || decoded[0].Name != "b.safetensors" {
		t.Fatalf("parseLoraStackValue round-trip failed: ok=%v decoded=%+v", ok, decoded)
	}
	if _, ok := parseLoraStackValue("{bad"); ok {
		t.Fatal("parseLoraStackValue should reject malformed JSON")
	}
}

func TestBuildLoraRowSelectOptionsPreservesMissingFile(t *testing.T) {
	serverOpts := []ResolvedUiControlOption{
		{Value: `sub\avail.safetensors`, Label: `sub\avail.safetensors`},
	}
	labels := formatLoraDisplayLabels([]string{`sub\avail.safetensors`, `old\missing.safetensors`})
	got := buildLoraRowSelectOptions(`old\missing.safetensors`, serverOpts, labels, "未找到")

	if len(got) != 2 {
		t.Fatalf("expected 2 options, got %d: %+v", len(got), got)
	}
	if got[0].Label != "avail" || got[0].Tooltip != `sub\avail.safetensors` || got[0].Badge != "" {
		t.Errorf("server option unexpected: %+v", got[0])
	}
	if got[1].Value != `old\missing.safetensors` || got[1].Label != "missing" || got[1].Badge != "未找到" || got[1].Tooltip != `old\missing.safetensors` {
		t.Errorf("missing option unexpected: %+v", got[1])
	}
}

func TestRenderLoraStackControlNarrowPanel(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	minV, maxV, stepV := -2.0, 2.0, 0.05
	maxItems := 20
	ctrl := ResolvedUiControl{
		ID:       "node_2_loras",
		Label:    "LoRA",
		Type:     "lora_stack",
		Value:    `[{"name":"old\\missing.safetensors","strength":0.8,"enabled":true}]`,
		Min:      &minV,
		Max:      &maxV,
		Step:     &stepV,
		MaxItems: &maxItems,
		Options: []ResolvedUiControlOption{
			{Value: `styles\film.safetensors`, Label: `styles\film.safetensors`},
		},
	}

	var lastPatched string
	tt := ui.NewTester(func() {
		renderLoraStackControl(a, ctrl, func(_ string, val any) {
			if s, ok := val.(string); ok {
				lastPatched = s
			}
		})
	}, 280, 400)
	defer tt.Close()

	if lastPatched != "" {
		t.Fatalf("unexpected patch during initial mount: %q", lastPatched)
	}
}
