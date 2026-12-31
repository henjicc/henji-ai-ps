package nativeui

import (
	"encoding/json"
	"math"
	"path"
	"strings"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// LoraStackItem mirrors the shared bridge contract JSON schema for lora_stack rows.
type LoraStackItem struct {
	Name     string  `json:"name"`
	Strength float64 `json:"strength"`
	Enabled  bool    `json:"enabled"`
}

// parseLoraStackValue decodes a lora_stack JSON string into items.
func parseLoraStackValue(raw any) ([]LoraStackItem, bool) {
	str, ok := raw.(string)
	if !ok {
		return nil, false
	}
	trimmed := strings.TrimSpace(str)
	if trimmed == "" {
		return []LoraStackItem{}, true
	}
	var items []LoraStackItem
	if err := json.Unmarshal([]byte(trimmed), &items); err != nil {
		return nil, false
	}
	if items == nil {
		return []LoraStackItem{}, true
	}
	return items, true
}

// marshalLoraStackValue encodes lora_stack items as a compact JSON array string.
func marshalLoraStackValue(items []LoraStackItem) string {
	if items == nil {
		items = []LoraStackItem{}
	}
	b, err := json.Marshal(items)
	if err != nil {
		return "[]"
	}
	return string(b)
}

func normalizeLoraSlash(raw string) string {
	return strings.ReplaceAll(raw, "\\", "/")
}

func stripLoraExt(name string) string {
	ext := path.Ext(name)
	if ext != "" && len(ext) < len(name) {
		return name[:len(name)-len(ext)]
	}
	return name
}

// formatLoraDisplayLabels computes short display labels for LoRA paths:
// strips folder path and file extension, and keeps the folder path only when
// multiple distinct LoRA files share the same base name (case-insensitively).
func formatLoraDisplayLabels(paths []string) map[string]string {
	unique := make([]string, 0, len(paths))
	seen := make(map[string]struct{}, len(paths))
	for _, raw := range paths {
		if raw == "" {
			continue
		}
		if _, dup := seen[raw]; dup {
			continue
		}
		seen[raw] = struct{}{}
		unique = append(unique, raw)
	}

	type parsed struct {
		raw   string
		dir   string
		stem  string
		lower string
	}
	entries := make([]parsed, 0, len(unique))
	stemCounts := make(map[string]int, len(unique))

	for _, raw := range unique {
		norm := normalizeLoraSlash(raw)
		dir := ""
		base := norm
		if idx := strings.LastIndex(norm, "/"); idx >= 0 {
			dir = norm[:idx]
			base = norm[idx+1:]
		}
		stem := stripLoraExt(base)
		low := strings.ToLower(stem)
		stemCounts[low]++
		entries = append(entries, parsed{raw: raw, dir: dir, stem: stem, lower: low})
	}

	labels := make(map[string]string, len(entries))
	for _, ent := range entries {
		if stemCounts[ent.lower] > 1 && ent.dir != "" {
			labels[ent.raw] = ent.dir + "/" + ent.stem
		} else {
			labels[ent.raw] = ent.stem
		}
	}
	return labels
}

func clampLoraStrength(v, minV, maxV float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		v = 1
	}
	if v < minV {
		v = minV
	}
	if v > maxV {
		v = maxV
	}
	return math.Round(v*1e6) / 1e6
}

// addLoraStackRow appends a new enabled LoRA row using the first unused option
// (or the first option when all are already present). Returns false if at maxItems
// or when no options are available.
func addLoraStackRow(
	items []LoraStackItem,
	options []ResolvedUiControlOption,
	minV, maxV float64,
	maxItems int,
) ([]LoraStackItem, bool) {
	if len(options) == 0 {
		return items, false
	}
	if maxItems > 0 && len(items) >= maxItems {
		return items, false
	}
	used := make(map[string]struct{}, len(items))
	for _, it := range items {
		used[it.Name] = struct{}{}
	}
	picked := options[0].Value
	for _, opt := range options {
		if _, exists := used[opt.Value]; !exists {
			picked = opt.Value
			break
		}
	}
	next := make([]LoraStackItem, len(items)+1)
	copy(next, items)
	next[len(items)] = LoraStackItem{
		Name:     picked,
		Strength: clampLoraStrength(1.0, minV, maxV),
		Enabled:  true,
	}
	return next, true
}

func removeLoraStackRow(items []LoraStackItem, idx int) []LoraStackItem {
	if idx < 0 || idx >= len(items) {
		return items
	}
	next := make([]LoraStackItem, 0, len(items)-1)
	next = append(next, items[:idx]...)
	next = append(next, items[idx+1:]...)
	return next
}

func toggleLoraStackRow(items []LoraStackItem, idx int, enabled bool) []LoraStackItem {
	if idx < 0 || idx >= len(items) {
		return items
	}
	next := make([]LoraStackItem, len(items))
	copy(next, items)
	next[idx].Enabled = enabled
	return next
}

func setLoraStackRowName(items []LoraStackItem, idx int, name string) []LoraStackItem {
	if idx < 0 || idx >= len(items) {
		return items
	}
	next := make([]LoraStackItem, len(items))
	copy(next, items)
	next[idx].Name = name
	return next
}

func setLoraStackRowStrength(items []LoraStackItem, idx int, strength, minV, maxV float64) []LoraStackItem {
	if idx < 0 || idx >= len(items) {
		return items
	}
	next := make([]LoraStackItem, len(items))
	copy(next, items)
	next[idx].Strength = clampLoraStrength(strength, minV, maxV)
	return next
}

// buildLoraRowSelectOptions builds searchable dropdown options for one LoRA row,
// preserving a currently selected file that is missing on the ComfyUI server and
// tagging it with notFoundLabel.
func buildLoraRowSelectOptions(
	itemName string,
	serverOpts []ResolvedUiControlOption,
	labels map[string]string,
	notFoundLabel string,
) []SelectOption {
	opts := make([]SelectOption, 0, len(serverOpts)+1)
	foundCurrent := false
	for _, o := range serverOpts {
		lbl := labels[o.Value]
		if lbl == "" {
			lbl = o.Label
		}
		if lbl == "" {
			lbl = o.Value
		}
		badge := ""
		if o.Missing {
			badge = notFoundLabel
		}
		if o.Value == itemName {
			foundCurrent = true
		}
		opts = append(opts, SelectOption{
			Value:   o.Value,
			Label:   lbl,
			Tooltip: o.Value,
			Badge:   badge,
		})
	}
	if itemName != "" && !foundCurrent {
		lbl := labels[itemName]
		if lbl == "" {
			lbl = itemName
		}
		opts = append(opts, SelectOption{
			Value:   itemName,
			Label:   lbl,
			Tooltip: itemName,
			Badge:   notFoundLabel,
		})
	}
	return opts
}

func renderLoraStackControl(
	a *AppState,
	ctrl ResolvedUiControl,
	patchParam func(id string, val any),
) {
	p := a.Palette()

	minV, maxV, stepV := -2.0, 2.0, 0.05
	if ctrl.Min != nil {
		minV = *ctrl.Min
	}
	if ctrl.Max != nil {
		maxV = *ctrl.Max
	}
	if ctrl.Step != nil && *ctrl.Step > 0 {
		stepV = *ctrl.Step
	}
	maxItems := 0
	if ctrl.MaxItems != nil && *ctrl.MaxItems > 0 {
		maxItems = *ctrl.MaxItems
	}

	items, ok := parseLoraStackValue(ctrl.Value)
	if !ok {
		items = []LoraStackItem{}
	}

	allPaths := make([]string, 0, len(ctrl.Options)+len(items))
	for _, o := range ctrl.Options {
		allPaths = append(allPaths, o.Value)
	}
	for _, it := range items {
		allPaths = append(allPaths, it.Name)
	}
	labels := formatLoraDisplayLabels(allPaths)
	notFoundLabel := a.T("comfy_lora_not_found")
	searchPlaceholder := a.T("placeholder_search")

	commit := func(next []LoraStackItem) {
		patchParam(ctrl.ID, marshalLoraStackValue(next))
	}

	ui.Column().Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
		if ctrl.Label != "" {
			ui.Text(ctrl.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
		}

		if len(ctrl.Options) == 0 {
			ui.Text(a.T("comfy_lora_empty_options")).Style(
				s.FontSize(11),
				s.TextColor(p.TextSubtle),
			)
		}

		for i, row := range items {
			idx := i
			cur := row
			rowOpts := buildLoraRowSelectOptions(cur.Name, ctrl.Options, labels, notFoundLabel)

			ui.Column().Style(
				s.Width(s.Fill),
				s.Padding(6, 7),
				s.Radius(5),
				s.Background(p.Surface),
				s.BorderWidth(1),
				s.BorderColor(p.Border),
				s.Gap(5),
			).Children(func() {
				ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(6)).Children(func() {
					ui.Box().Style(s.Shrink(0)).Children(func() {
						PsSwitch(a, cur.Enabled, ctrl.Disabled, func(next bool) {
							commit(toggleLoraStackRow(items, idx, next))
						})
					})
					ui.Box().Style(s.Grow(1), s.MinWidth(0)).Children(func() {
						PsSelect(a, SelectOptions{
							Value:             cur.Name,
							Options:           rowOpts,
							Searchable:        true,
							SearchPlaceholder: searchPlaceholder,
							Disabled:          ctrl.Disabled,
							OnChange: func(v string) {
								commit(setLoraStackRowName(items, idx, v))
							},
						})
					})
					ui.Box().Style(s.Shrink(0)).Children(func() {
						PsIconButton(a, IconTrash, a.T("btn_delete"), 24, ctrl.Disabled, func() {
							commit(removeLoraStackRow(items, idx))
						})
					})
				})

				PsSliderField(
					a,
					a.T("comfy_lora_strength"),
					cur.Strength,
					minV,
					maxV,
					stepV,
					"",
					ctrl.Disabled,
					func(v float64) {
						commit(setLoraStackRowStrength(items, idx, v, minV, maxV))
					},
				)
			})
		}

		addDisabled := ctrl.Disabled || len(ctrl.Options) == 0 || (maxItems > 0 && len(items) >= maxItems)
		PsButton(a, ButtonOptions{
			Label:     a.T("comfy_lora_add"),
			Icon:      IconPlus,
			Small:     true,
			Variant:   BtnSecondary,
			FullWidth: true,
			Disabled:  addDisabled,
			OnClick: func() {
				if next, added := addLoraStackRow(items, ctrl.Options, minV, maxV, maxItems); added {
					commit(next)
				}
			},
		})
	})
}
