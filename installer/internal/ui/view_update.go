package ui

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/diagnostics"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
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

// Configurable intervals for background update polling (overridable in tests).
var (
	updateInitialCheckDelay  = 1500 * time.Millisecond
	updatePeriodicCheckIntvl = 5 * time.Minute
	diagnosticsCopying       atomic.Bool
)

func (a *App) runCopyDiagnostics(c *mui.Context) {
	if c == nil || !diagnosticsCopying.CompareAndSwap(false, true) {
		return
	}

	psCompat := a.PsInstances.Peek()
	psUnsup := a.PsUnsupported.Peek()
	psInsts := make([]psdetect.PSInstance, 0, len(psCompat)+len(psUnsup))
	psInsts = append(psInsts, psCompat...)
	psInsts = append(psInsts, psUnsup...)
	psPre := a.PsPreflight.Peek()
	var comfyCopy *comfydetect.ComfyInstance
	if cur := a.ComfyInstance.Peek(); cur != nil {
		cp := *cur
		comfyCopy = &cp
	}
	var pluginUpdCopy *updater.CheckResult
	if cur := a.PluginUpdate.Peek(); cur != nil {
		cp := *cur
		pluginUpdCopy = &cp
	}
	var nodeUpdCopy *updater.CheckResult
	if cur := a.NodeUpdate.Peek(); cur != nil {
		cp := *cur
		nodeUpdCopy = &cp
	}

	in := diagnostics.SnapshotInput{
		AppVersion:       AppVersion,
		Platform:         updater.CurrentInstallerPlatformKey(),
		PSInstances:      psInsts,
		PsPreflight:      psPre,
		ComfyInstance:    comfyCopy,
		ComfyEndpoint:    a.ComfyEndpoint.Peek(),
		MountedDirsCount: len(a.ComfyMountedDirs.Peek()),
		PluginUpdate:     pluginUpdCopy,
		NodeUpdate:       nodeUpdCopy,
		UpdateError:      a.UpdateError.Peek(),
	}

	go func() {
		defer diagnosticsCopying.Store(false)
		ctx, cancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
		defer cancel()

		report := diagnostics.BuildReport(ctx, in)
		c.Post(func() {
			c.WriteClipboardThen(report, func(err error) {
				if err != nil {
					c.Toast("复制失败：" + err.Error())
					return
				}
				c.Toast("已复制环境诊断信息")
			})
		})
	}()
}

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
	ctx, cancel := context.WithCancel(context.Background())
	mui.OnCleanup(cancel)

	delay := updateInitialCheckDelay
	interval := updatePeriodicCheckIntvl
	go func() {
		if delay > 0 {
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
		}
		c.Post(func() {
			if ctx.Err() != nil {
				return
			}
			a.runUpdateCheck(c, true)
		})

		if interval <= 0 {
			return
		}
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				c.Post(func() {
					if ctx.Err() != nil || a.UpdateChecking.Peek() || a.UpdateDownloading.Peek() {
						return
					}
					a.runUpdateCheck(c, true)
				})
			}
		}
	}()
}

func (a *App) maybeShowUpdateFloatingCard() {
	if a.UpdateDialogOpen.Peek() || a.ResetDialogOpen.Peek() || a.UpdateDownloading.Peek() {
		return
	}
	pluginRes := a.PluginUpdate.Peek()
	nodeRes := a.NodeUpdate.Peek()
	pluginNew := pluginRes != nil && pluginRes.HasUpdate &&
		strings.TrimSpace(pluginRes.LatestVersion) != "" &&
		pluginRes.LatestVersion != a.DismissedPluginVer
	nodeNew := nodeRes != nil && nodeRes.HasUpdate &&
		strings.TrimSpace(nodeRes.LatestVersion) != "" &&
		nodeRes.LatestVersion != a.DismissedNodeVer
	if pluginNew || nodeNew {
		a.UpdateToastOpen.Set(true)
	}
}

func (a *App) dismissUpdateFloatingCard() {
	if pluginRes := a.PluginUpdate.Peek(); pluginRes != nil && pluginRes.HasUpdate && strings.TrimSpace(pluginRes.LatestVersion) != "" {
		a.DismissedPluginVer = pluginRes.LatestVersion
	}
	if nodeRes := a.NodeUpdate.Peek(); nodeRes != nil && nodeRes.HasUpdate && strings.TrimSpace(nodeRes.LatestVersion) != "" {
		a.DismissedNodeVer = nodeRes.LatestVersion
	}
	a.UpdateToastOpen.Set(false)
}

func (a *App) runUpdateCheck(c *mui.Context, silent bool) {
	if c == nil || a.UpdateChecking.Peek() || a.UpdateDownloading.Peek() {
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
				} else {
					a.maybeShowUpdateFloatingCard()
				}
				return
			}
			a.PluginUpdate.Set(pluginRes)
			a.UpdateError.Set("")
			if silent {
				a.maybeShowUpdateFloatingCard()
				return
			}
			if pluginRes != nil && pluginRes.HasUpdate {
				c.Toast("发现新版本 v" + pluginRes.LatestVersion)
			} else if nodeRes != nil && nodeRes.HasUpdate {
				c.Toast("发现 ComfyUI-Henjicc 节点新版 v" + nodeRes.LatestVersion)
			} else {
				c.Toast("当前已是最新版本")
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

		downloadedPath, err := updater.DownloadVerifiedAsset(ctx, asset, updater.ExpectedInstallerExt(), destDir, false, func(p updater.DownloadProgress) {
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

		// Gracefully pause any active model downloads so `.part` handles flush cleanly before handoff.
		if a.dlMgr != nil && a.dlMgr.PauseAllAndWait(2*time.Second) > 0 {
			c.Post(func() { a.syncDownloadsFromManager() })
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

func (a *App) renderUpdateFloatingCard(c *mui.Context) {
	mui.Show(a.UpdateToastOpen, func() {
		mui.Overlay(func() {
			mui.Column().Style(
				s.Position(s.Absolute),
				s.Left(14),
				s.Bottom(14),
				s.Width(252),
				s.Padding(11, 13),
				s.Gap(10),
				s.Radius(8),
				s.Background(s.Hex("#1E222D")),
				s.BorderWidth(1),
				s.BorderColor(ColCardSelBorder),
				s.Shadow(floatingCardShadows),
				stFloatingCardAnim,
			).Children(func() {
				mui.Dynamic(func() {
					pluginRes := a.PluginUpdate.Get()
					nodeRes := a.NodeUpdate.Get()
					hasPluginUpdate := pluginRes != nil && pluginRes.HasUpdate && strings.TrimSpace(pluginRes.LatestVersion) != ""
					hasNodeUpdate := nodeRes != nil && nodeRes.HasUpdate && strings.TrimSpace(nodeRes.LatestVersion) != ""
					if !hasPluginUpdate && !hasNodeUpdate {
						return
					}

					title := "发现新版本"
					if hasPluginUpdate {
						title = "发现新版本 v" + pluginRes.LatestVersion
					} else if hasNodeUpdate {
						title = "节点有新版 v" + nodeRes.LatestVersion
					}

					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6)).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(6), s.Grow(1), s.Width(0)).Children(func() {
							renderDot(ColBrand)
							mui.Text(title).Style(
								s.FontSize(12), s.FontWeight(s.Semibold), s.TextColor(ColText), s.NoWrap(true),
							).TooltipTruncated()
						})
						mui.Button("×").
							Style(StBtnGhost, s.Height(20), s.Padding(0, 6), s.FontSize(13)).
							Tooltip("本次不再提醒此版本").
							OnClick(func() { a.dismissUpdateFloatingCard() })
					})

					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.End), s.Gap(6)).Children(func() {
						mui.Button("查看详情").Style(StBtnCardSecondary).OnClick(func() {
							a.UpdateToastOpen.Set(false)
							a.UpdateDialogOpen.Set(true)
						})
						mui.PrimaryButton("立即更新").Style(StBtnCardPrimary).OnClick(func() {
							a.UpdateToastOpen.Set(false)
							if hasPluginUpdate {
								a.UpdateDialogOpen.Set(true)
								if pluginRes.Asset != nil {
									a.runDownloadAndLaunchUpdate(c)
								} else {
									a.openExternalURL(c, updater.SiteBaseURL+"/#download")
								}
								return
							}
							a.ActiveTab.Set("comfy")
							inst := a.ComfyInstance.Peek()
							if inst == nil {
								return
							}
							if inst.HenjiccHasGit && !a.AllowOverwriteGit.Peek() {
								c.Toast("检测到 .git 保护，请先解锁后再更新节点")
								return
							}
							a.runInstallComfyNode(c, inst)
						})
					})
				})
			})
		})
	})
}

func (a *App) renderUpdateDialog(c *mui.Context) {
	AnimatedDialog(a.UpdateDialogOpen, func(panel mui.Element) {
		panel.Style(s.Width(480))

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
				if st := a.UpdateStatusText.Get(); st != "" {
					mui.Text(st).Style(StBody)
				}
			})
			mui.Show(a.UpdateDownloading, func() {
				mui.Box().Style(
					s.Width(s.Fill),
					s.Height(5),
					s.Radius(3),
					s.Background(ColInput),
					s.BorderWidth(1),
					s.BorderColor(ColBorder),
					s.Overflow(s.Clip),
				).Children(func() {
					mui.Box().Style(
						s.Height(s.Fill),
						s.Radius(3),
						s.Background(ColAccent),
						s.Width(func() s.Length {
							pct := a.UpdateProgressPct.Get()
							if pct < 0 {
								pct = 0
							} else if pct > 100 {
								pct = 100
							}
							return s.Percent(float32(pct))
						}),
						mui.Animate(trProgressFill),
					)
				})
			})
			mui.Dynamic(func() {
				if errText := a.UpdateError.Get(); errText != "" {
					mui.Text(errText).Style(s.FontSize(11), s.TextColor(ColDangerText))
				}
			})
		})

		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
				mui.Button("重新引导").Style(StBtnGhost).
					Tooltip("从头重新体验安装器新手引导流程").
					OnClick(func() { a.replayOnboarding() })

				mui.ButtonBase().
					Label("复制诊断").
					Style(StBtnGhost, s.Gap(4)).
					Tooltip("复制脱敏的硬件与环境诊断信息，便于排查问题").
					OnClick(func() { a.runCopyDiagnostics(c) }).
					Children(func() {
						if svgCopy != nil {
							mui.Icon(svgCopy).Style(s.Width(11), s.Height(11))
						}
						mui.Text("复制诊断").Style(s.NoWrap(true), s.MaxLines(1))
					})

				mui.Button("重置数据").
					Style(StBtnDangerGhost, s.FontSize(11)).
					Disabled(a.UpdateDownloading).
					OnClick(func() { a.openResetDialog() })
			})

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
