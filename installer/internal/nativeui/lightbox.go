package nativeui

import (
	"fmt"
	"math"
	"strconv"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

const (
	lightboxMinZoom         = 0.5
	lightboxMaxZoom         = 8.0
	lightboxDoubleClickZoom = 2.5
	lightboxPanOverscroll   = 24.0
)

// LightboxViewport holds interactive pan/zoom transform state.
type LightboxViewport struct {
	Zoom float64
	TX   float64
	TY   float64
}

// ClampLightboxZoom bounds zoom into [0.5, 8.0].
func ClampLightboxZoom(z float64) float64 {
	if math.IsNaN(z) || math.IsInf(z, 0) {
		return 1
	}
	return max(lightboxMinZoom, min(lightboxMaxZoom, z))
}

// ComputeLightboxFitSize computes the aspect-preserving fitted display size inside stage.
func ComputeLightboxFitSize(natW, natH, stageW, stageH, pad float64) (float64, float64) {
	availW := max(1.0, stageW-pad*2)
	availH := max(1.0, stageH-pad*2)
	if natW <= 0 || natH <= 0 {
		return availW, availH
	}
	sc := min(availW/natW, availH/natH)
	return max(1.0, math.Round(natW*sc)), max(1.0, math.Round(natH*sc))
}

// ClampLightboxPan clamps translation so the image never pans off-screen.
func ClampLightboxPan(tx, ty, fitW, fitH, stageW, stageH, zoom float64) (float64, float64) {
	scaledW := fitW * zoom
	scaledH := fitH * zoom
	maxTX := 0.0
	if scaledW > stageW {
		maxTX = (scaledW-stageW)/2 + lightboxPanOverscroll
	}
	maxTY := 0.0
	if scaledH > stageH {
		maxTY = (scaledH-stageH)/2 + lightboxPanOverscroll
	}
	if maxTX == 0 {
		tx = 0
	} else {
		tx = max(-maxTX, min(maxTX, tx))
	}
	if maxTY == 0 {
		ty = 0
	} else {
		ty = max(-maxTY, min(maxTY, ty))
	}
	return tx, ty
}

// ZoomAroundPoint zooms around cursor coordinates expressed relative to the stage center.
func ZoomAroundPoint(cur LightboxViewport, targetZoom, relX, relY, fitW, fitH, stageW, stageH float64) LightboxViewport {
	nextZoom := ClampLightboxZoom(targetZoom)
	if nextZoom == cur.Zoom {
		return cur
	}
	ratio := nextZoom / cur.Zoom
	rawTX := relX - (relX-cur.TX)*ratio
	rawTY := relY - (relY-cur.TY)*ratio
	tx, ty := ClampLightboxPan(rawTX, rawTY, fitW, fitH, stageW, stageH, nextZoom)
	return LightboxViewport{Zoom: nextZoom, TX: tx, TY: ty}
}

// ResolveWheelZoom maps vertical scroll delta to a smooth exponential zoom step.
func ResolveWheelZoom(curZoom, deltaY float64) float64 {
	d := max(-240.0, min(240.0, deltaY))
	return ClampLightboxZoom(curZoom * math.Exp(-d*0.0022))
}

// RenderLightbox renders the full-card interactive GPU pan/zoom Lightbox overlay:
//   - Mouse-wheel zoom centered on cursor (0.5x..8x)
//   - Left-drag pan with overscroll clamping
//   - Double-click 2.5x zoom / fit reset
//   - Seamless low-res thumb -> full-res GPU bitmap swap with zero flicker
//   - Prev/Next keyboard & button navigation + Place / Use as Ref / Save bottom bar
func RenderLightbox(a *AppState) {
	ui.Dynamic(func() {
		lb := a.Lightbox.Get()
		if lb == nil || len(lb.Items) == 0 {
			return
		}
		renderLightboxOpen(a, lb)
	})
}

func renderLightboxOpen(a *AppState, lb *LightboxState) {
	p := a.PalettePeek()
	idx := lb.Index
	if idx < 0 || idx >= len(lb.Items) {
		idx = 0
	}
	item := lb.Items[idx]

	vpSig := ui.NewSignalFunc(LightboxViewport{Zoom: 1, TX: 0, TY: 0}, nil)

	var stageW, stageH float64 = 320, 460
	var natW, natH float64 = 1024, 1024
	var dragging bool
	var dragStartX, dragStartY float32
	var dragOrigTX, dragOrigTY float64

	setIndex := func(next int) {
		if len(lb.Items) == 0 {
			return
		}
		wrapped := (next + len(lb.Items)) % len(lb.Items)
		vpSig.Set(LightboxViewport{Zoom: 1, TX: 0, TY: 0})
		a.Lightbox.Set(&LightboxState{Items: lb.Items, Index: wrapped})
	}

	zoomStep := func(mult float64) {
		fitW, fitH := ComputeLightboxFitSize(natW, natH, stageW, stageH, 12)
		vp := vpSig.Peek()
		vpSig.Set(ZoomAroundPoint(vp, vp.Zoom*mult, 0, 0, fitW, fitH, stageW, stageH))
	}

	// Overlay fills the rounded companion card strictly inside FloatingMargin with smooth fade.
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	overlay := ui.Column().Key("ps-lightbox").Style(
		s.Position(s.Absolute),
		s.Insets(0),
		s.Radius(PanelRadius),
		s.Background(s.RGBA(14, 14, 16, 0.94)),
		s.ZIndex(85),
		FadeTransition(reduce),
	)
	overlay.OnKey(func(ev ui.KeyEvent) bool {
		switch ev.Key {
		case ui.KeyEscape:
			a.Lightbox.Set(nil)
			return true
		case ui.KeyLeft:
			if len(lb.Items) > 1 {
				setIndex(idx - 1)
			}
			return true
		case ui.KeyRight:
			if len(lb.Items) > 1 {
				setIndex(idx + 1)
			}
			return true
		}
		return false
	})

	overlay.Children(func() {
		// Top HUD Toolbar: Index counter, zoom readout, zoom controls, Close
		ui.Row().Style(
			s.Width(s.Fill),
			s.Height(36),
			s.Padding(0, 10),
			s.Align(s.Center),
			s.Justify(s.SpaceBetween),
			s.Background(s.RGBA(0, 0, 0, 0.45)),
			s.BorderWidth(0, 0, 1, 0),
			s.BorderColor(s.RGBA(255, 255, 255, 0.10)),
			s.Shrink(0),
		).Children(func() {
			titleTxt := item.Alt
			if len(lb.Items) > 1 {
				titleTxt = fmt.Sprintf("%d / %d", idx+1, len(lb.Items))
			}
			ui.Text(titleTxt).Style(s.FontSize(12), s.TextColor(s.Hex("#E6E6E6")))

			ui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
				PsIconButton(a, IconZoomOut, a.T("lightbox_zoom_out"), 24, false, func() { zoomStep(1.0 / 1.25) })
				ui.Text(func() string {
					return fmt.Sprintf("%d%%", int(math.Round(vpSig.Get().Zoom*100)))
				}).Style(
					s.MinWidth(38), s.FontSize(11), s.TextColor(s.Hex("#D4D4D4")),
				)
				PsIconButton(a, IconZoomIn, a.T("lightbox_zoom_in"), 24, false, func() { zoomStep(1.25) })
				PsIconButton(a, IconMaximize, a.T("lightbox_zoom_reset"), 24, false, func() {
					vpSig.Set(LightboxViewport{Zoom: 1, TX: 0, TY: 0})
				})
				PsIconButton(a, IconX, a.T("btn_close"), 24, false, func() {
					a.Lightbox.Set(nil)
				})
			})
		})

		// Interactive GPU Pan/Zoom Canvas Stage
		stage := ui.Box().Key("lightbox-stage").Style(
			s.Width(s.Fill),
			s.Grow(1),
			s.MinHeight(0),
			s.Overflow(s.Clip),
			s.Cursor(s.CursorGrab),
		)

		stage.OnScroll(func(ev ui.ScrollEvent) bool {
			fitW, fitH := ComputeLightboxFitSize(natW, natH, stageW, stageH, 12)
			relX := float64(ev.X) - stageW/2
			relY := float64(ev.Y) - stageH/2
			vp := vpSig.Peek()
			nextZ := ResolveWheelZoom(vp.Zoom, float64(ev.DY))
			vpSig.Set(ZoomAroundPoint(vp, nextZ, relX, relY, fitW, fitH, stageW, stageH))
			stage.Repaint()
			return true
		})

		stage.OnPointer(func(ev ui.PointerEvent) {
			switch ev.Kind {
			case ui.PointerPress:
				if ev.Button != 0 {
					return
				}
				if ev.Clicks >= 2 {
					fitW, fitH := ComputeLightboxFitSize(natW, natH, stageW, stageH, 12)
					vp := vpSig.Peek()
					if vp.Zoom > 1.05 {
						vpSig.Set(LightboxViewport{Zoom: 1, TX: 0, TY: 0})
					} else {
						relX := float64(ev.X) - stageW/2
						relY := float64(ev.Y) - stageH/2
						vpSig.Set(ZoomAroundPoint(vp, lightboxDoubleClickZoom, relX, relY, fitW, fitH, stageW, stageH))
					}
					stage.Repaint()
					return
				}
				dragging = true
				dragStartX, dragStartY = ev.X, ev.Y
				vp := vpSig.Peek()
				dragOrigTX, dragOrigTY = vp.TX, vp.TY
			case ui.PointerMove:
				if !dragging {
					return
				}
				vp := vpSig.Peek()
				if vp.Zoom <= 1.001 {
					return
				}
				fitW, fitH := ComputeLightboxFitSize(natW, natH, stageW, stageH, 12)
				dx := float64(ev.X - dragStartX)
				dy := float64(ev.Y - dragStartY)
				tx, ty := ClampLightboxPan(dragOrigTX+dx, dragOrigTY+dy, fitW, fitH, stageW, stageH, vp.Zoom)
				vpSig.Set(LightboxViewport{Zoom: vp.Zoom, TX: tx, TY: ty})
				stage.Repaint()
			case ui.PointerRelease, ui.PointerCancel:
				dragging = false
			}
		})

		stage.Draw(func(pt *ui.Painter, r ui.Rect) {
			vp := vpSig.Peek()
			stageW, stageH = float64(r.W), float64(r.H)

			// Seamless HD upgrade: request FullURL (up to 2400px), fall back to ThumbURL while loading.
			fullURI := item.FullURL
			if fullURI == "" {
				fullURI = item.ThumbURL
			}
			fullEntry, _ := a.Images.Lookup(fullURI, 2400)
			var imgEntry *CachedImage
			if fullEntry != nil && (fullEntry.Bitmap != nil || fullEntry.SVG != nil) {
				imgEntry = fullEntry
			} else if item.ThumbURL != "" {
				thumbEntry, _ := a.Images.Lookup(item.ThumbURL, 256)
				if thumbEntry != nil && (thumbEntry.Bitmap != nil || thumbEntry.SVG != nil) {
					imgEntry = thumbEntry
				}
			}
			if imgEntry == nil {
				return
			}
			natW, natH = float64(imgEntry.Width), float64(imgEntry.Height)
			fitW, fitH := ComputeLightboxFitSize(natW, natH, stageW, stageH, 12)
			drawW := float32(fitW * vp.Zoom)
			drawH := float32(fitH * vp.Zoom)
			dstX := r.X + (r.W-drawW)/2 + float32(vp.TX)
			dstY := r.Y + (r.H-drawH)/2 + float32(vp.TY)
			dst := ui.Rect{X: dstX, Y: dstY, W: drawW, H: drawH}

			if imgEntry.Bitmap != nil {
				pt.Image(imgEntry.Bitmap, dst, ui.Contain)
			} else if imgEntry.SVG != nil {
				pt.Image(imgEntry.SVG, dst, ui.Contain)
			}
		})
		ui.Effect(func() {
			_ = vpSig.Get()
			_ = a.ImageTick.Get()
			stage.Repaint()
		})

		// Prev / Next floating overlay buttons inside stage when multiple images
		stage.Children(func() {
			if len(lb.Items) > 1 {
				prevBtn := ui.ButtonBase().Style(
					s.Position(s.Absolute), s.Left(8), s.Top(0), s.Bottom(0),
					s.Width(30), s.Align(s.Center), s.Justify(s.Center), s.Cursor(s.CursorPointer),
				)
				prevBtn.OnClick(func() { setIndex(idx - 1) })
				prevBtn.Children(func() {
					ui.Box().Style(
						s.Width(28), s.Height(28), s.Radius(14),
						s.Background(s.RGBA(0, 0, 0, 0.55)),
						s.Align(s.Center), s.Justify(s.Center),
					).Children(func() {
						if svg := a.Icons.Get(IconChevronLeft); svg != nil {
							ui.Icon(svg).Style(s.Width(16), s.Height(16), s.TextColor(s.Hex("#FFFFFF")))
						}
					})
				})

				nextBtn := ui.ButtonBase().Style(
					s.Position(s.Absolute), s.Right(8), s.Top(0), s.Bottom(0),
					s.Width(30), s.Align(s.Center), s.Justify(s.Center), s.Cursor(s.CursorPointer),
				)
				nextBtn.OnClick(func() { setIndex(idx + 1) })
				nextBtn.Children(func() {
					ui.Box().Style(
						s.Width(28), s.Height(28), s.Radius(14),
						s.Background(s.RGBA(0, 0, 0, 0.55)),
						s.Align(s.Center), s.Justify(s.Center),
					).Children(func() {
						if svg := a.Icons.Get(IconChevronRight); svg != nil {
							ui.Icon(svg).Style(s.Width(16), s.Height(16), s.TextColor(s.Hex("#FFFFFF")))
						}
					})
				})
			}
		})

		// Bottom Action Bar (Place to Canvas / Use as Reference / Save)
		if item.TaskID != "" && (item.CanPlace || item.CanRef || item.CanSave) {
			ui.Dynamic(func() {
				ui.Row().Style(
					s.Width(s.Fill),
					s.Padding(8, 12),
					s.Align(s.Center),
					s.Justify(s.Center),
					s.Gap(8),
					s.Background(s.RGBA(0, 0, 0, 0.55)),
					s.BorderWidth(1, 0, 0, 0),
					s.BorderColor(s.RGBA(255, 255, 255, 0.10)),
					s.Shrink(0),
				).Children(func() {
					if item.CanPlace {
						placeKey := fmt.Sprintf("thumb:%s:%d", item.TaskID, item.Index)
						placing := a.IsPending(placeKey)
						lbl := a.T("btn_place_to_canvas")
						if placing {
							lbl = a.T("btn_placing")
						}
						PsButton(a, ButtonOptions{
							Label:    lbl,
							Small:    true,
							Variant:  BtnPrimary,
							Loading:  placing,
							Disabled: placing,
							OnClick: func() {
								var task *SerializedTask
								if snap := a.Snapshot.Peek(); snap != nil {
									for i := range snap.Tasks {
										if snap.Tasks[i].TaskID == item.TaskID {
											cp := snap.Tasks[i]
											task = &cp
											break
										}
									}
								}
								method := "tasks.placeResult"
								args := map[string]any{"taskId": item.TaskID, "urlIndex": item.Index}
								if task != nil && task.ToolResultKind != "" {
									method = "tasks.placeToolResult"
									if task.ToolResultKind == "upscale" {
										args = map[string]any{"taskId": item.TaskID, "destination": "new-document"}
									} else if task.ToolResultKind != "comfyui-outputs" {
										args = map[string]any{"taskId": item.TaskID}
									}
								}
								runTrackedTaskRPC(a, placeKey, method, args, a.T("error_place_failed"))
							},
						})
					}
					if item.CanRef {
						PsButton(a, ButtonOptions{
							Label:   a.T("task_use_as_ref"),
							Icon:    IconPlus,
							Small:   true,
							Variant: BtnSecondary,
							OnClick: func() {
								u := item.FullURL
								if u == "" {
									u = item.ThumbURL
								}
								a.SendToReference(u, a.T("task_result_alt", "index", strconv.Itoa(item.Index+1)))
							},
						})
					}
					if item.CanSave {
						PsButton(a, ButtonOptions{
							Label:   a.T("task_save_result"),
							Icon:    IconDownload,
							Small:   true,
							Variant: BtnSecondary,
							OnClick: func() {
								a.RPC("tasks.saveResult", map[string]any{
									"taskId": item.TaskID,
									"index":  item.Index,
								}, nil, func(err error) {
									if err != nil {
										a.PushToast("error", err.Error())
									}
								})
							},
						})
					}
				})
			})
		}
		_ = p
	})
}
