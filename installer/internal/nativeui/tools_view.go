package nativeui

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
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
	OutpaintCanvas       *ui.Signal[*OutpaintCanvasContext]
	OutpaintModels       *ui.Signal[[]OutpaintModelSummary]
	OutpaintModelID      *ui.Signal[string]
	OutpaintExecMode     *ui.Signal[string] // "auto" | "whole" | "strip"
	OutpaintPreset       *ui.Signal[string]
	OutpaintAnchor       *ui.Signal[string]
	OutpaintManual       *ui.Signal[OutpaintExpansion]
	OutpaintSideTop      *ui.Signal[string]
	OutpaintSideBottom   *ui.Signal[string]
	OutpaintSideLeft     *ui.Signal[string]
	OutpaintSideRight    *ui.Signal[string]
	OutpaintPrompt       *ui.Signal[string]
	OutpaintControls     *ui.Signal[CreateControls]
	OutpaintCtrlModel    *ui.Signal[string]
	OutpaintUIState      *ui.Signal[*ResolvedModelUiState]
	OutpaintPlan         *ui.Signal[*OutpaintPlanPreview]
	OutpaintCropBusy     *ui.Signal[bool]
	OutpaintBusy         *ui.Signal[bool]
	OutpaintQueued       *ui.Signal[bool]
	lastOutpaintKey      string
	lastOutpaintCtrlKey  string
	lastOutpaintPlan     string
	lastOutpaintPush     *OutpaintStateResult
	outpaintCreateCtrl   *CreateController // shared helper for slim dynamic model controls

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
	GenericParams     *ui.Signal[map[string]any]
	GenericRunning    *ui.Signal[bool]
	GenericResult     *ui.Signal[*GenericToolResult]
	GenericConfirm    *ui.Signal[*GenericToolConfirm]
	QuickSaveArtboard *ui.Signal[bool]
	lastSelectedTool  string
	lastGenericTool   string
	lastArtboardKey   string
	genericParamsSeq  uint64
	genericRunSeq     uint64
	genericTextDrafts map[string]*ui.Signal[string]

	// Right-click cancel confirm dialog
	CancelDialogTitle *ui.Signal[string]
	CancelDialogIDs   *ui.Signal[[]string]
}

// GenericToolResult stores a multi-line or long execution output rendered inline in the panel.
type GenericToolResult struct {
	ToolID  string
	Tone    string // "success" | "error"
	Message string
}

type genericDocState struct {
	HasDocID   bool
	DocumentID int
	CanvasRev  int
}

// GenericToolConfirm holds a pending second-step confirmation returned by tools.run.
type GenericToolConfirm struct {
	ToolID    string
	Message   string
	Label     string
	Params    map[string]any
	ParamsSig string
	DocState  genericDocState
}

func (c *GenericToolConfirm) matches(doc genericDocState, paramsSig string) bool {
	if c == nil {
		return false
	}
	return c.DocState == doc && c.ParamsSig == paramsSig
}

func currentGenericDocState(snap *HostSnapshot) genericDocState {
	if snap == nil {
		return genericDocState{}
	}
	st := genericDocState{CanvasRev: snap.CanvasRevision}
	if snap.ActiveDocumentID != nil {
		st.HasDocID = true
		st.DocumentID = *snap.ActiveDocumentID
	}
	return st
}

func cloneToolParamValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		cp := make(map[string]any, len(x))
		for k, val := range x {
			cp[k] = cloneToolParamValue(val)
		}
		return cp
	case []any:
		cp := make([]any, len(x))
		for i, val := range x {
			cp[i] = cloneToolParamValue(val)
		}
		return cp
	case []map[string]any:
		cp := make([]map[string]any, len(x))
		for i, val := range x {
			if m, ok := cloneToolParamValue(val).(map[string]any); ok {
				cp[i] = m
			}
		}
		return cp
	default:
		return v
	}
}

func cloneToolParams(src map[string]any) map[string]any {
	cp := make(map[string]any, len(src))
	for k, v := range src {
		if k == "_confirmed" {
			continue
		}
		cp[k] = cloneToolParamValue(v)
	}
	return cp
}

func genericParamsSig(params map[string]any) string {
	raw, err := json.Marshal(cloneToolParams(params))
	if err != nil {
		return ""
	}
	return string(raw)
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
		OutpaintSideTop:    ui.NewSignal("0"),
		OutpaintSideBottom: ui.NewSignal("0"),
		OutpaintSideLeft:   ui.NewSignal("0"),
		OutpaintSideRight:  ui.NewSignal("0"),
		OutpaintPrompt:     ui.NewSignal(""),
		OutpaintControls:   ui.NewSignalFunc(CreateControls{}, nil),
		OutpaintCtrlModel:  ui.NewSignal(""),
		OutpaintUIState:    ui.NewSignalFunc[*ResolvedModelUiState](nil, nil),
		OutpaintPlan:       ui.NewSignalFunc[*OutpaintPlanPreview](nil, nil),
		OutpaintCropBusy:   ui.NewSignal(false),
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
		GenericParams:     ui.NewSignalFunc[map[string]any](map[string]any{}, nil),
		GenericRunning:    ui.NewSignal(false),
		GenericResult:     ui.NewSignalFunc[*GenericToolResult](nil, nil),
		GenericConfirm:    ui.NewSignalFunc[*GenericToolConfirm](nil, nil),
		QuickSaveArtboard: ui.NewSignal(false),
		genericTextDrafts: map[string]*ui.Signal[string]{},
		CancelDialogTitle: ui.NewSignal(""),
		CancelDialogIDs:   ui.NewSignalFunc[[]string](nil, nil),
	}
}

func (tc *ToolsController) onLeaveGenericTool() {
	tc.genericParamsSeq++
	tc.genericRunSeq++
	tc.lastGenericTool = ""
	tc.GenericRunning.Set(false)
	tc.GenericResult.Set(nil)
	tc.GenericConfirm.Set(nil)
	tc.GenericParams.Set(map[string]any{})
	clear(tc.genericTextDrafts)
}

func (tc *ToolsController) genericTextDraft(paramID string, initial string) *ui.Signal[string] {
	if tc.genericTextDrafts == nil {
		tc.genericTextDrafts = map[string]*ui.Signal[string]{}
	}
	if sig, ok := tc.genericTextDrafts[paramID]; ok {
		return sig
	}
	sig := ui.NewSignal(initial)
	tc.genericTextDrafts[paramID] = sig
	return sig
}

func (tc *ToolsController) syncGenericTextDrafts(tool *SerializedToolDef, params map[string]any) {
	if tool == nil {
		return
	}
	for _, d := range tool.Parameters {
		if d.Type != "textfield" && d.Type != "number" {
			continue
		}
		var val any
		if params != nil {
			val = params[d.ID]
		}
		next := formatGenericFieldValue(val, d.Default)
		sig := tc.genericTextDraft(d.ID, next)
		if sig.Peek() != next {
			sig.Set(next)
		}
	}
}

func formatGenericFieldValue(val any, fallback any) string {
	if val == nil {
		val = fallback
	}
	if val == nil {
		return ""
	}
	switch v := val.(type) {
	case string:
		return v
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	case float32:
		return strconv.FormatFloat(float64(v), 'f', -1, 32)
	default:
		return fmt.Sprintf("%v", v)
	}
}

func isLongToolResult(msg string) bool {
	if strings.ContainsAny(msg, "\n\r") {
		return true
	}
	cols := 0
	for _, r := range msg {
		if r > 0x7f {
			cols += 2
		} else {
			cols++
		}
		if cols > 56 {
			return true
		}
	}
	return false
}

func toolsListSig(tools []SerializedToolDef) string {
	var b strings.Builder
	for i, tl := range tools {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(tl.ID)
		b.WriteByte('=')
		b.WriteString(tl.Name)
	}
	return b.String()
}

func genericToolSchemaSig(tool *SerializedToolDef) string {
	if tool == nil {
		return ""
	}
	raw, err := json.Marshal(struct {
		Custom        bool           `json:"c"`
		HideRunButton bool           `json:"h"`
		Parameters    []ToolParamDef `json:"p"`
	}{
		Custom:        tool.Custom,
		HideRunButton: tool.HideRunButton,
		Parameters:    tool.Parameters,
	})
	if err != nil {
		return tool.ID
	}
	return string(raw)
}

func upscaleModelsKey(models []SerializedUpscaleModel) string {
	if len(models) == 0 {
		return ""
	}
	var b strings.Builder
	for i, m := range models {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(m.ID)
	}
	return b.String()
}

func layerModelsKey(models []SerializedLayerModel) string {
	if len(models) == 0 {
		return ""
	}
	var b strings.Builder
	for i, m := range models {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(m.ID)
	}
	return b.String()
}

func outpaintStateKey(snap *HostSnapshot) string {
	docID := -1
	if snap.ActiveDocumentID != nil {
		docID = *snap.ActiveDocumentID
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%d:%d:%d:%v:%v:%s:%v|",
		docID, snap.CanvasRevision, snap.ComfyCatalogRevision,
		snap.OutpaintState.IsCropSessionActive, snap.OutpaintState.CropCommitted,
		snap.Settings.Language, snap.Settings.ComfyConfig.Enabled,
	)
	for i, pr := range snap.Providers {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(pr.ID)
		b.WriteByte(':')
		if pr.Enabled {
			b.WriteByte('1')
		} else {
			b.WriteByte('0')
		}
		if pr.HasKey {
			b.WriteByte('1')
		} else {
			b.WriteByte('0')
		}
	}
	b.WriteByte('|')
	for i, m := range snap.VisibleModels {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(m.ID)
		if m.EditEnabled {
			b.WriteString(":e")
		}
	}
	return b.String()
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
		var resolvedTool *SerializedToolDef
		for i := range snap.Tools {
			if snap.Tools[i].ID == id {
				resolvedTool = &snap.Tools[i]
				break
			}
		}
		if resolvedTool == nil && len(snap.Tools) > 0 {
			resolvedTool = &snap.Tools[0]
		}
		if resolvedTool == nil {
			return ""
		}
		resolved := resolvedTool.ID
		switch resolved {
		case "outpaint", "image-erase", "image-upscale", "layer-decomposition":
			return resolved + "|" + snap.Settings.Language + "|" + string(a.Theme.Get())
		default:
			// Generic tools use fine-grained reactive blocks so typing in text/number
			// fields and 1s snapshot ticks never rebuild the input tree or break IME.
			abFlag := "0"
			if resolved == "quick-save" && tc.QuickSaveArtboard.Get() {
				abFlag = "1"
			}
			return resolved + "|" + snap.Settings.Language + "|" + string(a.Theme.Get()) + "|" + abFlag + "|" + genericToolSchemaSig(resolvedTool)
		}
	}, func(key string) {
		if key == "" {
			return
		}
		toolID := key
		if idx := strings.IndexByte(key, '|'); idx >= 0 {
			toolID = key[:idx]
		}
		if tc.SelectedToolID.Peek() != toolID {
			target := toolID
			a.PostUI(func() { tc.SelectedToolID.Set(target) })
		}
		if toolID != tc.lastSelectedTool {
			prev := tc.lastSelectedTool
			tc.lastSelectedTool = toolID
			if prev != "" {
				tc.onLeaveGenericTool()
			}
		}

		renderToolSelectorFromSnap := func(tools []SerializedToolDef) {
			p := a.Palette()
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

		renderReactiveToolSelector := func() {
			ui.DynamicOn(func() string {
				snap := a.Snapshot.Get()
				if snap == nil {
					return ""
				}
				return toolsListSig(snap.Tools) + "|" + snap.Settings.Language + "|" + string(a.Theme.Get())
			}, func(sk string) {
				if sk == "" {
					return
				}
				snap := a.Snapshot.Peek()
				if snap == nil {
					return
				}
				renderToolSelectorFromSnap(snap.Tools)
			})
		}

		// Built-in AI tools use fine-grained reactive blocks so live ComfyUI auto-sync
		// and task ticks never close open model dropdowns or rebuild the tool shell.
		switch toolID {
		case "outpaint":
			renderOutpaintTool(a, tc, active, renderReactiveToolSelector, miniDock)
			return
		case "image-erase":
			renderImageEraseTool(a, tc, renderReactiveToolSelector, miniDock)
			return
		case "image-upscale":
			renderUpscaleTool(a, tc, renderReactiveToolSelector, miniDock)
			return
		case "layer-decomposition":
			renderLayerDecompTool(a, tc, renderReactiveToolSelector, miniDock)
			return
		}

		snap := a.Snapshot.Peek()
		var currentTool *SerializedToolDef
		if snap != nil {
			for i := range snap.Tools {
				if snap.Tools[i].ID == toolID {
					cp := snap.Tools[i]
					currentTool = &cp
					break
				}
			}
		}
		renderGenericTool(a, tc, active, currentTool, renderReactiveToolSelector, miniDock)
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
	p := a.PalettePeek()
	compact := body == nil
	ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
		bodyScroll := ui.ScrollView().Style(
			s.Width(s.Fill), s.Grow(1), s.MinHeight(0),
			s.Padding(10, 12), s.Gap(10),
		)
		AttachSmoothScroll(bodyScroll, "tools-body", reduce)
		bodyScroll.Children(func() {
			selector()
			if compact {
				if footer != nil {
					ui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(footer)
				}
			} else {
				body()
			}
		})
		if miniDock != nil {
			miniDock()
		}
		if !compact && footer != nil {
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

func renderImageEraseTool(a *AppState, tc *ToolsController, selector, miniDock func()) {
	ui.Effect(func() {
		snap := a.Snapshot.Get()
		if snap == nil {
			return
		}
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
		if model == nil {
			if len(models) > 0 {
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
			} else if curID != "" {
				// Clear local UI selection only; do not write back to persisted settings so
				// the user's choice restores once extension models load or re-enable.
				curID = ""
				tc.EraseModelID.Set("")
				if len(tc.EraseOptions.Peek()) > 0 {
					tc.EraseOptions.Set(map[string]string{})
				}
				if tc.ErasePrice.Peek() != nil {
					tc.ErasePrice.Set(nil)
				}
				tc.lastErasePriceKey = ""
			}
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
					} else if tc.ErasePrice.Peek() != nil {
						tc.ErasePrice.Set(nil)
					}
				})
			}
		} else if tc.ErasePrice.Peek() != nil {
			tc.ErasePrice.Set(nil)
		}
	})

	runMode := func(method string) {
		curID := tc.EraseModelID.Peek()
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
		// Stably mounted model selector so live ComfyUI auto-sync updates never close the dropdown.
		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(func() string { return a.T("label_erase_model") }).Style(
				s.FontSize(12),
				s.TextColor(func() s.Color { return a.Palette().TextMuted }),
			)
			PsSelect(a, SelectOptions{
				Key:     "erase-model-select",
				ValueFn: tc.EraseModelID.Get,
				OptionsFn: func() []SelectOption {
					snap := a.Snapshot.Get()
					if snap == nil {
						return nil
					}
					mOpts := make([]SelectOption, 0, len(snap.EraseModels))
					for _, m := range snap.EraseModels {
						mOpts = append(mOpts, SelectOption{Value: m.ID, Label: m.Name, Group: m.Provider, ProviderID: m.ProviderID})
					}
					return mOpts
				},
				Searchable:     true,
				ShowGroupPills: true,
				DisabledFn: func() bool {
					snap := a.Snapshot.Get()
					return snap == nil || len(snap.EraseModels) == 0
				},
				OnOpen: func() { a.TriggerComfyAutoSyncOnDropdownOpen() },
				OnChange: func(next string) {
					tc.EraseModelID.Set(next)
					if snap := a.Snapshot.Peek(); snap != nil {
						for _, m := range snap.EraseModels {
							if m.ID == next {
								oMap := map[string]string{}
								for _, o := range m.Options {
									oMap[o.ID] = o.Default
								}
								tc.EraseOptions.Set(oMap)
								break
							}
						}
					}
					a.RPC("erase.setModelId", map[string]any{"modelId": next}, nil, nil)
				},
			})
			ui.Dynamic(func() {
				snap := a.Snapshot.Get()
				if snap != nil && len(snap.EraseModels) == 0 {
					ui.Text(a.T("info_no_available_erase_models")).Style(s.FontSize(11), s.TextColor(a.Palette().TextSubtle))
				}
			})
		})

		ui.Dynamic(func() {
			p := a.Palette()
			snap := a.Snapshot.Get()
			if snap == nil {
				return
			}
			curID := tc.EraseModelID.Get()
			var model *SerializedEraseModel
			for i := range snap.EraseModels {
				if snap.EraseModels[i].ID == curID {
					cp := snap.EraseModels[i]
					model = &cp
					break
				}
			}
			optVals := tc.EraseOptions.Get()
			countVal := tc.EraseCount.Get()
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
		})
	}, miniDock, func() {
		ui.Dynamic(func() {
			snap := a.Snapshot.Get()
			if snap == nil {
				return
			}
			curID := tc.EraseModelID.Get()
			runningIDs := runningTaskIDsByTab(snap, "erase")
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

func (tc *ToolsController) setOutpaintManualAndSyncDrafts(exp OutpaintExpansion) {
	tc.OutpaintManual.Set(exp)
	tc.OutpaintSideTop.Set(strconv.Itoa(max(0, exp.Top)))
	tc.OutpaintSideBottom.Set(strconv.Itoa(max(0, exp.Bottom)))
	tc.OutpaintSideLeft.Set(strconv.Itoa(max(0, exp.Left)))
	tc.OutpaintSideRight.Set(strconv.Itoa(max(0, exp.Right)))
}

func digitsOnlyString(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func outpaintCropFlags(snap *HostSnapshot, canvas *OutpaintCanvasContext) (hasCropResult, isWaitingCrop bool, exp OutpaintExpansion) {
	if snap == nil {
		return false, false, OutpaintExpansion{}
	}
	os := snap.OutpaintState
	matches := canvas == nil || os.CropSessionDocID == nil || *os.CropSessionDocID == canvas.DocumentID
	hasCropResult = matches && os.CropCommitted && os.DetectedExpansion != nil
	isWaitingCrop = matches && os.IsCropSessionActive && !hasCropResult
	if hasCropResult {
		d := os.DetectedExpansion
		exp = OutpaintExpansion{Top: d.Top, Right: d.Right, Bottom: d.Bottom, Left: d.Left}
	}
	return hasCropResult, isWaitingCrop, exp
}

func renderOutpaintTool(a *AppState, tc *ToolsController, active bool, selector, miniDock func()) {
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	p := a.PalettePeek()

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
			} else if curM != "" {
				tc.OutpaintModelID.Set("")
			}
		}
		// Keep active preset expansion synchronized when active document dimensions change.
		if pr := tc.OutpaintPreset.Peek(); pr != "" && data.Canvas != nil {
			snap := a.Snapshot.Peek()
			hasCrop, _, _ := outpaintCropFlags(snap, data.Canvas)
			if !hasCrop {
				tc.setOutpaintManualAndSyncDrafts(computeOutpaintPreset(
					data.Canvas.WorkingWidth, data.Canvas.WorkingHeight, pr, tc.OutpaintAnchor.Peek(),
				))
			}
		}
	}

	// Effect 1: Apply pushed outpaint-state-changed broadcasts outside render body.
	ui.Effect(func() {
		pushed := a.OutpaintPush.Get()
		if pushed != nil && pushed != tc.lastOutpaintPush {
			tc.lastOutpaintPush = pushed
			cp := pushed
			a.PostUI(func() { applyState(cp) })
		}
	})

	// Effect 2: Sync canvas, models, and crop state when host snapshot changes.
	ui.Effect(func() {
		snap := a.Snapshot.Get()
		if !active || snap == nil {
			return
		}
		stateKey := outpaintStateKey(snap)
		if stateKey != tc.lastOutpaintKey {
			tc.lastOutpaintKey = stateKey
			reqKey := stateKey
			var res OutpaintStateResult
			a.RPC("outpaint.getState", map[string]any{}, &res, func(err error) {
				if err == nil && reqKey == tc.lastOutpaintKey {
					applyState(&res)
				}
			})
		}
	})

	// Effect 3: Initialize & resolve slim model controls when model or controls change.
	ui.Effect(func() {
		models := tc.OutpaintModels.Get()
		modelID := tc.OutpaintModelID.Get()
		controls := tc.OutpaintControls.Get()
		snap := a.Snapshot.Get()
		lang := ""
		showPrice := false
		if snap != nil {
			lang = snap.Settings.Language
			showPrice = snap.Settings.ShowPriceEstimate
		}

		isNative := false
		for i := range models {
			if models[i].ID == modelID {
				isNative = models[i].IsNativeOutpaint
				break
			}
		}
		if modelID == "" || isNative {
			tc.lastOutpaintCtrlKey = ""
			if tc.OutpaintUIState.Peek() != nil {
				a.PostUI(func() { tc.OutpaintUIState.Set(nil) })
			}
			return
		}
		if tc.OutpaintCtrlModel.Peek() != modelID {
			target := modelID
			var initCtrl CreateControls
			a.RPC("models.initControls", map[string]any{
				"modelId": target, "isEditMode": true, "hasImageInputs": true,
			}, &initCtrl, func(err error) {
				if tc.OutpaintModelID.Peek() != target {
					return
				}
				tc.OutpaintCtrlModel.Set(target)
				if err == nil {
					tc.OutpaintControls.Set(initCtrl)
				} else {
					tc.OutpaintControls.Set(CreateControls{})
				}
			})
			return
		}
		cb, _ := json.Marshal(controls)
		ctrlKey := fmt.Sprintf("%s|%s|%s|%v|%d", modelID, string(cb), lang, showPrice, snap.ComfyCatalogRevision)
		if ctrlKey != tc.lastOutpaintCtrlKey {
			tc.lastOutpaintCtrlKey = ctrlKey
			target := modelID
			var resolved ResolvedModelUiState
			a.RPC("models.resolveUiState", map[string]any{
				"modelId": target, "controls": controls, "isEditMode": true, "hasImageInputs": true, "refImageCount": 0,
			}, &resolved, func(err error) {
				if err == nil && resolved.ModelID == target && tc.OutpaintModelID.Peek() == target {
					cp := resolved
					tc.OutpaintUIState.Set(&cp)
				}
			})
		}
	})

	// Effect 4: Live outpaint.plan preview & price estimate.
	ui.Effect(func() {
		snap := a.Snapshot.Get()
		canvas := tc.OutpaintCanvas.Get()
		models := tc.OutpaintModels.Get()
		modelID := tc.OutpaintModelID.Get()
		execMode := tc.OutpaintExecMode.Get()
		manual := tc.OutpaintManual.Get()
		ctrlVal := tc.OutpaintControls.Get()
		ctrlModel := tc.OutpaintCtrlModel.Get()

		isNative := false
		for i := range models {
			if models[i].ID == modelID {
				isNative = models[i].IsNativeOutpaint
				break
			}
		}
		hasCropResult, _, cropExp := outpaintCropFlags(snap, canvas)
		exp := manual
		if hasCropResult {
			exp = cropExp
		}
		hasExp := exp.Top > 0 || exp.Right > 0 || exp.Bottom > 0 || exp.Left > 0
		if canvas == nil || modelID == "" || !hasExp {
			tc.lastOutpaintPlan = ""
			if tc.OutpaintPlan.Peek() != nil {
				a.PostUI(func() { tc.OutpaintPlan.Set(nil) })
			}
			return
		}
		if !isNative && ctrlModel != modelID {
			return
		}
		lang := ""
		showPrice := false
		if snap != nil {
			lang = snap.Settings.Language
			showPrice = snap.Settings.ShowPriceEstimate
		}
		cb, _ := json.Marshal(ctrlVal)
		planKey := fmt.Sprintf("%d|%s|%s|%d,%d,%d,%d|%s|%v|%s|%v",
			canvas.DocumentID, modelID, execMode, exp.Top, exp.Right, exp.Bottom, exp.Left, string(cb), hasCropResult, lang, showPrice)
		if planKey == tc.lastOutpaintPlan {
			return
		}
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
		if hasCropResult && snap != nil && snap.OutpaintState.DetectedExpansion != nil && snap.OutpaintState.DetectedExpansion.OriginalRect != nil {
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
	})

	handleStartCrop := func() {
		canvas := tc.OutpaintCanvas.Peek()
		if canvas == nil || canvas.IsArtboard || tc.OutpaintCropBusy.Peek() {
			return
		}
		tc.OutpaintCropBusy.Set(true)
		a.RPC("outpaint.startCrop", map[string]any{"documentId": canvas.DocumentID}, nil, func(err error) {
			tc.OutpaintCropBusy.Set(false)
			if err != nil {
				a.PushToast("error", err.Error())
			}
		})
	}
	handleCancelCrop := func(revertHistory bool) {
		if tc.OutpaintCropBusy.Peek() {
			return
		}
		tc.OutpaintCropBusy.Set(true)
		a.RPC("outpaint.cancelCrop", map[string]any{"revertCropHistory": revertHistory}, nil, func(err error) {
			tc.OutpaintCropBusy.Set(false)
			if err != nil {
				a.PushToast("error", err.Error())
			}
		})
	}
	handleUndoAndRecrop := func() {
		if tc.OutpaintCropBusy.Peek() {
			return
		}
		canvas := tc.OutpaintCanvas.Peek()
		tc.OutpaintCropBusy.Set(true)
		a.RPC("outpaint.cancelCrop", map[string]any{"revertCropHistory": true}, nil, func(err error) {
			if err != nil {
				tc.OutpaintCropBusy.Set(false)
				a.PushToast("error", err.Error())
				return
			}
			args := map[string]any{}
			if canvas != nil {
				args["documentId"] = canvas.DocumentID
			}
			a.RPC("outpaint.startCrop", args, nil, func(err2 error) {
				tc.OutpaintCropBusy.Set(false)
				if err2 != nil {
					a.PushToast("error", err2.Error())
				}
			})
		})
	}

	handleRun := func() {
		snap := a.Snapshot.Peek()
		canvas := tc.OutpaintCanvas.Peek()
		modelID := tc.OutpaintModelID.Peek()
		models := tc.OutpaintModels.Peek()
		isNative := false
		for i := range models {
			if models[i].ID == modelID {
				isNative = models[i].IsNativeOutpaint
				break
			}
		}
		hasCropResult, isWaitingCrop, cropExp := outpaintCropFlags(snap, canvas)
		exp := tc.OutpaintManual.Peek()
		if hasCropResult {
			exp = cropExp
		}
		hasExp := exp.Top > 0 || exp.Right > 0 || exp.Bottom > 0 || exp.Left > 0
		if modelID == "" || canvas == nil || !hasExp || isWaitingCrop || tc.OutpaintBusy.Peek() || tc.OutpaintCropBusy.Peek() {
			return
		}
		tc.OutpaintBusy.Set(true)
		modeArg := tc.OutpaintExecMode.Peek()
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
		if hasCropResult && snap != nil && snap.OutpaintState.DetectedExpansion != nil {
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
			tc.setOutpaintManualAndSyncDrafts(OutpaintExpansion{})
			tc.OutpaintPlan.Set(nil)
			tc.lastOutpaintKey = ""
			tc.lastOutpaintPlan = ""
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
	}

	renderToolShell(a, selector, func() {
		// 1. Model selector (stably mounted so live ComfyUI auto-sync updates never close the dropdown)
		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(func() string { return a.T("label_model") }).Style(
				s.FontSize(12),
				s.TextColor(func() s.Color { return a.Palette().TextMuted }),
			)
			PsSelect(a, SelectOptions{
				Key:     "outpaint-model-select",
				ValueFn: tc.OutpaintModelID.Get,
				OptionsFn: func() []SelectOption {
					models := tc.OutpaintModels.Get()
					mOpts := make([]SelectOption, 0, len(models))
					for _, m := range models {
						mOpts = append(mOpts, SelectOption{Value: m.ID, Label: m.Name, Group: m.Provider, ProviderID: m.ProviderID})
					}
					return mOpts
				},
				DisabledFn:     func() bool { return len(tc.OutpaintModels.Get()) == 0 },
				Searchable:     true,
				ShowGroupPills: true,
				OnOpen:         func() { a.TriggerComfyAutoSyncOnDropdownOpen() },
				OnChange:       func(v string) { tc.OutpaintModelID.Set(v) },
			})
			ui.Dynamic(func() {
				if len(tc.OutpaintModels.Get()) == 0 {
					ui.Text(a.T("info_no_available_models")).Style(s.FontSize(11), s.TextColor(a.Palette().TextSubtle))
				}
			})
		})

		// 2. Expansion range (crop trigger + 4x2 preset grid + 60x60 9-grid + 2x2 [label][num][px] + preview bar)
		ui.Column().Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
			// Header row: label + crop button
			ui.Dynamic(func() {
				snap := a.Snapshot.Get()
				canvas := tc.OutpaintCanvas.Get()
				cropBusy := tc.OutpaintCropBusy.Get()
				hasCropResult, isWaitingCrop, _ := outpaintCropFlags(snap, canvas)
				artboardDisabled := canvas != nil && canvas.IsArtboard

				ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
					ui.Text(a.T("outpaint_label_expansion")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					if hasCropResult {
						PsButton(a, ButtonOptions{
							Label: a.T("outpaint_btn_undo_redrag"), Icon: IconRotateCcw, Small: true, Variant: BtnSecondary,
							Disabled: cropBusy,
							OnClick:  handleUndoAndRecrop,
						})
					} else {
						tip := ""
						if artboardDisabled {
							tip = a.T("outpaint_crop_artboard_tip")
						}
						PsButton(a, ButtonOptions{
							Label: a.T("outpaint_btn_crop_drag"), Icon: IconCrop, Small: true, Variant: BtnSecondary,
							Disabled: cropBusy || isWaitingCrop || canvas == nil || artboardDisabled,
							Title:    tip,
							OnClick:  handleStartCrop,
						})
					}
				})
			})

			// Body mode: crop-result card | waiting-crop card | manual presets + 9-grid + side inputs
			ui.DynamicOn(func() string {
				snap := a.Snapshot.Get()
				canvas := tc.OutpaintCanvas.Get()
				hasCropResult, isWaitingCrop, _ := outpaintCropFlags(snap, canvas)
				if hasCropResult {
					return "crop-result"
				}
				if isWaitingCrop {
					return "waiting-crop"
				}
				return "manual"
			}, func(mode string) {
				switch mode {
				case "crop-result":
					ui.Dynamic(func() {
						snap := a.Snapshot.Get()
						canvas := tc.OutpaintCanvas.Get()
						cropBusy := tc.OutpaintCropBusy.Get()
						_, _, cropExp := outpaintCropFlags(snap, canvas)
						ui.Row().Style(
							s.Width(s.Fill), s.Align(s.Center), s.Gap(6),
							s.Padding(5, 6, 5, 8), s.Radius(4),
							s.Background(p.CardBg), s.BorderWidth(1), s.BorderColor(p.InputBorder),
						).Children(func() {
							ui.Text(a.T("outpaint_crop_captured_summary",
								"top", strconv.Itoa(cropExp.Top),
								"bottom", strconv.Itoa(cropExp.Bottom),
								"left", strconv.Itoa(cropExp.Left),
								"right", strconv.Itoa(cropExp.Right),
							)).Style(s.Grow(1), s.MinWidth(0), s.FontSize(11), s.TextColor(p.Text))
							if !cropBusy {
								PsIconButton(a, IconRotateCcw, a.T("outpaint_btn_undo_redrag"), 22, false, handleUndoAndRecrop)
							}
						})
					})

				case "waiting-crop":
					ui.Dynamic(func() {
						snap := a.Snapshot.Get()
						cropBusy := tc.OutpaintCropBusy.Get()
						cropErr := ""
						if snap != nil {
							cropErr = snap.OutpaintState.CropError
						}
						ui.Column().Style(
							s.Width(s.Fill), s.Gap(6), s.Padding(8, 9), s.Radius(5),
							s.Background(p.AccentSoft), s.BorderWidth(1), s.BorderColor(p.Accent.Alpha(0.42)),
						).Children(func() {
							ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(7)).Children(func() {
								if svg := a.Icons.Get(IconCrop); svg != nil {
									ui.Icon(svg).Style(s.Width(14), s.Height(14), s.TextColor(p.Link), s.Shrink(0))
								}
								ui.Text(a.T("outpaint_crop_waiting_guide")).Style(s.Grow(1), s.MinWidth(0), s.FontSize(11), s.TextColor(p.Text))
								if !cropBusy {
									PsIconButton(a, IconX, a.T("btn_cancel"), 20, false, func() {
										handleCancelCrop(cropErr != "")
									})
								}
							})
							if cropErr != "" {
								ui.Text(cropErr).Style(s.Padding(0, 0, 0, 21), s.FontSize(11), s.TextColor(p.DangerText))
							}
						})
					})

				default: // "manual": 4x2 preset grid + 60x60 9-grid + persistent live 2x2 side inputs
					// Strict 4x2 equal-width preset grid
					ui.Dynamic(func() {
						canvas := tc.OutpaintCanvas.Get()
						cropBusy := tc.OutpaintCropBusy.Get()
						curPreset := tc.OutpaintPreset.Get()
						disabled := canvas == nil || cropBusy

						presetRows := [2][4]RadioOption{
							{
								{Value: "16:9", Label: "16:9"},
								{Value: "9:16", Label: "9:16"},
								{Value: "4:3", Label: "4:3"},
								{Value: "3:2", Label: "3:2"},
							},
							{
								{Value: "1:1", Label: "1:1"},
								{Value: "1.25x", Label: "1.25×"},
								{Value: "1.5x", Label: "1.5×"},
								{Value: "2x", Label: "2×"},
							},
						}
						ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
							for r := 0; r < 2; r++ {
								rowItems := presetRows[r]
								ui.Row().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
									for col := 0; col < 4; col++ {
										opt := rowItems[col]
										selected := curPreset == opt.Value
										bg := p.Surface
										fg := p.Text
										border := p.Border
										if selected {
											bg = p.Accent
											fg = p.OnAccent
											border = p.Accent
										}
										btn := ui.ButtonBase().Style(
											s.Grow(1), s.MinWidth(0), s.Height(24), s.Padding(0, 4), s.Radius(4),
											s.Background(bg), s.BorderWidth(1), s.BorderColor(border),
											s.Align(s.Center), s.Justify(s.Center),
											ColorTransition(reduce),
										)
										if disabled {
											btn.Style(s.Opacity(0.45), s.Cursor(s.CursorDefault))
										} else {
											btn.Style(s.Cursor(s.CursorPointer))
											if selected {
												btn.Style(s.Hover(s.Background(s.Palette.AccentHover), s.BorderColor(s.Palette.AccentHover)))
											} else {
												btn.Style(
													s.Hover(s.Background(s.Palette.SurfaceHover), s.BorderColor(s.Palette.BorderStrong)),
													s.Pressed(s.Background(s.Palette.SurfacePressed)),
												)
											}
										}
										btn.Children(func() {
											ui.Text(opt.Label).Style(s.FontSize(11), s.SingleLine(true), s.TextColor(fg))
										})
										if !disabled {
											btn.OnClick(func() {
												tc.OutpaintPreset.Set(opt.Value)
												tc.setOutpaintManualAndSyncDrafts(computeOutpaintPreset(
													canvas.WorkingWidth, canvas.WorkingHeight, opt.Value, tc.OutpaintAnchor.Peek(),
												))
											})
										}
									}
								})
							}
						})
					})

					// Controls row: framed 60x60 3x3 Anchor Grid + persistent 2x2 [label][num][px] side inputs
					ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8), s.Padding(2, 0, 0, 0)).Children(func() {
						// Framed 60x60 3x3 Anchor Grid (selected cell shows centered 5x5 white dot)
						ui.Dynamic(func() {
							canvas := tc.OutpaintCanvas.Get()
							cropBusy := tc.OutpaintCropBusy.Get()
							disabled := canvas == nil || cropBusy
							curAnchor := tc.OutpaintAnchor.Get()
							anchors := [3][3]string{
								{"top-left", "top", "top-right"},
								{"left", "center", "right"},
								{"bottom-left", "bottom", "bottom-right"},
							}
							ui.Column().Style(
								s.Width(60), s.Height(60), s.Shrink(0),
								s.Padding(3), s.Gap(2), s.Radius(4),
								s.Background(p.InputBg), s.BorderWidth(1), s.BorderColor(p.InputBorder),
							).Children(func() {
								for r := 0; r < 3; r++ {
									rowIdx := r
									ui.Row().Style(s.Width(s.Fill), s.Grow(1), s.Gap(2)).Children(func() {
										for col := 0; col < 3; col++ {
											anc := anchors[rowIdx][col]
											isAct := anc == curAnchor
											bg := p.Surface
											border := s.Transparent
											if isAct {
												bg = p.Accent
												border = p.Accent
											}
											cell := ui.ButtonBase().Style(
												s.Grow(1), s.Height(s.Fill), s.Radius(2),
												s.Background(bg), s.BorderWidth(1), s.BorderColor(border),
												s.Align(s.Center), s.Justify(s.Center),
												ColorTransition(reduce),
											)
											if disabled {
												cell.Style(s.Opacity(0.45), s.Cursor(s.CursorDefault))
											} else {
												cell.Style(s.Cursor(s.CursorPointer))
												if !isAct {
													cell.Style(s.Hover(s.Background(s.Palette.SurfaceHover), s.BorderColor(s.Palette.BorderStrong)))
												}
											}
											if isAct {
												cell.Children(func() {
													ui.Box().Style(s.Width(5), s.Height(5), s.Radius(1), s.Background(p.OnAccent))
												})
											}
											if !disabled {
												cell.OnClick(func() {
													tc.OutpaintAnchor.Set(anc)
													if pr := tc.OutpaintPreset.Peek(); pr != "" {
														tc.setOutpaintManualAndSyncDrafts(computeOutpaintPreset(
															canvas.WorkingWidth, canvas.WorkingHeight, pr, anc,
														))
													} else {
														cur := tc.OutpaintManual.Peek()
														if cur.Left+cur.Right+cur.Top+cur.Bottom > 0 {
															tc.setOutpaintManualAndSyncDrafts(distributeOutpaintAnchor(
																cur.Left+cur.Right, cur.Top+cur.Bottom, anc,
															))
														}
													}
												})
											}
										}
									})
								}
							})
						})

						// Persistent 2x2 Side Pixel Inputs: unified [label][right-aligned num][px] capsule,
						// live-updating OutpaintManual on every keystroke without losing focus.
						renderSideCell := func(key, labelKey string, sig *ui.Signal[string], getVal func(OutpaintExpansion) int, setVal func(*OutpaintExpansion, int)) {
							focused := ui.NewSignal(false)
							commitNum := func(n int) {
								if n < 0 {
									n = 0
								}
								tc.OutpaintPreset.Set("")
								cur := tc.OutpaintManual.Peek()
								if getVal(cur) != n {
									setVal(&cur, n)
									tc.OutpaintManual.Set(cur)
								}
							}
							ui.Row().Style(
								s.Grow(1), s.MinWidth(0), s.Height(28), s.Padding(0, 6), s.Gap(3), s.Radius(4),
								s.Align(s.Center),
								s.Background(func() s.Color { return a.Palette().InputBg }),
								s.BorderWidth(1),
								s.BorderColor(func() s.Color {
									if focused.Get() {
										return a.Palette().Accent
									}
									return a.Palette().InputBorder
								}),
								s.Opacity(func() float32 {
									if tc.OutpaintCanvas.Get() == nil || tc.OutpaintCropBusy.Get() {
										return 0.45
									}
									return 1
								}),
							).Children(func() {
								ui.Text(a.T(labelKey)).Style(s.FontSize(11), s.TextColor(p.TextSubtle), s.Shrink(0))
								inp := ui.TextInput(sig)
								inp.Key(key)
								inp.ReadOnly(func() bool {
									return tc.OutpaintCanvas.Get() == nil || tc.OutpaintCropBusy.Get()
								})
								inp.Style(
									s.Grow(1), s.MinWidth(0), s.Height(26),
									s.FontSize(11), s.TextAlign(s.End),
									s.TextColor(func() s.Color { return a.Palette().Text }),
									s.Background(s.Transparent), s.BorderWidth(0), s.BorderColor(s.Transparent), s.Padding(0),
								)
								inp.OnFocus(func(on bool) {
									focused.Set(on)
									a.OnTextInputFocusChange(on)
									if !on {
										clean := digitsOnlyString(sig.Peek())
										n := 0
										if clean != "" {
											if parsed, err := strconv.Atoi(clean); err == nil && parsed > 0 {
												n = parsed
											}
										}
										commitNum(n)
										norm := strconv.Itoa(n)
										if sig.Peek() != norm {
											sig.Set(norm)
										}
									}
								})
								inp.OnPointer(func(ev ui.PointerEvent) {
									if ev.Kind == ui.PointerPress && tc.OutpaintCanvas.Peek() != nil && !tc.OutpaintCropBusy.Peek() {
										a.ActivateTextInput()
									}
								})
								inp.OnChange(func() {
									if inp.Composing() {
										return
									}
									raw := sig.Peek()
									digits := digitsOnlyString(raw)
									if digits != raw {
										sig.Set(digits)
									}
									if digits == "" {
										commitNum(0)
										return
									}
									if n, err := strconv.Atoi(digits); err == nil && n >= 0 {
										commitNum(n)
									}
								})
								inp.OnSubmit(func() {
									if inp.Composing() {
										return
									}
									a.RestorePhotoshopFocus()
								})
								inp.OnTextKey(func(k ui.TextKey) bool {
									if k.Key == ui.KeyEscape && k.Mods == 0 {
										a.RestorePhotoshopFocus()
										return true
									}
									if k.Key == ui.KeyUp || k.Key == ui.KeyDown {
										step := 1
										if k.Mods&ui.Shift != 0 {
											step = 10
										}
										cur := getVal(tc.OutpaintManual.Peek())
										if k.Key == ui.KeyUp {
											cur += step
										} else {
											cur = max(0, cur-step)
										}
										commitNum(cur)
										sig.Set(strconv.Itoa(cur))
										return true
									}
									return false
								})
								ui.Text("px").Style(s.FontSize(10), s.TextColor(p.TextSubtle), s.Shrink(0))
							})
						}

						ui.Column().Style(s.Grow(1), s.MinWidth(0), s.Gap(4)).Children(func() {
							ui.Row().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
								renderSideCell("op-side-top", "outpaint_side_top", tc.OutpaintSideTop,
									func(e OutpaintExpansion) int { return e.Top },
									func(e *OutpaintExpansion, v int) { e.Top = v })
								renderSideCell("op-side-bottom", "outpaint_side_bottom", tc.OutpaintSideBottom,
									func(e OutpaintExpansion) int { return e.Bottom },
									func(e *OutpaintExpansion, v int) { e.Bottom = v })
							})
							ui.Row().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
								renderSideCell("op-side-left", "outpaint_side_left", tc.OutpaintSideLeft,
									func(e OutpaintExpansion) int { return e.Left },
									func(e *OutpaintExpansion, v int) { e.Left = v })
								renderSideCell("op-side-right", "outpaint_side_right", tc.OutpaintSideRight,
									func(e OutpaintExpansion) int { return e.Right },
									func(e *OutpaintExpansion, v int) { e.Right = v })
							})
						})
					})
				}
			})

			// No-document hint & live target dimensions preview bar (inside Expansion field)
			ui.Dynamic(func() {
				snap := a.Snapshot.Get()
				canvas := tc.OutpaintCanvas.Get()
				if canvas == nil {
					ui.Text(a.T("outpaint_no_document")).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
					return
				}
				hasCropResult, _, cropExp := outpaintCropFlags(snap, canvas)
				exp := tc.OutpaintManual.Get()
				if hasCropResult {
					exp = cropExp
				}
				hasExp := exp.Top > 0 || exp.Right > 0 || exp.Bottom > 0 || exp.Left > 0
				if !hasExp {
					return
				}
				plan := tc.OutpaintPlan.Get()
				origW, origH := canvas.WorkingWidth, canvas.WorkingHeight
				if hasCropResult && snap != nil && snap.OutpaintState.DetectedExpansion != nil && snap.OutpaintState.DetectedExpansion.OriginalRect != nil {
					or := snap.OutpaintState.DetectedExpansion.OriginalRect
					if or.Width > 0 && or.Height > 0 {
						origW = int(math.Round(or.Width))
						origH = int(math.Round(or.Height))
					}
				}
				if plan != nil && plan.OrigWidth > 0 && plan.OrigHeight > 0 {
					origW = plan.OrigWidth
					origH = plan.OrigHeight
				}
				targetW := origW + exp.Left + exp.Right
				targetH := origH + exp.Top + exp.Bottom
				if plan != nil && plan.TargetWidth > 0 && plan.TargetHeight > 0 {
					targetW = plan.TargetWidth
					targetH = plan.TargetHeight
				}
				modeSummary := ""
				if plan != nil && plan.TotalCalls > 0 {
					if plan.EffectiveMode == "strip" {
						modeSummary = " · " + a.T("outpaint_preview_strip", "count", strconv.Itoa(plan.TotalCalls))
					} else {
						modeSummary = " · " + a.T("outpaint_preview_whole")
					}
				}
				ui.Row().Style(
					s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6),
					s.Padding(4, 8), s.Radius(4),
					s.Background(p.CardBg), s.BorderWidth(1), s.BorderColor(p.Border),
				).Children(func() {
					ui.Row().Style(s.Grow(1), s.MinWidth(0), s.Align(s.Center), s.Gap(0)).Children(func() {
						ui.Text(fmt.Sprintf("%d×%d → ", origW, origH)).Style(s.FontSize(11), s.TextColor(p.TextMuted), s.SingleLine(true))
						ui.Text(fmt.Sprintf("%d×%d", targetW, targetH)).Style(s.FontSize(11), s.FontWeight(s.Medium), s.TextColor(p.Text), s.SingleLine(true))
						if modeSummary != "" {
							ui.Text(modeSummary).Style(s.FontSize(11), s.TextColor(p.TextMuted), s.SingleLine(true))
						}
					})
					if plan != nil && plan.WillScaleForNativeLimit {
						warn := ui.Box().Style(s.Width(14), s.Height(14), s.Align(s.Center), s.Justify(s.Center), s.Shrink(0)).
							Tooltip(a.T("outpaint_native_scale_limit_tip"))
						warn.Children(func() {
							if svg := a.Icons.Get(IconAlertTriangle); svg != nil {
								ui.Icon(svg).Style(s.Width(12), s.Height(12), s.TextColor(p.Warning))
							}
						})
					}
				})
			})
		})

		// 3. Execution mode: full-width equal 3-column options (non-native models only)
		ui.Dynamic(func() {
			models := tc.OutpaintModels.Get()
			modelID := tc.OutpaintModelID.Get()
			execMode := tc.OutpaintExecMode.Get()
			cropBusy := tc.OutpaintCropBusy.Get()
			var selModel *OutpaintModelSummary
			for i := range models {
				if models[i].ID == modelID {
					cp := models[i]
					selModel = &cp
					break
				}
			}
			if selModel == nil || selModel.IsNativeOutpaint {
				return
			}
			modeOpts := []RadioOption{
				{Value: "auto", Label: a.T("outpaint_mode_auto")},
				{Value: "whole", Label: a.T("outpaint_mode_whole")},
				{Value: "strip", Label: a.T("outpaint_mode_strip")},
			}
			ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				ui.Text(a.T("outpaint_label_mode")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
				ui.Row().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					for _, item := range modeOpts {
						opt := item
						activeMode := opt.Value == execMode
						bg := p.Surface
						fg := p.TextMuted
						border := p.InputBorder
						if activeMode {
							bg = p.Accent
							fg = p.OnAccent
							border = p.Accent
						}
						btn := ui.ButtonBase().Style(
							s.Grow(1), s.MinWidth(0), s.Height(26), s.Padding(0, 6), s.Radius(4),
							s.Background(bg), s.BorderWidth(1), s.BorderColor(border),
							s.Align(s.Center), s.Justify(s.Center),
							ColorTransition(reduce),
						)
						if cropBusy {
							btn.Style(s.Opacity(0.45), s.Cursor(s.CursorDefault))
						} else {
							btn.Style(s.Cursor(s.CursorPointer))
							if !activeMode {
								btn.Style(
									s.Hover(s.Background(s.Palette.SurfaceHover), s.BorderColor(s.Palette.BorderStrong)),
									s.Pressed(s.Background(s.Palette.SurfacePressed)),
								)
							}
						}
						btn.Children(func() {
							ui.Text(opt.Label).Style(s.FontSize(11), s.SingleLine(true), s.TextColor(fg))
						})
						if !cropBusy {
							btn.OnClick(func() {
								if opt.Value != execMode {
									tc.OutpaintExecMode.Set(opt.Value)
								}
							})
						}
					}
				})
			})
		})

		// 4. Optional outpaint prompt (persistent 2-line TextArea, positioned ABOVE model controls)
		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(a.T("label_prompt_optional")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			promptFocused := ui.NewSignal(false)
			shell := ui.Column().Style(
				s.Width(s.Fill), s.Radius(4), s.Padding(6, 8),
				s.Background(func() s.Color { return a.Palette().InputBg }),
				s.BorderWidth(1),
				s.BorderColor(func() s.Color {
					if promptFocused.Get() {
						return a.Palette().Accent
					}
					return a.Palette().InputBorder
				}),
				ColorTransition(reduce),
			)
			shell.Children(func() {
				area := ui.TextArea(tc.OutpaintPrompt).
					Lines(2, 4).
					Placeholder(a.T("outpaint_placeholder_prompt"))
				area.Key("outpaint-prompt")
				area.Style(
					s.Width(s.Fill), s.MinHeight(44), s.MaxHeight(96),
					s.FontSize(12),
					s.TextColor(func() s.Color { return a.Palette().Text }),
					s.PlaceholderColor(func() s.Color { return a.Palette().Placeholder }),
					s.Background(s.Transparent), s.BorderWidth(0), s.BorderColor(s.Transparent), s.Padding(0),
				)
				area.OnFocus(func(on bool) {
					promptFocused.Set(on)
					a.OnTextInputFocusChange(on)
				})
				area.OnPointer(func(ev ui.PointerEvent) {
					if ev.Kind == ui.PointerPress {
						a.ActivateTextInput()
					}
				})
				area.OnSubmit(func() {
					if area.Composing() {
						return
					}
					a.RestorePhotoshopFocus()
					handleRun()
				})
				area.OnTextKey(func(k ui.TextKey) bool {
					if k.Key == ui.KeyEscape && k.Mods == 0 {
						a.RestorePhotoshopFocus()
						return true
					}
					return false
				})
			})
		})

		// 5. Slim model controls (non-native models only; batch count hidden)
		ui.Dynamic(func() {
			models := tc.OutpaintModels.Get()
			modelID := tc.OutpaintModelID.Get()
			isNative := false
			for i := range models {
				if models[i].ID == modelID {
					isNative = models[i].IsNativeOutpaint
					break
				}
			}
			uis := tc.OutpaintUIState.Get()
			if isNative || uis == nil || uis.ModelID != modelID {
				return
			}
			slim := *uis
			slim.Capabilities.Count = false
			slim.SupportsBatchCount = false
			renderModelControls(a, tc.outpaintCreateCtrl, &slim, tc.OutpaintControls.Get(), func(mut func(*CreateControls)) {
				next := tc.OutpaintControls.Peek()
				mut(&next)
				tc.OutpaintControls.Set(next)
			}, nil)
		})
	}, miniDock, func() {
		ui.Dynamic(func() {
			snap := a.Snapshot.Get()
			canvas := tc.OutpaintCanvas.Get()
			modelID := tc.OutpaintModelID.Get()
			hasCropResult, isWaitingCrop, cropExp := outpaintCropFlags(snap, canvas)
			exp := tc.OutpaintManual.Get()
			if hasCropResult {
				exp = cropExp
			}
			hasExp := exp.Top > 0 || exp.Right > 0 || exp.Bottom > 0 || exp.Left > 0
			busy := tc.OutpaintBusy.Get()
			cropBusy := tc.OutpaintCropBusy.Get()
			canSubmit := modelID != "" && canvas != nil && hasExp && !isWaitingCrop && !busy && !cropBusy
			runningIDs := runningTaskIDsByTab(snap, "outpaint")

			lbl := a.T("outpaint_btn_start")
			icon := IconName("")
			if tc.OutpaintQueued.Get() {
				lbl = a.T("btn_task_queued")
				icon = IconCheck
			} else if plan := tc.OutpaintPlan.Get(); plan != nil && hasExp {
				priceText := ""
				if snap != nil && snap.Settings.ShowPriceEstimate {
					priceText = plan.PriceEstimateText
				}
				pill := ""
				if plan.TotalCalls > 1 {
					callsText := a.T("outpaint_calls_count", "count", strconv.Itoa(plan.TotalCalls))
					if priceText != "" {
						pill = callsText + " · " + priceText
					} else {
						pill = callsText
					}
				} else if priceText != "" {
					pill = priceText
				}
				if pill != "" {
					lbl += "  " + pill
				}
			}
			tip := ""
			if len(runningIDs) > 0 {
				tip = a.T("tooltip_btn_right_click_cancel")
			}
			PsButton(a, ButtonOptions{
				Label: lbl, Icon: icon, Variant: BtnPrimary, FullWidth: true,
				Disabled: !canSubmit, Loading: busy, Title: tip,
				OnClick:        handleRun,
				OnContextClick: func() { if len(runningIDs) > 0 { tc.CancelDialogIDs.Set(runningIDs) } },
			})
		})
	})
}

func renderUpscaleTool(a *AppState, tc *ToolsController, selector, miniDock func()) {
	ui.Effect(func() {
		snap := a.Snapshot.Get()
		if snap == nil {
			return
		}
		models := snap.UpscaleModels
		initKey := upscaleModelsKey(models) + "|" + snap.Settings.Language
		if initKey != tc.lastUpscaleInit {
			tc.lastUpscaleInit = initKey
			reqKey := initKey
			var init struct {
				ModelID       string                   `json:"modelId"`
				Destination   string                   `json:"destination"`
				Params        map[string]any           `json:"params"`
				VisibleParams []SerializedUpscaleParam `json:"visibleParams"`
			}
			a.RPC("upscale.getInit", nil, &init, func(err error) {
				if err == nil && reqKey == tc.lastUpscaleInit {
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
		} else if tc.UpscalePrice.Peek() != nil {
			tc.UpscalePrice.Set(nil)
		}
	})

	patchParam := func(id string, val any) {
		curID := tc.UpscaleModelID.Peek()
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
		curID := tc.UpscaleModelID.Peek()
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

	renderToolShell(a, selector, func() {
		// Stably mounted model selector so live ComfyUI auto-sync updates never close the dropdown.
		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(func() string { return a.T("label_model") }).Style(
				s.FontSize(12),
				s.TextColor(func() s.Color { return a.Palette().TextMuted }),
			)
			PsSelect(a, SelectOptions{
				Key:     "upscale-model-select",
				ValueFn: tc.UpscaleModelID.Get,
				OptionsFn: func() []SelectOption {
					snap := a.Snapshot.Get()
					if snap == nil {
						return nil
					}
					mOpts := make([]SelectOption, 0, len(snap.UpscaleModels))
					for _, m := range snap.UpscaleModels {
						mOpts = append(mOpts, SelectOption{Value: m.ID, Label: m.Name, Group: m.Provider, ProviderID: m.ProviderID})
					}
					return mOpts
				},
				Searchable:     true,
				ShowGroupPills: true,
				DisabledFn: func() bool {
					snap := a.Snapshot.Get()
					return snap == nil || len(snap.UpscaleModels) == 0
				},
				OnOpen: func() { a.TriggerComfyAutoSyncOnDropdownOpen() },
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

		ui.Dynamic(func() {
			p := a.Palette()
			params := tc.UpscaleParams.Get()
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
							Value:             fmt.Sprintf("%v", params[pr.ID]),
							Options:           opts,
							Searchable:        len(opts) > 12,
							SearchPlaceholder: a.T("placeholder_search"),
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
		})
	}, miniDock, func() {
		ui.Dynamic(func() {
			snap := a.Snapshot.Get()
			if snap == nil {
				return
			}
			curID := tc.UpscaleModelID.Get()
			runningIDs := runningTaskIDsByTab(snap, "upscale")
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
	})
}

func renderLayerDecompTool(a *AppState, tc *ToolsController, selector, miniDock func()) {
	ui.Effect(func() {
		snap := a.Snapshot.Get()
		if snap == nil {
			return
		}
		models := snap.LayerModels
		curID := tc.LayerModelID.Get()
		foundCur := false
		for i := range models {
			if models[i].ID == curID {
				foundCur = true
				break
			}
		}

		initKey := layerModelsKey(models) + "|" + snap.Settings.Language
		needInit := initKey != tc.lastLayerInit || (curID != "" && !foundCur)
		if curID != "" && !foundCur {
			curID = ""
			tc.LayerModelID.Set("")
		}
		if needInit {
			tc.lastLayerInit = initKey
			reqKey := initKey
			var init struct {
				ModelID string `json:"modelId"`
			}
			a.RPC("layerDecomp.getInit", nil, &init, func(err error) {
				if err != nil || reqKey != tc.lastLayerInit {
					return
				}
				nextID := ""
				if init.ModelID != "" {
					curSnap := a.Snapshot.Peek()
					if curSnap != nil {
						for i := range curSnap.LayerModels {
							if curSnap.LayerModels[i].ID == init.ModelID {
								nextID = init.ModelID
								break
							}
						}
					}
				}
				if tc.LayerModelID.Peek() != nextID {
					tc.LayerModelID.Set(nextID)
				}
			})
		}

		curID = tc.LayerModelID.Peek()
		foundCur = false
		for i := range models {
			if models[i].ID == curID {
				foundCur = true
				break
			}
		}
		if !foundCur {
			curID = ""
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
		} else {
			tc.lastLayerPrice = ""
			if tc.LayerPrice.Peek() != nil {
				tc.LayerPrice.Set(nil)
			}
		}
	})

	runLayer := func(retry bool) {
		curID := tc.LayerModelID.Peek()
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

	renderToolShell(a, selector, func() {
		// Stably mounted model selector so live ComfyUI auto-sync updates never close the dropdown.
		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(func() string { return a.T("label_model") }).Style(
				s.FontSize(12),
				s.TextColor(func() s.Color { return a.Palette().TextMuted }),
			)
			PsSelect(a, SelectOptions{
				Key: "layer-model-select",
				ValueFn: func() string {
					cur := tc.LayerModelID.Get()
					snap := a.Snapshot.Get()
					if cur == "" || snap == nil {
						return ""
					}
					for i := range snap.LayerModels {
						if snap.LayerModels[i].ID == cur {
							return cur
						}
					}
					return ""
				},
				OptionsFn: func() []SelectOption {
					snap := a.Snapshot.Get()
					if snap == nil {
						return nil
					}
					mOpts := make([]SelectOption, 0, len(snap.LayerModels))
					for _, m := range snap.LayerModels {
						mOpts = append(mOpts, SelectOption{Value: m.ID, Label: m.Name, Group: m.Provider, ProviderID: m.ProviderID})
					}
					return mOpts
				},
				Searchable:     true,
				ShowGroupPills: true,
				DisabledFn: func() bool {
					snap := a.Snapshot.Get()
					return snap == nil || len(snap.LayerModels) == 0
				},
				OnOpen: func() { a.TriggerComfyAutoSyncOnDropdownOpen() },
				OnChange: func(next string) {
					tc.LayerModelID.Set(next)
					tc.LayerSize.Set("auto")
					a.RPC("layerDecomp.selectModel", map[string]any{"modelId": next}, nil, nil)
				},
			})
		})

		ui.Dynamic(func() {
			p := a.Palette()
			snap := a.Snapshot.Get()
			if snap == nil {
				return
			}
			curID := tc.LayerModelID.Get()
			var model *SerializedLayerModel
			for i := range snap.LayerModels {
				if snap.LayerModels[i].ID == curID {
					cp := snap.LayerModels[i]
					model = &cp
					break
				}
			}
			curSize := tc.LayerSize.Get()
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
		})

		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(func() string { return a.T("layer_decomposition_prompt") }).Style(
				s.FontSize(12),
				s.TextColor(func() s.Color { return a.Palette().TextMuted }),
			)
			RenderPromptEditor(a, PromptEditorConfig{
				Value:         tc.LayerPrompt,
				PlaceholderFn: func() string { return a.T("placeholder_layer_decomposition_prompt") },
				OnSubmit:      func(string) { runLayer(false) },
			})
		})

		ui.Dynamic(func() {
			if msg := tc.LayerMsg.Get(); msg != "" {
				ui.Text(msg).Style(s.FontSize(11), s.TextColor(a.Palette().Success))
			}
		})
	}, miniDock, func() {
		ui.Dynamic(func() {
			snap := a.Snapshot.Get()
			if snap == nil {
				return
			}
			curID := tc.LayerModelID.Get()
			runningIDs := runningTaskIDsByTab(snap, "layer-decomposition")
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
	})
}

func renderGenericTool(a *AppState, tc *ToolsController, active bool, tool *SerializedToolDef, selector, miniDock func()) {
	p := a.PalettePeek()
	if tool == nil {
		renderToolShell(a, selector, nil, miniDock, nil)
		return
	}
	toolDef := *tool
	if toolDef.ID != tc.lastGenericTool {
		tc.lastGenericTool = toolDef.ID
		tc.genericParamsSeq++
		reqSeq := tc.genericParamsSeq
		reqToolID := toolDef.ID
		tc.GenericConfirm.Set(nil)
		tc.GenericParams.Set(map[string]any{})
		clear(tc.genericTextDrafts)
		var saved map[string]any
		a.RPC("tools.getParams", map[string]any{"toolId": reqToolID}, &saved, func(err error) {
			if reqSeq != tc.genericParamsSeq || tc.lastSelectedTool != reqToolID {
				return
			}
			if sel := tc.SelectedToolID.Peek(); sel != "" && sel != reqToolID {
				return
			}
			next := map[string]any{}
			if err == nil && saved != nil {
				next = cloneToolParams(saved)
			}
			tc.GenericParams.Set(next)
			tc.syncGenericTextDrafts(&toolDef, next)
		})
	}

	ui.Effect(func() {
		confirm := tc.GenericConfirm.Get()
		if confirm == nil || confirm.ToolID != toolDef.ID {
			return
		}
		snap := a.Snapshot.Get()
		params := tc.GenericParams.Get()
		if !confirm.matches(currentGenericDocState(snap), genericParamsSig(params)) {
			target := confirm
			a.PostUI(func() {
				if tc.GenericConfirm.Peek() == target {
					tc.GenericConfirm.Set(nil)
				}
			})
		}
	})

	if toolDef.ID == "quick-save" {
		ui.Effect(func() {
			sNow := a.Snapshot.Get()
			if !active || sNow == nil {
				return
			}
			docID := -1
			if sNow.ActiveDocumentID != nil {
				docID = *sNow.ActiveDocumentID
			}
			ak := fmt.Sprintf("%d:%d", docID, sNow.CanvasRevision)
			if ak != tc.lastArtboardKey {
				tc.lastArtboardKey = ak
				var abCtx ArtboardDocumentContext
				a.RPC("canvas.getArtboardContext", nil, &abCtx, func(err error) {
					tc.QuickSaveArtboard.Set(err == nil && abCtx.IsArtboardDocument && len(abCtx.Artboards) > 0)
				})
			}
		})
	}

	patchParam := func(id string, val any) {
		if id == "_confirmed" {
			return
		}
		next := cloneToolParams(tc.GenericParams.Peek())
		next[id] = val
		tc.GenericConfirm.Set(nil)
		tc.GenericParams.Set(next)
		a.RPC("tools.saveParams", map[string]any{"toolId": toolDef.ID, "params": next}, nil, nil)
	}
	runTool := func(override map[string]any, confirmed bool) {
		if tc.GenericRunning.Peek() {
			return
		}
		tc.genericRunSeq++
		runSeq := tc.genericRunSeq
		runToolID := toolDef.ID
		tc.GenericConfirm.Set(nil)
		tc.GenericRunning.Set(true)

		docAtStart := currentGenericDocState(a.Snapshot.Peek())
		paramsSigAtStart := genericParamsSig(tc.GenericParams.Peek())

		var baseParams map[string]any
		if override != nil {
			baseParams = cloneToolParams(override)
		} else {
			baseParams = cloneToolParams(tc.GenericParams.Peek())
		}
		sendParams := cloneToolParams(baseParams)
		if confirmed {
			sendParams["_confirmed"] = true
		}

		var res struct {
			Success *bool  `json:"success"`
			Message string `json:"message"`
			Confirm *struct {
				Message string `json:"message"`
				Label   string `json:"label"`
			} `json:"confirm"`
		}
		a.RPC("tools.run", map[string]any{"toolId": runToolID, "params": sendParams}, &res, func(err error) {
			if runSeq != tc.genericRunSeq || tc.lastSelectedTool != runToolID {
				return
			}
			if sel := tc.SelectedToolID.Peek(); sel != "" && sel != runToolID {
				return
			}
			tc.GenericRunning.Set(false)
			if err == nil && (res.Success == nil || *res.Success) && res.Confirm != nil && strings.TrimSpace(res.Confirm.Message) != "" {
				tc.GenericResult.Set(nil)
				confirm := &GenericToolConfirm{
					ToolID:    runToolID,
					Message:   strings.TrimSpace(res.Confirm.Message),
					Label:     strings.TrimSpace(res.Confirm.Label),
					Params:    baseParams,
					ParamsSig: paramsSigAtStart,
					DocState:  docAtStart,
				}
				if confirm.matches(currentGenericDocState(a.Snapshot.Peek()), genericParamsSig(tc.GenericParams.Peek())) {
					tc.GenericConfirm.Set(confirm)
				}
				return
			}
			tone := "success"
			msg := res.Message
			if err != nil {
				tone = "error"
				msg = err.Error()
			} else if res.Success != nil && !*res.Success {
				tone = "error"
			}
			if strings.TrimSpace(msg) == "" {
				tc.GenericResult.Set(nil)
				return
			}
			if isLongToolResult(msg) {
				tc.GenericResult.Set(&GenericToolResult{
					ToolID:  runToolID,
					Tone:    tone,
					Message: msg,
				})
				return
			}
			tc.GenericResult.Set(nil)
			a.PushToast(tone, msg)
		})
	}
	confirmAndRun := func(confirm *GenericToolConfirm) {
		if confirm == nil || tc.GenericRunning.Peek() {
			return
		}
		if tc.GenericConfirm.Peek() != confirm {
			return
		}
		if !confirm.matches(currentGenericDocState(a.Snapshot.Peek()), genericParamsSig(tc.GenericParams.Peek())) {
			tc.GenericConfirm.Set(nil)
			return
		}
		runTool(confirm.Params, true)
	}

	renderResult := func() {
		renderGenericToolResult(a, tc, toolDef.ID, confirmAndRun)
	}

	showRunButton := !toolDef.Custom && !toolDef.HideRunButton
	hasParams := len(toolDef.Parameters) > 0 || (toolDef.ID == "quick-save" && tc.QuickSaveArtboard.Peek())

	var body func()
	var footer func()

	if hasParams {
		body = func() {
			if toolDef.ID == "quick-save" && tc.QuickSaveArtboard.Peek() {
				ui.Dynamic(func() {
					params := tc.GenericParams.Get()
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
				})
			}

			renderGenericParam := func(d ToolParamDef) {
				switch d.Type {
				case "checkbox":
					ui.Dynamic(func() {
						val := tc.GenericParams.Get()[d.ID]
						if val == nil {
							val = d.Default
						}
						PsCheckbox(a, val == true, d.Label, false, func(v bool) { patchParam(d.ID, v) })
					})
				case "slider":
					ui.Dynamic(func() {
						val := tc.GenericParams.Get()[d.ID]
						if val == nil {
							val = d.Default
						}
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
					})
				case "select":
					opts := d.ParseOptions()
					selOpts := make([]SelectOption, 0, len(opts))
					for _, o := range opts {
						selOpts = append(selOpts, SelectOption{Value: o.Value, Label: o.Label})
					}
					ui.Dynamic(func() {
						val := tc.GenericParams.Get()[d.ID]
						ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
							if d.Label != "" {
								ui.Text(d.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
							}
							PsSelect(a, SelectOptions{
								Value: formatGenericFieldValue(val, d.Default), Options: selOpts,
								OnChange: func(v string) { patchParam(d.ID, v) },
							})
						})
					})
				case "textfield", "number":
					initVal := formatGenericFieldValue(tc.GenericParams.Peek()[d.ID], d.Default)
					sig := tc.genericTextDraft(d.ID, initVal)
					ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
						if d.Label != "" {
							ui.Text(d.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
						}
						PsTextField(a, TextFieldOptions{
							Key:         "generic-field-" + toolDef.ID + "-" + d.ID,
							Value:       sig,
							Placeholder: d.Placeholder,
							OnChange: func(v string) {
								if d.Type == "number" {
									tc.GenericConfirm.Set(nil)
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
					ui.Dynamic(func() {
						val := tc.GenericParams.Get()[d.ID]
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
											cp := cloneToolParams(tc.GenericParams.Peek())
											cp["_actionTarget"] = item
											runTool(cp, false)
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
					})
				}
			}

			ui.DynamicOn(func() string {
				params := tc.GenericParams.Get()
				var b strings.Builder
				for _, def := range toolDef.Parameters {
					if IsToolParamVisible(def, toolDef.Parameters, params) {
						if b.Len() > 0 {
							b.WriteByte('|')
						}
						b.WriteString(def.ID)
					}
				}
				return b.String()
			}, func(_ string) {
				curParams := tc.GenericParams.Peek()
				var visibleDefs []ToolParamDef
				for _, def := range toolDef.Parameters {
					if IsToolParamVisible(def, toolDef.Parameters, curParams) {
						visibleDefs = append(visibleDefs, def)
					}
				}
				if len(visibleDefs) == 0 {
					return
				}
				ui.Column().Style(s.Width(s.Fill), s.Gap(10)).Children(func() {
					for _, def := range visibleDefs {
						renderGenericParam(def)
					}
				})
			})

			renderResult()
		}
		if showRunButton {
			footer = func() {
				ui.Dynamic(func() {
					running := tc.GenericRunning.Get()
					lbl := a.T("btn_run_tool")
					if running {
						lbl = a.T("btn_running")
					}
					PsButton(a, ButtonOptions{
						Label: lbl, Variant: BtnPrimary, FullWidth: true,
						Disabled: running, Loading: running,
						OnClick: func() { runTool(nil, false) },
					})
				})
			}
		}
	} else {
		footer = func() {
			if showRunButton {
				ui.Dynamic(func() {
					running := tc.GenericRunning.Get()
					lbl := a.T("btn_run_tool")
					if running {
						lbl = a.T("btn_running")
					}
					PsButton(a, ButtonOptions{
						Label: lbl, Variant: BtnPrimary, FullWidth: true,
						Disabled: running, Loading: running,
						OnClick: func() { runTool(nil, false) },
					})
				})
			}
			renderResult()
		}
	}

	renderToolShell(a, selector, body, miniDock, footer)
}

func renderGenericToolResult(a *AppState, tc *ToolsController, toolID string, onConfirm func(*GenericToolConfirm)) {
	ui.Dynamic(func() {
		if confirm := tc.GenericConfirm.Get(); confirm != nil && confirm.ToolID == toolID {
			snap := a.Snapshot.Get()
			params := tc.GenericParams.Get()
			if !confirm.matches(currentGenericDocState(snap), genericParamsSig(params)) {
				target := confirm
				a.PostUI(func() {
					if tc.GenericConfirm.Peek() == target {
						tc.GenericConfirm.Set(nil)
					}
				})
				return
			}
			p := a.Palette()
			running := tc.GenericRunning.Get()
			confirmLabel := confirm.Label
			if confirmLabel == "" {
				confirmLabel = a.T("btn_confirm")
			}
			target := confirm

			ui.Column().Style(
				s.Width(s.Fill),
				s.Padding(8, 10),
				s.Gap(8),
				s.Radius(6),
				s.Background(p.Surface),
				s.BorderWidth(1),
				s.BorderColor(p.Border),
			).Children(func() {
				ui.Row().Style(
					s.Width(s.Fill),
					s.Align(s.Start),
					s.Gap(6),
				).Children(func() {
					if svg := a.Icons.Get(IconAlertTriangle); svg != nil {
						ui.Box().Style(s.Padding(2, 0, 0, 0), s.Shrink(0)).Children(func() {
							ui.Icon(svg).Style(s.Width(13), s.Height(13), s.TextColor(p.Warning))
						})
					}
					ui.Text(confirm.Message).Style(
						s.Grow(1),
						s.MinWidth(0),
						s.FontSize(11.5),
						s.LineHeight(1.45),
						s.BreakAll(true),
						s.TextColor(p.Text),
					)
				})
				ui.Row().Style(
					s.Width(s.Fill),
					s.Justify(s.End),
					s.Gap(6),
				).Children(func() {
					PsButton(a, ButtonOptions{
						Key:      "generic-confirm-cancel",
						Label:    a.T("btn_cancel"),
						Small:    true,
						Variant:  BtnSecondary,
						Disabled: running,
						OnClick: func() {
							if tc.GenericConfirm.Peek() == target {
								tc.GenericConfirm.Set(nil)
							}
						},
					})
					PsButton(a, ButtonOptions{
						Key:      "generic-confirm-ok",
						Label:    confirmLabel,
						Small:    true,
						Variant:  BtnPrimary,
						Disabled: running,
						OnClick: func() {
							if onConfirm != nil {
								onConfirm(target)
							}
						},
					})
				})
			})
			return
		}

		res := tc.GenericResult.Get()
		if res == nil || res.ToolID != toolID || strings.TrimSpace(res.Message) == "" {
			return
		}
		copied := ui.NewSignal(false)
		var copySeq uint64
		p := a.Palette()
		isErr := res.Tone == "error"
		bg := p.Surface
		border := p.Border
		icon := IconCheck
		iconCol := p.Success
		textCol := p.Text
		if isErr {
			bg = p.DangerSoft
			border = p.Danger.Alpha(0.45)
			icon = IconAlertTriangle
			iconCol = p.DangerText
			textCol = p.DangerText
		}
		msg := res.Message
		copyTitle := a.T("btn_copy")

		activated := false
		releaseFocus := func() {
			if activated {
				activated = false
				a.OnTextInputFocusChange(false)
			}
		}

		ui.Column().Style(
			s.Width(s.Fill),
			s.Padding(8, 10),
			s.Gap(6),
			s.Radius(6),
			s.Background(bg),
			s.BorderWidth(1),
			s.BorderColor(border),
		).Children(func() {
			ui.Row().Style(
				s.Width(s.Fill),
				s.Align(s.Center),
				s.Justify(s.SpaceBetween),
				s.Gap(6),
			).Children(func() {
				if svg := a.Icons.Get(icon); svg != nil {
					ui.Icon(svg).Style(s.Width(13), s.Height(13), s.TextColor(iconCol), s.Shrink(0))
				}
				ui.Row().Style(s.Align(s.Center), s.Gap(2), s.Shrink(0)).Children(func() {
					ui.Dynamic(func() {
						cIcon := IconCopy
						if copied.Get() {
							cIcon = IconCheck
						}
						PsIconButton(a, cIcon, copyTitle, 20, copied.Get(), func() {
							mygo.Clipboard.WriteText(msg)
							copySeq++
							seq := copySeq
							copied.Set(true)
							go func() {
								time.Sleep(1200 * time.Millisecond)
								a.PostUI(func() {
									if copySeq == seq {
										copied.Set(false)
									}
								})
							}()
						})
					})
					PsIconButton(a, IconX, a.T("btn_close"), 20, false, func() {
						releaseFocus()
						tc.GenericResult.Set(nil)
					})
				})
			})

			txt := ui.Text(msg).Selectable().Style(
				s.Width(s.Fill),
				s.FontSize(11.5),
				s.LineHeight(1.45),
				s.BreakAll(true),
				s.TextColor(textCol),
			)
			txt.OnPointer(func(ev ui.PointerEvent) {
				if ev.Kind == ui.PointerPress {
					if !activated {
						activated = true
						a.OnTextInputFocusChange(true)
					} else {
						a.ActivateTextInput()
					}
				}
			})
			txt.OnFocusLeave(releaseFocus)
		})
	})
}
