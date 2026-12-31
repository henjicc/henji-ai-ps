package exthost

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/extruntime"
)

const (
	ModelKindImage    = "image"
	ModelKindUpscale  = "upscale"
	ModelKindOutpaint = "outpaint"
	ModelKindErase    = "erase"

	MaxModelsPerExtension = 200
	MaxModelIDRunes       = 160
	MaxModelNameRunes     = 120
	maxModelOptionsCount  = 32
	maxModelOptionRunes   = 64
	maxDefaultParamKeys   = 32
	maxDefaultParamsBytes = 16 << 10
)

// ModelContrib matches manifest.contributes.models[] and listModels(ctx) output.
type ModelContrib struct {
	ID                string           `json:"id"`
	Name              string           `json:"name"`
	Kind              string           `json:"kind,omitempty"`
	DefaultHidden     bool             `json:"defaultHidden,omitempty"`
	Capabilities      any              `json:"capabilities,omitempty"`
	SupportedRatios   []string         `json:"supportedRatios,omitempty"`
	ResolutionOptions []string         `json:"resolutionOptions,omitempty"`
	QualityOptions    []string         `json:"qualityOptions,omitempty"`
	DefaultParams     map[string]any   `json:"defaultParams,omitempty"`
	Controls          []map[string]any `json:"controls,omitempty"`
}

func parseStrictBoolJSON(raw json.RawMessage) bool {
	var b bool
	if err := json.Unmarshal(raw, &b); err == nil {
		return b
	}
	return false
}

// UnmarshalJSON ignores non-boolean defaultHidden and malformed controls instead of failing decoding.
func (m *ModelContrib) UnmarshalJSON(data []byte) error {
	type alias ModelContrib
	var aux struct {
		alias
		DefaultHidden json.RawMessage `json:"defaultHidden"`
		Controls      json.RawMessage `json:"controls"`
	}
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	*m = ModelContrib(aux.alias)
	m.DefaultHidden = parseStrictBoolJSON(aux.DefaultHidden)
	m.Controls = companion.ParseModelControlsJSON(aux.Controls)
	return nil
}

// ModelCache is persisted at <extDir>/model-cache/<extId>.json.
type ModelCache struct {
	ExtVersion string         `json:"extVersion"`
	FetchedAt  string         `json:"fetchedAt"`
	Models     []ModelContrib `json:"models"`
}

// IsStale reports whether the cached model list was fetched for a different extension version.
// Callers may still use stale cached models until RefreshModels succeeds.
func (c *ModelCache) IsStale(currentExtVersion string) bool {
	if c == nil {
		return true
	}
	return strings.TrimSpace(c.ExtVersion) != strings.TrimSpace(currentExtVersion)
}

func normalizeModelKind(raw string) (string, bool) {
	k := strings.ToLower(strings.TrimSpace(raw))
	if k == "" {
		return ModelKindImage, true
	}
	switch k {
	case ModelKindImage, ModelKindUpscale, ModelKindOutpaint, ModelKindErase:
		return k, true
	default:
		return "", false
	}
}

func hasControlRune(s string) bool {
	for _, r := range s {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func truncateRunes(s string, limit int) string {
	if utf8.RuneCountInString(s) <= limit {
		return s
	}
	runes := []rune(s)
	return string(runes[:limit])
}

func sanitizeStringSlice(in []string, maxItems, maxItemRunes int) []string {
	if len(in) == 0 {
		return nil
	}
	out := make([]string, 0, min(len(in), maxItems))
	seen := make(map[string]struct{}, len(in))
	for _, raw := range in {
		s := strings.TrimSpace(raw)
		if s == "" || hasControlRune(s) {
			continue
		}
		s = truncateRunes(s, maxItemRunes)
		if _, dup := seen[s]; dup {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
		if len(out) >= maxItems {
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func sanitizeCapabilities(raw any) any {
	if raw == nil {
		return nil
	}
	switch v := raw.(type) {
	case []string:
		return sanitizeStringSlice(v, maxModelOptionsCount, maxModelOptionRunes)
	case []any:
		strs := make([]string, 0, len(v))
		for _, item := range v {
			if s, ok := item.(string); ok {
				strs = append(strs, s)
			}
		}
		return sanitizeStringSlice(strs, maxModelOptionsCount, maxModelOptionRunes)
	case map[string]any:
		if len(v) == 0 {
			return nil
		}
		out := make(map[string]any, min(len(v), maxDefaultParamKeys))
		for k, val := range v {
			ck := strings.TrimSpace(k)
			if ck == "" || hasControlRune(ck) || utf8.RuneCountInString(ck) > maxModelOptionRunes {
				continue
			}
			out[ck] = val
			if len(out) >= maxDefaultParamKeys {
				break
			}
		}
		if len(out) == 0 {
			return nil
		}
		return out
	default:
		return nil
	}
}

func sanitizeDefaultParams(raw map[string]any) map[string]any {
	if len(raw) == 0 {
		return nil
	}
	out := make(map[string]any, min(len(raw), maxDefaultParamKeys))
	for k, v := range raw {
		ck := strings.TrimSpace(k)
		if ck == "" || hasControlRune(ck) || utf8.RuneCountInString(ck) > maxModelOptionRunes {
			continue
		}
		out[ck] = v
		if len(out) >= maxDefaultParamKeys {
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	if b, err := json.Marshal(out); err != nil || len(b) > maxDefaultParamsBytes {
		return nil
	}
	return out
}

// SanitizeModels validates and cleans model items returned by an extension or manifest:
// - requires non-empty id and name (rejects control chars; drops overly long IDs; truncates long names)
// - validates kind (empty -> "image"; invalid kind drops the entry)
// - deduplicates by id (first entry wins)
// - caps total count to MaxModelsPerExtension
func SanitizeModels(raw []ModelContrib) []ModelContrib {
	if len(raw) == 0 {
		return nil
	}
	out := make([]ModelContrib, 0, min(len(raw), MaxModelsPerExtension))
	seen := make(map[string]struct{}, len(raw))
	for _, item := range raw {
		id := strings.TrimSpace(item.ID)
		name := strings.TrimSpace(item.Name)
		if id == "" || name == "" {
			continue
		}
		if hasControlRune(id) || utf8.RuneCountInString(id) > MaxModelIDRunes {
			continue
		}
		if hasControlRune(name) {
			name = strings.Map(func(r rune) rune {
				if unicode.IsControl(r) {
					return -1
				}
				return r
			}, name)
			name = strings.TrimSpace(name)
			if name == "" {
				continue
			}
		}
		name = truncateRunes(name, MaxModelNameRunes)

		kind, ok := normalizeModelKind(item.Kind)
		if !ok {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}

		out = append(out, ModelContrib{
			ID:                id,
			Name:              name,
			Kind:              kind,
			DefaultHidden:     item.DefaultHidden,
			Capabilities:      sanitizeCapabilities(item.Capabilities),
			SupportedRatios:   sanitizeStringSlice(item.SupportedRatios, maxModelOptionsCount, maxModelOptionRunes),
			ResolutionOptions: sanitizeStringSlice(item.ResolutionOptions, maxModelOptionsCount, maxModelOptionRunes),
			QualityOptions:    sanitizeStringSlice(item.QualityOptions, maxModelOptionsCount, maxModelOptionRunes),
			DefaultParams:     sanitizeDefaultParams(item.DefaultParams),
			Controls:          companion.SanitizeModelControls(item.Controls),
		})
		if len(out) >= MaxModelsPerExtension {
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// MergeModels merges static manifest models with dynamic cached models by id (dynamic takes precedence).
func MergeModels(staticModels, dynamicModels []ModelContrib) []ModelContrib {
	cleanStatic := SanitizeModels(staticModels)
	cleanDynamic := SanitizeModels(dynamicModels)
	if len(cleanDynamic) == 0 {
		return cleanStatic
	}
	if len(cleanStatic) == 0 {
		return cleanDynamic
	}
	dynByID := make(map[string]ModelContrib, len(cleanDynamic))
	for _, m := range cleanDynamic {
		dynByID[m.ID] = m
	}

	out := make([]ModelContrib, 0, min(len(cleanStatic)+len(cleanDynamic), MaxModelsPerExtension))
	used := make(map[string]struct{}, len(cleanDynamic))
	for _, m := range cleanStatic {
		if dm, ok := dynByID[m.ID]; ok {
			out = append(out, dm)
			used[m.ID] = struct{}{}
		} else {
			out = append(out, m)
		}
		if len(out) >= MaxModelsPerExtension {
			return out
		}
	}
	for _, m := range cleanDynamic {
		if _, ok := used[m.ID]; ok {
			continue
		}
		out = append(out, m)
		if len(out) >= MaxModelsPerExtension {
			break
		}
	}
	return out
}

// ReadModelCache reads <extDir>/model-cache/<extId>.json.
// Returns (nil, nil) if no cache exists yet.
func ReadModelCache(extDir, extID string) (*ModelCache, error) {
	p, err := ModelCachePath(extDir, extID)
	if err != nil {
		return nil, err
	}
	mu := lockForPath(p)
	mu.Lock()
	defer mu.Unlock()

	raw, err := readFileWithRetry(p)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var cache ModelCache
	if err := json.Unmarshal(raw, &cache); err != nil {
		return nil, fmt.Errorf("exthost: parse model cache: %w", err)
	}
	cache.Models = SanitizeModels(cache.Models)
	return &cache, nil
}

// WriteModelCache atomically writes <extDir>/model-cache/<extId>.json.
func WriteModelCache(extDir, extID string, cache ModelCache) error {
	p, err := ModelCachePath(extDir, extID)
	if err != nil {
		return err
	}
	mu := lockForPath(p)
	mu.Lock()
	defer mu.Unlock()

	raw, err := json.MarshalIndent(cache, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(p, raw)
}

// DeleteModelCache removes <extDir>/model-cache/<extId>.json (used on logout or uninstall).
func DeleteModelCache(extDir, extID string) error {
	p, err := ModelCachePath(extDir, extID)
	if err != nil {
		return err
	}
	mu := lockForPath(p)
	mu.Lock()
	defer mu.Unlock()
	return removeFileIfExists(p)
}

// RefreshModels calls listModels on inst, validates and sanitizes the returned model list,
// and atomically writes the model cache. Returns an error and preserves any existing cache
// if listModels fails or returns an empty/all-invalid list.
func RefreshModels(ctx context.Context, inst *extruntime.Instance, extDir, extVersion string) (*ModelCache, error) {
	if inst == nil {
		return nil, errors.New("exthost: instance is required")
	}
	if !inst.Has("listModels") {
		return nil, fmt.Errorf("扩展「%s」未导出 listModels", inst.ID())
	}
	raw, err := inst.Invoke(ctx, "listModels", nil)
	if err != nil {
		return nil, err
	}
	var parsed []ModelContrib
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("扩展「%s」listModels 返回格式无效：%w", inst.ID(), err)
	}
	cleaned := SanitizeModels(parsed)
	if len(cleaned) == 0 {
		return nil, fmt.Errorf("扩展「%s」未返回有效模型列表", inst.ID())
	}
	cache := ModelCache{
		ExtVersion: strings.TrimSpace(extVersion),
		FetchedAt:  time.Now().UTC().Format(time.RFC3339),
		Models:     cleaned,
	}
	if err := WriteModelCache(extDir, inst.ID(), cache); err != nil {
		return nil, err
	}
	return &cache, nil
}
