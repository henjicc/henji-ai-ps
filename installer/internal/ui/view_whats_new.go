package ui

import (
	"fmt"
	"strings"
	"sync"
	"time"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/companionsync"
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
	"github.com/henjicc/henji-ai-ps/installer/internal/userprefs"
)

const (
	QQGroupURL   = "https://qm.qq.com/q/KZgLVmDI4g"
	ChangelogURL = AboutGitHubURL + "/blob/main/CHANGELOG.md"
)

var (
	trWhatsNewScene = &mui.Transition{
		Animation: mui.Animation{Duration: 360 * time.Millisecond, Ease: mui.EaseOut},
		Opacity:   true,
		Pose:      true,
		Colors:    true,
		Width:     true,
	}
	trWhatsNewSlideEnter = &mui.Transition{
		Animation: mui.Animation{Duration: 220 * time.Millisecond, Ease: mui.EaseOut},
		Opacity:   true,
		Pose:      true,
	}
	trWhatsNewDot = &mui.Transition{
		Animation: mui.Animation{Duration: 200 * time.Millisecond, Ease: mui.EaseOut},
		Width:     true,
		Colors:    true,
	}
)

type whatsNewSlide struct {
	Title       string
	Desc        string
	Notice      string
	JumpLabel   string
	JumpTab     string
	JumpSection string
	Scene       func(*App)
}

var whatsNewSlides = []whatsNewSlide{
	{
		Title:     "全新 .hjps 扩展体系",
		Desc:      "双击或拖入 .hjps 扩展包即可安装，支持自定义服务商、MCP 与 Photoshop 扩展工具。",
		JumpLabel: "去看看扩展",
		JumpTab:   "services",
		Scene:     (*App).renderWhatsNewSceneExtensions,
	},
	{
		Title:     "更干净的三页签管理器",
		Desc:      "顶部居中切换 Photoshop、ComfyUI 与扩展服务，去掉冗余嵌套边框，常用操作一步直达。",
		JumpLabel: "查看 ComfyUI",
		JumpTab:   "comfy",
		Scene:     (*App).renderWhatsNewSceneThreeTabs,
	},
	{
		Title:     "密钥与模型配置直通 PS 悬浮窗",
		Desc:      "在管理器中配置云端 API Key 与模型开关，与 Photoshop 悬浮窗实时共享凭据。",
		JumpLabel: "去配置密钥",
		JumpTab:   "services",
		Scene:     (*App).renderWhatsNewSceneLiveSync,
	},
}

func (a *App) whatsNewSlidesForKind(kind whatsNewKind) []whatsNewSlide {
	if kind == whatsNewKindMinor && len(currentReleaseHighlights.Items) > 0 {
		slides := make([]whatsNewSlide, 0, len(currentReleaseHighlights.Items))
		for _, item := range currentReleaseHighlights.Items {
			slides = append(slides, whatsNewSlide{
				Title:       item.Title,
				Desc:        item.Desc,
				Notice:      item.Notice,
				JumpLabel:   item.ActionLabel,
				JumpTab:     item.ActionTab,
				JumpSection: item.ActionSection,
				Scene:       item.Scene,
			})
		}
		return slides
	}
	return whatsNewSlides
}

func (a *App) currentWhatsNewSlides() []whatsNewSlide {
	kind := whatsNewKindIntro
	if a.WhatsNewKind != nil {
		kind = a.WhatsNewKind.Peek()
	}
	return a.whatsNewSlidesForKind(kind)
}

type whatsNewKind string

const (
	whatsNewKindIntro whatsNewKind = "intro"
	whatsNewKindMinor whatsNewKind = "minor"
)

func sameMajorMinor(a, b string) bool {
	va, errA := updater.ParseSemverCore(a)
	vb, errB := updater.ParseSemverCore(b)
	if errA != nil || errB != nil {
		return false
	}
	return va.Major == vb.Major && va.Minor == vb.Minor
}

func sameVersion(a, b string) bool {
	if cmp, err := updater.CompareSemver(a, b); err == nil {
		return cmp == 0
	}
	return strings.TrimSpace(a) == strings.TrimSpace(b)
}

func hasCurrentMinorHighlights() bool {
	cur, err := updater.ParseSemverCore(AppVersion)
	if err != nil || cur.Patch <= 0 {
		return false
	}
	if len(currentReleaseHighlights.Items) == 0 {
		return false
	}
	cmp, err := updater.CompareSemver(currentReleaseHighlights.Version, AppVersion)
	return err == nil && cmp == 0
}

func formatWhatsNewVersionBadge(updatedFrom, current string) string {
	cur := strings.TrimPrefix(strings.TrimSpace(current), "v")
	from := strings.TrimPrefix(strings.TrimSpace(updatedFrom), "v")
	if from != "" && from != cur {
		return fmt.Sprintf("v%s → v%s", from, cur)
	}
	return "v" + cur
}

func formatWhatsNewUpdateTitle(from, current string) string {
	cur := strings.TrimPrefix(strings.TrimSpace(current), "v")
	src := strings.TrimPrefix(strings.TrimSpace(from), "v")
	if src == "" || sameVersion(from, current) {
		return fmt.Sprintf("已更新到 v%s", cur)
	}
	return fmt.Sprintf("已从 v%s 更新到 v%s", src, cur)
}

func (a *App) whatsNewSourceVersion() string {
	if from := strings.TrimSpace(a.UpdatedFrom); from != "" {
		return from
	}
	if a.whatsNewSeenCaptured {
		return a.whatsNewPriorSeenVersion
	}
	return strings.TrimSpace(a.Prefs.LastSeenWhatsNewVersion)
}

func (a *App) resolveWhatsNewKind() whatsNewKind {
	src := a.whatsNewSourceVersion()
	if src == "" || !sameMajorMinor(src, AppVersion) || !hasCurrentMinorHighlights() {
		return whatsNewKindIntro
	}
	return whatsNewKindMinor
}

// ShouldShowWhatsNewOnStartup reports whether the release highlights dialog should appear once on launch.
func (a *App) ShouldShowWhatsNewOnStartup() bool {
	if a.skipAutoScan || a.NoPrefs {
		return false
	}
	if a.AfterUpdate {
		return true
	}
	return !sameVersion(a.Prefs.LastSeenWhatsNewVersion, AppVersion)
}

func (a *App) markWhatsNewSeen() {
	if !a.whatsNewSeenCaptured {
		a.whatsNewPriorSeenVersion = strings.TrimSpace(a.Prefs.LastSeenWhatsNewVersion)
		a.whatsNewSeenCaptured = true
	}
	cur := strings.TrimSpace(AppVersion)
	if !a.NoPrefs && strings.TrimSpace(a.Prefs.LastSeenWhatsNewVersion) != cur {
		a.Prefs.LastSeenWhatsNewVersion = cur
		_ = userprefs.Save(a.Prefs)
	}
}

func (a *App) isWhatsNewFirstInstall() bool {
	if a.AfterUpdate || strings.TrimSpace(a.UpdatedFrom) != "" {
		return false
	}
	priorSeen := strings.TrimSpace(a.Prefs.LastSeenWhatsNewVersion)
	if a.whatsNewSeenCaptured {
		priorSeen = a.whatsNewPriorSeenVersion
	}
	if priorSeen != "" {
		return false
	}
	return !a.hasAnyInstalledPS()
}

// OpenWhatsNew opens the release highlights dialog, resolves intro vs minor kind,
// records current version seen, and starts the phase driver.
func (a *App) OpenWhatsNew() {
	a.markWhatsNewSeen()
	kind := a.resolveWhatsNewKind()
	if a.WhatsNewKind != nil {
		a.WhatsNewKind.Set(kind)
	}
	a.WhatsNewSlide.Set(0)
	a.WhatsNewPhase.Set(0)
	if a.WhatsNewRev != nil {
		a.WhatsNewRev.Set(a.WhatsNewRev.Peek() + 1)
	}
	a.WhatsNewOpen.Set(true)
	a.startWhatsNewPhaseLoop()
}

// DismissWhatsNew closes the release highlights dialog and stops the phase driver.
func (a *App) DismissWhatsNew() {
	a.stopWhatsNewPhaseLoop()
	a.WhatsNewOpen.Set(false)
	a.markWhatsNewSeen()
}

func (a *App) setWhatsNewSlide(idx int) {
	slides := a.currentWhatsNewSlides()
	if idx < 0 {
		idx = 0
	}
	if idx >= len(slides) {
		idx = len(slides) - 1
	}
	a.WhatsNewSlide.Set(idx)
	a.WhatsNewPhase.Set(0)
}

func (a *App) startWhatsNewPhaseLoop() {
	if a.skipAutoScan {
		return
	}
	a.mu.Lock()
	if a.whatsNewAnimStop != nil {
		a.mu.Unlock()
		return
	}
	stopCh := make(chan struct{})
	var stopOnce sync.Once
	a.whatsNewAnimToken++
	token := a.whatsNewAnimToken
	a.whatsNewAnimStop = func() { stopOnce.Do(func() { close(stopCh) }) }
	a.mu.Unlock()

	go func() {
		ticker := time.NewTicker(820 * time.Millisecond)
		defer ticker.Stop()
		defer func() {
			a.mu.Lock()
			if a.whatsNewAnimToken == token {
				a.whatsNewAnimStop = nil
			}
			a.mu.Unlock()
		}()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				if !a.WhatsNewOpen.Peek() {
					return
				}
				a.mu.Lock()
				uiCtx := a.dlUI
				a.mu.Unlock()
				if uiCtx == nil {
					continue
				}
				uiCtx.Post(func() {
					if !a.WhatsNewOpen.Peek() {
						return
					}
					a.WhatsNewPhase.Set((a.WhatsNewPhase.Peek() + 1) % 6)
				})
			}
		}
	}()
}

func (a *App) stopWhatsNewPhaseLoop() {
	a.mu.Lock()
	stopFn := a.whatsNewAnimStop
	a.whatsNewAnimStop = nil
	a.mu.Unlock()
	if stopFn != nil {
		stopFn()
	}
}

func (a *App) jumpFromWhatsNew(tab, section string) {
	a.DismissWhatsNew()
	switch tab {
	case "services":
		a.RefreshServices()
		if section != "" {
			a.selectServiceSection(section)
		}
		a.ActiveTab.Set("services")
	case "comfy":
		if section != "" {
			a.ComfySection.Set(section)
		} else {
			a.ComfySection.Set("connect")
		}
		a.ActiveTab.Set("comfy")
	}
}

func (a *App) renderWhatsNewDialog(c *mui.Context) {
	mui.Dynamic(func() {
		if !a.WhatsNewOpen.Get() {
			a.stopWhatsNewPhaseLoop()
		}
	})

	AnimatedDialog(a.WhatsNewOpen, func(panel mui.Element) {
		panel.Style(
			s.Width(684),
			s.Padding(20, 24, 18, 24),
			s.Gap(16),
			s.Radius(16),
			s.Background(s.Hex("#141519")),
			s.BorderWidth(1),
			s.BorderColor(s.RGBA(255, 255, 255, 0.09)),
		)

		mui.Dynamic(func() {
			_ = a.WhatsNewRev.Get()
			a.renderWhatsNewContent(c, a.WhatsNewKind.Get())
		})
	})
}

func (a *App) renderWhatsNewContent(c *mui.Context, kind whatsNewKind) {
	isMinor := kind == whatsNewKindMinor
	firstInstall := !isMinor && a.isWhatsNewFirstInstall()
	slides := a.whatsNewSlidesForKind(kind)
	multiPage := len(slides) > 1

	// Header: Brand icon + Title (+ Version pill on first install) + Close icon
	mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12)).Children(func() {
		mui.Row().Style(s.Align(s.Center), s.Gap(10), s.Grow(1), s.Width(0)).Children(func() {
			if svgBrandTile != nil {
				mui.Image(svgBrandTile).Style(s.Width(24), s.Height(24), s.NoShrink(true))
			}
			if firstInstall {
				mui.Text("欢迎使用 "+AppTitle).Style(
					s.FontSize(16), s.FontWeight(s.Semibold), s.TextColor(ColText), s.NoWrap(true),
				)
				verBadge := formatWhatsNewVersionBadge(a.UpdatedFrom, AppVersion)
				mui.Text(verBadge).Style(
					s.Padding(2, 8), s.Radius(6), s.FontSize(11), s.FontWeight(s.Medium), s.NoWrap(true),
					s.Background(s.RGBA(20, 115, 230, 0.16)), s.TextColor(ColLink),
				)
			} else {
				mui.Text(formatWhatsNewUpdateTitle(a.whatsNewSourceVersion(), AppVersion)).Style(
					s.FontSize(16), s.FontWeight(s.Semibold), s.TextColor(ColText), s.NoWrap(true),
				)
			}
		})
		renderIconButton(svgClose, "关闭", StBtnIcon, func() { a.DismissWhatsNew() })
	})

	// Body: Left animated showcase + Right persistent QQ Group QR (Style A)
	mui.Row().Style(s.Width(s.Fill), s.Align(s.Stretch), s.Gap(20)).Children(func() {
		// Left column: Animated illustration stage + concise caption + dots & direct-jump CTA
		mui.Column().Style(s.Grow(1), s.Width(0), s.Gap(12)).Children(func() {
			// Hero animated illustration stage
			mui.Box().Style(
				s.Width(s.Fill),
				s.Height(222),
				s.Radius(12),
				s.Background(s.Hex("#0C0D11")),
				s.BorderWidth(1),
				s.BorderColor(s.RGBA(255, 255, 255, 0.065)),
				s.Overflow(s.Clip),
				s.Align(s.Center),
				s.Justify(s.Center),
			).Children(func() {
				mui.DynamicOn(a.WhatsNewSlide.Get, func(slideIdx int) {
					if slideIdx < 0 || slideIdx >= len(slides) {
						slideIdx = 0
					}
					slide := slides[slideIdx]
					mui.Box().Style(
						s.Width(s.Fill),
						s.Height(s.Fill),
						s.Padding(14, 16),
						s.Align(s.Center),
						s.Justify(s.Center),
						mui.Animate(trWhatsNewSlideEnter),
						s.Enter(s.Opacity(0), s.X(14)),
					).Children(func() {
						if slide.Scene != nil {
							slide.Scene(a)
						} else {
							a.renderWhatsNewSceneFallback()
						}
					})
				})
			})

			// Caption: title + optional step counter + concise description + optional warning line
			mui.Dynamic(func() {
				idx := a.WhatsNewSlide.Get()
				if idx < 0 || idx >= len(slides) {
					idx = 0
				}
				slide := slides[idx]
				mui.Column().Style(s.Width(s.Fill), s.Gap(5), s.MinHeight(54)).Children(func() {
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
						mui.Text(slide.Title).Style(s.FontSize(15), s.FontWeight(s.Semibold), s.TextColor(ColText))
						if multiPage {
							mui.Text(fmt.Sprintf("%d / %d", idx+1, len(slides))).Style(
								s.FontSize(11), s.TextColor(ColTextSubtle), s.NoWrap(true),
							)
						}
					})
					mui.Text(slide.Desc).Style(s.FontSize(12), s.TextColor(ColTextMuted))
					if notice := strings.TrimSpace(slide.Notice); notice != "" {
						mui.Text(notice).Style(s.FontSize(12), s.TextColor(ColWarningText))
					}
				})
			})

			// Left bottom row: clickable pill dots (multi-page only) + contextual quick-jump button
			mui.Row().Style(s.Width(s.Fill), s.MinHeight(28), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10)).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
					if !multiPage {
						return
					}
					for i := range slides {
						pageIdx := i
						mui.ButtonBase().Key(fmt.Sprintf("wn-dot-%d", pageIdx)).
							Label(fmt.Sprintf("第 %d 页", pageIdx+1)).
							Style(s.Dynamic(func() s.Attr {
								active := a.WhatsNewSlide.Get() == pageIdx
								w := float32(6)
								bg := s.RGBA(255, 255, 255, 0.2)
								if active {
									w = 22
									bg = ColAccentHover
								}
								return s.Of(
									s.Width(w),
									s.Height(6),
									s.Radius(3),
									s.Background(bg),
									s.Cursor(s.CursorPointer),
									s.Hover(s.Background(ColAccentHover)),
									mui.Animate(trWhatsNewDot),
								)
							})).
							OnClick(func() { a.setWhatsNewSlide(pageIdx) })
					}
				})

				if !firstInstall {
					mui.Dynamic(func() {
						idx := a.WhatsNewSlide.Get()
						if idx < 0 || idx >= len(slides) {
							idx = 0
						}
						slide := slides[idx]
						if slide.JumpLabel == "" {
							return
						}
						mui.ButtonBase().Label(slide.JumpLabel).
							Style(
								s.Height(28),
								s.Padding(0, 11),
								s.Radius(7),
								s.Align(s.Center),
								s.Gap(5),
								s.Background(s.RGBA(20, 115, 230, 0.16)),
								s.TextColor(ColLink),
								s.FontSize(12),
								s.FontWeight(s.Medium),
								s.Cursor(s.CursorPointer),
								s.Hover(s.Background(s.RGBA(20, 115, 230, 0.26)), s.TextColor(s.Hex("#9CD0FF"))),
								s.Pressed(s.Background(s.RGBA(20, 115, 230, 0.34))),
								mui.Animate(trControl),
							).
							OnClick(func() { a.jumpFromWhatsNew(slide.JumpTab, slide.JumpSection) }).
							Children(func() {
								mui.Text(slide.JumpLabel).Style(s.NoWrap(true))
								if svgArrowRight != nil {
									mui.Icon(svgArrowRight).Style(s.Width(12), s.Height(12))
								}
							})
					})
				}
			})
		})

		// Right column: Seamless borderless QQ Group QR panel (Style A: hairline divider + soft low-glare QR)
		openQQ := func() { a.openExternalURL(c, QQGroupURL) }
		mui.Column().Style(
			s.Width(170),
			s.NoShrink(true),
			s.Padding(8, 2, 8, 20),
			s.BorderWidth(0, 0, 0, 1),
			s.BorderColor(s.RGBA(255, 255, 255, 0.065)),
			s.Align(s.Center),
			s.Justify(s.Center),
			s.Gap(12),
		).Children(func() {
			mui.ButtonBase().Label("痕迹 AI 交流群二维码").
				Tooltip("扫码或点击打开 QQ 加群链接").
				Style(
					s.Padding(9),
					s.Radius(12),
					s.Background(s.Hex("#E9ECF2")),
					s.Hover(s.Background(s.Hex("#F3F5F9"))),
					s.Pressed(s.Background(s.Hex("#DFE4EC"))),
					s.Cursor(s.CursorPointer),
					mui.Animate(trControl),
				).
				OnClick(openQQ).
				Children(func() {
					if svgQQGroupQR != nil {
						mui.Image(svgQQGroupQR).Style(s.Width(104), s.Height(104))
					}
				})

			mui.Column().Style(s.Align(s.Center), s.Gap(3)).Children(func() {
				mui.Text("加入 QQ 交流群").Style(s.FontSize(13), s.FontWeight(s.Semibold), s.TextColor(ColText))
				mui.Text("扩展交流与问题反馈").Style(s.FontSize(11), s.TextColor(ColTextSubtle))
			})

			mui.ButtonBase().Label("直接加群").
				Style(
					s.Padding(4, 9),
					s.Radius(6),
					s.Align(s.Center),
					s.Gap(4),
					s.Background(s.Transparent),
					s.TextColor(ColLink),
					s.FontSize(12),
					s.FontWeight(s.Medium),
					s.Cursor(s.CursorPointer),
					s.Hover(s.Background(s.RGBA(20, 115, 230, 0.14)), s.TextColor(s.Hex("#9CD0FF"))),
					s.Pressed(s.Background(s.RGBA(20, 115, 230, 0.22))),
					mui.Animate(trControl),
				).
				OnClick(openQQ).
				Children(func() {
					mui.Text("直接加群").Style(s.NoWrap(true))
					if svgExternalLink != nil {
						mui.Icon(svgExternalLink).Style(s.Width(11), s.Height(11))
					}
				})
		})
	})

	// Footer: Left changelog link + Right prev/next/done buttons
	mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Padding(4, 0, 0, 0)).Children(func() {
		mui.Button("查看完整更新日志").
			Style(StBtnGhost, s.Padding(0, 8), s.FontSize(12)).
			OnClick(func() { a.openExternalURL(c, ChangelogURL) })

		mui.Dynamic(func() {
			idx := a.WhatsNewSlide.Get()
			if idx < 0 || idx >= len(slides) {
				idx = 0
			}
			isLast := idx >= len(slides)-1
			mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
				if multiPage && idx > 0 {
					mui.Button("上一页").
						Style(StBtnPillSecondary, s.Height(33), s.Padding(0, 14)).
						OnClick(func() { a.setWhatsNewSlide(idx - 1) })
				}
				nextLabel := "下一页"
				if isLast {
					if isMinor {
						nextLabel = "知道了"
					} else {
						nextLabel = "开始使用"
					}
				}
				mui.PrimaryButton(nextLabel).
					Style(StBtnPrimary, s.Height(33), s.Padding(0, 20)).
					OnClick(func() {
						if isLast {
							a.DismissWhatsNew()
						} else {
							a.setWhatsNewSlide(idx + 1)
						}
					})
			})
		})
	})
}

func (a *App) renderWhatsNewSceneFallback() {
	mui.Column().Style(
		s.Align(s.Center),
		s.Justify(s.Center),
		s.Gap(10),
	).Children(func() {
		mui.Box().Style(
			s.Width(72),
			s.Height(72),
			s.Radius(18),
			s.Background(s.Hex("#14151C")),
			s.BorderWidth(1),
			s.BorderColor(s.RGBA(255, 255, 255, 0.085)),
			s.Align(s.Center),
			s.Justify(s.Center),
		).Children(func() {
			if svgBrandTile != nil {
				mui.Image(svgBrandTile).Style(s.Width(44), s.Height(44))
			}
		})
		mui.Text(AppTitle).Style(
			s.FontSize(12),
			s.FontWeight(s.Semibold),
			s.TextColor(ColTextMuted),
			s.NoWrap(true),
		)
	})
}

// Scene: RunningHub mini window with site switch -> app link glides into input ->
// app card appears -> morphs into Create-tab model option with parameters -> holds and loops cleanly.
func (a *App) renderWhatsNewSceneRunningHub() {
	rhIcon := providerIconSVG(companionsync.RunningHubProviderID)

	mui.Column().Style(
		s.Width(392), s.Height(184), s.Radius(11),
		s.Background(s.Hex("#13141A")),
		s.BorderWidth(1), s.BorderColor(s.RGBA(255, 255, 255, 0.09)),
		s.Overflow(s.Clip),
	).Children(func() {
		// Mini title bar: RunningHub icon + title + 国内站/国际站 switch
		mui.Row().Style(
			s.Width(s.Fill), s.Height(30), s.Padding(0, 10),
			s.Background(s.Hex("#101116")),
			s.BorderWidth(0, 0, 1, 0), s.BorderColor(s.RGBA(255, 255, 255, 0.06)),
			s.Align(s.Center), s.Justify(s.SpaceBetween),
		).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
				if rhIcon != nil {
					mui.Image(rhIcon).Style(s.Width(15), s.Height(15), s.NoShrink(true))
				}
				mui.Text("RunningHub").Style(s.FontSize(10), s.FontWeight(s.Semibold), s.TextColor(ColText), s.NoWrap(true))
			})

			// Domestic / International site switch capsule
			mui.Box().Style(
				s.Width(96), s.Height(20), s.Padding(2), s.Radius(6),
				s.Background(s.Hex("#191A22")),
			).Children(func() {
				mui.Box().Style(s.Dynamic(func() s.Attr {
					dx := float32(0)
					if a.WhatsNewPhase.Get() >= 4 {
						dx = 46
					}
					return s.Of(
						s.Position(s.Absolute),
						s.Left(2), s.Top(2),
						s.Width(46), s.Height(16), s.Radius(4),
						s.Background(s.Hex("#2C2E3A")),
						s.X(dx),
						mui.Animate(trWhatsNewScene),
					)
				}))
				mui.Row().Style(s.Width(s.Fill), s.Height(s.Fill), s.Align(s.Center)).Children(func() {
					sites := []string{"国内站", "国际站"}
					for i, lbl := range sites {
						idx := i
						mui.Box().Style(s.Grow(1), s.Width(0), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
							mui.Text(lbl).Style(s.FontSize(8), s.NoWrap(true), s.TextColor(func() s.Color {
								activeIdx := 0
								if a.WhatsNewPhase.Get() >= 4 {
									activeIdx = 1
								}
								if activeIdx == idx {
									return ColText
								}
								return ColTextMuted
							}))
						})
					}
				})
			})
		})

		// Mini window body: link input row + stacked stage card (idle -> app card -> Create model option)
		mui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Height(0), s.Padding(10, 12), s.Gap(8)).Children(func() {
			// Top: App link input box
			mui.Row().Style(s.Dynamic(func() s.Attr {
				p := a.WhatsNewPhase.Get()
				bc := s.RGBA(255, 255, 255, 0.085)
				bg := s.Hex("#0D0E13")
				if p == 1 || p == 2 {
					bc = s.RGBA(20, 115, 230, 0.72)
					bg = s.Hex("#0F131C")
				}
				return s.Of(
					s.Width(s.Fill), s.Height(28), s.Padding(0, 8), s.Radius(7),
					s.Background(bg),
					s.BorderWidth(1), s.BorderColor(bc),
					s.Align(s.Center), s.Gap(6),
					mui.Animate(trWhatsNewScene),
				)
			})).Children(func() {
				if svgLink != nil {
					mui.Icon(svgLink).Style(s.Width(11), s.Height(11), s.NoShrink(true), s.TextColor(func() s.Color {
						p := a.WhatsNewPhase.Get()
						if p == 1 || p == 2 {
							return ColLink
						}
						return ColTextSubtle
					}))
				}

				// Clipped link lane: placeholder vs gliding link text (resets off-screen while transparent at phase 5->0)
				mui.Box().Style(s.Grow(1), s.Width(0), s.Height(18), s.Overflow(s.Clip), s.Align(s.Center)).Children(func() {
					mui.Text("粘贴应用或工作流链接").Style(s.Dynamic(func() s.Attr {
						op := float32(0)
						if a.WhatsNewPhase.Get() == 0 {
							op = 0.85
						}
						return s.Of(
							s.Position(s.Absolute), s.Left(0),
							s.FontSize(9), s.TextColor(ColTextSubtle), s.NoWrap(true),
							s.Opacity(op),
							mui.Animate(trWhatsNewScene),
						)
					}))

					mui.Text("runninghub.cn/ai-detail/198…").Style(s.Dynamic(func() s.Attr {
						p := a.WhatsNewPhase.Get()
						dx := float32(20)
						op := float32(0)
						switch p {
						case 0:
							dx, op = 20, 0
						case 1, 2:
							dx, op = 0, 1
						case 3:
							dx, op = 0, 0.42
						case 4:
							dx, op = 0, 0.24
						default:
							dx, op = 0, 0
						}
						return s.Of(
							s.Position(s.Absolute), s.Left(0),
							s.FontSize(9), s.FontWeight(s.Medium), s.TextColor(ColLink), s.NoWrap(true),
							s.X(dx), s.Opacity(op),
							mui.Animate(trWhatsNewScene),
						)
					}))
				})

				// Parsed pill badge
				mui.Row().Style(s.Dynamic(func() s.Attr {
					p := a.WhatsNewPhase.Get()
					op := float32(0)
					if p == 1 || p == 2 {
						op = 1
					}
					return s.Of(
						s.Padding(2, 6), s.Radius(5), s.NoShrink(true),
						s.Align(s.Center), s.Gap(4),
						s.Background(s.RGBA(61, 214, 140, 0.14)),
						s.Opacity(op),
						mui.Animate(trWhatsNewScene),
					)
				})).Children(func() {
					mui.Box().Style(s.Width(4), s.Height(4), s.Radius(2), s.Background(ColSuccess))
					mui.Text("已识别").Style(s.FontSize(8), s.FontWeight(s.Medium), s.TextColor(ColSuccess), s.NoWrap(true))
				})
			})

			// Bottom: Morphing container (idle prompt -> imported app card -> Create-tab model option)
			mui.Box().Style(s.Dynamic(func() s.Attr {
				p := a.WhatsNewPhase.Get()
				bg := s.Hex("#16171F")
				bc := s.RGBA(255, 255, 255, 0.065)
				if p == 2 {
					bg = s.Hex("#1A1C25")
					bc = s.RGBA(61, 214, 140, 0.40)
				} else if p >= 3 {
					bg = s.Hex("#181A24")
					bc = s.RGBA(20, 115, 230, 0.52)
				}
				return s.Of(
					s.Width(s.Fill), s.Grow(1), s.Height(0), s.Radius(9),
					s.Background(bg),
					s.BorderWidth(1), s.BorderColor(bc),
					s.Overflow(s.Clip),
					mui.Animate(trWhatsNewScene),
				)
			})).Children(func() {
				// Layer 1: Idle hint (phases 0-1)
				mui.Row().Style(s.Dynamic(func() s.Attr {
					p := a.WhatsNewPhase.Get()
					op := float32(0)
					dy := float32(-4)
					if p == 0 {
						op, dy = 1, 0
					} else if p == 1 {
						op, dy = 0.35, 0
					}
					return s.Of(
						s.Position(s.Absolute), s.Top(0), s.Right(0), s.Bottom(0), s.Left(0),
						s.Align(s.Center), s.Justify(s.Center), s.Gap(7),
						s.Opacity(op), s.Y(dy),
						mui.Animate(trWhatsNewScene),
					)
				})).Children(func() {
					if rhIcon != nil {
						mui.Image(rhIcon).Style(s.Width(18), s.Height(18), s.Opacity(0.85))
					}
					mui.Text("粘贴链接导入应用").Style(s.FontSize(10), s.TextColor(ColTextSubtle), s.NoWrap(true))
				})

				// Layer 2: Imported App Card (phase 2)
				mui.Column().Style(s.Dynamic(func() s.Attr {
					p := a.WhatsNewPhase.Get()
					op := float32(0)
					dy := float32(6)
					sc := float32(0.97)
					if p == 2 {
						op, dy, sc = 1, 0, 1
					} else if p >= 3 {
						op, dy, sc = 0, -5, 0.98
					}
					return s.Of(
						s.Position(s.Absolute), s.Top(0), s.Right(0), s.Bottom(0), s.Left(0),
						s.Padding(10, 12), s.Justify(s.SpaceBetween),
						s.Opacity(op), s.Y(dy), s.Scale(sc),
						mui.Animate(trWhatsNewScene),
					)
				})).Children(func() {
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
							if rhIcon != nil {
								mui.Image(rhIcon).Style(s.Width(22), s.Height(22), s.NoShrink(true))
							}
							mui.Column().Style(s.Gap(2)).Children(func() {
								mui.Text("人像精修").Style(s.FontSize(11), s.FontWeight(s.Semibold), s.TextColor(ColText), s.NoWrap(true))
								mui.Text("AI 应用 · 自动解析参数").Style(s.FontSize(8), s.TextColor(ColTextMuted), s.NoWrap(true))
							})
						})
						mui.Row().Style(
							s.Padding(3, 7), s.Radius(8), s.NoShrink(true),
							s.Align(s.Center), s.Gap(4),
							s.Background(s.RGBA(61, 214, 140, 0.14)),
						).Children(func() {
							if svgCheckMark != nil {
								mui.Icon(svgCheckMark).Style(s.Width(8), s.Height(8), s.TextColor(ColSuccess))
							}
							mui.Text("已添加").Style(s.FontSize(8), s.FontWeight(s.Medium), s.TextColor(ColSuccess), s.NoWrap(true))
						})
					})

					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(6)).Children(func() {
						for _, tag := range []string{"图像输入", "重绘幅度", "画面比例"} {
							mui.Text(tag).Style(
								s.Padding(2, 7), s.Radius(5), s.FontSize(8), s.NoWrap(true),
								s.Background(s.RGBA(255, 255, 255, 0.055)), s.TextColor(ColTextMuted),
							)
						}
					})
				})

				// Layer 3: Create-tab Model Option + Parameters (phases 3-5)
				mui.Column().Style(s.Dynamic(func() s.Attr {
					p := a.WhatsNewPhase.Get()
					op := float32(0)
					dy := float32(6)
					sc := float32(0.97)
					if p >= 3 {
						op, dy, sc = 1, 0, 1
					}
					return s.Of(
						s.Position(s.Absolute), s.Top(0), s.Right(0), s.Bottom(0), s.Left(0),
						s.Padding(9, 12), s.Justify(s.SpaceBetween),
						s.Opacity(op), s.Y(dy), s.Scale(sc),
						mui.Animate(trWhatsNewScene),
					)
				})).Children(func() {
					// Selected model row in Create tab
					mui.Row().Style(
						s.Width(s.Fill), s.Height(24), s.Padding(0, 8), s.Radius(6),
						s.Background(s.RGBA(20, 115, 230, 0.16)),
						s.BorderWidth(1), s.BorderColor(s.RGBA(20, 115, 230, 0.42)),
						s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8),
					).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
							if rhIcon != nil {
								mui.Image(rhIcon).Style(s.Width(13), s.Height(13), s.NoShrink(true))
							}
							mui.Text("人像精修").Style(s.FontSize(10), s.FontWeight(s.Semibold), s.TextColor(ColText), s.NoWrap(true))
						})
						mui.Row().Style(s.Align(s.Center), s.Gap(4), s.NoShrink(true)).Children(func() {
							mui.Text("创作页").Style(s.FontSize(8), s.FontWeight(s.Medium), s.TextColor(ColLink), s.NoWrap(true))
							if svgChevronDown != nil {
								mui.Icon(svgChevronDown).Style(s.Width(10), s.Height(10), s.TextColor(ColLink))
							}
						})
					})

					// Parameter row 1: slider bar
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8)).Children(func() {
						mui.Text("重绘幅度").Style(s.Width(48), s.FontSize(9), s.TextColor(ColTextMuted), s.NoWrap(true))
						mui.Box().Style(
							s.Grow(1), s.Width(0), s.Height(5), s.Radius(3),
							s.Background(s.RGBA(255, 255, 255, 0.09)),
							s.Overflow(s.Clip),
						).Children(func() {
							mui.Box().Style(s.Dynamic(func() s.Attr {
								w := float32(126)
								if a.WhatsNewPhase.Get() >= 4 {
									w = 166
								}
								return s.Of(
									s.Width(w), s.Height(5), s.Radius(3),
									s.Background(ColAccent),
									mui.Animate(trWhatsNewScene),
								)
							}))
						})
						mui.Text("0.7").Style(s.Width(24), s.FontSize(9), s.TextColor(ColTextMuted), s.NoWrap(true))
					})

					// Parameter row 2: aspect ratio pills
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8)).Children(func() {
						mui.Text("画面比例").Style(s.Width(48), s.FontSize(9), s.TextColor(ColTextMuted), s.NoWrap(true))
						mui.Row().Style(s.Align(s.Center), s.Gap(5)).Children(func() {
							ratios := []string{"1:1", "3:4", "16:9"}
							for i, r := range ratios {
								bg := s.RGBA(255, 255, 255, 0.05)
								fg := ColTextMuted
								if i == 1 {
									bg = s.RGBA(20, 115, 230, 0.22)
									fg = ColLink
								}
								mui.Text(r).Style(
									s.Padding(2, 7), s.Radius(4), s.FontSize(8), s.NoWrap(true),
									s.Background(bg), s.TextColor(fg),
								)
							}
						})
					})
				})
			})
		})
	})
}

// Scene 1: .hjps package flies into mini Manager -> dropzone highlights -> installed card + sidebar item appear.
func (a *App) renderWhatsNewSceneExtensions() {
	mui.Box().Style(s.Width(s.Fill), s.Height(186), s.Align(s.Center), s.Justify(s.End)).Children(func() {
		// Mini Manager window on the right
		mui.Column().Style(s.Dynamic(func() s.Attr {
			p := a.WhatsNewPhase.Get()
			borderCol := s.RGBA(255, 255, 255, 0.08)
			if p == 1 || p == 2 {
				borderCol = s.RGBA(20, 115, 230, 0.65)
			}
			return s.Of(
				s.Width(284),
				s.Height(176),
				s.Radius(11),
				s.Background(s.Hex("#14151C")),
				s.BorderWidth(1),
				s.BorderColor(borderCol),
				s.Overflow(s.Clip),
				mui.Animate(trWhatsNewScene),
			)
		})).Children(func() {
			// Mini title bar
			mui.Row().Style(
				s.Width(s.Fill), s.Height(24), s.Padding(0, 10),
				s.Background(s.Hex("#101116")),
				s.BorderWidth(0, 0, 1, 0), s.BorderColor(s.RGBA(255, 255, 255, 0.055)),
				s.Align(s.Center), s.Justify(s.SpaceBetween),
			).Children(func() {
				mui.Text("服务与扩展").Style(s.FontSize(9), s.TextColor(ColTextMuted))
				mui.Row().Style(s.Gap(4)).Children(func() {
					for i := 0; i < 3; i++ {
						mui.Box().Style(s.Width(4), s.Height(4), s.Radius(2), s.Background(s.RGBA(255, 255, 255, 0.16)))
					}
				})
			})

			// Mini split content
			mui.Row().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
				// Mini rail
				mui.Column().Style(
					s.Width(96), s.Height(s.Fill), s.Padding(7, 6), s.Gap(4),
					s.BorderWidth(0, 1, 0, 0), s.BorderColor(s.RGBA(255, 255, 255, 0.055)),
				).Children(func() {
					mui.Text("云端服务").Style(s.FontSize(8), s.TextColor(ColTextSubtle))
					renderMiniRailPill("APIMart", false)
					renderMiniRailPill("KIE", false)
					mui.Text("扩展").Style(s.FontSize(8), s.TextColor(ColTextSubtle), s.Padding(3, 0, 0, 0))
					// Newly installed extension row slides in at phases 3-5
					mui.Row().Style(s.Dynamic(func() s.Attr {
						p := a.WhatsNewPhase.Get()
						op := float32(0)
						dy := float32(7)
						if p >= 3 && p <= 5 {
							op = 1
							dy = 0
						}
						return s.Of(
							s.Width(s.Fill), s.Height(21), s.Padding(0, 6), s.Radius(5),
							s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(4),
							s.Background(s.RGBA(20, 115, 230, 0.18)),
							s.BorderWidth(1), s.BorderColor(s.RGBA(20, 115, 230, 0.42)),
							s.Opacity(op), s.Y(dy),
							mui.Animate(trWhatsNewScene),
						)
					})).Children(func() {
						mui.Text("自定义扩展").Style(s.FontSize(9), s.TextColor(ColText), s.NoWrap(true))
						mui.Box().Style(s.Width(5), s.Height(5), s.Radius(3), s.Background(ColSuccess))
					})
				})

				// Mini right dropzone + installed card overlay
				mui.Box().Style(s.Grow(1), s.Width(0), s.Height(s.Fill), s.Padding(10), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
					// Dropzone box
					mui.Column().Style(s.Dynamic(func() s.Attr {
						p := a.WhatsNewPhase.Get()
						bg := s.Transparent
						bc := s.RGBA(255, 255, 255, 0.12)
						op := float32(1)
						if p == 1 || p == 2 {
							bg = s.RGBA(20, 115, 230, 0.10)
							bc = s.RGBA(20, 115, 230, 0.72)
						} else if p >= 3 {
							op = 0.25
						}
						return s.Of(
							s.Width(s.Fill), s.Height(104), s.Radius(8),
							s.Align(s.Center), s.Justify(s.Center), s.Gap(6),
							s.Background(bg), s.BorderWidth(1), s.BorderColor(bc), s.Opacity(op),
							mui.Animate(trWhatsNewScene),
						)
					})).Children(func() {
						if svgPuzzle != nil {
							mui.Icon(svgPuzzle).Style(s.Width(16), s.Height(16), s.TextColor(ColLink))
						}
						mui.Text("双击 / 拖入 .hjps").Style(s.FontSize(9), s.TextColor(ColTextMuted))
					})

					// Installed confirmation card pops up smoothly at phases 3-5
					mui.Column().Style(s.Dynamic(func() s.Attr {
						p := a.WhatsNewPhase.Get()
						op := float32(0)
						sc := float32(0.92)
						dy := float32(6)
						if p >= 3 && p <= 5 {
							op = 1
							sc = 1
							dy = 0
						}
						return s.Of(
							s.Position(s.Absolute),
							s.Top(14), s.Right(14), s.Bottom(14), s.Left(14),
							s.Radius(9),
							s.Padding(10, 11),
							s.Background(s.Hex("#1B1D26")),
							s.BorderWidth(1),
							s.BorderColor(s.RGBA(61, 214, 140, 0.42)),
							s.Justify(s.SpaceBetween),
							s.Opacity(op),
							s.Scale(sc),
							s.Y(dy),
							mui.Animate(trWhatsNewScene),
						)
					})).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(7)).Children(func() {
							mui.Box().Style(
								s.Width(24), s.Height(24), s.Radius(6),
								s.Background(s.RGBA(20, 115, 230, 0.18)),
								s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true),
							).Children(func() {
								if svgPuzzle != nil {
									mui.Icon(svgPuzzle).Style(s.Width(13), s.Height(13), s.TextColor(ColLink))
								}
							})
							mui.Column().Style(s.Gap(1)).Children(func() {
								mui.Text("自定义扩展包").Style(s.FontSize(10), s.FontWeight(s.Semibold), s.TextColor(ColText))
								mui.Text("服务商 · PS 工具").Style(s.FontSize(8), s.TextColor(ColTextMuted))
							})
						})
						mui.Row().Style(
							s.Padding(3, 8), s.Radius(9), s.Align(s.Center), s.Gap(4),
							s.Background(s.RGBA(61, 214, 140, 0.14)),
						).Children(func() {
							if svgCheckMark != nil {
								mui.Icon(svgCheckMark).Style(s.Width(9), s.Height(9), s.TextColor(ColSuccess))
							}
							mui.Text("已安装并启用").Style(s.FontSize(9), s.FontWeight(s.Medium), s.TextColor(ColSuccess))
						})
					})
				})
			})
		})

		// Flying .hjps package icon gliding from left into the dropzone
		mui.Column().Style(s.Dynamic(func() s.Attr {
			p := a.WhatsNewPhase.Get()
			dx := float32(12)
			dy := float32(50)
			sc := float32(1.0)
			op := float32(1.0)
			switch p {
			case 0:
				dx, dy, sc, op = 12, 50, 1.0, 1.0
			case 1:
				dx, dy, sc, op = 138, 52, 0.92, 1.0
			case 2:
				dx, dy, sc, op = 248, 56, 0.78, 1.0
			default:
				dx, dy, sc, op = 264, 62, 0.52, 0.0
			}
			return s.Of(
				s.Position(s.Absolute),
				s.Left(0), s.Top(0),
				s.Align(s.Center), s.Gap(4),
				s.X(dx), s.Y(dy), s.Scale(sc), s.Opacity(op),
				mui.Animate(trWhatsNewScene),
			)
		})).Children(func() {
			if svgHJPSFile != nil {
				mui.Image(svgHJPSFile).Style(s.Width(54), s.Height(54))
			}
			mui.Text("custom.hjps").Style(
				s.FontSize(9), s.FontWeight(s.Medium), s.TextColor(ColText),
				s.Padding(2, 7), s.Radius(5),
				s.Background(s.Hex("#161822")),
				s.BorderWidth(1), s.BorderColor(s.RGBA(255, 255, 255, 0.10)),
			)
		})
	})
}

// Scene 2: Centered 3-tab flat Manager switching cleanly across Photoshop -> ComfyUI -> Services.
func (a *App) renderWhatsNewSceneThreeTabs() {
	mui.Column().Style(
		s.Width(392), s.Height(184), s.Radius(11),
		s.Background(s.Hex("#13141A")),
		s.BorderWidth(1), s.BorderColor(s.RGBA(255, 255, 255, 0.09)),
		s.Overflow(s.Clip),
	).Children(func() {
		// Mini top bar with centered 3-tab pill
		mui.Row().Style(
			s.Width(s.Fill), s.Height(34), s.Padding(0, 10),
			s.Background(s.Hex("#101116")),
			s.BorderWidth(0, 0, 1, 0), s.BorderColor(s.RGBA(255, 255, 255, 0.06)),
			s.Align(s.Center), s.Justify(s.SpaceBetween),
		).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(5)).Children(func() {
				if svgBrandTile != nil {
					mui.Image(svgBrandTile).Style(s.Width(13), s.Height(13))
				}
				mui.Text("痕迹AI").Style(s.FontSize(9), s.FontWeight(s.Semibold), s.TextColor(ColText))
			})

			// Centered 3-tab capsule with gliding highlight thumb
			mui.Box().Style(
				s.Width(190), s.Height(22), s.Padding(2), s.Radius(7),
				s.Background(s.Hex("#191A22")),
			).Children(func() {
				// Gliding thumb
				mui.Box().Style(s.Dynamic(func() s.Attr {
					tabIdx := (a.WhatsNewPhase.Get() / 2) % 3
					return s.Of(
						s.Position(s.Absolute),
						s.Left(2), s.Top(2),
						s.Width(61), s.Height(18), s.Radius(5),
						s.Background(s.Hex("#2C2E3A")),
						s.X(float32(tabIdx)*62.5),
						mui.Animate(trWhatsNewScene),
					)
				}))
				mui.Row().Style(s.Width(s.Fill), s.Height(s.Fill), s.Align(s.Center)).Children(func() {
					labels := []string{"Photoshop", "ComfyUI", "服务与扩展"}
					for i, lbl := range labels {
						idx := i
						mui.Box().Style(s.Grow(1), s.Width(0), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
							mui.Text(lbl).Style(s.FontSize(9), s.NoWrap(true), s.TextColor(func() s.Color {
								if (a.WhatsNewPhase.Get()/2)%3 == idx {
									return ColText
								}
								return ColTextMuted
							}))
						})
					}
				})
			})

			mui.Row().Style(s.Gap(4)).Children(func() {
				mui.Box().Style(s.Width(4), s.Height(4), s.Radius(2), s.Background(s.RGBA(255, 255, 255, 0.16)))
				mui.Box().Style(s.Width(4), s.Height(4), s.Radius(2), s.Background(s.RGBA(255, 255, 255, 0.16)))
			})
		})

		// Mini page body matching current active tab
		mui.DynamicOn(func() int { return (a.WhatsNewPhase.Get() / 2) % 3 }, func(tabIdx int) {
			mui.Column().Style(
				s.Width(s.Fill), s.Grow(1), s.Height(0), s.Padding(12, 14), s.Gap(8),
				mui.Animate(trWhatsNewSlideEnter),
				s.Enter(s.Opacity(0), s.X(12)),
			).Children(func() {
				switch tabIdx {
				case 0:
					// Mini Photoshop view
					mui.Row().Style(
						s.Width(s.Fill), s.Height(46), s.Padding(0, 10), s.Radius(8),
						s.Background(s.RGBA(20, 115, 230, 0.11)),
						s.BorderWidth(1), s.BorderColor(s.RGBA(20, 115, 230, 0.45)),
						s.Align(s.Center), s.Justify(s.SpaceBetween),
					).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
							mui.Box().Style(s.Width(14), s.Height(14), s.Radius(7), s.Background(ColAccent), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
								if svgCheckMark != nil {
									mui.Icon(svgCheckMark).Style(s.Width(8), s.Height(8), s.TextColor(ColOnAccent))
								}
							})
							if svgPSTile != nil {
								mui.Image(svgPSTile).Style(s.Width(22), s.Height(22))
							}
							mui.Column().Style(s.Gap(1)).Children(func() {
								mui.Text("Adobe Photoshop 2026").Style(s.FontSize(10), s.FontWeight(s.Semibold), s.TextColor(ColText))
								mui.Text("单击整行勾选 · 一键更新").Style(s.FontSize(8), s.TextColor(ColTextMuted))
							})
						})
						mui.Text("v"+AppVersion).Style(
							s.FontSize(9), s.FontWeight(s.Medium), s.Padding(2, 6), s.Radius(5),
							s.Background(s.RGBA(61, 214, 140, 0.14)), s.TextColor(ColSuccess),
						)
					})
					mui.Row().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
						renderMiniQuickCard("模型与扩展", svgPuzzle, ColLink, s.RGBA(20, 115, 230, 0.16))
						renderMiniQuickCard("本地 ComfyUI", svgComfy, ColComfyYellow, ColComfyTint)
					})
				case 1:
					// Mini ComfyUI split view
					mui.Row().Style(s.Width(s.Fill), s.Grow(1), s.Height(0), s.Gap(10)).Children(func() {
						mui.Column().Style(s.Width(120), s.Gap(5), s.Padding(0, 8, 0, 0), s.BorderWidth(0, 1, 0, 0), s.BorderColor(s.RGBA(255, 255, 255, 0.055))).Children(func() {
							mui.Row().Style(s.Width(s.Fill), s.Padding(6, 7), s.Radius(6), s.Background(s.RGBA(255, 255, 255, 0.06)), s.Align(s.Center), s.Gap(6)).Children(func() {
								mui.Box().Style(s.Width(20), s.Height(20), s.Radius(5), s.Background(ColComfyTint), s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true)).Children(func() {
									if svgComfy != nil {
										mui.Icon(svgComfy).Style(s.Width(11), s.Height(11), s.TextColor(ColComfyYellow))
									}
								})
								mui.Column().Style(s.Gap(1)).Children(func() {
									mui.Text("连接与环境").Style(s.FontSize(9), s.FontWeight(s.Semibold), s.TextColor(ColText))
									mui.Text("运行中 · :8188").Style(s.FontSize(8), s.TextColor(ColSuccess))
								})
							})
							renderMiniRailPill("精选工作流", true)
							renderMiniRailPill("AI 扩图", false)
						})
						mui.Column().Style(s.Grow(1), s.Width(0), s.Radius(8), s.Padding(10, 11), s.Background(s.Hex("#181921")), s.BorderWidth(1), s.BorderColor(s.RGBA(255, 255, 255, 0.055)), s.Justify(s.SpaceBetween)).Children(func() {
							mui.Text("连接与工作流统一分栏").Style(s.FontSize(10), s.FontWeight(s.Semibold), s.TextColor(ColText))
							mui.Box().Style(s.Width(s.Percent(78)), s.Height(6), s.Radius(3), s.Background(s.RGBA(255, 255, 255, 0.09)))
							mui.Box().Style(s.Width(s.Percent(56)), s.Height(6), s.Radius(3), s.Background(s.RGBA(255, 255, 255, 0.09)))
							mui.Box().Style(s.Width(s.Percent(86)), s.Height(6), s.Radius(3), s.Background(s.RGBA(242, 255, 89, 0.22)))
						})
					})
				default:
					// Mini Services & Extensions split view
					mui.Row().Style(s.Width(s.Fill), s.Grow(1), s.Height(0), s.Gap(10)).Children(func() {
						mui.Column().Style(s.Width(112), s.Gap(5), s.Padding(0, 8, 0, 0), s.BorderWidth(0, 1, 0, 0), s.BorderColor(s.RGBA(255, 255, 255, 0.055))).Children(func() {
							renderMiniRailPill("APIMart", true)
							renderMiniRailPill("KIE", false)
							renderMiniRailPill("火山引擎", false)
						})
						mui.Column().Style(s.Grow(1), s.Width(0), s.Radius(8), s.Padding(10, 11), s.Background(s.Hex("#181921")), s.BorderWidth(1), s.BorderColor(s.RGBA(255, 255, 255, 0.055)), s.Justify(s.SpaceBetween)).Children(func() {
							mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
								mui.Text("服务与扩展").Style(s.FontSize(10), s.FontWeight(s.Semibold), s.TextColor(ColText))
								mui.Text("获取 API KEY").Style(s.FontSize(8), s.TextColor(ColLink))
							})
							mui.Box().Style(s.Width(s.Fill), s.Height(18), s.Radius(5), s.Background(s.Hex("#0D0E13")), s.BorderWidth(1), s.BorderColor(s.RGBA(255, 255, 255, 0.08)))
							mui.Box().Style(s.Width(s.Percent(66)), s.Height(6), s.Radius(3), s.Background(s.RGBA(255, 255, 255, 0.09)))
						})
					})
				}
			})
		})
	})
}

// Scene 3: Manager API key & toggle switch -> animated sync pulse -> PS Floating Window updates live.
func (a *App) renderWhatsNewSceneLiveSync() {
	mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10)).Children(func() {
		// Left: Manager Service Card
		mui.Column().Style(
			s.Width(164), s.Height(164), s.Radius(11), s.Padding(10, 11),
			s.Background(s.Hex("#14151C")),
			s.BorderWidth(1), s.BorderColor(s.RGBA(255, 255, 255, 0.085)),
			s.Justify(s.SpaceBetween),
		).Children(func() {
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
				mui.Text("管理器").Style(s.FontSize(10), s.FontWeight(s.Semibold), s.TextColor(ColText))
				mui.Text("APIMart").Style(s.FontSize(8), s.TextColor(ColLink))
			})
			mui.Row().Style(s.Dynamic(func() s.Attr {
				p := a.WhatsNewPhase.Get()
				bc := s.RGBA(255, 255, 255, 0.10)
				if p == 1 || p == 2 {
					bc = s.RGBA(20, 115, 230, 0.72)
				}
				return s.Of(
					s.Width(s.Fill), s.Height(25), s.Padding(0, 7), s.Radius(6),
					s.Background(s.Hex("#0D0E13")),
					s.BorderWidth(1), s.BorderColor(bc),
					s.Align(s.Center), s.Justify(s.SpaceBetween),
					mui.Animate(trWhatsNewScene),
				)
			})).Children(func() {
				mui.Text("sk-henji••••").Style(s.FontSize(9), s.TextColor(ColLink))
				if svgEye != nil {
					mui.Icon(svgEye).Style(s.Width(11), s.Height(11), s.TextColor(ColTextMuted))
				}
			})

			// Animated toggle row (flips ON at phases 2-5)
			mui.Row().Style(s.Width(s.Fill), s.Padding(5, 7), s.Radius(6), s.Background(s.RGBA(255, 255, 255, 0.03)), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
				mui.Text("Nano Banana 3").Style(s.FontSize(9), s.TextColor(ColText))
				mui.Box().Style(s.Dynamic(func() s.Attr {
					on := a.WhatsNewPhase.Get() >= 2
					bg := s.Hex("#2C2E39")
					if on {
						bg = ColAccent
					}
					return s.Of(
						s.Width(24), s.Height(13), s.Radius(7), s.Padding(2),
						s.Background(bg), s.Align(s.Center),
						mui.Animate(trWhatsNewScene),
					)
				})).Children(func() {
					mui.Box().Style(s.Dynamic(func() s.Attr {
						dx := float32(0)
						if a.WhatsNewPhase.Get() >= 2 {
							dx = 11
						}
						return s.Of(
							s.Width(9), s.Height(9), s.Radius(5), s.Background(s.Hex("#FFFFFF")),
							s.X(dx),
							mui.Animate(trWhatsNewScene),
						)
					}))
				})
			})

			mui.Row().Style(s.Width(s.Fill), s.Padding(5, 7), s.Radius(6), s.Background(s.RGBA(255, 255, 255, 0.03)), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
				mui.Text("GPT Image 2.6").Style(s.FontSize(9), s.TextColor(ColText))
				mui.Box().Style(s.Width(24), s.Height(13), s.Radius(7), s.Padding(2), s.Background(ColAccent), s.Align(s.Center), s.Justify(s.End)).Children(func() {
					mui.Box().Style(s.Width(9), s.Height(9), s.Radius(5), s.Background(s.Hex("#FFFFFF")))
				})
			})
		})

		// Center: Animated Sync Beam
		mui.Column().Style(s.Grow(1), s.Width(0), s.Align(s.Center), s.Gap(6)).Children(func() {
			mui.Text("共享凭据").Style(s.FontSize(9), s.FontWeight(s.Medium), s.TextColor(ColLink), s.NoWrap(true))
			mui.Box().Style(
				s.Width(s.Fill), s.Height(3), s.Radius(2),
				s.Background(s.RGBA(255, 255, 255, 0.09)),
				s.Overflow(s.Clip),
			).Children(func() {
				mui.Box().Style(s.Dynamic(func() s.Attr {
					p := a.WhatsNewPhase.Get()
					dx := float32(-30)
					op := float32(0)
					switch p {
					case 2:
						dx, op = -12, 1
					case 3:
						dx, op = 38, 1
					case 4:
						dx, op = 74, 0
					}
					return s.Of(
						s.Width(28), s.Height(3), s.Radius(2),
						s.Background(ColBrand),
						s.X(dx), s.Opacity(op),
						mui.Animate(trWhatsNewScene),
					)
				}))
			})
			mui.Text("实时同步").Style(s.FontSize(8), s.TextColor(ColTextSubtle), s.NoWrap(true))
		})

		// Right: PS Floating Window Card
		mui.Column().Style(s.Dynamic(func() s.Attr {
			synced := a.WhatsNewPhase.Get() >= 3
			bc := s.RGBA(255, 255, 255, 0.085)
			if synced {
				bc = s.RGBA(61, 214, 140, 0.45)
			}
			return s.Of(
				s.Width(164), s.Height(164), s.Radius(11), s.Padding(10, 11),
				s.Background(s.Hex("#14151C")),
				s.BorderWidth(1), s.BorderColor(bc),
				s.Justify(s.SpaceBetween),
				mui.Animate(trWhatsNewScene),
			)
		})).Children(func() {
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
				mui.Text("PS 悬浮窗").Style(s.FontSize(10), s.FontWeight(s.Semibold), s.TextColor(ColText))
				mui.Text("● 已同步").Style(s.Dynamic(func() s.Attr {
					op := float32(0.35)
					if a.WhatsNewPhase.Get() >= 3 {
						op = 1
					}
					return s.Of(s.FontSize(8), s.TextColor(ColSuccess), s.Opacity(op), mui.Animate(trWhatsNewScene))
				}))
			})

			mui.Row().Style(s.Dynamic(func() s.Attr {
				synced := a.WhatsNewPhase.Get() >= 3
				bg := s.RGBA(255, 255, 255, 0.035)
				bc := s.RGBA(255, 255, 255, 0.06)
				if synced {
					bg = s.RGBA(20, 115, 230, 0.16)
					bc = s.RGBA(20, 115, 230, 0.48)
				}
				return s.Of(
					s.Width(s.Fill), s.Padding(5, 7), s.Radius(6),
					s.Background(bg), s.BorderWidth(1), s.BorderColor(bc),
					s.Align(s.Center), s.Justify(s.SpaceBetween),
					mui.Animate(trWhatsNewScene),
				)
			})).Children(func() {
				mui.Text("Nano Banana 3").Style(s.FontSize(9), s.TextColor(ColText))
				mui.Text("可用").Style(s.FontSize(8), s.TextColor(ColLink))
			})

			mui.Row().Style(
				s.Width(s.Fill), s.Padding(5, 7), s.Radius(6),
				s.Background(s.RGBA(255, 255, 255, 0.035)),
				s.BorderWidth(1), s.BorderColor(s.RGBA(255, 255, 255, 0.06)),
				s.Align(s.Center), s.Justify(s.SpaceBetween),
			).Children(func() {
				mui.Text("GPT Image 2.6").Style(s.FontSize(9), s.TextColor(ColTextMuted))
				mui.Text("就绪").Style(s.FontSize(8), s.TextColor(ColSuccess))
			})

			mui.Box().Style(
				s.Width(s.Fill), s.Height(22), s.Radius(5),
				s.Background(ColAccent), s.Align(s.Center), s.Justify(s.Center),
			).Children(func() {
				mui.Text("开始生成").Style(s.FontSize(9), s.FontWeight(s.Semibold), s.TextColor(ColOnAccent))
			})
		})
	})
}

func renderMiniRailPill(label string, active bool) {
	bg := s.RGBA(255, 255, 255, 0.025)
	fg := ColTextMuted
	if active {
		bg = s.RGBA(255, 255, 255, 0.075)
		fg = ColText
	}
	mui.Row().Style(
		s.Width(s.Fill), s.Height(20), s.Padding(0, 6), s.Radius(5),
		s.Background(bg), s.Align(s.Center), s.Justify(s.SpaceBetween),
	).Children(func() {
		mui.Text(label).Style(s.FontSize(8), s.TextColor(fg), s.NoWrap(true))
		if active {
			mui.Box().Style(s.Width(4), s.Height(4), s.Radius(2), s.Background(ColSuccess))
		}
	})
}

func renderMiniQuickCard(label string, icon *mui.SVG, iconCol, iconBg s.Color) {
	mui.Row().Style(
		s.Grow(1), s.Width(0), s.Height(38), s.Padding(0, 8), s.Radius(7),
		s.Background(s.Hex("#191A22")),
		s.BorderWidth(1), s.BorderColor(s.RGBA(255, 255, 255, 0.055)),
		s.Align(s.Center), s.Gap(7),
	).Children(func() {
		mui.Box().Style(
			s.Width(20), s.Height(20), s.Radius(5), s.Background(iconBg),
			s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true),
		).Children(func() {
			if icon != nil {
				mui.Icon(icon).Style(s.Width(11), s.Height(11), s.TextColor(iconCol))
			}
		})
		mui.Text(label).Style(s.FontSize(9), s.TextColor(ColText), s.NoWrap(true))
	})
}
