package ui

import (
	"fmt"
	"runtime"
	"strings"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
)

type psDeployMode int

const (
	psDeployInstall psDeployMode = iota
	psDeployUpdate
	psDeployReinstall
	psDeployMixed
)

type psSelectionSummary struct {
	TotalCount      int
	CompatibleCount int
	PendingCount    int
	SelectedInstall int
	SelectedUpdate  int
	SelectedRunning int
	NeedsAdmin      bool
}

func (sum psSelectionSummary) SelectedActionCount() int {
	return sum.SelectedInstall + sum.SelectedUpdate
}

func (sum psSelectionSummary) AllCompatibleUpToDate() bool {
	return sum.CompatibleCount > 0 && sum.PendingCount == 0
}

func isPSUXPInstalled(inst psdetect.PSInstance) bool {
	return strings.TrimSpace(inst.InstalledVersion) != ""
}

func isPSBridgeInstalled(inst psdetect.PSInstance) bool {
	return strings.TrimSpace(inst.BridgeInstalledVersion) != ""
}

func isPSPluginInstalled(inst psdetect.PSInstance) bool {
	return isPSUXPInstalled(inst) || isPSBridgeInstalled(inst)
}

func isPSSelectedEditionInstalled(inst psdetect.PSInstance) bool {
	if inst.EffectiveEdition() == psdetect.EditionCompanion {
		return isPSBridgeInstalled(inst)
	}
	return isPSUXPInstalled(inst)
}

func isPSBridgeOutdated(inst psdetect.PSInstance) bool {
	if !inst.Compatible || !isPSBridgeInstalled(inst) {
		return false
	}
	target := psbridge.PinnedManifest().Version
	cmp, err := updater.CompareSemver(target, inst.BridgeInstalledVersion)
	return err == nil && cmp > 0
}

func (a *App) currentCompanionVersion() string {
	if a == nil {
		return ""
	}
	fn := a.installedCompanionVersion
	if fn == nil {
		if a.NoPrefs {
			return AppVersion
		}
		fn = psdeploy.InstalledCompanionVersion
	}
	return strings.TrimSpace(fn())
}

func (a *App) isCompanionAppOutdated() bool {
	if a == nil {
		return false
	}
	if a.installedCompanionVersion == nil && a.NoPrefs {
		return false
	}
	ver := a.currentCompanionVersion()
	if ver == "" || ver == "0.0.0" {
		return true
	}
	cmp, err := updater.CompareSemver(AppVersion, ver)
	return err == nil && cmp > 0
}

func (a *App) isPSPluginOutdated(inst psdetect.PSInstance) bool {
	if !inst.Compatible {
		return false
	}
	if inst.EffectiveEdition() == psdetect.EditionCompanion {
		if !isPSBridgeInstalled(inst) {
			return false
		}
		return isPSBridgeOutdated(inst) || a.isCompanionAppOutdated()
	}
	if !isPSUXPInstalled(inst) {
		return false
	}
	cmp, err := updater.CompareSemver(AppVersion, inst.InstalledVersion)
	return err == nil && cmp > 0
}

func (a *App) isPSPluginUpToDate(inst psdetect.PSInstance) bool {
	return inst.Compatible && isPSSelectedEditionInstalled(inst) && !a.isPSPluginOutdated(inst)
}

func (a *App) psNeedsInstallOrUpdate(inst psdetect.PSInstance) bool {
	return inst.Compatible && (!isPSSelectedEditionInstalled(inst) || a.isPSPluginOutdated(inst))
}

func (a *App) psInstalledStatusText(inst psdetect.PSInstance) (text string, isUpdate bool, isOK bool) {
	ed := inst.EffectiveEdition()
	if ed == psdetect.EditionCompanion {
		curVer := a.currentCompanionVersion()
		if isPSBridgeOutdated(inst) {
			if a.isCompanionAppOutdated() && curVer != "" && curVer != "0.0.0" {
				return fmt.Sprintf("v%s → v%s", curVer, AppVersion), true, false
			}
			return fmt.Sprintf("桥接 v%s → v%s", inst.BridgeInstalledVersion, psbridge.PinnedManifest().Version), true, false
		}
		if isPSBridgeInstalled(inst) && a.isCompanionAppOutdated() {
			if curVer == "" || curVer == "0.0.0" {
				return "需修复悬浮窗", true, false
			}
			return fmt.Sprintf("v%s → v%s", curVer, AppVersion), true, false
		}
		if isPSBridgeInstalled(inst) {
			if curVer != "" && curVer != "0.0.0" {
				return "已安装 v" + curVer, false, true
			}
			return "已安装 v" + AppVersion, false, true
		}
		if isPSUXPInstalled(inst) {
			return "旧版 UXP v" + inst.InstalledVersion, false, false
		}
		return "", false, false
	}
	if isPSUXPInstalled(inst) {
		cmp, err := updater.CompareSemver(AppVersion, inst.InstalledVersion)
		if err == nil && cmp > 0 {
			return fmt.Sprintf("v%s → v%s", inst.InstalledVersion, AppVersion), true, false
		}
		return "已安装 v" + inst.InstalledVersion, false, true
	}
	if isPSBridgeInstalled(inst) {
		return "已安装 v" + inst.BridgeInstalledVersion, false, false
	}
	return "", false, false
}

func psPrimaryButtonLabel(sum psSelectionSummary, busy bool) string {
	n := sum.SelectedActionCount()
	if busy {
		switch {
		case sum.SelectedUpdate > 0 && sum.SelectedInstall == 0:
			return "更新中…"
		case sum.SelectedUpdate > 0 && sum.SelectedInstall > 0:
			return "安装与更新中…"
		default:
			return "安装中…"
		}
	}
	switch {
	case sum.SelectedInstall > 0 && sum.SelectedUpdate == 0:
		return fmt.Sprintf("安装 (%d)", n)
	case sum.SelectedUpdate > 0 && sum.SelectedInstall == 0:
		return fmt.Sprintf("更新 (%d)", n)
	case sum.SelectedInstall > 0 && sum.SelectedUpdate > 0:
		return fmt.Sprintf("安装与更新 (%d)", n)
	default:
		return ""
	}
}

func (a *App) renderPSModule(c *mui.Context) {
	// Scrollable flat-first workspace (no double top header)
	mui.ScrollView().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
		mui.Column().Style(s.Width(s.Fill), s.Padding(26, 36), s.Gap(16)).Children(func() {
			renderPageHeading("Photoshop", func() {
				mui.Dynamic(func() {
					if len(a.PsInstances.Get()) == 0 {
						return
					}
					renderIconButton(svgPlus, "添加 Photoshop 目录", StBtnIcon, func() { a.browseForPSDir(c) }).
						Disabled(a.PsBusy)
					renderIconButton(svgRefresh, "重新扫描", StBtnIcon, func() {
						a.PsStatusMessage.Set("")
						a.RefreshPS()
						c.Toast("已重新扫描")
					}).Disabled(a.PsBusy)
				})
			})

			a.renderPSPreflight(c)

			mui.Show(func() bool {
				return (a.PsRestartNotice.Get() != "" || a.PsInstallDone.Get() || a.PsPendingRestart.Get()) && len(a.PsInstances.Get()) > 0
			}, func() {
				mui.Row().Style(s.Dynamic(func() s.Attr {
					bg := s.RGBA(111, 207, 151, 0.08)
					if a.PsPendingRestart.Get() {
						bg = s.RGBA(242, 187, 85, 0.1)
					}
					return s.Of(StNoticeSubtle, s.Background(bg), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10), stBannerAnim)
				})).Children(func() {
					mui.Row().Style(s.Align(s.Center), s.Gap(6), s.Grow(1), s.Width(0)).Children(func() {
						mui.Dynamic(func() {
							if a.PsPendingRestart.Get() {
								renderDot(ColWarning)
							} else {
								renderDot(ColSuccess)
							}
						})
						mui.Text(func() string {
							if msg := a.PsRestartNotice.Get(); msg != "" {
								return msg
							}
							return BuildRestartNotice(true, a.PsPendingRestart.Get(), false, false)
						}).Style(s.FontSize(11), s.TextColor(func() s.Color {
							if a.PsPendingRestart.Get() {
								return ColWarningText
							}
							return ColTextMuted
						}))
					})
					mui.Show(a.PsPendingRestart, func() {
						mui.Button(func() string {
							if a.PsRestarting.Get() {
								return "正在重启…"
							}
							return "重启 Photoshop"
						}).Style(StBtnCardPrimary).
							Disabled(a.PsRestarting).
							OnClick(func() { a.restartPhotoshop(c) })
					})
				})
			})

			mui.Dynamic(func() {
				list := a.PsInstances.Get()
				if len(list) == 0 {
					unsupported := a.PsUnsupported.Get()
					mui.Column().
						Style(s.Dynamic(func() s.Attr {
							base := StDropZone
							if a.DropHot.Get() {
								base = StDropZoneHot
							}
							return s.Of(base, s.Padding(44, 24), s.Align(s.Center), s.Gap(10))
						})).
						Children(func() {
							if len(unsupported) > 0 {
								mui.Text("未检测到兼容的 Photoshop").Style(StTitle)
								mui.Text(fmt.Sprintf("仅支持 Photoshop 2021 (22.0) 及以上，已忽略 %d 个旧版本", len(unsupported))).Style(StMuted)
							} else {
								mui.Text("未检测到 Photoshop").Style(StTitle)
								if runtime.GOOS == "darwin" {
									mui.Text("支持 Photoshop 2021 (22.0)+ · 拖入安装目录或 .app 应用").Style(StMuted)
								} else {
									mui.Text("支持 Photoshop 2021 (22.0)+ · 拖入安装目录、便携版或快捷方式 (.lnk)").Style(StMuted)
								}
							}
							mui.Row().Style(s.Gap(8), s.Padding(6, 0, 0, 0)).Children(func() {
								mui.PrimaryButton("选择目录").Style(StBtnPrimary).OnClick(func() { a.browseForPSDir(c) })
								mui.Button("重新扫描").Style(StBtnPillSecondary).OnClick(func() {
									a.PsStatusMessage.Set("")
									a.RefreshPS()
								})
							})
						})
					return
				}

				// Single-layer flat group holding all detected Photoshop instances
				mui.Column().Style(StGroupSurface).Children(func() {
					for i, inst := range list {
						if i > 0 {
							renderGroupDivider()
						}
						a.renderPSCard(c, inst)
					}
				})

				// Quick-jump next steps
				mui.Column().Style(s.Width(s.Fill), s.Gap(8), s.Padding(6, 0, 0, 0)).Children(func() {
					mui.Text("继续配置").Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColTextSubtle))
					mui.Row().Style(s.Width(s.Fill), s.Gap(12)).Children(func() {
						a.renderPSQuickJumpCard("配置模型与扩展", "云端 API 与 .hjps 扩展", svgPuzzle, func() {
							a.RefreshServices()
							a.ActiveTab.Set("services")
						})
						a.renderPSQuickJumpCard("使用本地 ComfyUI", "连接本机环境与工作流", svgComfy, func() {
							a.ComfySection.Set("connect")
							a.ActiveTab.Set("comfy")
						})
					})
				})

				mui.Row().
					Style(s.Dynamic(func() s.Attr {
						if a.DropHot.Get() {
							return s.Of(StDropZoneHot, s.Align(s.Center), s.Justify(s.Center))
						}
						return s.Of(StDropZone, s.Align(s.Center), s.Justify(s.Center))
					})).
					Children(func() {
						if runtime.GOOS == "darwin" {
							mui.Text("拖入自定义 Photoshop 安装目录或 .app 应用").Style(StMeta)
						} else {
							mui.Text("拖入绿色版 / 便携版目录或桌面快捷方式 (.lnk)").Style(StMeta)
						}
					})
			})
		})
	})

	// 3. Calm footer — primary CTA only renders when actionable PS instances are checked.
	mui.Row().Style(StModuleFooter).Children(func() {
		mui.Dynamic(func() {
			if msg := a.PsStatusMessage.Get(); msg != "" {
				mui.Text(msg).Style(StMeta)
				return
			}
			sum := a.selectedPSStats()
			unsupportedCount := len(a.PsUnsupported.Get())
			switch {
			case sum.SelectedActionCount() > 0:
				n := sum.SelectedActionCount()
				if sum.NeedsAdmin {
					mui.Text(fmt.Sprintf("已选 %d 项 · 需要管理员权限", n)).Style(StMeta)
				} else {
					mui.Text(fmt.Sprintf("已选 %d 项", n)).Style(StMeta)
				}
			case sum.AllCompatibleUpToDate():
				mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
					renderDot(ColSuccess)
					mui.Text("均为最新版本").Style(StMeta)
				})
			case sum.PendingCount > 0:
				mui.Text("选择要安装或更新的版本").Style(StMeta)
			case sum.TotalCount == 0 && unsupportedCount > 0:
				mui.Text("仅支持 Photoshop 2021 (22.0) 及以上").Style(StMeta)
			case sum.TotalCount == 0:
				mui.Text("添加或拖入 Photoshop 2021 (22.0)+ 目录").Style(StMeta)
			default:
				mui.Text("仅支持 Photoshop 2021 (22.0) 及以上").Style(StMeta)
			}
		})

		mui.Dynamic(func() {
			sum := a.selectedPSStats()
			if sum.SelectedActionCount() == 0 {
				return
			}
			mui.PrimaryButton(func() string {
				return psPrimaryButtonLabel(a.selectedPSStats(), a.PsBusy.Get())
			}).Style(StBtnPrimary).
				Disabled(a.PsBusy).
				OnClick(func() { a.runPSInstall(c, nil) })
		})
	})
}

func (a *App) renderPSQuickJumpCard(title, subtitle string, icon *mui.SVG, onClick func()) {
	mui.ButtonBase().Label(title).
		Style(
			s.Width(0),
			s.Grow(1),
			s.Padding(14, 16),
			s.Radius(12),
			s.Background(ColGroup),
			s.Align(s.Center),
			s.Justify(s.SpaceBetween),
			s.Gap(10),
			s.Cursor(s.CursorPointer),
			s.Hover(s.Background(ColGroupHover)),
			mui.Animate(trSurface),
		).
		OnClick(onClick).
		Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(11), s.Grow(1), s.Width(0)).Children(func() {
				mui.Box().Style(
					s.Width(32), s.Height(32), s.Radius(9),
					s.Background(s.RGBA(255, 255, 255, 0.055)),
					s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true),
				).Children(func() {
					if icon != nil {
						mui.Icon(icon).Style(s.Width(16), s.Height(16), s.TextColor(ColLink))
					}
				})
				mui.Column().Style(s.Gap(2), s.Grow(1), s.Width(0)).Children(func() {
					mui.Text(title).Style(s.FontSize(13), s.FontWeight(s.Medium), s.TextColor(ColText), s.NoWrap(true))
					mui.Text(subtitle).Style(s.FontSize(11), s.TextColor(ColTextSubtle), s.NoWrap(true))
				})
			})
			if svgArrowRight != nil {
				mui.Icon(svgArrowRight).Style(s.Width(15), s.Height(15), s.TextColor(ColTextSubtle), s.NoShrink(true))
			}
		})
}

func (a *App) renderPSPreflight(c *mui.Context) {
	_ = c
	mui.Dynamic(func() {
		env := a.PsPreflight.Get()
		if env.CcxConflictDetected && len(a.PsInstances.Get()) > 0 {
			mui.Row().Style(StNoticeSubtle, s.Align(s.Center)).Children(func() {
				mui.Checkbox(a.CleanCcx, "安装时清理旧版 .ccx 记录，避免菜单重复")
			})
		}
	})
}

func (a *App) renderPSCard(c *mui.Context, inst psdetect.PSInstance) {
	needsAction := a.psNeedsInstallOrUpdate(inst)
	outdated := a.isPSPluginOutdated(inst)
	installed := isPSPluginInstalled(inst)
	upToDate := a.isPSPluginUpToDate(inst)
	isSelected := inst.Selected && needsAction

	rowStyle := s.Of(
		s.Width(s.Fill),
		s.Padding(14, 16),
		s.Align(s.Center),
		s.Justify(s.SpaceBetween),
		s.Gap(12),
		s.Radius(10),
		mui.Animate(trSurface),
	)
	if isSelected {
		rowStyle = s.Of(rowStyle, s.Background(ColCardSelected))
	}

	cardEl := mui.Row().Style(rowStyle)

	cardEl.PopoverMenu(func(m *mui.Menu) {
		a.buildPSCardContextMenu(c, m, inst)
	})

	cardEl.Children(func() {
		mui.Row().Style(s.Align(s.Center), s.Gap(12), s.Grow(1), s.Width(0)).Children(func() {
			if upToDate {
				mui.Box().
					Style(s.Width(16), s.Height(16), s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true)).
					Tooltip("已是最新版本，右键卡片可重装").
					Children(func() {
						if svgCheckCircle != nil {
							mui.Image(svgCheckCircle).Style(s.Width(16), s.Height(16))
						}
					})
			} else {
				checkedSig := mui.NewSignal(isSelected)
				cb := mui.Checkbox(checkedSig, "").Disabled(!needsAction)
				cb.OnChange(func() {
					a.setPSSelected(inst.ID, checkedSig.Peek())
				})
			}

			if svgPSTile != nil {
				mui.Image(svgPSTile).Style(s.Width(30), s.Height(30), s.NoShrink(true))
			}

			mui.Column().Style(s.Gap(3), s.Grow(1), s.Width(0)).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
					mui.Text(inst.Name).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText))
					if inst.Version != "" {
						mui.Text(inst.Version).Style(StMeta)
					}
					if inst.Kind != "系统安装" && inst.Kind != "" {
						kindLabel := inst.Kind
						if kindLabel == "便携版 (PortableApps)" {
							kindLabel = "便携版"
						}
						mui.Text(kindLabel).Style(StTagMuted)
					}
					statusText, statusIsUpdate, statusIsOK := a.psInstalledStatusText(inst)
					if statusIsUpdate {
						renderStatusInline(ColLink, statusText)
					} else if statusIsOK {
						renderStatusInline(ColSuccess, statusText)
					} else if statusText != "" {
						mui.Text(statusText).Style(StMeta)
					}
					if inst.Running {
						renderStatusInline(ColWarning, "运行中")
					}
				})
				mui.Text(inst.InstallDir).Style(StPath).TooltipTruncated()
			})
		})

		mui.Row().Style(s.Align(s.Center), s.Gap(6), s.NoShrink(true)).Children(func() {
			switch {
			case outdated:
				mui.PrimaryButton("更新").Style(StBtnCardPrimary).
					Disabled(a.PsBusy).
					OnClick(func() { a.runPSDeploy(c, []psdetect.PSInstance{inst}, psDeployUpdate, nil) })
				mui.Button("卸载").Style(StBtnCardDangerSecondary).
					Disabled(a.PsBusy).
					OnClick(func() { a.openUninstallConfirm(inst) })
			case upToDate:
				mui.Button("卸载").Style(StBtnCardDangerSecondary).
					Disabled(a.PsBusy).
					OnClick(func() { a.openUninstallConfirm(inst) })
			default:
				mui.Button("安装").Style(StBtnCardSecondary).
					Disabled(a.PsBusy).
					OnClick(func() { a.runPSDeploy(c, []psdetect.PSInstance{inst}, psDeployInstall, nil) })
				if installed {
					mui.Button("卸载").Style(StBtnCardDangerSecondary).
						Disabled(a.PsBusy).
						OnClick(func() { a.openUninstallConfirm(inst) })
				}
			}
		})
	})
}

func (a *App) buildPSCardContextMenu(c *mui.Context, m *mui.Menu, inst psdetect.PSInstance) {
	styleContextMenu(m)

	busy := a.PsBusy.Get()
	installed := isPSPluginInstalled(inst)
	outdated := a.isPSPluginOutdated(inst)

	switch {
	case outdated:
		m.Item("更新插件").Disabled(busy).OnClick(func() {
			a.runPSDeploy(c, []psdetect.PSInstance{inst}, psDeployUpdate, nil)
		})
		m.Item("重新安装").Disabled(busy).OnClick(func() {
			a.runPSDeploy(c, []psdetect.PSInstance{inst}, psDeployReinstall, nil)
		})
		m.Separator()
		m.Item("打开安装目录").OnClick(func() { a.openPSFolder(c, inst.InstallDir) })
		m.Separator()
		m.Item("卸载插件").Danger().Disabled(busy).OnClick(func() {
			a.openUninstallConfirm(inst)
		})
	case installed:
		m.Item("重新安装").Disabled(busy).OnClick(func() {
			a.runPSDeploy(c, []psdetect.PSInstance{inst}, psDeployReinstall, nil)
		})
		m.Item("打开安装目录").OnClick(func() { a.openPSFolder(c, inst.InstallDir) })
		m.Separator()
		m.Item("卸载插件").Danger().Disabled(busy).OnClick(func() {
			a.openUninstallConfirm(inst)
		})
	default:
		m.Item("安装插件").Disabled(busy).OnClick(func() {
			a.runPSDeploy(c, []psdetect.PSInstance{inst}, psDeployInstall, nil)
		})
		m.Separator()
		m.Item("打开安装目录").OnClick(func() { a.openPSFolder(c, inst.InstallDir) })
	}
}

func (a *App) openUninstallConfirm(inst psdetect.PSInstance) {
	a.UninstallTarget.Set(inst)
	a.UninstallOpen.Set(true)
}

func (a *App) renderUninstallDialog(c *mui.Context) {
	AnimatedDialog(a.UninstallOpen, func(panel mui.Element) {
		panel.Style(s.Width(360))
		mui.Text("卸载 Photoshop 插件").Style(StTitle)
		mui.Column().Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
			mui.Text(func() string {
				t := a.UninstallTarget.Get()
				return fmt.Sprintf("将从「%s」移除痕迹 AI 插件。", t.Name)
			}).Style(StMuted)
			mui.Show(func() bool {
				return a.UninstallTarget.Get().Running
			}, func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
					renderDot(ColWarning)
					mui.Text("重启 Photoshop 后生效。").Style(s.FontSize(11), s.TextColor(ColWarningText))
				})
			})
		})
		mui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Gap(8), s.Padding(4, 0, 0, 0)).Children(func() {
			mui.Button("取消").Style(StBtnPillSecondary).OnClick(func() { a.UninstallOpen.Set(false) })
			mui.Button("确认卸载").Style(StBtnDangerSolid).OnClick(func() {
				target := a.UninstallTarget.Peek()
				a.UninstallOpen.Set(false)
				a.runPSUninstall(c, target)
			})
		})
	})
}

func (a *App) setPSSelected(id string, selected bool) {
	list := append([]psdetect.PSInstance(nil), a.PsInstances.Peek()...)
	for i := range list {
		if list[i].ID == id && a.psNeedsInstallOrUpdate(list[i]) {
			list[i].Selected = selected
		}
	}
	a.PsInstances.Set(list)
	a.PsStatusMessage.Set("")
}

func (a *App) selectedPSStats() psSelectionSummary {
	var sum psSelectionSummary
	list := a.PsInstances.Get()
	sum.TotalCount = len(list)
	for _, inst := range list {
		if !inst.Compatible {
			continue
		}
		sum.CompatibleCount++
		if !a.psNeedsInstallOrUpdate(inst) {
			continue
		}
		sum.PendingCount++
		if !inst.Selected {
			continue
		}
		if inst.NeedsAdmin {
			companionOnlyUpdate := inst.EffectiveEdition() == psdetect.EditionCompanion &&
				isPSBridgeInstalled(inst) &&
				!isPSBridgeOutdated(inst) &&
				!isPSUXPInstalled(inst)
			if !companionOnlyUpdate {
				sum.NeedsAdmin = true
			}
		}
		if inst.Running {
			sum.SelectedRunning++
		}
		if a.isPSPluginOutdated(inst) {
			sum.SelectedUpdate++
		} else {
			sum.SelectedInstall++
		}
	}
	return sum
}

func (a *App) openPSFolder(c *mui.Context, dir string) {
	openFn := a.openFolder
	if openFn == nil {
		openFn = comfydetect.OpenFolder
	}
	if err := openFn(dir); err != nil {
		c.Toast("无法打开目录：" + err.Error())
	}
}

type manualPSRejectKind int

const (
	manualPSOK manualPSRejectKind = iota
	manualPSRejectUnsupported
	manualPSRejectUnknownVersion
)

// validateManualPS verifies that a manually browsed or dropped Photoshop installation
// satisfies the Photoshop 2021 (22.0)+ requirement before entering UI state or prefs.
func validateManualPS(inst psdetect.PSInstance) (manualPSRejectKind, string) {
	if inst.VersionUnknown() {
		return manualPSRejectUnknownVersion, "无法识别该目录的 Photoshop 版本，请确认其为 Photoshop 2021 (22.0) 及以上"
	}
	if !inst.Compatible {
		name := strings.TrimSpace(inst.Name)
		if name == "" {
			name = "该 Photoshop"
		}
		if ver := strings.TrimSpace(inst.Version); ver != "" {
			return manualPSRejectUnsupported, fmt.Sprintf("不支持 %s（%s），需 Photoshop 2021 (22.0) 及以上", name, ver)
		}
		return manualPSRejectUnsupported, fmt.Sprintf("不支持 %s，需 Photoshop 2021 (22.0) 及以上", name)
	}
	return manualPSOK, ""
}

func (a *App) tryAddManualPS(inst psdetect.PSInstance) (manualPSRejectKind, string) {
	if kind, reason := validateManualPS(inst); kind != manualPSOK {
		return kind, reason
	}
	a.upsertPSInstance(inst)
	return manualPSOK, ""
}

func (a *App) browseForPSDir(c *mui.Context) {
	go func() {
		opts := mygo.OpenDialogOptions{
			Parent:    a.Win,
			Title:     "选择 Photoshop 安装目录或便携版目录",
			Directory: true,
		}
		if runtime.GOOS == "darwin" {
			opts.Title = "选择 Photoshop 安装目录或 .app 应用"
			opts.DefaultPath = "/Applications"
			opts.TreatPackagesAsDirectories = true
		}
		paths, err := mygo.Dialog.Open(opts)
		if err != nil || len(paths) == 0 {
			return
		}
		inst, err := psdetect.AddFromPath(paths[0])
		c.Post(func() {
			if err != nil {
				a.PsStatusMessage.Set("添加失败：" + err.Error())
				if runtime.GOOS == "darwin" {
					c.Toast("未找到有效 Photoshop 应用")
				} else {
					c.Toast("未找到有效 Photoshop.exe")
				}
				return
			}
			if kind, reason := a.tryAddManualPS(inst); kind != manualPSOK {
				a.PsStatusMessage.Set(reason)
				c.Toast(reason)
				return
			}
			a.PsStatusMessage.Set("")
			c.Toast("已添加 " + inst.Name)
		})
	}()
}

// runPSInstall deploys every selected Photoshop; then, when given, runs on the UI thread with the outcome.
func (a *App) runPSInstall(c *mui.Context, then func(error)) {
	var targets []psdetect.PSInstance
	hasInstall, hasUpdate := false, false
	for _, inst := range a.PsInstances.Peek() {
		if inst.Compatible && inst.Selected && a.psNeedsInstallOrUpdate(inst) {
			targets = append(targets, inst)
			if a.isPSPluginOutdated(inst) {
				hasUpdate = true
			} else {
				hasInstall = true
			}
		}
	}
	if len(targets) == 0 {
		return
	}
	mode := psDeployInstall
	switch {
	case hasInstall && hasUpdate:
		mode = psDeployMixed
	case hasUpdate:
		mode = psDeployUpdate
	}
	a.runPSDeploy(c, targets, mode, then)
}

func (a *App) runPSDeploy(c *mui.Context, targets []psdetect.PSInstance, mode psDeployMode, then func(error)) {
	if a.PsBusy.Peek() || len(targets) == 0 {
		return
	}
	env := a.PsPreflight.Peek()
	var plan psdeploy.OpPlan
	requireAdmin := false
	preAnyRunning := false
	hasCompanion := false
	hasUXP := false
	didPSPluginChange := false
	affectedDirs := make(map[string]bool, len(targets))
	for _, inst := range targets {
		if !inst.Compatible {
			continue
		}
		instTouchedPS := false
		if inst.EffectiveEdition() == psdetect.EditionCompanion {
			hasCompanion = true
			// Skip redundant .8li overwrite when bridge is already up to date (except explicit reinstall),
			// avoiding unnecessary UAC prompts and Photoshop restarts even in mixed multi-PS deployments.
			needBridgeDeploy := mode == psDeployReinstall || !isPSBridgeInstalled(inst) || isPSBridgeOutdated(inst)
			if needBridgeDeploy {
				plan.Actions = append(plan.Actions, psdeploy.OpAction{
					Kind:       "install_bridge",
					PluginsDir: inst.PluginsDir,
				})
				instTouchedPS = true
			}
			// Remove legacy UXP code folder on upgrade to Companion Edition so Photoshop doesn't
			// show duplicate plugin menus (PluginsStorage user data is never touched).
			if isPSUXPInstalled(inst) {
				plan.Actions = append(plan.Actions, psdeploy.OpAction{
					Kind:       "uninstall",
					PluginsDir: inst.PluginsDir,
				})
				instTouchedPS = true
			}
		} else {
			hasUXP = true
			plan.Actions = append(plan.Actions, psdeploy.OpAction{
				Kind:       "install",
				PluginsDir: inst.PluginsDir,
			})
			instTouchedPS = true
		}
		if instTouchedPS {
			didPSPluginChange = true
			if inst.NeedsAdmin {
				requireAdmin = true
			}
		}
		if inst.Running {
			preAnyRunning = true
		}
		if key := normalizePSPathKey(inst.InstallDir); key != "" {
			affectedDirs[key] = true
		}
	}
	if len(plan.Actions) == 0 && !hasCompanion {
		return
	}
	if (hasUXP || hasCompanion) && env.CcxConflictDetected && a.CleanCcx.Peek() && env.CcxPluginInfoPath != "" {
		plan.Actions = append(plan.Actions, psdeploy.OpAction{
			Kind:    "clean_ccx",
			CcxPath: env.CcxPluginInfoPath,
		})
	}

	payload := a.resolvePluginPayload()
	// Fail fast before prompting for OS admin elevation when an unmocked bridge deployment lacks its bridge binary.
	if a.executePSPlan == nil {
		for _, act := range plan.Actions {
			if act.Kind == "install_bridge" && len(payload.BridgeBytes) == 0 && strings.TrimSpace(payload.BridgeFilePath) == "" {
				var missingErr error
				if runtime.GOOS == "darwin" {
					missingErr = fmt.Errorf("未找到 macOS 桥接插件（HenjiBridge.plugin），需先使用 macOS Photoshop SDK 编译桥接包")
				} else {
					missingErr = fmt.Errorf("未找到桥接插件（HenjiBridge.8li）")
				}
				a.PsStatusMessage.Set("安装失败：" + missingErr.Error())
				if c != nil {
					c.Toast("安装失败")
				}
				if then != nil {
					then(missingErr)
				}
				return
			}
		}
	}
	a.PsBusy.Set(true)
	a.PsInstallDone.Set(false)
	a.PsRestartNotice.Set("")
	switch mode {
	case psDeployUpdate:
		a.PsStatusMessage.Set("正在更新…")
	case psDeployReinstall:
		a.PsStatusMessage.Set("正在重新安装…")
	case psDeployMixed:
		a.PsStatusMessage.Set("正在安装与更新…")
	default:
		a.PsStatusMessage.Set("正在安装…")
	}

	execFn := a.executePSPlan
	if execFn == nil {
		execFn = psdeploy.ExecutePlanWithElevation
	}
	deployCompFn := a.deployCompanion
	if deployCompFn == nil {
		deployCompFn = psdeploy.DeployCompanionApp
	}
	migrateFn := a.migrateFromUXP
	if migrateFn == nil {
		migrateFn = companion.MigrateFromUXPDefault
	}

	go func() {
		// Re-check live Photoshop processes right before deployment in case the user launched PS after opening the manager.
		discoverLive := a.discoverPS
		if discoverLive == nil {
			discoverLive = psdetect.DiscoverAll
		}
		liveRunningBefore := preAnyRunning
		if !liveRunningBefore {
			for _, live := range discoverLive() {
				if affectedDirs[normalizePSPathKey(live.InstallDir)] && live.Running {
					liveRunningBefore = true
					break
				}
			}
		}

		var err error
		if len(plan.Actions) > 0 {
			_, err = execFn(plan, payload, requireAdmin)
		}
		var migNotice string
		if err == nil && hasCompanion {
			if len(payload.CompanionBytes) > 0 || strings.TrimSpace(payload.CompanionExePath) != "" || a.deployCompanion != nil {
				if _, cerr := deployCompFn(payload); cerr != nil {
					err = cerr
				}
			}
			if err == nil {
				if mig, merr := migrateFn(); merr == nil {
					migNotice = mig.Notice()
				}
			}
		}
		c.Post(func() {
			a.PsBusy.Set(false)
			if err != nil {
				switch mode {
				case psDeployUpdate:
					a.PsStatusMessage.Set("更新失败：" + err.Error())
					c.Toast("更新失败")
				case psDeployReinstall:
					a.PsStatusMessage.Set("重装失败：" + err.Error())
					c.Toast("重装失败")
				default:
					a.PsStatusMessage.Set("安装失败：" + err.Error())
					c.Toast("安装失败")
				}
				if then != nil {
					then(err)
				}
				return
			}
			a.RefreshPS()
			anyRunning := liveRunningBefore
			for _, inst := range a.PsInstances.Peek() {
				if affectedDirs[normalizePSPathKey(inst.InstallDir)] && inst.Running {
					anyRunning = true
					break
				}
			}
			if didPSPluginChange && anyRunning {
				a.PsPendingRestart.Set(true)
			} else if !anyRunning {
				a.PsPendingRestart.Set(false)
			}
			notice := BuildRestartNotice(true, anyRunning, false, false)
			if hasCompanion && !hasUXP {
				if !didPSPluginChange {
					notice = "悬浮窗已更新，在 Photoshop 中重新打开「文件 → 自动 → 痕迹 AI」即可"
				} else if anyRunning {
					notice = "已更新，重启 Photoshop 后从「文件 → 自动 → 痕迹 AI」打开"
				} else {
					notice = "已安装，启动 Photoshop 后从「文件 → 自动 → 痕迹 AI」打开"
				}
			}
			if migNotice != "" {
				notice += "；" + migNotice
			}
			a.PsRestartNotice.Set(notice)
			a.PsInstallDone.Set(true)
			a.PsStatusMessage.Set("")
			switch mode {
			case psDeployUpdate:
				c.Toast("插件已更新")
			case psDeployReinstall:
				c.Toast("插件已重新安装")
			case psDeployMixed:
				c.Toast("安装与更新完成")
			default:
				c.Toast("安装成功")
			}
			if then != nil {
				then(nil)
			}
		})
	}()
}

func (a *App) runPSUninstall(c *mui.Context, target psdetect.PSInstance) {
	if a.PsBusy.Peek() || strings.TrimSpace(target.PluginsDir) == "" {
		return
	}
	var actions []psdeploy.OpAction
	if isPSUXPInstalled(target) {
		actions = append(actions, psdeploy.OpAction{Kind: "uninstall", PluginsDir: target.PluginsDir})
	}
	if isPSBridgeInstalled(target) {
		actions = append(actions, psdeploy.OpAction{Kind: "uninstall_bridge", PluginsDir: target.PluginsDir})
	}
	if len(actions) == 0 {
		actions = []psdeploy.OpAction{{Kind: "uninstall", PluginsDir: target.PluginsDir}}
	}
	plan := psdeploy.OpPlan{Actions: actions}
	a.PsBusy.Set(true)
	a.PsInstallDone.Set(false)
	a.PsRestartNotice.Set("")
	a.PsStatusMessage.Set("正在卸载…")

	execFn := a.executePSPlan
	if execFn == nil {
		execFn = psdeploy.ExecutePlanWithElevation
	}
	removeCompFn := a.removeCompanion
	if removeCompFn == nil {
		reqClose := a.Payload.RequestCloseCompanion
		removeCompFn = func() error { return psdeploy.RemoveCompanionApp(reqClose) }
	}
	removedBridge := isPSBridgeInstalled(target)

	go func() {
		_, err := execFn(plan, psdeploy.PayloadSource{}, target.NeedsAdmin)
		c.Post(func() {
			if err != nil {
				a.PsBusy.Set(false)
				a.PsStatusMessage.Set("卸载失败：" + err.Error())
				c.Toast("卸载失败")
				return
			}
			a.RefreshPS()
			// If no remaining PS instance uses the bridge, remove the per-user companion binary off the UI thread.
			if removedBridge {
				anyBridgeLeft := false
				for _, inst := range a.PsInstances.Peek() {
					if isPSBridgeInstalled(inst) {
						anyBridgeLeft = true
						break
					}
				}
				if !anyBridgeLeft {
					a.PsStatusMessage.Set("正在移除悬浮窗程序…")
					go func() {
						compErr := removeCompFn()
						c.Post(func() {
							a.PsBusy.Set(false)
							if compErr != nil {
								a.PsStatusMessage.Set("卸载悬浮窗失败：" + compErr.Error())
								c.Toast("卸载悬浮窗失败")
								return
							}
							a.PsStatusMessage.Set("")
							if target.Running {
								c.Toast("已卸载，重启 Photoshop 后生效")
							} else {
								c.Toast("已卸载")
							}
						})
					}()
					return
				}
			}
			a.PsBusy.Set(false)
			a.PsStatusMessage.Set("")
			if target.Running {
				c.Toast("已卸载，重启 Photoshop 后生效")
			} else {
				c.Toast("已卸载")
			}
		})
	}()
}

func (a *App) resolvePluginPayload() psdeploy.PayloadSource {
	p := a.Payload
	if a.DevCfg.Enabled && a.DevCfg.PluginDistDir != "" {
		p.DistDir = a.DevCfg.PluginDistDir
	}
	return p
}
