package nativeui

import (
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// MentionKind classifies items shown in the `@` prompt mention picker.
type MentionKind string

const (
	MentionRef      MentionKind = "reference"
	MentionArtboard MentionKind = "artboard"
	MentionLayer    MentionKind = "layer"
)

// MentionCandidate is one selectable item in the `@` mention flyout.
type MentionCandidate struct {
	ID    string
	Kind  MentionKind
	Label string // token label inserted after `@`, e.g. "图1", "背景图层"
	Meta  string // optional secondary badge, e.g. "当前画布", "1024×1024"
}

// ActiveMentionQuery describes an in-progress `@query` immediately before the caret.
type ActiveMentionQuery struct {
	Active    bool
	StartRune int // rune index of `@`
	EndRune   int // caret rune index
	Query     string
}

// DetectActiveMention inspects text around caretRune and returns an active `@query`
// when the caret is typing an unspaced mention token (matching Tiptap's allowSpaces: false).
func DetectActiveMention(text string, caretRune int) ActiveMentionQuery {
	runes := []rune(text)
	if caretRune < 0 {
		caretRune = 0
	}
	if caretRune > len(runes) {
		caretRune = len(runes)
	}
	for i := caretRune - 1; i >= 0; i-- {
		r := runes[i]
		if r == '@' {
			return ActiveMentionQuery{
				Active:    true,
				StartRune: i,
				EndRune:   caretRune,
				Query:     string(runes[i+1 : caretRune]),
			}
		}
		if unicode.IsSpace(r) {
			break
		}
	}
	return ActiveMentionQuery{}
}

// FilterMentions filters candidates by case-insensitive substring match against Label or Meta.
func FilterMentions(candidates []MentionCandidate, query string) []MentionCandidate {
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		out := make([]MentionCandidate, len(candidates))
		copy(out, candidates)
		return out
	}
	out := make([]MentionCandidate, 0, len(candidates))
	for _, c := range candidates {
		if strings.Contains(strings.ToLower(c.Label), q) ||
			strings.Contains(strings.ToLower(c.Meta), q) {
			out = append(out, c)
		}
	}
	return out
}

// MentionSpan locates one resolved `@label` token in rune indices [Start, End).
type MentionSpan struct {
	Start int
	End   int
	Label string
}

// FindMentionSpans finds all non-overlapping `@label` occurrences matching knownLabels
// (longest label wins on shared prefix, e.g. `@图10` before `@图1`).
func FindMentionSpans(text string, knownLabels []string) []MentionSpan {
	if text == "" || len(knownLabels) == 0 {
		return nil
	}
	sorted := make([]string, 0, len(knownLabels))
	seen := make(map[string]bool, len(knownLabels))
	for _, lbl := range knownLabels {
		if lbl == "" || seen[lbl] {
			continue
		}
		seen[lbl] = true
		sorted = append(sorted, lbl)
	}
	sort.Slice(sorted, func(i, j int) bool {
		ri, rj := utf8.RuneCountInString(sorted[i]), utf8.RuneCountInString(sorted[j])
		if ri != rj {
			return ri > rj
		}
		return sorted[i] < sorted[j]
	})

	runes := []rune(text)
	labelRunes := make([][]rune, len(sorted))
	for i, lbl := range sorted {
		labelRunes[i] = []rune(lbl)
	}

	var spans []MentionSpan
	for i := 0; i < len(runes); {
		if runes[i] != '@' {
			i++
			continue
		}
		matched := false
		for idx, lr := range labelRunes {
			end := i + 1 + len(lr)
			if end > len(runes) {
				continue
			}
			ok := true
			for k := range lr {
				if runes[i+1+k] != lr[k] {
					ok = false
					break
				}
			}
			if ok {
				spans = append(spans, MentionSpan{Start: i, End: end, Label: sorted[idx]})
				i = end
				matched = true
				break
			}
		}
		if !matched {
			i++
		}
	}
	return spans
}

// BuildMentionTextRanges converts resolved `@label` spans into MyGo native TextArea
// inline chip styles (rounded pill background + border + PaddingX with padded carets).
func BuildMentionTextRanges(text string, knownLabels []string, p PSPalette) []ui.TextRange {
	spans := FindMentionSpans(text, knownLabels)
	if len(spans) == 0 {
		return nil
	}
	ranges := make([]ui.TextRange, len(spans))
	for i, sp := range spans {
		ranges[i] = ui.TextRange{
			Start:       sp.Start,
			End:         sp.End,
			Color:       p.MentionText,
			Weight:      s.Medium,
			Background:  p.MentionBg,
			BorderWidth: 1,
			BorderColor: p.MentionBorder,
			Radius:      4,
			PaddingX:    4,
		}
	}
	return ranges
}

// AtomicMentionDeleteRange returns (start, end, true) when pressing Backspace at
// caretRune should atomically delete an entire `@label` chip immediately before caret.
func AtomicMentionDeleteRange(text string, caretRune int, knownLabels []string) (int, int, bool) {
	spans := FindMentionSpans(text, knownLabels)
	for _, sp := range spans {
		if sp.End == caretRune {
			return sp.Start, sp.End, true
		}
	}
	return 0, 0, false
}

// PromptEditorOptions configures RenderPromptEditorPoC.
type PromptEditorOptions struct {
	Value               *ui.Signal[string]
	Placeholder         string
	Candidates          func() []MentionCandidate
	Palette             func() PSPalette
	OnSubmit            func(prompt string)
	OnFocusChange       func(focused bool)
	OnPointerActivate   func()
	OnEscapeOutsideMenu func()
}

// PromptEditorController exposes live IME / mention status for PoC telemetry & Escape arbitration.
type PromptEditorController struct {
	MentionOpen *ui.Signal[bool]
	Composing   *ui.Signal[bool]
	Area        *ui.TextAreaElement
}

// RenderPromptEditorPoC renders a Photoshop-density multiline prompt editor powered by
// MyGo's native TextArea + TextRanges inline mention chips + `@` picker + Windows IME guard.
func RenderPromptEditorPoC(opts PromptEditorOptions) *PromptEditorController {
	c := ui.Current()
	reduce := c.Preferences().ReduceMotion
	mentionOpen := ui.NewSignal(false)
	mentionStart := ui.NewSignal(0)
	mentionEnd := ui.NewSignal(0)
	mentionQuery := ui.NewSignal("")
	mentionIdx := ui.NewSignal(0)
	focusedSig := ui.NewSignal(false)
	composingSig := ui.NewSignal(false)

	ctrl := &PromptEditorController{
		MentionOpen: mentionOpen,
		Composing:   composingSig,
	}

	knownLabels := func() []string {
		cands := opts.Candidates()
		labels := make([]string, 0, len(cands))
		for _, item := range cands {
			labels = append(labels, item.Label)
		}
		return labels
	}

	filtered := ui.NewMemoFunc(func() []MentionCandidate {
		return FilterMentions(opts.Candidates(), mentionQuery.Get())
	}, nil)

	var area *ui.TextAreaElement

	syncMentionFromCaret := func() {
		if area == nil {
			return
		}
		comp := area.Composing()
		if composingSig.Peek() != comp {
			composingSig.Set(comp)
		}
		if comp {
			return
		}
		a, b := area.TextSelection()
		if a != b {
			mentionOpen.Set(false)
			return
		}
		q := DetectActiveMention(opts.Value.Peek(), b)
		if !q.Active {
			mentionOpen.Set(false)
			return
		}
		mentionStart.Set(q.StartRune)
		mentionEnd.Set(q.EndRune)
		if mentionQuery.Peek() != q.Query {
			mentionQuery.Set(q.Query)
			mentionIdx.Set(0)
		}
		mentionOpen.Set(true)
	}

	applyCandidate := func(cand MentionCandidate) {
		if area == nil {
			return
		}
		start := mentionStart.Peek()
		end := mentionEnd.Peek()
		insert := "@" + cand.Label + " "
		area.ReplaceText(start, end, insert)
		newCaret := start + utf8.RuneCountInString(insert)
		area.SetTextSelection(newCaret, newCaret)
		mentionOpen.Set(false)
		mentionQuery.Set("")
		mentionIdx.Set(0)
	}

	ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
		shell := ui.Column().Key("prompt-shell").Style(
			s.Width(s.Fill),
			s.Radius(5),
			s.Background(func() s.Color { return opts.Palette().InputBg }),
			s.BorderWidth(1),
			s.BorderColor(func() s.Color {
				p := opts.Palette()
				if focusedSig.Get() {
					return p.Accent
				}
				return p.InputBorder
			}),
			s.Padding(6, 8),
			ColorTransition(reduce),
		)

		shell.Children(func() {
			area = ui.TextArea(opts.Value).
				Lines(3, 7).
				Placeholder(opts.Placeholder).
				TextRanges(func() []ui.TextRange {
					return BuildMentionTextRanges(opts.Value.Get(), knownLabels(), opts.Palette())
				}).
				OnSubmit(func() {
					if area.Composing() || mentionOpen.Peek() {
						return
					}
					if opts.OnSubmit != nil {
						opts.OnSubmit(opts.Value.Peek())
					}
				}).
				OnTextKey(func(k ui.TextKey) bool {
					// TextAreaElement.OnTextKey already skips calls while IME is composing!
					if mentionOpen.Peek() {
						items := filtered.Peek()
						switch k.Key {
						case ui.KeyEscape:
							mentionOpen.Set(false)
							return true
						case ui.KeyDown:
							if len(items) > 0 {
								mentionIdx.Set((mentionIdx.Peek() + 1) % len(items))
								return true
							}
						case ui.KeyUp:
							if len(items) > 0 {
								mentionIdx.Set((mentionIdx.Peek() - 1 + len(items)) % len(items))
								return true
							}
						case ui.KeyEnter, ui.KeyTab:
							if len(items) > 0 {
								idx := mentionIdx.Peek()
								if idx >= 0 && idx < len(items) {
									applyCandidate(items[idx])
									return true
								}
							}
						}
					}

					// Atomic Backspace deletion for `@图1` mention pills
					if k.Key == ui.KeyBackspace && k.Mods == 0 {
						a, b := area.TextSelection()
						if a == b {
							if ds, de, ok := AtomicMentionDeleteRange(k.Text(), a, knownLabels()); ok {
								area.ReplaceText(ds, de, "")
								area.SetTextSelection(ds, ds)
								return true
							}
						}
					}

					if k.Key == ui.KeyEscape && k.Mods == 0 {
						if opts.OnEscapeOutsideMenu != nil {
							opts.OnEscapeOutsideMenu()
							return true
						}
					}
					return false
				})
			ctrl.Area = area

			area.Style(
				s.Width(s.Fill),
				s.MinHeight(64),
				s.MaxHeight(140),
				s.FontSize(12),
				s.TextColor(func() s.Color { return opts.Palette().Text }),
				s.PlaceholderColor(func() s.Color { return opts.Palette().Placeholder }),
				s.Background(s.Transparent),
				s.BorderWidth(0),
				s.BorderColor(s.Transparent),
				s.Padding(0),
			)
			area.OnFocus(func(on bool) {
				focusedSig.Set(on)
				if !on {
					mentionOpen.Set(false)
				}
				if opts.OnFocusChange != nil {
					opts.OnFocusChange(on)
				}
			})
			area.OnPointer(func(ev ui.PointerEvent) {
				if ev.Kind == ui.PointerPress && opts.OnPointerActivate != nil {
					opts.OnPointerActivate()
				}
			})

			ui.Effect(func() {
				_ = opts.Value.Get()
				syncMentionFromCaret()
			})
			ui.Effect(func() {
				if area != nil {
					comp := area.Composing()
					if composingSig.Peek() != comp {
						composingSig.Set(comp)
					}
				}
			})
		})

		// Reactive `@` mention picker flyout anchored cleanly right below the editor.
		ui.Show(mentionOpen.Get, func() {
			items := filtered.Get()
			p := opts.Palette()
			ui.Column().Key("mention-menu").Style(
				s.Width(s.Fill),
				s.MaxHeight(180),
				s.Overflow(s.Scroll),
				s.Padding(4),
				s.Gap(2),
				s.Radius(6),
				s.Background(p.MenuBg),
				s.BorderWidth(1),
				s.BorderColor(p.InputBorderHover),
				s.Shadow(FloatingShadowLayers(p)),
				PopoverTransition(reduce),
			).Children(func() {
				if len(items) == 0 {
					ui.Text("无匹配参考图或图层").Style(
						s.Padding(6, 8),
						s.FontSize(11),
						s.TextColor(p.TextSubtle),
					)
					return
				}
				for i, item := range items {
					idx := i
					cand := item
					row := ui.Row().Key(cand.ID).Style(
						s.Width(s.Fill),
						s.Height(26),
						s.Padding(0, 8),
						s.Align(s.Center),
						s.Justify(s.SpaceBetween),
						s.Radius(4),
						s.Cursor(s.CursorPointer),
						s.Background(func() s.Color {
							if mentionIdx.Get() == idx {
								return opts.Palette().AccentSoft
							}
							return s.Transparent
						}),
						s.Hover(s.Background(p.MenuHover)),
					)
					row.OnHover(func(in bool) {
						if in {
							mentionIdx.Set(idx)
						}
					})
					row.OnClick(func() {
						applyCandidate(cand)
					})
					row.Children(func() {
						ui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
							badge := "图"
							if cand.Kind == MentionArtboard {
								badge = "画板"
							} else if cand.Kind == MentionLayer {
								badge = "图层"
							}
							ui.Text(badge).Style(
								s.Padding(1, 5),
								s.Radius(3),
								s.FontSize(10),
								s.Background(p.Surface),
								s.TextColor(p.TextMuted),
							)
							ui.Text("@"+cand.Label).Style(
								s.FontSize(12),
								s.TextColor(p.Text),
							)
						})
						if cand.Meta != "" {
							ui.Text(cand.Meta).Style(
								s.FontSize(10),
								s.TextColor(p.TextSubtle),
							)
						}
					})
				}
			})
		})
	})

	return ctrl
}
