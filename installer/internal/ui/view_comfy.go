package ui

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfyext"
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
	"github.com/henjicc/henji-ai-ps/installer/internal/userprefs"
)

func (a *App) renderComfyModule(c *mui.Context) {
	mui.Row().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
		// Left quiet navigation rail (226px): Connection + Curated Workflows + Guide
		mui.Column().Style(
			s.Width(LeftRailW),
			s.Height(s.Fill),
			s.Background(ColCanvas),
			s.BorderWidth(0, 1, 0, 0),
			s.BorderColor(ColDivider),
			s.NoShrink(true),
		).Children(func() {
			mui.ScrollView().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
				mui.Column().Style(s.Width(s.Fill), s.Padding(14, 10, 12, 10), s.Gap(2)).Children(func() {
					renderRailSectionLabel("连接", nil)

					isConnectFn := func() bool {
						return a.ActiveTab.Get() != "models" && !strings.HasPrefix(a.ComfySection.Get(), "wf:")
					}
					mui.ButtonBase().Key("comfy-rail-connect").Label("连接与环境").
						Style(s.Dynamic(func() s.Attr {
							base := StRailItemBase
							if isConnectFn() {
								base = StRailItemActive
							}
							return s.Of(base, s.Padding(9, 10), s.Align(s.Center), s.Gap(10))
						})).
						OnClick(func() {
							a.ComfySection.Set("connect")
							if a.ActiveTab.Peek() == "models" {
								a.ActiveTab.Set("comfy")
							}
						}).
						Children(func() {
							mui.Box().Style(
								s.Width(28), s.Height(28), s.Radius(7),
								s.Background(ColComfyTint),
								s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true),
							).Children(func() {
								mui.Icon(svgComfy).Style(s.Width(16), s.Height(16), s.TextColor(ColComfyYellow))
							})
							mui.Column().Style(s.Grow(1), s.Width(0), s.Gap(2)).Children(func() {
								mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6)).Children(func() {
									mui.Text("连接与环境").Style(s.FontSize(12), s.FontWeight(s.Medium), s.NoWrap(true), s.TextColor(func() s.Color {
										if isConnectFn() {
											return ColText
										}
										return ColTextMuted
									}))
									mui.Dynamic(func() {
										inst := a.ComfyInstance.Get()
										switch {
										case inst != nil && inst.BridgeAvailable:
											renderDot(ColSuccess)
										case inst != nil && inst.Running:
											renderDot(ColWarning)
										case inst != nil:
											mui.Box().Style(s.Width(6), s.Height(6), s.Radius(3), s.Background(s.RGBA(255, 255, 255, 0.2)))
										default:
											renderDot(ColWarning)
										}
									})
								})
								mui.Text(func() string {
									inst := a.ComfyInstance.Get()
									if inst == nil {
										return "未连接"
									}
									if inst.Running {
										if ep := strings.TrimSpace(inst.Endpoint); ep != "" {
											if idx := strings.LastIndex(ep, ":"); idx > 6 {
												return "运行中 · :" + strings.TrimRight(ep[idx+1:], "/")
											}
										}
										return "运行中"
									}
									return "未运行"
								}).Style(StMeta, s.NoWrap(true))
							})
						})

					mui.Box().Style(s.Height(10))
					renderRailSectionLabel("工作流", nil)

					// Mount workflows statically so switching never unmounts/remounts rail items!
					for _, wf := range a.ManifestData.Workflows {
						item := wf
						isWfActive := func() bool {
							tab := a.ActiveTab.Get()
							sec := a.ComfySection.Get()
							return (tab == "models" && item.ID == a.SelectedWfID.Get()) || sec == "wf:"+item.ID
						}
						rowEl := mui.Column().Key("comfy-rail-wf-"+item.ID).
							Style(s.Dynamic(func() s.Attr {
								base := StRailItemBase
								if isWfActive() {
									base = StRailItemActive
								}
								return s.Of(base, s.Padding(8, 10), s.Gap(3))
							})).
							OnClick(func() {
								a.SelectWorkflow(item.ID)
								a.ComfySection.Set("wf:" + item.ID)
								if a.ActiveTab.Peek() == "models" {
									a.ActiveTab.Set("comfy")
								}
							})
						rowEl.PopoverMenu(func(m *mui.Menu) {
							a.buildWorkflowContextMenu(c, m, item)
						})
						rowEl.Children(func() {
							mui.Text(item.Name).
								Style(s.FontSize(12), s.FontWeight(s.Medium), s.NoWrap(true), s.TextColor(func() s.Color {
									if isWfActive() {
										return ColText
									}
									return ColTextMuted
								})).
								TooltipTruncated()

							mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6)).Children(func() {
								subMeta := fmt.Sprintf("%dG", item.MinVramGB)
								if len(item.Tags) > 0 {
									subMeta = fmt.Sprintf("%s · %dG", item.Tags[0], item.MinVramGB)
								}
								mui.Text(subMeta).Style(StMeta)
								mui.Dynamic(func() {
									a.renderWorkflowListStatus(item, a.ComfyInstance.Get(), a.PublishedWfs.Get()[item.ID], a.WorkflowReadiness.Get()[item.ID])
								})
							})
							mui.Dynamic(func() {
								inst := a.ComfyInstance.Get()
								if inst == nil || !isComfyVersionOutdated(inst.Version, item.MinComfyVersion) {
									return
								}
								tip := formatComfyVersionUpdateTip(inst.Version, item.MinComfyVersion)
								mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Padding(2, 0, 0, 0)).Children(func() {
									mui.Text("需更新 ComfyUI").Style(
										s.Padding(1, 6), s.Radius(4), s.FontSize(10), s.FontWeight(s.Medium),
										s.Background(s.RGBA(242, 187, 85, 0.16)),
										s.TextColor(ColWarningText),
										s.NoWrap(true),
									).Tooltip(tip)
								})
							})
						})
					}
				})
			})

			// Bottom pinned rail action: Workflow Guide
			mui.Row().Style(
				s.Width(s.Fill),
				s.Padding(10),
				s.BorderWidth(1, 0, 0, 0),
				s.BorderColor(ColDivider),
			).Children(func() {
				mui.ButtonBase().Label("工作流指南").
					Tooltip("如何让自定义工作流在 Photoshop 中使用").
					Style(
						s.Width(s.Fill), s.Height(30), s.Radius(8),
						s.Align(s.Center), s.Justify(s.Center), s.Gap(6),
						s.Background(s.Transparent), s.TextColor(ColTextMuted),
						s.FontSize(11), s.FontWeight(s.Medium),
						s.Cursor(s.CursorPointer),
						s.Hover(s.Background(ColSubtleFill), s.TextColor(ColText)),
						s.Pressed(s.Background(ColSoftBtnBg), s.TextColor(ColText)),
						mui.Animate(trControl),
					).
					OnClick(func() { a.ComfyGuideOpen.Set(true) }).
					Children(func() {
						mui.Icon(svgBook).Style(s.Width(13), s.Height(13))
						mui.Text("工作流指南").Style(s.NoWrap(true))
					})
			})
		})

		// Right Detail Pane: Connection & Environment OR Selected Workflow
		mui.Column().Style(s.Grow(1), s.Width(0), s.Height(s.Fill)).Children(func() {
			mui.DynamicOn(func() bool {
				return a.ActiveTab.Get() == "models" || strings.HasPrefix(a.ComfySection.Get(), "wf:")
			}, func(showWf bool) {
				if showWf {
					a.renderWorkflowDetailPane(c)
				} else {
					a.renderComfyConnectPane(c)
				}
			})
		})
	})
}

func (a *App) renderComfyConnectPane(c *mui.Context) {
	mui.ScrollView().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
		mui.Column().Style(s.Width(s.Fill), s.Padding(26, 32), s.Gap(18)).Children(func() {
			renderPageHeading("连接与环境", func() {
				mui.Dynamic(func() {
					inst := a.ComfyInstance.Get()
					scanning := a.ComfyScanning.Get()
					if inst == nil {
						renderIconButton(svgRefresh, "重新扫描", StBtnIcon, func() { a.rescanComfyAuto(c) }).Disabled(scanning)
						return
					}
					renderIconButton(svgFolder, "打开 ComfyUI 目录", StBtnIcon, func() { openFolderOrToast(c, inst.RootDir) })
					if discovered := a.ComfyDiscovered.Get(); len(discovered) > 1 {
						mui.Button(fmt.Sprintf("切换实例 (%d)", len(discovered))).Style(StBtnSecondary).
							Tooltip("在已发现的 ComfyUI 之间切换").
							Disabled(a.ComfyBusy.Get() || scanning).
							OnClick(func() { a.openComfyPicker("选择 ComfyUI", a.ComfyDiscovered.Peek()) })
					}
					mui.Button("切换目录").Style(StBtnSecondary).
						Tooltip("选择其他 ComfyUI 目录").
						Disabled(a.ComfyBusy.Get() || scanning).
						OnClick(func() { a.browseForComfyDir(c) })
					renderIconButton(svgRefresh, "刷新状态", StBtnIcon, func() {
						a.refreshComfyAsync(c, func(_ *comfydetect.ComfyInstance) {
							c.Toast("已刷新")
						})
					}).Disabled(a.ComfyBusy.Get() || scanning)
				})
			})

			mui.Dynamic(func() {
				inst := a.ComfyInstance.Get()
				if inst == nil {
					mui.Column().
						Style(s.Dynamic(func() s.Attr {
							base := StDropZone
							if a.DropHot.Get() {
								base = StDropZoneHot
							}
							return s.Of(base, s.Padding(44, 24), s.Align(s.Center), s.Gap(10))
						})).
						Children(func() {
							if svgComfyTile != nil {
								mui.Image(svgComfyTile).Style(s.Width(40), s.Height(40))
							}
							mui.Text("未检测到 ComfyUI").Style(StTitle)
							if runtime.GOOS == "darwin" {
								mui.Text("选择或拖入 ComfyUI 目录、Comfy Desktop.app").Style(StMuted)
							} else {
								mui.Text("选择或拖入 ComfyUI 目录、桌面版快捷方式 (.lnk)").Style(StMuted)
							}
							mui.Row().Style(s.Gap(8), s.Padding(6, 0, 0, 0)).Children(func() {
								btnLabel := "选择目录"
								if a.ComfyScanning.Get() {
									btnLabel = "探测中…"
								}
								mui.PrimaryButton(btnLabel).Style(StBtnPrimary).
									Disabled(a.ComfyScanning).
									OnClick(func() { a.browseForComfyDir(c) })
								mui.Button("前往官网下载").Style(StBtnPillSecondary).
									Tooltip("打开 ComfyUI 官网下载页面").
									OnClick(func() { c.OpenURL("https://www.comfy.org/download") })
							})
						})
					return
				}

				// Group 1 (Single-layer surface): Instance Info + Launcher + ComfyUI-Henjicc Node
				mui.Column().Style(StGroupSurface).Children(func() {
					// Row 1: Instance identity
					mui.Row().Style(s.Width(s.Fill), s.Padding(14, 16), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12)).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(12), s.Grow(1), s.Width(0)).Children(func() {
							if svgComfyTile != nil {
								mui.Image(svgComfyTile).Style(s.Width(32), s.Height(32), s.NoShrink(true))
							}
							mui.Column().Style(s.Gap(3), s.Grow(1), s.Width(0)).Children(func() {
								mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
									mui.Text(inst.Kind).Style(StSection)
									if inst.Version != "" {
										mui.Text("v" + inst.Version).Style(StMeta)
									}
									if inst.Running {
										renderStatusInline(ColSuccess, "运行中")
									} else if a.ComfyLaunching.Get() {
										renderStatusInline(ColLink, "启动中…")
									} else {
										renderStatusInline(ColTextSubtle, "未运行")
									}
								})
								mui.Text(inst.RootDir).Style(StPath).TooltipTruncated()
							})
						})
					})

					renderGroupDivider()

					// Row 2: Launcher selector & start button
					mui.Row().Style(s.Width(s.Fill), s.Padding(12, 16), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(10), s.Grow(1), s.Width(0)).Children(func() {
							mui.Text("启动方式").Style(StMeta)
							if len(inst.Launchers) > 1 {
								labels := make([]string, 0, len(inst.Launchers))
								for _, l := range inst.Launchers {
									labels = append(labels, l.Label)
								}
								sel := mui.Select(a.ComfyLauncherPick, labels).
									Style(s.Width(210), s.Height(28), mui.Animate(trControl)).
									Tooltip("选择启动文件")
								sel.OnChange(func() {
									a.onSelectComfyLauncher(c, inst, a.ComfyLauncherPick.Peek())
								})
							} else if len(inst.Launchers) == 1 {
								mui.Text(inst.Launchers[0].Label).Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true)).Tooltip(inst.Launchers[0].Path)
							} else {
								mui.Text("未找到启动文件").Style(StMuted)
							}
						})

						mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
							pickTip := "选择 .bat / .ps1 / .exe / .lnk 启动文件"
							if runtime.GOOS == "darwin" {
								pickTip = "选择 .app / .sh / .command 启动文件"
							}
							mui.Button("选择…").Style(StBtnGhost).
								Tooltip(pickTip).
								Disabled(a.ComfyLaunching).
								OnClick(func() { a.browseCustomLauncher(c, inst) })

							if !inst.Running {
								launchLabel := "启动 ComfyUI"
								if a.ComfyLaunching.Get() {
									launchLabel = "启动中…"
								}
								launchTip := "在独立窗口中运行，关闭管理器后不受影响"
								if len(inst.Launchers) == 0 {
									launchTip = "选择启动文件并运行"
								}
								mui.Button(launchLabel).Style(StBtnSecondary).
									Tooltip(launchTip).
									Disabled(a.ComfyLaunching).
									OnClick(func() { a.launchComfy(c, inst) })
							}
						})
					})

					renderGroupDivider()

					// Row 3: ComfyUI-Henjicc node status & action
					nodeRow := mui.Row().Style(s.Width(s.Fill), s.Padding(12, 16), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12))
					nodeRow.PopoverMenu(func(m *mui.Menu) {
						a.buildComfyNodeContextMenu(c, m, inst)
					})
					nodeRow.Children(func() {
						nodeUp := a.NodeUpdate.Get()
						nodeHasUpdate := nodeUp != nil && nodeUp.HasUpdate
						showNodeBtn := !inst.HenjiccInstalled || nodeHasUpdate || a.DevCfg.Enabled

						mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0)).Children(func() {
							mui.Text("ComfyUI-Henjicc").Style(StBody, s.NoWrap(true))
							if inst.HenjiccInstalled {
								verLabel := "已安装"
								if inst.HenjiccVersion != "" {
									verLabel = "v" + inst.HenjiccVersion
								}
								renderStatusInline(ColSuccess, verLabel)
							} else {
								renderStatusInline(ColWarning, "未安装")
							}
							if inst.HenjiccInstalled && nodeHasUpdate && nodeUp.LatestVersion != "" {
								renderStatusInline(ColLink, "可更新至 v"+nodeUp.LatestVersion)
							}
							if inst.HenjiccHasGit {
								renderStatusInline(ColWarning, "Git 仓库，已保护")
							}
						})

						if !showNodeBtn {
							statusTxt := "已是最新"
							if a.ComfyBusy.Get() {
								statusTxt = "处理中…"
							}
							mui.Text(statusTxt).Style(StTagMuted, s.NoWrap(true)).
								Tooltip("右键此行可重新安装节点或打开节点目录")
							return
						}

						btnLabel := "安装节点"
						if inst.HenjiccInstalled {
							btnLabel = "更新节点"
						}
						if a.ComfyBusy.Get() {
							btnLabel = "处理中…"
						}
						btnTip := "不影响其他节点和 Python 环境"
						if inst.HenjiccHasGit && !a.AllowOverwriteGit.Get() {
							btnTip = "此节点目录是 Git 仓库，勾选下方选项后可覆盖"
						}
						mui.PrimaryButton(btnLabel).Style(StBtnPrimary).
							Tooltip(btnTip).
							Disabled(a.ComfyBusy.Get() || (inst.HenjiccHasGit && !a.AllowOverwriteGit.Get())).
							OnClick(func() { a.runInstallComfyNode(c, inst, nil) })
					})

					if inst.HenjiccHasGit {
						mui.Box().Style(s.Padding(0, 16, 12, 16)).Children(func() {
							mui.Checkbox(a.AllowOverwriteGit, "允许覆盖 Git 仓库中的节点")
						})
					}
				})

				// Section 2: Service Endpoint DIRECTLY on canvas (zero card-in-card input!)
				mui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
							mui.Text("服务地址").Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColTextMuted))
							if inst.EndpointSource != "" && inst.EndpointSource != "默认" {
								mui.Text("来源：" + inst.EndpointSource).Style(StMeta)
							}
						})
						if inst.BridgeAvailable {
							renderStatusInline(ColSuccess, "已连接")
						} else if inst.Running {
							renderStatusInline(ColWarning, "节点未加载")
						} else {
							renderStatusInline(ColTextSubtle, "未运行")
						}
					})
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8)).Children(func() {
						mui.TextInput(a.ComfyEndpoint).
							Placeholder("http://127.0.0.1:8188").
							Style(StFlatInput, s.Grow(1), s.Width(0))
						mui.Button("打开网页").Style(StBtnSecondary, s.Height(36)).
							Tooltip(func() string {
								cur := a.ComfyInstance.Get()
								if cur == nil || !cur.Running {
									return "请先启动 ComfyUI"
								}
								ep := strings.TrimSpace(a.ComfyEndpoint.Get())
								if !strings.HasPrefix(ep, "http://") && !strings.HasPrefix(ep, "https://") {
									return "请先填写有效的服务地址"
								}
								return "在浏览器中打开 ComfyUI 网页界面"
							}).
							Disabled(func() bool {
								cur := a.ComfyInstance.Get()
								if cur == nil || !cur.Running {
									return true
								}
								ep := strings.TrimSpace(a.ComfyEndpoint.Get())
								return !strings.HasPrefix(ep, "http://") && !strings.HasPrefix(ep, "https://")
							}).
							OnClick(func() {
								ep := strings.TrimSpace(a.ComfyEndpoint.Peek())
								if ep != "" {
									a.openExternalURL(c, ep)
								}
							})
						mui.Button("测试连接").Style(StBtnSecondary, s.Height(36)).
							Tooltip(func() string {
								if strings.TrimSpace(a.ComfyEndpoint.Get()) == "" {
									return "请先填写服务地址"
								}
								return "检查 ComfyUI 服务和节点"
							}).
							Disabled(func() bool {
								return a.ComfyScanning.Get() || strings.TrimSpace(a.ComfyEndpoint.Get()) == ""
							}).
							OnClick(func() {
								ep := strings.TrimSpace(a.ComfyEndpoint.Peek())
								if ep != "" {
									a.Prefs.SetEndpointFor(inst.RootDir, ep)
									if !a.NoPrefs {
										_ = userprefs.Save(a.Prefs)
									}
								}
								a.refreshComfyRootAsync(c, inst.RootDir, ep, firstNonEmpty(a.Prefs.LauncherFor(inst.RootDir), inst.SelectedLauncher), false, func(refreshed *comfydetect.ComfyInstance) {
									if refreshed != nil && refreshed.BridgeAvailable {
										a.syncComfyEndpointToShared(firstNonEmpty(refreshed.Endpoint, ep), false)
										c.Toast("连接成功")
									} else if refreshed != nil && refreshed.Running {
										a.syncComfyEndpointToShared(firstNonEmpty(refreshed.Endpoint, ep), false)
										c.Toast("请先安装节点并重启 ComfyUI")
									} else {
										c.Toast("服务未响应")
									}
								})
							})
					})
				})

				// Section 3: External Model Directories (single-layer surface, zero nesting)
				mui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						mui.Text("外部模型目录").Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColTextMuted))
						renderIconButton(svgPlus, "添加模型目录", StBtnIcon, func() { a.browseExtraModelDir(c, inst) })
					})

					dirs := a.ComfyMountedDirs.Get()
					if len(dirs) == 0 {
						mui.Text("未添加，仅使用默认 models 目录").Style(StMeta)
					} else {
						mui.Column().Style(StGroupSurface).Children(func() {
							for i, d := range dirs {
								dirItem := d
								if i > 0 {
									renderGroupDivider()
								}
								mui.Row().Style(s.Width(s.Fill), s.Padding(11, 16), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
									mui.Column().Style(s.Gap(2), s.Grow(1), s.Width(0)).Children(func() {
										mui.Text(dirItem.BasePath).Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true)).TooltipTruncated()
										mui.Text(fmt.Sprintf("%d 个模型文件", dirItem.ModelCount)).Style(StMeta)
									})
									if dirItem.Managed {
										renderIconButton(svgTrash, "移除", StBtnIconDanger, func() {
											if err := comfyext.UnmountModelDir(inst.ExtraPathsFile, dirItem.Key); err != nil {
												c.Toast("移除失败：" + err.Error())
												return
											}
											if cur := a.ComfyInstance.Peek(); cur != nil && samePathFold(cur.RootDir, inst.RootDir) {
												a.SetComfyInstance(cur, false)
											}
											c.Toast("已移除")
										})
									} else {
										sourceLabel := dirItem.Source
										if sourceLabel == "" {
											sourceLabel = "原有配置"
										}
										mui.Text(sourceLabel).Style(StMeta)
									}
								})
							}
						})
					}
				})

				if msg := a.ComfyStatusMsg.Get(); msg != "" {
					mui.Text(msg).Style(StMeta)
				}
			})
		})
	})
}

func (a *App) onSelectComfyLauncher(c *mui.Context, inst *comfydetect.ComfyInstance, label string) {
	if inst == nil {
		return
	}
	for _, l := range inst.Launchers {
		if l.Label == label {
			a.refreshComfyRootAsync(c, inst.RootDir, "", l.Path, true, func(refreshed *comfydetect.ComfyInstance) {
				if refreshed != nil {
					a.syncComfyEndpointToShared(refreshed.Endpoint, false)
				}
			})
			return
		}
	}
}

func (a *App) browseCustomLauncher(c *mui.Context, inst *comfydetect.ComfyInstance) {
	rootDir := inst.RootDir
	go func() {
		opts := mygo.OpenDialogOptions{
			Parent:      a.Win,
			Title:       "选择 ComfyUI 启动脚本或启动器 (.bat / .ps1 / .exe / .lnk)",
			DefaultPath: rootDir,
			Filters: []mygo.FileFilter{
				{Name: "启动文件", Extensions: []string{"bat", "cmd", "ps1", "exe", "lnk"}},
			},
		}
		if runtime.GOOS == "darwin" {
			opts.Title = "选择 ComfyUI 启动脚本或应用 (.app / .sh / .command)"
			opts.Filters = []mygo.FileFilter{
				{Name: "启动文件", Extensions: []string{"app", "sh", "command"}},
			}
		}
		paths, err := mygo.Dialog.Open(opts)
		if err != nil || len(paths) == 0 {
			return
		}
		picked := paths[0]
		c.Post(func() {
			if cur := a.ComfyInstance.Peek(); cur == nil || !samePathFold(cur.RootDir, rootDir) {
				return
			}
			a.refreshComfyRootAsync(c, rootDir, "", picked, true, func(refreshed *comfydetect.ComfyInstance) {
				if refreshed != nil {
					a.syncComfyEndpointToShared(refreshed.Endpoint, false)
				}
				c.Toast("已设置启动方式：" + filepath.Base(picked))
			})
		})
	}()
}

func (a *App) buildComfyNodeContextMenu(c *mui.Context, m *mui.Menu, inst *comfydetect.ComfyInstance) {
	styleContextMenu(m)
	busy := a.ComfyBusy.Get()
	gitProtected := inst.HenjiccHasGit && !a.AllowOverwriteGit.Get()

	m.Item("重新安装节点").Disabled(busy || gitProtected).OnClick(func() {
		a.runInstallComfyNode(c, inst, nil)
	})

	nodeDir := strings.TrimSpace(inst.HenjiccDir)
	if nodeDir == "" || !dirExistsQuiet(nodeDir) {
		nodeDir = strings.TrimSpace(inst.CustomNodesDir)
	}
	m.Item("打开节点目录").Disabled(nodeDir == "").OnClick(func() {
		a.openPSFolder(c, nodeDir)
	})
}

var (
	comfyVerCoreRe = regexp.MustCompile(`^(\d+)\.(\d+)(?:\.(\d+))?(.*)$`)
	comfyVerPostRe = regexp.MustCompile(`(?i)^(?:[._-])?post(\d*)$`)
	comfyVerPreRe  = regexp.MustCompile(`(?i)^(?:[._-])?(dev|alpha|beta|rc|a|b)[._-]?(\d*)(?:[._-]?(dev|alpha|beta|rc)[._-]?(\d*))?$`)
)

func trimVersionV(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "v")
	return strings.TrimPrefix(s, "V")
}

// normalizeComfyVersionToSemver adapts ComfyUI / PEP 440 version strings (including
// dev/prerelease/post suffixes and two-segment versions) so updater.CompareSemver can compare them.
func normalizeComfyVersionToSemver(raw string) (string, error) {
	s := trimVersionV(raw)
	if s == "" {
		return "", fmt.Errorf("empty version")
	}
	coreAndPre, build, hasBuild := strings.Cut(s, "+")
	if hasBuild && build == "" {
		return "", fmt.Errorf("invalid build metadata: %q", raw)
	}
	m := comfyVerCoreRe.FindStringSubmatch(coreAndPre)
	if m == nil {
		return "", fmt.Errorf("unrecognized version: %q", raw)
	}
	patch := m[3]
	if patch == "" {
		patch = "0"
	}
	base := fmt.Sprintf("%s.%s.%s", m[1], m[2], patch)
	rest := m[4]

	switch {
	case rest == "":
		if hasBuild {
			return base + "+" + build, nil
		}
		return base, nil
	case strings.HasPrefix(rest, "-"):
		out := base + rest
		if hasBuild {
			out += "+" + build
		}
		return out, nil
	case comfyVerPostRe.MatchString(rest):
		pm := comfyVerPostRe.FindStringSubmatch(rest)
		postTag := "post" + pm[1]
		if hasBuild {
			return base + "+" + postTag + "." + build, nil
		}
		return base + "+" + postTag, nil
	case comfyVerPreRe.MatchString(rest):
		pm := comfyVerPreRe.FindStringSubmatch(rest)
		parts := []string{strings.ToLower(pm[1])}
		if pm[2] != "" {
			parts = append(parts, pm[2])
		}
		if pm[3] != "" {
			parts = append(parts, strings.ToLower(pm[3]))
			if pm[4] != "" {
				parts = append(parts, pm[4])
			}
		}
		out := base + "-" + strings.Join(parts, ".")
		if hasBuild {
			out += "+" + build
		}
		return out, nil
	default:
		return "", fmt.Errorf("unsupported version suffix: %q", raw)
	}
}

func compareComfyVersion(left, right string) (int, error) {
	nl, err := normalizeComfyVersionToSemver(left)
	if err != nil {
		return 0, err
	}
	nr, err := normalizeComfyVersionToSemver(right)
	if err != nil {
		return 0, err
	}
	return updater.CompareSemver(nl, nr)
}

func isComfyVersionOutdated(current, minRequired string) bool {
	if strings.TrimSpace(current) == "" || strings.TrimSpace(minRequired) == "" {
		return false
	}
	cmp, err := compareComfyVersion(current, minRequired)
	return err == nil && cmp < 0
}

func formatComfyVersionUpdateTip(current, minRequired string) string {
	return fmt.Sprintf("当前 ComfyUI v%s，此工作流需要 v%s 及以上", trimVersionV(current), trimVersionV(minRequired))
}

func dirExistsQuiet(p string) bool {
	if strings.TrimSpace(p) == "" {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

func preferredComfyLauncher(inst *comfydetect.ComfyInstance) *comfydetect.LauncherCandidate {
	if inst == nil || len(inst.Launchers) == 0 {
		return nil
	}
	for i := range inst.Launchers {
		if strings.EqualFold(filepath.Clean(inst.Launchers[i].Path), filepath.Clean(inst.SelectedLauncher)) {
			c := inst.Launchers[i]
			return &c
		}
	}
	c := inst.Launchers[0]
	return &c
}

func (a *App) launchComfy(c *mui.Context, inst *comfydetect.ComfyInstance) {
	chosen := preferredComfyLauncher(inst)
	if chosen == nil {
		// No launcher detected yet: open file picker so user can choose their launch script/exe.
		a.browseCustomLauncher(c, inst)
		return
	}
	a.launchComfyWithCandidate(c, inst, *chosen)
}

func (a *App) launchComfyWithCandidate(c *mui.Context, inst *comfydetect.ComfyInstance, chosen comfydetect.LauncherCandidate) {
	launchFn := a.launchComfyFn
	if launchFn == nil {
		launchFn = comfydetect.Launch
	}
	if err := launchFn(chosen); err != nil {
		a.ComfyStatusMsg.Set("启动失败：" + err.Error())
		c.Toast("启动失败")
		return
	}

	a.ComfyLaunching.Set(true)
	a.ComfyStatusMsg.Set("正在启动 " + chosen.Label + "…")
	c.Toast("正在启动 " + chosen.Label)

	rootDir := inst.RootDir
	launcherPath := chosen.Path
	savedEP := a.Prefs.EndpointFor(rootDir)
	go func() {
		deadline := time.Now().Add(90 * time.Second)
		for time.Now().Before(deadline) {
			time.Sleep(2 * time.Second)
			inspectFn := a.inspectComfy
			if inspectFn == nil {
				inspectFn = comfydetect.InspectWithPreference
			}
			refreshed := inspectFn(rootDir, savedEP, launcherPath)
			if refreshed.Running {
				c.Post(func() {
					a.ComfyLaunching.Set(false)
					if cur := a.ComfyInstance.Peek(); cur != nil && !samePathFold(cur.RootDir, rootDir) {
						return
					}
					a.ComfyStatusMsg.Set("")
					a.SetComfyInstance(&refreshed, true)
					a.syncComfyEndpointToShared(refreshed.Endpoint, false)
					c.Toast("ComfyUI 已启动并连接")
				})
				return
			}
		}
		c.Post(func() {
			a.ComfyLaunching.Set(false)
			a.ComfyStatusMsg.Set("ComfyUI 仍在启动，请稍后刷新状态")
		})
	}()
}

func (a *App) browseForComfyDir(c *mui.Context) {
	if a.ComfyScanning.Peek() {
		return
	}
	fromHome := a.ActiveTab.Peek() == "home"
	go func() {
		opts := mygo.OpenDialogOptions{
			Parent:    a.Win,
			Title:     "选择 ComfyUI 目录",
			Directory: true,
		}
		if runtime.GOOS == "darwin" {
			opts.Title = "选择 ComfyUI 目录或 Comfy Desktop.app"
			opts.TreatPackagesAsDirectories = true
		}
		paths, err := mygo.Dialog.Open(opts)
		if err != nil || len(paths) == 0 {
			return
		}
		picked := paths[0]
		postUI(c, func() {
			a.probeAndSelectComfy(c, picked, false, fromHome)
		})
	}()
}

func (a *App) rescanComfyAuto(c *mui.Context) {
	if a.ComfyScanning.Peek() {
		return
	}
	seq := a.comfyProbeSeq.Add(1)
	a.ComfyScanning.Set(true)
	a.ComfyStatusMsg.Set("正在扫描本机 ComfyUI…")
	fromHome := a.ActiveTab.Peek() == "home"

	discoverFn := a.discoverComfy
	if discoverFn == nil {
		discoverFn = comfydetect.DiscoverCommon
	}
	go func() {
		found := discoverFn("")
		cands := make([]comfydetect.ComfyCandidate, 0, len(found))
		for _, inst := range found {
			cands = append(cands, comfydetect.CandidateFromInstance(inst))
		}
		postUI(c, func() {
			if a.comfyProbeSeq.Load() != seq {
				return
			}
			a.ComfyScanning.Set(false)
			a.ComfyDiscovered.Set(cands)
			switch len(cands) {
			case 0:
				msg := "未检测到 ComfyUI，可先启动 ComfyUI 后重试或手动选择目录"
				a.ComfyStatusMsg.Set(msg)
				if c != nil {
					c.Toast("未检测到 ComfyUI")
				}
			case 1:
				a.applySelectedComfyRoot(c, cands[0].RootDir, "", fromHome)
			default:
				a.ComfyStatusMsg.Set("")
				a.openComfyPicker(fmt.Sprintf("发现 %d 个 ComfyUI", len(cands)), cands)
			}
		})
	}()
}

func (a *App) probeAndSelectComfy(c *mui.Context, inputPath string, fromDrop, fromHome bool) {
	seq := a.comfyProbeSeq.Add(1)
	a.ComfyScanning.Set(true)
	a.ComfyStatusMsg.Set("正在探测 ComfyUI 目录…")

	probeFn := a.probeComfy
	if probeFn == nil {
		probeFn = func(ctx context.Context, p string) comfydetect.ProbeResult {
			return comfydetect.ProbeComfyRoots(ctx, p, comfydetect.DefaultProbeOptions())
		}
	}

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3500*time.Millisecond)
		res := probeFn(ctx, inputPath)
		cancel()

		postUI(c, func() {
			if a.comfyProbeSeq.Load() != seq {
				return
			}
			a.ComfyScanning.Set(false)
			switch len(res.Candidates) {
			case 1:
				a.applySelectedComfyRoot(c, res.Candidates[0].RootDir, inputPath, fromHome)
			case 0:
				// Preserve drag-to-mount external models when already connected on the ComfyUI tab.
				if fromDrop && !fromHome && res.Reason == comfydetect.ProbeFailModelsDir {
					if inst := a.ComfyInstance.Peek(); inst != nil {
						if _, merr := comfyext.MountModelDir(inst.ExtraPathsFile, inputPath); merr == nil {
							a.SetComfyInstance(inst, false)
							a.ComfyStatusMsg.Set("")
							if c != nil {
								c.Toast("已添加模型目录：" + filepath.Base(inputPath))
							}
							return
						}
					}
				}
				msg := strings.TrimSpace(res.Message)
				if fromHome && fromDrop && res.Reason == comfydetect.ProbeFailNotFound {
					msg = "未检测到有效的 Photoshop 或 ComfyUI 目录"
				}
				if msg == "" {
					msg = "未在该目录中找到 ComfyUI"
				}
				a.ComfyStatusMsg.Set(msg)
				if c != nil {
					c.Toast(msg)
				}
			default:
				a.ComfyStatusMsg.Set("")
				if fromHome {
					a.HomeUseComfy.Set(true)
				}
				a.openComfyPicker(fmt.Sprintf("找到 %d 个 ComfyUI", len(res.Candidates)), res.Candidates)
			}
		})
	}()
}

func (a *App) applySelectedComfyRoot(c *mui.Context, root, pickedPath string, fromHome bool) {
	a.refreshComfyRootAsync(c, root, a.Prefs.EndpointFor(root), a.Prefs.LauncherFor(root), true, func(refreshed *comfydetect.ComfyInstance) {
		if refreshed != nil {
			a.syncComfyEndpointToShared(refreshed.Endpoint, false)
		}
		if fromHome {
			a.HomeUseComfy.Set(true)
		}
		a.ComfyStatusMsg.Set("")
		if c != nil {
			if pickedPath != "" && !samePathFold(pickedPath, root) {
				c.Toast("已定位到 " + filepath.Base(root))
			} else {
				c.Toast("已选择 " + filepath.Base(root))
			}
		}
	})
}

func (a *App) openComfyPicker(title string, items []comfydetect.ComfyCandidate) {
	if strings.TrimSpace(title) == "" {
		title = "选择 ComfyUI"
	}
	a.ComfyPickerTitle.Set(title)
	a.ComfyPickerItems.Set(append([]comfydetect.ComfyCandidate(nil), items...))
	a.ComfyPickerOpen.Set(true)
}

func (a *App) renderComfyPickerDialog(c *mui.Context) {
	AnimatedDialog(a.ComfyPickerOpen, func(panel mui.Element) {
		panel.Style(s.Width(480))

		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
			mui.Text(func() string { return a.ComfyPickerTitle.Get() }).Style(StTitle)
			renderIconButton(svgClose, "关闭", StBtnIcon, func() { a.ComfyPickerOpen.Set(false) })
		})

		mui.Dynamic(func() {
			items := a.ComfyPickerItems.Get()
			curInst := a.ComfyInstance.Get()

			renderList := func() {
				mui.Column().Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
					for _, cand := range items {
						item := cand
						isCurrent := curInst != nil && samePathFold(curInst.RootDir, item.RootDir)
						title := item.Kind
						if item.DesktopName != "" {
							title = item.DesktopName + " · " + item.Kind
						}
						cardStyle := s.Of(
							s.Width(s.Fill),
							s.Padding(10, 12),
							s.Align(s.Center),
							s.Justify(s.SpaceBetween),
							s.Gap(10),
							s.Radius(8),
							s.BorderWidth(1),
							s.Cursor(s.CursorPointer),
							mui.Animate(trSurface),
						)
						if isCurrent {
							cardStyle = s.Of(cardStyle, s.Background(ColCardSelected), s.BorderColor(ColCardSelBorder))
						} else {
							cardStyle = s.Of(cardStyle, s.Background(ColInput), s.BorderColor(ColBorder), s.Hover(s.Background(ColCardHover), s.BorderColor(ColBorderStrong)))
						}

						mui.ButtonBase().Label(item.RootDir).Style(cardStyle).OnClick(func() {
							a.ComfyPickerOpen.Set(false)
							a.applySelectedComfyRoot(c, item.RootDir, "", a.ActiveTab.Peek() == "home")
						}).Children(func() {
							mui.Column().Style(s.Grow(1), s.Width(0), s.Gap(3)).Children(func() {
								mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
									mui.Text(title).Style(StSection, s.NoWrap(true))
									if item.Version != "" {
										mui.Text("v" + item.Version).Style(StMeta)
									}
									if item.Running {
										renderStatusInline(ColSuccess, "运行中")
									}
									if item.HenjiccInstalled {
										renderStatusInline(ColLink, "已装节点")
									}
									if isCurrent {
										mui.Text("当前").Style(StTagMuted)
									}
								})
								mui.Text(item.RootDir).Style(StPath).TooltipTruncated()
							})
							if svgArrowRight != nil {
								mui.Icon(svgArrowRight).Style(s.Width(14), s.Height(14), s.TextColor(ColTextSubtle), s.NoShrink(true))
							}
						})
					}
				})
			}

			if len(items) > 4 {
				mui.ScrollView().Style(s.Width(s.Fill), s.Height(260)).Children(renderList)
			} else {
				renderList()
			}
		})

		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8), s.Padding(4, 0, 0, 0)).Children(func() {
			mui.Button("浏览其他目录…").Style(StBtnGhost).OnClick(func() {
				a.ComfyPickerOpen.Set(false)
				a.browseForComfyDir(c)
			})
			mui.Button("取消").Style(StBtnPillSecondary).OnClick(func() {
				a.ComfyPickerOpen.Set(false)
			})
		})
	})
}

func postUI(c *mui.Context, fn func()) {
	if c != nil {
		c.Post(fn)
		return
	}
	fn()
}

func (a *App) createOrOpenSandboxComfy(c *mui.Context) {
	go func() {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
			Parent:    a.Win,
			Title:     "选择空白目录初始化模拟 ComfyUI",
			Directory: true,
		})
		if err != nil || len(paths) == 0 {
			return
		}
		if _, err := os.Stat(filepath.Join(paths[0], "main.py")); err == nil {
			selectedRoot := paths[0]
			c.Post(func() {
				savedEp := a.Prefs.EndpointFor(selectedRoot)
				savedLauncher := a.Prefs.LauncherFor(selectedRoot)
				go func() {
					inst := comfydetect.InspectWithPreference(selectedRoot, savedEp, savedLauncher)
					c.Post(func() {
						a.SetComfyInstance(&inst, true)
						a.syncComfyEndpointToShared(inst.Endpoint, false)
						c.Toast("已按正式目录接入")
					})
				}()
			})
			return
		}
		root, err := comfydetect.InitSandboxRoot(paths[0])
		c.Post(func() {
			if err != nil {
				a.ComfyStatusMsg.Set("模拟目录初始化失败：" + err.Error())
				return
			}
			inst := comfydetect.Inspect(root, "")
			a.SetComfyInstance(&inst, false)
			a.ComfyStatusMsg.Set("模拟 ComfyUI 目录已就绪（仅用于开发演练）")
			c.Toast("模拟目录已就绪")
		})
	}()
}

func (a *App) browseExtraModelDir(c *mui.Context, inst *comfydetect.ComfyInstance) {
	rootDir := inst.RootDir
	extraPathsFile := inst.ExtraPathsFile
	go func() {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
			Parent:    a.Win,
			Title:     "选择模型根目录",
			Directory: true,
		})
		if err != nil || len(paths) == 0 {
			return
		}
		_, merr := comfyext.MountModelDir(extraPathsFile, paths[0])
		c.Post(func() {
			if merr != nil {
				a.ComfyStatusMsg.Set("添加失败：" + merr.Error())
				return
			}
			if cur := a.ComfyInstance.Peek(); cur != nil && samePathFold(cur.RootDir, rootDir) {
				a.SetComfyInstance(cur, false)
			}
			c.Toast("已添加 " + filepath.Base(paths[0]))
		})
	}()
}

// runInstallComfyNode deploys the node pack; then, when given, runs on the UI thread with the outcome.
func (a *App) runInstallComfyNode(c *mui.Context, inst *comfydetect.ComfyInstance, then func(error)) {
	if inst == nil || strings.TrimSpace(inst.RootDir) == "" {
		return
	}
	rootDir := inst.RootDir
	selectedLauncher := inst.SelectedLauncher
	opts := comfyext.InstallNodeOptions{
		ComfyRoot:         rootDir,
		AllowOverwriteGit: a.AllowOverwriteGit.Peek(),
	}
	if a.DevCfg.Enabled && a.DevCfg.ComfyNodeDir != "" {
		opts.LocalSourceDir = a.DevCfg.ComfyNodeDir
	} else if nodeUp := a.NodeUpdate.Peek(); nodeUp != nil && nodeUp.Asset != nil && len(nodeUp.Asset.URLs) > 0 {
		opts.ReleaseURLs = nodeUp.Asset.URLs
		opts.ExpectedSHA256 = nodeUp.Asset.SHA256
	}
	a.ComfyBusy.Set(true)
	a.ComfyRestartNotice.Set("")
	a.ComfyStatusMsg.Set("正在安装节点…")

	go func() {
		err := comfyext.InstallOrUpdateNode(context.Background(), opts)
		c.Post(func() {
			a.ComfyBusy.Set(false)
			if err != nil {
				a.ComfyStatusMsg.Set("安装失败：" + err.Error())
				c.Toast("安装失败")
				if then != nil {
					then(err)
				}
				return
			}
			refreshed := a.refreshComfyRoot(
				rootDir,
				a.Prefs.EndpointFor(rootDir),
				firstNonEmpty(a.Prefs.LauncherFor(rootDir), selectedLauncher),
				false,
			)
			if curUp := a.NodeUpdate.Peek(); curUp != nil && refreshed != nil && refreshed.HenjiccVersion != "" {
				if cmp, cmpErr := updater.CompareSemver(refreshed.HenjiccVersion, curUp.LatestVersion); cmpErr == nil && cmp >= 0 {
					updated := *curUp
					updated.HasUpdate = false
					updated.CurrentVersion = refreshed.HenjiccVersion
					a.NodeUpdate.Set(&updated)
				}
			}
			comfyRunning := false
			if refreshed != nil {
				comfyRunning = refreshed.Running
			} else if inst != nil {
				comfyRunning = inst.Running
			}
			notice := BuildRestartNotice(false, false, true, comfyRunning)
			a.ComfyRestartNotice.Set(notice)
			a.ComfyStatusMsg.Set("")
			kind := "success"
			if comfyRunning {
				kind = "warning"
			}
			a.ShowTopNotice(c, TopNotice{
				Kind:        kind,
				Message:     notice,
				Persistent:  comfyRunning,
				AutoHideDur: 8 * time.Second,
			})
			if then != nil {
				then(nil)
			}
		})
	}()
}
