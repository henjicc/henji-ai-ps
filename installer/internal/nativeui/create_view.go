package nativeui

import (
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/applog"
)

const (
	createAutoRatio = "same"
)

// RefImageEntry represents one user reference image slot in CreateView.
type RefImageEntry struct {
	ID                 string
	URL                string
	Name               string
	LayerID            *int
	ArtboardID         *int
	ArtboardDocumentID *int
}

// CreateController holds persistent state for the Create tab across tab switches.
type CreateController struct {
	ModelID              *ui.Signal[string]
	Prompt               *ui.Signal[string]
	RefImages            *ui.Signal[[]RefImageEntry]
	IncludeFullCanvasRef *ui.Signal[bool]
	CanvasPreview        *ui.Signal[*ActiveCanvasPreview]
	DetachedSelKey       *ui.Signal[string]
	ManualCanvasAttached *ui.Signal[bool]
	MaskMode             *ui.Signal[string]
	Feather              *ui.Signal[int]
	OutputRatio          *ui.Signal[string]
	DestOverride         *ui.Signal[string]
	Controls             *ui.Signal[CreateControls]
	ControlsModelID      *ui.Signal[string]
	Count                *ui.Signal[int]
	UIState              *ui.Signal[*ResolvedModelUiState]
	AdvancedOpen         *ui.Signal[bool]
	Submitting           *ui.Signal[bool]
	QueuedFlash          *ui.Signal[bool]
	CancelDialogOpen     *ui.Signal[bool]
	PreflightBusy        *ui.Signal[bool]
	PreflightWorkflowID  *ui.Signal[string]
	PreflightBlock       *ui.Signal[*ComfyPreflightResult]
	PreflightOverrides   *ui.Signal[map[string]string]
	Telemetry            *ui.Signal[*ComfySystemTelemetry]

	// Prompt optimization state
	Optimizing    *ui.Signal[bool]
	RevertPrompt  *ui.Signal[string]
	HasRevert     *ui.Signal[bool]
	ActiveOptReq  *ui.Signal[string]
	StreamPreview *ui.Signal[*PromptOptStreamPayload]

	// Layer picker cache for ComfyUI layer controls
	DocLayers *ui.Signal[[]DocumentLayerSummary]

	// Drag reorder state for ReferenceImagesGrid
	DragRefIndex *ui.Signal[int]

	// Internal tracking
	refCounter      atomic.Uint64
	optSeq          atomic.Uint64
	previewSeq      atomic.Uint64
	lastDocID       int
	hasLastDoc      bool
	lastPreviewKey  string
	lastResolveKey  string
	lastAppliedSeq  int
	lastConsumedRef int
	skipInitModel   string
	telemetryActive atomic.Bool
}

// NewCreateController creates a CreateController with Photoshop defaults.
func NewCreateController() *CreateController {
	return &CreateController{
		ModelID:              ui.NewSignal(""),
		Prompt:               ui.NewSignal(""),
		RefImages:            ui.NewSignalFunc[[]RefImageEntry](nil, nil),
		IncludeFullCanvasRef: ui.NewSignal(false),
		CanvasPreview:        ui.NewSignalFunc[*ActiveCanvasPreview](nil, nil),
		DetachedSelKey:       ui.NewSignal(""),
		ManualCanvasAttached: ui.NewSignal(false),
		MaskMode:             ui.NewSignal("auto"),
		Feather:              ui.NewSignal(25),
		OutputRatio:          ui.NewSignal(createAutoRatio),
		DestOverride:         ui.NewSignal(""),
		Controls:             ui.NewSignalFunc(CreateControls{}, nil),
		ControlsModelID:      ui.NewSignal(""),
		Count:                ui.NewSignal(1),
		UIState:              ui.NewSignalFunc[*ResolvedModelUiState](nil, nil),
		AdvancedOpen:         ui.NewSignal(false),
		Submitting:           ui.NewSignal(false),
		QueuedFlash:          ui.NewSignal(false),
		CancelDialogOpen:     ui.NewSignal(false),
		PreflightBusy:        ui.NewSignal(false),
		PreflightWorkflowID:  ui.NewSignal(""),
		PreflightBlock:       ui.NewSignalFunc[*ComfyPreflightResult](nil, nil),
		PreflightOverrides:   ui.NewSignalFunc[map[string]string](nil, nil),
		Telemetry:            ui.NewSignalFunc[*ComfySystemTelemetry](nil, nil),
		Optimizing:           ui.NewSignal(false),
		RevertPrompt:         ui.NewSignal(""),
		HasRevert:            ui.NewSignal(false),
		ActiveOptReq:         ui.NewSignal(""),
		StreamPreview:        ui.NewSignalFunc[*PromptOptStreamPayload](nil, nil),
		DocLayers:            ui.NewSignalFunc[[]DocumentLayerSummary](nil, nil),
		DragRefIndex:         ui.NewSignal(-1),
	}
}

func (cc *CreateController) nextRefID() string {
	return fmt.Sprintf("ref_%d_%d", cc.refCounter.Add(1), time.Now().UnixMilli())
}

func buildSelectionKey(prev *ActiveCanvasPreview) string {
	if prev == nil || !prev.HasSelection || prev.SelectionBounds == nil {
		return ""
	}
	b := prev.SelectionBounds
	return fmt.Sprintf("%d:%.0f,%.0f,%.0f,%.0f", prev.DocumentID, b.Left, b.Top, b.Right, b.Bottom)
}

func deriveCanvasAttached(editEnabled, genEnabled bool, selKey, detachedKey string, manual bool) bool {
	if !editEnabled {
		return false
	}
	if !genEnabled {
		return true
	}
	if selKey != "" {
		return detachedKey != selKey
	}
	return manual
}

type createDerived struct {
	snap                    *HostSnapshot
	models                  []SerializedModelSummary
	curModelID              string
	selectedModel           *SerializedModelSummary
	activeDocID             int
	modelEditEnabled        bool
	modelGenEnabled         bool
	canvasPrev              *ActiveCanvasPreview
	selKey                  string
	hasSelection            bool
	isCanvasAttached        bool
	effectiveIsEdit         bool
	uiState                 *ResolvedModelUiState
	uiMatchesModel          bool
	supportsBatchCount      bool
	countVal                int
	effectiveCount          int
	refAllowed              bool
	maxRefs                 int
	refs                    []RefImageEntry
	hasImageInputs          bool
	canShowFullCanvasToggle bool
	fullCanvasRefActive     bool
	effectiveMaxUserRefs    int
	hasDocument             bool
	outputRatio             string
	isExplicitRatio         bool
	effectiveFollowSel      bool
	effectiveDest           string
	showMaskControls        bool
	indexOffset             int
	isArtboardDoc           bool
	fullCanvasLabel         string
	showTelemetry           bool
	runningCreateIDs        []string
	ratioOptions            []string
	firstRatioLabel         string
}

func computeCreateDerived(a *AppState, cc *CreateController, active bool, track bool) createDerived {
	var snap *HostSnapshot
	if track {
		snap = a.Snapshot.Get()
	} else {
		snap = a.Snapshot.Peek()
	}
	d := createDerived{snap: snap, activeDocID: -1}
	if snap == nil {
		return d
	}

	d.models = snap.VisibleModels
	if track {
		d.curModelID = cc.ModelID.Get()
		d.canvasPrev = cc.CanvasPreview.Get()
		d.uiState = cc.UIState.Get()
		d.countVal = cc.Count.Get()
		d.refs = cc.RefImages.Get()
		d.outputRatio = cc.OutputRatio.Get()
	} else {
		d.curModelID = cc.ModelID.Peek()
		d.canvasPrev = cc.CanvasPreview.Peek()
		d.uiState = cc.UIState.Peek()
		d.countVal = cc.Count.Peek()
		d.refs = cc.RefImages.Peek()
		d.outputRatio = cc.OutputRatio.Peek()
	}
	if d.curModelID == "" && snap.Settings.DefaultModelID != "" {
		d.curModelID = snap.Settings.DefaultModelID
	}
	for i := range d.models {
		if d.models[i].ID == d.curModelID {
			cp := d.models[i]
			d.selectedModel = &cp
			break
		}
	}
	if snap.ActiveDocumentID != nil {
		d.activeDocID = *snap.ActiveDocumentID
	}

	d.modelEditEnabled = d.selectedModel != nil && d.selectedModel.EditEnabled
	d.modelGenEnabled = d.selectedModel != nil && d.selectedModel.GenerateEnabled
	d.selKey = buildSelectionKey(d.canvasPrev)
	d.hasSelection = d.canvasPrev != nil && d.canvasPrev.HasSelection
	var detachedKey string
	var manualAttached bool
	var incFullRef bool
	var destOverride string
	if track {
		detachedKey = cc.DetachedSelKey.Get()
		manualAttached = cc.ManualCanvasAttached.Get()
		incFullRef = cc.IncludeFullCanvasRef.Get()
		destOverride = cc.DestOverride.Get()
	} else {
		detachedKey = cc.DetachedSelKey.Peek()
		manualAttached = cc.ManualCanvasAttached.Peek()
		incFullRef = cc.IncludeFullCanvasRef.Peek()
		destOverride = cc.DestOverride.Peek()
	}
	d.isCanvasAttached = d.selectedModel != nil && deriveCanvasAttached(
		d.modelEditEnabled,
		d.modelGenEnabled,
		d.selKey,
		detachedKey,
		manualAttached,
	)
	d.effectiveIsEdit = d.isCanvasAttached

	d.uiMatchesModel = d.uiState != nil && d.uiState.ModelID == d.curModelID
	d.supportsBatchCount = true
	if d.uiMatchesModel {
		d.supportsBatchCount = d.uiState.SupportsBatchCount
	}
	d.effectiveCount = d.countVal
	if !d.supportsBatchCount {
		d.effectiveCount = 1
	}

	if d.uiMatchesModel {
		d.refAllowed = d.uiState.RefImagesEnabled
		d.maxRefs = d.uiState.MaxRefImages
	} else if d.selectedModel != nil {
		if d.effectiveIsEdit {
			d.refAllowed = d.selectedModel.RefImagesEnabled
			d.maxRefs = d.selectedModel.MaxRefImages
		} else {
			d.refAllowed = d.selectedModel.RefImagesGenerateEnabled
			d.maxRefs = d.selectedModel.MaxRefImagesGenerate
		}
	}
	d.hasImageInputs = d.effectiveIsEdit || (d.refAllowed && len(d.refs) > 0)

	d.canShowFullCanvasToggle = d.canvasPrev != nil && d.canvasPrev.IsPartialSelection && d.isCanvasAttached && d.refAllowed && d.maxRefs >= 1
	d.fullCanvasRefActive = incFullRef && d.canShowFullCanvasToggle && len(d.refs) < d.maxRefs
	if d.refAllowed {
		if d.fullCanvasRefActive {
			d.effectiveMaxUserRefs = max(0, d.maxRefs-1)
		} else {
			d.effectiveMaxUserRefs = d.maxRefs
		}
	}

	if d.uiMatchesModel {
		d.ratioOptions = d.uiState.SupportedRatios
	} else if d.uiState == nil && !d.effectiveIsEdit {
		d.ratioOptions = snap.Settings.RatioPresets
	}
	d.hasDocument = snap.ActiveDocumentID != nil
	d.isExplicitRatio = len(d.ratioOptions) > 0 && d.outputRatio != "" && d.outputRatio != createAutoRatio
	d.effectiveFollowSel = !d.isCanvasAttached && !d.isExplicitRatio && d.hasSelection
	d.effectiveDest = "current"
	if !d.hasDocument {
		d.effectiveDest = "new-document"
	} else if !d.isCanvasAttached && destOverride != "" {
		d.effectiveDest = destOverride
	}
	d.showMaskControls = d.effectiveDest == "current" && d.isCanvasAttached

	d.indexOffset = boolToInt(d.isCanvasAttached)
	d.isArtboardDoc = d.canvasPrev != nil && d.canvasPrev.IsArtboardDocument
	if track {
		d.fullCanvasLabel = a.T("prompt_ref_canvas_full")
		if d.canvasPrev != nil && d.canvasPrev.ActiveArtboardName != "" {
			d.fullCanvasLabel = d.canvasPrev.ActiveArtboardName
		} else if d.isArtboardDoc {
			d.fullCanvasLabel = a.T("prompt_ref_artboard_full")
		}
	} else {
		d.fullCanvasLabel = "当前画布"
		if d.canvasPrev != nil && d.canvasPrev.ActiveArtboardName != "" {
			d.fullCanvasLabel = d.canvasPrev.ActiveArtboardName
		}
	}

	hasRunningComfy := false
	for _, tk := range snap.Tasks {
		if tk.Status == "running" {
			if strings.HasPrefix(tk.ModelID, "comfyui:") {
				hasRunningComfy = true
			}
			if tk.TabType == "create" {
				d.runningCreateIDs = append(d.runningCreateIDs, tk.TaskID)
			}
		}
	}
	d.showTelemetry = active && snap.Settings.ShowComfyTelemetry && snap.Settings.ComfyConfig.Enabled &&
		(strings.HasPrefix(d.curModelID, "comfyui:") || hasRunningComfy)

	if track {
		d.firstRatioLabel = a.T("option_ratio_same")
		if !d.isCanvasAttached && d.hasSelection {
			d.firstRatioLabel = a.T("btn_follow_selection")
		}
	}
	return d
}

// RenderCreateView mounts the complete Create tab with full feature parity to CreateView.tsx.
func RenderCreateView(a *AppState, cc *CreateController, active bool, miniDock func()) {
	// Side-effect 1: sync default model, maskMode & active document switches.
	ui.Effect(func() {
		snap := a.Snapshot.Get()
		if snap == nil {
			return
		}
		models := snap.VisibleModels
		curModelID := cc.ModelID.Get()
		foundCur := false
		for i := range models {
			if models[i].ID == curModelID {
				foundCur = true
				break
			}
		}
		if !foundCur {
			nextID := snap.Settings.DefaultModelID
			if nextID == "" && len(models) > 0 {
				nextID = models[0].ID
			}
			if curModelID != nextID {
				cc.ModelID.Set(nextID)
			}
		}
		if cc.MaskMode.Peek() == "" && snap.Settings.MaskMode != "" {
			cc.MaskMode.Set(snap.Settings.MaskMode)
		}
		activeDocID := -1
		if snap.ActiveDocumentID != nil {
			activeDocID = *snap.ActiveDocumentID
		}
		if !cc.hasLastDoc || cc.lastDocID != activeDocID {
			cc.hasLastDoc = true
			cc.lastDocID = activeDocID
			if cc.DestOverride.Peek() != "new-document" {
				cc.DestOverride.Set("")
			}
			cc.DetachedSelKey.Set("")
			cc.ManualCanvasAttached.Set(false)
			if activeDocID < 0 {
				cc.CanvasPreview.Set(nil)
			}
		}
	})

	// Side-effect 2: consume pending "Apply task parameters" payload from Task Center.
	ui.Effect(func() {
		apply := a.PendingApplyTask.Get()
		if apply == nil || apply.TabType != "create" || apply.Seq == cc.lastAppliedSeq {
			return
		}
		cc.lastAppliedSeq = apply.Seq
		if apply.ModelID != cc.ModelID.Peek() {
			cc.skipInitModel = apply.ModelID
		}
		cc.ModelID.Set(apply.ModelID)
		cc.Prompt.Set(apply.Prompt)
		cc.Controls.Set(apply.Controls)
		cc.ControlsModelID.Set(apply.ModelID)
		if apply.FollowSelection != nil && *apply.FollowSelection {
			cc.OutputRatio.Set(createAutoRatio)
		} else if strings.TrimSpace(apply.OutputAspectRatio) != "" {
			cc.OutputRatio.Set(strings.TrimSpace(apply.OutputAspectRatio))
		} else {
			cc.OutputRatio.Set(createAutoRatio)
		}
		cc.DestOverride.Set(apply.OutputDestination)
		if apply.AttachCanvas {
			cc.DetachedSelKey.Set("")
			cc.ManualCanvasAttached.Set(true)
		} else {
			cc.ManualCanvasAttached.Set(false)
			if sk := buildSelectionKey(cc.CanvasPreview.Peek()); sk != "" {
				cc.DetachedSelKey.Set(sk)
			}
		}
		if apply.IncludeFullCanvasRef != nil {
			cc.IncludeFullCanvasRef.Set(*apply.IncludeFullCanvasRef)
		}
		if apply.MaskMode != "" {
			cc.MaskMode.Set(apply.MaskMode)
		}
		if apply.Feather != nil {
			cc.Feather.Set(*apply.Feather)
		}
		if len(apply.ReferenceImages) > 0 {
			nextRefs := make([]RefImageEntry, 0, len(apply.ReferenceImages))
			for _, ri := range apply.ReferenceImages {
				nextRefs = append(nextRefs, RefImageEntry{
					ID:                 cc.nextRefID(),
					URL:                ri.URL,
					Name:               ri.Name,
					LayerID:            ri.LayerID,
					ArtboardID:         ri.ArtboardID,
					ArtboardDocumentID: ri.ArtboardDocumentID,
				})
			}
			cc.RefImages.Set(nextRefs)
		}
		a.PendingApplyTask.Set(nil)
	})

	// Side-effect 3: consume live prompt-opt stream updates.
	ui.Effect(func() {
		sp := a.PromptOptStream.Get()
		if sp != nil && sp.RequestID == cc.ActiveOptReq.Peek() {
			cc.StreamPreview.Set(sp)
		}
	})

	// Side-effect 4: consume pending "Use as reference" & OS dropped files.
	ui.Effect(func() {
		pending := a.PendingRefImage.Get()
		_ = cc.UIState.Get()
		if pending != nil && pending.Seq != cc.lastConsumedRef {
			d := computeCreateDerived(a, cc, active, false)
			if d.uiMatchesModel {
				cc.lastConsumedRef = pending.Seq
				if strings.Contains(strings.ToLower(pending.URL), ".svg") || strings.HasPrefix(strings.ToLower(pending.URL), "data:image/svg+xml") {
					a.PushToast("error", a.T("toast_svg_ref_not_supported"))
				} else if !d.refAllowed || d.maxRefs <= 0 {
					a.PushToast("error", a.T("toast_ref_not_supported"))
				} else if len(d.refs) >= d.effectiveMaxUserRefs {
					a.PushToast("error", a.T("ref_limit_reached", "max", strconv.Itoa(d.maxRefs)))
				} else {
					next := append(append([]RefImageEntry(nil), d.refs...), RefImageEntry{
						ID:   cc.nextRefID(),
						URL:  pending.URL,
						Name: pending.Name,
					})
					cc.RefImages.Set(next)
					a.PushToast("success", a.T("toast_ref_added_from_task"))
				}
				a.PendingRefImage.Set(nil)
			}
		}

		if active {
			if dropped := a.DroppedFiles.Get(); len(dropped) > 0 {
				a.DroppedFiles.Set(nil)
				d := computeCreateDerived(a, cc, active, false)
				go func(paths []string, curCount, maxAllow, totalMax int) {
					if totalMax <= 0 {
						a.PushToast("error", a.T("toast_ref_not_supported"))
						return
					}
					rem := maxAllow - curCount
					if rem <= 0 {
						a.PushToast("error", a.T("ref_limit_reached", "max", strconv.Itoa(totalMax)))
						return
					}
					var added []RefImageEntry
					for _, fp := range paths {
						if len(added) >= rem {
							break
						}
						if strings.HasSuffix(strings.ToLower(fp), ".svg") {
							a.PushToast("error", a.T("toast_svg_ref_not_supported"))
							continue
						}
						dataURL, name, err := LoadLocalImageFileAsRefDataURL(fp, 2048)
						if err == nil && dataURL != "" {
							added = append(added, RefImageEntry{ID: cc.nextRefID(), URL: dataURL, Name: name})
						}
					}
					if len(added) > 0 {
						a.PostUI(func() {
							latest := append(append([]RefImageEntry(nil), cc.RefImages.Peek()...), added...)
							if len(latest) > maxAllow {
								latest = latest[:maxAllow]
							}
							cc.RefImages.Set(latest)
							a.PushToast("success", a.T("toast_ref_added", "count", strconv.Itoa(len(added))))
						})
					}
				}(dropped, len(d.refs), d.effectiveMaxUserRefs, d.maxRefs)
			}
		}
	})

	// Side-effect 5: initControls, resolveUiState, canvas.getPreview & ComfyUI telemetry polling.
	ui.Effect(func() {
		d := computeCreateDerived(a, cc, active, true)
		if d.snap == nil {
			return
		}
		controlsVal := cc.Controls.Get()
		ctrlModelID := cc.ControlsModelID.Get()

		if d.curModelID != "" && ctrlModelID != d.curModelID {
			targetModel := d.curModelID
			if cc.skipInitModel == targetModel {
				cc.skipInitModel = ""
				cc.ControlsModelID.Set(targetModel)
			} else {
				cc.PreflightBlock.Set(nil)
				cc.OutputRatio.Set(createAutoRatio)
				cc.DestOverride.Set("")
				cc.ControlsModelID.Set(targetModel)
				var initCtrl CreateControls
				a.RPC("models.initControls", map[string]any{
					"modelId":        targetModel,
					"isEditMode":     d.effectiveIsEdit,
					"hasImageInputs": d.hasImageInputs,
				}, &initCtrl, func(err error) {
					if cc.ModelID.Peek() != targetModel {
						return
					}
					if err == nil {
						cc.Controls.Set(initCtrl)
					} else {
						cc.Controls.Set(CreateControls{})
					}
					cc.lastResolveKey = ""
				})
			}
		}

		if d.curModelID != "" && cc.ControlsModelID.Peek() == d.curModelID {
			ctrlBytes, _ := json.Marshal(controlsVal)
			resolveKey := fmt.Sprintf("%s|%s|%v|%v|%d|%d|%s|%v|%s|%d",
				d.curModelID, string(ctrlBytes), d.effectiveIsEdit, d.hasImageInputs,
				len(d.refs)+boolToInt(d.fullCanvasRefActive), d.countVal,
				d.snap.Settings.Language, d.snap.Settings.ShowPriceEstimate,
				strings.Join(d.snap.Settings.RatioPresets, ","),
				d.snap.ComfyCatalogRevision,
			)
			if resolveKey != cc.lastResolveKey {
				cc.lastResolveKey = resolveKey
				refCount := len(d.refs) + boolToInt(d.fullCanvasRefActive)
				targetModel := d.curModelID
				var resolved ResolvedModelUiState
				a.RPC("models.resolveUiState", map[string]any{
					"modelId":        targetModel,
					"controls":       controlsVal,
					"isEditMode":     d.effectiveIsEdit,
					"hasImageInputs": d.hasImageInputs,
					"refImageCount":  refCount,
					"count":          d.countVal,
				}, &resolved, func(err error) {
					if err == nil && resolved.ModelID == cc.ModelID.Peek() {
						cp := resolved
						cc.UIState.Set(&cp)
					}
				})
			}
		}

		needCanvasThumb := d.modelEditEnabled
		needFullThumb := d.isCanvasAttached && cc.IncludeFullCanvasRef.Peek()
		if active && d.activeDocID >= 0 {
			prevKey := fmt.Sprintf("%d:%d:%d:%d", d.activeDocID, d.snap.CanvasRevision, boolToInt(needCanvasThumb), boolToInt(needFullThumb))
			if prevKey != cc.lastPreviewKey {
				cc.lastPreviewKey = prevKey
				seq := cc.previewSeq.Add(1)
				args := map[string]any{"maxEdge": 64}
				if needCanvasThumb {
					args = map[string]any{"includeFullCanvasPreview": needFullThumb}
				}
				var preview ActiveCanvasPreview
				a.RPC("canvas.getPreview", args, &preview, func(err error) {
					if err == nil && seq == cc.previewSeq.Load() && preview.DocumentID > 0 {
						cp := preview
						cc.CanvasPreview.Set(&cp)
					}
				})
			}
		}

		if d.showTelemetry && !cc.telemetryActive.Swap(true) {
			go pollComfyTelemetryLoop(a, cc, func() bool {
				return cc.telemetryActive.Load()
			})
		} else if !d.showTelemetry && cc.telemetryActive.Swap(false) {
			cc.Telemetry.Set(nil)
		}
	})

	// Shared live action closures (always compute fresh state from Peek)
	patchControls := func(mutate func(*CreateControls)) {
		next := cc.Controls.Peek()
		mutate(&next)
		cc.Controls.Set(next)
	}

	attachCanvas := func() {
		d := computeCreateDerived(a, cc, active, false)
		if d.selKey != "" {
			cc.DetachedSelKey.Set("")
		} else {
			cc.ManualCanvasAttached.Set(true)
		}
	}
	detachCanvas := func() {
		d := computeCreateDerived(a, cc, active, false)
		if d.selKey != "" {
			cc.DetachedSelKey.Set(d.selKey)
		}
		cc.ManualCanvasAttached.Set(false)
	}

	buildPromptReferences := func() []PromptMentionItem {
		d := computeCreateDerived(a, cc, active, true)
		if !d.modelEditEnabled && !d.refAllowed {
			return nil
		}
		var out []PromptMentionItem
		if d.modelEditEnabled && d.isCanvasAttached {
			meta := d.fullCanvasLabel
			if d.hasSelection {
				meta = a.T("prompt_ref_canvas_meta")
			}
			thumb := ""
			if d.canvasPrev != nil {
				thumb = d.canvasPrev.ThumbnailSrc
			}
			lbl := a.T("prompt_ref_image", "index", "1")
			out = append(out, PromptMentionItem{
				ID:           "__canvas__",
				Kind:         MentionRef,
				Label:        lbl,
				DisplayTitle: "@" + lbl,
				Meta:         meta,
				ThumbnailSrc: thumb,
			})
		}
		if d.refAllowed {
			for i, item := range d.refs {
				lbl := a.T("prompt_ref_image", "index", strconv.Itoa(i+1+d.indexOffset))
				out = append(out, PromptMentionItem{
					ID:           item.ID,
					Kind:         MentionRef,
					Label:        lbl,
					DisplayTitle: "@" + lbl,
					Meta:         item.Name,
					ThumbnailSrc: item.URL,
				})
			}
			if d.fullCanvasRefActive {
				lbl := a.T("prompt_ref_image", "index", strconv.Itoa(len(d.refs)+1+d.indexOffset))
				thumb := ""
				if d.canvasPrev != nil {
					thumb = d.canvasPrev.FullCanvasThumbnailSrc
				}
				out = append(out, PromptMentionItem{
					ID:           "__full_canvas__",
					Kind:         MentionRef,
					Label:        lbl,
					DisplayTitle: "@" + lbl,
					Meta:         a.T("label_full_canvas_ref"),
					ThumbnailSrc: thumb,
				})
			}
		}
		return out
	}

	dispatchCreateRun := func() {
		d := computeCreateDerived(a, cc, active, false)
		if d.curModelID == "" {
			return
		}
		cc.Submitting.Set(true)
		curRefs := cc.RefImages.Peek()
		refURLs := make([]string, 0, len(curRefs))
		refMeta := make([]TaskReferenceImageMeta, 0, len(curRefs))
		artboardRefs := make([]map[string]any, 0)
		if d.refAllowed {
			for i, img := range curRefs {
				refURLs = append(refURLs, img.URL)
				refMeta = append(refMeta, TaskReferenceImageMeta{
					Name:               img.Name,
					LayerID:            img.LayerID,
					ArtboardID:         img.ArtboardID,
					ArtboardDocumentID: img.ArtboardDocumentID,
				})
				if img.ArtboardID != nil {
					slot := map[string]any{"index": i, "artboardId": *img.ArtboardID}
					if img.ArtboardDocumentID != nil {
						slot["artboardDocumentId"] = *img.ArtboardDocumentID
					}
					artboardRefs = append(artboardRefs, slot)
				}
			}
		}
		maskArg := "none"
		featherArg := 0
		if d.showMaskControls {
			maskArg = cc.MaskMode.Peek()
			featherArg = cc.Feather.Peek()
		}
		payload := map[string]any{
			"modelId":              d.curModelID,
			"prompt":               cc.Prompt.Peek(),
			"attachCanvas":         d.effectiveIsEdit,
			"referenceImages":      refURLs,
			"controls":             cc.Controls.Peek(),
			"count":                d.effectiveCount,
			"maskMode":             maskArg,
			"feather":              featherArg,
			"followSelection":      d.effectiveFollowSel,
			"includeFullCanvasRef": d.effectiveIsEdit && d.fullCanvasRefActive,
			"outputDestination":    d.effectiveDest,
		}
		if len(refMeta) > 0 {
			payload["referenceImageMeta"] = refMeta
		}
		if len(artboardRefs) > 0 {
			payload["artboardRefs"] = artboardRefs
		}
		if d.isExplicitRatio {
			payload["outputAspectRatio"] = d.outputRatio
		}

		var res struct {
			TaskID string `json:"taskId"`
		}
		a.RPC("create.run", payload, &res, func(err error) {
			cc.Submitting.Set(false)
			if err != nil {
				a.PushToast("error", err.Error())
				return
			}
			if res.TaskID != "" {
				cc.QueuedFlash.Set(true)
				go func() {
					time.Sleep(750 * time.Millisecond)
					a.PostUI(func() { cc.QueuedFlash.Set(false) })
				}()
			}
		})
	}

	preflightModelParams := func() map[string]any {
		merged := map[string]any{}
		if uis := cc.UIState.Peek(); uis != nil {
			for k, v := range uis.NormalizedModelParams {
				merged[k] = v
			}
		}
		for k, v := range cc.Controls.Peek().ModelParams {
			merged[k] = v
		}
		return merged
	}

	handleGenerate := func() {
		d := computeCreateDerived(a, cc, active, false)
		applog.Info("ui", "handleGenerate clicked model=%q preflightBusy=%v submitting=%v", d.curModelID, cc.PreflightBusy.Peek(), cc.Submitting.Peek())
		if d.curModelID == "" || cc.PreflightBusy.Peek() || cc.Submitting.Peek() {
			return
		}
		if strings.HasPrefix(d.curModelID, "comfyui:") {
			wfID := strings.TrimPrefix(d.curModelID, "comfyui:")
			cc.PreflightBusy.Set(true)
			var pre ComfyPreflightResult
			preflightArgs := map[string]any{"workflowId": wfID}
			if mp := preflightModelParams(); len(mp) > 0 {
				preflightArgs["modelParams"] = mp
			}
			a.RPC("comfy.preflight", preflightArgs, &pre, func(err error) {
				cc.PreflightBusy.Set(false)
				if err != nil {
					a.PushToast("error", err.Error())
					return
				}
				if !pre.OK {
					cp := pre
					cc.PreflightWorkflowID.Set(wfID)
					cc.PreflightBlock.Set(&cp)
					cc.PreflightOverrides.Set(initPreflightOverrides(&cp))
					return
				}
				cc.PreflightBlock.Set(nil)
				dispatchCreateRun()
			})
			return
		}
		dispatchCreateRun()
	}

	cancelOptimize := func() {
		cc.optSeq.Add(1)
		reqID := cc.ActiveOptReq.Peek()
		cc.ActiveOptReq.Set("")
		cc.Optimizing.Set(false)
		cc.StreamPreview.Set(nil)
		if reqID != "" {
			a.RPC("promptOpt.cancel", map[string]any{"requestId": reqID}, nil, nil)
		}
	}
	startOptimize := func(rawPrompt string) {
		d := computeCreateDerived(a, cc, active, false)
		if d.snap == nil {
			return
		}
		if !d.snap.Settings.PromptOptimization.Ready {
			a.ShowPromptOptSetup.Set(true)
			return
		}
		trimmed := strings.TrimSpace(rawPrompt)
		if trimmed == "" {
			a.PushToast("info", a.T("prompt_opt_empty_prompt"))
			return
		}
		seq := cc.optSeq.Add(1)
		reqID := fmt.Sprintf("po_%d_%d", time.Now().UnixMilli(), seq)
		cc.ActiveOptReq.Set(reqID)
		cc.Optimizing.Set(true)
		cc.StreamPreview.Set(&PromptOptStreamPayload{RequestID: reqID, Phase: "started"})

		refItems := buildPromptReferences()
		refLabels := make([]string, 0, len(refItems))
		for _, r := range refItems {
			refLabels = append(refLabels, "@"+r.Label)
		}
		args := map[string]any{
			"requestId":          reqID,
			"modelId":            d.curModelID,
			"prompt":             trimmed,
			"isEditMode":         d.effectiveIsEdit,
			"controls":           cc.Controls.Peek(),
			"referenceLabels":    refLabels,
			"hasCanvasSelection": d.isCanvasAttached && d.hasSelection,
		}
		if d.fullCanvasRefActive {
			args["includeFullCanvasRef"] = true
		}
		if d.snap.Settings.PromptOptimization.Config.IncludeVisualContext && d.refAllowed && len(d.refs) > 0 {
			limit := 4
			if d.effectiveIsEdit {
				limit = 3
				if d.fullCanvasRefActive {
					limit = 2
				}
			}
			urls := make([]string, 0, min(limit, len(d.refs)))
			for i := 0; i < len(d.refs) && i < limit; i++ {
				urls = append(urls, d.refs[i].URL)
			}
			args["referenceImages"] = urls
		}

		var res OptimizePromptResult
		a.RPC("promptOpt.optimize", args, &res, func(err error) {
			if cc.optSeq.Load() != seq {
				return
			}
			cc.ActiveOptReq.Set("")
			cc.Optimizing.Set(false)
			cc.StreamPreview.Set(nil)
			if err != nil {
				a.PushToast("error", err.Error())
				return
			}
			if !res.OK {
				if res.Code == "cancelled" {
					return
				}
				if res.Code == "not_configured" || res.Code == "missing_api_key" || res.Code == "missing_base_url" || res.Code == "missing_model" {
					a.ShowPromptOptSetup.Set(true)
					return
				}
				msg := res.Message
				if msg == "" {
					msg = a.T("prompt_opt_failed")
				}
				a.PushToast("error", msg)
				return
			}
			cc.RevertPrompt.Set(rawPrompt)
			cc.HasRevert.Set(true)
			cc.Prompt.Set(res.OptimizedPrompt)
		})
	}

	// Layout: Scrollable body + Telemetry strip + MiniDock + Sticky Footer
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
		// Scrollable form body with silky 120Hz smooth wheel scrolling
		bodyScroll := ui.ScrollView().Style(
			s.Width(s.Fill),
			s.Grow(1),
			s.MinHeight(0),
			s.Padding(10, 12),
			s.Gap(10),
		)
		AttachSmoothScroll(bodyScroll, "create-body", reduce)
		bodyScroll.Children(func() {
			// A. Model selector (stably mounted so live ComfyUI auto-sync updates never close the dropdown)
			ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				ui.Text(func() string { return a.T("label_model") }).Style(
					s.FontSize(12),
					s.TextColor(func() s.Color { return a.Palette().TextMuted }),
				)
				PsSelect(a, SelectOptions{
					Key: "create-model-select",
					ValueFn: func() string {
						cur := cc.ModelID.Get()
						if cur == "" {
							if snap := a.Snapshot.Get(); snap != nil {
								return snap.Settings.DefaultModelID
							}
						}
						return cur
					},
					OptionsFn: func() []SelectOption {
						snap := a.Snapshot.Get()
						if snap == nil {
							return nil
						}
						modelOpts := make([]SelectOption, 0, len(snap.VisibleModels))
						for _, m := range snap.VisibleModels {
							modelOpts = append(modelOpts, SelectOption{
								Value:      m.ID,
								Label:      m.Name,
								Group:      m.Provider,
								ProviderID: m.ProviderID,
							})
						}
						return modelOpts
					},
					Searchable:          true,
					SearchPlaceholderFn: func() string { return a.T("placeholder_search_model") },
					ShowGroupPills:      true,
					OnOpen:              func() { a.TriggerComfyAutoSyncOnDropdownOpen() },
					OnChange: func(next string) {
						cancelOptimize()
						cc.HasRevert.Set(false)
						cc.ModelID.Set(next)
					},
				})
				ui.Dynamic(func() {
					snap := a.Snapshot.Get()
					if snap != nil && len(snap.VisibleModels) == 0 {
						ui.Text(a.T("info_no_available_models")).Style(s.FontSize(11), s.TextColor(a.Palette().TextSubtle))
					}
				})
			})

			// B. Reference Images Grid (reactive)
			ui.Dynamic(func() {
				d := computeCreateDerived(a, cc, active, true)
				if d.snap == nil {
					return
				}

				if d.selectedModel != nil && (d.modelEditEnabled || d.refAllowed) {
					renderReferenceImagesGrid(a, cc, refGridParams{
						modelEditEnabled:        d.modelEditEnabled,
						modelGenEnabled:         d.modelGenEnabled,
						refAllowed:              d.refAllowed,
						maxRefs:                 d.maxRefs,
						effectiveMaxUserRefs:    d.effectiveMaxUserRefs,
						indexOffset:             d.indexOffset,
						isCanvasAttached:        d.isCanvasAttached,
						hasSelection:            d.hasSelection,
						isArtboardDoc:           d.isArtboardDoc,
						fullCanvasLabel:         d.fullCanvasLabel,
						canShowFullCanvasToggle: d.canShowFullCanvasToggle,
						fullCanvasRefActive:     d.fullCanvasRefActive,
						canvasPrev:              d.canvasPrev,
						onAttachCanvas:          attachCanvas,
						onDetachCanvas:          detachCanvas,
					})
				}
			})

			// C. Prompt Editor (stably mounted so typing & Windows IME never lose focus)
			ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				ui.Text(func() string {
					if st := cc.UIState.Get(); st != nil && st.PromptOptional {
						return a.T("label_prompt_optional")
					}
					return a.T("label_prompt")
				}).Style(s.FontSize(12), s.TextColor(func() s.Color { return a.Palette().TextMuted }))
				RenderPromptEditor(a, PromptEditorConfig{
					Value: cc.Prompt,
					PlaceholderFn: func() string {
						if st := cc.UIState.Get(); st != nil && st.PromptOptional {
							return a.T("placeholder_prompt_optional")
						}
						return a.T("placeholder_prompt")
					},
					MentionsEnabled: func() bool {
						d := computeCreateDerived(a, cc, active, false)
						return d.modelEditEnabled || d.refAllowed
					},
					References: buildPromptReferences,
					AttachAction: func() *PromptMentionItem {
						d := computeCreateDerived(a, cc, active, true)
						if d.snap == nil || !d.modelEditEnabled || d.isCanvasAttached || d.snap.ActiveDocumentID == nil {
							return nil
						}
						title := d.fullCanvasLabel
						if d.hasSelection {
							title = a.T("prompt_ref_canvas_meta")
						}
						thumb := ""
						if d.canvasPrev != nil {
							thumb = d.canvasPrev.ThumbnailSrc
						}
						return &PromptMentionItem{
							ID:             "__attach_canvas__",
							Kind:           MentionRef,
							DisplayTitle:   title,
							Meta:           "@" + a.T("prompt_ref_image", "index", "1"),
							ThumbnailSrc:   thumb,
							IsAttachAction: true,
						}
					},
					CanImportLayers: func() bool {
						d := computeCreateDerived(a, cc, active, false)
						return d.refAllowed && len(cc.RefImages.Peek()) < d.effectiveMaxUserRefs
					},
					LayersCacheKey: func() string {
						d := computeCreateDerived(a, cc, active, false)
						rev := 0
						if d.snap != nil {
							rev = d.snap.CanvasRevision
						}
						return fmt.Sprintf("%d:%d", d.activeDocID, rev)
					},
					OnAttachCanvas: func() string {
						attachCanvas()
						return a.T("prompt_ref_image", "index", "1")
					},
					OnSelectLayer: func(layer DocumentLayerSummary, done func(string)) {
						d := computeCreateDerived(a, cc, active, false)
						cur := cc.RefImages.Peek()
						for i, item := range cur {
							if layer.IsArtboard && item.ArtboardID != nil && *item.ArtboardID == layer.ID {
								done(a.T("prompt_ref_image", "index", strconv.Itoa(i+1+d.indexOffset)))
								return
							}
							if !layer.IsArtboard && item.ArtboardID == nil && item.LayerID != nil && *item.LayerID == layer.ID {
								done(a.T("prompt_ref_image", "index", strconv.Itoa(i+1+d.indexOffset)))
								return
							}
						}
						if len(cur) >= d.effectiveMaxUserRefs {
							a.PushToast("error", a.T("ref_limit_reached", "max", strconv.Itoa(d.maxRefs)))
							done("")
							return
						}
						if layer.IsArtboard {
							var res struct {
								URL string `json:"url"`
							}
							a.RPC("refImages.exportArtboardById", map[string]any{"artboardId": layer.ID}, &res, func(err error) {
								if err != nil || res.URL == "" {
									done("")
									return
								}
								abID := layer.ID
								var docPtr *int
								if d.snap != nil && d.snap.ActiveDocumentID != nil {
									doc := *d.snap.ActiveDocumentID
									docPtr = &doc
								}
								next := append(append([]RefImageEntry(nil), cc.RefImages.Peek()...), RefImageEntry{
									ID:                 cc.nextRefID(),
									URL:                res.URL,
									Name:               layer.Name,
									ArtboardID:         &abID,
									ArtboardDocumentID: docPtr,
								})
								cc.RefImages.Set(next)
								done(a.T("prompt_ref_image", "index", strconv.Itoa(len(next)+d.indexOffset)))
							})
							return
						}
						var res struct {
							URL string `json:"url"`
						}
						a.RPC("refImages.exportLayerById", map[string]any{"layerId": layer.ID}, &res, func(err error) {
							if err != nil || res.URL == "" {
								done("")
								return
							}
							lyID := layer.ID
							next := append(append([]RefImageEntry(nil), cc.RefImages.Peek()...), RefImageEntry{
								ID:      cc.nextRefID(),
								URL:     res.URL,
								Name:    layer.Name,
								LayerID: &lyID,
							})
							cc.RefImages.Set(next)
							done(a.T("prompt_ref_image", "index", strconv.Itoa(len(next)+d.indexOffset)))
						})
					},
					OnUserEdit: func() {
						if cc.HasRevert.Peek() {
							cc.HasRevert.Set(false)
						}
					},
					OnSubmit: func(string) {
						handleGenerate()
					},
					OnOptimize:       startOptimize,
					OnCancelOptimize: cancelOptimize,
					RevertPrompt:     cc.RevertPrompt,
					HasRevert:        cc.HasRevert,
					Optimizing:       cc.Optimizing.Get,
					StreamPreview:    cc.StreamPreview.Get,
				})
			})

			// D..H. Dynamic Model Controls, Mask, Batch Count, Output Destination & ComfyUI Preflight
			ui.Dynamic(func() {
				d := computeCreateDerived(a, cc, active, true)
				if d.snap == nil {
					return
				}
				p := a.Palette()
				controlsVal := cc.Controls.Get()

				renderRatioField := func() {
					if len(d.ratioOptions) == 0 {
						return
					}
					opts := make([]SelectOption, 0, len(d.ratioOptions)+1)
					opts = append(opts, SelectOption{Value: createAutoRatio, Label: d.firstRatioLabel})
					for _, r := range d.ratioOptions {
						opts = append(opts, SelectOption{Value: r, Label: r})
					}
					ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
						ui.Text(a.T("label_output_ratio")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
						PsSelect(a, SelectOptions{
							Value:   d.outputRatio,
							Options: opts,
							OnChange: func(next string) {
								cc.OutputRatio.Set(next)
							},
						})
					})
				}

				var ratioFn func()
				if len(d.ratioOptions) > 0 {
					ratioFn = renderRatioField
				}
				if d.uiMatchesModel {
					renderModelControls(a, cc, d.uiState, controlsVal, patchControls, ratioFn)
				} else if ratioFn != nil {
					ratioFn()
				}

				if d.showMaskControls {
					ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
						ui.Text(a.T("label_mask_mode")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
						PsRadioButtons(a, []RadioOption{
							{Value: "auto", Label: a.T("label_create_auto_mask"), Tooltip: a.T("tooltip_create_auto_mask")},
							{Value: "selection", Label: a.T("label_create_result_mask")},
							{Value: "hidden", Label: a.T("label_create_hidden_mask")},
							{Value: "none", Label: a.T("label_no_mask")},
						}, cc.MaskMode.Get(), false, func(next string) {
							cc.MaskMode.Set(next)
							a.RPC("settings.setMaskMode", map[string]any{"mode": next}, nil, nil)
						})
					})
					curMask := cc.MaskMode.Get()
					if curMask == "selection" || curMask == "auto" {
						PsSliderField(a, a.T("label_feather"), float64(cc.Feather.Get()), 0, 100, 1, "px", false, func(v float64) {
							cc.Feather.Set(int(math.Round(v)))
						})
					}
				}

				if d.supportsBatchCount {
					PsSliderField(a, a.T("label_batch_count"), float64(d.countVal), 1, 6, 1, "", false, func(v float64) {
						cc.Count.Set(max(1, min(6, int(math.Round(v)))))
					})
				}

				if !d.isCanvasAttached {
					curLabel := a.T("dest_current_canvas")
					if d.isArtboardDoc {
						curLabel = a.T("dest_current_artboard")
					}
					ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
						ui.Text(a.T("label_output_destination")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
						PsRadioButtons(a, []RadioOption{
							{Value: "current", Label: curLabel},
							{Value: "new-artboard", Label: a.T("dest_new_artboard")},
							{Value: "new-document", Label: a.T("dest_new_document")},
						}, d.effectiveDest, !d.hasDocument, func(next string) {
							if d.hasDocument {
								cc.DestOverride.Set(next)
							}
						})
					})
				}

				if pre := cc.PreflightBlock.Get(); pre != nil {
					renderComfyPreflightCard(a, cc.PreflightWorkflowID.Get(), pre, cc.PreflightOverrides, cc.PreflightBusy.Get(), a.T("comfy_preflight_apply_retry"), func(overrides map[string]string) {
						wfID := cc.PreflightWorkflowID.Peek()
						if wfID == "" {
							return
						}
						cc.PreflightBusy.Set(true)
						a.RPC("comfy.saveModelOverrides", map[string]any{
							"workflowId": wfID,
							"overrides":  overrides,
						}, nil, func(err error) {
							if err != nil {
								cc.PreflightBusy.Set(false)
								a.PushToast("error", err.Error())
								return
							}
							var recheck ComfyPreflightResult
							recheckArgs := map[string]any{"workflowId": wfID}
							if mp := preflightModelParams(); len(mp) > 0 {
								recheckArgs["modelParams"] = mp
							}
							a.RPC("comfy.preflight", recheckArgs, &recheck, func(err2 error) {
								cc.PreflightBusy.Set(false)
								if err2 != nil {
									a.PushToast("error", err2.Error())
									return
								}
								if !recheck.OK {
									cp := recheck
									cc.PreflightBlock.Set(&cp)
									cc.PreflightOverrides.Set(initPreflightOverrides(&cp))
									return
								}
								cc.PreflightBlock.Set(nil)
								dispatchCreateRun()
							})
						})
					}, func() {
						cc.PreflightBlock.Set(nil)
					})
				}
			})
		})

		// ComfyUI Hardware Telemetry Strip (GPU / VRAM / RAM)
		ui.Dynamic(func() {
			d := computeCreateDerived(a, cc, active, true)
			if d.showTelemetry {
				if tel := cc.Telemetry.Get(); tel != nil {
					renderComfyTelemetryStrip(a, tel)
				}
			}
		})

		// Task MiniDock (pinned right above footer)
		if miniDock != nil {
			miniDock()
		}

		// Sticky Footer with Generate button + price pill + right-click cancel running tasks
		ui.Dynamic(func() {
			d := computeCreateDerived(a, cc, active, true)
			if d.snap == nil {
				return
			}
			p := a.Palette()
			ui.Row().Style(
				s.Width(s.Fill),
				s.Padding(8, 12, 10, 12),
				s.BorderWidth(1, 0, 0, 0),
				s.BorderColor(p.Divider),
				s.Background(p.Bg),
				s.Shrink(0),
			).Children(func() {
				btnLabel := a.T("btn_generate")
				btnIcon := IconName("")
				if cc.QueuedFlash.Get() {
					btnLabel = a.T("btn_task_queued")
					btnIcon = IconCheck
				} else if d.uiState != nil && d.uiState.PriceEstimate != nil && d.uiState.PriceEstimate.Text != "" {
					btnLabel = btnLabel + "  " + d.uiState.PriceEstimate.Text
				}
				tip := ""
				if len(d.runningCreateIDs) > 0 {
					tip = a.T("tooltip_btn_right_click_cancel")
				}
				PsButton(a, ButtonOptions{
					Key:       "create-generate-btn",
					Label:     btnLabel,
					Icon:      btnIcon,
					Variant:   BtnPrimary,
					FullWidth: true,
					Loading:   cc.PreflightBusy.Get() || cc.Submitting.Get(),
					Disabled:  d.curModelID == "" || cc.PreflightBusy.Get() || cc.Submitting.Get(),
					Title:     tip,
					OnClick:   handleGenerate,
					OnContextClick: func() {
						if len(d.runningCreateIDs) > 0 {
							cc.CancelDialogOpen.Set(true)
						}
					},
				})
			})
		})
	})

	// Right-click Cancel Running Tasks Confirm Modal
	ui.Dynamic(func() {
		if !cc.CancelDialogOpen.Get() {
			return
		}
		d := computeCreateDerived(a, cc, active, true)
		if len(d.runningCreateIDs) == 0 {
			return
		}
		p := a.Palette()
		PsModalBackdrop(a, func() { cc.CancelDialogOpen.Set(false) }, func() {
			ui.Text(a.T("dialog_cancel_tasks_title")).Style(s.FontSize(13), s.FontWeight(s.Semibold), s.TextColor(p.Text))
			msg := a.T("dialog_cancel_tasks_single")
			if len(d.runningCreateIDs) > 1 {
				msg = a.T("dialog_cancel_tasks_multi", "count", strconv.Itoa(len(d.runningCreateIDs)))
			}
			ui.Text(msg).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			ui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Gap(6)).Children(func() {
				PsButton(a, ButtonOptions{
					Label:   a.T("btn_keep_running"),
					Small:   true,
					Variant: BtnSecondary,
					OnClick: func() { cc.CancelDialogOpen.Set(false) },
				})
				PsButton(a, ButtonOptions{
					Label:   a.T("btn_confirm_cancel_tasks"),
					Small:   true,
					Variant: BtnDanger,
					OnClick: func() {
						ids := append([]string(nil), d.runningCreateIDs...)
						cc.CancelDialogOpen.Set(false)
						a.RPC("tasks.cancelMany", map[string]any{"taskIds": ids}, nil, nil)
					},
				})
			})
		})
	})
}

type refGridParams struct {
	modelEditEnabled        bool
	modelGenEnabled         bool
	refAllowed              bool
	maxRefs                 int
	effectiveMaxUserRefs    int
	indexOffset             int
	isCanvasAttached        bool
	hasSelection            bool
	isArtboardDoc           bool
	fullCanvasLabel         string
	canShowFullCanvasToggle bool
	fullCanvasRefActive     bool
	canvasPrev              *ActiveCanvasPreview
	onAttachCanvas          func()
	onDetachCanvas          func()
}

func renderReferenceImagesGrid(a *AppState, cc *CreateController, gp refGridParams) {
	p := a.Palette()
	refs := cc.RefImages.Get()
	reservedTrailing := boolToInt(gp.fullCanvasRefActive)
	totalRefs := len(refs) + reservedTrailing
	overLimit := gp.maxRefs > 0 && totalRefs > gp.maxRefs
	canAdd := gp.refAllowed && len(refs) < gp.effectiveMaxUserRefs

	// Helper to open Lightbox with all reference slots (including HD canvas preview upgrade).
	openRefLightbox := func(targetIdx int) {
		var items []LightboxItem
		if gp.isCanvasAttached && gp.canvasPrev != nil && gp.canvasPrev.ThumbnailSrc != "" {
			items = append(items, LightboxItem{
				ThumbURL: gp.canvasPrev.ThumbnailSrc,
				FullURL:  gp.canvasPrev.ThumbnailSrc,
				Alt:      a.T("prompt_ref_image", "index", "1"),
			})
		}
		for i, img := range refs {
			items = append(items, LightboxItem{
				ThumbURL: img.URL,
				FullURL:  img.URL,
				Alt:      a.T("prompt_ref_image", "index", strconv.Itoa(i+1+gp.indexOffset)),
			})
		}
		if gp.fullCanvasRefActive && gp.canvasPrev != nil && gp.canvasPrev.FullCanvasThumbnailSrc != "" {
			items = append(items, LightboxItem{
				ThumbURL: gp.canvasPrev.FullCanvasThumbnailSrc,
				FullURL:  gp.canvasPrev.FullCanvasThumbnailSrc,
				Alt:      a.T("label_full_canvas_ref"),
			})
		}
		if len(items) == 0 {
			return
		}
		a.OpenLightbox(items, targetIdx)
		// Async HD upgrade when previewing Slot 1 canvas/selection or trailing full canvas.
		if gp.isCanvasAttached && targetIdx == 0 {
			var hd ActiveCanvasPreview
			a.RPC("canvas.getPreview", map[string]any{"maxEdge": 1400}, &hd, func(err error) {
				if err == nil && hd.ThumbnailSrc != "" {
					if lb := a.Lightbox.Peek(); lb != nil && len(lb.Items) > 0 && lb.Items[0].ThumbURL == gp.canvasPrev.ThumbnailSrc {
						cp := *lb
						cp.Items = append([]LightboxItem(nil), lb.Items...)
						cp.Items[0].FullURL = hd.ThumbnailSrc
						a.Lightbox.Set(&cp)
					}
				}
			})
		}
	}

	const tileSize = float32(58)

	ui.Column().Style(s.Width(s.Fill), s.Gap(5)).Children(func() {
		// Header row: label + count + Full Canvas Ref toggle + Paste clipboard icon
		ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6)).Children(func() {
			lbl := a.T("label_ref_images")
			if gp.maxRefs > 0 && totalRefs > 0 {
				lbl = fmt.Sprintf("%s (%d/%d)", lbl, totalRefs, gp.maxRefs)
			}
			lblCol := p.TextMuted
			if overLimit {
				lblCol = p.DangerText
			}
			ui.Text(lbl).Style(s.FontSize(12), s.TextColor(lblCol))

			ui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
				if gp.canShowFullCanvasToggle {
					PsCheckbox(a, cc.IncludeFullCanvasRef.Get(), a.T("label_full_canvas_ref"), false, func(next bool) {
						if next && len(cc.RefImages.Peek()) >= gp.maxRefs {
							a.PushToast("error", a.T("ref_full_canvas_no_slot", "max", strconv.Itoa(gp.maxRefs)))
							return
						}
						cc.IncludeFullCanvasRef.Set(next)
					})
				}
				if canAdd {
					PsIconButton(a, IconClipboard, "粘贴剪贴板图片", 20, false, func() {
						go func(maxAllow, totalMax int) {
							items, err := ReadClipboardImages(2048)
							if err != nil || len(items) == 0 {
								a.PushToast("info", "剪贴板中暂无图片")
								return
							}
							a.PostUI(func() {
								cur := cc.RefImages.Peek()
								rem := maxAllow - len(cur)
								if rem <= 0 {
									a.PushToast("error", a.T("ref_limit_reached", "max", strconv.Itoa(totalMax)))
									return
								}
								next := append([]RefImageEntry(nil), cur...)
								added := 0
								for _, ci := range items {
									if added >= rem {
										break
									}
									next = append(next, RefImageEntry{ID: cc.nextRefID(), URL: ci.DataURL, Name: ci.Name})
									added++
								}
								cc.RefImages.Set(next)
								a.PushToast("success", a.T("toast_ref_added", "count", strconv.Itoa(added)))
							})
						}(gp.effectiveMaxUserRefs, gp.maxRefs)
					})
				}
			})
		})

		if overLimit {
			ui.Text(a.T("error_too_many_ref_images", "count", strconv.Itoa(totalRefs), "max", strconv.Itoa(gp.maxRefs))).
				Style(s.FontSize(11), s.TextColor(p.DangerText))
		}

		// Wrapping tile grid
		ui.Row().Style(s.Width(s.Fill), s.Wrap(true), s.Gap(6)).Children(func() {
			galleryIdx := 0

			// 1. Detached leading canvas attach action OR Attached Slot 1 tile
			if !gp.isCanvasAttached && gp.modelEditEnabled {
				shortLbl := a.T("ref_btn_canvas_short")
				if gp.hasSelection {
					shortLbl = a.T("ref_btn_selection_short")
				} else if gp.isArtboardDoc {
					shortLbl = a.T("ref_btn_artboard_short")
				}
				tile := ui.Column().Key("ref-attach-canvas").Style(
					s.Width(tileSize),
					s.Height(tileSize),
					s.Radius(5),
					s.Background(p.Surface),
					s.BorderWidth(1),
					s.BorderColor(p.InputBorder),
					s.Align(s.Center),
					s.Justify(s.Center),
					s.Gap(3),
					s.Cursor(s.CursorPointer),
					s.Hover(s.Background(s.Palette.SurfaceHover), s.BorderColor(s.Palette.BorderStrong)),
				)
				tile.OnClick(gp.onAttachCanvas)
				tile.Children(func() {
					if svg := a.Icons.Get(IconPlus); svg != nil {
						ui.Icon(svg).Style(s.Width(14), s.Height(14), s.TextColor(p.TextMuted))
					}
					ui.Text(shortLbl).Style(s.FontSize(10), s.TextColor(p.TextMuted), s.SingleLine(true))
				})
			} else if gp.isCanvasAttached {
				thisIdx := galleryIdx
				if gp.canvasPrev != nil && gp.canvasPrev.ThumbnailSrc != "" {
					galleryIdx++
				}
				slot := ui.Box().Key("ref-slot-canvas").Style(
					s.Width(tileSize),
					s.Height(tileSize),
					s.Radius(5),
					s.Overflow(s.Clip),
					s.Background(p.Surface),
					s.BorderWidth(1),
					s.BorderColor(p.Accent.Alpha(0.7)),
					s.Cursor(s.CursorPointer),
				)
				slot.OnClick(func() {
					if gp.canvasPrev != nil && gp.canvasPrev.ThumbnailSrc != "" {
						openRefLightbox(thisIdx)
					}
				})
				slot.Children(func() {
					if gp.canvasPrev != nil && gp.canvasPrev.ThumbnailSrc != "" {
						PsImageThumb(a, gp.canvasPrev.ThumbnailSrc, 160, tileSize, tileSize, ui.Cover)
					} else {
						ui.Box().Style(s.Width(tileSize), s.Height(tileSize), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
							if svg := a.Icons.Get(IconCrop); svg != nil {
								ui.Icon(svg).Style(s.Width(16), s.Height(16), s.TextColor(p.TextSubtle))
							}
						})
					}
					// Index badge "1"
					ui.Box().Style(
						s.Position(s.Absolute), s.Left(3), s.Bottom(3),
						s.Padding(0, 4), s.Radius(3), s.Background(s.RGBA(0, 0, 0, 0.72)),
					).PassThrough(true).Children(func() {
						ui.Text("1").Style(s.FontSize(10), s.FontWeight(s.Semibold), s.TextColor(p.OnAccent))
					})
					if gp.modelGenEnabled {
						rm := ui.ButtonBase().Style(
							s.Position(s.Absolute), s.Top(2), s.Right(2),
							s.Width(16), s.Height(16), s.Radius(8),
							s.Background(s.RGBA(0, 0, 0, 0.72)),
							s.Align(s.Center), s.Justify(s.Center), s.Cursor(s.CursorPointer),
						)
						rm.Children(func() {
							if svg := a.Icons.Get(IconX); svg != nil {
								ui.Icon(svg).Style(s.Width(10), s.Height(10), s.TextColor(p.OnAccent))
							}
						})
						rm.OnClick(gp.onDetachCanvas)
					}
				})
			}

			// 2. Reorderable user reference image tiles (pointer drag-swap inside grid!)
			if gp.refAllowed {
				for i, img := range refs {
					idx := i
					item := img
					thisGalIdx := galleryIdx
					galleryIdx++
					dispNum := idx + 1 + gp.indexOffset

					isDragged := cc.DragRefIndex.Get() == idx
					borderCol := p.InputBorder
					if isDragged {
						borderCol = p.Accent
					}
					tile := ui.Box().Key(item.ID).Style(
						s.Width(tileSize),
						s.Height(tileSize),
						s.Radius(5),
						s.Overflow(s.Clip),
						s.Background(p.Surface),
						s.BorderWidth(1),
						s.BorderColor(borderCol),
						s.Cursor(s.CursorPointer),
					)
					tile.OnPointer(func(ev ui.PointerEvent) {
						switch ev.Kind {
						case ui.PointerPress:
							if ev.Button == 0 {
								cc.DragRefIndex.Set(idx)
							}
						case ui.PointerRelease, ui.PointerCancel:
							cc.DragRefIndex.Set(-1)
						}
					})
					tile.OnHover(func(in bool) {
						if !in {
							return
						}
						from := cc.DragRefIndex.Peek()
						if from >= 0 && from != idx {
							cur := append([]RefImageEntry(nil), cc.RefImages.Peek()...)
							if from < len(cur) && idx < len(cur) {
								moved := cur[from]
								cur = append(cur[:from], cur[from+1:]...)
								cur = append(cur[:idx], append([]RefImageEntry{moved}, cur[idx:]...)...)
								cc.RefImages.Set(cur)
								cc.DragRefIndex.Set(idx)
							}
						}
					})
					tile.OnClick(func() {
						cc.DragRefIndex.Set(-1)
						openRefLightbox(thisGalIdx)
					})
					tile.Children(func() {
						PsImageThumb(a, item.URL, 160, tileSize, tileSize, ui.Cover)
						if len(refs) > 1 || gp.indexOffset > 0 {
							ui.Box().Style(
								s.Position(s.Absolute), s.Left(3), s.Bottom(3),
								s.Padding(0, 4), s.Radius(3), s.Background(s.RGBA(0, 0, 0, 0.72)),
							).PassThrough(true).Children(func() {
								ui.Text(strconv.Itoa(dispNum)).Style(s.FontSize(10), s.FontWeight(s.Semibold), s.TextColor(p.OnAccent))
							})
						}
						rm := ui.ButtonBase().Style(
							s.Position(s.Absolute), s.Top(2), s.Right(2),
							s.Width(16), s.Height(16), s.Radius(8),
							s.Background(s.RGBA(0, 0, 0, 0.72)),
							s.Align(s.Center), s.Justify(s.Center), s.Cursor(s.CursorPointer),
						)
						rm.Children(func() {
							if svg := a.Icons.Get(IconX); svg != nil {
								ui.Icon(svg).Style(s.Width(10), s.Height(10), s.TextColor(p.OnAccent))
							}
						})
						rm.OnClick(func() {
							cur := cc.RefImages.Peek()
							next := make([]RefImageEntry, 0, len(cur))
							for _, r := range cur {
								if r.ID != item.ID {
									next = append(next, r)
								}
							}
							cc.RefImages.Set(next)
						})
					})
				}
			}

			// 3. Trailing fixed Full-Canvas Red-Box Reference tile
			if gp.fullCanvasRefActive {
				thisGalIdx := galleryIdx
				galleryIdx++
				badge := strconv.Itoa(len(refs) + 2)
				slot := ui.Box().Key("ref-slot-full-canvas").Style(
					s.Width(tileSize),
					s.Height(tileSize),
					s.Radius(5),
					s.Overflow(s.Clip),
					s.Background(p.Surface),
					s.BorderWidth(1),
					s.BorderColor(p.Warning.Alpha(0.75)),
					s.Cursor(s.CursorPointer),
				)
				slot.OnClick(func() {
					if gp.canvasPrev != nil && gp.canvasPrev.FullCanvasThumbnailSrc != "" {
						openRefLightbox(thisGalIdx)
					}
				})
				slot.Children(func() {
					if gp.canvasPrev != nil && gp.canvasPrev.FullCanvasThumbnailSrc != "" {
						PsImageThumb(a, gp.canvasPrev.FullCanvasThumbnailSrc, 160, tileSize, tileSize, ui.Cover)
					}
					ui.Box().Style(
						s.Position(s.Absolute), s.Left(3), s.Bottom(3),
						s.Padding(0, 4), s.Radius(3), s.Background(s.RGBA(0, 0, 0, 0.72)),
					).PassThrough(true).Children(func() {
						ui.Text(badge).Style(s.FontSize(10), s.FontWeight(s.Semibold), s.TextColor(p.OnAccent))
					})
				})
			}

			// 4. "+ 参考图" add button
			if canAdd {
				addBtn := ui.Column().Key("ref-add-files").Style(
					s.Width(tileSize),
					s.Height(tileSize),
					s.Radius(5),
					s.Background(p.Surface),
					s.BorderWidth(1),
					s.BorderColor(p.InputBorder),
					s.Align(s.Center),
					s.Justify(s.Center),
					s.Gap(3),
					s.Cursor(s.CursorPointer),
					s.Hover(s.Background(s.Palette.SurfaceHover), s.BorderColor(s.Palette.BorderStrong)),
				)
				addBtn.Tooltip(a.T("ref_add_from_files"))
				addBtn.OnClick(func() {
					rem := max(0, gp.effectiveMaxUserRefs-len(cc.RefImages.Peek()))
					if rem <= 0 {
						a.PushToast("error", a.T("ref_limit_reached", "max", strconv.Itoa(gp.maxRefs)))
						return
					}
					var added []string
					a.RPC("refImages.pickFiles", map[string]any{"remaining": rem}, &added, func(err error) {
						if err != nil {
							a.PushToast("error", err.Error())
							return
						}
						if len(added) > 0 {
							next := append([]RefImageEntry(nil), cc.RefImages.Peek()...)
							for _, u := range added {
								next = append(next, RefImageEntry{ID: cc.nextRefID(), URL: u})
							}
							if len(next) > gp.effectiveMaxUserRefs {
								next = next[:gp.effectiveMaxUserRefs]
							}
							cc.RefImages.Set(next)
						}
					})
				})
				addBtn.Children(func() {
					if svg := a.Icons.Get(IconPlus); svg != nil {
						ui.Icon(svg).Style(s.Width(14), s.Height(14), s.TextColor(p.TextMuted))
					}
					ui.Text(a.T("ref_btn_add_short")).Style(s.FontSize(10), s.TextColor(p.TextMuted), s.SingleLine(true))
				})
			}
		})
	})
}

func renderModelControls(
	a *AppState,
	cc *CreateController,
	uiState *ResolvedModelUiState,
	controls CreateControls,
	patchControls func(func(*CreateControls)),
	renderRatioField func(),
) {
	p := a.Palette()
	caps := uiState.Capabilities

	patchParam := func(id string, val any) {
		patchControls(func(c *CreateControls) {
			nextMap := map[string]any{}
			for k, v := range uiState.NormalizedModelParams {
				nextMap[k] = v
			}
			nextMap[id] = val
			c.ModelParams = nextMap
		})
	}

	renderDynamicList := func(list []ResolvedUiControl) {
		for _, item := range list {
			ctrl := item
			switch ctrl.Type {
			case "slider":
				minV, maxV, stepV := 0.0, 100.0, 1.0
				if ctrl.Min != nil {
					minV = *ctrl.Min
				}
				if ctrl.Max != nil {
					maxV = *ctrl.Max
				}
				if ctrl.Step != nil && *ctrl.Step > 0 {
					stepV = *ctrl.Step
				}
				PsSliderField(a, ctrl.Label, toFloat64(ctrl.Value), minV, maxV, stepV, "", ctrl.Disabled, func(v float64) {
					patchParam(ctrl.ID, v)
				})
			case "picker":
				opts := make([]SelectOption, 0, len(ctrl.Options))
				notFoundLabel := a.T("comfy_lora_not_found")
				for _, o := range ctrl.Options {
					badge := ""
					tip := o.Tooltip
					if o.Missing {
						badge = notFoundLabel
						if tip == "" {
							tip = o.Value
						}
					}
					opts = append(opts, SelectOption{Value: o.Value, Label: o.Label, Tooltip: tip, Badge: badge})
				}
				valStr := fmt.Sprintf("%v", ctrl.Value)
				if len(opts) == 0 && valStr != "" {
					opts = append(opts, SelectOption{Value: valStr, Label: valStr})
				}
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Text(ctrl.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					PsSelect(a, SelectOptions{
						Value:             valStr,
						Options:           opts,
						Searchable:        len(opts) > 12,
						SearchPlaceholder: a.T("placeholder_search"),
						Disabled:          ctrl.Disabled,
						OnChange:          func(v string) { patchParam(ctrl.ID, v) },
					})
				})
			case "lora_stack":
				renderLoraStackControl(a, ctrl, patchParam)
			case "segments":
				opts := make([]RadioOption, 0, len(ctrl.Options))
				for _, o := range ctrl.Options {
					opts = append(opts, RadioOption{Value: o.Value, Label: o.Label, Tooltip: o.Tooltip})
				}
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Text(ctrl.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					PsRadioButtons(a, opts, fmt.Sprintf("%v", ctrl.Value), ctrl.Disabled, func(v string) {
						patchParam(ctrl.ID, v)
					})
				})
			case "toggle":
				on := ctrl.Value == true
				ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
					ui.Text(ctrl.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					PsSwitch(a, on, ctrl.Disabled, func(next bool) { patchParam(ctrl.ID, next) })
				})
			case "textfield":
				valSig := ui.NewSignal(fmt.Sprintf("%v", ctrl.Value))
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Text(ctrl.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					PsTextField(a, TextFieldOptions{
						Value: valSig,
						OnChange: func(v string) { patchParam(ctrl.ID, v) },
					})
				})
			case "number":
				valSig := ui.NewSignal(formatSliderNum(toFloat64(ctrl.Value), 0.01))
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Text(ctrl.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					PsTextField(a, TextFieldOptions{
						Value: valSig,
						OnChange: func(txt string) {
							if n, err := strconv.ParseFloat(strings.TrimSpace(txt), 64); err == nil {
								if ctrl.Min != nil && n < *ctrl.Min {
									n = *ctrl.Min
								}
								if ctrl.Max != nil && n > *ctrl.Max {
									n = *ctrl.Max
								}
								patchParam(ctrl.ID, n)
							}
						},
					})
				})
			case "layer":
				valStr := fmt.Sprintf("%v", ctrl.Value)
				layers := cc.DocLayers.Get()
				refreshLayers := func() {
					var list []DocumentLayerSummary
					a.RPC("models.listDocumentLayers", nil, &list, func(err error) {
						if err == nil {
							cc.DocLayers.Set(list)
						}
					})
				}
				if len(layers) == 0 {
					refreshLayers()
				}
				opts := make([]SelectOption, 0, len(layers)+1)
				opts = append(opts, SelectOption{Value: "", Label: a.T("comfy_layer_auto_none")})
				for _, ly := range layers {
					indent := strings.Repeat("  ", min(ly.Depth, 4))
					name := ly.Name
					if name == "" {
						name = fmt.Sprintf("#%d", ly.ID)
					}
					opts = append(opts, SelectOption{Value: strconv.Itoa(ly.ID), Label: indent + name})
				}
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Text(ctrl.Label).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(4)).Children(func() {
						ui.Box().Style(s.Grow(1), s.MinWidth(0)).Children(func() {
							PsSelect(a, SelectOptions{
								Value:    valStr,
								Options:  opts,
								Disabled: ctrl.Disabled,
								OnChange: func(v string) { patchParam(ctrl.ID, v) },
							})
						})
						PsIconButton(a, IconRefresh, a.T("comfy_btn_refresh_layers"), 26, false, refreshLayers)
					})
				})
			}
			if ctrl.Disabled && ctrl.DisabledHint != "" {
				ui.Text(ctrl.DisabledHint).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
			}
		}
	}

	// Primary dynamic controls
	renderDynamicList(uiState.PrimaryControls)

	// Quality binary toggle (2K/4K or Medium/High)
	if caps.Quality {
		cur := "basic"
		if controls.QualityHigh != nil && *controls.QualityHigh {
			cur = "high"
		}
		l1, l2 := "2K", "4K"
		if caps.QualityUI {
			l1 = a.T("option_quality_medium")
			l2 = a.T("option_quality_high")
		}
		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(a.T("label_quality")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			PsRadioButtons(a, []RadioOption{
				{Value: "basic", Label: l1},
				{Value: "high", Label: l2},
			}, cur, false, func(v string) {
				b := v == "high"
				patchControls(func(c *CreateControls) { c.QualityHigh = &b })
			})
		})
	}

	// Quality dropdown + Ratio pair
	if uiState.ShowQualitySelect {
		qVal := controls.QualitySelect
		if qVal == "" {
			qVal = "auto"
		}
		qOpts := make([]SelectOption, 0, len(uiState.QualityOptions))
		for _, q := range uiState.QualityOptions {
			qOpts = append(qOpts, SelectOption{Value: q, Label: a.T("option_quality_" + q)})
		}
		renderQualityCol := func() {
			ui.Column().Style(s.Grow(1), s.MinWidth(0), s.Gap(4)).Children(func() {
				ui.Text(a.T("label_quality")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
				PsSelect(a, SelectOptions{
					Value:   qVal,
					Options: qOpts,
					OnChange: func(v string) {
						patchControls(func(c *CreateControls) { c.QualitySelect = v })
					},
				})
			})
		}
		if renderRatioField != nil {
			ui.Row().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
				renderQualityCol()
				ui.Box().Style(s.Grow(1), s.MinWidth(0)).Children(renderRatioField)
			})
		} else {
			ui.Row().Style(s.Width(s.Fill)).Children(renderQualityCol)
		}
	}

	// Resolution tier segmented buttons (always primary when supported)
	if caps.Resolution && len(uiState.ResolutionOptions) > 0 {
		resOpts := make([]RadioOption, 0, len(uiState.ResolutionOptions))
		for _, r := range uiState.ResolutionOptions {
			lbl := r
			if r == "auto" {
				lbl = a.T("option_background_auto")
			}
			resOpts = append(resOpts, RadioOption{Value: r, Label: lbl})
		}
		ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
			ui.Text(a.T("label_resolution")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			PsRadioButtons(a, resOpts, uiState.EffectiveResolution, false, func(v string) {
				patchControls(func(c *CreateControls) { c.Resolution = v })
			})
		})
	}

	// Collapsible Advanced Options
	showChannel := len(uiState.Channels) > 1 && uiState.ActiveChannelID != ""
	hasAdvanced := showChannel || caps.AutoSize || caps.OptimizePrompt || caps.GoogleSearch ||
		caps.NegativePrompt || caps.Steps || caps.MaxSizeInput || len(uiState.AdvancedControls) > 0
	if hasAdvanced {
		isOpen := cc.AdvancedOpen.Get()
		hdr := ui.Row().Style(
			s.Width(s.Fill),
			s.Height(24),
			s.Align(s.Center),
			s.Justify(s.SpaceBetween),
			s.Cursor(s.CursorPointer),
		)
		hdr.OnClick(func() { cc.AdvancedOpen.Set(!cc.AdvancedOpen.Peek()) })
		hdr.Children(func() {
			ui.Text(a.T("label_advanced")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			ic := IconChevronRight
			if isOpen {
				ic = IconChevronDown
			}
			if svg := a.Icons.Get(ic); svg != nil {
				ui.Icon(svg).Style(s.Width(13), s.Height(13), s.TextColor(p.TextSubtle))
			}
		})

		if isOpen {
			ui.Column().Style(s.Width(s.Fill), s.Gap(8), s.Padding(4, 0, 2, 0)).Children(func() {
				if showChannel {
					chOpts := make([]SelectOption, 0, len(uiState.Channels))
					for _, ch := range uiState.Channels {
						chOpts = append(chOpts, SelectOption{Value: ch.ID, Label: ch.Label, Tooltip: ch.Tooltip})
					}
					ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
						ui.Text(a.T("label_channel")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
						PsSelect(a, SelectOptions{
							Value:   uiState.ActiveChannelID,
							Options: chOpts,
							OnChange: func(v string) {
								patchControls(func(c *CreateControls) { c.Channel = v })
							},
						})
					})
				}

				renderDynamicList(uiState.AdvancedControls)

				if caps.AutoSize {
					curAuto := ""
					if controls.AutoSizeMode != nil {
						curAuto = *controls.AutoSizeMode
					}
					ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
						ui.Text(a.T("label_auto_size")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
						PsRadioButtons(a, []RadioOption{
							{Value: "", Label: a.T("option_off")},
							{Value: "2K", Label: "2K"},
							{Value: "4K", Label: "4K"},
						}, curAuto, false, func(v string) {
							patchControls(func(c *CreateControls) {
								if v == "" {
									c.AutoSizeMode = nil
								} else {
									cp := v
									c.AutoSizeMode = &cp
								}
							})
						})
					})
				}

				if caps.OptimizePrompt {
					on := controls.OptimizePrompt == "auto"
					ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						ui.Text(a.T("label_optimize_prompt")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
						PsSwitch(a, on, false, func(next bool) {
							patchControls(func(c *CreateControls) {
								if next {
									c.OptimizePrompt = "auto"
								} else {
									c.OptimizePrompt = "disabled"
								}
							})
						})
					})
				}

				if caps.GoogleSearch {
					on := controls.GoogleSearch != nil && *controls.GoogleSearch
					ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						ui.Text(a.T("label_google_search")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
						PsSwitch(a, on, false, func(next bool) {
							b := next
							patchControls(func(c *CreateControls) { c.GoogleSearch = &b })
						})
					})
				}

				if caps.NegativePrompt {
					negSig := ui.NewSignal(controls.NegativePrompt)
					ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
						ui.Text(a.T("label_negative_prompt")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
						PsTextField(a, TextFieldOptions{
							Value:       negSig,
							Placeholder: a.T("placeholder_negative_prompt"),
							OnChange: func(v string) {
								patchControls(func(c *CreateControls) { c.NegativePrompt = v })
							},
						})
					})
				}

				if caps.Steps {
					lim := uiState.ParamLimits["steps"]
					minV, maxV, defV := 1.0, 100.0, 30.0
					if lim.Min > 0 {
						minV = lim.Min
					}
					if lim.Max > 0 {
						maxV = lim.Max
					}
					if lim.Default > 0 {
						defV = lim.Default
					}
					cur := defV
					if controls.Steps != nil {
						cur = float64(*controls.Steps)
					}
					PsSliderField(a, a.T("label_steps"), cur, minV, maxV, 1, "", false, func(v float64) {
						iv := int(math.Round(v))
						patchControls(func(c *CreateControls) { c.Steps = &iv })
					})
				}

				if caps.MaxSizeInput {
					lim := uiState.ParamLimits["maxSize"]
					minV, maxV, defV := 64.0, 4096.0, 2048.0
					if lim.Min > 0 {
						minV = lim.Min
					}
					if lim.Max > 0 {
						maxV = lim.Max
					}
					if lim.Default > 0 {
						defV = lim.Default
					}
					cur := defV
					if controls.MaxSize != nil {
						cur = float64(*controls.MaxSize)
					}
					PsSliderField(a, a.T("label_max_size"), cur, minV, maxV, 64, "px", false, func(v float64) {
						iv := int(math.Round(v))
						patchControls(func(c *CreateControls) { c.MaxSize = &iv })
					})
				}
			})
		}
	}

	if !uiState.ShowQualitySelect && renderRatioField != nil {
		renderRatioField()
	}
}

func comfyOverrideKey(classType, field, requested string) string {
	return classType + "::" + field + "::" + requested
}

func initPreflightOverrides(pre *ComfyPreflightResult) map[string]string {
	out := map[string]string{}
	if pre == nil {
		return out
	}
	for _, m := range pre.MissingModels {
		if len(m.AvailableOptions) > 0 {
			out[comfyOverrideKey(m.ClassType, m.Field, m.Requested)] = m.AvailableOptions[0]
		}
	}
	return out
}

func buildComfyWorkflowOpenURL(baseURL, workflowID string) (string, bool) {
	raw := strings.TrimSpace(baseURL)
	wfID := strings.TrimSpace(workflowID)
	if raw == "" || wfID == "" || strings.ContainsAny(raw, "\r\n\x00") || strings.ContainsAny(wfID, "\r\n\x00") {
		return "", false
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return "", false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if (scheme != "http" && scheme != "https") || parsed.Host == "" || parsed.User != nil {
		return "", false
	}
	cleanPath := strings.TrimRight(parsed.Path, "/")
	base := fmt.Sprintf("%s://%s%s", scheme, parsed.Host, cleanPath)
	return base + "/?henjicc_open=" + url.QueryEscape(wfID), true
}

func openSafeHTTPURL(a *AppState, raw string) bool {
	u := strings.TrimSpace(raw)
	if strings.ContainsAny(u, "\r\n\x00") {
		return false
	}
	low := strings.ToLower(u)
	if !strings.HasPrefix(low, "http://") && !strings.HasPrefix(low, "https://") {
		return false
	}
	c := ui.Current()
	if c == nil && a != nil {
		a.uiCtxMu.RLock()
		c = a.uiCtx
		a.uiCtxMu.RUnlock()
	}
	if c == nil {
		return false
	}
	c.OpenURL(u)
	return true
}

func preflightMissingNodeFixes(a *AppState, pre *ComfyPreflightResult) []string {
	if pre == nil || pre.MissingNodesBySource == nil {
		return nil
	}
	src := pre.MissingNodesBySource
	var fixes []string
	if len(src.Core) > 0 {
		ver := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(pre.ComfyUIVersion), "v"), "V")
		if ver != "" {
			fixes = append(fixes, a.T("comfy_preflight_fix_core_with_version", "version", ver))
		} else {
			fixes = append(fixes, a.T("comfy_preflight_fix_core"))
		}
	}
	if len(src.Henjicc) > 0 {
		fixes = append(fixes, a.T("comfy_preflight_fix_henjicc"))
	}
	if len(src.ThirdParty) > 0 {
		fixes = append(fixes, a.T("comfy_preflight_fix_third_party"))
	}
	return fixes
}

func renderComfyPreflightCard(
	a *AppState,
	workflowID string,
	pre *ComfyPreflightResult,
	overridesSig *ui.Signal[map[string]string],
	busy bool,
	submitLabel string,
	onApply func(map[string]string),
	onDismiss func(),
) {
	p := a.Palette()
	draft := overridesSig.Get()
	if draft == nil {
		draft = map[string]string{}
	}

	var comfyBaseURL string
	if snap := a.Snapshot.Get(); snap != nil {
		comfyBaseURL = snap.Settings.ComfyConfig.BaseURL
	}
	hasThirdPartyMissing := pre.MissingNodesBySource != nil && len(pre.MissingNodesBySource.ThirdParty) > 0
	openComfyURL, canOpenInComfy := "", false
	if hasThirdPartyMissing {
		openComfyURL, canOpenInComfy = buildComfyWorkflowOpenURL(comfyBaseURL, workflowID)
	}

	ui.Column().Style(
		s.Width(s.Fill),
		s.Padding(8, 10),
		s.Gap(6),
		s.Radius(6),
		s.Background(p.WarningBg),
		s.BorderWidth(1),
		s.BorderColor(p.WarningBorder),
	).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			ui.Text(a.T("comfy_preflight_blocked_title")).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(p.Text))
			if onDismiss != nil {
				PsIconButton(a, IconX, a.T("btn_close"), 20, false, onDismiss)
			}
		})

		if len(pre.MissingNodes) > 0 {
			fixes := preflightMissingNodeFixes(a, pre)
			for _, fix := range fixes {
				ui.Text(fix).Style(s.FontSize(11), s.TextColor(p.Text))
			}
			nodesColor := p.DangerText
			if len(fixes) > 0 {
				nodesColor = p.TextSubtle
			}
			ui.Text(a.T("comfy_preflight_missing_nodes", "nodes", strings.Join(pre.MissingNodes, ", "))).
				Style(s.FontSize(11), s.TextColor(nodesColor))
			if canOpenInComfy {
				targetURL := openComfyURL
				ui.Row().Style(s.Width(s.Fill), s.Justify(s.Start)).Children(func() {
					PsButton(a, ButtonOptions{
						Label:   a.T("comfy_preflight_open_in_comfy"),
						Icon:    IconExternalLink,
						Small:   true,
						Variant: BtnSecondary,
						OnClick: func() { openSafeHTTPURL(a, targetURL) },
					})
				})
			}
		}

		canApply := false
		for _, item := range pre.MissingModels {
			m := item
			key := comfyOverrideKey(m.ClassType, m.Field, m.Requested)
			ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				ui.Text(a.T("comfy_preflight_missing_models", "models", m.Requested)).
					Style(s.FontSize(11), s.TextColor(p.DangerText))
				if len(m.AvailableOptions) > 0 {
					canApply = true
					opts := make([]SelectOption, 0, len(m.AvailableOptions))
					for _, o := range m.AvailableOptions {
						opts = append(opts, SelectOption{Value: o, Label: o})
					}
					PsSelect(a, SelectOptions{
						Value:       draft[key],
						Placeholder: a.T("comfy_preflight_select_local_model"),
						Options:     opts,
						Searchable:  true,
						Disabled:    busy,
						OnChange: func(next string) {
							cp := map[string]string{}
							for k, v := range overridesSig.Peek() {
								cp[k] = v
							}
							cp[key] = next
							overridesSig.Set(cp)
							if submitLabel == "" && onApply != nil {
								onApply(cp)
							}
						},
					})
				} else {
					ui.Text(a.T("comfy_preflight_no_local_models")).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
				}
			})
		}

		if canApply && onApply != nil && submitLabel != "" {
			ui.Row().Style(s.Width(s.Fill), s.Justify(s.End)).Children(func() {
				PsButton(a, ButtonOptions{
					Label:    submitLabel,
					Small:    true,
					Variant:  BtnPrimary,
					Disabled: busy,
					Loading:  busy,
					OnClick:  func() { onApply(overridesSig.Peek()) },
				})
			})
		}
	})
}

func pollComfyTelemetryLoop(a *AppState, cc *CreateController, active func() bool) {
	failures := 0
	for active() {
		var res ComfySystemTelemetry
		done := make(chan bool, 1)
		a.RPC("comfy.getTelemetry", nil, &res, func(err error) {
			if err == nil && (res.GPUUtil != nil || res.VRAMTotalBytes != nil || res.RAMTotalBytes != nil) {
				cp := res
				cc.Telemetry.Set(&cp)
				done <- true
			} else {
				cc.Telemetry.Set(nil)
				done <- false
			}
		})
		ok := <-done
		if ok {
			failures = 0
		} else {
			failures++
		}
		delay := 4 * time.Second
		if failures > 0 {
			shift := min(failures, 4)
			delay = min(30*time.Second, delay*time.Duration(1<<shift))
		}
		time.Sleep(delay)
	}
}

func renderComfyTelemetryStrip(a *AppState, data *ComfySystemTelemetry) {
	p := a.Palette()
	type cell struct {
		label string
		val   string
		pct   float32
		col   s.Color
	}
	toneColor := func(pct float64) s.Color {
		if pct >= 93 {
			return p.Danger
		}
		if pct >= 85 {
			return p.Warning
		}
		return p.Accent
	}
	const gib = 1024.0 * 1024.0 * 1024.0
	fmtGB := func(used, total float64) string {
		u := used / gib
		t := total / gib
		return fmt.Sprintf("%.1f/%.0fG", u, math.Round(t))
	}

	var cells []cell
	if data.GPUUtil != nil {
		pct := max(0.0, min(100.0, *data.GPUUtil))
		cells = append(cells, cell{
			label: a.T("comfy_telemetry_gpu"),
			val:   fmt.Sprintf("%.0f%%", pct),
			pct:   float32(pct / 100.0),
			col:   toneColor(pct),
		})
	}
	vramTotal := data.VRAMDedicatedTotalBytes
	vramUsed := data.VRAMDedicatedUsedBytes
	if vramTotal == nil || *vramTotal <= 0 {
		vramTotal = data.VRAMTotalBytes
		vramUsed = data.VRAMUsedBytes
	}
	isPureUnified := data.UnifiedMemory != nil && *data.UnifiedMemory && (data.VRAMDedicatedTotalBytes == nil || *data.VRAMDedicatedTotalBytes <= 0)
	if isPureUnified && data.RAMTotalBytes != nil && *data.RAMTotalBytes > 0 && data.RAMUsedBytes != nil {
		pct := max(0.0, min(100.0, (*data.RAMUsedBytes / *data.RAMTotalBytes)*100))
		cells = append(cells, cell{
			label: a.T("comfy_telemetry_unified_mem"),
			val:   fmtGB(*data.RAMUsedBytes, *data.RAMTotalBytes),
			pct:   float32(pct / 100.0),
			col:   toneColor(pct),
		})
	} else {
		if vramTotal != nil && *vramTotal > 0 && vramUsed != nil {
			pct := max(0.0, min(100.0, (*vramUsed / *vramTotal)*100))
			cells = append(cells, cell{
				label: a.T("comfy_telemetry_vram"),
				val:   fmtGB(*vramUsed, *vramTotal),
				pct:   float32(pct / 100.0),
				col:   toneColor(pct),
			})
		}
		if data.RAMTotalBytes != nil && *data.RAMTotalBytes > 0 && data.RAMUsedBytes != nil {
			pct := max(0.0, min(100.0, (*data.RAMUsedBytes / *data.RAMTotalBytes)*100))
			cells = append(cells, cell{
				label: a.T("comfy_telemetry_ram"),
				val:   fmtGB(*data.RAMUsedBytes, *data.RAMTotalBytes),
				pct:   float32(pct / 100.0),
				col:   toneColor(pct),
			})
		}
	}
	if len(cells) == 0 {
		return
	}

	ui.Row().Style(
		s.Width(s.Fill),
		s.Padding(6, 12),
		s.Gap(10),
		s.BorderWidth(1, 0, 0, 0),
		s.BorderColor(p.Divider),
		s.Background(p.HeaderBg),
		s.Shrink(0),
	).Children(func() {
		for _, cl := range cells {
			cItem := cl
			ui.Column().Style(s.Grow(1), s.MinWidth(0), s.Gap(3)).Children(func() {
				ui.Row().Style(s.Width(s.Fill), s.Justify(s.SpaceBetween)).Children(func() {
					ui.Text(cItem.label).Style(s.FontSize(10), s.TextColor(p.TextSubtle))
					ui.Text(cItem.val).Style(s.FontSize(10), s.TextColor(p.TextMuted))
				})
				bar := ui.Box().Style(s.Width(s.Fill), s.Height(3), s.Radius(2), s.Background(p.InputBorder))
				bar.Draw(func(pt *ui.Painter, r ui.Rect) {
					if cItem.pct > 0 {
						pt.Fill(ui.Rect{X: r.X, Y: r.Y, W: r.W * cItem.pct, H: r.H}, cItem.col, 1.5)
					}
				})
			})
		}
	})
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func toFloat64(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case float32:
		return float64(x)
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case json.Number:
		f, _ := x.Float64()
		return f
	case string:
		f, _ := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return f
	default:
		return 0
	}
}
