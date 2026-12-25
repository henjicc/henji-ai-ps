// Command companion-poc is the Phase 0 minimal runnable MyGo native GPU companion prototype.
// Built with `-tags mygo_nowebview`, it embeds zero WebView2 / Chromium dependencies and verifies:
//   - 120Hz GPU Floating Ball <-> Panel morphing with zero window flash
//   - Live Photoshop bridge connection + 4-tier PS theme synchronization
//   - WS_EX_NOACTIVATE smart focus (preserving PS selection marching ants)
//   - Native TextArea + TextRanges `@` mention chips + Windows Chinese IME protection
package main

import (
	"fmt"
	"log"
	"math"
	"sync"
	"time"

	"github.com/egoist/mygo"
	_ "github.com/egoist/mygo/locales/zh-Hans"
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	installerAssets "github.com/henjicc/henji-ai-ps/installer/assets"
	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/follow"
	"github.com/henjicc/henji-ai-ps/installer/internal/nativeui"
)

const (
	defaultPanelW = 360
	defaultPanelH = 560
)

func main() {
	mygo.App.SetLanguages("zh-CN", "en-US")

	brandBytes, _ := installerAssets.FS.ReadFile("brand-mark.svg")
	svgBrand, _ := ui.ParseSVG(brandBytes)

	themeSig := ui.NewSignal(nativeui.ThemeDark)
	statusSig := ui.NewSignal(companion.BridgeStatus{})
	docSummarySig := ui.NewSignal("未检测到打开文档")
	promptSig := ui.NewSignal("把 @图1 的主体替换为赛博朋克风格，保持光照一致")
	lastSubmitSig := ui.NewSignal("")
	textFocusActiveSig := ui.NewSignal(false)
	collapsedSig := ui.NewSignal(false)
	anchorLeftSig := ui.NewSignal(false)
	candidatesSig := ui.NewSignalFunc([]nativeui.MentionCandidate{
		{ID: "ref-1", Kind: nativeui.MentionRef, Label: "图1", Meta: "当前画布 / 选区"},
		{ID: "ref-2", Kind: nativeui.MentionRef, Label: "图2", Meta: "参考图"},
		{ID: "ab-1", Kind: nativeui.MentionArtboard, Label: "画板1", Meta: "1024×1024"},
		{ID: "layer-1", Kind: nativeui.MentionLayer, Label: "背景图层", Meta: "PS 图层"},
	}, nil)

	var win *mygo.Window
	var follower *follow.Follower
	var hostSvc *companion.HostService

	runOnUI := func(fn func()) {
		if win != nil && !win.IsDestroyed() {
			win.Update(fn)
		}
	}

	var err error
	hostSvc, err = companion.NewHostService(companion.Options{
		LocaleFunc: mygo.App.Locale,
		EmitStatus: func(st companion.BridgeStatus) {
			runOnUI(func() {
				statusSig.Set(st)
				if st.Theme != "" {
					themeSig.Set(nativeui.NormalizeTheme(st.Theme))
				}
			})
		},
		EmitPsEvent: func(ev companion.PsEventPayload) {
			runOnUI(func() {
				m, ok := ev.State.(map[string]any)
				if !ok {
					return
				}
				if rawTheme, ok := m["theme"].(string); ok && rawTheme != "" {
					themeSig.Set(nativeui.NormalizeTheme(rawTheme))
				}
				updateDocAndLayers(m, docSummarySig, candidatesSig)
			})
		},
	})
	if err != nil {
		log.Fatalf("init companion host service: %v", err)
	}
	defer hostSvc.Cleanup()

	stageW := defaultPanelW + int(2*nativeui.FloatingMargin)
	stageH := defaultPanelH + int(2*nativeui.FloatingMargin)

	var ballDragMu sync.Mutex
	var ballDragging bool
	var ballMoved bool
	var ballStartX, ballStartY float32
	var ballWinStart mygo.Point

	var lastRegion []mygo.Rectangle
	syncRegion := func(r ui.Rect) {
		if win == nil || win.IsDestroyed() || r.W <= 0 || r.H <= 0 {
			return
		}
		rect := mygo.Rectangle{
			X:      int(math.Floor(float64(r.X))),
			Y:      int(math.Floor(float64(r.Y))),
			Width:  int(math.Ceil(float64(r.W))),
			Height: int(math.Ceil(float64(r.H))),
		}
		if len(lastRegion) == 1 && lastRegion[0] == rect {
			return
		}
		lastRegion = []mygo.Rectangle{rect}
		win.SetInputRegion(lastRegion)
	}

	mygo.App.WhenReady(func() {
		win = mygo.NewWindow(mygo.WindowOptions{
			Title:           "痕迹 AI · Native UI PoC",
			Hidden:          true,
			Width:           stageW,
			Height:          stageH,
			Frameless:       true,
			Transparent:     true,
			DisableResize:   true,
			DisableShadow:   true,
			SkipTaskbar:     true,
			DisableMinimize: true,
			DisableMaximize: true,
			Content: ui.View(func() {
				c := ui.Current()
				c.Root().Style(s.Background(s.Transparent))

				// Sync MyGo ui.Theme live whenever PS 4-tier theme changes.
				ui.Effect(func() {
					p := nativeui.PaletteFor(themeSig.Get())
					c.SetTheme(nativeui.BuildTheme(p))
				})

				morphAnim := ui.NewAnimated(1.0, nativeui.MorphSpring)
				ui.Watch(collapsedSig.Get, func(collapsed, _ bool) {
					if collapsed {
						if textFocusActiveSig.Peek() {
							textFocusActiveSig.Set(false)
							hostSvc.RestorePhotoshopFocus()
						}
						if c.Preferences().ReduceMotion {
							morphAnim.Jump(0)
						} else {
							morphAnim.Animate(0, nativeui.MorphSpring)
						}
					} else {
						if c.Preferences().ReduceMotion {
							morphAnim.Jump(1)
						} else {
							morphAnim.Animate(1, nativeui.MorphSpring)
						}
					}
				})

				// Root transparent stage
				root := ui.Box().Key("poc-stage-root").Style(
					s.Width(s.Fill),
					s.Height(s.Fill),
					s.Background(s.Transparent),
				)

				var promptCtrl *nativeui.PromptEditorController

				// Clicking anywhere outside the text input returns focus to Photoshop so marching ants stay alive.
				restorePS := func() {
					if textFocusActiveSig.Peek() {
						textFocusActiveSig.Set(false)
						hostSvc.RestorePhotoshopFocus()
					}
				}

				root.Children(func() {
					frame := ui.NewMemo(func() nativeui.MorphFrame {
						sz := c.Size().Get()
						sw, sh := sz.Width, sz.Height
						if sw <= 0 {
							sw = float32(stageW)
						}
						if sh <= 0 {
							sh = float32(stageH)
						}
						return nativeui.EvalMorphFrame(
							sw, sh,
							anchorLeftSig.Get(),
							morphAnim.Get(),
							nativeui.PaletteFor(themeSig.Get()),
						)
					})

					// Keep Win32 click-through region locked to the morphing GPU card!
					ui.Effect(func() {
						f := frame.Get()
						syncRegion(ui.Rect{X: f.X, Y: f.Y, W: f.W, H: f.H})
					})

					card := ui.Box().Key("morph-card").Style(
						s.Position(s.Absolute),
						s.Left(func() float32 { return frame.Get().X }),
						s.Top(func() float32 { return frame.Get().Y }),
						s.Width(func() float32 { return frame.Get().W }),
						s.Height(func() float32 { return frame.Get().H }),
						s.Radius(func() float32 { return frame.Get().Radius }),
						s.Background(func() s.Color { return frame.Get().Bg }),
						s.BorderWidth(1),
						s.BorderColor(func() s.Color {
							p := nativeui.PaletteFor(themeSig.Get())
							if collapsedSig.Get() {
								return s.RGBA(255, 255, 255, 0.24)
							}
							return p.Border
						}),
						s.Overflow(s.Clip),
						s.Shadow(nativeui.FloatingShadowLayers(nativeui.PaletteFor(themeSig.Peek()))),
					)

					card.Children(func() {
						// Layer 1: Full Panel UI (fades out cleanly as card morphs into 52px ball)
						panelLayer := ui.Column().Key("panel-layer").Style(
							s.Position(s.Absolute),
							s.Left(0), s.Top(0),
							s.Width(float32(defaultPanelW)),
							s.Height(float32(defaultPanelH)),
							ui.LiveOpacity(func() float32 { return frame.Get().PanelOpacity }),
						).PassThrough(func() bool { return collapsedSig.Get() })

						panelLayer.Children(func() {
							// Header bar (draggable)
							hdr := ui.Row().Style(
								s.Width(s.Fill),
								s.Height(34),
								s.Padding(0, 8, 0, 12),
								s.Align(s.Center),
								s.Justify(s.SpaceBetween),
								s.Background(func() s.Color { return nativeui.PaletteFor(themeSig.Get()).HeaderBg }),
								s.BorderWidth(0, 0, 1, 0),
								s.BorderColor(func() s.Color { return nativeui.PaletteFor(themeSig.Get()).Divider }),
							).DragWindow()

							hdr.Children(func() {
								ui.Row().Style(s.Align(s.Center), s.Gap(7)).Children(func() {
									// Live PS status dot
									ui.Box().Style(
										s.Width(8), s.Height(8), s.Radius(4),
										s.Background(func() s.Color {
											st := statusSig.Get()
											p := nativeui.PaletteFor(themeSig.Get())
											if st.Connected {
												return p.Success
											}
											if st.BridgeOutdated || st.Displaced {
												return p.Warning
											}
											return p.TextSubtle
										}),
									)
									if svgBrand != nil {
										ui.Icon(svgBrand).Style(s.Width(13), s.Height(15), s.TextColor(s.Hex("#09A8F7")))
									}
									ui.Text("痕迹 AI").Style(
										s.FontSize(12), s.FontWeight(s.Semibold),
										s.TextColor(func() s.Color { return nativeui.PaletteFor(themeSig.Get()).Text }),
									)
									ui.Text(func() string {
										st := statusSig.Get()
										if st.Connected {
											if st.PSVersion != "" {
												return "PS " + st.PSVersion
											}
											return "已连接"
										}
										return "等待 Photoshop"
									}).Style(
										s.FontSize(11),
										s.TextColor(func() s.Color { return nativeui.PaletteFor(themeSig.Get()).TextMuted }),
									)
								})

								ui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
									renderHdrBtn("收起", themeSig, func() {
										restorePS()
										collapsedSig.Set(true)
									})
									renderHdrBtn("×", themeSig, func() {
										if win != nil {
											win.Close()
										}
									})
								})
							})

							// Main PoC body
							body := ui.Column().Style(
								s.Width(s.Fill),
								s.Grow(1),
								s.Padding(12),
								s.Gap(10),
							)
							body.OnPointer(func(ev ui.PointerEvent) {
								if ev.Kind == ui.PointerPress {
									restorePS()
								}
							})

							body.Children(func() {
								// 1. 4-tier PS Theme live switcher
								ui.Column().Style(s.Width(s.Fill), s.Gap(5)).Children(func() {
									ui.Text("PS 主题同步").Style(
										s.FontSize(11),
										s.TextColor(func() s.Color { return nativeui.PaletteFor(themeSig.Get()).TextMuted }),
									)
									ui.Row().Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
										themes := []struct {
											id    nativeui.ThemeName
											label string
										}{
											{nativeui.ThemeDarkest, "极深"},
											{nativeui.ThemeDark, "深灰"},
											{nativeui.ThemeMedium, "中灰"},
											{nativeui.ThemeLight, "浅灰"},
										}
										for _, th := range themes {
											tid := th.id
											lbl := th.label
											btn := ui.Box().Style(
												s.Grow(1), s.Height(26), s.Radius(4),
												s.Align(s.Center), s.Justify(s.Center),
												s.Cursor(s.CursorPointer),
												s.BorderWidth(1),
												s.Background(func() s.Color {
													p := nativeui.PaletteFor(themeSig.Get())
													if themeSig.Get() == tid {
														return p.Accent
													}
													return p.Surface
												}),
												s.BorderColor(func() s.Color {
													p := nativeui.PaletteFor(themeSig.Get())
													if themeSig.Get() == tid {
														return p.Accent
													}
													return p.Border
												}),
												nativeui.ColorTransition(false),
											)
											btn.OnClick(func() {
												restorePS()
												themeSig.Set(tid)
											})
											btn.Children(func() {
												ui.Text(lbl).Style(
													s.FontSize(11),
													s.TextColor(func() s.Color {
														p := nativeui.PaletteFor(themeSig.Get())
														if themeSig.Get() == tid {
															return p.OnAccent
														}
														return p.Text
													}),
												)
											})
										}
									})
								})

								// 2. Live status card (PS doc + focus state)
								ui.Row().Style(
									s.Width(s.Fill),
									s.Padding(8, 10),
									s.Radius(6),
									s.Justify(s.SpaceBetween),
									s.Align(s.Center),
									s.Background(func() s.Color { return nativeui.PaletteFor(themeSig.Get()).CardBg }),
									s.BorderWidth(1),
									s.BorderColor(func() s.Color { return nativeui.PaletteFor(themeSig.Get()).Border }),
								).Children(func() {
									ui.Text(docSummarySig.Get).Style(
										s.FontSize(11),
										s.TextColor(func() s.Color { return nativeui.PaletteFor(themeSig.Get()).Text }),
									)
									ui.Text(func() string {
										if textFocusActiveSig.Get() {
											return "输入态"
										}
										return "保蚂蚁线"
									}).Style(
										s.FontSize(10),
										s.Padding(2, 6),
										s.Radius(3),
										s.Background(func() s.Color {
											p := nativeui.PaletteFor(themeSig.Get())
											if textFocusActiveSig.Get() {
												return p.AccentSoft
											}
											return p.Surface
										}),
										s.TextColor(func() s.Color {
											p := nativeui.PaletteFor(themeSig.Get())
											if textFocusActiveSig.Get() {
												return p.Link
											}
											return p.TextMuted
										}),
									)
								})

								// 3. Native PromptEditor PoC (`@` picker + TextRanges chips + Chinese IME)
								ui.Column().Style(s.Width(s.Fill), s.Gap(5)).Children(func() {
									ui.Row().Style(s.Width(s.Fill), s.Justify(s.SpaceBetween), s.Align(s.Center)).Children(func() {
										ui.Text("提示词（输入 @ 选图 · Ctrl+Enter 提交）").Style(
											s.FontSize(11),
											s.TextColor(func() s.Color { return nativeui.PaletteFor(themeSig.Get()).TextMuted }),
										)
										ui.Text(func() string {
											if promptCtrl != nil && promptCtrl.Composing.Get() {
												return "IME 组字中"
											}
											return ""
										}).Style(
											s.FontSize(10),
											s.TextColor(func() s.Color { return nativeui.PaletteFor(themeSig.Get()).Link }),
										)
									})

									promptCtrl = nativeui.RenderPromptEditorPoC(nativeui.PromptEditorOptions{
										Value:       promptSig,
										Placeholder: "输入画面描述，键入 @ 引用画布或图层...",
										Candidates:  candidatesSig.Get,
										Palette: func() nativeui.PSPalette {
											return nativeui.PaletteFor(themeSig.Get())
										},
										OnFocusChange: func(focused bool) {
											textFocusActiveSig.Set(focused)
											if focused {
												hostSvc.ActivateTextInput()
											} else {
												hostSvc.RestorePhotoshopFocus()
											}
										},
										OnPointerActivate: func() {
											textFocusActiveSig.Set(true)
											hostSvc.ActivateTextInput()
										},
										OnEscapeOutsideMenu: func() {
											textFocusActiveSig.Set(false)
											hostSvc.RestorePhotoshopFocus()
										},
										OnSubmit: func(prompt string) {
											lastSubmitSig.Set(fmt.Sprintf("[%s] %s", time.Now().Format("15:04:05"), prompt))
											textFocusActiveSig.Set(false)
											hostSvc.RestorePhotoshopFocus()
										},
									})
								})

								// 4. Primary action button (does NOT steal PS focus!)
								submitBtn := ui.Row().Style(
									s.Width(s.Fill),
									s.Height(32),
									s.Radius(5),
									s.Align(s.Center),
									s.Justify(s.Center),
									s.Cursor(s.CursorPointer),
									s.Background(s.Palette.Accent),
									s.Hover(s.Background(s.Palette.AccentHover)),
									nativeui.ColorTransition(false),
								)
								submitBtn.OnClick(func() {
									restorePS()
									lastSubmitSig.Set(fmt.Sprintf("[%s] %s", time.Now().Format("15:04:05"), promptSig.Peek()))
								})
								submitBtn.Children(func() {
									ui.Text("生成").Style(
										s.FontSize(12), s.FontWeight(s.Medium),
										s.TextColor(s.Hex("#FFFFFF")),
									)
								})

								ui.Show(func() bool { return lastSubmitSig.Get() != "" }, func() {
									ui.Text(lastSubmitSig.Get).Style(
										s.FontSize(11),
										s.TextColor(func() s.Color { return nativeui.PaletteFor(themeSig.Get()).Success }),
									)
								})
							})
						})

						// Layer 2: Circular Floating Ball (52x52 GPU anti-aliased circle + brand mark)
						ballLayer := ui.Box().Key("ball-layer").Style(
							s.Position(s.Absolute),
							s.Left(0), s.Top(0),
							s.Width(nativeui.BallDiameter),
							s.Height(nativeui.BallDiameter),
							s.Align(s.Center),
							s.Justify(s.Center),
							s.Cursor(s.CursorPointer),
							ui.LiveOpacity(func() float32 { return frame.Get().BallOpacity }),
						).PassThrough(func() bool { return !collapsedSig.Get() })

						ballLayer.OnPointer(func(ev ui.PointerEvent) {
							if ev.Button != 0 && ev.Kind == ui.PointerPress {
								return
							}
							switch ev.Kind {
							case ui.PointerPress:
								ballDragMu.Lock()
								ballDragging = true
								ballMoved = false
								ballStartX, ballStartY = ev.X, ev.Y
								if win != nil {
									wx, wy := win.Position()
									ballWinStart = mygo.Point{X: wx, Y: wy}
								}
								ballDragMu.Unlock()
							case ui.PointerMove:
								ballDragMu.Lock()
								active := ballDragging
								dx, dy := ev.X-ballStartX, ev.Y-ballStartY
								if active && !ballMoved && math.Hypot(float64(dx), float64(dy)) >= 5 {
									ballMoved = true
								}
								moved := ballMoved
								orig := ballWinStart
								ballDragMu.Unlock()
								if active && moved && win != nil {
									win.SetPosition(orig.X+int(math.Round(float64(dx))), orig.Y+int(math.Round(float64(dy))))
									wx, wy := win.Position()
									ballDragMu.Lock()
									ballWinStart = mygo.Point{X: wx, Y: wy}
									ballDragMu.Unlock()
								}
							case ui.PointerRelease, ui.PointerCancel:
								ballDragMu.Lock()
								wasDragging := ballDragging
								wasMoved := ballMoved
								ballDragging = false
								ballMoved = false
								ballDragMu.Unlock()
								if wasDragging && !wasMoved && ev.Kind == ui.PointerRelease {
									collapsedSig.Set(false)
								}
							}
						})

						ballLayer.Children(func() {
							if svgBrand != nil {
								ui.Icon(svgBrand).Style(s.Width(26), s.Height(30), s.TextColor(s.Hex("#09A8F7")))
							}
						})
					})
				})
			}),
		})

		hostSvc.AttachWindow(win)
		win.OnReadyToShow(func() {
			follower = follow.Start(win.NativeHandle())
			hostSvc.AttachFollower(follower)
			win.ShowInactive()
			present := func() {
				runOnUI(func() {
					collapsedSig.Set(false)
				})
				win.ShowInactive()
				follower.Present()
			}
			win.OnClosed(func() {
				follower.Stop()
			})
			go hostSvc.RunBridgeLoop(follower, present)
		})
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}

func renderHdrBtn(label string, themeSig *ui.Signal[nativeui.ThemeName], onClick func()) {
	btn := ui.Box().Style(
		s.Height(22),
		s.Padding(0, 7),
		s.Radius(4),
		s.Align(s.Center),
		s.Justify(s.Center),
		s.Cursor(s.CursorPointer),
		s.Background(s.Transparent),
		s.Hover(s.Background(s.Palette.SurfaceHover)),
		nativeui.ColorTransition(false),
	)
	btn.OnClick(onClick)
	btn.Children(func() {
		ui.Text(label).Style(
			s.FontSize(11),
			s.TextColor(func() s.Color { return nativeui.PaletteFor(themeSig.Get()).TextMuted }),
		)
	})
}

func updateDocAndLayers(
	state map[string]any,
	docSummarySig *ui.Signal[string],
	candidatesSig *ui.Signal[[]nativeui.MentionCandidate],
) {
	docs, _ := state["documents"].([]any)
	activeID := intFromAny(state["activeDocumentId"])
	if len(docs) == 0 {
		docSummarySig.Set("未检测到打开文档")
		return
	}
	var active map[string]any
	for _, raw := range docs {
		d, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if active == nil || intFromAny(d["id"]) == activeID {
			active = d
		}
	}
	if active == nil {
		return
	}
	name, _ := active["name"].(string)
	w := intFromAny(active["width"])
	h := intFromAny(active["height"])
	docSummarySig.Set(fmt.Sprintf("%s (%d×%d)", name, w, h))

	cands := []nativeui.MentionCandidate{
		{ID: "ref-1", Kind: nativeui.MentionRef, Label: "图1", Meta: "当前画布 / 选区"},
	}
	if layers, ok := active["layers"].([]any); ok {
		for _, rawL := range layers {
			lm, ok := rawL.(map[string]any)
			if !ok {
				continue
			}
			lname, _ := lm["name"].(string)
			lid := intFromAny(lm["id"])
			isAB, _ := lm["isArtboard"].(bool)
			kind := nativeui.MentionLayer
			meta := "PS 图层"
			if isAB {
				kind = nativeui.MentionArtboard
				meta = "画板"
			}
			if lname != "" {
				cands = append(cands, nativeui.MentionCandidate{
					ID:    fmt.Sprintf("ps-%d", lid),
					Kind:  kind,
					Label: lname,
					Meta:  meta,
				})
			}
			if len(cands) >= 12 {
				break
			}
		}
	}
	candidatesSig.Set(cands)
}

func intFromAny(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	default:
		return 0
	}
}
