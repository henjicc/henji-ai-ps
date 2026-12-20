package ui

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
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
	// 1. Unified 48px header — show folder actions only once connected (zero duplicate CTAs)
	renderModuleHeader(c, "ComfyUI 接入", func() {
		mui.Button("搭建指南").Style(StBtnSecondary).
			Tooltip("查看自定义 ComfyUI 工作流与 PS 联动的 4 个关键要点").
			OnClick(func() { a.ComfyGuideOpen.Set(true) })
		mui.Dynamic(func() {
			inst := a.ComfyInstance.Get()
			if inst == nil {
				return
			}
			openDirTip := "在资源管理器中打开 ComfyUI 目录"
			if runtime.GOOS == "darwin" {
				openDirTip = "在访达中打开 ComfyUI 目录"
			}
			mui.Button("打开目录").Style(StBtnSecondary).
				Tooltip(openDirTip).
				OnClick(func() {
					if err := comfydetect.OpenFolder(inst.RootDir); err != nil {
						c.Toast("无法打开目录：" + err.Error())
					}
				})
			mui.Button("切换目录").Style(StBtnSecondary).
				Tooltip("切换到其他 ComfyUI 安装目录").
				Disabled(a.ComfyBusy).
				OnClick(func() { a.browseForComfyDir(c) })
		})
	})

	// 2. Scrollable body
	mui.ScrollView().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
		mui.Column().Style(StBodyPad).Children(func() {
			mui.Show(func() bool {
				return a.ComfyRestartNotice.Get() != "" && a.ComfyInstance.Get() != nil
			}, func() {
				mui.Row().Style(StNoticeSubtle, s.BorderColor(s.RGBA(67, 185, 107, 0.35)), s.Align(s.Center), stBannerAnim).Children(func() {
					mui.Row().Style(s.Align(s.Center), s.Gap(5)).Children(func() {
						renderDot(ColSuccess)
						mui.Text(func() string {
							return a.ComfyRestartNotice.Get()
						}).Style(s.FontSize(11), s.TextColor(ColTextMuted))
					})
				})
			})
			mui.Dynamic(func() {
				inst := a.ComfyInstance.Get()
				if inst == nil {
					var selectWrap mui.Element
					mui.Column().
						Style(s.Dynamic(func() s.Attr {
							base := StDropZone
							if a.DropHot.Get() {
								base = StDropZoneHot
							}
							if a.coachmarkStepActive(3) {
								return s.Of(base, StCoachCardHighlight, s.Padding(44, 24), s.Align(s.Center), s.Gap(10))
							}
							return s.Of(base, s.Padding(44, 24), s.Align(s.Center), s.Gap(10))
						})).
						Children(func() {
							if svgComfyTile != nil {
								mui.Image(svgComfyTile).Style(s.Width(40), s.Height(40))
							}
							mui.Text("未检测到 ComfyUI").Style(StTitle)
							if runtime.GOOS == "darwin" {
								mui.Text("拖入 ComfyUI 目录、Comfy Desktop.app，或前往官网下载").Style(StMuted)
							} else {
								mui.Text("拖入 ComfyUI 目录、官方桌面客户端快捷方式 (.lnk)，或前往官网下载").Style(StMuted)
							}
							mui.Row().Style(s.Gap(8), s.Padding(6, 0, 0, 0)).Children(func() {
								selectWrap = mui.Box().
									Style(s.Dynamic(func() s.Attr {
										if a.coachmarkStepActive(3) {
											return StCoachBtnWrapActive
										}
										return StCoachBtnWrap
									})).
									Children(func() {
										mui.PrimaryButton("选择目录").Style(StBtnPrimary).OnClick(func() { a.browseForComfyDir(c) })
									})
								mui.Button("官方下载").Style(StBtnPillSecondary).
									Tooltip("打开 ComfyUI 官网下载页面").
									OnClick(func() { c.OpenURL("https://www.comfy.org/download") })
							})
						})
					if selectWrap.Valid() {
						a.attachCoachmark(c, 3, selectWrap, selectWrap, mui.Placement{
							Side: mui.SideBottom, Align: s.Center, Offset: 14, EdgeMargin: 12,
						})
					}
					return
				}

				// Card 1: ComfyUI Info + Launch Entry + ComfyUI-Henjicc Node
				var nodeBtnWrap mui.Element
				card1 := mui.Column().Style(s.Dynamic(func() s.Attr {
					base := s.Of(StCard, s.Gap(12))
					if a.coachmarkStepActive(3) {
						return s.Of(base, StCoachCardHighlight)
					}
					return base
				})).Children(func() {
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12)).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(12), s.Grow(1), s.Width(0)).Children(func() {
							if svgComfyTile != nil {
								mui.Image(svgComfyTile).Style(s.Width(30), s.Height(30))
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
										renderStatusInline(ColTextSubtle, "离线")
									}
								})
								mui.Text(inst.RootDir).Style(StPath).TooltipTruncated()
							})
						})
						mui.Button("刷新").Style(StBtnSecondary).
							Tooltip("重新探测 ComfyUI 进程、端口与节点状态").
							Disabled(a.ComfyBusy).
							OnClick(func() {
								a.RefreshComfy()
								c.Toast("已刷新")
							})
					})

					renderDivider()

					// Launcher row: shows detected/chosen startup script or exe, supports switching, custom pick, and 1-click launch
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0)).Children(func() {
							mui.Text("启动方式").Style(StMeta)
							if len(inst.Launchers) > 1 {
								labels := make([]string, 0, len(inst.Launchers))
								for _, l := range inst.Launchers {
									labels = append(labels, l.Label)
								}
								sel := mui.Select(a.ComfyLauncherPick, labels).
									Style(s.Width(220), s.Height(28), mui.Animate(trControl)).
									Tooltip("切换该目录下的启动脚本或启动器")
								sel.OnChange(func() {
									a.onSelectComfyLauncher(inst, a.ComfyLauncherPick.Peek())
								})
							} else if len(inst.Launchers) == 1 {
								mui.Text(inst.Launchers[0].Label).Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true)).Tooltip(inst.Launchers[0].Path)
							} else {
								mui.Text("未自动识别启动脚本").Style(StMuted)
							}
						})

						mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
							pickTip := "手动指定 .bat / .ps1 / .exe / .lnk 启动文件"
							if runtime.GOOS == "darwin" {
								pickTip = "手动指定 .app / .sh / .command 启动文件"
							}
							mui.Button("指定…").Style(StBtnGhost).
								Tooltip(pickTip).
								Disabled(a.ComfyLaunching).
								OnClick(func() { a.browseCustomLauncher(c, inst) })

							if !inst.Running {
								launchLabel := "启动 ComfyUI"
								if a.ComfyLaunching.Get() {
									launchLabel = "启动中…"
								}
								launchTip := "在独立控制台拉起 ComfyUI，关闭安装器不影响运行"
								if runtime.GOOS == "darwin" {
									launchTip = "在独立应用或终端拉起 ComfyUI，关闭安装器不影响运行"
								}
								if len(inst.Launchers) == 0 {
									launchTip = "选择该 ComfyUI 的启动脚本或启动器并运行"
								}
								mui.Button(launchLabel).Style(StBtnSecondary).
									Tooltip(launchTip).
									Disabled(a.ComfyLaunching).
									OnClick(func() { a.launchComfy(c, inst) })
							}
						})
					})

					renderDivider()

					// ComfyUI-Henjicc node status & action (right-click for reinstall / open folder)
					nodeRow := mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12))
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
								renderStatusInline(ColBrand, "可更新至 v"+nodeUp.LatestVersion)
							}
							if inst.HenjiccHasGit {
								renderStatusInline(ColWarning, "Git 已保护")
							}
						})

						nodeBtnWrap = mui.Box().
							Style(s.Dynamic(func() s.Attr {
								if a.coachmarkStepActive(3) {
									return StCoachBtnWrapActive
								}
								return StCoachBtnWrap
							})).
							Children(func() {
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
								btnTip := "仅部署 ComfyUI-Henjicc 节点，不修改其他节点或环境"
								if inst.HenjiccHasGit && !a.AllowOverwriteGit.Get() {
									btnTip = "检测到 .git 开发仓已默认保护；如需覆盖请先勾选下方解锁"
								}
								mui.PrimaryButton(btnLabel).Style(StBtnPrimary).
									Tooltip(btnTip).
									Disabled(a.ComfyBusy.Get() || (inst.HenjiccHasGit && !a.AllowOverwriteGit.Get())).
									OnClick(func() { a.runInstallComfyNode(c, inst) })
							})
					})

					if inst.HenjiccHasGit {
						mui.Checkbox(a.AllowOverwriteGit, "解除 .git 保护，允许覆盖更新")
					}
				})
				if nodeBtnWrap.Valid() && card1.Valid() {
					// Anchor below Card 1's glowing border so the beak never crosses the card border
					// or overlaps the optional .git unlock checkbox, while horizontally aiming at the CTA.
					a.attachCoachmark(c, 3, card1, nodeBtnWrap, mui.Placement{
						Side: mui.SideBottom, Align: s.End, Offset: 12, EdgeMargin: 12,
					})
				}

				// Card 2: Bridge Endpoint (auto-read from running process / launch script / config)
				mui.Column().Style(StCard, s.Gap(10)).Children(func() {
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
							mui.Text("服务地址").Style(StSection)
							if inst.EndpointSource != "" && inst.EndpointSource != "默认" {
								mui.Text("来源：" + inst.EndpointSource).Style(StMeta)
							}
						})
						if inst.BridgeAvailable {
							renderStatusInline(ColSuccess, "Bridge 就绪")
						} else if inst.Running {
							renderStatusInline(ColWarning, "未加载节点")
						} else {
							renderStatusInline(ColTextSubtle, "离线")
						}
					})
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8)).Children(func() {
						mui.TextInput(a.ComfyEndpoint).Placeholder("http://127.0.0.1:8188").Style(s.Grow(1), s.Width(0), s.Height(28), mui.Animate(trControl))
						mui.Button("打开网页").Style(StBtnSecondary).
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
						mui.Button("测试连接").Style(StBtnSecondary).
							Tooltip(func() string {
								if strings.TrimSpace(a.ComfyEndpoint.Get()) == "" {
									return "请先填写服务地址"
								}
								return "检测 ComfyUI 服务与桥接节点连通性"
							}).
							Disabled(func() bool {
								return strings.TrimSpace(a.ComfyEndpoint.Get()) == ""
							}).
							OnClick(func() {
								ep := strings.TrimSpace(a.ComfyEndpoint.Peek())
								if ep != "" {
									a.Prefs.SetEndpointFor(inst.RootDir, ep)
									if !a.NoPrefs {
										_ = userprefs.Save(a.Prefs)
									}
								}
								refreshed := a.refreshComfyRoot(inst.RootDir, ep, firstNonEmpty(a.Prefs.LauncherFor(inst.RootDir), inst.SelectedLauncher), false)
								if refreshed != nil && refreshed.BridgeAvailable {
									a.syncComfyEndpointToShared(firstNonEmpty(refreshed.Endpoint, ep), false)
									c.Toast("连接成功")
								} else if refreshed != nil && refreshed.Running {
									a.syncComfyEndpointToShared(firstNonEmpty(refreshed.Endpoint, ep), false)
									c.Toast("请先安装节点并重启 ComfyUI")
								} else {
									c.Toast("服务未响应（可离线配置）")
								}
							})
					})
				})

				// Card 3: Zero-Copy Extra Model Paths
				mui.Column().Style(StCard, s.Gap(10)).Children(func() {
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						mui.Text("外部模型目录").Style(StSection)
						mui.Button("+ 挂载").Style(StBtnSecondary).
							Tooltip("写入 extra_model_paths.yaml 零拷贝复用已有权重，无需重复下载").
							OnClick(func() { a.browseExtraModelDir(c, inst) })
					})

					dirs := a.ComfyMountedDirs.Get()
					if len(dirs) == 0 {
						mui.Text("未挂载，当前仅扫描默认 models 目录").Style(StMeta)
					} else {
						for _, d := range dirs {
							dirItem := d
							mui.Row().Style(StSubCard, s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
								mui.Column().Style(s.Gap(2), s.Grow(1), s.Width(0)).Children(func() {
									mui.Text(dirItem.BasePath).Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true)).TooltipTruncated()
									mui.Text(fmt.Sprintf("%d 个权重文件", dirItem.ModelCount)).Style(StMeta)
								})
								if dirItem.Managed {
									mui.Button("移除").Style(StBtnDangerGhost).OnClick(func() {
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
					}
				})
			})
		})
	})

	// 3. Clean footer (zero dev-only clutter in main UI!)
	mui.Row().Style(StModuleFooter).Children(func() {
		mui.Text(func() string {
			if msg := a.ComfyStatusMsg.Get(); msg != "" {
				return msg
			}
			return "仅管理 ComfyUI-Henjicc，不改动宿主环境"
		}).Style(StMeta)

		mui.Dynamic(func() {
			if a.ComfyInstance.Get() != nil {
				mui.Button("配置工作流与模型 →").Style(StBtnPillSecondary).OnClick(func() {
					a.ActiveTab.Set("models")
					if a.OnboardingStep.Peek() > 0 {
						a.OnboardingStep.Set(4)
					}
				})
			}
		})
	})
}

func (a *App) onSelectComfyLauncher(inst *comfydetect.ComfyInstance, label string) {
	if inst == nil {
		return
	}
	for _, l := range inst.Launchers {
		if l.Label == label {
			if refreshed := a.refreshComfyRoot(inst.RootDir, "", l.Path, true); refreshed != nil {
				a.syncComfyEndpointToShared(refreshed.Endpoint, false)
			}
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
			if refreshed := a.refreshComfyRoot(rootDir, "", picked, true); refreshed != nil {
				a.syncComfyEndpointToShared(refreshed.Endpoint, false)
			}
			c.Toast("已设置启动方式：" + filepath.Base(picked))
		})
	}()
}

func (a *App) buildComfyNodeContextMenu(c *mui.Context, m *mui.Menu, inst *comfydetect.ComfyInstance) {
	styleContextMenu(m)
	busy := a.ComfyBusy.Get()
	gitProtected := inst.HenjiccHasGit && !a.AllowOverwriteGit.Get()

	m.Item("重新安装节点").Disabled(busy || gitProtected).OnClick(func() {
		a.runInstallComfyNode(c, inst)
	})

	nodeDir := strings.TrimSpace(inst.HenjiccDir)
	if nodeDir == "" || !dirExistsQuiet(nodeDir) {
		nodeDir = strings.TrimSpace(inst.CustomNodesDir)
	}
	m.Item("打开节点目录").Disabled(nodeDir == "").OnClick(func() {
		a.openPSFolder(c, nodeDir)
	})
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
	a.ComfyStatusMsg.Set("已拉起 " + chosen.Label + "，正在等待服务就绪…")
	c.Toast("已拉起 " + chosen.Label)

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
			a.ComfyStatusMsg.Set("已启动外部窗口，如仍在加载模型稍后点击「刷新」即可")
		})
	}()
}

func (a *App) browseForComfyDir(c *mui.Context) {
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
		root, ok := comfydetect.ResolveComfyRoot(paths[0])
		c.Post(func() {
			if !ok {
				a.ComfyStatusMsg.Set("未识别为 ComfyUI 目录")
				c.Toast("未识别为 ComfyUI 目录")
				return
			}
			if refreshed := a.refreshComfyRoot(root, a.Prefs.EndpointFor(root), a.Prefs.LauncherFor(root), true); refreshed != nil {
				a.syncComfyEndpointToShared(refreshed.Endpoint, false)
			}
			a.ComfyStatusMsg.Set("")
			c.Toast("已接入 " + filepath.Base(root))
		})
	}()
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
				a.ComfyStatusMsg.Set("挂载失败：" + merr.Error())
				return
			}
			if cur := a.ComfyInstance.Peek(); cur != nil && samePathFold(cur.RootDir, rootDir) {
				a.SetComfyInstance(cur, false)
			}
			c.Toast("已挂载 " + filepath.Base(paths[0]))
		})
	}()
}

func (a *App) runInstallComfyNode(c *mui.Context, inst *comfydetect.ComfyInstance) {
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
	a.ComfyStatusMsg.Set("正在部署节点…")

	go func() {
		err := comfyext.InstallOrUpdateNode(context.Background(), opts)
		c.Post(func() {
			a.ComfyBusy.Set(false)
			if err != nil {
				a.ComfyStatusMsg.Set("部署失败：" + err.Error())
				c.Toast("安装失败")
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
			c.Toast("节点部署完成")
		})
	}()
}
