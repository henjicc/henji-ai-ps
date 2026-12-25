package nativeui

import (
	"fmt"
	"strings"
	"unicode/utf8"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// PromptMentionItem represents one selectable row in the production `@` mention picker
// (existing reference image, attach canvas action, Photoshop artboard, or Photoshop layer).
type PromptMentionItem struct {
	ID           string
	Kind         MentionKind // MentionRef | MentionArtboard | MentionLayer
	Label        string      // token inserted after `@`, e.g. "图1"
	DisplayTitle string      // primary row title
	Meta         string      // right-side tag (e.g. "当前画布", "1024×1024", "当前")
	ThumbnailSrc string
	IsAttachAction bool
	Layer        *DocumentLayerSummary
}

// PromptEditorConfig configures RenderPromptEditor.
type PromptEditorConfig struct {
	Value            *ui.Signal[string]
	Placeholder      string
	PlaceholderFn    func() string
	MentionsEnabled  func() bool
	References       func() []PromptMentionItem
	AttachAction     func() *PromptMentionItem
	CanImportLayers  func() bool
	LayersCacheKey   func() string
	OnAttachCanvas   func() string // returns inserted label (e.g. "图1")
	OnSelectLayer    func(layer DocumentLayerSummary, done func(label string))
	OnUserEdit       func()
	OnSubmit         func(prompt string)
	OnOptimize       func(prompt string)
	OnCancelOptimize func()
	OnRevertOptimize func()
	Optimizing       func() bool
	CanRevert        func() bool
	StreamPreview    func() *PromptOptStreamPayload
}

// RenderPromptEditor renders the production Photoshop prompt editor:
//   - MyGo native TextArea + TextRanges `@图N` inline chips + atomic Backspace
//   - Windows Chinese IME composition guard (`Composing()` / `OnTextKey`)
//   - Grouped `@` mention picker (Reference items / Artboards / 2-phase lazy PS Layers with GPU thumbnails)
//   - Inline AI Prompt Optimization button (Sparkles -> Stop spinner + live streaming reasoning/content preview + Undo revert)
func RenderPromptEditor(a *AppState, cfg PromptEditorConfig) {
	c := ui.Current()
	reduce := c.Preferences().ReduceMotion

	mentionOpen := ui.NewSignal(false)
	mentionStart := ui.NewSignal(0)
	mentionEnd := ui.NewSignal(0)
	mentionQuery := ui.NewSignal("")
	mentionIdx := ui.NewSignal(0)
	focusedSig := ui.NewSignal(false)

	layersSig := ui.NewSignalFunc[[]DocumentLayerSummary](nil, nil)
	layersLoading := ui.NewSignal(false)
	loadedLayersKey := ""
	exportingLayer := ui.NewSignal(false)

	loadLayersIfNeeded := func() {
		if cfg.CanImportLayers == nil || !cfg.CanImportLayers() {
			return
		}
		key := ""
		if cfg.LayersCacheKey != nil {
			key = cfg.LayersCacheKey()
		}
		if key != "" && key == loadedLayersKey && len(layersSig.Peek()) > 0 {
			return
		}
		loadedLayersKey = key
		layersLoading.Set(true)
		// Phase 1: fast layer list without thumbnails so menu responds instantaneously.
		var fast []DocumentLayerSummary
		a.RPC("models.listDocumentLayersFast", nil, &fast, func(err error) {
			if err == nil && loadedLayersKey == key {
				layersSig.Set(fast)
			}
			layersLoading.Set(false)
		})
		// Phase 2: hydrate GPU thumbnails in background without blocking interaction.
		var full []DocumentLayerSummary
		a.RPC("models.listDocumentLayersWithThumbnails", nil, &full, func(err error) {
			if err == nil && loadedLayersKey == key && len(full) > 0 {
				layersSig.Set(full)
			}
		})
	}

	knownLabels := func() []string {
		if cfg.References == nil {
			return nil
		}
		refs := cfg.References()
		out := make([]string, 0, len(refs))
		for _, r := range refs {
			if r.Label != "" {
				out = append(out, r.Label)
			}
		}
		return out
	}

	buildVisibleCandidates := func() []PromptMentionItem {
		q := strings.ToLower(strings.TrimSpace(mentionQuery.Get()))
		matches := func(title, label, meta string) bool {
			if q == "" {
				return true
			}
			return strings.Contains(strings.ToLower(title), q) ||
				strings.Contains(strings.ToLower(label), q) ||
				strings.Contains(strings.ToLower(meta), q)
		}

		var out []PromptMentionItem
		if cfg.AttachAction != nil {
			if act := cfg.AttachAction(); act != nil {
				if matches(act.DisplayTitle, act.Label, act.Meta) {
					out = append(out, *act)
				}
			}
		}
		if cfg.References != nil {
			for _, ref := range cfg.References() {
				if matches(ref.DisplayTitle, ref.Label, ref.Meta) {
					out = append(out, ref)
				}
			}
		}
		if cfg.CanImportLayers != nil && cfg.CanImportLayers() {
			layers := layersSig.Get()
			// Group 2: Artboards first, then Group 3: non-artboard Layers.
			for i := range layers {
				l := layers[i]
				if !l.IsArtboard {
					continue
				}
				title := l.Name
				if title == "" {
					title = fmt.Sprintf("#%d", l.ID)
				}
				meta := ""
				if l.IsActiveArtboard {
					meta = a.T("artboard_current_badge")
				} else if l.ArtboardWidth > 0 && l.ArtboardHeight > 0 {
					meta = fmt.Sprintf("%d×%d", l.ArtboardWidth, l.ArtboardHeight)
				}
				if matches(title, title, meta) {
					cp := l
					out = append(out, PromptMentionItem{
						ID:           fmt.Sprintf("ab-%d", l.ID),
						Kind:         MentionArtboard,
						DisplayTitle: title,
						Meta:         meta,
						ThumbnailSrc: l.ThumbnailSrc,
						Layer:        &cp,
					})
				}
			}
			for i := range layers {
				l := layers[i]
				if l.IsArtboard {
					continue
				}
				title := l.Name
				if title == "" {
					title = fmt.Sprintf("#%d", l.ID)
				}
				meta := ""
				if l.ArtboardName != "" {
					meta = l.ArtboardName
				}
				if matches(title, title, meta) {
					cp := l
					out = append(out, PromptMentionItem{
						ID:           fmt.Sprintf("ly-%d", l.ID),
						Kind:         MentionLayer,
						DisplayTitle: title,
						Meta:         meta,
						ThumbnailSrc: l.ThumbnailSrc,
						Layer:        &cp,
					})
				}
			}
		}
		return out
	}

	var area *ui.TextAreaElement

	insertMentionLabel := func(start, end int, label string) {
		if area == nil || label == "" {
			return
		}
		insert := "@" + label + " "
		area.ReplaceText(start, end, insert)
		newCaret := start + utf8.RuneCountInString(insert)
		area.SetTextSelection(newCaret, newCaret)
		if cfg.OnUserEdit != nil {
			cfg.OnUserEdit()
		}
	}

	applyCandidate := func(cand PromptMentionItem) {
		start := mentionStart.Peek()
		end := mentionEnd.Peek()
		mentionOpen.Set(false)
		mentionQuery.Set("")
		mentionIdx.Set(0)

		if cand.IsAttachAction {
			if cfg.OnAttachCanvas != nil {
				if lbl := cfg.OnAttachCanvas(); lbl != "" {
					insertMentionLabel(start, end, lbl)
				}
			}
			return
		}
		if cand.Kind == MentionRef {
			insertMentionLabel(start, end, cand.Label)
			return
		}
		if cand.Layer != nil && cfg.OnSelectLayer != nil {
			exportingLayer.Set(true)
			cfg.OnSelectLayer(*cand.Layer, func(lbl string) {
				exportingLayer.Set(false)
				if lbl != "" {
					insertMentionLabel(start, end, lbl)
				}
			})
		}
	}

	syncMention := func() {
		if area == nil || (cfg.MentionsEnabled != nil && !cfg.MentionsEnabled()) {
			mentionOpen.Set(false)
			return
		}
		if area.Composing() {
			return
		}
		sa, sb := area.TextSelection()
		if sa != sb {
			mentionOpen.Set(false)
			return
		}
		q := DetectActiveMention(cfg.Value.Peek(), sb)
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
		if !mentionOpen.Peek() {
			mentionOpen.Set(true)
			loadLayersIfNeeded()
		}
	}

	ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
		shell := ui.Column().Key("prompt-editor-shell").Style(
			s.Width(s.Fill),
			s.Radius(5),
			s.Background(func() s.Color { return a.Palette().InputBg }),
			s.BorderWidth(1),
			s.BorderColor(func() s.Color {
				if focusedSig.Get() {
					return a.Palette().Accent
				}
				return a.Palette().InputBorder
			}),
			s.Padding(6, 8, 4, 8),
			s.Gap(4),
			ColorTransition(reduce),
		)

		shell.Children(func() {
			area = ui.TextArea(cfg.Value).
				Lines(3, 8)
			if cfg.PlaceholderFn != nil {
				area.Placeholder(cfg.PlaceholderFn)
			} else if cfg.Placeholder != "" {
				area.Placeholder(cfg.Placeholder)
			}
			area.
				TextRanges(func() []ui.TextRange {
					return BuildMentionTextRanges(cfg.Value.Get(), knownLabels(), a.Palette())
				}).
				OnSubmit(func() {
					if area.Composing() || mentionOpen.Peek() {
						return
					}
					a.RestorePhotoshopFocus()
					if cfg.OnSubmit != nil {
						cfg.OnSubmit(cfg.Value.Peek())
					}
				}).
				OnTextKey(func(k ui.TextKey) bool {
					if mentionOpen.Peek() {
						items := buildVisibleCandidates()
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
					if k.Key == ui.KeyBackspace && k.Mods == 0 {
						sa, sb := area.TextSelection()
						if sa == sb {
							if ds, de, ok := AtomicMentionDeleteRange(k.Text(), sa, knownLabels()); ok {
								area.ReplaceText(ds, de, "")
								area.SetTextSelection(ds, ds)
								if cfg.OnUserEdit != nil {
									cfg.OnUserEdit()
								}
								return true
							}
						}
					}
					if k.Key == ui.KeyEscape && k.Mods == 0 {
						a.RestorePhotoshopFocus()
						return true
					}
					return false
				})

			area.Style(
				s.Width(s.Fill),
				s.MinHeight(64),
				s.MaxHeight(160),
				s.FontSize(12),
				s.TextColor(func() s.Color { return a.Palette().Text }),
				s.PlaceholderColor(func() s.Color { return a.Palette().Placeholder }),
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
				a.OnTextInputFocusChange(on)
			})
			area.OnPointer(func(ev ui.PointerEvent) {
				if ev.Kind == ui.PointerPress {
					a.ActivateTextInput()
				}
			})

			ui.Effect(func() {
				_ = cfg.Value.Get()
				syncMention()
			})

			// Compact inline action row inside bottom edge of prompt box (Optimize / Revert)
			ui.Dynamic(func() {
				p := a.Palette()
				ui.Row().Style(
					s.Width(s.Fill),
					s.Align(s.Center),
					s.Justify(s.SpaceBetween),
					s.Gap(6),
				).Children(func() {
					if exportingLayer.Get() {
						ui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
							PsSpinner(10, p.Accent)
							ui.Text(a.T("prompt_mention_loading")).Style(s.FontSize(10), s.TextColor(p.TextSubtle))
						})
					} else {
						ui.Box()
					}

					ui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
						if cfg.CanRevert != nil && cfg.CanRevert() && cfg.OnRevertOptimize != nil {
							PsIconButton(a, IconUndo, a.T("btn_revert_prompt"), 22, false, cfg.OnRevertOptimize)
						}
						isOpt := cfg.Optimizing != nil && cfg.Optimizing()
						if isOpt {
							PsButton(a, ButtonOptions{
								Small:   true,
								Variant: BtnQuiet,
								Loading: true,
								Label:   a.T("btn_cancel_optimize_prompt"),
								OnClick: cfg.OnCancelOptimize,
							})
						} else if cfg.OnOptimize != nil {
							PsIconButton(a, IconSparkles, a.T("btn_optimize_prompt"), 22, false, func() {
								cfg.OnOptimize(cfg.Value.Peek())
							})
						}
					})
				})
			})
		})

		// Live streaming prompt optimization preview card (reasoning + content tokens)
		ui.Dynamic(func() {
			if cfg.Optimizing == nil || !cfg.Optimizing() {
				return
			}
			p := a.Palette()
			var preview *PromptOptStreamPayload
			if cfg.StreamPreview != nil {
				preview = cfg.StreamPreview()
			}
			ui.Column().Style(
				s.Width(s.Fill),
				s.MaxHeight(110),
				s.Overflow(s.Scroll),
				s.Padding(6, 8),
				s.Gap(4),
				s.Radius(5),
				s.Background(p.Surface),
				s.BorderWidth(1),
				s.BorderColor(p.InputBorder),
				CollapseTransition(reduce),
			).Children(func() {
				if preview == nil || (preview.Reasoning == "" && preview.Content == "") {
					ui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
						PsSpinner(11, p.Accent)
						ui.Text(a.T("prompt_opt_streaming_placeholder")).Style(s.FontSize(11), s.TextColor(p.TextMuted))
					})
				} else {
					if preview.Reasoning != "" {
						ui.Text(preview.Reasoning).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
					}
					if preview.Content != "" {
						ui.Text(preview.Content).Style(s.FontSize(11), s.TextColor(p.Text))
					}
				}
			})
		})

		// Grouped `@` mention picker floating overlay (never pushes layout below prompt)
		ui.Popover(shell, mentionOpen, func(panel ui.Element) {
			p := a.PalettePeek()
			panel.Key("mention-flyout").Style(
				s.Padding(4),
				s.MaxHeight(220),
				s.Overflow(s.Scroll),
				s.Radius(6),
				s.Background(func() s.Color { return a.Palette().MenuBg }),
				s.BorderWidth(1),
				s.BorderColor(func() s.Color { return a.Palette().InputBorderHover }),
				s.Shadow(FloatingShadowLayers(p)),
				PopoverTransition(reduce),
			)
			ui.Column().Style(s.Width(s.Fill), s.Gap(2)).Children(func() {
				ui.Dynamic(func() {
					items := buildVisibleCandidates()
					pp := a.Palette()
					curIdx := mentionIdx.Get()
					if len(items) == 0 {
						msg := a.T("prompt_mention_empty")
						if layersLoading.Get() {
							msg = a.T("prompt_mention_loading")
						}
						ui.Text(msg).Style(s.Padding(8, 8), s.FontSize(11), s.TextColor(pp.TextSubtle))
						return
					}

					var lastKind MentionKind
					for i, item := range items {
						idx := i
						cand := item
						if cand.Kind != lastKind {
							lastKind = cand.Kind
							groupTitle := a.T("prompt_mention_group_refs")
							if cand.Kind == MentionArtboard {
								groupTitle = a.T("prompt_mention_group_artboards")
							} else if cand.Kind == MentionLayer {
								groupTitle = a.T("prompt_mention_group_layers")
							}
							ui.Text(groupTitle).Style(
								s.Padding(4, 6, 2, 6),
								s.FontSize(10),
								s.FontWeight(s.Medium),
								s.TextColor(pp.TextSubtle),
							)
						}

						rowBg := s.Transparent
						if curIdx == idx {
							rowBg = pp.AccentSoft
						}
						row := ui.Row().Key(cand.ID).Style(
							s.Width(s.Fill),
							s.Height(30),
							s.Padding(0, 6),
							s.Align(s.Center),
							s.Justify(s.SpaceBetween),
							s.Gap(6),
							s.Radius(4),
							s.Background(rowBg),
							s.Cursor(s.CursorPointer),
							s.Hover(s.Background(s.Palette.SurfaceHover)),
							ColorTransition(reduce),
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
							ui.Row().Style(s.Grow(1), s.MinWidth(0), s.Align(s.Center), s.Gap(6)).Children(func() {
								if cand.ThumbnailSrc != "" {
									PsImageThumb(a, cand.ThumbnailSrc, 64, 20, 20, ui.Cover)
								} else {
									ic := IconImage
									if cand.Kind == MentionArtboard {
										ic = IconLayout
									} else if cand.Kind == MentionLayer {
										ic = IconLayers
									}
									ui.Box().Style(
										s.Width(20),
										s.Height(20),
										s.Radius(3),
										s.Background(pp.Surface),
										s.Align(s.Center),
										s.Justify(s.Center),
										s.Shrink(0),
									).Children(func() {
										if svg := a.Icons.Get(ic); svg != nil {
											ui.Icon(svg).Style(s.Width(11), s.Height(11), s.TextColor(pp.TextMuted))
										}
									})
								}
								ui.Text(cand.DisplayTitle).Style(
									s.Grow(1),
									s.MinWidth(0),
									s.FontSize(12),
									s.SingleLine(true),
									s.TextColor(pp.Text),
								)
							})
							if cand.Meta != "" {
								ui.Text(cand.Meta).Style(s.FontSize(10), s.TextColor(pp.TextSubtle), s.Shrink(0))
							}
						})
					}
				})
			})
		}, ui.Placement{
			Side:       ui.SideBottom,
			Align:      s.Start,
			Offset:     4,
			EdgeMargin: FloatingMargin + 4,
			MatchWidth: true,
		})
	})
}
