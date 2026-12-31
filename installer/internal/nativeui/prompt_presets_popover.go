package nativeui

import (
	"strconv"
	"strings"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/applog"
	"github.com/henjicc/henji-ai-ps/installer/internal/promptpresets"
)

const presetNarrowRowThreshold float32 = 280

type presetPopoverOptions struct {
	CurrentPrompt func() string
	Optimizing    func() bool
	OnApply       func(preset promptpresets.Preset, action string)
}

func renderPromptPresetsPopover(
	a *AppState,
	shell ui.Element,
	open *ui.Signal[bool],
	opts presetPopoverOptions,
) {
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion

	query := ui.NewSignal("")
	formMode := ui.NewSignal("") // "" (list) | "create" | "edit"
	editingID := ui.NewSignal("")
	formName := ui.NewSignal("")
	formContent := ui.NewSignal("")
	confirmDeleteID := ui.NewSignal("")
	topMenuOpen := ui.NewSignal(false)
	ioBusy := ui.NewSignal(false)

	resetTransient := func() {
		query.Set("")
		formMode.Set("")
		editingID.Set("")
		confirmDeleteID.Set("")
		topMenuOpen.Set(false)
	}

	ui.Watch(open.Get, func(isOpen, _ bool) {
		resetTransient()
		if isOpen {
			_ = a.ReloadPresets()
		} else {
			a.RestorePhotoshopFocus()
		}
	})

	openCreateForm := func() {
		cur := ""
		if opts.CurrentPrompt != nil {
			cur = opts.CurrentPrompt()
		}
		topMenuOpen.Set(false)
		confirmDeleteID.Set("")
		editingID.Set("")
		formContent.Set(cur)
		formName.Set(promptpresets.DeriveName(cur))
		formMode.Set("create")
	}

	openEditForm := func(item promptpresets.Preset) {
		topMenuOpen.Set(false)
		confirmDeleteID.Set("")
		editingID.Set(item.ID)
		formName.Set(item.Name)
		formContent.Set(item.Content)
		formMode.Set("edit")
	}

	saveForm := func() {
		content := formContent.Peek()
		if strings.TrimSpace(content) == "" {
			a.PushToast("error", a.T("prompt_preset_err_empty_content"))
			return
		}
		if a.PresetStore == nil {
			a.PushToast("error", a.T("prompt_preset_err_save_failed", "reason", "store unavailable"))
			return
		}
		name := formName.Peek()
		var (
			nextList   []promptpresets.Preset
			backupPath string
			err        error
		)
		if formMode.Peek() == "edit" && editingID.Peek() != "" {
			_, nextList, backupPath, err = a.PresetStore.Update(editingID.Peek(), name, content)
		} else {
			_, nextList, backupPath, err = a.PresetStore.Create(name, content, false)
		}
		if err != nil {
			applog.Warn("presets", "save failed: %v", err)
			a.PushToast("error", FormatPresetError(a, err, "prompt_preset_err_save_failed"))
			return
		}
		a.Presets.Set(nextList)
		if backupPath != "" {
			applog.Warn("presets", "corrupted preset file backed up on save")
			a.PushToast("info", a.T("prompt_preset_corrupt_backup"))
		}
		formMode.Set("")
		editingID.Set("")
		a.RestorePhotoshopFocus()
	}

	togglePin := func(id string) {
		if a.PresetStore == nil {
			return
		}
		_, nextList, backupPath, err := a.PresetStore.TogglePin(id)
		if err != nil {
			applog.Warn("presets", "toggle pin failed: %v", err)
			a.PushToast("error", FormatPresetError(a, err, "prompt_preset_err_save_failed"))
			return
		}
		a.Presets.Set(nextList)
		if backupPath != "" {
			a.PushToast("info", a.T("prompt_preset_corrupt_backup"))
		}
	}

	deletePreset := func(id string) {
		confirmDeleteID.Set("")
		if a.PresetStore == nil {
			return
		}
		nextList, backupPath, err := a.PresetStore.Delete(id)
		if err != nil {
			applog.Warn("presets", "delete failed: %v", err)
			a.PushToast("error", FormatPresetError(a, err, "prompt_preset_err_save_failed"))
			return
		}
		a.Presets.Set(nextList)
		if backupPath != "" {
			a.PushToast("info", a.T("prompt_preset_corrupt_backup"))
		}
	}

	runExport := func() {
		topMenuOpen.Set(false)
		if ioBusy.Peek() || a.PresetStore == nil || a.Host == nil {
			return
		}
		if len(a.Presets.Peek()) == 0 {
			return
		}
		store := a.PresetStore
		host := a.Host
		ioBusy.Set(true)
		go func() {
			defer a.PostUI(func() { ioBusy.Set(false) })
			entry, err := host.DialogSaveFile(promptpresets.DefaultExportFileName, []string{"json"})
			if err != nil {
				applog.Warn("presets", "export dialog failed: %v", err)
				a.PostUI(func() {
					a.PushToast("error", FormatPresetError(a, err, "prompt_preset_err_export_failed"))
				})
				return
			}
			if entry == nil || strings.TrimSpace(entry.NativePath) == "" {
				return
			}
			count, werr := store.ExportToFile(entry.NativePath)
			if werr != nil {
				applog.Warn("presets", "export write failed: %v", werr)
				a.PostUI(func() {
					a.PushToast("error", FormatPresetError(a, werr, "prompt_preset_err_export_failed"))
				})
				return
			}
			applog.Info("presets", "exported %d presets", count)
			a.PostUI(func() {
				a.PushToast("success", a.T("prompt_preset_export_done", "count", strconv.Itoa(count)))
			})
		}()
	}

	runImport := func() {
		topMenuOpen.Set(false)
		if ioBusy.Peek() || a.PresetStore == nil || a.Host == nil {
			return
		}
		store := a.PresetStore
		host := a.Host
		ioBusy.Set(true)
		go func() {
			defer a.PostUI(func() { ioBusy.Set(false) })
			files, err := host.DialogOpenFiles(false, []string{"json"})
			if err != nil {
				applog.Warn("presets", "import dialog failed: %v", err)
				a.PostUI(func() {
					a.PushToast("error", FormatPresetError(a, err, "prompt_preset_err_import_failed"))
				})
				return
			}
			if len(files) == 0 || strings.TrimSpace(files[0].NativePath) == "" {
				return
			}
			res, ierr := store.ImportFromFile(files[0].NativePath)
			if ierr != nil {
				applog.Warn("presets", "import failed: %v", ierr)
				a.PostUI(func() {
					a.PushToast("error", FormatPresetError(a, ierr, "prompt_preset_err_import_failed"))
				})
				return
			}
			applog.Info("presets", "imported added=%d skipped=%d", res.Added, res.Skipped)
			a.PostUI(func() {
				a.Presets.Set(res.Presets)
				if res.BackupPath != "" {
					a.PushToast("info", a.T("prompt_preset_corrupt_backup"))
				}
				a.PushToast("success", a.T(
					"prompt_preset_import_done",
					"added", strconv.Itoa(res.Added),
					"skipped", strconv.Itoa(res.Skipped),
				))
			})
		}()
	}

	ui.Popover(shell, open, func(panel ui.Element) {
		p := a.PalettePeek()
		panel.Key("prompt-presets-flyout").Style(
			s.Padding(0),
			s.MaxHeight(300),
			s.Radius(6),
			s.Background(func() s.Color { return a.Palette().MenuBg }),
			s.BorderWidth(1),
			s.BorderColor(func() s.Color { return a.Palette().InputBorderHover }),
			s.Shadow(FloatingShadowLayers(p)),
			s.Overflow(s.Clip),
			PopoverTransition(reduce),
		)
		panelSize := panel.Size()

		ui.Column().Style(s.Width(s.Fill), s.MaxHeight(298)).Children(func() {
			ui.Dynamic(func() {
				mode := formMode.Get()
				if mode == "create" || mode == "edit" {
					renderPresetFormView(a, open, formName, formContent, func() {
						formMode.Set("")
						editingID.Set("")
						a.RestorePhotoshopFocus()
					}, saveForm)
					return
				}

				all := a.Presets.Get()
				pp := a.Palette()

				// Empty state: only "Save preset" and "Import", no bundled presets and no explanatory text.
				if len(all) == 0 {
					ui.Row().Style(
						s.Width(s.Fill),
						s.Padding(12, 10),
						s.Gap(8),
						s.Align(s.Center),
						s.Justify(s.Center),
					).Children(func() {
						PsButton(a, ButtonOptions{
							Key:     "preset-empty-save",
							Label:   a.T("prompt_preset_save_current"),
							Icon:    IconPlus,
							Small:   true,
							Variant: BtnPrimary,
							OnClick: openCreateForm,
						})
						PsButton(a, ButtonOptions{
							Key:      "preset-empty-import",
							Label:    a.T("prompt_preset_import"),
							Icon:     IconUpload,
							Small:    true,
							Variant:  BtnSecondary,
							Disabled: ioBusy.Get(),
							OnClick:  runImport,
						})
					})
					return
				}

				// Top toolbar: search input + Save preset + "..." menu (Import / Export)
				ui.Row().Style(
					s.Width(s.Fill),
					s.Padding(6),
					s.Gap(5),
					s.Align(s.Center),
					s.BorderWidth(0, 0, 1, 0),
					s.BorderColor(pp.Divider),
					s.Shrink(0),
				).Children(func() {
					ui.Box().Style(s.Grow(1), s.MinWidth(0)).Children(func() {
						inp := PsTextField(a, TextFieldOptions{
							Key:         "preset-search-input",
							Value:       query,
							Placeholder: a.T("prompt_preset_search"),
							LeadingIcon: IconSearch,
							Compact:     true,
						})
						if inp != nil {
							inp.OnTextKey(func(k ui.TextKey) bool {
								if k.Key == ui.KeyEscape && k.Mods == 0 {
									open.Set(false)
									return true
								}
								return false
							})
						}
					})

					PsButton(a, ButtonOptions{
						Key:     "preset-toolbar-save",
						Label:   a.T("prompt_preset_save_current"),
						Small:   true,
						Variant: BtnSecondary,
						OnClick: openCreateForm,
					})

					moreBtn := PsIconButton(a, IconMoreHorizontal, a.T("prompt_preset_more"), 24, false, func() {
						topMenuOpen.Set(!topMenuOpen.Peek())
					})
					ui.Popover(moreBtn, topMenuOpen, func(mp ui.Element) {
						mp.Key("preset-top-more-menu").Style(
							s.Padding(4),
							s.MinWidth(108),
							s.Radius(6),
							s.Background(func() s.Color { return a.Palette().MenuBg }),
							s.BorderWidth(1),
							s.BorderColor(func() s.Color { return a.Palette().InputBorderHover }),
							s.Shadow(FloatingShadowLayers(a.PalettePeek())),
							PopoverTransition(reduce),
						)
						ui.Column().Style(s.Width(s.Fill), s.Gap(2)).Children(func() {
							busy := ioBusy.Get()
							canExport := len(a.Presets.Get()) > 0 && !busy
							renderPresetMenuItem(a, IconUpload, a.T("prompt_preset_import"), busy, false, runImport)
							renderPresetMenuItem(a, IconDownload, a.T("prompt_preset_export"), !canExport, false, runExport)
						})
					}, ui.Placement{
						Side:       ui.SideBottom,
						Align:      s.End,
						Offset:     4,
						EdgeMargin: FloatingMargin + 4,
					})
				})

				// Scrollable preset rows
				listScroll := ui.ScrollView().Style(
					s.Width(s.Fill),
					s.MaxHeight(230),
					s.Padding(4),
					s.Gap(2),
				)
				AttachSmoothScroll(listScroll, "prompt-presets-list", reduce)
				listScroll.Children(func() {
					ui.Dynamic(func() {
						pal := a.Palette()
						filtered := FilterPresets(a.Presets.Get(), query.Get())
						if len(filtered) == 0 {
							ui.Text(a.T("empty_search_results")).Style(
								s.Padding(10, 8),
								s.FontSize(11),
								s.TextColor(pal.TextSubtle),
							)
							return
						}

						defaultAction := a.PromptPresetClickAction()
						altAction := "insert"
						altIcon := IconPlus
						altLabel := a.T("prompt_preset_insert")
						if defaultAction == "insert" {
							altAction = "replace"
							altIcon = IconReplace
							altLabel = a.T("prompt_preset_replace")
						}

						isOpt := opts.Optimizing != nil && opts.Optimizing()
						w := panelSize.Get().Width
						narrow := w > 0 && w < presetNarrowRowThreshold
						confirmID := confirmDeleteID.Get()

						for _, it := range filtered {
							item := it
							summary := PresetSummaryLine(item.Content)
							confirming := confirmID == item.ID

							row := ui.Row().Key("preset-row-"+item.ID).Style(
								s.Width(s.Fill),
								s.Shrink(0),
								s.Padding(4, 6),
								s.Radius(4),
								s.Align(s.Center),
								s.Justify(s.SpaceBetween),
								s.Gap(6),
								s.Background(s.Transparent),
								s.Hover(s.Background(s.Palette.SurfaceHover)),
								ColorTransition(reduce),
							)
							row.Children(func() {
								// Left main clickable area triggers the default action (disabled while optimizing).
								mainAttrs := []s.Attr{
									s.Grow(1),
									s.MinWidth(0),
									s.Gap(1),
								}
								if isOpt {
									mainAttrs = append(mainAttrs, s.Opacity(0.55), s.Cursor(s.CursorDefault))
								} else {
									mainAttrs = append(mainAttrs, s.Cursor(s.CursorPointer))
								}
								mainArea := ui.Column().Style(mainAttrs...)
								if !isOpt && opts.OnApply != nil {
									mainArea.OnClick(func() {
										opts.OnApply(item, defaultAction)
									})
								}
								mainArea.Children(func() {
									ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(4)).Children(func() {
										if item.Pinned {
											if svg := a.Icons.Get(IconPin); svg != nil {
												ui.Icon(svg).Style(s.Width(10), s.Height(10), s.TextColor(pal.Accent), s.Shrink(0))
											}
										}
										ui.Text(item.Name).Style(
											s.Grow(1),
											s.MinWidth(0),
											s.FontSize(12),
											s.FontWeight(s.Medium),
											s.SingleLine(true),
											s.TextColor(pal.Text),
										)
									})
									ui.Text(summary).Style(
										s.Width(s.Fill),
										s.FontSize(11),
										s.SingleLine(true),
										s.TextColor(pal.TextSubtle),
									)
								})

								// Right action controls (isolated sibling so clicking actions never triggers row apply).
								ui.Row().Style(s.Align(s.Center), s.Gap(2), s.Shrink(0)).Children(func() {
									if confirming {
										PsButton(a, ButtonOptions{
											Key:     "preset-del-confirm-" + item.ID,
											Label:   a.T("prompt_preset_confirm_delete"),
											Small:   true,
											Variant: BtnDanger,
											OnClick: func() { deletePreset(item.ID) },
										})
										renderPresetActionIcon(a, IconX, a.T("btn_cancel"), false, false, false, func() {
											confirmDeleteID.Set("")
										})
										return
									}

									pinTitle := a.T("prompt_preset_pin")
									if item.Pinned {
										pinTitle = a.T("prompt_preset_unpin")
									}

									if narrow {
										rowOpen := ui.NewSignal(false)
										rowMoreBtn := renderPresetActionIcon(a, IconMoreHorizontal, a.T("prompt_preset_more"), false, false, false, func() {
											topMenuOpen.Set(false)
											rowOpen.Set(!rowOpen.Peek())
										})
										ui.Popover(rowMoreBtn, rowOpen, func(rm ui.Element) {
											rm.Key("preset-row-menu-"+item.ID).Style(
												s.Padding(4),
												s.MinWidth(116),
												s.Radius(6),
												s.Background(func() s.Color { return a.Palette().MenuBg }),
												s.BorderWidth(1),
												s.BorderColor(func() s.Color { return a.Palette().InputBorderHover }),
												s.Shadow(FloatingShadowLayers(a.PalettePeek())),
												PopoverTransition(reduce),
											)
											ui.Column().Style(s.Width(s.Fill), s.Gap(2)).Children(func() {
												renderPresetMenuItem(a, altIcon, altLabel, isOpt, false, func() {
													rowOpen.Set(false)
													if !isOpt && opts.OnApply != nil {
														opts.OnApply(item, altAction)
													}
												})
												renderPresetMenuItem(a, IconPin, pinTitle, false, false, func() {
													rowOpen.Set(false)
													togglePin(item.ID)
												})
												renderPresetMenuItem(a, IconEdit, a.T("prompt_preset_edit"), false, false, func() {
													rowOpen.Set(false)
													openEditForm(item)
												})
												renderPresetMenuItem(a, IconTrash, a.T("btn_delete"), false, true, func() {
													rowOpen.Set(false)
													confirmDeleteID.Set(item.ID)
												})
											})
										}, ui.Placement{
											Side:       ui.SideBottom,
											Align:      s.End,
											Offset:     4,
											EdgeMargin: FloatingMargin + 4,
										})
										return
									}

									renderPresetActionIcon(a, altIcon, altLabel, isOpt, false, false, func() {
										if !isOpt && opts.OnApply != nil {
											opts.OnApply(item, altAction)
										}
									})
									renderPresetActionIcon(a, IconPin, pinTitle, false, item.Pinned, false, func() {
										togglePin(item.ID)
									})
									renderPresetActionIcon(a, IconEdit, a.T("prompt_preset_edit"), false, false, false, func() {
										openEditForm(item)
									})
									renderPresetActionIcon(a, IconTrash, a.T("btn_delete"), false, false, true, func() {
										confirmDeleteID.Set(item.ID)
									})
								})
							})
						}
					})
				})
			})
		})
	}, ui.Placement{
		Side:       ui.SideBottom,
		Align:      s.Start,
		Offset:     4,
		EdgeMargin: FloatingMargin + 4,
		MatchWidth: true,
	})
}

func renderPresetFormView(
	a *AppState,
	popoverOpen *ui.Signal[bool],
	nameSig *ui.Signal[string],
	contentSig *ui.Signal[string],
	onCancel func(),
	onSave func(),
) {
	p := a.Palette()
	contentFocused := ui.NewSignal(false)

	ui.Column().Style(
		s.Width(s.Fill),
		s.Padding(8),
		s.Gap(8),
	).Children(func() {
		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(a.T("prompt_preset_name")).Style(s.FontSize(11), s.TextColor(p.TextMuted))
			nameInp := PsTextField(a, TextFieldOptions{
				Key:         "preset-form-name",
				Value:       nameSig,
				Placeholder: a.T("prompt_preset_name_placeholder"),
				Compact:     true,
				OnSubmit:    func(string) { onSave() },
			})
			if nameInp != nil {
				nameInp.OnTextKey(func(k ui.TextKey) bool {
					if k.Key == ui.KeyEscape && k.Mods == 0 {
						popoverOpen.Set(false)
						return true
					}
					return false
				})
			}
		})

		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(a.T("prompt_preset_content")).Style(s.FontSize(11), s.TextColor(p.TextMuted))
			ui.Box().Style(
				s.Width(s.Fill),
				s.Radius(4),
				s.Padding(5, 7),
				s.Background(func() s.Color { return a.Palette().InputBg }),
				s.BorderWidth(1),
				s.BorderColor(func() s.Color {
					if contentFocused.Get() {
						return a.Palette().Accent
					}
					return a.Palette().InputBorder
				}),
			).Children(func() {
				ta := ui.TextArea(contentSig).
					Lines(3, 6).
					Placeholder(a.T("prompt_preset_content_placeholder"))
				ta.Key("preset-form-content")
				ta.Style(
					s.Width(s.Fill),
					s.MinHeight(64),
					s.MaxHeight(130),
					s.FontSize(12),
					s.TextColor(func() s.Color { return a.Palette().Text }),
					s.PlaceholderColor(func() s.Color { return a.Palette().Placeholder }),
					s.Background(s.Transparent),
					s.BorderWidth(0),
					s.BorderColor(s.Transparent),
					s.Padding(0),
				)
				ta.OnFocus(func(on bool) {
					contentFocused.Set(on)
					a.OnTextInputFocusChange(on)
				})
				ta.OnPointer(func(ev ui.PointerEvent) {
					if ev.Kind == ui.PointerPress {
						a.ActivateTextInput()
					}
				})
				ta.OnSubmit(func() {
					if ta.Composing() {
						return
					}
					onSave()
				})
				ta.OnTextKey(func(k ui.TextKey) bool {
					if k.Key == ui.KeyEscape && k.Mods == 0 {
						popoverOpen.Set(false)
						return true
					}
					return false
				})
			})
		})

		ui.Row().Style(
			s.Width(s.Fill),
			s.Justify(s.End),
			s.Align(s.Center),
			s.Gap(6),
		).Children(func() {
			PsButton(a, ButtonOptions{
				Key:     "preset-form-cancel",
				Label:   a.T("btn_cancel"),
				Small:   true,
				Variant: BtnSecondary,
				OnClick: onCancel,
			})
			ui.Dynamic(func() {
				empty := strings.TrimSpace(contentSig.Get()) == ""
				PsButton(a, ButtonOptions{
					Key:      "preset-form-save",
					Label:    a.T("btn_save"),
					Small:    true,
					Variant:  BtnPrimary,
					Disabled: empty,
					OnClick:  onSave,
				})
			})
		})
	})
}

func renderPresetActionIcon(
	a *AppState,
	icon IconName,
	title string,
	disabled bool,
	highlighted bool,
	danger bool,
	onClick func(),
) ui.Element {
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	p := a.Palette()

	fg := p.TextMuted
	if highlighted {
		fg = p.Accent
	} else if danger {
		fg = p.TextMuted
	}
	attrs := []s.Attr{
		s.Width(20),
		s.Height(20),
		s.Radius(4),
		s.Align(s.Center),
		s.Justify(s.Center),
		s.Background(s.Transparent),
		s.Shrink(0),
		ColorTransition(reduce),
	}
	if disabled {
		attrs = append(attrs, s.Opacity(0.38), s.Cursor(s.CursorDefault))
	} else {
		attrs = append(attrs,
			s.Cursor(s.CursorPointer),
			s.Hover(s.Background(p.GhostHover)),
			s.Pressed(s.Background(p.GhostPressed)),
		)
	}
	btn := ui.ButtonBase().Style(attrs...)
	if title != "" {
		btn.Tooltip(title)
		btn.Label(title)
	}
	btn.Children(func() {
		if svg := a.Icons.Get(icon); svg != nil {
			ui.Icon(svg).Style(s.Width(11), s.Height(11), s.TextColor(fg))
		}
	})
	if !disabled && onClick != nil {
		btn.OnClick(onClick)
	}
	return btn
}

func renderPresetMenuItem(
	a *AppState,
	icon IconName,
	label string,
	disabled bool,
	danger bool,
	onClick func(),
) {
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	p := a.Palette()

	fg := p.Text
	if danger {
		fg = p.DangerText
	}
	attrs := []s.Attr{
		s.Width(s.Fill),
		s.Height(26),
		s.Padding(0, 8),
		s.Radius(4),
		s.Align(s.Center),
		s.Gap(6),
		s.Background(s.Transparent),
		ColorTransition(reduce),
	}
	if disabled {
		attrs = append(attrs, s.Opacity(0.42), s.Cursor(s.CursorDefault))
	} else {
		attrs = append(attrs,
			s.Cursor(s.CursorPointer),
			s.Hover(s.Background(s.Palette.SurfaceHover)),
			s.Pressed(s.Background(s.Palette.SurfacePressed)),
		)
	}
	btn := ui.ButtonBase().Style(attrs...)
	btn.Children(func() {
		if svg := a.Icons.Get(icon); svg != nil {
			ui.Icon(svg).Style(s.Width(12), s.Height(12), s.TextColor(fg), s.Shrink(0))
		}
		ui.Text(label).Style(s.FontSize(12), s.SingleLine(true), s.TextColor(fg))
	})
	if !disabled && onClick != nil {
		btn.OnClick(onClick)
	}
}
