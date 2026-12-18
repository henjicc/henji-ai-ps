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
	rootsByCat := comfyext.ResolveAllModelRoots(comfyModelsDir, extraPathsFile)
	index := make(map[string][]LocalWeight)

	for cat, dirs := range rootsByCat {
		seenRel := make(map[string]bool)
		for _, root := range dirs {
			_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
				if err != nil || d.IsDir() {
					return nil
				}
				ext := strings.ToLower(filepath.Ext(d.Name()))
				if ext != ".safetensors" && ext != ".gguf" && ext != ".ckpt" && ext != ".pt" && ext != ".bin" {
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
		lowBase := strings.ToLower(w.BaseName)

		if len(spec.MatchRules.RequiredTokens) == 0 {
			continue
		}
		allReq := true
		for _, req := range spec.MatchRules.RequiredTokens {
			r := strings.ToLower(req)
			if !tokSet[r] && !strings.Contains(lowBase, r) {
				allReq = false
				break
			}
		}
		if !allReq {
			continue
		}

		excluded := false
		for _, ex := range spec.MatchRules.ExcludeTokens {
			e := strings.ToLower(ex)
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
			p := strings.ToLower(pref)
			if tokSet[p] || strings.Contains(lowBase, p) {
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

var tokenSplitRe = regexp.MustCompile(`[a-z0-9]+`)

func tokenSet(name string) map[string]bool {
	m := make(map[string]bool)
	for _, tok := range tokenSplitRe.FindAllString(strings.ToLower(name), -1) {
		m[tok] = true
	}
	return m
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
