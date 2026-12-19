package matcher

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
)

func TestThreeTierWorkflowMatching(t *testing.T) {
	m, err := manifest.Load(devsource.Config{})
	if err != nil {
		t.Fatal(err)
	}

	modelsDir := t.TempDir()
	// Tier 1 (cross-subdirectory exact match) for qwen3vl_4b & qwen_image_vae
	_ = os.MkdirAll(filepath.Join(modelsDir, "text_encoders", "qwen"), 0o755)
	_ = os.WriteFile(filepath.Join(modelsDir, "text_encoders", "qwen", "qwen3vl_4b_int8_convrot.safetensors"), []byte("1"), 0o644)
	_ = os.MkdirAll(filepath.Join(modelsDir, "vae"), 0o755)
	_ = os.WriteFile(filepath.Join(modelsDir, "vae", "qwen_image_vae.safetensors"), []byte("1"), 0o644)

	// Tier 2 (same family, different quantization) for krea2_turbo_unet
	_ = os.MkdirAll(filepath.Join(modelsDir, "diffusion_models", "krea"), 0o755)
	_ = os.WriteFile(filepath.Join(modelsDir, "diffusion_models", "krea", "krea2_turbo_fp8_e4m3fn.safetensors"), []byte("1"), 0o644)
	// Exclude-token trap: a krea2 lora must NOT match as diffusion model
	_ = os.WriteFile(filepath.Join(modelsDir, "diffusion_models", "krea2_style_lora.safetensors"), []byte("1"), 0o644)

	idx := IndexLocalModels(modelsDir, "")

	var kreaWf manifest.WorkflowSpec
	for _, wf := range m.Workflows {
		if wf.ID == "henji_krea2_aesthetic" {
			kreaWf = wf
		}
	}
	if kreaWf.ID == "" {
		t.Fatal("missing henji_krea2_aesthetic workflow in embedded manifest")
	}

	res := MatchWorkflow(kreaWf, m, idx, nil)
	if len(res) != 3 {
		t.Fatalf("expected 3 slots, got %d", len(res))
	}

	// Slot 0 (krea2_turbo_unet): Tier 2 fuzzy match with fp8 candidate only (lora excluded)
	if res[0].Tier != TierFuzzy {
		t.Fatalf("slot 0 tier=%d, want TierFuzzy", res[0].Tier)
	}
	if len(res[0].Candidates) != 1 || res[0].Candidates[0] != "krea/krea2_turbo_fp8_e4m3fn.safetensors" {
		t.Fatalf("unexpected fuzzy candidates: %+v", res[0].Candidates)
	}

	// Slot 1 (qwen3vl_4b_te): Tier 1 cross-subdir auto-remap
	if res[1].Tier != TierMatched || res[1].BoundPath != "qwen/qwen3vl_4b_int8_convrot.safetensors" {
		t.Fatalf("slot 1 unexpected: %+v", res[1])
	}

	// Slot 2 (qwen_image_vae): Tier 1 root match
	if res[2].Tier != TierMatched || res[2].BoundPath != "qwen_image_vae.safetensors" {
		t.Fatalf("slot 2 unexpected: %+v", res[2])
	}

	// After user confirms fuzzy binding, slot 0 upgrades to TierMatched
	confirmed := map[string]string{
		SlotKey(kreaWf.Slots[0]): "krea/krea2_turbo_fp8_e4m3fn.safetensors",
	}
	resAfter := MatchWorkflow(kreaWf, m, idx, confirmed)
	if resAfter[0].Tier != TierMatched || resAfter[0].BoundPath != "krea/krea2_turbo_fp8_e4m3fn.safetensors" {
		t.Fatalf("expected confirmed slot to become TierMatched, got %+v", resAfter[0])
	}
}
