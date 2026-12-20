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

const (
	AboutAuthorName  = "痕继痕迹 (henjicc)"
	AboutLicenseName = "GPL-3.0"
	AboutProductURL  = updater.SiteBaseURL + "/"
	AboutAuthorURL   = "https://www.henjihenji.com/"
	AboutGitHubURL   = "https://github.com/henjicc/henji-ai-ps"
	AboutBilibiliURL = "https://space.bilibili.com/39337803"
)

func (a *App) openExternalURL(c *mui.Context, u string) {
	if a.openURL != nil {
		a.openURL(u)
		return
	}
	if c != nil {
		c.OpenURL(u)
	}
}

func (a *App) scheduleSilentUpdateCheck(c *mui.Context) {
	if c == nil {
		return
	}
	delay := 5 * time.Second
	if a.AfterUpdate {
		delay = 300 * time.Millisecond
	}
	go func() {
		time.Sleep(delay)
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

	checkPluginFn := a.checkPluginUpdate
	if checkPluginFn == nil {
		checkPluginFn = func(ctx context.Context, currentVersion string) (*updater.CheckResult, error) {
			return updater.CheckPluginUpdate(ctx, currentVersion, "", nil)
		}
	}
	checkNodeFn := a.checkNodeUpdate
	if checkNodeFn == nil {
		checkNodeFn = func(ctx context.Context, installedVersion string) (*updater.CheckResult, error) {
			return updater.CheckNodeUpdate(ctx, installedVersion, nil)
		}
	}

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()

		pluginRes, pluginErr := checkPluginFn(ctx, AppVersion)
		var nodeRes *updater.CheckResult
		if installedNodeVer != "" {
			nodeRes, _ = checkNodeFn(ctx, installedNodeVer)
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
	a.UpdateStatusText.Set("正在下载更新…")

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
					a.UpdateStatusText.Set("正在应用更新并自动重启…")
				default:
					if p.TotalBytes > 0 {
						pct := int(p.BytesDone * 100 / p.TotalBytes)
						a.UpdateProgressPct.Set(pct)
						a.UpdateStatusText.Set(fmt.Sprintf("正在下载更新… %d%%", pct))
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

		selfExe, err := os.Executable()
		if err != nil || strings.TrimSpace(selfExe) == "" {
			c.Post(func() {
				a.UpdateDownloading.Set(false)
				a.UpdateStatusText.Set("")
				a.UpdateError.Set("无法定位当前程序路径，请重试")
			})
			return
		}

		c.Post(func() {
			a.UpdateStatusText.Set("正在应用更新并自动重启…")
		})

		// Release AppMutex BEFORE spawning the headless OTA applier so the relaunched
		// updated process never collides with this process's single-instance lock.
		if a.ReleaseSingleInstance != nil {
			a.ReleaseSingleInstance()
		}

		if err := updater.VerifyAndLaunchOTAUpdate(downloadedPath, asset.SHA256, selfExe, AppVersion); err != nil {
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
			a.UpdateStatusText.Set("正在应用更新并自动重启…")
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
			mui.Text("关于与更新").Style(StTitle)
			mui.Button("关闭").Style(StBtnSecondary).Disabled(a.UpdateDownloading).OnClick(func() {
				a.UpdateDialogOpen.Set(false)
			})
		})

		// Compact brand & author metadata card
		mui.Column().Style(StSubCard, s.Padding(12, 14), s.Gap(10)).Children(func() {
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(10)).Children(func() {
				if svgBrandTile != nil {
					mui.Image(svgBrandTile).Style(s.Width(28), s.Height(28))
				}
				mui.Column().Style(s.Grow(1), s.Width(0), s.Gap(2)).Children(func() {
					mui.Text(AppTitle).Style(StSection, s.NoWrap(true))
					mui.Text(fmt.Sprintf("v%s · %s · %s", AppVersion, AboutLicenseName, AboutAuthorName)).
						Style(s.FontSize(11), s.TextColor(ColTextMuted), s.NoWrap(true))
				})
			})

			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(6)).Children(func() {
				mui.Button("产品官网").Style(StAboutLinkBtn).OnClick(func() {
					a.openExternalURL(c, AboutProductURL)
				})
				mui.Button("作者主页").Style(StAboutLinkBtn).OnClick(func() {
					a.openExternalURL(c, AboutAuthorURL)
				})
				mui.Button("GitHub").Style(StAboutLinkBtn).OnClick(func() {
					a.openExternalURL(c, AboutGitHubURL)
				})
				mui.Button("B站").Style(StAboutLinkBtn).OnClick(func() {
					a.openExternalURL(c, AboutBilibiliURL)
				})
			})
		})

		// Update status, release notes, node update notice, progress bar & error state
		mui.Column().Style(StSubCard, s.Gap(8)).Children(func() {
			mui.Dynamic(func() {
				res := a.PluginUpdate.Get()
				if res == nil {
					if a.UpdateChecking.Get() {
						mui.Text("正在检查更新…").Style(StMeta)
					} else if a.UpdateError.Get() == "" {
						mui.Text("点击下方「检查更新」获取最新版本").Style(StMeta)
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
				downloading := a.UpdateDownloading.Get()
				pct := a.UpdateProgressPct.Get()
				if st := a.UpdateStatusText.Get(); st != "" {
					mui.Text(st).Style(StBody)
				}
				if downloading {
					progress := float64(pct) / 100.0
					if progress < 0 {
						progress = 0
					} else if progress > 1 {
						progress = 1
					}
					mui.ProgressBar(progress).Style(s.Width(s.Fill), s.Height(4))
				}
				if errText := a.UpdateError.Get(); errText != "" {
					mui.Text(errText).Style(s.FontSize(11), s.TextColor(ColDangerText))
				}
			})
		})

		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
			mui.Button("重新引导").Style(StBtnGhost).
				Tooltip("从头重新体验安装器新手引导流程").
				OnClick(func() { a.replayOnboarding() })

			mui.Row().Style(s.Gap(8)).Children(func() {
				mui.Button(func() string {
					if a.UpdateChecking.Get() {
						return "检查中…"
					}
					if a.PluginUpdate.Get() != nil {
						return "重新检查"
					}
					return "检查更新"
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
							return "立即更新"
						}).Style(StBtnPrimary).
							Disabled(a.UpdateDownloading).
							OnClick(func() { a.runDownloadAndLaunchUpdate(c) })
					} else {
						mui.PrimaryButton("前往下载").Style(StBtnPrimary).OnClick(func() {
							a.openExternalURL(c, updater.SiteBaseURL+"/#download")
						})
					}
				})
			})
		})
	})
}
