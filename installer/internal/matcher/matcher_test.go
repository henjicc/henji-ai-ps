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

func TestArchitectureSafeFuzzyMatchingPreventsCrossFamilyTraps(t *testing.T) {
	m, err := manifest.Load(devsource.Config{})
	if err != nil {
		t.Fatal(err)
	}

	modelsDir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(modelsDir, "text_encoders"), 0o755)
	_ = os.MkdirAll(filepath.Join(modelsDir, "clip"), 0o755)
	_ = os.MkdirAll(filepath.Join(modelsDir, "diffusion_models"), 0o755)
	_ = os.MkdirAll(filepath.Join(modelsDir, "unet"), 0o755)
	_ = os.MkdirAll(filepath.Join(modelsDir, "vae"), 0o755)
	_ = os.MkdirAll(filepath.Join(modelsDir, "upscale_models"), 0o755)

	// Populate classic cross-family traps:
	// 1) qwen3vl_4b must NEVER match pure qwen3_4b_lumina_te (Z-Image Turbo), while qwen_3_4b MUST match it.
	// 2) qwen_3_4b must NEVER match qwen3vl_4b_te (Krea 2).
	// 3) qwen_3_8b must NEVER match qwen3vl_8b_te (Ideogram / Qwen 2.1).
	// 4) qwen_image_edit_2511 must NEVER match qwen21_turbo_unet (2+1 must not match 2511).
	// 5) flux2-vae must NEVER match flux2_vae_small.
	// 6) .pth upscale models must be indexed.
	_ = os.WriteFile(filepath.Join(modelsDir, "text_encoders", "qwen3vl_4b_int8_convrot.safetensors"), []byte("1"), 0o644)
	_ = os.WriteFile(filepath.Join(modelsDir, "clip", "qwen_3_4b.safetensors"), []byte("1"), 0o644)
	_ = os.WriteFile(filepath.Join(modelsDir, "clip", "qwen_3_8b_fp8mixed.safetensors"), []byte("1"), 0o644)
	_ = os.WriteFile(filepath.Join(modelsDir, "unet", "qwen_image_edit_2511_fp8mixed.safetensors"), []byte("1"), 0o644)
	_ = os.WriteFile(filepath.Join(modelsDir, "unet", "z_image_turbo_bf16.safetensors"), []byte("1"), 0o644)
	_ = os.WriteFile(filepath.Join(modelsDir, "vae", "flux2-vae.safetensors"), []byte("1"), 0o644)
	_ = os.WriteFile(filepath.Join(modelsDir, "upscale_models", "RealESRGAN_x4plus.pth"), []byte("1"), 0o644)

	idx := IndexLocalModels(modelsDir, "")

	// Z-Image Turbo text encoder (qwen3_4b_lumina_te): must match ONLY qwen_3_4b.safetensors, NOT qwen3vl_4b!
	resZ := MatchSingleModel(manifest.ModelSlot{NodeID: "3", Field: "clip_name", ModelID: "qwen3_4b_lumina_te"}, m.Models["qwen3_4b_lumina_te"], idx["text_encoders"])
	if resZ.Tier != TierFuzzy {
		t.Fatalf("expected TierFuzzy for qwen3_4b_lumina_te, got tier=%d bound=%q cands=%v", resZ.Tier, resZ.BoundPath, resZ.Candidates)
	}
	if len(resZ.Candidates) != 1 || resZ.Candidates[0] != "qwen_3_4b.safetensors" {
		t.Fatalf("qwen3_4b_lumina_te must match ONLY qwen_3_4b.safetensors, got %v", resZ.Candidates)
	}

	// Qwen3-VL-8B text encoder: must NOT match pure qwen_3_8b_fp8mixed.safetensors
	resVL8 := MatchSingleModel(manifest.ModelSlot{NodeID: "4", Field: "clip_name", ModelID: "qwen3vl_8b_te"}, m.Models["qwen3vl_8b_te"], idx["text_encoders"])
	if resVL8.Tier != TierMissing {
		t.Fatalf("qwen3vl_8b_te must NOT match pure qwen_3_8b, got tier=%d cands=%v", resVL8.Tier, resVL8.Candidates)
	}

	// Qwen 2.1 UNET: must NOT match qwen_image_edit_2511
	resQ21 := MatchSingleModel(manifest.ModelSlot{NodeID: "2", Field: "unet_name", ModelID: "qwen21_turbo_unet"}, m.Models["qwen21_turbo_unet"], idx["diffusion_models"])
	if resQ21.Tier != TierMissing {
		t.Fatalf("qwen21_turbo_unet must NOT match 2511, got tier=%d cands=%v", resQ21.Tier, resQ21.Candidates)
	}

	// Flux2 VAE Small: must NOT match standard flux2-vae
	resF2S := MatchSingleModel(manifest.ModelSlot{NodeID: "4", Field: "vae_name", ModelID: "flux2_vae_small"}, m.Models["flux2_vae_small"], idx["vae"])
	if resF2S.Tier != TierMissing {
		t.Fatalf("flux2_vae_small must NOT match standard flux2-vae, got tier=%d cands=%v", resF2S.Tier, resF2S.Candidates)
	}

	// .pth upscale model exact match (verified via synthetic ModelSpec independently of curated manifest)
	syntheticUpscalerSpec := manifest.ModelSpec{
		Subdir:   "upscale_models",
		Filename: "RealESRGAN_x4plus.safetensors",
		MatchRules: manifest.MatchRules{
			ExactNames:     []string{"RealESRGAN_x4plus.safetensors", "RealESRGAN_x4plus.pth"},
			RequiredTokens: []string{"realesrgan", "x4"},
			Extensions:     []string{".safetensors", ".pth"},
		},
	}
	resUp := MatchSingleModel(manifest.ModelSlot{NodeID: "2", Field: "model_name", ModelID: "synthetic_upscaler"}, syntheticUpscalerSpec, idx["upscale_models"])
	if resUp.Tier != TierMatched || resUp.BoundPath != "RealESRGAN_x4plus.pth" {
		t.Fatalf("expected .pth exact match for synthetic upscaler, got %+v", resUp)
	}
}

func TestRound1TokenizationNoLeaksAndCommunityAliases(t *testing.T) {
	m, err := manifest.Load(devsource.Config{})
	if err != nil {
		t.Fatal(err)
	}
	modelsDir := t.TempDir()
	for _, d := range []string{"text_encoders", "diffusion_models", "vae", "upscale_models"} {
		_ = os.MkdirAll(filepath.Join(modelsDir, d), 0o755)
	}
	// Cross-family traps that MUST NOT match:
	for _, p := range []string{
		"text_encoders/qwen2_vl_4b_fp8_e4m3fn.safetensors",
		"text_encoders/qwen2_4b_fp8_e4m3fn.safetensors",
		"text_encoders/qwen2.5_vl_8b_fp8_e4m3fn.safetensors",
		"text_encoders/qwen3.5_4b_fp8.safetensors",
		"text_encoders/qwen3.5_vl_8b_fp8.safetensors",
		"text_encoders/qwen3_vl_0.8b_fp8.safetensors",
		"text_encoders/qwen_3_1.4b_bf16.safetensors",
		"text_encoders/qwen3_0.6b_vl_fp8.safetensors",
		"vae/qwen21_vae_fp16.safetensors",
		"vae/flux_2_ae.safetensors",
		"vae/sd15_ae2.safetensors",
		"vae/minimax_h3_video_vae_fp16.safetensors",
	} {
		_ = os.WriteFile(filepath.Join(modelsDir, p), []byte("1"), 0o644)
	}

	idx := IndexLocalModels(modelsDir, "")
	mustMiss := []struct {
		subdir  string
		modelID string
	}{
		{"text_encoders", "qwen3vl_4b_te"},
		{"text_encoders", "qwen3_4b_lumina_te"},
		{"text_encoders", "qwen3vl_8b_te"},
		{"text_encoders", "qwen_3_06b_te"},
		{"vae", "qwen_image_vae"},
		{"vae", "flux_ae_vae"},
		{"vae", "minimax_h3_vae"},
	}
	for _, tc := range mustMiss {
		res := MatchSingleModel(manifest.ModelSlot{NodeID: "1", ModelID: tc.modelID}, m.Models[tc.modelID], idx[tc.subdir])
		if res.Tier != TierMissing {
			t.Fatalf("trap leak for %s: got tier=%d bound=%q cands=%v", tc.modelID, res.Tier, res.BoundPath, res.Candidates)
		}
	}

	// Legitimate community naming aliases that MUST match:
	goodDir := t.TempDir()
	for _, d := range []string{"text_encoders", "diffusion_models", "vae", "upscale_models"} {
		_ = os.MkdirAll(filepath.Join(goodDir, d), 0o755)
	}
	for _, p := range []string{
		"diffusion_models/krea-2-turbo-bf16.safetensors",
		"diffusion_models/qwen-image-2.1-turbo-bf16.safetensors",
		"vae/flux-2-vae.safetensors",
		"vae/flux_2_vae_small.safetensors",
		"text_encoders/qwen3_vl_8b_fp8.safetensors",
		"text_encoders/qwen35_9b_bf16.safetensors",
	} {
		_ = os.WriteFile(filepath.Join(goodDir, p), []byte("1"), 0o644)
	}
	goodIdx := IndexLocalModels(goodDir, "")
	mustMatch := []struct {
		subdir  string
		modelID string
	}{
		{"diffusion_models", "krea2_turbo_unet"},
		{"diffusion_models", "qwen21_turbo_unet"},
		{"vae", "flux2_vae"},
		{"vae", "flux2_vae_small"},
		{"text_encoders", "qwen3vl_8b_te"},
		{"text_encoders", "qwen35_9b_te"},
	}
	for _, tc := range mustMatch {
		res := MatchSingleModel(manifest.ModelSlot{NodeID: "1", ModelID: tc.modelID}, m.Models[tc.modelID], goodIdx[tc.subdir])
		if res.Tier == TierMissing {
			t.Fatalf("expected community alias to match %s, got TierMissing", tc.modelID)
		}
	}
}


func TestIndexLocalModelsWithExtraMatchesSharedDesktopWeights(t *testing.T) {
	m, err := manifest.Load(devsource.Config{})
	if err != nil {
		t.Fatal(err)
	}

	// Instance models dir is completely empty; all weights reside in ComfyUI-Shared/models.
	emptyModelsDir := t.TempDir()
	sharedModelsDir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(sharedModelsDir, "diffusion_models"), 0o755)
	_ = os.MkdirAll(filepath.Join(sharedModelsDir, "clip"), 0o755) // alias of text_encoders
	_ = os.MkdirAll(filepath.Join(sharedModelsDir, "vae"), 0o755)

	// Exact weight for krea2_turbo_unet (Tier 1) + fuzzy weight via clip alias + exact VAE.
	kreaSpec := m.Models["krea2_turbo_unet"]
	_ = os.WriteFile(filepath.Join(sharedModelsDir, "diffusion_models", kreaSpec.Filename), []byte("1"), 0o644)
	_ = os.WriteFile(filepath.Join(sharedModelsDir, "clip", "qwen3vl_4b_fp8.safetensors"), []byte("1"), 0o644)
	_ = os.WriteFile(filepath.Join(sharedModelsDir, "vae", "qwen_image_vae.safetensors"), []byte("1"), 0o644)

	idx := IndexLocalModelsWithExtra(emptyModelsDir, "", []string{sharedModelsDir})

	var kreaWf manifest.WorkflowSpec
	for _, wf := range m.Workflows {
		if wf.ID == "henji_krea2_aesthetic" {
			kreaWf = wf
		}
	}
	if kreaWf.ID == "" {
		t.Fatal("missing henji_krea2_aesthetic workflow")
	}

	res := MatchWorkflow(kreaWf, m, idx, nil)
	if len(res) != 3 {
		t.Fatalf("expected 3 slots, got %d", len(res))
	}
	if res[0].Tier != TierMatched || res[0].BoundPath != kreaSpec.Filename {
		t.Fatalf("slot 0 (shared diffusion_models) = %+v, want TierMatched %q", res[0], kreaSpec.Filename)
	}
	if res[1].Tier != TierFuzzy || len(res[1].Candidates) != 1 || res[1].Candidates[0] != "qwen3vl_4b_fp8.safetensors" {
		t.Fatalf("slot 1 (shared clip->text_encoders alias) = %+v, want TierFuzzy [qwen3vl_4b_fp8.safetensors]", res[1])
	}
	if res[2].Tier != TierMatched || res[2].BoundPath != "qwen_image_vae.safetensors" {
		t.Fatalf("slot 2 (shared vae) = %+v, want TierMatched qwen_image_vae.safetensors", res[2])
	}
}
