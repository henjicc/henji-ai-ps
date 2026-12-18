package ui

import (
	"fmt"
	"path/filepath"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

func (a *App) renderPSModule(c *mui.Context) {
	// 1. Standardized Module Header
	mui.Row().Style(StModuleHeader).Children(func() {
		mui.Column().Style(s.Gap(2), s.Grow(1), s.Width(0)).Children(func() {
			mui.Text("Photoshop 插件安装").Style(StTitle)
			mui.Text("支持正版、绿色版与便携版（需 Photoshop 26.0+）；纯云端 API 用户只装此步即可").Style(StMeta)
		})
		mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
			mui.Button("+ 添加目录").Style(StBtnSecondary).
				Disabled(a.PsBusy).
				OnClick(func() { a.browseForPSDir(c) })
			mui.Button("重新扫描").Style(StBtnSecondary).
				Disabled(a.PsBusy).
				OnClick(func() {
					a.RefreshPS()
					c.Toast("已重新扫描本机 Photoshop")
				})
		})
	})

	// 2. Scrollable Workspace Body
	mui.ScrollView().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
		mui.Column().Style(StBodyPad).Children(func() {
			// Preflight warnings (only shown when actionable!)
			mui.Dynamic(func() {
				env := a.PsPreflight.Get()
				if !env.WebView2Available {
					mui.Row().Style(StNoticeDanger, s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						mui.Text("未检测到 Microsoft Edge WebView2 运行库，插件面板可能无法显示。").Style(s.FontSize(12), s.TextColor(ColDangerText))
						mui.Button("官方下载").Style(StBtnSecondary).OnClick(func() {
							c.OpenURL("https://developer.microsoft.com/microsoft-edge/webview2/")
						})
					})
				}
				if env.CcxConflictDetected {
					mui.Row().Style(StNoticeWarn, s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						mui.Checkbox(a.CleanCcx, "检测到 Creative Cloud (.ccx) 旧版记录，安装时自动移除避免菜单重复")
						mui.Text("推荐").Style(StPillWarn)
					})
				}
			})

			// Completion Banner
			mui.Show(a.PsInstallDone, func() {
				mui.Column().Style(StNoticeSuccess).Children(func() {
					mui.Text("痕迹 AI（Photoshop 版）v" + AppVersion + " 安装完成").Style(s.FontSize(13), s.FontWeight(s.Semibold), s.TextColor(ColSuccess))
					mui.Text("打开或重启 Photoshop → 顶部菜单「增效工具」→「痕迹AI」即可使用（已有 API Key 与设置已保留）。").Style(StMuted)
				})
			})

			// Status Feedback Line
			mui.Dynamic(func() {
				msg := a.PsStatusMessage.Get()
				if msg == "" {
					return
				}
				mui.Row().Style(StSubCard, s.Align(s.Center)).Children(func() {
					mui.Text(msg).Style(StMuted)
				})
			})

			// Instance List OR Empty Drop Guide
			mui.Dynamic(func() {
				list := a.PsInstances.Get()
				if len(list) == 0 {
					mui.Column().
						Style(s.Dynamic(func() s.Attr {
							if a.DropHot.Get() {
								return s.Of(StDropZoneHot, s.Padding(28, 20), s.Align(s.Center), s.Gap(10))
							}
							return s.Of(StDropZone, s.Padding(28, 20), s.Align(s.Center), s.Gap(10))
						})).
						Children(func() {
							mui.Text("未自动检测到本机 Photoshop").Style(StTitle)
							mui.Text("如果使用绿色版、便携版或自定义安装目录，直接将桌面快捷方式 (.lnk)、PhotoshopPortable.exe 或安装目录拖入窗口。").Style(StMuted)
							mui.Row().Style(s.Gap(8), s.Padding(4, 0, 0, 0)).Children(func() {
								mui.PrimaryButton("选择 Photoshop 目录").Style(StBtnPrimary).OnClick(func() { a.browseForPSDir(c) })
								mui.Button("扫描运行中进程").Style(StBtnPillSecondary).OnClick(func() { a.RefreshPS() })
							})
						})
					return
				}

				mui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
					for idx := range list {
						inst := list[idx]
						a.renderPSCard(c, inst)
					}
				})

				// Clean 1-line drag-drop footer strip inside workspace
				mui.Row().
					Style(s.Dynamic(func() s.Attr {
						if a.DropHot.Get() {
							return s.Of(StDropZoneHot, s.Align(s.Center), s.Justify(s.SpaceBetween))
						}
						return s.Of(StDropZone, s.Align(s.Center), s.Justify(s.SpaceBetween))
					})).
					Children(func() {
						mui.Text("未列出你的绿色版 / 便携版？直接拖入桌面 PS 快捷方式 (.lnk)、启动器或目录到此窗口").Style(StMeta)
						mui.Text("支持便携壳自动解析").Style(s.FontSize(11), s.TextColor(ColLink))
					})
			})
		})
	})

	// 3. Standardized Action Footer
	mui.Row().Style(StModuleFooter).Children(func() {
		mui.Text(func() string {
			cnt, admin := a.selectedPSStats()
			if cnt == 0 {
				return "请勾选至少一个兼容版本的 Photoshop（≥ 26.0）"
			}
			if admin {
				return fmt.Sprintf("已选 %d 个目标 · 写入系统目录时将按需请求管理员授权", cnt)
			}
			return fmt.Sprintf("已选 %d 个目标 · 用户可写目录，免管理员提权", cnt)
		}).Style(StMeta)

		mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
			mui.Button("下一步：ComfyUI").Style(StBtnPillSecondary).
				Disabled(a.PsBusy).
				OnClick(func() { a.ActiveTab.Set("comfy") })
			mui.PrimaryButton(func() string {
				if a.PsBusy.Get() {
					return "安装中…"
				}
				cnt, _ := a.selectedPSStats()
				if cnt == 0 {
					return "一键安装"
				}
				return fmt.Sprintf("一键安装（%d）", cnt)
			}).Style(StBtnPrimary).
				Disabled(func() bool {
					cnt, _ := a.selectedPSStats()
					return a.PsBusy.Get() || cnt == 0
				}).
				OnClick(func() { a.runPSInstall(c) })
		})
	})
}

func (a *App) renderPSCard(c *mui.Context, inst psdetect.PSInstance) {
	checkedSig := mui.NewSignal(inst.Selected)

	cardStyle := StCard
	if !inst.Compatible {
		cardStyle = StCardDisabled
	} else if inst.Selected {
		cardStyle = StCardSelected
	}

	mui.Row().Style(cardStyle, s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12)).Children(func() {
		// Left: Checkbox + Ps badge + 2-line standardized info
		mui.Row().Style(s.Align(s.Center), s.Gap(10), s.Grow(1), s.Width(0)).Children(func() {
			cb := mui.Checkbox(checkedSig, "").Disabled(!inst.Compatible)
			cb.OnChange(func() {
				a.setPSSelected(inst.ID, checkedSig.Peek())
			})

			mui.Box().Style(
				s.Width(28), s.Height(28), s.Radius(4),
				s.Background(ColPsTile), s.BorderWidth(1), s.BorderColor(s.RGBA(49, 168, 255, 0.32)),
				s.Align(s.Center), s.Justify(s.Center),
			).Children(func() {
				mui.Text("Ps").Style(s.FontSize(12), s.FontWeight(s.Bold), s.TextColor(ColPsText))
			})

			mui.Column().Style(s.Gap(3), s.Grow(1), s.Width(0)).Children(func() {
				// Line 1: Clean Title + Version + at most 2 high-signal badges
				mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
					mui.Text(inst.Name).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText))
					if inst.Version != "" {
						mui.Text(inst.Version).Style(StPillNeutral)
					}
					if inst.Kind != "系统安装" && inst.Kind != "" {
						kindLabel := inst.Kind
						if kindLabel == "便携版 (PortableApps)" {
							kindLabel = "便携版"
						}
						mui.Text(kindLabel).Style(StPillInfo)
					}
					if !inst.Compatible {
						mui.Text("版本过低 · 需 ≥ 26.0").Style(StPillDanger)
					} else if inst.InstalledVersion != "" {
						mui.Text("已装 v" + inst.InstalledVersion).Style(StPillSuccess)
					}
					if inst.Running {
						mui.Text("运行中").Style(StPillWarn)
					}
				})
				// Line 2: Clean truncated path
				mui.Text(inst.InstallDir).Style(StPath)
			})
		})

		// Right: Single crisp contextual action / indicator
		mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
			if inst.InstalledVersion != "" {
				mui.Button("卸载").Style(StBtnDangerGhost).
					Disabled(a.PsBusy).
					OnClick(func() {
						a.UninstallTarget.Set(inst)
						a.UninstallOpen.Set(true)
					})
			} else if inst.Compatible {
				if inst.NeedsAdmin {
					mui.Text("需管理员").Style(StMeta)
				} else {
					mui.Text("免提权").Style(StMeta)
				}
			}
		})
	})
}

func (a *App) renderUninstallDialog(c *mui.Context) {
	mui.Dialog(a.UninstallOpen, func(panel mui.Element) {
		panel.Style(s.Width(380), s.Padding(18), s.Gap(12), s.Background(ColCard), s.BorderWidth(1), s.BorderColor(ColBorderStrong), s.Radius(8))
		mui.Text("确认卸载痕迹 AI（Photoshop 版）？").Style(StTitle)
		mui.Text(func() string {
			t := a.UninstallTarget.Get()
			return fmt.Sprintf("将从「%s」移除插件程序文件，不会清除已保存的 API Key 与工作流配置。", t.Name)
		}).Style(StMuted)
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
		if list[i].ID == id && list[i].Compatible {
			list[i].Selected = selected
		}
	}
	a.PsInstances.Set(list)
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
			a.PsStatusMessage.Set("已添加：" + inst.Name + " (" + filepath.Clean(inst.InstallDir) + ")")
			c.Toast("已识别 " + inst.Name + " " + inst.Version)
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
	a.PsStatusMessage.Set("正在写入 Plug-ins/henji-ai-ps…")

	go func() {
		_, err := psdeploy.ExecutePlanWithElevation(plan, payload, requireAdmin)
		c.Post(func() {
			a.PsBusy.Set(false)
			if err != nil {
				a.PsStatusMessage.Set("安装失败：" + err.Error())
				c.Toast("安装失败，请查看提示")
				return
			}
			a.RefreshPS()
			a.PsInstallDone.Set(true)
			a.PsStatusMessage.Set("")
			c.Toast("痕迹 AI（Photoshop 版）安装成功")
		})
	}()
}

func (a *App) runPSUninstall(c *mui.Context, target psdetect.PSInstance) {
	plan := psdeploy.OpPlan{
		Actions: []psdeploy.OpAction{{Kind: "uninstall", PluginsDir: target.PluginsDir}},
	}
	a.PsBusy.Set(true)
	a.PsStatusMessage.Set("正在卸载 " + target.Name + " 中的插件…")
	go func() {
		_, err := psdeploy.ExecutePlanWithElevation(plan, psdeploy.PayloadSource{}, target.NeedsAdmin)
		c.Post(func() {
			a.PsBusy.Set(false)
			if err != nil {
				a.PsStatusMessage.Set("卸载失败：" + err.Error())
				return
			}
			a.RefreshPS()
			a.PsStatusMessage.Set("已从 " + target.Name + " 移除痕迹 AI")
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
