package ui

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
)

func (a *App) scheduleSilentUpdateCheck(c *mui.Context) {
	if c == nil {
		return
	}
	go func() {
		time.Sleep(5 * time.Second)
		c.Post(func() {
			a.runUpdateCheck(c, true)
		})
	}()
}

func (a *App) runUpdateCheck(c *mui.Context, silent bool) {
	if c == nil || a.UpdateChecking.Peek() {
		return
	}
	a.UpdateChecking.Set(true)
	if !silent {
		a.UpdateError.Set("")
	}
	installedNodeVer := ""
	if inst := a.ComfyInstance.Peek(); inst != nil && inst.HenjiccInstalled {
		installedNodeVer = inst.HenjiccVersion
	}

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()

		pluginRes, pluginErr := updater.CheckPluginUpdate(ctx, AppVersion, "", nil)
		var nodeRes *updater.CheckResult
		if installedNodeVer != "" {
			nodeRes, _ = updater.CheckNodeUpdate(ctx, installedNodeVer, nil)
		}

		c.Post(func() {
			a.UpdateChecking.Set(false)
			if nodeRes != nil {
				a.NodeUpdate.Set(nodeRes)
			}
			if pluginErr != nil {
				if !silent {
					a.UpdateError.Set(pluginErr.Error())
				}
				return
			}
			a.PluginUpdate.Set(pluginRes)
			a.UpdateError.Set("")
			if !silent {
				if pluginRes != nil && pluginRes.HasUpdate {
					c.Toast("发现新版本 v" + pluginRes.LatestVersion)
				} else if nodeRes != nil && nodeRes.HasUpdate {
					c.Toast("发现 ComfyUI-Henjicc 节点新版 v" + nodeRes.LatestVersion)
				} else {
					c.Toast("当前已是最新版本")
				}
			}
		})
	}()
}

func (a *App) runDownloadAndLaunchUpdate(c *mui.Context) {
	res := a.PluginUpdate.Peek()
	if res == nil || !res.HasUpdate || res.Asset == nil || a.UpdateDownloading.Peek() {
		return
	}
	asset := *res.Asset
	a.UpdateDownloading.Set(true)
	a.UpdateProgressPct.Set(0)
	a.UpdateError.Set("")
	a.UpdateStatusText.Set("正在下载新版安装器…")

	go func() {
		cacheRoot, err := os.UserCacheDir()
		if err != nil || strings.TrimSpace(cacheRoot) == "" {
			cacheRoot = os.TempDir()
		}
		destDir := filepath.Join(cacheRoot, "henji-ai-ps-updates")
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
		defer cancel()

		downloadedPath, err := updater.DownloadVerifiedAsset(ctx, asset, ".exe", destDir, false, func(p updater.DownloadProgress) {
			c.Post(func() {
				switch p.Stage {
				case "verifying":
					a.UpdateProgressPct.Set(100)
					a.UpdateStatusText.Set("正在校验完整性…")
				case "ready":
					a.UpdateProgressPct.Set(100)
					a.UpdateStatusText.Set("校验通过，准备启动…")
				default:
					if p.TotalBytes > 0 {
						pct := int(p.BytesDone * 100 / p.TotalBytes)
						a.UpdateProgressPct.Set(pct)
						a.UpdateStatusText.Set(fmt.Sprintf("正在下载… %d%%", pct))
					}
				}
			})
		})
		if err != nil {
			c.Post(func() {
				a.UpdateDownloading.Set(false)
				a.UpdateStatusText.Set("")
				a.UpdateError.Set(err.Error())
			})
			return
		}

		// Gracefully pause/cancel any active model downloads so `.part` handles flush cleanly before handoff.
		a.mu.Lock()
		hadActiveDownloads := false
		for _, it := range a.Downloads.Peek() {
			if it.Cancel != nil {
				it.Cancel()
				hadActiveDownloads = true
			}
		}
		a.mu.Unlock()
		if hadActiveDownloads {
			time.Sleep(250 * time.Millisecond)
		}

		// Release the single-instance mutex BEFORE launching the new EXE so the new process
		// never collides with this process's lock and exits immediately.
		if a.ReleaseSingleInstance != nil {
			a.ReleaseSingleInstance()
		}

		if err := updater.VerifyAndLaunchInstaller(downloadedPath, asset.SHA256); err != nil {
			if a.ReacquireSingleInstance != nil {
				a.ReacquireSingleInstance()
			}
			c.Post(func() {
				a.UpdateDownloading.Set(false)
				a.UpdateStatusText.Set("")
				a.UpdateError.Set(err.Error())
			})
			return
		}

		c.Post(func() {
			a.UpdateDownloading.Set(false)
			a.UpdateStatusText.Set("已启动新版安装器")
			os.Exit(0)
		})
	}()
}

func (a *App) renderUpdateDialog(c *mui.Context) {
	mui.Dialog(a.UpdateDialogOpen, func(panel mui.Element) {
		panel.Style(
			s.Width(460), s.Padding(18), s.Gap(12),
			s.Background(ColCard), s.BorderWidth(1), s.BorderColor(ColBorderStrong), s.Radius(8),
		)

		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			mui.Text("版本与更新").Style(StTitle)
			mui.Button("关闭").Style(StBtnSecondary).Disabled(a.UpdateDownloading).OnClick(func() {
				a.UpdateDialogOpen.Set(false)
			})
		})

		mui.Column().Style(StSubCard, s.Gap(8)).Children(func() {
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
				mui.Text("当前安装器版本").Style(StMuted)
				mui.Text("v" + AppVersion).Style(StBody)
			})

			mui.Dynamic(func() {
				res := a.PluginUpdate.Get()
				if res == nil {
					if a.UpdateChecking.Get() {
						mui.Text("正在检查更新…").Style(StMeta)
					} else {
						mui.Text("点击下方按钮检查最新版本").Style(StMeta)
					}
					return
				}
				if res.HasUpdate {
					verTitle := "最新正式版"
					if res.Channel == "beta" {
						verTitle = "最新测试版"
					}
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						mui.Text(verTitle).Style(StMuted)
						renderStatusInline(ColBrand, "v"+res.LatestVersion)
					})
					if res.Entry != nil && strings.TrimSpace(res.Entry.Notes) != "" {
						notes := strings.TrimSpace(res.Entry.Notes)
						if runes := []rune(notes); len(runes) > 320 {
							notes = string(runes[:320]) + "…"
						}
						mui.Text(notes).Style(StMeta)
					}
				} else {
					label := "已是最新版本 (v" + AppVersion + ")"
					if res.LatestVersion != "" {
						if cmp, cmpErr := updater.CompareSemver(AppVersion, res.LatestVersion); cmpErr == nil && cmp == 0 {
							label = "已是最新版本 (v" + res.LatestVersion + ")"
						}
					}
					renderStatusInline(ColSuccess, label)
				}
			})

			mui.Dynamic(func() {
				nodeRes := a.NodeUpdate.Get()
				if nodeRes != nil && nodeRes.LatestVersion != "" {
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
						if nodeRes.HasUpdate {
							renderStatusInline(ColBrand, fmt.Sprintf("ComfyUI 节点可更新：v%s → v%s", nodeRes.CurrentVersion, nodeRes.LatestVersion))
							mui.Button("前往更新").Style(StBtnSecondary, s.Padding(3, 8), s.FontSize(11)).OnClick(func() {
								a.UpdateDialogOpen.Set(false)
								a.ActiveTab.Set("comfy")
							})
						} else {
							mui.Text("ComfyUI-Henjicc 最新版").Style(StMuted)
							mui.Text("v" + nodeRes.LatestVersion).Style(StMeta)
						}
					})
				}
			})

			mui.Dynamic(func() {
				if st := a.UpdateStatusText.Get(); st != "" {
					mui.Text(st).Style(StBody)
				}
				if errText := a.UpdateError.Get(); errText != "" {
					mui.Text(errText).Style(s.FontSize(11), s.TextColor(ColDangerText))
				}
			})
		})

		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
				mui.Button("访问官网").Style(StBtnSecondary).OnClick(func() {
					c.OpenURL(updater.SiteBaseURL + "/")
				})
				mui.Button("重新引导").Style(StBtnGhost).
					Tooltip("从头重新体验安装器新手引导流程").
					OnClick(func() { a.replayOnboarding() })
			})

			mui.Row().Style(s.Gap(8)).Children(func() {
				mui.Button(func() string {
					if a.UpdateChecking.Get() {
						return "检查中…"
					}
					return "重新检查"
				}).Style(StBtnSecondary).
					Disabled(func() bool { return a.UpdateChecking.Get() || a.UpdateDownloading.Get() }).
					OnClick(func() { a.runUpdateCheck(c, false) })

				mui.Dynamic(func() {
					res := a.PluginUpdate.Get()
					if res == nil || !res.HasUpdate {
						return
					}
					if res.Asset != nil {
						mui.PrimaryButton(func() string {
							if a.UpdateDownloading.Get() {
								return fmt.Sprintf("下载中 %d%%", a.UpdateProgressPct.Get())
							}
							return "下载并更新"
						}).Style(StBtnPrimary).
							Disabled(a.UpdateDownloading).
							OnClick(func() { a.runDownloadAndLaunchUpdate(c) })
					} else {
						mui.PrimaryButton("前往下载").Style(StBtnPrimary).OnClick(func() {
							c.OpenURL(updater.SiteBaseURL + "/#download")
						})
					}
				})
			})
		})
	})
}
