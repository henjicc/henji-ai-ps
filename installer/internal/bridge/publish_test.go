package bridge

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/matcher"
)

func TestBuildAndPublishAllEightCuratedWorkflows(t *testing.T) {
	m, err := manifest.Load(devsource.Config{})
	if err != nil {
		t.Fatal(err)
	}
	wantOrder := []string{
		"henji_qwen21_edit",
		"henji_ideogram46_dual",
		"henji_moss_image",
		"henji_z_image_turbo",
		"henji_krea2_aesthetic",
		"henji_anima_anime",
		"henji_ming_image_02_design",
		"henji_minimax_h3_image",
	}
	if len(m.Workflows) != len(wantOrder) {
		t.Fatalf("expected %d curated workflows, got %d", len(wantOrder), len(m.Workflows))
	}
	for i, wantID := range wantOrder {
		if m.Workflows[i].ID != wantID {
			t.Fatalf("workflow[%d].ID = %q, want %q", i, m.Workflows[i].ID, wantID)
		}
	}
	referencedModels := make(map[string]bool)

	baseDir := t.TempDir()
	storeDir := filepath.Join(baseDir, "user", "default", "henjicc", "ps_workflows")

	var receivedIDs []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/henjicc/ps/workflows" || r.Method != http.MethodPost {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		var pkg map[string]any
		if err := json.NewDecoder(r.Body).Decode(&pkg); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		id, _ := pkg["id"].(string)
		receivedIDs = append(receivedIDs, id)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	for _, wf := range m.Workflows {
		tmpl, err := manifest.LoadTemplateJSON(wf, devsource.Config{})
		if err != nil {
			t.Fatalf("LoadTemplateJSON(%s) failed: %v", wf.ID, err)
		}
		uiRaw, err := manifest.LoadUIWorkflowJSON(wf, devsource.Config{})
		if err != nil {
			t.Fatalf("LoadUIWorkflowJSON(%s) failed: %v", wf.ID, err)
		}
		if len(uiRaw) == 0 {
			t.Fatalf("expected non-empty uiWorkflow JSON for %s", wf.ID)
		}

		var matches []matcher.SlotMatchResult
		for _, slot := range wf.Slots {
			spec, ok := m.Models[slot.ModelID]
			if !ok {
				t.Fatalf("workflow %s references missing modelId %q", wf.ID, slot.ModelID)
			}
			referencedModels[slot.ModelID] = true
			matches = append(matches, matcher.SlotMatchResult{
				Slot:      slot,
				Model:     spec,
				Tier:      matcher.TierMatched,
				BoundPath: "custom/" + spec.Filename,
			})
		}

		pkg, err := BuildWorkflowPackage(wf, tmpl, uiRaw, matches)
		if err != nil {
			t.Fatalf("BuildWorkflowPackage(%s) failed: %v", wf.ID, err)
		}
		hash, _ := pkg["contentHash"].(string)
		if len(hash) != 64 {
			t.Fatalf("expected 64-hex contentHash for %s, got %q", wf.ID, hash)
		}

		// Verify seed binding exists for every workflow
		binding, _ := pkg["binding"].(map[string]any)
		inputs, _ := binding["inputs"].(map[string]any)
		seeds, _ := inputs["seeds"].([]map[string]any)
		if len(seeds) == 0 {
			t.Fatalf("expected at least 1 randomized seed binding for %s", wf.ID)
		}
		if wf.TemplateVersion >= 3 {
			sizeMap, _ := inputs["size"].(map[string]any)
			if rb, _ := sizeMap["resolutionBoardNodeId"].(string); rb == "" {
				t.Fatalf("expected v3+ workflow %s to bind resolutionBoardNodeId", wf.ID)
			}
		}
		if wf.Category != "upscale" {
			sizeMap, _ := inputs["size"].(map[string]any)
			tiers, _ := sizeMap["resolutionTiers"].([]string)
			if len(tiers) == 0 {
				t.Fatalf("expected curated workflow %s to declare resolutionTiers", wf.ID)
			}
			if defTier, _ := sizeMap["defaultResolutionTier"].(string); defTier != "auto" {
				t.Fatalf("expected curated workflow %s defaultResolutionTier=auto, got %q", wf.ID, defTier)
			}
		}
		if wf.ID == "henji_minimax_h3_image" {
			sizeMap, _ := inputs["size"].(map[string]any)
			if minMp, _ := sizeMap["minMegapixels"].(float64); minMp < 4.0 {
				t.Fatalf("expected MiniMax H3 minMegapixels >= 4.0, got %v", minMp)
			}
			if maxMp, _ := sizeMap["megapixels"].(float64); maxMp < 16.0 {
				t.Fatalf("expected MiniMax H3 megapixels >= 16.0, got %v", maxMp)
			}
		}

		// Verify uiWorkflow is populated and has substituted custom/ model paths
		uiWf, ok := pkg["uiWorkflow"].(map[string]any)
		if !ok || uiWf == nil {
			t.Fatalf("expected uiWorkflow map on package for %s", wf.ID)
		}
		uiJSONBytes, _ := json.Marshal(uiWf)
		for _, sm := range matches {
			if !strings.Contains(string(uiJSONBytes), "custom/"+sm.Model.Filename) {
				t.Fatalf("expected uiWorkflow for %s to contain bound model path custom/%s", wf.ID, sm.Model.Filename)
			}
		}

		// Verify ExportUIWorkflowFile writes to user/default/workflows/痕迹AI/<Name>.json
		exportedPath, err := ExportUIWorkflowFile(storeDir, wf.Name, uiWf)
		if err != nil {
			t.Fatalf("ExportUIWorkflowFile(%s) failed: %v", wf.ID, err)
		}
		if _, err := os.Stat(exportedPath); err != nil {
			t.Fatalf("exported UI workflow file missing at %s: %v", exportedPath, err)
		}

		if err := PublishOffline(storeDir, pkg); err != nil {
			t.Fatalf("PublishOffline(%s) failed: %v", wf.ID, err)
		}
		// Republish offline must bump revision to 2
		if err := PublishOffline(storeDir, pkg); err != nil {
			t.Fatalf("PublishOffline 2nd(%s) failed: %v", wf.ID, err)
		}
		raw, _ := os.ReadFile(filepath.Join(storeDir, wf.ID+".json"))
		var saved struct {
			Revision int `json:"revision"`
		}
		_ = json.Unmarshal(raw, &saved)
		if saved.Revision != 2 {
			t.Fatalf("expected revision=2 for %s, got %d", wf.ID, saved.Revision)
		}

		if err := PublishOnline(context.Background(), srv.URL, pkg); err != nil {
			t.Fatalf("PublishOnline(%s) failed: %v", wf.ID, err)
		}
	}

	if len(receivedIDs) != len(wantOrder) {
		t.Fatalf("expected %d online publications, got %d", len(wantOrder), len(receivedIDs))
	}
	published := ListPublishedIDs(storeDir)
	if len(published) != len(wantOrder) {
		t.Fatalf("expected %d offline published files, got %d", len(wantOrder), len(published))
	}
	for modelID := range m.Models {
		if !referencedModels[modelID] {
			t.Fatalf("orphan model %q in workflows-manifest.json is not referenced by any curated workflow", modelID)
		}
	}
}

func TestCanonicalUIWorkflowHashIgnoresFrontendNoiseAndPatchesModels(t *testing.T) {
	m, err := manifest.Load(devsource.Config{})
	if err != nil {
		t.Fatal(err)
	}
	var zWf manifest.WorkflowSpec
	for _, wf := range m.Workflows {
		if wf.ID == "henji_z_image_turbo" {
			zWf = wf
			break
		}
	}
	tmpl, err := manifest.LoadTemplateJSON(zWf, devsource.Config{})
	if err != nil {
		t.Fatal(err)
	}
	uiRaw, err := manifest.LoadUIWorkflowJSON(zWf, devsource.Config{})
	if err != nil {
		t.Fatal(err)
	}
	pkg, err := BuildWorkflowPackage(zWf, tmpl, uiRaw, nil)
	if err != nil {
		t.Fatal(err)
	}
	uiWf := pkg["uiWorkflow"].(map[string]any)

	baseDir := t.TempDir()
	storeDir := filepath.Join(baseDir, "user", "default", "henjicc", "ps_workflows")
	exportedPath, err := ExportUIWorkflowFile(storeDir, zWf.Name, uiWf)
	if err != nil {
		t.Fatal(err)
	}
	RecordExportedTemplateState(storeDir, zWf, uiWf)
	if err := PublishOffline(storeDir, pkg); err != nil {
		t.Fatal(err)
	}

	// Simulate ComfyUI frontend adding localized_name, widgets_values_named, order, and camera zoom.
	rawBytes, _ := os.ReadFile(exportedPath)
	var opened map[string]any
	_ = json.Unmarshal(rawBytes, &opened)
	nodes := opened["nodes"].([]any)
	firstNode := nodes[0].(map[string]any)
	firstNode["order"] = 99
	firstNode["pos"] = []any{123, 456}
	firstNode["widgets_values_named"] = map[string]any{"unet_name": "z_image_turbo_int8_convrot.safetensors"}
	opened["extra"].(map[string]any)["ds"] = map[string]any{"scale": 1.25, "offset": []any{10, 20}}
	mutatedRaw, _ := json.MarshalIndent(opened, "", "  ")
	_ = os.WriteFile(exportedPath, mutatedRaw, 0o644)

	st := InspectLocalWorkflow(storeDir, zWf)
	if st.UserModified {
		t.Fatalf("expected frontend-only metadata noise NOT to flag UserModified")
	}

	// Simulate genuine user edit (bypassing a node) -> UserModified must be true
	firstNode["mode"] = 4
	editedRaw, _ := json.MarshalIndent(opened, "", "  ")
	_ = os.WriteFile(exportedPath, editedRaw, 0o644)
	stEdited := InspectLocalWorkflow(storeDir, zWf)
	if !stEdited.UserModified {
		t.Fatalf("expected bypassing a node to flag UserModified")
	}

	// PatchLocalWorkflowModels must update model weights in both UI file & bridge pkg while preserving user edits.
	matches := []matcher.SlotMatchResult{
		{Slot: zWf.Slots[0], Model: m.Models[zWf.Slots[0].ModelID], Tier: matcher.TierMatched, BoundPath: "z_image_turbo_bf16.safetensors"},
		{Slot: zWf.Slots[1], Model: m.Models[zWf.Slots[1].ModelID], Tier: matcher.TierMatched, BoundPath: "qwen_3_4b.safetensors"},
	}
	patchedUI, patchedBridge, err := PatchLocalWorkflowModels(context.Background(), storeDir, "", false, false, zWf, matches)
	if err != nil || !patchedUI || !patchedBridge {
		t.Fatalf("PatchLocalWorkflowModels failed: ui=%v bridge=%v err=%v", patchedUI, patchedBridge, err)
	}
	uiAfterBytes, _ := os.ReadFile(exportedPath)
	if !strings.Contains(string(uiAfterBytes), "z_image_turbo_bf16.safetensors") || !strings.Contains(string(uiAfterBytes), "qwen_3_4b.safetensors") {
		t.Fatalf("expected patched UI workflow to contain new bound models")
	}
	pkgAfterBytes, _ := os.ReadFile(filepath.Join(storeDir, zWf.ID+".json"))
	if !strings.Contains(string(pkgAfterBytes), "z_image_turbo_bf16.safetensors") || !strings.Contains(string(pkgAfterBytes), "qwen_3_4b.safetensors") {
		t.Fatalf("expected patched bridge package to contain new bound models")
	}
}

func TestApplySlotBindingsSkipsMismatchedNodeClassTypeAndNormalizesEmptyWidgets(t *testing.T) {
	uiWf := map[string]any{
		"nodes": []any{
			map[string]any{
				"id":             float64(1),
				"type":           "CLIPTextEncode",
				"widgets_values": []any{"keep this prompt untouched"},
			},
			map[string]any{
				"id":             float64(2),
				"type":           "ComfySwitchNode",
				"widgets_values": []any{float64(1)},
			},
			map[string]any{
				"id":             float64(3),
				"type":           "Reroute",
				"widgets_values": []any{},
			},
		},
	}
	// Attempting to bind a UNETLoader slot to node #1 (which is actually CLIPTextEncode) must NOT overwrite the prompt!
	matches := []matcher.SlotMatchResult{
		{
			Slot:      manifest.ModelSlot{NodeID: "1", ClassType: "UNETLoader", Field: "unet_name"},
			Model:     manifest.ModelSpec{Filename: "z_image_turbo_int8_convrot.safetensors"},
			Tier:      matcher.TierMatched,
			BoundPath: "z_image_turbo_bf16.safetensors",
		},
	}
	applySlotBindingsToUIWorkflow(uiWf, "test_wf", 1, matches, nil)
	nodes := uiWf["nodes"].([]any)
	promptNode := nodes[0].(map[string]any)
	wv := promptNode["widgets_values"].([]any)
	if wv[0].(string) != "keep this prompt untouched" {
		t.Fatalf("mismatched node type had its widgets_values corrupted: %v", wv)
	}

	// Verify CanonicalUIWorkflowHash normalizes empty widgets_values and ComfySwitchNode bool/int.
	uiWfAlt := map[string]any{
		"nodes": []any{
			map[string]any{
				"id":             float64(1),
				"type":           "CLIPTextEncode",
				"widgets_values": []any{"keep this prompt untouched"},
			},
			map[string]any{
				"id":             float64(2),
				"type":           "ComfySwitchNode",
				"widgets_values": []any{true},
			},
			map[string]any{
				"id":   float64(3),
				"type": "Reroute",
			},
		},
	}
	h1 := CanonicalUIWorkflowHash(uiWf)
	h2 := CanonicalUIWorkflowHash(uiWfAlt)
	if h1 != h2 {
		t.Fatalf("expected CanonicalUIWorkflowHash to match across empty widgets_values & ComfySwitchNode bool/int: %s != %s", h1, h2)
	}
}
