package matcher

import (
	"io/fs"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfyext"
	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
)

type MatchTier int

const (
	TierMatched MatchTier = 1 // Exact filename match across primary or external model dirs
	TierFuzzy   MatchTier = 2 // Same-family alternative quantization detected locally; needs user confirmation
	TierMissing MatchTier = 3 // Not found locally; needs download
)

type LocalWeight struct {
	RelPath  string // ComfyUI-relative path within category root (forward slashes)
	BaseName string
	FullPath string
}

type SlotMatchResult struct {
	Slot       manifest.ModelSlot
	Model      manifest.ModelSpec
	Tier       MatchTier
	BoundPath  string   // Set automatically for TierMatched or after user confirms TierFuzzy
	Candidates []string // Ranked local alternatives for TierFuzzy
}

// IndexLocalModels scans ComfyUI's `models/` and `extra_model_paths.yaml` into a per-category weight index.
func IndexLocalModels(comfyModelsDir, extraPathsFile string) map[string][]LocalWeight {
	return IndexLocalModelsWithExtra(comfyModelsDir, extraPathsFile, nil)
}

// IndexLocalModelsWithExtra scans ComfyUI's `models/`, `extra_model_paths.yaml`, and
// additional model roots (such as Comfy Desktop 2.0 shared model directories) into a per-category weight index.
func IndexLocalModelsWithExtra(comfyModelsDir, extraPathsFile string, extraModelDirs []string) map[string][]LocalWeight {
	rootsByCat := comfyext.ResolveAllModelRootsWithExtra(comfyModelsDir, extraPathsFile, extraModelDirs)
	index := make(map[string][]LocalWeight)

	for cat, dirs := range rootsByCat {
		seenRel := make(map[string]bool)
		for _, root := range dirs {
			_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
				if err != nil || d.IsDir() {
					return nil
				}
				ext := strings.ToLower(filepath.Ext(d.Name()))
				if ext != ".safetensors" && ext != ".gguf" && ext != ".ckpt" && ext != ".pt" && ext != ".pth" && ext != ".bin" {
					return nil
				}
				rel, rerr := filepath.Rel(root, path)
				if rerr != nil {
					return nil
				}
				relSlash := filepath.ToSlash(rel)
				key := strings.ToLower(relSlash)
				if seenRel[key] {
					return nil
				}
				seenRel[key] = true
				index[cat] = append(index[cat], LocalWeight{
					RelPath:  relSlash,
					BaseName: d.Name(),
					FullPath: path,
				})
				return nil
			})
		}
		sort.Slice(index[cat], func(i, j int) bool {
			return strings.ToLower(index[cat][i].RelPath) < strings.ToLower(index[cat][j].RelPath)
		})
	}
	return index
}

// MatchWorkflow evaluates all model slots of a workflow against local weights and
// optional user-confirmed bindings (`confirmedBySlotKey` keyed by `nodeId:field`).
func MatchWorkflow(
	wf manifest.WorkflowSpec,
	m manifest.Manifest,
	localIndex map[string][]LocalWeight,
	confirmedBySlotKey map[string]string,
) []SlotMatchResult {
	results := make([]SlotMatchResult, 0, len(wf.Slots))
	for _, slot := range wf.Slots {
		spec, ok := m.Models[slot.ModelID]
		if !ok {
			continue
		}
		slotKey := SlotKey(slot)
		weights := localIndex[strings.ToLower(spec.Subdir)]

		// If user already confirmed a fuzzy candidate and it still exists locally, honor it as TierMatched.
		if chosen := strings.TrimSpace(confirmedBySlotKey[slotKey]); chosen != "" {
			if hasWeight(weights, chosen) {
				results = append(results, SlotMatchResult{
					Slot:      slot,
					Model:     spec,
					Tier:      TierMatched,
					BoundPath: chosen,
				})
				continue
			}
		}

		res := MatchSingleModel(slot, spec, weights)
		results = append(results, res)
	}
	return results
}

func SlotKey(slot manifest.ModelSlot) string {
	return slot.NodeID + ":" + slot.Field
}

// MatchSingleModel implements deterministic 3-tier matching.
func MatchSingleModel(slot manifest.ModelSlot, spec manifest.ModelSpec, weights []LocalWeight) SlotMatchResult {
	// Tier 1: Exact name match (primary filename or exactNames) across any subdirectory.
	exactSet := make(map[string]bool)
	if spec.Filename != "" {
		exactSet[strings.ToLower(spec.Filename)] = true
	}
	for _, name := range spec.MatchRules.ExactNames {
		if strings.TrimSpace(name) != "" {
			exactSet[strings.ToLower(strings.TrimSpace(name))] = true
		}
	}

	var exactHits []string
	for _, w := range weights {
		if exactSet[strings.ToLower(w.BaseName)] || exactSet[strings.ToLower(w.RelPath)] {
			exactHits = append(exactHits, w.RelPath)
		}
	}
	if len(exactHits) >= 1 {
		// Prefer root-level exact match if multiple copies exist.
		sort.Slice(exactHits, func(i, j int) bool {
			di := strings.Count(exactHits[i], "/")
			dj := strings.Count(exactHits[j], "/")
			if di != dj {
				return di < dj
			}
			return exactHits[i] < exactHits[j]
		})
		return SlotMatchResult{
			Slot:      slot,
			Model:     spec,
			Tier:      TierMatched,
			BoundPath: exactHits[0],
		}
	}

	// Tier 2: Same-family fuzzy candidates using requiredTokens + excludeTokens + extensions.
	allowedExts := make(map[string]bool)
	for _, ext := range spec.MatchRules.Extensions {
		allowedExts[strings.ToLower(ext)] = true
	}

	type scored struct {
		rel   string
		score int
	}
	var candidates []scored
	for _, w := range weights {
		if len(allowedExts) > 0 && !allowedExts[strings.ToLower(filepath.Ext(w.BaseName))] {
			continue
		}
		tokSet := tokenSet(w.BaseName)

		if len(spec.MatchRules.RequiredTokens) == 0 {
			continue
		}
		allReq := true
		for _, req := range spec.MatchRules.RequiredTokens {
			r := strings.ToLower(strings.TrimSpace(req))
			if r == "" {
				continue
			}
			if !tokSet[r] {
				allReq = false
				break
			}
		}
		if !allReq {
			continue
		}

		excluded := false
		for _, ex := range spec.MatchRules.ExcludeTokens {
			e := strings.ToLower(strings.TrimSpace(ex))
			if e == "" {
				continue
			}
			if tokSet[e] {
				excluded = true
				break
			}
		}
		if excluded {
			continue
		}

		score := 100
		for idx, pref := range spec.MatchRules.PreferredTokens {
			p := strings.ToLower(strings.TrimSpace(pref))
			if p != "" && tokSet[p] {
				score += (len(spec.MatchRules.PreferredTokens) - idx) * 10
			}
		}
		candidates = append(candidates, scored{rel: w.RelPath, score: score})
	}

	if len(candidates) > 0 {
		sort.Slice(candidates, func(i, j int) bool {
			if candidates[i].score != candidates[j].score {
				return candidates[i].score > candidates[j].score
			}
			return candidates[i].rel < candidates[j].rel
		})
		out := make([]string, len(candidates))
		for i, c := range candidates {
			out[i] = c.rel
		}
		return SlotMatchResult{
			Slot:       slot,
			Model:      spec,
			Tier:       TierFuzzy,
			Candidates: out,
		}
	}

	// Tier 3: Missing locally.
	return SlotMatchResult{
		Slot:  slot,
		Model: spec,
		Tier:  TierMissing,
	}
}

var (
	tokenSplitRe     = regexp.MustCompile(`[a-z0-9]+`)
	dottedTokenRe    = regexp.MustCompile(`\d+(?:\.\d+)+b?`)
	atomicQuantRe    = regexp.MustCompile(`^(?:e4m3fn|e4m3|e5m2|fp8|fp16|fp32|bf16|int8|int4|w4a8|w6a8|nvfp4|q[2-8](?:_?k(?:_[sml])?|_[01])?)$`)
	alphaNumPartsRe  = regexp.MustCompile(`[a-z]+|\d+`)
	quantCompoundRe  = regexp.MustCompile(`^(fp8|fp16|fp32|bf16|int8|int4|w4a8|w6a8|nvfp4|q4|q5|q6|q8)([a-z0-9]+)$`)
	paramScaleRe     = regexp.MustCompile(`^(\d+)b$`)
	leadingScaleXRe  = regexp.MustCompile(`^(\d+)x$`)
)

// tokenSet extracts architecture-aware tokens from a model filename so compound tokens like
// `qwen3vl`, `fp8mixed`, or `qwen_image_2.1` emit accurate boundary tokens (`qwen`, `3`, `vl`,
// `2.1`, `fp8`, `mixed`) without allowing false cross-family leaks such as `e4m3fn` emitting `3`,
// `3.5` emitting `3`, or `0.8b`/`1.4b` emitting `8b`/`4b`.
func tokenSet(name string) map[string]bool {
	m := make(map[string]bool)
	low := strings.ToLower(name)
	// Strip extension so `.safetensors` never pollutes tokens.
	if ext := filepath.Ext(low); ext != "" {
		low = strings.TrimSuffix(low, ext)
	}

	// 1. Extract and protect dotted versions and fractional parameter scales (`2.1`, `3.5`, `4.6`,
	//    `0.6b`, `0.8b`, `1.4b`, `1.7b`) BEFORE general splitting so `3.5` never leaks `3` and
	//    `0.8b`/`1.4b` never leak `8b`/`4b`.
	sanitized := dottedTokenRe.ReplaceAllStringFunc(low, func(match string) string {
		m[match] = true
		if strings.HasSuffix(match, "b") {
			base := strings.TrimSuffix(match, "b")
			m[base] = true
			if base == "0.6" {
				m["06"] = true
				m["06b"] = true
			}
		} else if match == "0.6" {
			m["06"] = true
		}
		// Replace with space so surrounding alpha prefix (e.g. `qwen3.5` -> `qwen`) stays clean.
		return " "
	})

	// 2. General alphanumeric token pass on the sanitized stem.
	rawTokens := tokenSplitRe.FindAllString(sanitized, -1)
	for i, tok := range rawTokens {
		m[tok] = true

		// Protect atomic quantization tokens (`e4m3fn`, `e5m2`, `fp8`, `w4a8`, ...) from
		// alpha/digit splitting so `e4m3fn` never emits stray `3`/`4`.
		if atomicQuantRe.MatchString(tok) {
			continue
		}

		// Normalize OpenModelDB leading scale prefix `4x` -> also emit `x4` (`4x_RealESRGAN.pth`).
		if sub := leadingScaleXRe.FindStringSubmatch(tok); len(sub) == 2 {
			m["x"+sub[1]] = true
		}

		// Split alpha/digit runs inside compound identifiers:
		// e.g. `qwen3vl` -> `qwen`, `3`, `vl`, `qwen3`, `3vl`; `krea2` -> `krea`, `2`; `flux2` -> `flux`, `2`.
		parts := alphaNumPartsRe.FindAllString(tok, -1)
		if len(parts) > 1 {
			for _, p := range parts {
				m[p] = true
			}
			for j := 0; j+1 < len(parts); j++ {
				m[parts[j]+parts[j+1]] = true
			}
		}

		// Split compound quantization tags like `fp8mixed` -> `fp8`, `mixed`; `int8convrot` -> `int8`, `convrot`.
		if sub := quantCompoundRe.FindStringSubmatch(tok); len(sub) == 3 {
			m[sub[1]] = true
			m[sub[2]] = true
		}

		// Join separated integer scale (`4` + `b` -> `4b`), never joining across a stripped decimal.
		if i > 0 && tok == "b" {
			prev := rawTokens[i-1]
			if len(prev) > 0 && prev[0] >= '0' && prev[0] <= '9' {
				m[prev+"b"] = true
			}
		}
		if paramScaleRe.MatchString(tok) {
			m[tok] = true
		}

		// Safe adjacent alpha+digit merges for dashed/underscored community filenames
		// (`krea-2-turbo` -> `krea2`, `flux-2-vae` -> `flux2`, `qwen-3-vl` -> `qwen3`).
		if i > 0 {
			prev := rawTokens[i-1]
			if isAllAlpha(prev) && isAllDigits(tok) {
				m[prev+tok] = true
			}
		}
	}

	// 3. Explicit unambiguous dotless family aliases seen in real community weights.
	if m["qwen25vl"] || (m["qwen25"] && m["vl"]) {
		m["2.5"] = true
	}
	if m["qwen35"] {
		m["3.5"] = true
	}
	if m["qwen21"] {
		m["2.1"] = true
	}
	if m["qwen"] && m["21"] {
		m["2.1"] = true
	}
	if m["0.6"] && m["b"] {
		m["0.6b"] = true
		m["06b"] = true
	}

	return m
}

func isAllAlpha(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 'a' || s[i] > 'z' {
			return false
		}
	}
	return true
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func hasWeight(weights []LocalWeight, rel string) bool {
	want := strings.ToLower(filepath.ToSlash(rel))
	for _, w := range weights {
		if strings.ToLower(w.RelPath) == want {
			return true
		}
	}
	return false
}
