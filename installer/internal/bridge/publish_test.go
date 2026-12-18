package bridge

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/matcher"
)

func TestBuildAndPublishAllFiveCuratedWorkflows(t *testing.T) {
	m, err := manifest.Load(devsource.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if len(m.Workflows) != 5 {
		t.Fatalf("expected 5 curated workflows, got %d", len(m.Workflows))
	}

	storeDir := t.TempDir()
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

		pkg, err := BuildWorkflowPackage(wf, tmpl, matches)
		if err != nil {
			t.Fatalf("BuildWorkflowPackage(%s) failed: %v", wf.ID, err)
		}
		hash, _ := pkg["contentHash"].(string)
		if len(hash) != 64 {
			t.Fatalf("expected 64-hex contentHash for %s, got %q", wf.ID, hash)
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

	if len(receivedIDs) != 5 {
		t.Fatalf("expected 5 online publications, got %d", len(receivedIDs))
	}
	published := ListPublishedIDs(storeDir)
	if len(published) != 5 {
		t.Fatalf("expected 5 offline published files, got %d", len(published))
	}
}
