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
	// 1. Module Header
	mui.Row().Style(StModuleHeader).Children(func() {
		mui.Column().Style(s.Gap(2), s.Grow(1), s.Width(0)).Children(func() {
			mui.Text("ComfyUI 接入与配套节点").Style(StTitle)
			mui.Text("复用已有 ComfyUI，仅安装或更新 ComfyUI-Henjicc，不改动 PyTorch 与其他节点").Style(StMeta)
		})
		mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
			mui.Button("沙箱测试目录").Style(StBtnSecondary).
				Disabled(a.ComfyBusy).
				OnClick(func() { a.createOrOpenSandboxComfy(c) })
			mui.Button("选择目录").Style(StBtnSecondary).
				Disabled(a.ComfyBusy).
				OnClick(func() { a.browseForComfyDir(c) })
		})
	})

	// 2. Scrollable Body
	mui.ScrollView().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
		mui.Column().Style(StBodyPad).Children(func() {
			mui.Dynamic(func() {
				msg := a.ComfyStatusMsg.Get()
				if msg != "" {
					mui.Row().Style(StSubCard, s.Align(s.Center)).Children(func() {
						mui.Text(msg).Style(StMuted)
					})
				}

				inst := a.ComfyInstance.Get()
				if inst == nil {
					mui.Column().
						Style(s.Of(StDropZone, s.Padding(28, 20), s.Align(s.Center), s.Gap(10))).
						Children(func() {
							mui.Text("未自动检测到本机 ComfyUI").Style(StTitle)
							mui.Text("如果已有 ComfyUI（Desktop / Portable / Git 源码版），直接拖入目录或点击下方选择；尚未安装可前往官方下载干净版本。").Style(StMuted)
							mui.Row().Style(s.Gap(8), s.Padding(4, 0, 0, 0)).Children(func() {
								mui.PrimaryButton("选择已有 ComfyUI 目录").Style(StBtnPrimary).OnClick(func() { a.browseForComfyDir(c) })
								mui.Button("前往 ComfyUI 官方下载").Style(StBtnPillSecondary).OnClick(func() {
									c.OpenURL("https://www.comfy.org/download")
								})
							})
						})
					return
				}

				// Card 1: Detected ComfyUI & ComfyUI-Henjicc Node
				mui.Column().Style(StCard, s.Gap(12)).Children(func() {
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12)).Children(func() {
						mui.Column().Style(s.Gap(3), s.Grow(1), s.Width(0)).Children(func() {
							mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
								mui.Text(inst.Kind).Style(StSection)
								if inst.Version != "" {
									mui.Text("v" + inst.Version).Style(StPillNeutral)
								}
								if inst.Running {
									mui.Text("运行中").Style(StPillSuccess)
								} else {
									mui.Text("离线目录").Style(StPillNeutral)
								}
							})
							mui.Text(inst.RootDir).Style(StPath)
						})
						mui.Button("重新检测").Style(StBtnSecondary).Disabled(a.ComfyBusy).OnClick(func() {
							refreshed := comfydetect.Inspect(inst.RootDir, a.ComfyEndpoint.Peek())
							a.SetComfyInstance(&refreshed)
							c.Toast("已刷新 ComfyUI 状态")
						})
					})

					// Node row
					mui.Row().Style(StSubCard, s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12)).Children(func() {
						mui.Column().Style(s.Gap(3), s.Grow(1), s.Width(0)).Children(func() {
							mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
								mui.Text("配套节点：ComfyUI-Henjicc").Style(StBody)
								if inst.HenjiccInstalled {
									verLabel := "已安装"
									if inst.HenjiccVersion != "" {
										verLabel = "v" + inst.HenjiccVersion
									}
									mui.Text(verLabel).Style(StPillSuccess)
								} else {
									mui.Text("尚未安装").Style(StPillWarn)
								}
								if inst.HenjiccHasGit {
									mui.Text("Git 开发仓已保护").Style(StPillWarn)
								}
							})
							sourceDesc := "来源：Comfy Registry / 国内加速镜像"
							if a.DevCfg.Enabled && a.DevCfg.ComfyNodeDir != "" {
								sourceDesc = "来源：本地开发源（直连 ComfyUI-Henjicc 仓）"
							}
							mui.Text(sourceDesc).Style(StMeta)
						})

						btnLabel := "安装节点"
						if inst.HenjiccInstalled {
							btnLabel = "更新节点"
						}
						if a.ComfyBusy.Get() {
							btnLabel = "处理中…"
						}
						mui.PrimaryButton(btnLabel).Style(StBtnPrimary).
							Disabled(a.ComfyBusy.Get() || (inst.HenjiccHasGit && !a.AllowOverwriteGit.Get())).
							OnClick(func() { a.runInstallComfyNode(c, inst) })
					})

					if inst.HenjiccHasGit {
						mui.Row().Style(StNoticeWarn, s.Align(s.Center)).Children(func() {
							mui.Checkbox(a.AllowOverwriteGit, "检测到 custom_nodes/ComfyUI-Henjicc 含 .git，默认跳过覆盖（勾选解锁）")
						})
					}
				})

				// Card 2: Bridge Endpoint
				mui.Column().Style(StCard, s.Gap(8)).Children(func() {
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						mui.Text("桥接服务地址").Style(StSection)
						if inst.BridgeAvailable {
							mui.Text("Henji Bridge v1 就绪").Style(StPillSuccess)
						} else if inst.Running {
							mui.Text("ComfyUI 已运行 · 未加载 Bridge").Style(StPillWarn)
						} else {
							mui.Text("服务未启动（支持离线写入工作流）").Style(StMeta)
						}
					})
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8)).Children(func() {
						mui.TextInput(a.ComfyEndpoint).Placeholder("http://127.0.0.1:8188").Style(s.Grow(1), s.Width(0), s.Height(28))
						mui.Button("测试连接").Style(StBtnSecondary).OnClick(func() {
							refreshed := comfydetect.Inspect(inst.RootDir, a.ComfyEndpoint.Peek())
							a.SetComfyInstance(&refreshed)
							if refreshed.BridgeAvailable {
								c.Toast("连接成功：Henji Bridge v1 就绪")
							} else if refreshed.Running {
								c.Toast("已连接 ComfyUI，请先安装节点并重启 ComfyUI")
							} else {
								c.Toast("服务未响应，离线模式下仍可配置与下载模型")
							}
						})
					})
				})

				// Card 3: Zero-Copy Extra Model Paths
				mui.Column().Style(StCard, s.Gap(8)).Children(func() {
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						mui.Column().Style(s.Gap(2)).Children(func() {
							mui.Text("外部模型目录（零拷贝挂载）").Style(StSection)
							mui.Text("写入 extra_model_paths.yaml，无需复制已有大模型文件").Style(StMeta)
						})
						mui.Button("+ 挂载目录").Style(StBtnSecondary).OnClick(func() { a.browseExtraModelDir(c, inst) })
					})

					dirs := a.ComfyMountedDirs.Get()
					if len(dirs) == 0 {
						mui.Text("尚未挂载外部目录（当前仅扫描 ComfyUI 默认 models/ 目录）").Style(StMeta)
					} else {
						for _, d := range dirs {
							dirItem := d
							mui.Row().Style(StSubCard, s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
								mui.Column().Style(s.Gap(2), s.Grow(1), s.Width(0)).Children(func() {
									mui.Text(dirItem.BasePath).Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true))
									mui.Text(fmt.Sprintf("已识别 %d 个模型权重文件", dirItem.ModelCount)).Style(StMeta)
								})
								if dirItem.Managed {
									mui.Button("移除").Style(StBtnDangerGhost).OnClick(func() {
										if err := comfyext.UnmountModelDir(inst.ExtraPathsFile, dirItem.Key); err != nil {
											c.Toast("移除失败：" + err.Error())
											return
										}
										a.SetComfyInstance(inst)
										c.Toast("已移除外部目录挂载")
									})
								} else {
									mui.Text("用户原有配置").Style(StPillNeutral)
								}
							})
						}
					}
				})
			})
		})
	})

	// 3. Module Footer
	mui.Row().Style(StModuleFooter).Children(func() {
		mui.Text("仅管理 ComfyUI-Henjicc 与桥接配置，绝不改动宿主环境").Style(StMeta)
		mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
			mui.Button("返回：PS 插件").Style(StBtnPillSecondary).OnClick(func() { a.ActiveTab.Set("ps") })
			mui.PrimaryButton("下一步：工作流与模型 →").Style(StBtnPrimary).OnClick(func() { a.ActiveTab.Set("models") })
		})
	})
}

func (a *App) browseForComfyDir(c *mui.Context) {
	go func() {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
			Parent:    a.Win,
			Title:     "选择 ComfyUI 目录（支持 Desktop / Portable / 源码目录）",
			Directory: true,
		})
		if err != nil || len(paths) == 0 {
			return
		}
		root, ok := comfydetect.ResolveComfyRoot(paths[0])
		c.Post(func() {
			if !ok {
				a.ComfyStatusMsg.Set("所选目录未包含 main.py 或 custom_nodes/models 结构")
				c.Toast("未识别为 ComfyUI 目录")
				return
			}
			inst := comfydetect.Inspect(root, a.ComfyEndpoint.Peek())
			a.SetComfyInstance(&inst)
			a.ComfyStatusMsg.Set("")
			c.Toast("已接入 ComfyUI：" + filepath.Base(root))
		})
	}()
}

func (a *App) createOrOpenSandboxComfy(c *mui.Context) {
	go func() {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
			Parent:    a.Win,
			Title:     "选择空白测试目录初始化沙箱 ComfyUI",
			Directory: true,
		})
		if err != nil || len(paths) == 0 {
			return
		}
		// Ensure we don't accidentally treat an existing real ComfyUI with main.py as blank sandbox.
		if _, err := os.Stat(filepath.Join(paths[0], "main.py")); err == nil {
			inst := comfydetect.Inspect(paths[0], a.ComfyEndpoint.Peek())
			c.Post(func() {
				a.SetComfyInstance(&inst)
				c.Toast("检测到正式 ComfyUI 目录，已按正常模式接入")
			})
			return
		}
		root, err := comfydetect.InitSandboxRoot(paths[0])
		c.Post(func() {
			if err != nil {
				a.ComfyStatusMsg.Set("初始化沙箱目录失败：" + err.Error())
				return
			}
			inst := comfydetect.Inspect(root, a.ComfyEndpoint.Peek())
			a.SetComfyInstance(&inst)
			a.ComfyStatusMsg.Set("已加载隔离沙箱测试目录，可安全演练节点部署、挂载与工作流发布")
			c.Toast("沙箱测试目录已就绪")
		})
	}()
}

func (a *App) browseExtraModelDir(c *mui.Context, inst *comfydetect.ComfyInstance) {
	go func() {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
			Parent:    a.Win,
			Title:     "选择已有 AI 模型根目录（零拷贝挂载）",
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
			c.Toast("已零拷贝挂载：" + filepath.Base(paths[0]))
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
	a.ComfyStatusMsg.Set("正在部署 custom_nodes/ComfyUI-Henjicc…")

	go func() {
		err := comfyext.InstallOrUpdateNode(context.Background(), opts)
		c.Post(func() {
			a.ComfyBusy.Set(false)
			if err != nil {
				a.ComfyStatusMsg.Set("节点安装失败：" + err.Error())
				c.Toast("安装失败")
				return
			}
			refreshed := comfydetect.Inspect(inst.RootDir, a.ComfyEndpoint.Peek())
			a.SetComfyInstance(&refreshed)
			a.ComfyStatusMsg.Set("ComfyUI-Henjicc 已部署完成；如 ComfyUI 正在运行，重启后即可生效。")
			c.Toast("ComfyUI-Henjicc 部署完成")
		})
	}()
}
