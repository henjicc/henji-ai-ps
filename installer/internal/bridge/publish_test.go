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

func TestBuildAndPublishAllElevenCuratedWorkflows(t *testing.T) {
	m, err := manifest.Load(devsource.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if len(m.Workflows) != 11 {
		t.Fatalf("expected 11 curated workflows, got %d", len(m.Workflows))
	}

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
			spec := m.Models[slot.ModelID]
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

	if len(receivedIDs) != 11 {
		t.Fatalf("expected 11 online publications, got %d", len(receivedIDs))
	}
	published := ListPublishedIDs(storeDir)
	if len(published) != 11 {
		t.Fatalf("expected 11 offline published files, got %d", len(published))
	}
}
