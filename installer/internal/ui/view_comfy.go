package ui

import (
	"context"
	"fmt"
	"os"
	"path/filepath"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfyext"
)

func (a *App) renderComfyModule(c *mui.Context) {
	// 1. Unified 48px header — only show directory switch once connected (no duplicate CTA)
	renderModuleHeader(c, "ComfyUI 接入", func() {
		mui.Dynamic(func() {
			if a.ComfyInstance.Get() == nil {
				return
			}
			mui.Button("切换目录").Style(StBtnSecondary).
				Tooltip("切换到其他 ComfyUI 安装目录").
				Disabled(a.ComfyBusy).
				OnClick(func() { a.browseForComfyDir(c) })
		})
	})

	// 2. Calm scrollable body
	mui.ScrollView().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
		mui.Column().Style(StBodyPad).Children(func() {
			mui.Dynamic(func() {
				inst := a.ComfyInstance.Get()
				if inst == nil {
					mui.Column().
						Style(s.Dynamic(func() s.Attr {
							if a.DropHot.Get() {
								return s.Of(StDropZoneHot, s.Padding(44, 24), s.Align(s.Center), s.Gap(10))
							}
							return s.Of(StDropZone, s.Padding(44, 24), s.Align(s.Center), s.Gap(10))
						})).
						Children(func() {
							mui.Text("未检测到 ComfyUI").Style(StTitle)
							mui.Text("拖入已有 ComfyUI 目录，或前往官网下载").Style(StMuted)
							mui.Row().Style(s.Gap(8), s.Padding(6, 0, 0, 0)).Children(func() {
								mui.PrimaryButton("选择目录").Style(StBtnPrimary).OnClick(func() { a.browseForComfyDir(c) })
								mui.Button("官方下载").Style(StBtnPillSecondary).
									Tooltip("打开 ComfyUI 官网下载页面").
									OnClick(func() { c.OpenURL("https://www.comfy.org/download") })
							})
						})
					return
				}

				// Card 1: ComfyUI & ComfyUI-Henjicc Node
				mui.Column().Style(StCard, s.Gap(12)).Children(func() {
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12)).Children(func() {
						mui.Column().Style(s.Gap(3), s.Grow(1), s.Width(0)).Children(func() {
							mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
								mui.Text(inst.Kind).Style(StSection)
								if inst.Version != "" {
									mui.Text("v" + inst.Version).Style(StMeta)
								}
								if inst.Running {
									renderStatusInline(ColSuccess, "运行中")
								} else {
									renderStatusInline(ColTextSubtle, "离线")
								}
							})
							mui.Text(inst.RootDir).Style(StPath).TooltipTruncated()
						})
						mui.Button("刷新").Style(StBtnSecondary).
							Tooltip("重新读取 ComfyUI 版本与节点状态").
							Disabled(a.ComfyBusy).
							OnClick(func() {
								refreshed := comfydetect.Inspect(inst.RootDir, a.ComfyEndpoint.Peek())
								a.SetComfyInstance(&refreshed)
								c.Toast("已刷新")
							})
					})

					renderDivider()

					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12)).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0)).Children(func() {
							mui.Text("ComfyUI-Henjicc").Style(StBody)
							if inst.HenjiccInstalled {
								verLabel := "已安装"
								if inst.HenjiccVersion != "" {
									verLabel = "v" + inst.HenjiccVersion
								}
								renderStatusInline(ColSuccess, verLabel)
							} else {
								renderStatusInline(ColWarning, "未安装")
							}
							if inst.HenjiccHasGit {
								renderStatusInline(ColWarning, "Git 已保护")
							}
						})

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

					if inst.HenjiccHasGit {
						mui.Checkbox(a.AllowOverwriteGit, "解除 .git 保护，允许覆盖更新")
					}
				})

				// Card 2: Bridge Endpoint
				mui.Column().Style(StCard, s.Gap(10)).Children(func() {
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						mui.Text("服务地址").Style(StSection)
						if inst.BridgeAvailable {
							renderStatusInline(ColSuccess, "Bridge 就绪")
						} else if inst.Running {
							renderStatusInline(ColWarning, "未加载节点")
						} else {
							renderStatusInline(ColTextSubtle, "离线")
						}
					})
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8)).Children(func() {
						mui.TextInput(a.ComfyEndpoint).Placeholder("http://127.0.0.1:8188").Style(s.Grow(1), s.Width(0), s.Height(28))
						mui.Button("测试连接").Style(StBtnSecondary).OnClick(func() {
							refreshed := comfydetect.Inspect(inst.RootDir, a.ComfyEndpoint.Peek())
							a.SetComfyInstance(&refreshed)
							if refreshed.BridgeAvailable {
								c.Toast("连接成功")
							} else if refreshed.Running {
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
										a.SetComfyInstance(inst)
										c.Toast("已移除")
									})
								} else {
									mui.Text("原有配置").Style(StMeta)
								}
							})
						}
					}
				})
			})
		})
	})

	// 3. Calm footer — developer sandbox helper only appears in Dev Mode with explicit tooltip
	mui.Row().Style(StModuleFooter).Children(func() {
		mui.Text(func() string {
			if msg := a.ComfyStatusMsg.Get(); msg != "" {
				return msg
			}
			return "仅管理 ComfyUI-Henjicc，不改动宿主环境"
		}).Style(StMeta)

		mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
			if a.DevCfg.Enabled {
				mui.Button("初始化模拟目录").Style(StBtnGhost).
					Tooltip("开发调试用：在空白目录生成模拟 ComfyUI 结构，用于演练节点部署与工作流发布，不改动正式环境").
					Disabled(a.ComfyBusy).
					OnClick(func() { a.createOrOpenSandboxComfy(c) })
			}
			mui.Dynamic(func() {
				if a.ComfyInstance.Get() != nil {
					mui.Button("配置工作流与模型 →").Style(StBtnPillSecondary).OnClick(func() {
						a.ActiveTab.Set("models")
					})
				}
			})
		})
	})
}

func (a *App) browseForComfyDir(c *mui.Context) {
	go func() {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
			Parent:    a.Win,
			Title:     "选择 ComfyUI 目录",
			Directory: true,
		})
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
			inst := comfydetect.Inspect(root, a.ComfyEndpoint.Peek())
			a.SetComfyInstance(&inst)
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
			inst := comfydetect.Inspect(paths[0], a.ComfyEndpoint.Peek())
			c.Post(func() {
				a.SetComfyInstance(&inst)
				c.Toast("已按正式目录接入")
			})
			return
		}
		root, err := comfydetect.InitSandboxRoot(paths[0])
		c.Post(func() {
			if err != nil {
				a.ComfyStatusMsg.Set("模拟目录初始化失败：" + err.Error())
				return
			}
			inst := comfydetect.Inspect(root, a.ComfyEndpoint.Peek())
			a.SetComfyInstance(&inst)
			a.ComfyStatusMsg.Set("模拟 ComfyUI 目录已就绪（仅用于开发演练）")
			c.Toast("模拟目录已就绪")
		})
	}()
}

func (a *App) browseExtraModelDir(c *mui.Context, inst *comfydetect.ComfyInstance) {
	go func() {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
			Parent:    a.Win,
			Title:     "选择模型根目录",
			Directory: true,
		})
		if err != nil || len(paths) == 0 {
			return
		}
		_, merr := comfyext.MountModelDir(inst.ExtraPathsFile, paths[0])
		c.Post(func() {
			if merr != nil {
				a.ComfyStatusMsg.Set("挂载失败：" + merr.Error())
				return
			}
			a.SetComfyInstance(inst)
			c.Toast("已挂载 " + filepath.Base(paths[0]))
		})
	}()
}

func (a *App) runInstallComfyNode(c *mui.Context, inst *comfydetect.ComfyInstance) {
	opts := comfyext.InstallNodeOptions{
		ComfyRoot:         inst.RootDir,
		AllowOverwriteGit: a.AllowOverwriteGit.Peek(),
	}
	if a.DevCfg.Enabled && a.DevCfg.ComfyNodeDir != "" {
		opts.LocalSourceDir = a.DevCfg.ComfyNodeDir
	}
	a.ComfyBusy.Set(true)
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
			refreshed := comfydetect.Inspect(inst.RootDir, a.ComfyEndpoint.Peek())
			a.SetComfyInstance(&refreshed)
			a.ComfyStatusMsg.Set("部署完成，重启 ComfyUI 后生效")
			c.Toast("节点部署完成")
		})
	}()
}
