package nativeui

import (
	"errors"
	"strings"
	"unicode"

	"github.com/henjicc/henji-ai-ps/installer/internal/promptpresets"
)

// PromptSelection records a rune-indexed caret or selection range inside a prompt editor.
type PromptSelection struct {
	HasSelection bool
	StartRune    int
	EndRune      int
}

// ApplyPresetInsert inserts presetText into current at sel (replacing any active selection).
// When sel.HasSelection is false (editor was never focused/clicked), presetText is appended at the end.
// All offsets are measured in Unicode runes so CJK characters and emoji never split or drift.
// Returns the updated text and the new caret rune index positioned right after presetText.
func ApplyPresetInsert(current string, sel PromptSelection, presetText string) (string, int) {
	runes := []rune(current)
	n := len(runes)
	start, end := n, n
	if sel.HasSelection {
		start, end = sel.StartRune, sel.EndRune
		if start > end {
			start, end = end, start
		}
		if start < 0 {
			start = 0
		}
		if start > n {
			start = n
		}
		if end < 0 {
			end = 0
		}
		if end > n {
			end = n
		}
	}
	insertRunes := []rune(presetText)
	out := make([]rune, 0, start+len(insertRunes)+(n-end))
	out = append(out, runes[:start]...)
	out = append(out, insertRunes...)
	out = append(out, runes[end:]...)
	return string(out), start + len(insertRunes)
}

// FindMissingImageMentions scans text for `@图N` (and English `@Image N` / `@ImageN`) tokens
// whose reference image is absent from knownLabels. Returned tokens preserve first-seen order
// without duplicates (e.g. ["@图2", "@图3"]).
func FindMissingImageMentions(text string, knownLabels []string) []string {
	if text == "" {
		return nil
	}
	known := make(map[string]bool, len(knownLabels))
	for _, lbl := range knownLabels {
		if trimmed := strings.TrimSpace(lbl); trimmed != "" {
			known[trimmed] = true
		}
	}

	runes := []rune(text)
	n := len(runes)
	seen := make(map[string]bool)
	var missing []string

	for i := 0; i < n; i++ {
		if runes[i] != '@' {
			continue
		}
		// Pattern 1: @图<digits>
		if i+2 < n && runes[i+1] == '图' && isASCIIDigit(runes[i+2]) {
			j := i + 2
			for j < n && isASCIIDigit(runes[j]) {
				j++
			}
			label := string(runes[i+1 : j])
			token := "@" + label
			if !known[label] && !seen[token] {
				seen[token] = true
				missing = append(missing, token)
			}
			i = j - 1
			continue
		}
		// Pattern 2: @Image <digits> or @Image<digits> (case-insensitive prefix "image")
		if i+6 < n && strings.EqualFold(string(runes[i+1:i+6]), "image") {
			j := i + 6
			if j < n && runes[j] == ' ' {
				j++
			}
			numStart := j
			for j < n && isASCIIDigit(runes[j]) {
				j++
			}
			if j > numStart {
				label := string(runes[i+1 : j])
				token := "@" + label
				// Match either exact label ("Image 1") or alternate Chinese label ("图1")
				altCN := "图" + string(runes[numStart:j])
				if !known[label] && !known[altCN] && !seen[token] {
					seen[token] = true
					missing = append(missing, token)
				}
				i = j - 1
			}
		}
	}
	return missing
}

func isASCIIDigit(r rune) bool {
	return r >= '0' && r <= '9'
}

// PresetSummaryLine collapses newlines and runs of whitespace into a single preview line.
func PresetSummaryLine(content string) string {
	var b strings.Builder
	b.Grow(len(content))
	inSpace := false
	for _, r := range strings.TrimSpace(content) {
		if unicode.IsSpace(r) {
			if !inSpace {
				b.WriteByte(' ')
				inSpace = true
			}
			continue
		}
		inSpace = false
		b.WriteRune(r)
	}
	return b.String()
}

// FilterPresets filters presets by case-insensitive substring match against Name or Content.
func FilterPresets(items []promptpresets.Preset, query string) []promptpresets.Preset {
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		out := make([]promptpresets.Preset, len(items))
		copy(out, items)
		return out
	}
	out := make([]promptpresets.Preset, 0, len(items))
	for _, it := range items {
		if strings.Contains(strings.ToLower(it.Name), q) ||
			strings.Contains(strings.ToLower(it.Content), q) {
			out = append(out, it)
		}
	}
	return out
}

// FormatPresetError maps promptpresets sentinel errors to localized, user-facing messages
// without ever leaking preset content into errors or logs.
func FormatPresetError(a *AppState, err error, fallbackKey string) string {
	switch {
	case errors.Is(err, promptpresets.ErrEmptyContent):
		return a.T("prompt_preset_err_empty_content")
	case errors.Is(err, promptpresets.ErrContentTooLong):
		return a.T("prompt_preset_err_content_too_long")
	case errors.Is(err, promptpresets.ErrNameTooLong):
		return a.T("prompt_preset_err_name_too_long")
	case errors.Is(err, promptpresets.ErrFileTooLarge):
		return a.T("prompt_preset_err_file_too_large")
	case errors.Is(err, promptpresets.ErrUnsupportedVersion):
		return a.T("prompt_preset_err_unsupported_version")
	case errors.Is(err, promptpresets.ErrInvalidFormat):
		return a.T("prompt_preset_err_invalid_format")
	case errors.Is(err, promptpresets.ErrTooManyPresets):
		return a.T("prompt_preset_err_too_many")
	default:
		reason := ""
		if err != nil {
			reason = err.Error()
		}
		return a.T(fallbackKey, "reason", reason)
	}
}
