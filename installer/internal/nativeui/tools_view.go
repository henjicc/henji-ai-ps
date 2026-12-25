package nativeui

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// ToolsController stores persistent UI state across all Tools sub-views.
type ToolsController struct {
	SelectedToolID *ui.Signal[string]

	// Image Erase
	EraseModelID       *ui.Signal[string]
	EraseOptions       *ui.Signal[map[string]string]
	EraseCount         *ui.Signal[int]
	ErasePrice         *ui.Signal[*ResolvedModelPriceEstimate]
	EraseBusy          *ui.Signal[bool]
	EraseAdjSize       *ui.Signal[int]
	EraseAdjSmooth     *ui.Signal[int]
	eraseAdjMu         sync.Mutex
	eraseAdjTimer      *time.Timer
	lastErasePriceKey  string

	// Outpaint
	OutpaintCanvas     *ui.Signal[*OutpaintCanvasContext]
	OutpaintModels     *ui.Signal[[]OutpaintModelSummary]
	OutpaintModelID    *ui.Signal[string]
	OutpaintExecMode   *ui.Signal[string] // "auto" | "whole" | "strip"
	OutpaintPreset     *ui.Signal[string]
	OutpaintAnchor     *ui.Signal[string]
	OutpaintManual     *ui.Signal[OutpaintExpansion]
	OutpaintPrompt     *ui.Signal[string]
	OutpaintControls   *ui.Signal[CreateControls]
	OutpaintCtrlModel  *ui.Signal[string]
	OutpaintUIState    *ui.Signal[*ResolvedModelUiState]
	OutpaintPlan       *ui.Signal[*OutpaintPlanPreview]
	OutpaintBusy       *ui.Signal[bool]
	OutpaintQueued     *ui.Signal[bool]
	lastOutpaintKey    string
	lastOutpaintPlan   string
	lastOutpaintPush   *OutpaintStateResult
	outpaintCreateCtrl *CreateController // shared helper for slim dynamic model controls

	// AI Upscale
	UpscaleModelID     *ui.Signal[string]
	UpscaleDest        *ui.Signal[string]
	UpscaleParams      *ui.Signal[map[string]any]
	UpscaleVisible     *ui.Signal[[]SerializedUpscaleParam]
	UpscalePrice       *ui.Signal[*ResolvedModelPriceEstimate]
	UpscaleBusy        *ui.Signal[bool]
	UpscaleMsg         *ui.Signal[string]
	UpscaleQueued      *ui.Signal[bool]
	lastUpscaleInit    string
	lastUpscalePrice   string

	// Layer Decomposition
	LayerModelID       *ui.Signal[string]
	LayerSize          *ui.Signal[string]
	LayerPrompt        *ui.Signal[string]
	LayerPrice         *ui.Signal[*ResolvedModelPriceEstimate]
	LayerBusy          *ui.Signal[bool]
	LayerMsg           *ui.Signal[string]
	LayerQueued        *ui.Signal[bool]
	lastLayerInit      string
	lastLayerPrice     string

	// Generic / Quick Save tools
	GenericParams      *ui.Signal[map[string]any]
	GenericRunning     *ui.Signal[bool]
	QuickSaveArtboard  *ui.Signal[bool]
	lastGenericTool    string
	lastArtboardKey    string

	// Right-click cancel confirm dialog
	CancelDialogTitle  *ui.Signal[string]
	CancelDialogIDs    *ui.Signal[[]string]
}

// NewToolsController creates a ToolsController with Photoshop defaults.
func NewToolsController() *ToolsController {
	return &ToolsController{
		SelectedToolID:     ui.NewSignal(""),
		EraseModelID:       ui.NewSignal(""),
		EraseOptions:       ui.NewSignalFunc[map[string]string](map[string]string{}, nil),
		EraseCount:         ui.NewSignal(1),
		ErasePrice:         ui.NewSignalFunc[*ResolvedModelPriceEstimate](nil, nil),
		EraseBusy:          ui.NewSignal(false),
		EraseAdjSize:       ui.NewSignal(0),
		EraseAdjSmooth:     ui.NewSignal(0),
		OutpaintCanvas:     ui.NewSignalFunc[*OutpaintCanvasContext](nil, nil),
		OutpaintModels:     ui.NewSignalFunc[[]OutpaintModelSummary](nil, nil),
		OutpaintModelID:    ui.NewSignal(""),
		OutpaintExecMode:   ui.NewSignal("auto"),
		OutpaintPreset:     ui.NewSignal(""),
		OutpaintAnchor:     ui.NewSignal("center"),
		OutpaintManual:     ui.NewSignalFunc(OutpaintExpansion{}, nil),
		OutpaintPrompt:     ui.NewSignal(""),
		OutpaintControls:   ui.NewSignalFunc(CreateControls{}, nil),
		OutpaintCtrlModel:  ui.NewSignal(""),
		OutpaintUIState:    ui.NewSignalFunc[*ResolvedModelUiState](nil, nil),
		OutpaintPlan:       ui.NewSignalFunc[*OutpaintPlanPreview](nil, nil),
		OutpaintBusy:       ui.NewSignal(false),
		OutpaintQueued:     ui.NewSignal(false),
		outpaintCreateCtrl: NewCreateController(),
		UpscaleModelID:     ui.NewSignal(""),
		UpscaleDest:        ui.NewSignal("new-document"),
		UpscaleParams:      ui.NewSignalFunc[map[string]any](map[string]any{}, nil),
		UpscaleVisible:     ui.NewSignalFunc[[]SerializedUpscaleParam](nil, nil),
		UpscalePrice:       ui.NewSignalFunc[*ResolvedModelPriceEstimate](nil, nil),
		UpscaleBusy:        ui.NewSignal(false),
		UpscaleMsg:         ui.NewSignal(""),
		UpscaleQueued:      ui.NewSignal(false),
		LayerModelID:       ui.NewSignal(""),
		LayerSize:          ui.NewSignal("auto"),
		LayerPrompt:        ui.NewSignal(""),
		LayerPrice:         ui.NewSignalFunc[*ResolvedModelPriceEstimate](nil, nil),
		LayerBusy:          ui.NewSignal(false),
		LayerMsg:           ui.NewSignal(""),
		LayerQueued:        ui.NewSignal(false),
		GenericParams:      ui.NewSignalFunc[map[string]any](map[string]any{}, nil),
		GenericRunning:     ui.NewSignal(false),
		QuickSaveArtboard:  ui.NewSignal(false),
		CancelDialogTitle:  ui.NewSignal(""),
		CancelDialogIDs:    ui.NewSignalFunc[[]string](nil, nil),
	}
}

// RenderEraseOverlay renders full-panel Erase Drawing or Selection Adjustment takeovers.
func RenderEraseOverlay(a *AppState, tc *ToolsController) {
	ui.Dynamic(func() {
		renderEraseOverlayBody(a, tc)
	})
}

func renderEraseOverlayBody(a *AppState, tc *ToolsController) {
	snap := a.Snapshot.Get()
	if snap == nil {
		return
	}
	p := a.Palette()
	busy := snap.EraseState.Busy || tc.EraseBusy.Get()

	if snap.EraseState.Active {
		ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
			ui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Padding(12), s.Gap(10)).Children(func() {
				ui.Text(a.T("title_erase_drawing")).Style(s.FontSize(13), s.FontWeight(s.Semibold), s.TextColor(p.Text))
				ui.Text(a.T("erase_drawing_hint")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
				PsSliderField(a, a.T("label_batch_count"), float64(tc.EraseCount.Get()), 1, 6, 1, "", busy, func(v float64) {
					tc.EraseCount.Set(max(1, min(6, int(math.Round(v)))))
				})
			})
			ui.Row().Style(
				s.Width(s.Fill), s.Padding(8, 12, 10, 12), s.Gap(8),
				s.BorderWidth(1, 0, 0, 0), s.BorderColor(p.Divider), s.Shrink(0),
			).Children(func() {
				ui.Box().Style(s.Grow(1)).Children(func() {
					PsButton(a, ButtonOptions{
						Label:     a.T("btn_erase_cancel"),
						Variant:   BtnSecondary,
						FullWidth: true,
						Disabled:  busy,
						OnClick: func() {
							tc.EraseBusy.Set(true)
							a.RPC("erase.cancelDrawing", nil, nil, func(err error) {
								tc.EraseBusy.Set(false)
								if err != nil {
									a.PushToast("error", err.Error())
								}
							})
						},
					})
				})
				ui.Box().Style(s.Grow(1)).Children(func() {
					lbl := a.T("btn_erase_confirm")
					if busy {
						lbl = a.T("btn_erase_confirming")
					}
					PsButton(a, ButtonOptions{
						Label:     lbl,
						Variant:   BtnPrimary,
						FullWidth: true,
						Disabled:  busy,
						Loading:   busy,
						OnClick: func() {
							tc.EraseBusy.Set(true)
							a.RPC("erase.confirmDrawing", map[string]any{"count": tc.EraseCount.Peek()}, nil, func(err error) {
								tc.EraseBusy.Set(false)
								if err != nil {
									a.PushToast("error", err.Error())
								}
							})
						},
					})
				})
			})
		})
		return
	}

	if snap.EraseState.AdjustingSelection {
		scheduleAdjust := func(sz, sm int) {
			tc.eraseAdjMu.Lock()
			if tc.eraseAdjTimer != nil {
				tc.eraseAdjTimer.Stop()
			}
			tc.eraseAdjTimer = time.AfterFunc(100*time.Millisecond, func() {
				a.RPC("erase.adjustSelection", map[string]any{"size": sz, "smooth": sm}, nil, nil)
			})
			tc.eraseAdjMu.Unlock()
		}

		ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
			ui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Padding(12), s.Gap(10)).Children(func() {
				ui.Text(a.T("title_erase_adjust_selection")).Style(s.FontSize(13), s.FontWeight(s.Semibold), s.TextColor(p.Text))
				ui.Text(a.T("erase_adjust_selection_hint")).Style(s.FontSize(12), s.TextColor(p.TextMuted))

				PsSliderField(a, a.T("label_selection_size"), float64(tc.EraseAdjSize.Get()), -500, 500, 1, "px", busy, func(v float64) {
					iv := int(math.Round(v))
					tc.EraseAdjSize.Set(iv)
					scheduleAdjust(iv, tc.EraseAdjSmooth.Peek())
				})
				PsSliderField(a, a.T("label_selection_smooth"), float64(tc.EraseAdjSmooth.Get()), 0, 500, 1, "px", busy, func(v float64) {
					iv := int(math.Round(v))
					tc.EraseAdjSmooth.Set(iv)
					scheduleAdjust(tc.EraseAdjSize.Peek(), iv)
				})
				PsSliderField(a, a.T("label_batch_count"), float64(tc.EraseCount.Get()), 1, 6, 1, "", busy, func(v float64) {
					tc.EraseCount.Set(max(1, min(6, int(math.Round(v)))))
				})
			})
			ui.Row().Style(
				s.Width(s.Fill), s.Padding(8, 12, 10, 12), s.Gap(8),
				s.BorderWidth(1, 0, 0, 0), s.BorderColor(p.Divider), s.Shrink(0),
			).Children(func() {
				ui.Box().Style(s.Grow(1)).Children(func() {
					PsButton(a, ButtonOptions{
						Label:     a.T("btn_erase_cancel"),
						Variant:   BtnSecondary,
						FullWidth: true,
						Disabled:  busy,
						OnClick: func() {
							tc.EraseBusy.Set(true)
							tc.EraseAdjSize.Set(0)
							tc.EraseAdjSmooth.Set(0)
							a.RPC("erase.cancelSelectionAdjust", nil, nil, func(err error) {
								tc.EraseBusy.Set(false)
								if err != nil {
									a.PushToast("error", err.Error())
								}
							})
						},
					})
				})
				ui.Box().Style(s.Grow(1)).Children(func() {
					lbl := a.T("btn_erase_confirm")
					if busy {
						lbl = a.T("btn_erase_confirming")
					}
					PsButton(a, ButtonOptions{
						Label:     lbl,
						Variant:   BtnPrimary,
						FullWidth: true,
						Disabled:  busy,
						Loading:   busy,
						OnClick: func() {
							tc.EraseBusy.Set(true)
							a.RPC("erase.confirmSelectionAdjust", map[string]any{"count": tc.EraseCount.Peek()}, nil, func(err error) {
								tc.EraseBusy.Set(false)
								tc.EraseAdjSize.Set(0)
								tc.EraseAdjSmooth.Set(0)
								if err != nil {
									a.PushToast("error", err.Error())
								}
							})
						},
					})
				})
			})
		})
	}
}

// RenderToolsView renders the Tools tab selector and active tool panel.
func RenderToolsView(a *AppState, tc *ToolsController, active bool, miniDock func()) {
	ui.DynamicOn(func() string {
		snap := a.Snapshot.Get()
		if snap == nil {
			return ""
		}
		id := tc.SelectedToolID.Get()
		for i := range snap.Tools {
			if snap.Tools[i].ID == id {
				return id
			}
		}
		if len(snap.Tools) > 0 {
			return snap.Tools[0].ID
		}
		return ""
	}, func(toolID string) {
		if toolID == "" {
			return
		}
		if tc.SelectedToolID.Peek() != toolID {
			tc.SelectedToolID.Set(toolID)
		}
		ui.Dynamic(func() {
			snap := a.Snapshot.Get()
			if snap == nil {
				return
			}
			p := a.Palette()
			tools := snap.Tools
			var currentTool *SerializedToolDef
			for i := range tools {
				if tools[i].ID == toolID {
					cp := tools[i]
					currentTool = &cp
					break
				}
			}

			renderToolSelector := func() {
				opts := make([]SelectOption, 0, len(tools))
				for _, tl := range tools {
					opts = append(opts, SelectOption{Value: tl.ID, Label: tl.Name})
				}
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Text(a.T("label_tool_select")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					PsSelect(a, SelectOptions{
						Key:      "tool-selector",
						Value:    toolID,
						Options:  opts,
						OnChange: func(v string) { tc.SelectedToolID.Set(v) },
					})
				})
			}

			switch toolID {
			case "image-erase":
				renderImageEraseTool(a, tc, snap, renderToolSelector, miniDock)
			case "outpaint":
				renderOutpaintTool(a, tc, snap, active, renderToolSelector, miniDock)
			case "image-upscale":
				renderUpscaleTool(a, tc, snap, renderToolSelector, miniDock)
			case "layer-decomposition":
				renderLayerDecompTool(a, tc, snap, renderToolSelector, miniDock)
			default:
				renderGenericTool(a, tc, snap, active, currentTool, renderToolSelector, miniDock)
			}
		})
	})

	// Shared right-click cancel confirm modal for running tool tasks
	ui.Dynamic(func() {
		ids := tc.CancelDialogIDs.Get()
		if len(ids) == 0 {
			return
		}
		p := a.Palette()
		PsModalBackdrop(a, func() { tc.CancelDialogIDs.Set(nil) }, func() {
			ui.Text(a.T("dialog_cancel_tasks_title")).Style(s.FontSize(13), s.FontWeight(s.Semibold), s.TextColor(p.Text))
			msg := a.T("dialog_cancel_tasks_single")
			if len(ids) > 1 {
				msg = a.T("dialog_cancel_tasks_multi", "count", strconv.Itoa(len(ids)))
			}
			ui.Text(msg).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			ui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Gap(6)).Children(func() {
				PsButton(a, ButtonOptions{
					Label: a.T("btn_keep_running"), Small: true, Variant: BtnSecondary,
					OnClick: func() { tc.CancelDialogIDs.Set(nil) },
				})
				PsButton(a, ButtonOptions{
					Label: a.T("btn_confirm_cancel_tasks"), Small: true, Variant: BtnDanger,
					OnClick: func() {
						cp := append([]string(nil), ids...)
						tc.CancelDialogIDs.Set(nil)
						a.RPC("tasks.cancelMany", map[string]any{"taskIds": cp}, nil, nil)
					},
				})
			})
		})
	})
}

func renderToolShell(a *AppState, selector func(), body func(), miniDock func(), footer func()) {
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	p := a.Palette()
	ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
		bodyScroll := ui.ScrollView().Style(
			s.Width(s.Fill), s.Grow(1), s.MinHeight(0),
			s.Padding(10, 12), s.Gap(10),
		)
		AttachSmoothScroll(bodyScroll, "tools-body", reduce)
		bodyScroll.Children(func() {
			selector()
			body()
		})
		if miniDock != nil {
			miniDock()
		}
		if footer != nil {
			ui.Column().Style(
				s.Width(s.Fill), s.Padding(8, 12, 10, 12), s.Gap(6),
				s.BorderWidth(1, 0, 0, 0), s.BorderColor(p.Divider), s.Background(p.Bg), s.Shrink(0),
			).Children(footer)
		}
	})
}

func runningTaskIDsByTab(snap *HostSnapshot, tab string) []string {
	var out []string
	for _, tk := range snap.Tasks {
		if tk.TabType == tab && tk.Status == "running" {
			out = append(out, tk.TaskID)
		}
	}
	return out
}

func renderImageEraseTool(a *AppState, tc *ToolsController, snap *HostSnapshot, selector, miniDock func()) {
	p := a.Palette()
	models := snap.EraseModels
	curID := tc.EraseModelID.Get()
	var model *SerializedEraseModel
	for i := range models {
		if models[i].ID == curID {
			cp := models[i]
			model = &cp
			break
		}
	}
	if model == nil && len(models) > 0 {
		fallback := snap.Settings.EraseModelID
		picked := models[0]
		for _, m := range models {
			if m.ID == fallback {
				picked = m
				break
			}
		}
		model = &picked
		curID = picked.ID
		tc.EraseModelID.Set(curID)
		opts := map[string]string{}
		for _, o := range picked.Options {
			opts[o.ID] = o.Default
		}
		tc.EraseOptions.Set(opts)
	}

	optVals := tc.EraseOptions.Get()
	countVal := tc.EraseCount.Get()
	if curID != "" && snap.Settings.ShowPriceEstimate {
		b, _ := json.Marshal(optVals)
		key := fmt.Sprintf("%s|%s|%d|%s", curID, string(b), countVal, snap.Settings.Language)
		if key != tc.lastErasePriceKey {
			tc.lastErasePriceKey = key
			var est ResolvedModelPriceEstimate
			a.RPC("tools.estimatePrice", map[string]any{
				"kind":    "erase",
				"modelId": curID,
				"options": optVals,
				"count":   countVal,
			}, &est, func(err error) {
				if err == nil && est.Text != "" {
					cp := est
					tc.ErasePrice.Set(&cp)
				} else {
					tc.ErasePrice.Set(nil)
				}
			})
		}
	} else {
		tc.ErasePrice.Set(nil)
	}

	runningIDs := runningTaskIDsByTab(snap, "erase")
	runMode := func(method string) {
		if curID == "" || tc.EraseBusy.Peek() {
			return
		}
		tc.EraseBusy.Set(true)
		a.RPC(method, map[string]any{
			"modelId": curID,
			"options": tc.EraseOptions.Peek(),
		}, nil, func(err error) {
			tc.EraseBusy.Set(false)
			if err != nil {
				a.PushToast("error", err.Error())
			}
		})
	}

	renderToolShell(a, selector, func() {
		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(a.T("label_erase_model")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			mOpts := make([]SelectOption, 0, len(models))
			for _, m := range models {
				mOpts = append(mOpts, SelectOption{Value: m.ID, Label: m.Name, Group: m.Provider, ProviderID: m.ProviderID})
			}
			PsSelect(a, SelectOptions{
				Value: curID, Options: mOpts, Searchable: true, ShowGroupPills: true, Disabled: len(models) == 0,
				OnChange: func(next string) {
					tc.EraseModelID.Set(next)
					for _, m := range models {
						if m.ID == next {
							oMap := map[string]string{}
							for _, o := range m.Options {
								oMap[o.ID] = o.Default
							}
							tc.EraseOptions.Set(oMap)
							break
						}
					}
					a.RPC("erase.setModelId", map[string]any{"modelId": next}, nil, nil)
				},
			})
			if len(models) == 0 {
				ui.Text(a.T("info_no_available_erase_models")).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
			}
		})

		if model != nil {
			for _, o := range model.Options {
				opt := o
				choices := make([]RadioOption, 0, len(opt.Choices))
				for _, ch := range opt.Choices {
					choices = append(choices, RadioOption{Value: ch.Value, Label: a.T(ch.LabelKey)})
				}
				curV := optVals[opt.ID]
				if curV == "" {
					curV = opt.Default
				}
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Text(a.T(opt.LabelKey)).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					PsRadioButtons(a, choices, curV, false, func(next string) {
						cp := map[string]string{}
						for k, v := range tc.EraseOptions.Peek() {
							cp[k] = v
						}
						cp[opt.ID] = next
						tc.EraseOptions.Set(cp)
					})
				})
			}
		}

		PsSliderField(a, a.T("label_batch_count"), float64(countVal), 1, 6, 1, "", false, func(v float64) {
			tc.EraseCount.Set(max(1, min(6, int(math.Round(v)))))
		})
	}, miniDock, func() {
		lbl := a.T("btn_start_draw_mask")
		if est := tc.ErasePrice.Get(); est != nil && est.Text != "" {
			lbl += "  " + est.Text
		}
		PsButton(a, ButtonOptions{
			Label: lbl, Variant: BtnPrimary, FullWidth: true,
			Disabled: curID == "" || tc.EraseBusy.Get(), Loading: tc.EraseBusy.Get(),
			OnClick:        func() { runMode("erase.startDrawing") },
			OnContextClick: func() { if len(runningIDs) > 0 { tc.CancelDialogIDs.Set(runningIDs) } },
		})
		PsButton(a, ButtonOptions{
			Label: a.T("btn_use_existing_selection"), Variant: BtnSecondary, FullWidth: true,
			Disabled: curID == "" || tc.EraseBusy.Get(),
			OnClick:        func() { runMode("erase.startSelectionAdjust") },
			OnContextClick: func() { if len(runningIDs) > 0 { tc.CancelDialogIDs.Set(runningIDs) } },
		})
	})
}

func computeOutpaintPreset(origW, origH int, preset, anchor string) OutpaintExpansion {
	if origW <= 0 || origH <= 0 {
		return OutpaintExpansion{}
	}
	targetW, targetH := origW, origH
	switch preset {
	case "1.25x":
		targetW = int(math.Round(float64(origW) * 1.25))
		targetH = int(math.Round(float64(origH) * 1.25))
	case "1.5x":
		targetW = int(math.Round(float64(origW) * 1.5))
		targetH = int(math.Round(float64(origH) * 1.5))
	case "2x":
		targetW = origW * 2
		targetH = origH * 2
	default:
		parts := strings.Split(preset, ":")
		if len(parts) == 2 {
			rw, _ := strconv.ParseFloat(parts[0], 64)
			rh, _ := strconv.ParseFloat(parts[1], 64)
			if rw > 0 && rh > 0 {
				want := rw / rh
				cur := float64(origW) / float64(origH)
				if want > cur {
					targetW = int(math.Round(float64(origH) * want))
				} else {
					targetH = int(math.Round(float64(origW) / want))
				}
			}
		}
	}
	extraW := max(0, targetW-origW)
	extraH := max(0, targetH-origH)
	return distributeOutpaintAnchor(extraW, extraH, anchor)
}

func distributeOutpaintAnchor(extraW, extraH int, anchor string) OutpaintExpansion {
	var left, right, top, bottom int
	switch anchor {
	case "top-left", "left", "bottom-left":
		left, right = 0, extraW
	case "top-right", "right", "bottom-right":
		left, right = extraW, 0
	default:
		left = extraW / 2
		right = extraW - left
	}
	switch anchor {
	case "top-left", "top", "top-right":
		top, bottom = 0, extraH
	case "bottom-left", "bottom", "bottom-right":
		top, bottom = extraH, 0
	default:
		top = extraH / 2
		bottom = extraH - top
	}
	return OutpaintExpansion{Top: top, Right: right, Bottom: bottom, Left: left}
}

func renderOutpaintTool(a *AppState, tc *ToolsController, snap *HostSnapshot, active bool, selector, miniDock func()) {
	p := a.Palette()

	applyState := func(data *OutpaintStateResult) {
		if data == nil {
			return
		}
		tc.OutpaintCanvas.Set(data.Canvas)
		tc.OutpaintModels.Set(data.Models)
		curM := tc.OutpaintModelID.Peek()
		found := false
		for _, m := range data.Models {
			if m.ID == curM {
				found = true
				break
			}
		}
		if !found {
			if data.DefaultModelID != "" {
				tc.OutpaintModelID.Set(data.DefaultModelID)
			} else if len(data.Models) > 0 {
				tc.OutpaintModelID.Set(data.Models[0].ID)
			}
		}
	}

	if pushed := a.OutpaintPush.Get(); pushed != nil && pushed != tc.lastOutpaintPush {
		tc.lastOutpaintPush = pushed
		applyState(pushed)
	}

	docID := -1
	if snap.ActiveDocumentID != nil {
		docID = *snap.ActiveDocumentID
	}
	stateKey := fmt.Sprintf("%d:%d:%v:%v:%s", docID, snap.CanvasRevision, snap.OutpaintState.IsCropSessionActive, snap.OutpaintState.CropCommitted, snap.Settings.Language)
	if active && stateKey != tc.lastOutpaintKey {
		tc.lastOutpaintKey = stateKey
		var res OutpaintStateResult
		a.RPC("outpaint.getState", map[string]any{}, &res, func(err error) {
			if err == nil {
				applyState(&res)
			}
		})
	}

	canvas := tc.OutpaintCanvas.Get()
	models := tc.OutpaintModels.Get()
	modelID := tc.OutpaintModelID.Get()
	var selModel *OutpaintModelSummary
	for i := range models {
		if models[i].ID == modelID {
			cp := models[i]
			selModel = &cp
			break
		}
	}
	isNative := selModel != nil && selModel.IsNativeOutpaint

	cropMatches := canvas == nil || snap.OutpaintState.CropSessionDocID == nil || *snap.OutpaintState.CropSessionDocID == canvas.DocumentID
	hasCropResult := cropMatches && snap.OutpaintState.CropCommitted && snap.OutpaintState.DetectedExpansion != nil
	isWaitingCrop := cropMatches && snap.OutpaintState.IsCropSessionActive && !hasCropResult

	exp := tc.OutpaintManual.Get()
	if hasCropResult {
		d := snap.OutpaintState.DetectedExpansion
		exp = OutpaintExpansion{Top: d.Top, Right: d.Right, Bottom: d.Bottom, Left: d.Left}
	}
	hasExp := exp.Top > 0 || exp.Right > 0 || exp.Bottom > 0 || exp.Left > 0
	execMode := tc.OutpaintExecMode.Get()

	// Init & resolve slim controls for non-native edit/ComfyUI outpaint models.
	if modelID != "" && !isNative && tc.OutpaintCtrlModel.Get() != modelID {
		target := modelID
		tc.OutpaintCtrlModel.Set(target)
		var initCtrl CreateControls
		a.RPC("models.initControls", map[string]any{
			"modelId": target, "isEditMode": true, "hasImageInputs": true,
		}, &initCtrl, func(err error) {
			if tc.OutpaintModelID.Peek() == target {
				if err == nil {
					tc.OutpaintControls.Set(initCtrl)
				}
				var resolved ResolvedModelUiState
				a.RPC("models.resolveUiState", map[string]any{
					"modelId": target, "controls": initCtrl, "isEditMode": true, "hasImageInputs": true, "refImageCount": 0,
				}, &resolved, func(err2 error) {
					if err2 == nil && resolved.ModelID == target {
						cp := resolved
						tc.OutpaintUIState.Set(&cp)
					}
				})
			}
		})
	} else if isNative && tc.OutpaintUIState.Peek() != nil {
		tc.OutpaintUIState.Set(nil)
	}

	// Live outpaint.plan preview
	if canvas != nil && modelID != "" && hasExp {
		ctrlVal := tc.OutpaintControls.Get()
		cb, _ := json.Marshal(ctrlVal)
		planKey := fmt.Sprintf("%d|%s|%s|%d,%d,%d,%d|%s|%v",
			canvas.DocumentID, modelID, execMode, exp.Top, exp.Right, exp.Bottom, exp.Left, string(cb), hasCropResult)
		if planKey != tc.lastOutpaintPlan {
			tc.lastOutpaintPlan = planKey
			modeArg := execMode
			if isNative {
				modeArg = "whole"
			}
			args := map[string]any{
				"mode":       modeArg,
				"modelId":    modelID,
				"documentId": canvas.DocumentID,
				"expansion":  exp,
				"origWidth":  canvas.WorkingWidth,
				"origHeight": canvas.WorkingHeight,
			}
			if !isNative {
				args["controls"] = ctrlVal
			}
			if hasCropResult && snap.OutpaintState.DetectedExpansion.OriginalRect != nil {
				or := snap.OutpaintState.DetectedExpansion.OriginalRect
				if or.Width > 0 && or.Height > 0 {
					args["origWidth"] = int(math.Round(or.Width))
					args["origHeight"] = int(math.Round(or.Height))
				}
			}
			var plan OutpaintPlanPreview
			a.RPC("outpaint.plan", args, &plan, func(err error) {
				if err == nil && plan.TargetWidth > 0 {
					cp := plan
					tc.OutpaintPlan.Set(&cp)
				}
			})
		}
	} else if !hasExp && tc.OutpaintPlan.Peek() != nil {
		tc.OutpaintPlan.Set(nil)
		tc.lastOutpaintPlan = ""
	}

	runningIDs := runningTaskIDsByTab(snap, "outpaint")
	canSubmit := modelID != "" && canvas != nil && hasExp && !isWaitingCrop && !tc.OutpaintBusy.Get()

	renderToolShell(a, selector, func() {
		if canvas == nil {
			ui.Text(a.T("outpaint_no_document")).Style(s.FontSize(12), s.TextColor(p.TextSubtle))
			return
		}

		// Crop drag bar
		ui.Column().Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
			ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
				ui.Text(a.T("outpaint_label_expansion")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
				if !canvas.IsArtboard {
					if hasCropResult {
						PsButton(a, ButtonOptions{
							Label: a.T("outpaint_btn_undo_redrag"), Icon: IconRotateCcw, Small: true, Variant: BtnSecondary,
							OnClick: func() {
								a.RPC("outpaint.cancelCrop", map[string]any{"revertCropHistory": true}, nil, func(error) {
									a.RPC("outpaint.startCrop", map[string]any{"documentId": canvas.DocumentID}, nil, nil)
								})
							},
						})
					} else if isWaitingCrop {
						PsButton(a, ButtonOptions{
							Label: a.T("btn_cancel"), Small: true, Variant: BtnSecondary,
							OnClick: func() {
								a.RPC("outpaint.cancelCrop", map[string]any{"revertCropHistory": false}, nil, nil)
							},
						})
					} else {
						PsButton(a, ButtonOptions{
							Label: a.T("outpaint_btn_crop_drag"), Icon: IconCrop, Small: true, Variant: BtnSecondary,
							OnClick: func() {
								a.RPC("outpaint.startCrop", map[string]any{"documentId": canvas.DocumentID}, nil, func(err error) {
									if err != nil {
										a.PushToast("error", err.Error())
									}
								})
							},
						})
					}
				}
			})

			if isWaitingCrop {
				ui.Text(a.T("outpaint_crop_waiting_guide")).Style(s.FontSize(11), s.TextColor(p.Accent))
			} else if hasCropResult {
				ui.Text(a.T("outpaint_crop_captured_summary",
					"top", strconv.Itoa(exp.Top), "bottom", strconv.Itoa(exp.Bottom),
					"left", strconv.Itoa(exp.Left), "right", strconv.Itoa(exp.Right))).
					Style(s.FontSize(11), s.TextColor(p.Success))
			} else if canvas.IsArtboard {
				ui.Text(a.T("outpaint_crop_artboard_tip")).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
			}

			// Presets + 9-grid Anchor + 4-side pixel inputs (when not locked by committed crop)
			if !hasCropResult && !isWaitingCrop {
				presetOpts := []RadioOption{
					{Value: "16:9", Label: "16:9"}, {Value: "9:16", Label: "9:16"},
					{Value: "4:3", Label: "4:3"}, {Value: "3:2", Label: "3:2"},
					{Value: "1:1", Label: "1:1"}, {Value: "1.25x", Label: "1.25×"},
					{Value: "1.5x", Label: "1.5×"}, {Value: "2x", Label: "2×"},
				}
				PsRadioButtons(a, presetOpts, tc.OutpaintPreset.Get(), false, func(pr string) {
					tc.OutpaintPreset.Set(pr)
					tc.OutpaintManual.Set(computeOutpaintPreset(canvas.WorkingWidth, canvas.WorkingHeight, pr, tc.OutpaintAnchor.Peek()))
				})

				// 9-grid Anchor Picker + 4-side pixel inputs side-by-side
				ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(10)).Children(func() {
					// 3x3 Anchor Grid
					anchors := [3][3]string{
						{"top-left", "top", "top-right"},
						{"left", "center", "right"},
						{"bottom-left", "bottom", "bottom-right"},
					}
					curAnchor := tc.OutpaintAnchor.Get()
					ui.Column().Style(s.Gap(3), s.Shrink(0)).Children(func() {
						for r := 0; r < 3; r++ {
							rowIdx := r
							ui.Row().Style(s.Gap(3)).Children(func() {
								for col := 0; col < 3; col++ {
									anc := anchors[rowIdx][col]
									isAct := anc == curAnchor
									bg := p.Surface
									if isAct {
										bg = p.Accent
									}
									cell := ui.ButtonBase().Style(
										s.Width(18), s.Height(18), s.Radius(3),
										s.Background(bg), s.BorderWidth(1), s.BorderColor(p.InputBorder),
										s.Cursor(s.CursorPointer),
									)
									cell.OnClick(func() {
										tc.OutpaintAnchor.Set(anc)
										if pr := tc.OutpaintPreset.Peek(); pr != "" {
											tc.OutpaintManual.Set(computeOutpaintPreset(canvas.WorkingWidth, canvas.WorkingHeight, pr, anc))
										} else {
											cur := tc.OutpaintManual.Peek()
											tc.OutpaintManual.Set(distributeOutpaintAnchor(cur.Left+cur.Right, cur.Top+cur.Bottom, anc))
										}
									})
								}
							})
						}
					})

					// 2x2 Side Pixel Inputs (Top/Bottom, Left/Right) - commit on Enter to avoid focus loss mid-number
					renderSide := func(labelKey string, val int, set func(int)) {
						sig := ui.NewSignal(strconv.Itoa(val))
						ui.Row().Style(s.Grow(1), s.MinWidth(0), s.Align(s.Center), s.Gap(4)).Children(func() {
							ui.Text(a.T(labelKey)).Style(s.FontSize(11), s.TextColor(p.TextMuted), s.Shrink(0))
							PsTextField(a, TextFieldOptions{
								Value: sig, Compact: true,
								OnSubmit: func(txt string) {
									if n, err := strconv.Atoi(strings.TrimSpace(txt)); err == nil && n >= 0 {
										tc.OutpaintPreset.Set("")
										set(n)
									}
								},
							})
						})
					}
					ui.Column().Style(s.Grow(1), s.MinWidth(0), s.Gap(5)).Children(func() {
						ui.Row().Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
							renderSide("outpaint_side_top", exp.Top, func(n int) {
								cur := tc.OutpaintManual.Peek()
								cur.Top = n
								tc.OutpaintManual.Set(cur)
							})
							renderSide("outpaint_side_bottom", exp.Bottom, func(n int) {
								cur := tc.OutpaintManual.Peek()
								cur.Bottom = n
								tc.OutpaintManual.Set(cur)
							})
						})
						ui.Row().Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
							renderSide("outpaint_side_left", exp.Left, func(n int) {
								cur := tc.OutpaintManual.Peek()
								cur.Left = n
								tc.OutpaintManual.Set(cur)
							})
							renderSide("outpaint_side_right", exp.Right, func(n int) {
								cur := tc.OutpaintManual.Peek()
								cur.Right = n
								tc.OutpaintManual.Set(cur)
							})
						})
					})
				})
			}
		})

		// Live target dimensions & plan summary
		if plan := tc.OutpaintPlan.Get(); plan != nil {
			modeTxt := a.T("outpaint_preview_whole")
			if plan.EffectiveMode == "strip" {
				modeTxt = a.T("outpaint_preview_strip", "count", strconv.Itoa(plan.StageCount))
			}
			summary := fmt.Sprintf("%d×%d → %d×%d · %s · %s",
				plan.OrigWidth, plan.OrigHeight, plan.TargetWidth, plan.TargetHeight,
				modeTxt, a.T("outpaint_calls_count", "count", strconv.Itoa(plan.TotalCalls)))
			ui.Column().Style(
				s.Width(s.Fill), s.Padding(6, 8), s.Gap(3), s.Radius(5),
				s.Background(p.Surface), s.BorderWidth(1), s.BorderColor(p.Border),
			).Children(func() {
				ui.Text(summary).Style(s.FontSize(11), s.TextColor(p.Text))
				if plan.WillScaleForNativeLimit {
					ui.Text(a.T("outpaint_native_scale_limit_tip")).Style(s.FontSize(10), s.TextColor(p.Warning))
				}
			})
		}

		// Outpaint model picker
		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(a.T("label_model")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			mOpts := make([]SelectOption, 0, len(models))
			for _, m := range models {
				mOpts = append(mOpts, SelectOption{Value: m.ID, Label: m.Name, Group: m.Provider, ProviderID: m.ProviderID})
			}
			PsSelect(a, SelectOptions{
				Value: modelID, Options: mOpts, Searchable: true, ShowGroupPills: true,
				OnChange: func(v string) { tc.OutpaintModelID.Set(v) },
			})
		})

		// Execution mode (non-native models)
		if !isNative {
			ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				ui.Text(a.T("outpaint_label_mode")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
				PsRadioButtons(a, []RadioOption{
					{Value: "auto", Label: a.T("outpaint_mode_auto")},
					{Value: "whole", Label: a.T("outpaint_mode_whole")},
					{Value: "strip", Label: a.T("outpaint_mode_strip")},
				}, execMode, false, func(v string) { tc.OutpaintExecMode.Set(v) })
			})
			if uis := tc.OutpaintUIState.Get(); uis != nil && uis.ModelID == modelID {
				renderModelControls(a, tc.outpaintCreateCtrl, uis, tc.OutpaintControls.Get(), func(mut func(*CreateControls)) {
					next := tc.OutpaintControls.Peek()
					mut(&next)
					tc.OutpaintControls.Set(next)
				}, func() {})
			}
		}

		// Optional outpaint prompt
		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(a.T("label_prompt_optional")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			PsTextField(a, TextFieldOptions{
				Value:       tc.OutpaintPrompt,
				Placeholder: a.T("outpaint_placeholder_prompt"),
			})
		})
	}, miniDock, func() {
		lbl := a.T("outpaint_btn_start")
		icon := IconName("")
		if tc.OutpaintQueued.Get() {
			lbl = a.T("btn_task_queued")
			icon = IconCheck
		} else if plan := tc.OutpaintPlan.Get(); plan != nil && plan.PriceEstimateText != "" {
			lbl += "  " + plan.PriceEstimateText
		}
		PsButton(a, ButtonOptions{
			Label: lbl, Icon: icon, Variant: BtnPrimary, FullWidth: true,
			Disabled: !canSubmit, Loading: tc.OutpaintBusy.Get(),
			OnClick: func() {
				if !canSubmit || canvas == nil {
					return
				}
				tc.OutpaintBusy.Set(true)
				modeArg := execMode
				if isNative {
					modeArg = "whole"
				}
				args := map[string]any{
					"modelId":               modelID,
					"mode":                  modeArg,
					"expansion":             exp,
					"alreadyExpandedByCrop": hasCropResult,
					"documentId":            canvas.DocumentID,
				}
				if hasCropResult && snap.OutpaintState.DetectedExpansion != nil {
					args["originalRect"] = snap.OutpaintState.DetectedExpansion.OriginalRect
				}
				if pr := strings.TrimSpace(tc.OutpaintPrompt.Peek()); pr != "" {
					args["prompt"] = pr
				}
				if !isNative {
					args["controls"] = tc.OutpaintControls.Peek()
				}
				var res struct {
					TaskID string `json:"taskId"`
					Status string `json:"status"`
				}
				a.RPC("outpaint.run", args, &res, func(err error) {
					tc.OutpaintBusy.Set(false)
					if err != nil {
						a.PushToast("error", err.Error())
						return
					}
					tc.OutpaintPreset.Set("")
					tc.OutpaintManual.Set(OutpaintExpansion{})
					tc.OutpaintPlan.Set(nil)
					tc.lastOutpaintKey = ""
					if res.Status == "running" && res.TaskID != "" {
						tc.OutpaintQueued.Set(true)
						go func() {
							time.Sleep(750 * time.Millisecond)
							a.PostUI(func() { tc.OutpaintQueued.Set(false) })
						}()
					} else if res.Status == "completed" {
						a.PushToast("success", a.T("outpaint_toast_completed"))
					}
				})
			},
			OnContextClick: func() { if len(runningIDs) > 0 { tc.CancelDialogIDs.Set(runningIDs) } },
		})
	})
}

func renderUpscaleTool(a *AppState, tc *ToolsController, snap *HostSnapshot, selector, miniDock func()) {
	p := a.Palette()
	models := snap.UpscaleModels
	initKey := fmt.Sprintf("%d|%s", len(models), snap.Settings.Language)
	if initKey != tc.lastUpscaleInit {
		tc.lastUpscaleInit = initKey
		var init struct {
			ModelID       string                   `json:"modelId"`
			Destination   string                   `json:"destination"`
			Params        map[string]any           `json:"params"`
			VisibleParams []SerializedUpscaleParam `json:"visibleParams"`
		}
		a.RPC("upscale.getInit", nil, &init, func(err error) {
			if err == nil {
				tc.UpscaleModelID.Set(init.ModelID)
				if init.Destination != "" {
					tc.UpscaleDest.Set(init.Destination)
				}
				if init.Params != nil {
					tc.UpscaleParams.Set(init.Params)
				}
				tc.UpscaleVisible.Set(init.VisibleParams)
			}
		})
	}

	curID := tc.UpscaleModelID.Get()
	params := tc.UpscaleParams.Get()
	if curID != "" && snap.Settings.ShowPriceEstimate {
		pb, _ := json.Marshal(params)
		pk := fmt.Sprintf("%s|%s|%d|%s", curID, string(pb), snap.CanvasRevision, snap.Settings.Language)
		if pk != tc.lastUpscalePrice {
			tc.lastUpscalePrice = pk
			var est ResolvedModelPriceEstimate
			a.RPC("tools.estimatePrice", map[string]any{"kind": "upscale", "modelId": curID, "params": params}, &est, func(err error) {
				if err == nil && est.Text != "" {
					cp := est
					tc.UpscalePrice.Set(&cp)
				} else {
					tc.UpscalePrice.Set(nil)
				}
			})
		}
	}

	patchParam := func(id string, val any) {
		next := map[string]any{}
		for k, v := range tc.UpscaleParams.Peek() {
			next[k] = v
		}
		next[id] = val
		tc.UpscaleParams.Set(next)
		var vis []SerializedUpscaleParam
		a.RPC("upscale.resolveParams", map[string]any{"modelId": curID, "params": next}, &vis, func(err error) {
			if err == nil {
				tc.UpscaleVisible.Set(vis)
			}
		})
	}

	runUpscale := func(reuse bool) {
		if curID == "" || tc.UpscaleBusy.Peek() {
			return
		}
		tc.UpscaleBusy.Set(true)
		tc.UpscaleMsg.Set("")
		var res struct {
			TaskID  string `json:"taskId"`
			Message string `json:"message"`
		}
		a.RPC("upscale.run", map[string]any{
			"modelId":     curID,
			"params":      tc.UpscaleParams.Peek(),
			"destination": tc.UpscaleDest.Peek(),
			"reuse":       reuse,
		}, &res, func(err error) {
			tc.UpscaleBusy.Set(false)
			if err != nil {
				a.PushToast("error", err.Error())
				return
			}
			if res.Message != "" {
				tc.UpscaleMsg.Set(res.Message)
			} else if !reuse && res.TaskID != "" {
				tc.UpscaleQueued.Set(true)
				go func() {
					time.Sleep(750 * time.Millisecond)
					a.PostUI(func() { tc.UpscaleQueued.Set(false) })
				}()
			}
		})
	}

	runningIDs := runningTaskIDsByTab(snap, "upscale")

	renderToolShell(a, selector, func() {
		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(a.T("label_model")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			mOpts := make([]SelectOption, 0, len(models))
			for _, m := range models {
				mOpts = append(mOpts, SelectOption{Value: m.ID, Label: m.Name, Group: m.Provider, ProviderID: m.ProviderID})
			}
			PsSelect(a, SelectOptions{
				Value: curID, Options: mOpts, Searchable: true, ShowGroupPills: true, Disabled: len(models) == 0,
				OnChange: func(next string) {
					tc.UpscaleModelID.Set(next)
					var sel struct {
						Params        map[string]any           `json:"params"`
						VisibleParams []SerializedUpscaleParam `json:"visibleParams"`
					}
					a.RPC("upscale.selectModel", map[string]any{"modelId": next}, &sel, func(err error) {
						if err == nil {
							tc.UpscaleParams.Set(sel.Params)
							tc.UpscaleVisible.Set(sel.VisibleParams)
						}
					})
				},
			})
		})

		for _, item := range tc.UpscaleVisible.Get() {
			pr := item
			switch pr.Type {
			case "switch":
				PsCheckbox(a, params[pr.ID] == true, pr.Label, false, func(v bool) { patchParam(pr.ID, v) })
			case "number":
				minV, maxV, stepV := 0.0, 100.0, 1.0
				if pr.Min != nil {
					minV = *pr.Min
				}
				if pr.Max != nil {
					maxV = *pr.Max
				}
				if pr.Step != nil && *pr.Step > 0 {
					stepV = *pr.Step
				}
				PsSliderField(a, pr.Label, toFloat64(params[pr.ID]), minV, maxV, stepV, "", false, func(v float64) {
					patchParam(pr.ID, v)
				})
			case "text":
				sig := ui.NewSignal(fmt.Sprintf("%v", params[pr.ID]))
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Text(pr.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					PsTextField(a, TextFieldOptions{Value: sig, OnChange: func(v string) { patchParam(pr.ID, v) }})
				})
			case "dropdown":
				opts := make([]SelectOption, 0, len(pr.Options))
				for _, o := range pr.Options {
					opts = append(opts, SelectOption{Value: fmt.Sprintf("%v", o.Value), Label: o.Label})
				}
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Text(pr.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					PsSelect(a, SelectOptions{
						Value: fmt.Sprintf("%v", params[pr.ID]), Options: opts,
						OnChange: func(v string) {
							if pr.IsNumericDropdown {
								if n, err := strconv.ParseFloat(v, 64); err == nil {
									patchParam(pr.ID, n)
									return
								}
							}
							patchParam(pr.ID, v)
						},
					})
				})
			}
		}

		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(a.T("upscale_destination")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			PsSelect(a, SelectOptions{
				Value: tc.UpscaleDest.Get(),
				Options: []SelectOption{
					{Value: "new-document", Label: a.T("upscale_new_document")},
					{Value: "fit-original", Label: a.T("upscale_fit_original")},
					{Value: "new-artboard", Label: a.T("upscale_new_artboard")},
				},
				OnChange: func(v string) {
					tc.UpscaleDest.Set(v)
					a.RPC("upscale.setDestination", map[string]any{"destination": v}, nil, nil)
				},
			})
		})

		if msg := tc.UpscaleMsg.Get(); msg != "" {
			ui.Text(msg).Style(s.FontSize(11), s.TextColor(p.Success))
		}
	}, miniDock, func() {
		lbl := a.T("tool_upscale")
		icon := IconName("")
		if tc.UpscaleQueued.Get() {
			lbl = a.T("btn_task_queued")
			icon = IconCheck
		} else if est := tc.UpscalePrice.Get(); est != nil && est.Text != "" {
			lbl += "  " + est.Text
		}
		PsButton(a, ButtonOptions{
			Label: lbl, Icon: icon, Variant: BtnPrimary, FullWidth: true,
			Disabled: curID == "" || tc.UpscaleBusy.Get(), Loading: tc.UpscaleBusy.Get(),
			OnClick:        func() { runUpscale(false) },
			OnContextClick: func() { if len(runningIDs) > 0 { tc.CancelDialogIDs.Set(runningIDs) } },
		})
		if snap.UpscaleLastResult != nil {
			PsButton(a, ButtonOptions{
				Label: a.T("upscale_reuse") + " · " + snap.UpscaleLastResult.SourceName,
				Variant: BtnSecondary, FullWidth: true, Disabled: tc.UpscaleBusy.Get(),
				OnClick: func() { runUpscale(true) },
			})
		}
	})
}

func renderLayerDecompTool(a *AppState, tc *ToolsController, snap *HostSnapshot, selector, miniDock func()) {
	p := a.Palette()
	models := snap.LayerModels
	initKey := fmt.Sprintf("%d", len(models))
	if initKey != tc.lastLayerInit {
		tc.lastLayerInit = initKey
		var init struct {
			ModelID string `json:"modelId"`
		}
		a.RPC("layerDecomp.getInit", nil, &init, func(err error) {
			if err == nil && init.ModelID != "" {
				tc.LayerModelID.Set(init.ModelID)
			}
		})
	}

	curID := tc.LayerModelID.Get()
	var model *SerializedLayerModel
	for i := range models {
		if models[i].ID == curID {
			cp := models[i]
			model = &cp
			break
		}
	}
	curSize := tc.LayerSize.Get()
	if curID != "" && snap.Settings.ShowPriceEstimate {
		pk := fmt.Sprintf("%s|%s|%s", curID, curSize, snap.Settings.Language)
		if pk != tc.lastLayerPrice {
			tc.lastLayerPrice = pk
			var est ResolvedModelPriceEstimate
			a.RPC("tools.estimatePrice", map[string]any{"kind": "layer-decomposition", "modelId": curID, "size": curSize}, &est, func(err error) {
				if err == nil && est.Text != "" {
					cp := est
					tc.LayerPrice.Set(&cp)
				} else {
					tc.LayerPrice.Set(nil)
				}
			})
		}
	}

	runLayer := func(retry bool) {
		if curID == "" || tc.LayerBusy.Peek() {
			return
		}
		tc.LayerBusy.Set(true)
		tc.LayerMsg.Set("")
		var res struct {
			TaskID  string `json:"taskId"`
			Message string `json:"message"`
		}
		a.RPC("layerDecomp.run", map[string]any{
			"modelId": curID,
			"size":    tc.LayerSize.Peek(),
			"prompt":  tc.LayerPrompt.Peek(),
			"retry":   retry,
		}, &res, func(err error) {
			tc.LayerBusy.Set(false)
			if err != nil {
				a.PushToast("error", err.Error())
				return
			}
			if res.Message != "" {
				tc.LayerMsg.Set(res.Message)
			} else if !retry && res.TaskID != "" {
				tc.LayerQueued.Set(true)
				go func() {
					time.Sleep(750 * time.Millisecond)
					a.PostUI(func() { tc.LayerQueued.Set(false) })
				}()
			}
		})
	}

	runningIDs := runningTaskIDsByTab(snap, "layer-decomposition")

	renderToolShell(a, selector, func() {
		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(a.T("label_model")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			mOpts := make([]SelectOption, 0, len(models))
			for _, m := range models {
				mOpts = append(mOpts, SelectOption{Value: m.ID, Label: m.Name, Group: m.Provider, ProviderID: m.ProviderID})
			}
			PsSelect(a, SelectOptions{
				Value: curID, Options: mOpts, Searchable: true, ShowGroupPills: true, Disabled: len(models) == 0,
				OnChange: func(next string) {
					tc.LayerModelID.Set(next)
					tc.LayerSize.Set("auto")
					a.RPC("layerDecomp.selectModel", map[string]any{"modelId": next}, nil, nil)
				},
			})
		})

		if model != nil && len(model.Sizes) > 0 {
			sizeOpts := []RadioOption{{Value: "auto", Label: a.T("option_background_auto")}}
			for _, sz := range model.Sizes {
				if sz != "auto" {
					sizeOpts = append(sizeOpts, RadioOption{Value: sz, Label: sz})
				}
			}
			ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				ui.Text(a.T("label_resolution")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
				PsRadioButtons(a, sizeOpts, curSize, false, func(v string) { tc.LayerSize.Set(v) })
			})
		}

		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(a.T("layer_decomposition_prompt")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			RenderPromptEditor(a, PromptEditorConfig{
				Value:       tc.LayerPrompt,
				Placeholder: a.T("placeholder_layer_decomposition_prompt"),
				OnSubmit:    func(string) { runLayer(false) },
			})
		})

		if msg := tc.LayerMsg.Get(); msg != "" {
			ui.Text(msg).Style(s.FontSize(11), s.TextColor(p.Success))
		}
	}, miniDock, func() {
		lbl := a.T("tool_layer_decomposition")
		icon := IconName("")
		if tc.LayerQueued.Get() {
			lbl = a.T("btn_task_queued")
			icon = IconCheck
		} else if est := tc.LayerPrice.Get(); est != nil && est.Text != "" {
			lbl += "  " + est.Text
		}
		PsButton(a, ButtonOptions{
			Label: lbl, Icon: icon, Variant: BtnPrimary, FullWidth: true,
			Disabled: curID == "" || tc.LayerBusy.Get(), Loading: tc.LayerBusy.Get(),
			OnClick:        func() { runLayer(false) },
			OnContextClick: func() { if len(runningIDs) > 0 { tc.CancelDialogIDs.Set(runningIDs) } },
		})
		if snap.LayerDecompHasRetry {
			PsButton(a, ButtonOptions{
				Label: a.T("layer_decomposition_retry"), Variant: BtnSecondary, FullWidth: true,
				Disabled: tc.LayerBusy.Get(),
				OnClick:  func() { runLayer(true) },
			})
		}
	})
}

func renderGenericTool(a *AppState, tc *ToolsController, snap *HostSnapshot, active bool, tool *SerializedToolDef, selector, miniDock func()) {
	p := a.Palette()
	if tool == nil {
		renderToolShell(a, selector, func() {}, miniDock, nil)
		return
	}
	if tool.ID != tc.lastGenericTool {
		tc.lastGenericTool = tool.ID
		var saved map[string]any
		a.RPC("tools.getParams", map[string]any{"toolId": tool.ID}, &saved, func(err error) {
			if err == nil && saved != nil {
				tc.GenericParams.Set(saved)
			} else {
				tc.GenericParams.Set(map[string]any{})
			}
		})
	}
	if active && tool.ID == "quick-save" {
		ak := fmt.Sprintf("%v:%d", snap.ActiveDocumentID, snap.CanvasRevision)
		if ak != tc.lastArtboardKey {
			tc.lastArtboardKey = ak
			var abCtx ArtboardDocumentContext
			a.RPC("canvas.getArtboardContext", nil, &abCtx, func(err error) {
				tc.QuickSaveArtboard.Set(err == nil && abCtx.IsArtboardDocument && len(abCtx.Artboards) > 0)
			})
		}
	}

	params := tc.GenericParams.Get()
	patchParam := func(id string, val any) {
		next := map[string]any{}
		for k, v := range tc.GenericParams.Peek() {
			next[k] = v
		}
		next[id] = val
		tc.GenericParams.Set(next)
		a.RPC("tools.saveParams", map[string]any{"toolId": tool.ID, "params": next}, nil, nil)
	}
	runTool := func(override map[string]any) {
		tc.GenericRunning.Set(true)
		pArg := override
		if pArg == nil {
			pArg = tc.GenericParams.Peek()
		}
		var res struct {
			Success *bool  `json:"success"`
			Message string `json:"message"`
		}
		a.RPC("tools.run", map[string]any{"toolId": tool.ID, "params": pArg}, &res, func(err error) {
			tc.GenericRunning.Set(false)
			if err != nil {
				a.PushToast("error", err.Error())
				return
			}
			if res.Message != "" {
				tone := "success"
				if res.Success != nil && !*res.Success {
					tone = "error"
				}
				a.PushToast(tone, res.Message)
			}
		})
	}

	var footer func()
	if !tool.Custom && !tool.HideRunButton {
		footer = func() {
			lbl := a.T("btn_run_tool")
			if tc.GenericRunning.Get() {
				lbl = a.T("btn_running")
			}
			PsButton(a, ButtonOptions{
				Label: lbl, Variant: BtnPrimary, FullWidth: true,
				Disabled: tc.GenericRunning.Get(), Loading: tc.GenericRunning.Get(),
				OnClick: func() { runTool(nil) },
			})
		}
	}

	renderToolShell(a, selector, func() {
		if tool.ID == "quick-save" && tc.QuickSaveArtboard.Get() {
			scope := "active"
			if params["artboardScope"] == "all" {
				scope = "all"
			}
			ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				ui.Text(a.T("label_export_scope")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
				PsRadioButtons(a, []RadioOption{
					{Value: "active", Label: a.T("export_scope_active_artboard")},
					{Value: "all", Label: a.T("export_scope_all_artboards")},
				}, scope, false, func(v string) { patchParam("artboardScope", v) })
			})
		}

		for _, def := range tool.Parameters {
			d := def
			val := params[d.ID]
			switch d.Type {
			case "checkbox":
				PsCheckbox(a, val == true, d.Label, false, func(v bool) { patchParam(d.ID, v) })
			case "slider":
				minV, maxV, stepV := 0.0, 100.0, 1.0
				if d.Min != nil {
					minV = *d.Min
				}
				if d.Max != nil {
					maxV = *d.Max
				}
				if d.Step != nil && *d.Step > 0 {
					stepV = *d.Step
				}
				PsSliderField(a, d.Label, toFloat64(val), minV, maxV, stepV, "", false, func(v float64) { patchParam(d.ID, v) })
			case "select":
				opts := d.ParseOptions()
				selOpts := make([]SelectOption, 0, len(opts))
				for _, o := range opts {
					selOpts = append(selOpts, SelectOption{Value: o.Value, Label: o.Label})
				}
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					if d.Label != "" {
						ui.Text(d.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					}
					PsSelect(a, SelectOptions{
						Value: fmt.Sprintf("%v", val), Options: selOpts,
						OnChange: func(v string) { patchParam(d.ID, v) },
					})
				})
			case "textfield", "number":
				sig := ui.NewSignal(fmt.Sprintf("%v", val))
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					if d.Label != "" {
						ui.Text(d.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					}
					PsTextField(a, TextFieldOptions{
						Value: sig, Placeholder: d.Placeholder,
						OnChange: func(v string) {
							if d.Type == "number" {
								if n, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil {
									patchParam(d.ID, n)
								}
								return
							}
							patchParam(d.ID, v)
						},
					})
				})
			case "save_target_list":
				rawTargets, _ := json.Marshal(val)
				var targets []map[string]any
				_ = json.Unmarshal(rawTargets, &targets)
				ui.Column().Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
					if d.Label != "" {
						ui.Text(d.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					}
					for i, tgt := range targets {
						idx := i
						item := tgt
						name, _ := item["name"].(string)
						ui.Row().Style(
							s.Width(s.Fill), s.Padding(5, 8), s.Radius(4),
							s.Background(p.Surface), s.BorderWidth(1), s.BorderColor(p.Border),
							s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6),
						).Children(func() {
							ui.Text(name).Style(s.Grow(1), s.MinWidth(0), s.SingleLine(true), s.FontSize(11), s.TextColor(p.Text))
							ui.Row().Style(s.Gap(3), s.Shrink(0)).Children(func() {
								PsIconButton(a, IconDownload, a.T("btn_save_to"), 22, false, func() {
									cp := map[string]any{}
									for k, v := range tc.GenericParams.Peek() {
										cp[k] = v
									}
									cp["_actionTarget"] = item
									runTool(cp)
								})
								PsIconButton(a, IconTrash, a.T("btn_delete"), 22, false, func() {
									next := append([]map[string]any(nil), targets...)
									next = append(next[:idx], next[idx+1:]...)
									patchParam(d.ID, next)
								})
							})
						})
					}
					PsButton(a, ButtonOptions{
						Label: a.T("btn_add_target"), Icon: IconPlus, Variant: BtnSecondary, FullWidth: true,
						OnClick: func() {
							var picked map[string]any
							a.RPC("tools.pickFolder", nil, &picked, func(err error) {
								if err != nil {
									a.PushToast("error", err.Error())
									return
								}
								if len(picked) > 0 {
									next := append(append([]map[string]any(nil), targets...), picked)
									patchParam(d.ID, next)
								}
							})
						},
					})
				})
			}
		}
	}, miniDock, footer)
}
