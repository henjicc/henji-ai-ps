package ui

import (
	"runtime"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/bridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/datareset"
	"github.com/henjicc/henji-ai-ps/installer/internal/userprefs"
)

func (a *App) openResetDialog() {
	a.UpdateDialogOpen.Set(false)
	a.UpdateToastOpen.Set(false)
	a.ResetOptManager.Set(false)
	a.ResetOptPluginSettings.Set(false)
	a.ResetOptPluginAPIKeys.Set(false)
	a.ResetError.Set("")
	a.ResetDialogOpen.Set(true)
}

func (a *App) hasResetSelection() bool {
	m := a.ResetOptManager.Get()
	p := a.ResetOptPluginSettings.Get()
	k := a.ResetOptPluginAPIKeys.Get()
	return m || p || k
}

func (a *App) anyPSRunning() bool {
	for _, inst := range a.PsInstances.Get() {
		if inst.Running {
			return true
		}
	}
	return false
}

func (a *App) anyPSRunningPeek() bool {
	for _, inst := range a.PsInstances.Peek() {
		if inst.Running {
			return true
		}
	}
	return false
}

func (a *App) psRunningForResetPeek() bool {
	if a.anyPSRunningPeek() {
		return true
	}
	// Platforms without running Photoshop process scanning assume conservative running
	// state when discovery is empty so external UXP cache deletion is skipped.
	return runtime.GOOS != "windows" && runtime.GOOS != "darwin" && len(a.PsInstances.Peek()) == 0
}

func resetPSWarningNotice(pluginSelected, psRunning bool, goos string) string {
	if !pluginSelected {
		return ""
	}
	if psRunning {
		return "重启 Photoshop 后生效"
	}
	if goos != "windows" && goos != "darwin" {
		return "重启 Photoshop 后生效"
	}
	return ""
}

func buildResetToast(resetPlugin, psRunning bool) string {
	if !resetPlugin {
		return "已重置"
	}
	if psRunning {
		return "重启 Photoshop 后完成重置"
	}
	return "下次启动 Photoshop 时完成重置"
}

func (a *App) resetManagerMemoryState() {
	a.Prefs = userprefs.Prefs{
		ComfyEndpoints:  map[string]string{},
		ComfyLaunchers:  map[string]string{},
		ConfirmedModels: map[string]map[string]string{},
	}
	a.whatsNewSeenCaptured = false
	a.whatsNewPriorSeenVersion = ""
	a.customPSDirs = nil
	// Clear previous instances before RefreshPS so manually added custom directories
	// are not resurrected via collectCustomPSDirs(prevList).
	a.PsInstances.Set(nil)
	a.PsUnsupported.Set(nil)
	a.PsStatusMessage.Set("")
	a.PsInstallDone.Set(false)
	a.PsRestartNotice.Set("")
	a.DismissTopNotice()
	a.FuzzyConfirmed = map[string]map[string]string{}
	a.FuzzyDraft = map[string]*mui.Signal[string]{}
	a.ComfyInstance.Set(nil)
	a.ComfyDiscovered.Set(nil)
	a.ComfyEndpoint.Set(comfydetect.DefaultEndpoint)
	a.ComfyLauncherPick.Set("")
	a.ComfyMountedDirs.Set(nil)
	a.ComfyScanning.Set(false)
	a.ComfyStatusMsg.Set("")
	a.ComfyRestartNotice.Set("")
	a.ComfyPickerOpen.Set(false)
	a.ComfyPickerItems.Set(nil)
	a.PublishedWfs.Set(map[string]bool{})
	a.LocalWfStatus.Set(map[string]bridge.LocalWorkflowStatus{})
	a.invalidateModelIndexCache()
	a.DismissedPluginVer = ""
	a.DismissedNodeVer = ""
	a.RefreshPS()
	a.AutoDetectComfy()
}

func (a *App) runDataReset(c *mui.Context) {
	if a.ResetBusy.Peek() {
		return
	}
	opts := datareset.Options{
		ResetManager:          a.ResetOptManager.Peek(),
		ResetPluginSettings:   a.ResetOptPluginSettings.Peek(),
		ResetPluginAPIKeys:    a.ResetOptPluginAPIKeys.Peek(),
		PhotoshopRunning:      a.psRunningForResetPeek(),
		RequestCloseCompanion: a.Payload.RequestCloseCompanion,
	}
	if !opts.ResetManager && !opts.ResetPluginSettings && !opts.ResetPluginAPIKeys {
		return
	}

	execFn := a.executeReset
	if execFn == nil {
		execFn = datareset.Execute
	}

	a.ResetBusy.Set(true)
	a.ResetError.Set("")

	go func() {
		_, err := execFn(opts)
		c.Post(func() {
			a.ResetBusy.Set(false)
			if err != nil {
				a.ResetError.Set(err.Error())
				c.Toast("重置失败：" + err.Error())
				return
			}
			if opts.ResetManager {
				a.resetManagerMemoryState()
			}
			if opts.ResetPluginSettings || opts.ResetPluginAPIKeys {
				a.RefreshServices()
			}
			a.ResetOptManager.Set(false)
			a.ResetOptPluginSettings.Set(false)
			a.ResetOptPluginAPIKeys.Set(false)
			a.ResetDialogOpen.Set(false)

			resetPlugin := opts.ResetPluginSettings || opts.ResetPluginAPIKeys
			psRunning := opts.PhotoshopRunning || a.anyPSRunningPeek()
			c.Toast(buildResetToast(resetPlugin, psRunning))
		})
	}()
}

func (a *App) renderResetDialog(c *mui.Context) {
	AnimatedDialog(a.ResetDialogOpen, func(panel mui.Element) {
		panel.Style(s.Width(420))

		mui.Text("重置数据").Style(StTitle)

		mui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
			a.renderResetOptionCard(
				a.ResetOptManager,
				"安装器设置与缓存",
				"目录、模型选择和更新缓存",
				false,
			)
			a.renderResetOptionCard(
				a.ResetOptPluginSettings,
				"PS 插件设置与任务记录",
				"保留 API Key",
				false,
			)
			a.renderResetOptionCard(
				a.ResetOptPluginAPIKeys,
				"PS 插件 API Key",
				"包括 ComfyUI 访问令牌，无法恢复",
				true,
			)
		})

		mui.Dynamic(func() {
			p := a.ResetOptPluginSettings.Get()
			k := a.ResetOptPluginAPIKeys.Get()
			running := a.anyPSRunning()
			msg := resetPSWarningNotice(p || k, running, runtime.GOOS)
			if msg == "" {
				return
			}
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(6)).Children(func() {
				renderDot(ColWarning)
				mui.Text(msg).Style(s.FontSize(11), s.TextColor(ColWarningText))
			})
		})

		mui.Dynamic(func() {
			if errText := a.ResetError.Get(); errText != "" {
				mui.Text(errText).Style(s.FontSize(11), s.TextColor(ColDangerText))
			}
		})

		mui.Text("不会删除插件、节点、模型和 PSD 文件").Style(StMeta)

		mui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Gap(8), s.Padding(4, 0, 0, 0)).Children(func() {
			mui.Button("取消").
				Style(StBtnPillSecondary).
				Disabled(a.ResetBusy).
				OnClick(func() { a.ResetDialogOpen.Set(false) })

			mui.Button(func() string {
				busy := a.ResetBusy.Get()
				if busy {
					return "重置中…"
				}
				return "重置"
			}).
				Style(StBtnDangerSolid).
				Disabled(func() bool {
					busy := a.ResetBusy.Get()
					selected := a.hasResetSelection()
					return busy || !selected
				}).
				OnClick(func() { a.runDataReset(c) })
		})
	})
}

func (a *App) renderResetOptionCard(sig *mui.Signal[bool], title, subtitle string, danger bool) {
	mui.CheckboxBase(sig).
		Label(title).
		Disabled(a.ResetBusy).
		Style(s.Dynamic(func() s.Attr {
			checked := sig.Get()
			base := s.Of(
				s.Width(s.Fill),
				s.Padding(10, 12),
				s.Gap(10),
				s.Align(s.Start),
				s.Radius(6),
				s.BorderWidth(1),
				s.Cursor(s.CursorPointer),
				mui.Animate(trSurface),
			)
			if danger {
				if checked {
					return s.Of(
						base,
						s.Background(ColDangerBg),
						s.BorderColor(s.RGBA(220, 90, 94, 0.55)),
					)
				}
				return s.Of(
					base,
					s.Background(ColInput),
					s.BorderColor(ColBorder),
					s.Hover(s.Background(s.RGBA(220, 90, 94, 0.07)), s.BorderColor(s.RGBA(220, 90, 94, 0.35))),
				)
			}
			if checked {
				return s.Of(
					base,
					s.Background(ColCardSelected),
					s.BorderColor(ColCardSelBorder),
				)
			}
			return s.Of(
				base,
				s.Background(ColInput),
				s.BorderColor(ColBorder),
				s.Hover(s.Background(ColCardHover), s.BorderColor(ColBorderStrong)),
			)
		})).
		Children(func() {
			mui.Box().Style(s.Dynamic(func() s.Attr {
				checked := sig.Get()
				box := s.Of(
					s.Width(16), s.Height(16),
					s.Radius(4),
					s.Margin(1, 0, 0, 0),
					s.Align(s.Center), s.Justify(s.Center),
					s.NoShrink(true),
					s.BorderWidth(1),
					mui.Animate(trControl),
				)
				if checked {
					fill := ColAccent
					if danger {
						fill = ColDanger
					}
					return s.Of(box, s.Background(fill), s.BorderColor(fill))
				}
				return s.Of(box, s.Background(ColCard), s.BorderColor(ColBorderStrong))
			})).Children(func() {
				mui.Show(sig, func() {
					if svgCheckMark != nil {
						mui.Icon(svgCheckMark).Style(s.Width(11), s.Height(11), s.TextColor(s.Hex("#FFFFFF")))
					}
				})
			})

			mui.Column().Style(s.Grow(1), s.Width(0), s.Gap(2)).Children(func() {
				if danger {
					mui.Text(title).Style(
						s.FontSize(12),
						s.FontWeight(s.Semibold),
						s.TextColor(func() s.Color {
							if sig.Get() {
								return ColDangerText
							}
							return ColText
						}),
					)
				} else {
					mui.Text(title).Style(StSection)
				}
				mui.Text(subtitle).Style(s.FontSize(11), s.TextColor(ColTextMuted))
			})
		})
}
