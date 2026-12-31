package nativeui

import (
	"context"
	"math"
	"time"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// ShellViews supplies the tab, overlay, onboarding, and lightbox renderers mounted inside Shell.
type ShellViews struct {
	CreateView     func(a *AppState, active bool)
	ToolsView      func(a *AppState, active bool)
	TasksView      func(a *AppState, active bool)
	MiniDockView   func(a *AppState)
	SettingsView   func(a *AppState)
	EraseOverlay   func(a *AppState)
	OnboardingView func(a *AppState)
	TourOverlay    func(a *AppState)
	LightboxView   func(a *AppState)
	ModalsView     func(a *AppState)
}

// MountShell renders the complete transparent GPU floating companion window:
//   - 120Hz MorphSpring Floating Ball <-> Full Panel animation
//   - Post-settle tight 84x84 OS ball window with exact circular SetInputRegion
//   - 8-edge invisible resize handles for frameless transparent window resizing
//   - Draggable 30 DIP titlebar (PS status dot, brand, Dock, Collapse, Close)
//   - Top Tab Bar (Create / Tools / Tasks + live spinner/badge + Settings gear)
//   - Pluggable tab views, Settings/Erase overlays, Onboarding, Lightbox, Toasts
func MountShell(a *AppState, views ShellViews) {
	c := ui.Current()
	a.AttachUIContext(c)
	c.Root().Style(s.Background(s.Transparent))
	reduce := c.Preferences().ReduceMotion

	ui.Effect(func() {
		c.SetTheme(BuildTheme(a.Palette()))
	})

	// Morph animation state: 1 = full panel, 0 = 52 DIP circular floating ball.
	morphAnim := ui.AnimateTo(func() float32 {
		if a.Collapsed.Get() {
			return 0
		}
		return 1
	}, MorphSpring)

	// Remember full-panel geometry when collapsing to tight 84x84 floating ball window.
	savedPanelW := 360 + int(2*FloatingMargin)
	savedPanelH := 680 + int(2*FloatingMargin)
	if a.Win != nil {
		if w, h := a.Win.Size(); w >= 300 && h >= 460 {
			savedPanelW, savedPanelH = w, h
		}
	}
	ballWindowTight := ui.NewSignal(false)
	var morphSettleCancel func()

	updateInputRegion := func(w, h float32, f MorphFrame, tight bool) {
		if a.Win == nil {
			return
		}
		if tight {
			// Tight 84x84 ball stage: clickable circle covers the 52 DIP ball inside 16 DIP margin.
			a.Win.SetInputRegion([]mygo.Rectangle{{
				X:      int(math.Round(float64(FloatingMargin))),
				Y:      int(math.Round(float64(FloatingMargin))),
				Width:  int(math.Round(float64(BallDiameter))),
				Height: int(math.Round(float64(BallDiameter))),
			}})
			return
		}
		a.Win.SetInputRegion([]mygo.Rectangle{{
			X:      max(0, int(math.Floor(float64(f.X-4)))),
			Y:      max(0, int(math.Floor(float64(f.Y-4)))),
			Width:  int(math.Ceil(float64(f.W + 8))),
			Height: int(math.Ceil(float64(f.H + 8))),
		}})
	}

	shrinkToTightBall := func() {
		if a.Win == nil || !a.Collapsed.Peek() || ballWindowTight.Peek() {
			return
		}
		wx, wy := a.Win.Position()
		ww, wh := a.Win.Size()
		if ww >= 260 && wh >= 300 {
			savedPanelW, savedPanelH = ww, wh
		}
		tightSize := int(BallDiameter + 2*FloatingMargin) // 84 DIP
		ballWinX := wx + ww - tightSize
		if a.AnchorLeft.Peek() {
			ballWinX = wx
		}
		ballWindowTight.Set(true)
		a.Win.SetMinimumSize(tightSize, tightSize)
		a.Win.SetSize(tightSize, tightSize)
		a.Win.SetPosition(ballWinX, wy)
		updateInputRegion(float32(tightSize), float32(tightSize), MorphFrame{}, true)
		if rt := a.runtime(); rt != nil {
			rt.RunGC()
		}
	}

	toggleCollapse := func(collapse bool) {
		if morphSettleCancel != nil {
			morphSettleCancel()
			morphSettleCancel = nil
		}
		if collapse {
			if a.Collapsed.Peek() {
				return
			}
			if a.Win != nil {
				if ww, wh := a.Win.Size(); ww >= 260 && wh >= 300 {
					savedPanelW, savedPanelH = ww, wh
				}
			}
			a.RestorePhotoshopFocus()
			a.Collapsed.Set(true)
			if a.Follower != nil {
				a.Follower.SetCustomCollapsed(true)
			}
			delay := 220 * time.Millisecond
			if reduce {
				delay = 20 * time.Millisecond
			}
			morphSettleCancel = c.After(delay, shrinkToTightBall)
			return
		}

		// Expand: first grow OS window back to full panel anchored to the ball's corner,
		// then drive MorphSpring 0 -> 1 cleanly in one transparent GPU pass (zero stretch flash).
		if !a.Collapsed.Peek() {
			return
		}
		if a.Win != nil && ballWindowTight.Peek() {
			bx, by := a.Win.Position()
			tightSize := int(BallDiameter + 2*FloatingMargin)
			nx := bx + tightSize - savedPanelW
			if a.AnchorLeft.Peek() {
				nx = bx
			}
			if nx < 0 {
				nx = 0
			}
			ballWindowTight.Set(false)
			a.Win.SetMinimumSize(300+int(2*FloatingMargin), 460+int(2*FloatingMargin))
			a.Win.SetPosition(nx, by)
			a.Win.SetSize(savedPanelW, savedPanelH)
		}
		if a.Follower != nil {
			a.Follower.SetCustomCollapsed(false)
		}
		a.Collapsed.Set(false)
		a.TriggerComfyAutoSync(nil)
	}
	a.SetCollapseHandler(toggleCollapse)

	// Global Escape handling for Lightbox / Settings / Onboarding / focus return.
	c.Root().OnKey(func(ev ui.KeyEvent) bool {
		if ev.Key != ui.KeyEscape {
			return false
		}
		if a.Lightbox.Peek() != nil {
			a.Lightbox.Set(nil)
			return true
		}
		if a.ShowPromptOptSetup.Peek() {
			a.ShowPromptOptSetup.Set(false)
			return true
		}
		if snap := a.Snapshot.Peek(); snap != nil && snap.UpdateState.HasActiveUpdate &&
			snap.UpdateState.LatestVersion != "" && a.SnoozedUpdateVersion.Peek() != snap.UpdateState.LatestVersion &&
			!a.ShowSettings.Peek() && !a.IsOnboardingVisiblePeek(snap) {
			a.SnoozedUpdateVersion.Set(snap.UpdateState.LatestVersion)
			return true
		}
		if a.ShowSettings.Peek() {
			if a.SettingsProviderID.Peek() != "" {
				a.CloseProviderDetail()
				return true
			}
			a.CloseSettings()
			return true
		}
		if snap := a.Snapshot.Peek(); a.IsOnboardingVisiblePeek(snap) {
			a.DismissOnboarding()
			return true
		}
		a.RestorePhotoshopFocus()
		return true
	})

	// Transparent stage filling the entire OS window.
	// Use ui.NewMemo + reactive style closures + ui.LiveOpacity so the 120Hz MorphSpring
	// animation runs purely in GPU property interpolation with zero subtree rebuilds per frame.
	var lastRegion mygo.Rectangle
	var hasLastRegion bool
	syncInputRegion := func(w, h float32, f MorphFrame, tight bool) {
		if a.Win == nil || a.Win.IsDestroyed() {
			return
		}
		var rect mygo.Rectangle
		if tight {
			rect = mygo.Rectangle{
				X:      int(math.Round(float64(FloatingMargin))),
				Y:      int(math.Round(float64(FloatingMargin))),
				Width:  int(math.Round(float64(BallDiameter))),
				Height: int(math.Round(float64(BallDiameter))),
			}
		} else {
			rect = mygo.Rectangle{
				X:      max(0, int(math.Floor(float64(f.X-4)))),
				Y:      max(0, int(math.Floor(float64(f.Y-4)))),
				Width:  int(math.Ceil(float64(f.W + 8))),
				Height: int(math.Ceil(float64(f.H + 8))),
			}
		}
		if hasLastRegion && lastRegion == rect {
			return
		}
		hasLastRegion = true
		lastRegion = rect
		a.Win.SetInputRegion([]mygo.Rectangle{rect})
	}

	frameMemo := ui.NewMemo(func() MorphFrame {
		sz := c.Size().Get()
		stageW, stageH := sz.Width, sz.Height
		if stageW <= 0 {
			stageW = float32(savedPanelW)
		}
		if stageH <= 0 {
			stageH = float32(savedPanelH)
		}
		p := a.Palette()
		if ballWindowTight.Get() {
			return MorphFrame{
				X:            FloatingMargin,
				Y:            FloatingMargin,
				W:            BallDiameter,
				H:            BallDiameter,
				Radius:       BallRadius,
				PanelOpacity: 0,
				BallOpacity:  1,
				Bg:           p.BallBg,
			}
		}
		dockEdge := a.BridgeStatus.Get().DockEdge
		docked := dockEdge != ""
		anchorLeft := a.AnchorLeft.Get() || dockEdge == "left"
		return EvalMorphFrameMode(stageW, stageH, anchorLeft, docked, morphAnim.Get(), p)
	})

	ui.Effect(func() {
		sz := c.Size().Get()
		syncInputRegion(sz.Width, sz.Height, frameMemo.Get(), ballWindowTight.Get())
	})

	stage := ui.Box().Style(
		s.Width(s.Fill),
		s.Height(s.Fill),
		s.Background(s.Transparent),
		s.Overflow(s.Clip),
	)
	stage.Children(func() {
		// Morphing GPU surface card (smoothly transitions between circular 52px ball & rounded panel).
		card := ui.Box().Key("companion-card").Style(
			s.Position(s.Absolute),
			s.Left(func() float32 { return frameMemo.Get().X }),
			s.Top(func() float32 { return frameMemo.Get().Y }),
			s.Width(func() float32 { return frameMemo.Get().W }),
			s.Height(func() float32 { return frameMemo.Get().H }),
			s.Radius(func() float32 { return frameMemo.Get().Radius }),
			s.Background(func() s.Color { return frameMemo.Get().Bg }),
			s.BorderWidth(1),
			s.BorderColor(func() s.Color {
				if frameMemo.Get().BallOpacity > 0.5 {
					return s.RGBA(255, 255, 255, 0.22)
				}
				return a.Palette().Border
			}),
			s.Shadow(FloatingShadowLayers(a.PalettePeek())),
			s.Overflow(s.Clip),
		)

		card.Children(func() {
			// 1. Floating Ball layer (GPU opacity fade + click-through when expanded)
			renderFloatingBallLayer(a, func() float32 { return frameMemo.Get().BallOpacity }, func() {
				toggleCollapse(false)
			})

			// 2. Full Panel layer (unmounted only when settled in tight 84x84 ball mode)
			ui.Show(func() bool { return !ballWindowTight.Get() }, func() {
				renderFullPanelLayer(a, func() float32 { return frameMemo.Get().PanelOpacity }, views, func() {
					toggleCollapse(true)
				})
			})
		})

		// 3. Frameless invisible resize handles (only when fully expanded)
		ui.Show(func() bool { return !ballWindowTight.Get() && !a.Collapsed.Get() && a.Win != nil }, func() {
			ui.Dynamic(func() {
				renderWindowResizeHandles(a, frameMemo.Get(), a.BridgeStatus.Get().DockEdge)
			})
		})
	})
}

func renderFloatingBallLayer(a *AppState, opacityFn func() float32, onExpand func()) {
	var pressX, pressY float32
	var dragging bool
	var moved bool

	ball := ui.Box().Key("floating-ball").Style(
		s.Position(s.Absolute),
		s.Insets(0),
		s.Radius(BallRadius),
		s.Align(s.Center),
		s.Justify(s.Center),
		ui.LiveOpacity(opacityFn),
		s.Cursor(s.CursorPointer),
	).PassThrough(func() bool { return !a.Collapsed.Get() })
	ball.OnPointer(func(ev ui.PointerEvent) {
		switch ev.Kind {
		case ui.PointerPress:
			if ev.Button != 0 {
				return
			}
			pressX, pressY = ev.Window.X, ev.Window.Y
			dragging = true
			moved = false
			if a.Host != nil {
				a.Host.BeginBallDrag()
			}
		case ui.PointerMove:
			if !dragging {
				return
			}
			dx := ev.Window.X - pressX
			dy := ev.Window.Y - pressY
			if !moved && math.Hypot(float64(dx), float64(dy)) >= 5 {
				moved = true
			}
			if moved && a.Host != nil {
				a.Host.UpdateBallDrag()
			}
		case ui.PointerRelease, ui.PointerCancel:
			if !dragging {
				return
			}
			wasMoved := moved
			dragging = false
			moved = false
			if a.Host != nil {
				a.Host.EndBallDrag()
			}
			if wasMoved && ev.Kind == ui.PointerRelease {
				a.RestorePhotoshopFocus()
			}
			if !wasMoved && ev.Kind == ui.PointerRelease && onExpand != nil {
				onExpand()
			}
		}
	})
	ball.Children(func() {
		if a.Icons.BrandMark != nil {
			ui.Image(a.Icons.BrandMark).Fit(ui.Contain).Style(s.Width(28), s.Height(28))
		}
	})
}

func renderFullPanelLayer(a *AppState, opacityFn func() float32, views ShellViews, onCollapse func()) {
	panel := ui.Column().Key("companion-panel").Style(
		s.Position(s.Absolute),
		s.Insets(0),
		ui.LiveOpacity(opacityFn),
		s.Background(func() s.Color { return a.Palette().Bg }),
	).PassThrough(func() bool { return a.Collapsed.Get() })

	panel.Children(func() {
		// 1. Companion Titlebar (mounted once so drag pointer capture survives BridgeStatus/Theme updates)
		renderTitlebar(a, onCollapse)

		// Bridge warning banner (reactive to BridgeStatus & Theme)
		ui.Dynamic(func() {
			p := a.Palette()
			st := a.BridgeStatus.Get()
			if st.Error != "" {
				ui.Row().Style(
					s.Width(s.Fill),
					s.Padding(5, 10),
					s.Align(s.Center),
					s.Justify(s.SpaceBetween),
					s.Gap(8),
					s.Background(p.WarningBg),
					s.BorderWidth(0, 0, 1, 0),
					s.BorderColor(p.WarningBorder),
					s.Shrink(0),
				).Children(func() {
					ui.Text(st.Error).Style(
						s.Grow(1),
						s.MinWidth(0),
						s.FontSize(11),
						s.TextColor(p.Warning),
					)
					if st.Displaced {
						PsButton(a, ButtonOptions{
							Label:   "重新连接",
							Small:   true,
							Variant: BtnSecondary,
							OnClick: func() {
								if a.Host != nil {
									a.Host.ReconnectBridge()
								}
							},
						})
					}
				})
			}
		})

		// 2. Main Workspace Area (clipped viewport with directional horizontal push/pop & tab slides)
		c := ui.Current()
		reduce := c != nil && c.Preferences().ReduceMotion

		ui.Box().Key("workspace-viewport").Style(
			s.Width(s.Fill),
			s.Grow(1),
			s.MinHeight(0),
			s.Overflow(s.Clip),
		).ChildExit(NavSlideChildExit(a.SurfaceSlideDir, reduce)).Children(func() {
			ui.DynamicOn(func() string {
				snap := a.Snapshot.Get()
				if snap == nil {
					return "loading"
				}
				if a.ShowSettings.Get() {
					return "settings"
				}
				if snap.EraseState.Active || snap.EraseState.AdjustingSelection {
					return "erase"
				}
				return "tabs"
			}, func(surface string) {
				dir := a.SurfaceSlideDir.Peek()
				switch surface {
				case "loading":
					ui.Column().Key("surface-loading").Style(
						s.Position(s.Absolute),
						s.Insets(0),
						s.Background(func() s.Color { return a.Palette().Bg }),
						s.Align(s.Center),
						s.Justify(s.Center),
						s.Gap(8),
						FadeTransition(reduce),
					).Children(func() {
						PsSpinner(18, a.PalettePeek().Accent)
					})
				case "settings":
					if views.SettingsView != nil {
						ui.Box().Key("surface-settings").Style(
							s.Position(s.Absolute),
							s.Insets(0),
							s.Background(func() s.Color { return a.Palette().Bg }),
							NavSlideTransition(dir, reduce),
						).Children(func() {
							views.SettingsView(a)
						})
					}
				case "erase":
					if views.EraseOverlay != nil {
						ui.Box().Key("surface-erase").Style(
							s.Position(s.Absolute),
							s.Insets(0),
							s.Background(func() s.Color { return a.Palette().Bg }),
							NavSlideTransition(dir, reduce),
						).Children(func() {
							views.EraseOverlay(a)
						})
					}
				default:
					ui.Column().Key("surface-tabs").Style(
						s.Position(s.Absolute),
						s.Insets(0),
						s.Background(func() s.Color { return a.Palette().Bg }),
						NavSlideTransition(dir, reduce),
					).Children(func() {
						renderTabBar(a)
						ui.Box().Key("tab-viewport").Style(
							s.Width(s.Fill),
							s.Grow(1),
							s.MinHeight(0),
							s.Overflow(s.Clip),
						).ChildExit(TabSlideChildExit(a.TabSlideDir, reduce)).Children(func() {
							ui.DynamicOn(func() string {
								if snap := a.Snapshot.Get(); a.IsOnboardingVisible(snap) {
									return "onboarding"
								}
								return string(a.ActiveTab.Get())
							}, func(page string) {
								tabDir := a.TabSlideDir.Peek()
								ui.Box().Key("tab-page-"+page).Style(
									s.Position(s.Absolute),
									s.Insets(0),
									s.Background(func() s.Color { return a.Palette().Bg }),
									TabSlideTransition(tabDir, reduce),
								).Children(func() {
									switch page {
									case "onboarding":
										if views.OnboardingView != nil {
											views.OnboardingView(a)
										}
									case string(TabCreate):
										if views.CreateView != nil {
											views.CreateView(a, true)
										}
									case string(TabTools):
										if views.ToolsView != nil {
											views.ToolsView(a, true)
										}
									case string(TabTasks):
										if views.TasksView != nil {
											views.TasksView(a, true)
										}
									}
								})
							})
						})
					})
				}
			})
		})

		// 3. Reactive overlays (Tour, Modals, Lightbox, Toasts)
		if views.TourOverlay != nil {
			views.TourOverlay(a)
		}
		if views.ModalsView != nil {
			views.ModalsView(a)
		}
		if views.LightboxView != nil {
			views.LightboxView(a)
		}
		PsToastHost(a)
	})
}

type titlebarDragState struct {
	active    bool
	startX    float32
	startY    float32
	winStartX int
	winStartY int
}

func renderTitlebar(a *AppState, onCollapse func()) {
	renderTitlebarWithState(a, &titlebarDragState{}, onCollapse)
}

func renderTitlebarWithState(a *AppState, drag *titlebarDragState, onCollapse func()) {
	if drag == nil {
		drag = &titlebarDragState{}
	}

	bar := ui.Row().Key("companion-titlebar").Style(
		s.Width(s.Fill),
		s.Height(30),
		s.Padding(0, 6, 0, 10),
		s.Align(s.Center),
		s.Gap(6),
		s.Background(func() s.Color { return a.Palette().HeaderBg }),
		s.BorderWidth(0, 0, 1, 0),
		s.BorderColor(func() s.Color { return a.Palette().Divider }),
		s.Shrink(0),
	)

	// Draggable left region using direct window drag without activating/stealing PS focus.
	bar.Children(func() {
		dragArea := ui.Row().Key("companion-titlebar-drag").Style(
			s.Grow(1),
			s.MinWidth(0),
			s.Height(30),
			s.Align(s.Center),
			s.Gap(6),
		)
		dragArea.OnPointer(func(ev ui.PointerEvent) {
			switch ev.Kind {
			case ui.PointerPress:
				if ev.Button != 0 {
					return
				}
				drag.active = true
				drag.startX, drag.startY = ev.Window.X, ev.Window.Y
				if a.Win != nil {
					drag.winStartX, drag.winStartY = a.Win.Position()
				}
				// Do NOT call RestorePhotoshopFocus() on PointerPress: on macOS NSPanel,
				// resignKeyWindow immediately emits SurfaceBlur which makes MyGo cancel
				// the active pointer press before the first drag move arrives.
				// Focus is returned cleanly on PointerRelease once dragging finishes.
				if a.Host != nil {
					a.Host.BeginBallDrag()
				}
			case ui.PointerMove:
				if !drag.active {
					return
				}
				if a.Host != nil {
					a.Host.UpdateBallDrag()
					return
				}
				if a.Win == nil {
					return
				}
				dx := int(math.Round(float64(ev.Window.X - drag.startX)))
				dy := int(math.Round(float64(ev.Window.Y - drag.startY)))
				if dx != 0 || dy != 0 {
					drag.winStartX += dx
					drag.winStartY += dy
					a.Win.SetPosition(drag.winStartX, drag.winStartY)
				}
			case ui.PointerRelease, ui.PointerCancel:
				if !drag.active {
					return
				}
				drag.active = false
				if a.Host != nil {
					a.Host.EndBallDrag()
				}
				if ev.Kind == ui.PointerRelease {
					a.RestorePhotoshopFocus()
				}
			}
		})
		dragArea.Children(func() {
			if a.Icons.BrandMark != nil {
				ui.Image(a.Icons.BrandMark).Fit(ui.Contain).Style(s.Width(13), s.Height(13), s.Shrink(0))
			}
			ui.Text("痕迹 AI").Style(
				s.FontSize(12),
				s.FontWeight(s.Semibold),
				s.TextColor(func() s.Color { return a.Palette().Text }),
				s.Shrink(0),
			)
			ui.Dynamic(func() {
				p := a.Palette()
				st := a.BridgeStatus.Get()
				statusTxt := ""
				statusCol := p.TextMuted
				if !st.Connected {
					if st.BridgeOutdated {
						statusTxt = "桥版本过旧"
						statusCol = p.Warning
					} else if st.Displaced {
						statusTxt = "连接已接管"
						statusCol = p.Warning
					} else {
						statusTxt = "未连接 Photoshop"
					}
				}
				if statusTxt != "" {
					ui.Text(statusTxt).Style(s.Grow(1), s.MinWidth(0), s.SingleLine(true), s.FontSize(11), s.TextColor(statusCol))
				} else {
					ui.Box().Style(s.Grow(1))
				}
			})
		})

		// Right titlebar controls: Dock toggle, Collapse to Floating Ball, Close
		ui.Dynamic(func() {
			st := a.BridgeStatus.Get()
			if st.Connected {
				docked := st.DockEdge != ""
				PsIconButton(a, IconDock, "吸附/脱离 Photoshop", 22, docked, func() {
					if a.Host != nil {
						a.Host.ToggleDock()
					}
				})
			}
		})
		PsIconButton(a, IconCollapse, "收起为悬浮球", 22, false, onCollapse)
		PsIconButton(a, IconX, a.T("btn_close"), 22, false, func() {
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
				a.FlushSettingsSync(ctx)
				if rt := a.runtime(); rt != nil {
					_ = rt.FlushPersistence(ctx)
				}
				cancel()
				if a.Win != nil {
					a.Win.Close()
				}
			}()
		})
	})
}

func renderTabBar(a *AppState) {
	ui.Dynamic(func() {
		p := a.Palette()
		snap := a.Snapshot.Get()
		cur := a.ActiveTab.Get()
		sum := a.TaskSummary.Get()

		ui.Row().Key("main-tab-bar").Style(
			s.Width(s.Fill),
			s.Height(32),
			s.Padding(0, 10),
			s.Align(s.Center),
			s.Gap(12),
			s.BorderWidth(0, 0, 1, 0),
			s.BorderColor(p.Divider),
			s.Shrink(0),
		).Children(func() {
			renderTab := func(id MainTab, label string, badge bool) {
				active := cur == id
				fg := p.TextMuted
				weight := s.Regular
				if active {
					fg = p.Text
					weight = s.Medium
				}
				col := ui.Column().Key("tab-"+string(id)).Style(
					s.Height(32),
					s.Justify(s.SpaceBetween),
					s.Align(s.Center),
					s.Cursor(s.CursorPointer),
					ColorTransition(ui.Current() != nil && ui.Current().Preferences().ReduceMotion),
				)
				col.OnClick(func() { a.SelectTab(id) })
				col.Children(func() {
					ui.Box().Style(s.Height(2))
					ui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
						ui.Text(label).Style(s.FontSize(12), s.FontWeight(weight), s.TextColor(fg), s.SingleLine(true))
						if badge && sum.BadgeKind != TaskBadgeNone && sum.BadgeCount > 0 {
							bg := p.Accent
							txt := FormatCompactCount(sum.BadgeCount)
							switch sum.BadgeKind {
							case TaskBadgeCompleted:
								bg = p.Success
								txt = "+" + txt
							case TaskBadgeFailed:
								bg = p.Danger
							}
							ui.Row().Style(
								s.Height(16),
								s.Padding(0, 6),
								s.Radius(8),
								s.Align(s.Center),
								s.Gap(4),
								s.Background(bg),
							).Children(func() {
								if sum.BadgeKind == TaskBadgeRunning {
									PsSpinner(10, p.OnAccent)
								}
								ui.Text(txt).Style(s.FontSize(10), s.FontWeight(s.Semibold), s.TextColor(p.OnAccent))
							})
						}
					})
					indBg := s.Transparent
					if active {
						indBg = p.Accent
					}
					ui.Box().Style(s.Width(s.Fill), s.Height(2), s.Radius(1), s.Background(indBg))
				})
			}

			renderTab(TabCreate, a.T("tab_create"), false)
			renderTab(TabTools, a.T("tab_tools"), false)
			renderTab(TabTasks, a.T("tab_tasks"), true)

			ui.Box().Style(s.Grow(1))

			// Settings gear icon button with update indicator dot
			ui.Box().Style(s.Width(24), s.Height(24)).Children(func() {
				PsIconButton(a, IconSettings, a.T("title_settings"), 24, false, func() {
					a.OpenSettings(SettingsTabGeneral, FilterAll, "")
				})
				if snap != nil && snap.UpdateState.HasActiveUpdate {
					ui.Box().Style(
						s.Position(s.Absolute),
						s.Top(2),
						s.Right(2),
						s.Width(6),
						s.Height(6),
						s.Radius(3),
						s.Background(p.Accent),
					).PassThrough(true)
				}
			})
		})
	})
}

func renderWindowResizeHandles(a *AppState, frame MorphFrame, dockEdge string) {
	win := a.Win
	if win == nil {
		return
	}
	const edge = float32(6)
	minW := 300 + int(2*FloatingMargin)
	minH := 460 + int(2*FloatingMargin)
	if dockEdge != "" {
		minW = 300
		minH = 460
	}

	type handleSpec struct {
		key    string
		x, y   float32
		w, h   float32
		dx, dy int // -1 left/top, 0 none, +1 right/bottom
		cursor s.CursorShape
	}
	var specs []handleSpec
	switch dockEdge {
	case "right":
		// Flush docked beside PS right Layers dock: expose full-height inner left border drag-to-resize.
		specs = []handleSpec{
			{"rz-l", frame.X, frame.Y, edge, frame.H, -1, 0, s.CursorResizeEW},
		}
	case "left":
		// Flush docked beside PS left Toolbar: expose full-height inner right border drag-to-resize.
		specs = []handleSpec{
			{"rz-r", frame.X + frame.W - edge, frame.Y, edge, frame.H, 1, 0, s.CursorResizeEW},
		}
	default:
		specs = []handleSpec{
			{"rz-r", frame.X + frame.W - 2, frame.Y + edge, edge, frame.H - 2*edge, 1, 0, s.CursorResizeEW},
			{"rz-l", frame.X - edge + 2, frame.Y + edge, edge, frame.H - 2*edge, -1, 0, s.CursorResizeEW},
			{"rz-b", frame.X + edge, frame.Y + frame.H - 2, frame.W - 2*edge, edge, 0, 1, s.CursorResizeNS},
			{"rz-br", frame.X + frame.W - 4, frame.Y + frame.H - 4, edge + 4, edge + 4, 1, 1, s.CursorResizeNWSE},
			{"rz-bl", frame.X - edge + 2, frame.Y + frame.H - 4, edge + 4, edge + 4, -1, 1, s.CursorResizeNESW},
		}
	}

	for _, sp := range specs {
		h := sp
		var active bool
		var sx, sy float32
		var origX, origY, origW, origH int

		box := ui.Box().Key(h.key).Style(
			s.Position(s.Absolute),
			s.Left(h.x),
			s.Top(h.y),
			s.Width(h.w),
			s.Height(h.h),
			s.Cursor(h.cursor),
			s.ZIndex(95),
		)
		box.OnPointer(func(ev ui.PointerEvent) {
			switch ev.Kind {
			case ui.PointerPress:
				if ev.Button != 0 {
					return
				}
				active = true
				sx, sy = ev.Window.X, ev.Window.Y
				origX, origY = win.Position()
				origW, origH = win.Size()
			case ui.PointerMove:
				if !active {
					return
				}
				deltaX := int(math.Round(float64(ev.Window.X - sx)))
				deltaY := int(math.Round(float64(ev.Window.Y - sy)))
				nx, ny, nw, nh := origX, origY, origW, origH
				if h.dx > 0 {
					nw = max(minW, origW+deltaX)
				} else if h.dx < 0 {
					nw = max(minW, origW-deltaX)
					nx = origX + (origW - nw)
				}
				if h.dy > 0 {
					nh = max(minH, origH+deltaY)
				}
				if nx != origX || ny != origY {
					win.SetPosition(nx, ny)
				}
				if nw != origW || nh != origH {
					win.SetSize(nw, nh)
				}
			case ui.PointerRelease, ui.PointerCancel:
				if active {
					active = false
					if a.Follower != nil {
						a.Follower.NotifyMoveSizeEnd()
					}
				}
			}
		})
	}
}
