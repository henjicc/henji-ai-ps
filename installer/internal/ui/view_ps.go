package ui

import (
	"fmt"
	"runtime"
	"strings"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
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
	NeedsAdmin      bool
}

func (sum psSelectionSummary) SelectedActionCount() int {
	return sum.SelectedInstall + sum.SelectedUpdate
}

func (sum psSelectionSummary) AllCompatibleUpToDate() bool {
	return sum.CompatibleCount > 0 && sum.PendingCount == 0
}

func isPSPluginInstalled(inst psdetect.PSInstance) bool {
	return strings.TrimSpace(inst.InstalledVersion) != ""
}

func isPSPluginOutdated(inst psdetect.PSInstance) bool {
	if !inst.Compatible || !isPSPluginInstalled(inst) {
		return false
	}
	cmp, err := updater.CompareSemver(AppVersion, inst.InstalledVersion)
	return err == nil && cmp > 0
}

func isPSPluginUpToDate(inst psdetect.PSInstance) bool {
	return inst.Compatible && isPSPluginInstalled(inst) && !isPSPluginOutdated(inst)
}

func psNeedsInstallOrUpdate(inst psdetect.PSInstance) bool {
	return inst.Compatible && (!isPSPluginInstalled(inst) || isPSPluginOutdated(inst))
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
		return fmt.Sprintf("一键安装 (%d)", n)
	case sum.SelectedUpdate > 0 && sum.SelectedInstall == 0:
		return fmt.Sprintf("一键更新 (%d)", n)
	case sum.SelectedInstall > 0 && sum.SelectedUpdate > 0:
		return fmt.Sprintf("安装与更新 (%d)", n)
	default:
		return ""
	}
}

func (a *App) renderPSModule(c *mui.Context) {
	// 1. Unified 48px header — hide duplicate add/refresh buttons when empty state is shown
	renderModuleHeader(c, "Photoshop 插件", func() {
		mui.Dynamic(func() {
			if len(a.PsInstances.Get()) == 0 {
				return
			}
			mui.Button("+ 添加目录").Style(StBtnSecondary).
				Tooltip("手动选择绿色版、便携版或自定义 Photoshop 目录").
				Disabled(a.PsBusy).
				OnClick(func() { a.browseForPSDir(c) })
			mui.Button("刷新").Style(StBtnSecondary).
				Tooltip("重新扫描本机 Photoshop 与运行状态").
				Disabled(a.PsBusy).
				OnClick(func() {
					a.PsStatusMessage.Set("")
					a.RefreshPS()
					c.Toast("已重新扫描")
				})
		})
	})

	// 2. Scrollable workspace
	mui.ScrollView().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
		mui.Column().Style(StBodyPad).Children(func() {
			mui.Dynamic(func() {
				env := a.PsPreflight.Get()
				if !env.WebView2Available {
					mui.Row().Style(StNoticeSubtle, s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						renderStatusInline(ColDanger, "缺少 Microsoft Edge WebView2 运行库")
						mui.Button("下载").Style(StBtnSecondary).OnClick(func() {
							c.OpenURL("https://developer.microsoft.com/microsoft-edge/webview2/")
						})
					})
				}
				if env.CcxConflictDetected {
					mui.Row().Style(StNoticeSubtle, s.Align(s.Center)).Children(func() {
						mui.Checkbox(a.CleanCcx, "安装时清理旧版 .ccx 记录，避免菜单重复")
					})
				}
			})

			mui.Show(func() bool {
				return (a.PsRestartNotice.Get() != "" || a.PsInstallDone.Get()) && len(a.PsInstances.Get()) > 0
			}, func() {
				mui.Row().Style(StNoticeSubtle, s.BorderColor(s.RGBA(67, 185, 107, 0.35)), s.Align(s.Center), stBannerAnim).Children(func() {
					mui.Row().Style(s.Align(s.Center), s.Gap(5)).Children(func() {
						renderDot(ColSuccess)
						mui.Text(func() string {
							if msg := a.PsRestartNotice.Get(); msg != "" {
								return msg
							}
							return BuildRestartNotice(true, false, false, false)
						}).Style(s.FontSize(11), s.TextColor(ColTextMuted))
					})
				})
			})

			mui.Dynamic(func() {
				list := a.PsInstances.Get()
				if len(list) == 0 {
					unsupported := a.PsUnsupported.Get()
					emptyZone := mui.Column().
						Style(s.Dynamic(func() s.Attr {
							base := StDropZone
							if a.DropHot.Get() {
								base = StDropZoneHot
							}
							if a.coachmarkStepActive(1) {
								return s.Of(base, StCoachCardHighlight, s.Padding(44, 24), s.Align(s.Center), s.Gap(10))
							}
							return s.Of(base, s.Padding(44, 24), s.Align(s.Center), s.Gap(10))
						})).
						Children(func() {
							if len(unsupported) > 0 {
								mui.Text("未检测到兼容的 Photoshop").Style(StTitle)
								mui.Text(fmt.Sprintf("仅支持 Photoshop 2026 (27.0) 及以上，已忽略 %d 个旧版本", len(unsupported))).Style(StMuted)
							} else {
								mui.Text("未检测到 Photoshop").Style(StTitle)
								if runtime.GOOS == "darwin" {
									mui.Text("支持 Photoshop 2026 (27.0)+ · 拖入安装目录或 .app 应用").Style(StMuted)
								} else {
									mui.Text("支持 Photoshop 2026 (27.0)+ · 拖入安装目录、便携版或快捷方式 (.lnk)").Style(StMuted)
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
					a.attachCoachmark(c, 1, emptyZone, emptyZone, mui.Placement{
						Side: mui.SideBottom, Align: s.Center, Offset: 12, EdgeMargin: 12,
					})
					return
				}

				targetIdx := 0

				var targetCard, targetCheck mui.Element
				mui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
					for idx := range list {
						cardEl, checkEl := a.renderPSCard(c, list[idx], idx == targetIdx)
						if idx == targetIdx {
							targetCard = cardEl
							targetCheck = checkEl
						}
					}
				})
				if targetCard.Valid() {
					a.attachCoachmark(c, 1, targetCard, targetCheck, mui.Placement{
						Side: mui.SideBottom, Align: s.Start, Offset: 12, EdgeMargin: 12,
					})
				}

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
	footerEl := mui.Row().Style(StModuleFooter)
	footerEl.Children(func() {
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
					mui.Text(fmt.Sprintf("已选 %d 项 · 将请求管理员授权", n)).Style(StMeta)
				} else {
					mui.Text(fmt.Sprintf("已选 %d 项", n)).Style(StMeta)
				}
			case sum.AllCompatibleUpToDate():
				mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
					renderDot(ColSuccess)
					mui.Text("已全部安装最新版本 · 右键卡片可重装").Style(StMeta)
				})
			case sum.PendingCount > 0:
				mui.Text("勾选需要安装或更新的版本").Style(StMeta)
			case sum.TotalCount == 0 && unsupportedCount > 0:
				mui.Text("仅支持 Photoshop 2026 (27.0) 及以上").Style(StMeta)
			case sum.TotalCount == 0:
				mui.Text("添加或拖入 Photoshop 2026 (27.0)+ 目录").Style(StMeta)
			default:
				mui.Text("仅支持 Photoshop 2026 (27.0) 及以上").Style(StMeta)
			}
		})

		mui.Dynamic(func() {
			sum := a.selectedPSStats()
			if sum.SelectedActionCount() == 0 {
				a.attachCoachmark(c, 2, footerEl, footerEl, mui.Placement{
					Side: mui.SideTop, Align: s.End, Offset: 12, EdgeMargin: 12,
				})
				return
			}

			installWrap := mui.Box().
				Style(s.Dynamic(func() s.Attr {
					if a.coachmarkStepActive(2) {
						return StCoachBtnWrapActive
					}
					return StCoachBtnWrap
				})).
				Children(func() {
					mui.PrimaryButton(func() string {
						return psPrimaryButtonLabel(a.selectedPSStats(), a.PsBusy.Get())
					}).Style(StBtnPrimary).
						Disabled(a.PsBusy).
						OnClick(func() { a.runPSInstall(c) })
				})
			a.attachCoachmark(c, 2, installWrap, installWrap, mui.Placement{
				Side: mui.SideTop, Align: s.End, Offset: 14, EdgeMargin: 12,
			})
		})
	})
}

func (a *App) renderPSCard(c *mui.Context, inst psdetect.PSInstance, isCoachTarget bool) (mui.Element, mui.Element) {
	needsAction := psNeedsInstallOrUpdate(inst)
	outdated := isPSPluginOutdated(inst)
	installed := isPSPluginInstalled(inst)
	upToDate := isPSPluginUpToDate(inst)
	isSelected := inst.Selected && needsAction

	cardStyle := StCard
	if isSelected {
		cardStyle = StCardSelected
	}

	var checkEl mui.Element
	cardEl := mui.Row().Style(s.Dynamic(func() s.Attr {
		base := s.Of(cardStyle, s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12))
		if isCoachTarget && a.coachmarkStepActive(1) {
			return s.Of(base, StCoachCardHighlight)
		}
		return base
	}))

	cardEl.PopoverMenu(func(m *mui.Menu) {
		a.buildPSCardContextMenu(c, m, inst)
	})

	cardEl.Children(func() {
		mui.Row().Style(s.Align(s.Center), s.Gap(12), s.Grow(1), s.Width(0)).Children(func() {
			if upToDate {
				doneMark := mui.Box().
					Style(s.Width(16), s.Height(16), s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true)).
					Tooltip("已是最新版本，右键卡片可重装").
					Children(func() {
						if svgCheckCircle != nil {
							mui.Image(svgCheckCircle).Style(s.Width(16), s.Height(16))
						}
					})
				checkEl = doneMark
			} else {
				checkedSig := mui.NewSignal(isSelected)
				cb := mui.Checkbox(checkedSig, "").Disabled(!needsAction)
				cb.OnChange(func() {
					a.setPSSelected(inst.ID, checkedSig.Peek())
				})
				checkEl = cb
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
					if outdated {
						renderStatusInline(ColBrand, fmt.Sprintf("已装 v%s · 可更新至 v%s", inst.InstalledVersion, AppVersion))
						if inst.Running {
							renderStatusInline(ColWarning, "运行中")
						}
					} else if installed {
						renderStatusInline(ColSuccess, "已装 v"+inst.InstalledVersion)
						if inst.Running {
							renderStatusInline(ColWarning, "运行中")
						}
					} else if inst.Running {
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
					OnClick(func() { a.runPSDeploy(c, []psdetect.PSInstance{inst}, psDeployUpdate) })
				mui.Button("卸载").Style(StBtnCardDangerSecondary).
					Disabled(a.PsBusy).
					OnClick(func() { a.openUninstallConfirm(inst) })
			case installed:
				mui.Button("卸载").Style(StBtnCardDangerSecondary).
					Disabled(a.PsBusy).
					OnClick(func() { a.openUninstallConfirm(inst) })
			default:
				mui.Button("安装").Style(StBtnCardSecondary).
					Disabled(a.PsBusy).
					OnClick(func() { a.runPSDeploy(c, []psdetect.PSInstance{inst}, psDeployInstall) })
			}
		})
	})
	return cardEl, checkEl
}

func (a *App) buildPSCardContextMenu(c *mui.Context, m *mui.Menu, inst psdetect.PSInstance) {
	styleContextMenu(m)

	busy := a.PsBusy.Get()
	installed := isPSPluginInstalled(inst)
	outdated := isPSPluginOutdated(inst)

	switch {
	case outdated:
		m.Item("更新插件").Disabled(busy).OnClick(func() {
			a.runPSDeploy(c, []psdetect.PSInstance{inst}, psDeployUpdate)
		})
		m.Item("重新安装").Disabled(busy).OnClick(func() {
			a.runPSDeploy(c, []psdetect.PSInstance{inst}, psDeployReinstall)
		})
		m.Separator()
		m.Item("打开安装目录").OnClick(func() { a.openPSFolder(c, inst.InstallDir) })
		m.Separator()
		m.Item("卸载插件").Danger().Disabled(busy).OnClick(func() {
			a.openUninstallConfirm(inst)
		})
	case installed:
		m.Item("重新安装").Disabled(busy).OnClick(func() {
			a.runPSDeploy(c, []psdetect.PSInstance{inst}, psDeployReinstall)
		})
		m.Item("打开安装目录").OnClick(func() { a.openPSFolder(c, inst.InstallDir) })
		m.Separator()
		m.Item("卸载插件").Danger().Disabled(busy).OnClick(func() {
			a.openUninstallConfirm(inst)
		})
	default:
		m.Item("安装插件").Disabled(busy).OnClick(func() {
			a.runPSDeploy(c, []psdetect.PSInstance{inst}, psDeployInstall)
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
					mui.Text("卸载后需重启 Photoshop 生效。").Style(s.FontSize(11), s.TextColor(ColWarningText))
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
		if list[i].ID == id && psNeedsInstallOrUpdate(list[i]) {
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
		if !psNeedsInstallOrUpdate(inst) {
			continue
		}
		sum.PendingCount++
		if !inst.Selected {
			continue
		}
		if inst.NeedsAdmin {
			sum.NeedsAdmin = true
		}
		if isPSPluginOutdated(inst) {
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
// satisfies the Photoshop 2026 (27.0)+ requirement before entering UI state or prefs.
func validateManualPS(inst psdetect.PSInstance) (manualPSRejectKind, string) {
	if inst.VersionUnknown() {
		return manualPSRejectUnknownVersion, "无法识别该目录的 Photoshop 版本，请确认其为 Photoshop 2026 (27.0) 及以上"
	}
	if !inst.Compatible {
		name := strings.TrimSpace(inst.Name)
		if name == "" {
			name = "该 Photoshop"
		}
		if ver := strings.TrimSpace(inst.Version); ver != "" {
			return manualPSRejectUnsupported, fmt.Sprintf("不支持 %s（%s），需 Photoshop 2026 (27.0) 及以上", name, ver)
		}
		return manualPSRejectUnsupported, fmt.Sprintf("不支持 %s，需 Photoshop 2026 (27.0) 及以上", name)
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

func (a *App) runPSInstall(c *mui.Context) {
	var targets []psdetect.PSInstance
	hasInstall, hasUpdate := false, false
	for _, inst := range a.PsInstances.Peek() {
		if inst.Compatible && inst.Selected && psNeedsInstallOrUpdate(inst) {
			targets = append(targets, inst)
			if isPSPluginOutdated(inst) {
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
	a.runPSDeploy(c, targets, mode)
}

func (a *App) runPSDeploy(c *mui.Context, targets []psdetect.PSInstance, mode psDeployMode) {
	if a.PsBusy.Peek() || len(targets) == 0 {
		return
	}
	env := a.PsPreflight.Peek()
	var plan psdeploy.OpPlan
	requireAdmin := false
	preAnyRunning := false
	affectedDirs := make(map[string]bool, len(targets))
	for _, inst := range targets {
		if !inst.Compatible {
			continue
		}
		plan.Actions = append(plan.Actions, psdeploy.OpAction{
			Kind:       "install",
			PluginsDir: inst.PluginsDir,
		})
		if inst.NeedsAdmin {
			requireAdmin = true
		}
		if inst.Running {
			preAnyRunning = true
		}
		if key := normalizePSPathKey(inst.InstallDir); key != "" {
			affectedDirs[key] = true
		}
	}
	if len(plan.Actions) == 0 {
		return
	}
	if env.CcxConflictDetected && a.CleanCcx.Peek() && env.CcxPluginInfoPath != "" {
		plan.Actions = append(plan.Actions, psdeploy.OpAction{
			Kind:    "clean_ccx",
			CcxPath: env.CcxPluginInfoPath,
		})
	}

	payload := a.resolvePluginPayload()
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

	go func() {
		_, err := execFn(plan, payload, requireAdmin)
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
				return
			}
			a.RefreshPS()
			anyRunning := preAnyRunning
			for _, inst := range a.PsInstances.Peek() {
				if affectedDirs[normalizePSPathKey(inst.InstallDir)] && inst.Running {
					anyRunning = true
					break
				}
			}
			notice := BuildRestartNotice(true, anyRunning, false, false)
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
		})
	}()
}

func (a *App) runPSUninstall(c *mui.Context, target psdetect.PSInstance) {
	if a.PsBusy.Peek() || strings.TrimSpace(target.PluginsDir) == "" {
		return
	}
	plan := psdeploy.OpPlan{
		Actions: []psdeploy.OpAction{{Kind: "uninstall", PluginsDir: target.PluginsDir}},
	}
	a.PsBusy.Set(true)
	a.PsInstallDone.Set(false)
	a.PsRestartNotice.Set("")
	a.PsStatusMessage.Set("正在卸载…")

	execFn := a.executePSPlan
	if execFn == nil {
		execFn = psdeploy.ExecutePlanWithElevation
	}

	go func() {
		_, err := execFn(plan, psdeploy.PayloadSource{}, target.NeedsAdmin)
		c.Post(func() {
			a.PsBusy.Set(false)
			if err != nil {
				a.PsStatusMessage.Set("卸载失败：" + err.Error())
				c.Toast("卸载失败")
				return
			}
			a.RefreshPS()
			a.PsStatusMessage.Set("")
			if target.Running {
				c.Toast("已卸载，请重启 Photoshop 生效")
			} else {
				c.Toast("已卸载")
			}
		})
	}()
}

func (a *App) resolvePluginPayload() psdeploy.PayloadSource {
	if a.DevCfg.Enabled && a.DevCfg.PluginDistDir != "" {
		return psdeploy.PayloadSource{DistDir: a.DevCfg.PluginDistDir}
	}
	return a.Payload
}
