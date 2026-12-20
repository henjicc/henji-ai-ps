package ui

import (
	"fmt"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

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
					a.RefreshPS()
					c.Toast("已重新扫描")
				})
		})
	})

	// 2. Scrollable workspace (with Step 1 floating coachmark attached to active PS target)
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

			mui.Show(func() bool { return a.PsInstallDone.Get() && len(a.PsInstances.Get()) > 0 }, func() {
				mui.Row().Style(StNoticeSubtle, s.BorderColor(s.RGBA(67, 185, 107, 0.35)), s.Align(s.Center)).Children(func() {
					renderStatusInline(ColSuccess, "安装完成，重启 Photoshop → 增效工具 → 痕迹AI")
				})
			})

			mui.Dynamic(func() {
				list := a.PsInstances.Get()
				if len(list) == 0 {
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
							mui.Text("未检测到 Photoshop").Style(StTitle)
							mui.Text("拖入安装目录、便携版或桌面快捷方式 (.lnk)").Style(StMuted)
							mui.Row().Style(s.Gap(8), s.Padding(6, 0, 0, 0)).Children(func() {
								mui.PrimaryButton("选择目录").Style(StBtnPrimary).OnClick(func() { a.browseForPSDir(c) })
								mui.Button("重新扫描").Style(StBtnPillSecondary).OnClick(func() { a.RefreshPS() })
							})
						})
					a.attachCoachmark(c, 1, emptyZone, emptyZone, mui.Placement{
						Side: mui.SideBottom, Align: s.Center, Offset: 12, EdgeMargin: 12,
					})
					return
				}

				targetIdx := 0
				for idx := range list {
					if list[idx].Compatible {
						targetIdx = idx
						break
					}
				}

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
						mui.Text("拖入绿色版 / 便携版目录或桌面快捷方式 (.lnk)").Style(StMeta)
					})
			})
		})
	})

	// 3. Calm single-CTA footer
	mui.Row().Style(StModuleFooter).Children(func() {
		mui.Text(func() string {
			if msg := a.PsStatusMessage.Get(); msg != "" {
				return msg
			}
			cnt, admin := a.selectedPSStats()
			if cnt == 0 {
				return "勾选兼容版本（Photoshop 26.0+）"
			}
			if admin {
				return fmt.Sprintf("已选 %d 项 · 将请求管理员授权", cnt)
			}
			return fmt.Sprintf("已选 %d 项", cnt)
		}).Style(StMeta)

		installWrap := mui.Box().
			Style(s.Dynamic(func() s.Attr {
				if a.coachmarkStepActive(2) {
					return StCoachBtnWrapActive
				}
				return StCoachBtnWrap
			})).
			Children(func() {
				mui.PrimaryButton(func() string {
					if a.PsBusy.Get() {
						return "安装中…"
					}
					cnt, _ := a.selectedPSStats()
					if cnt == 0 {
						return "一键安装"
					}
					return fmt.Sprintf("一键安装 (%d)", cnt)
				}).Style(StBtnPrimary).
					Disabled(func() bool {
						cnt, _ := a.selectedPSStats()
						return a.PsBusy.Get() || cnt == 0
					}).
					OnClick(func() { a.runPSInstall(c) })
			})
		a.attachCoachmark(c, 2, installWrap, installWrap, mui.Placement{
			Side: mui.SideTop, Align: s.End, Offset: 14, EdgeMargin: 12,
		})
	})
}

func (a *App) renderPSCard(c *mui.Context, inst psdetect.PSInstance, isCoachTarget bool) (mui.Element, mui.Element) {
	checkedSig := mui.NewSignal(inst.Selected)

	cardStyle := StCard
	if !inst.Compatible {
		cardStyle = StCardDisabled
	} else if inst.Selected {
		cardStyle = StCardSelected
	}

	var checkEl mui.Element
	cardEl := mui.Row().Style(s.Dynamic(func() s.Attr {
		base := s.Of(cardStyle, s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12))
		if isCoachTarget && a.coachmarkStepActive(1) {
			return s.Of(base, StCoachCardHighlight)
		}
		return base
	})).Children(func() {
		mui.Row().Style(s.Align(s.Center), s.Gap(12), s.Grow(1), s.Width(0)).Children(func() {
			cb := mui.Checkbox(checkedSig, "").Disabled(!inst.Compatible)
			cb.OnChange(func() {
				a.setPSSelected(inst.ID, checkedSig.Peek())
			})
			checkEl = cb

			if svgPSTile != nil {
				mui.Image(svgPSTile).Style(s.Width(30), s.Height(30))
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
					if !inst.Compatible {
						renderStatusInline(ColDanger, "需 ≥ 26.0")
					} else if inst.InstalledVersion != "" {
						renderStatusInline(ColSuccess, "已装 v"+inst.InstalledVersion)
					} else if inst.Running {
						renderStatusInline(ColWarning, "运行中")
					}
				})
				mui.Text(inst.InstallDir).Style(StPath).TooltipTruncated()
			})
		})

		if inst.InstalledVersion != "" {
			mui.Button("卸载").Style(StBtnDangerGhost).
				Tooltip("仅移除插件文件，保留 API Key 与配置").
				Disabled(a.PsBusy).
				OnClick(func() {
					a.UninstallTarget.Set(inst)
					a.UninstallOpen.Set(true)
				})
		}
	})
	return cardEl, checkEl
}

func (a *App) renderUninstallDialog(c *mui.Context) {
	mui.Dialog(a.UninstallOpen, func(panel mui.Element) {
		panel.Style(s.Width(360), s.Padding(18), s.Gap(12), s.Background(ColCard), s.BorderWidth(1), s.BorderColor(ColBorderStrong), s.Radius(8))
		mui.Text("确认卸载插件？").Style(StTitle)
		mui.Text(func() string {
			t := a.UninstallTarget.Get()
			return fmt.Sprintf("将从「%s」移除痕迹 AI 插件文件，保留 API Key 与配置。", t.Name)
		}).Style(StMuted)
		mui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Gap(8), s.Padding(4, 0, 0, 0)).Children(func() {
			mui.Button("取消").Style(StBtnPillSecondary).OnClick(func() { a.UninstallOpen.Set(false) })
			mui.Button("卸载").Style(StBtnDangerSolid).OnClick(func() {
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
		if list[i].ID == id && list[i].Compatible {
			list[i].Selected = selected
		}
	}
	a.PsInstances.Set(list)
	a.PsStatusMessage.Set("")
}

func (a *App) selectedPSStats() (count int, needsAdmin bool) {
	for _, inst := range a.PsInstances.Get() {
		if inst.Compatible && inst.Selected {
			count++
			if inst.NeedsAdmin {
				needsAdmin = true
			}
		}
	}
	return count, needsAdmin
}

func (a *App) browseForPSDir(c *mui.Context) {
	go func() {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
			Parent:    a.Win,
			Title:     "选择 Photoshop 安装目录或便携版目录",
			Directory: true,
		})
		if err != nil || len(paths) == 0 {
			return
		}
		inst, err := psdetect.AddFromPath(paths[0])
		c.Post(func() {
			if err != nil {
				a.PsStatusMessage.Set("添加失败：" + err.Error())
				c.Toast("未找到有效 Photoshop.exe")
				return
			}
			a.upsertPSInstance(inst)
			a.PsStatusMessage.Set("")
			c.Toast("已添加 " + inst.Name)
		})
	}()
}

func (a *App) runPSInstall(c *mui.Context) {
	list := a.PsInstances.Peek()
	env := a.PsPreflight.Peek()
	var plan psdeploy.OpPlan
	requireAdmin := false
	for _, inst := range list {
		if inst.Compatible && inst.Selected {
			plan.Actions = append(plan.Actions, psdeploy.OpAction{
				Kind:       "install",
				PluginsDir: inst.PluginsDir,
			})
			if inst.NeedsAdmin {
				requireAdmin = true
			}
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
	a.PsStatusMessage.Set("正在安装…")

	go func() {
		_, err := psdeploy.ExecutePlanWithElevation(plan, payload, requireAdmin)
		c.Post(func() {
			a.PsBusy.Set(false)
			if err != nil {
				a.PsStatusMessage.Set("安装失败：" + err.Error())
				c.Toast("安装失败")
				return
			}
			a.RefreshPS()
			a.PsInstallDone.Set(true)
			a.PsStatusMessage.Set("")
			c.Toast("安装成功")
		})
	}()
}

func (a *App) runPSUninstall(c *mui.Context, target psdetect.PSInstance) {
	plan := psdeploy.OpPlan{
		Actions: []psdeploy.OpAction{{Kind: "uninstall", PluginsDir: target.PluginsDir}},
	}
	a.PsBusy.Set(true)
	a.PsInstallDone.Set(false)
	a.PsStatusMessage.Set("正在卸载…")
	go func() {
		_, err := psdeploy.ExecutePlanWithElevation(plan, psdeploy.PayloadSource{}, target.NeedsAdmin)
		c.Post(func() {
			a.PsBusy.Set(false)
			if err != nil {
				a.PsStatusMessage.Set("卸载失败：" + err.Error())
				return
			}
			a.RefreshPS()
			a.PsStatusMessage.Set("")
			c.Toast("已卸载")
		})
	}()
}

func (a *App) resolvePluginPayload() psdeploy.PayloadSource {
	if a.DevCfg.Enabled && a.DevCfg.PluginDistDir != "" {
		return psdeploy.PayloadSource{DistDir: a.DevCfg.PluginDistDir}
	}
	return a.Payload
}
