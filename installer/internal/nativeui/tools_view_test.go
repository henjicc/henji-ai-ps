package nativeui

import (
	"encoding/json"
	"testing"

	"github.com/egoist/mygo/ui"
)

func TestToolsViewSwitchToOutpaintNoPanic(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	snap := &HostSnapshot{
		Tools: []SerializedToolDef{
			{ID: "image-erase", Name: "AI 擦除"},
			{ID: "outpaint", Name: "AI 扩图"},
		},
		Providers: []SerializedProviderInfo{
			{ID: "kie", Enabled: true, HasKey: true},
		},
		VisibleModels: []SerializedModelSummary{
			{ID: "m1", Name: "Model 1", Provider: "KIE", ProviderID: "kie"},
		},
		Settings: HostSettingsSnapshot{Language: "zh"},
	}
	a.Snapshot.Set(snap)
	a.LocalOnboardingDismissed.Set(true)
	a.ActiveTab.Set(TabTools)

	tt := ui.NewTester(NewNativeCompanionView(a), 360, 680)
	tt.Frame()
	_ = tt.Image()

	// Exact user flow: open the Tool Selector dropdown and click "AI 扩图"
	if err := tt.Click("AI 擦除"); err != nil {
		t.Fatalf("click tool dropdown trigger: %v", err)
	}
	tt.Frame()
	if err := tt.Click("AI 扩图"); err != nil {
		t.Fatalf("click AI 扩图 option: %v", err)
	}
	tt.Frame()
	_ = tt.Image()
}

func TestOutpaintToolRendersModelControlsWithNilRatioField(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	snap := &HostSnapshot{
		Tools: []SerializedToolDef{
			{ID: "outpaint", Name: "AI 扩图"},
		},
		Settings: HostSettingsSnapshot{Language: "zh", ShowPriceEstimate: true},
	}
	a.Snapshot.Set(snap)
	tc := NewToolsController()
	tc.SelectedToolID.Set("outpaint")
	tc.OutpaintCanvas.Set(&OutpaintCanvasContext{
		DocumentID: 1, DocumentName: "doc.psd", Width: 1000, Height: 800,
		WorkingWidth: 1000, WorkingHeight: 800,
	})
	tc.OutpaintModels.Set([]OutpaintModelSummary{
		{ID: "m1", Name: "Model 1", Provider: "KIE", ProviderID: "kie"},
	})
	tc.OutpaintModelID.Set("m1")

	tt := ui.NewTester(func() {
		RenderToolsView(a, tc, true, func() {})
	}, 360, 680)

	// Regression guard: ShowQualitySelect=false must not dereference nil renderRatioField.
	tc.OutpaintUIState.Set(&ResolvedModelUiState{
		ModelID:             "m1",
		ShowQualitySelect:   false,
		Capabilities:        ModelCapabilities{Resolution: true, AspectRatio: true},
		ResolutionOptions:   []string{"1K", "2K"},
		EffectiveResolution: "1K",
	})
	tt.Frame()
	_ = tt.Image()

	// Also verify ShowQualitySelect=true renders full-width quality dropdown cleanly.
	tc.OutpaintUIState.Set(&ResolvedModelUiState{
		ModelID:           "m1",
		ShowQualitySelect: true,
		QualityOptions:    []string{"standard", "high"},
	})
	tt.Frame()
	_ = tt.Image()
}

type pendingRPC struct {
	method string
	args   map[string]any
	out    any
	onDone func(error)
}

func (p pendingRPC) resolve(v any, err error) {
	if err == nil && v != nil && p.out != nil {
		raw, _ := json.Marshal(v)
		_ = json.Unmarshal(raw, p.out)
	}
	if p.onDone != nil {
		p.onDone(err)
	}
}

func TestGenericToolLateResultsAndParamsDoNotBleedAcrossTools(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	var pending []pendingRPC
	a.rpcAsyncOverride = func(method string, args any, out any, onDone func(err error)) {
		m, _ := args.(map[string]any)
		pending = append(pending, pendingRPC{method: method, args: m, out: out, onDone: onDone})
	}
	popByMethod := func(method string) pendingRPC {
		t.Helper()
		for i, req := range pending {
			if req.method == method {
				pending = append(pending[:i], pending[i+1:]...)
				return req
			}
		}
		t.Fatalf("expected pending RPC %q, queue=%d", method, len(pending))
		return pendingRPC{}
	}

	snap := &HostSnapshot{
		Tools: []SerializedToolDef{
			{
				ID: "ext:a", Name: "Tool A",
				Parameters: []ToolParamDef{{ID: "note", Type: "textfield", Label: "Note"}},
			},
			{
				ID: "ext:b", Name: "Tool B",
				Parameters: []ToolParamDef{{ID: "note", Type: "textfield", Label: "Note"}},
			},
			{ID: "ext:compact", Name: "No Params"},
		},
		Settings: HostSettingsSnapshot{Language: "zh"},
	}
	a.Snapshot.Set(snap)
	tc := NewToolsController()
	tc.SelectedToolID.Set("ext:a")

	tt := ui.NewTester(func() {
		RenderToolsView(a, tc, true, func() {})
	}, 360, 680)
	tt.Frame()

	// 1. Capture Tool A's in-flight getParams and run RPCs.
	getParamsA := popByMethod("tools.getParams")
	if getParamsA.args["toolId"] != "ext:a" {
		t.Fatalf("first getParams toolId=%v, want ext:a", getParamsA.args["toolId"])
	}

	// Trigger Tool A run by clicking the primary button.
	runBtn, ok := tt.AccessByRole(ui.RoleButton, a.T("btn_run_tool"))
	if !ok {
		t.Fatal("expected run button for generic tool")
	}
	if err := tt.Click(runBtn.Name); err != nil {
		t.Fatalf("click run button: %v", err)
	}
	tt.Frame()
	runA := popByMethod("tools.run")
	if runA.args["toolId"] != "ext:a" {
		t.Fatalf("run toolId=%v, want ext:a", runA.args["toolId"])
	}

	// 2. Switch to Tool B before Tool A finishes.
	tc.SelectedToolID.Set("ext:b")
	tt.Frame()
	getParamsB := popByMethod("tools.getParams")
	if getParamsB.args["toolId"] != "ext:b" {
		t.Fatalf("second getParams toolId=%v, want ext:b", getParamsB.args["toolId"])
	}
	getParamsB.resolve(map[string]any{"note": "from-b"}, nil)
	tt.Frame()

	// 3. Deliver Tool A's late getParams and late run result: neither may bleed into Tool B.
	getParamsA.resolve(map[string]any{"note": "stale-from-a"}, nil)
	runA.resolve(map[string]any{"success": true, "message": "line1\nline2\nfrom-a"}, nil)
	tt.Frame()

	if got := tc.GenericParams.Peek()["note"]; got != "from-b" {
		t.Fatalf("late getParams overwrote active tool params: got %v, want from-b", got)
	}
	if got := tc.genericTextDraft("note", "").Peek(); got != "from-b" {
		t.Fatalf("late getParams overwrote text draft: got %q, want from-b", got)
	}
	if tc.GenericResult.Peek() != nil {
		t.Fatalf("late run result bled into Tool B: %+v", tc.GenericResult.Peek())
	}
	if len(a.Toasts.Peek()) != 0 {
		t.Fatalf("late run result must not push toast to Tool B: %+v", a.Toasts.Peek())
	}

	// 4. Run Tool B with multi-line output -> shown inline; switch away -> cleared.
	if err := tt.Click(runBtn.Name); err != nil {
		t.Fatalf("click run button on Tool B: %v", err)
	}
	tt.Frame()
	runB := popByMethod("tools.run")
	runB.resolve(map[string]any{"success": true, "message": "row 1\nrow 2"}, nil)
	tt.Frame()
	res := tc.GenericResult.Peek()
	if res == nil || res.ToolID != "ext:b" || res.Message != "row 1\nrow 2" {
		t.Fatalf("expected inline result on Tool B, got %+v", res)
	}

	// Switch to parameterless compact tool: previous result clears cleanly and renders without panic.
	tc.SelectedToolID.Set("ext:compact")
	tt.Frame()
	if tc.GenericResult.Peek() != nil {
		t.Fatalf("switching tool must clear previous inline result, got %+v", tc.GenericResult.Peek())
	}

	// Short result on parameterless tool uses toast rather than inline panel.
	if err := tt.Click(runBtn.Name); err != nil {
		t.Fatalf("click run button on compact tool: %v", err)
	}
	tt.Frame()
	runCompact := popByMethod("tools.run")
	runCompact.resolve(map[string]any{"success": true, "message": "done"}, nil)
	tt.Frame()
	if tc.GenericResult.Peek() != nil {
		t.Fatalf("short result should use toast, got inline %+v", tc.GenericResult.Peek())
	}
	if len(a.Toasts.Peek()) == 0 {
		t.Fatal("expected short result toast to be pushed")
	}
}

func TestGenericToolTextFieldPreservesCaretAndIMEDuringEditsAndSnapshotTicks(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	a.rpcOverride = func(method string, _ any, out any) error {
		if method == "tools.getParams" {
			if dst, ok := out.(*map[string]any); ok {
				*dst = map[string]any{"prefix": ""}
			}
		}
		return nil
	}
	makeSnap := func(rev int) *HostSnapshot {
		return &HostSnapshot{
			CanvasRevision: rev,
			Tools: []SerializedToolDef{
				{
					ID: "ext:rename", Name: "Rename",
					Parameters: []ToolParamDef{{ID: "prefix", Type: "textfield", Label: "Prefix"}},
				},
			},
			Settings: HostSettingsSnapshot{Language: "zh"},
		}
	}
	a.Snapshot.Set(makeSnap(1))
	tc := NewToolsController()
	tc.SelectedToolID.Set("ext:rename")

	tt := ui.NewTester(func() {
		RenderToolsView(a, tc, true, func() {})
	}, 360, 680)
	tt.Frame()

	// Focus the text field via pointer click on the single RoleTextField node.
	if _, ok := tt.AccessByRole(ui.RoleTextField, ""); !ok {
		t.Fatal("expected textfield in generic tool")
	}
	// Tab from selector or click inside the field via Tester.Focus / Key(Tab).
	tt.Key(0, ui.KeyTab)
	tt.Frame()
	for i := 0; i < 4 && tt.TextInputState().Client == nil; i++ {
		tt.Key(0, ui.KeyTab)
		tt.Frame()
	}
	if tt.TextInputState().Client == nil {
		t.Fatal("expected textfield to receive focus")
	}

	// Type "ab", move caret left, insert "X" -> must stay focused and produce "aXb".
	tt.Type("ab")
	tt.Frame()
	tt.Key(0, ui.KeyLeft)
	tt.Frame()
	tt.Type("X")
	tt.Frame()
	if got := tc.GenericParams.Peek()["prefix"]; got != "aXb" {
		t.Fatalf("mid-string edit lost caret or focus: got %v, want aXb", got)
	}

	// Simulate Chinese IME composition while a host snapshot tick arrives.
	client := tt.TextInputState().Client
	if client == nil {
		t.Fatal("expected active TextInputClient after typing")
	}
	client.SetMarkedText(nil, "zhongwen", ui.TextInputRange{Start: 8, End: 8})
	tt.Frame()
	a.Snapshot.Set(makeSnap(2))
	tt.Frame()
	if tt.TextInputState().Client == nil {
		t.Fatal("snapshot tick tore down active TextInput during IME composition")
	}
	client.ReplaceText(nil, "中文")
	tt.Frame()
	if got := tc.GenericParams.Peek()["prefix"]; got != "aX中文b" {
		t.Fatalf("IME commit interrupted: got %v, want aX中文b", got)
	}
}

func TestUpscaleToolReinitializesWhenModelReplacedWithSameCount(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	initCalls := 0
	nextModel := "m1"
	a.rpcOverride = func(method string, _ any, out any) error {
		if method == "upscale.getInit" {
			initCalls++
			raw, _ := json.Marshal(map[string]any{
				"modelId":       nextModel,
				"destination":   "new-document",
				"params":        map[string]any{},
				"visibleParams": []SerializedUpscaleParam{},
			})
			_ = json.Unmarshal(raw, out)
		}
		return nil
	}

	makeSnap := func(rev int, ids ...string) *HostSnapshot {
		models := make([]SerializedUpscaleModel, 0, len(ids))
		for _, id := range ids {
			models = append(models, SerializedUpscaleModel{ID: id, Name: id, Provider: "P", ProviderID: "p"})
		}
		return &HostSnapshot{
			CanvasRevision: rev,
			Tools:          []SerializedToolDef{{ID: "image-upscale", Name: "Upscale"}},
			UpscaleModels:  models,
			Settings:       HostSettingsSnapshot{Language: "zh"},
		}
	}

	a.Snapshot.Set(makeSnap(1, "m1", "m2"))
	tc := NewToolsController()
	tc.SelectedToolID.Set("image-upscale")

	tt := ui.NewTester(func() {
		RenderToolsView(a, tc, true, func() {})
	}, 360, 680)
	tt.Frame()
	if initCalls != 1 {
		t.Fatalf("initial upscale.getInit calls=%d, want 1", initCalls)
	}

	// Same model IDs on another snapshot tick must not re-init.
	a.Snapshot.Set(makeSnap(2, "m1", "m2"))
	tt.Frame()
	if initCalls != 1 {
		t.Fatalf("unchanged model IDs triggered duplicate upscale.getInit: calls=%d", initCalls)
	}

	// Replace m2 with ext:m3 (same count=2, different IDs) -> must re-init.
	nextModel = "ext:m3"
	a.Snapshot.Set(makeSnap(3, "m1", "ext:m3"))
	tt.Frame()
	if initCalls != 2 {
		t.Fatalf("replaced model with same count did not re-init: calls=%d, want 2", initCalls)
	}
	if got := tc.UpscaleModelID.Peek(); got != "ext:m3" {
		t.Fatalf("UpscaleModelID=%q, want ext:m3", got)
	}
}

func TestEraseToolClearsSelectionWhenEmptyAndRestoresWithoutPersisting(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	setModelCalls := 0
	a.rpcOverride = func(method string, _ any, _ any) error {
		if method == "erase.setModelId" {
			setModelCalls++
		}
		return nil
	}

	makeSnap := func(models []SerializedEraseModel) *HostSnapshot {
		return &HostSnapshot{
			Tools:       []SerializedToolDef{{ID: "image-erase", Name: "Erase"}},
			EraseModels: models,
			Settings:    HostSettingsSnapshot{Language: "zh", EraseModelID: "ext:erase-2"},
		}
	}
	allModels := []SerializedEraseModel{
		{ID: "builtin-1", Name: "Builtin 1", Provider: "P", ProviderID: "p"},
		{ID: "ext:erase-2", Name: "Ext Erase 2", Provider: "Ext", ProviderID: "ext"},
	}

	a.Snapshot.Set(makeSnap(allModels))
	tc := NewToolsController()
	tc.SelectedToolID.Set("image-erase")

	tt := ui.NewTester(func() {
		RenderToolsView(a, tc, true, func() {})
	}, 360, 680)
	tt.Frame()
	if got := tc.EraseModelID.Peek(); got != "ext:erase-2" {
		t.Fatalf("initial EraseModelID=%q, want ext:erase-2", got)
	}

	// Models become empty: UI selection must clear without calling erase.setModelId.
	a.Snapshot.Set(makeSnap(nil))
	tt.Frame()
	if got := tc.EraseModelID.Peek(); got != "" {
		t.Fatalf("empty list must clear EraseModelID, got %q", got)
	}
	if setModelCalls != 0 {
		t.Fatalf("clearing empty erase list must not persist via erase.setModelId, got %d calls", setModelCalls)
	}

	// Extension reloads later: saved selection restores automatically.
	a.Snapshot.Set(makeSnap(allModels))
	tt.Frame()
	if got := tc.EraseModelID.Peek(); got != "ext:erase-2" {
		t.Fatalf("restored EraseModelID=%q, want ext:erase-2", got)
	}
	if setModelCalls != 0 {
		t.Fatalf("unexpected erase.setModelId calls=%d", setModelCalls)
	}
}

func TestOutpaintToolStateKeyDetectsReplacedModelsWithoutDuplicateCalls(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	getStateCalls := 0
	a.rpcOverride = func(method string, _ any, out any) error {
		if method == "outpaint.getState" {
			getStateCalls++
			if dst, ok := out.(*OutpaintStateResult); ok {
				*dst = OutpaintStateResult{}
			}
		}
		return nil
	}

	makeSnap := func(tasks []SerializedTask, models ...SerializedModelSummary) *HostSnapshot {
		return &HostSnapshot{
			Tools:         []SerializedToolDef{{ID: "outpaint", Name: "Outpaint"}},
			Providers:     []SerializedProviderInfo{{ID: "kie", Enabled: true, HasKey: true}},
			VisibleModels: models,
			Tasks:         tasks,
			Settings:      HostSettingsSnapshot{Language: "zh"},
		}
	}

	m1 := SerializedModelSummary{ID: "m1", Name: "M1", Provider: "P", ProviderID: "kie", EditEnabled: true}
	m2 := SerializedModelSummary{ID: "m2", Name: "M2", Provider: "P", ProviderID: "kie", EditEnabled: true}
	mExt := SerializedModelSummary{ID: "ext:demo:m3", Name: "Ext M3", Provider: "Ext", ProviderID: "ext:demo", EditEnabled: true}

	a.Snapshot.Set(makeSnap(nil, m1, m2))
	tc := NewToolsController()
	tc.SelectedToolID.Set("outpaint")

	tt := ui.NewTester(func() {
		RenderToolsView(a, tc, true, func() {})
	}, 360, 680)
	tt.Frame()
	if getStateCalls != 1 {
		t.Fatalf("initial outpaint.getState calls=%d, want 1", getStateCalls)
	}

	// Unrelated snapshot update (task progress tick) must not trigger duplicate outpaint.getState.
	a.Snapshot.Set(makeSnap([]SerializedTask{{TaskID: "t1", Status: "running", Progress: 0.5}}, m1, m2))
	tt.Frame()
	if getStateCalls != 1 {
		t.Fatalf("task tick triggered duplicate outpaint.getState: calls=%d", getStateCalls)
	}

	// Replace m2 with extension model ext:demo:m3 (same model count=2) -> must refresh once.
	a.Snapshot.Set(makeSnap([]SerializedTask{{TaskID: "t1", Status: "running", Progress: 0.5}}, m1, mExt))
	tt.Frame()
	if getStateCalls != 2 {
		t.Fatalf("extension model replacement did not trigger outpaint.getState: calls=%d, want 2", getStateCalls)
	}
}

func TestGenericToolConfirmRunsOnceWithConfirmedAndNeverSavesConfirmed(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	var pending []pendingRPC
	var savedParams []map[string]any
	a.rpcAsyncOverride = func(method string, args any, out any, onDone func(err error)) {
		m, _ := args.(map[string]any)
		if method == "tools.saveParams" {
			if p, ok := m["params"].(map[string]any); ok {
				savedParams = append(savedParams, cloneToolParamsRaw(p))
			}
			if onDone != nil {
				onDone(nil)
			}
			return
		}
		pending = append(pending, pendingRPC{method: method, args: m, out: out, onDone: onDone})
	}
	popByMethod := func(method string) pendingRPC {
		t.Helper()
		for i, req := range pending {
			if req.method == method {
				pending = append(pending[:i], pending[i+1:]...)
				return req
			}
		}
		t.Fatalf("expected pending RPC %q, queue=%d", method, len(pending))
		return pendingRPC{}
	}
	countByMethod := func(method string) int {
		n := 0
		for _, req := range pending {
			if req.method == method {
				n++
			}
		}
		return n
	}

	docID := 10
	a.Snapshot.Set(&HostSnapshot{
		ActiveDocumentID: &docID,
		CanvasRevision:   1,
		Tools: []SerializedToolDef{
			{
				ID: "ext:clean", Name: "Clean",
				Parameters: []ToolParamDef{
					{ID: "includeHidden", Type: "checkbox", Label: "Hidden"},
					{ID: "prefix", Type: "textfield", Label: "Prefix"},
				},
			},
		},
		Settings: HostSettingsSnapshot{Language: "zh"},
	})
	tc := NewToolsController()
	tc.SelectedToolID.Set("ext:clean")

	tt := ui.NewTester(func() {
		RenderToolsView(a, tc, true, func() {})
	}, 360, 680)
	tt.Frame()

	getParams := popByMethod("tools.getParams")
	getParams.resolve(map[string]any{"includeHidden": true, "prefix": "tmp", "_confirmed": true}, nil)
	tt.Frame()

	if _, has := tc.GenericParams.Peek()["_confirmed"]; has {
		t.Fatal("loaded generic params must strip _confirmed")
	}

	runBtn, ok := tt.AccessByRole(ui.RoleButton, a.T("btn_run_tool"))
	if !ok {
		t.Fatal("expected run button")
	}
	if err := tt.Click(runBtn.Name); err != nil {
		t.Fatalf("click run: %v", err)
	}
	tt.Frame()

	firstRun := popByMethod("tools.run")
	firstParams, _ := firstRun.args["params"].(map[string]any)
	if firstParams["includeHidden"] != true || firstParams["prefix"] != "tmp" {
		t.Fatalf("unexpected first run params: %+v", firstParams)
	}
	if _, has := firstParams["_confirmed"]; has {
		t.Fatalf("first run must not include _confirmed: %+v", firstParams)
	}

	// Return confirm payload with an extra message to verify no completion toast is pushed.
	const confirmAction = "do-confirm-action"
	firstRun.resolve(map[string]any{
		"success": true,
		"message": "ignored-message",
		"confirm": map[string]any{
			"message": "confirm-body",
			"label":   confirmAction,
		},
	}, nil)
	tt.Frame()

	if tc.GenericConfirm.Peek() == nil {
		t.Fatal("expected pending generic confirm")
	}
	if len(a.Toasts.Peek()) != 0 {
		t.Fatalf("confirm response must not push toast: %+v", a.Toasts.Peek())
	}
	if tc.GenericResult.Peek() != nil {
		t.Fatalf("confirm response must not set inline result: %+v", tc.GenericResult.Peek())
	}

	// Rapid double click on confirm button must execute only once.
	if err := tt.Click(confirmAction); err != nil {
		t.Fatalf("click confirm button: %v", err)
	}
	_ = tt.Click(confirmAction)
	tt.Frame()

	if got := countByMethod("tools.run"); got != 1 {
		t.Fatalf("expected exactly 1 confirmed tools.run, got %d", got)
	}
	secondRun := popByMethod("tools.run")
	secondParams, _ := secondRun.args["params"].(map[string]any)
	if secondParams["includeHidden"] != true || secondParams["prefix"] != "tmp" || secondParams["_confirmed"] != true {
		t.Fatalf("confirmed run params mismatch: %+v", secondParams)
	}
	if _, has := tc.GenericParams.Peek()["_confirmed"]; has {
		t.Fatal("GenericParams must not contain _confirmed after confirm")
	}

	secondRun.resolve(map[string]any{"success": true, "message": "done"}, nil)
	tt.Frame()

	// Subsequent parameter edit must persist params without _confirmed.
	if err := tt.Click("Hidden"); err != nil {
		t.Fatalf("toggle checkbox: %v", err)
	}
	tt.Frame()
	if len(savedParams) == 0 {
		t.Fatal("expected tools.saveParams call after editing param")
	}
	for i, p := range savedParams {
		if _, has := p["_confirmed"]; has {
			t.Fatalf("savedParams[%d] must not contain _confirmed: %+v", i, p)
		}
	}
}

func TestGenericToolConfirmInvalidatesOnDocumentOrParamChangeAndResetActions(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	var pending []pendingRPC
	a.rpcAsyncOverride = func(method string, args any, out any, onDone func(err error)) {
		m, _ := args.(map[string]any)
		if method == "tools.getParams" || method == "tools.saveParams" {
			if method == "tools.getParams" && out != nil {
				if dst, ok := out.(*map[string]any); ok {
					*dst = map[string]any{"includeHidden": false}
				}
			}
			if onDone != nil {
				onDone(nil)
			}
			return
		}
		pending = append(pending, pendingRPC{method: method, args: m, out: out, onDone: onDone})
	}
	popRun := func() pendingRPC {
		t.Helper()
		for i, req := range pending {
			if req.method == "tools.run" {
				pending = append(pending[:i], pending[i+1:]...)
				return req
			}
		}
		t.Fatalf("expected pending tools.run, queue=%d", len(pending))
		return pendingRPC{}
	}

	makeSnap := func(docID *int, rev int) *HostSnapshot {
		return &HostSnapshot{
			ActiveDocumentID: docID,
			CanvasRevision:   rev,
			Tools: []SerializedToolDef{
				{
					ID: "ext:clean", Name: "Clean",
					Parameters: []ToolParamDef{{ID: "includeHidden", Type: "checkbox", Label: "Hidden"}},
				},
				{ID: "ext:other", Name: "Other"},
			},
			Settings: HostSettingsSnapshot{Language: "zh"},
		}
	}

	doc1, doc2 := 1, 2
	a.Snapshot.Set(makeSnap(&doc1, 1))
	tc := NewToolsController()
	tc.SelectedToolID.Set("ext:clean")

	tt := ui.NewTester(func() {
		RenderToolsView(a, tc, true, func() {})
	}, 360, 680)
	tt.Frame()

	const confirmAction = "do-delete"
	triggerConfirm := func() {
		t.Helper()
		runBtn, ok := tt.AccessByRole(ui.RoleButton, a.T("btn_run_tool"))
		if !ok {
			t.Fatal("expected run button")
		}
		if err := tt.Click(runBtn.Name); err != nil {
			t.Fatalf("click run: %v", err)
		}
		tt.Frame()
		req := popRun()
		if params, _ := req.args["params"].(map[string]any); params["_confirmed"] == true {
			t.Fatalf("re-run must not send _confirmed: %+v", params)
		}
		req.resolve(map[string]any{
			"success": true,
			"confirm": map[string]any{"message": "m", "label": confirmAction},
		}, nil)
		tt.Frame()
		if tc.GenericConfirm.Peek() == nil {
			t.Fatal("expected confirm to be active")
		}
	}

	// 1. Active document change invalidates confirm.
	triggerConfirm()
	a.Snapshot.Set(makeSnap(&doc2, 1))
	tt.Frame()
	if tc.GenericConfirm.Peek() != nil {
		t.Fatal("changing active document must invalidate confirm")
	}
	if _, ok := tt.AccessByRole(ui.RoleButton, confirmAction); ok {
		t.Fatal("confirm button must disappear after active document change")
	}

	// 2. Canvas revision change within the same document invalidates confirm.
	triggerConfirm()
	a.Snapshot.Set(makeSnap(&doc2, 2))
	tt.Frame()
	if tc.GenericConfirm.Peek() != nil {
		t.Fatal("changing canvas revision must invalidate confirm")
	}

	// 3. Parameter edit invalidates confirm.
	triggerConfirm()
	if err := tt.Click("Hidden"); err != nil {
		t.Fatalf("click checkbox: %v", err)
	}
	tt.Frame()
	if tc.GenericConfirm.Peek() != nil {
		t.Fatal("editing parameter must invalidate confirm")
	}

	// 4. Cancel button clears confirm without calling tools.run.
	triggerConfirm()
	if err := tt.Click(a.T("btn_cancel")); err != nil {
		t.Fatalf("click cancel: %v", err)
	}
	tt.Frame()
	if tc.GenericConfirm.Peek() != nil {
		t.Fatal("cancel must clear confirm")
	}
	if len(pending) != 0 {
		t.Fatalf("cancel must not trigger RPC, pending=%d", len(pending))
	}

	// 5. Re-running clears old confirm and starts fresh without _confirmed.
	triggerConfirm()
	runBtn, ok := tt.AccessByRole(ui.RoleButton, a.T("btn_run_tool"))
	if !ok {
		t.Fatal("expected run button")
	}
	if err := tt.Click(runBtn.Name); err != nil {
		t.Fatalf("click run again: %v", err)
	}
	tt.Frame()
	if tc.GenericConfirm.Peek() != nil {
		t.Fatal("re-running must clear previous confirm immediately")
	}
	rerun := popRun()
	if params, _ := rerun.args["params"].(map[string]any); params["_confirmed"] == true {
		t.Fatalf("re-run must not carry _confirmed: %+v", params)
	}
	rerun.resolve(map[string]any{
		"success": true,
		"confirm": map[string]any{"message": "m2", "label": confirmAction},
	}, nil)
	tt.Frame()

	// 6. Switching tool clears confirm.
	tc.SelectedToolID.Set("ext:other")
	tt.Frame()
	if tc.GenericConfirm.Peek() != nil {
		t.Fatal("switching tool must clear confirm")
	}
}

func cloneToolParamsRaw(src map[string]any) map[string]any {
	cp := make(map[string]any, len(src))
	for k, v := range src {
		cp[k] = v
	}
	return cp
}

func TestIsToolParamVisible(t *testing.T) {
	all := []ToolParamDef{
		{ID: "mode", Type: "select", Default: "affix"},
		{ID: "useRegex", Type: "checkbox", Default: false},
		{ID: "caseSensitive", Type: "checkbox", Default: true},
		{ID: "startNumber", Type: "number", Default: 1},
	}

	cases := []struct {
		name        string
		visibleWhen string
		values      map[string]any
		want        bool
	}{
		{"omitted", "", map[string]any{"mode": "strip-copy"}, true},
		{"null", "null", map[string]any{"mode": "strip-copy"}, true},
		{"single_match_default", `{"mode":"affix"}`, nil, true},
		{"single_mismatch_default", `{"mode":"replace"}`, nil, false},
		{"single_match_current", `{"mode":"replace"}`, map[string]any{"mode": "replace"}, true},
		{"array_or_hit", `{"mode":["affix","number"]}`, map[string]any{"mode": "number"}, true},
		{"array_or_miss", `{"mode":["affix","number"]}`, map[string]any{"mode": "replace"}, false},
		{"multi_key_and_hit", `{"mode":"replace","useRegex":true,"startNumber":2}`, map[string]any{"mode": "replace", "useRegex": true, "startNumber": float64(2)}, true},
		{"multi_key_and_miss", `{"mode":"replace","useRegex":true}`, map[string]any{"mode": "replace", "useRegex": false}, false},
		{"strict_no_num_to_str", `{"startNumber":"1"}`, map[string]any{"startNumber": 1}, false},
		{"strict_no_bool_to_num", `{"useRegex":1}`, map[string]any{"useRegex": true}, false},
		{"false_overrides_true_default", `{"caseSensitive":true}`, map[string]any{"caseSensitive": false}, false},
		{"zero_overrides_num_default", `{"startNumber":0}`, map[string]any{"startNumber": 0}, true},
		{"malformed_json", `{bad`, map[string]any{"mode": "strip-copy"}, true},
		{"malformed_string", `"mode=='replace'"`, map[string]any{"mode": "strip-copy"}, true},
		{"malformed_array_root", `["affix"]`, map[string]any{"mode": "strip-copy"}, true},
		{"empty_object", `{}`, map[string]any{"mode": "strip-copy"}, true},
		{"empty_array_value", `{"mode":[]}`, map[string]any{"mode": "strip-copy"}, true},
		{"null_array_elem", `{"mode":["affix",null]}`, map[string]any{"mode": "strip-copy"}, true},
		{"nested_object_value", `{"mode":{"eq":"affix"}}`, map[string]any{"mode": "strip-copy"}, true},
		{"unknown_param_id", `{"missing":"affix"}`, map[string]any{"mode": "strip-copy"}, true},
		{"mixed_with_unknown_id", `{"mode":"replace","missing":"x"}`, map[string]any{"mode": "strip-copy"}, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			def := ToolParamDef{ID: "target", Type: "textfield", VisibleWhen: json.RawMessage(tc.visibleWhen)}
			if got := IsToolParamVisible(def, all, tc.values); got != tc.want {
				t.Fatalf("IsToolParamVisible(%s, %v) = %v, want %v", tc.visibleWhen, tc.values, got, tc.want)
			}
		})
	}
}

func TestGenericToolVisibleWhenSwitchAndPreserveValues(t *testing.T) {
	// Deserialize from wire JSON (mirroring manifest -> HostSnapshot -> nativeui) to verify round-trip.
	const rawToolJSON = `{
		"id": "ext:henji.ps-layer-tools:batch-rename",
		"name": "批量重命名",
		"parameters": [
			{
				"id": "mode",
				"type": "select",
				"label": "方式",
				"default": "affix",
				"options": [
					{"value": "affix", "label": "加前后缀"},
					{"value": "replace", "label": "查找替换"},
					{"value": "number", "label": "重新编号"},
					{"value": "strip-copy", "label": "去掉“拷贝”后缀"}
				]
			},
			{"id": "prefix", "type": "textfield", "label": "前缀", "default": "", "visibleWhen": {"mode": "affix"}},
			{"id": "findText", "type": "textfield", "label": "查找", "default": "", "visibleWhen": {"mode": "replace"}},
			{"id": "useRegex", "type": "checkbox", "label": "正则表达式", "default": false, "visibleWhen": {"mode": "replace"}},
			{"id": "caseSensitive", "type": "checkbox", "label": "区分大小写", "default": true, "visibleWhen": {"mode": "replace"}},
			{"id": "startNumber", "type": "number", "label": "起始编号", "default": 1, "visibleWhen": {"mode": "number"}}
		]
	}`
	var tool SerializedToolDef
	if err := json.Unmarshal([]byte(rawToolJSON), &tool); err != nil {
		t.Fatalf("unmarshal SerializedToolDef: %v", err)
	}

	a := NewAppState(nil, nil, nil)
	a.rpcOverride = func(method string, _ any, out any) error {
		if method == "tools.getParams" {
			if dst, ok := out.(*map[string]any); ok {
				*dst = map[string]any{
					"mode":          "affix",
					"prefix":        "PRE_",
					"caseSensitive": true,
					"startNumber":   1.0,
				}
			}
		}
		return nil
	}
	a.Snapshot.Set(&HostSnapshot{
		Tools:    []SerializedToolDef{tool},
		Settings: HostSettingsSnapshot{Language: "zh"},
	})
	tc := NewToolsController()
	tc.SelectedToolID.Set(tool.ID)

	tt := ui.NewTester(func() {
		RenderToolsView(a, tc, true, func() {})
	}, 360, 680)
	tt.Frame()
	tt.Frame()

	// Default mode "affix": shows 前缀, hides 查找 / 正则表达式 / 起始编号.
	if !tt.HasText("前缀") {
		t.Fatalf("expected 前缀 visible in affix mode; texts=%v", tt.Texts())
	}
	if tt.HasText("查找") {
		t.Fatalf("expected 查找 hidden in affix mode; texts=%v", tt.Texts())
	}
	if tt.HasText("起始编号") {
		t.Fatalf("expected 起始编号 hidden in affix mode; texts=%v", tt.Texts())
	}
	if got := tc.genericTextDraft("prefix", "").Peek(); got != "PRE_" {
		t.Fatalf("expected prefix draft PRE_, got %q", got)
	}

	// Switch to "replace" via dropdown -> immediately reveals 查找 / 正则表达式 / 区分大小写 and hides 前缀.
	if err := tt.Click("加前后缀"); err != nil {
		t.Fatalf("open mode dropdown: %v", err)
	}
	tt.Frame()
	if err := tt.Click("查找替换"); err != nil {
		t.Fatalf("select 查找替换: %v", err)
	}
	tt.Frame()

	if tt.HasText("前缀") {
		t.Fatalf("expected 前缀 hidden after switching to replace mode; texts=%v", tt.Texts())
	}
	if !tt.HasText("查找") {
		t.Fatalf("expected 查找 visible in replace mode; texts=%v", tt.Texts())
	}
	if !tt.HasText("正则表达式") {
		t.Fatalf("expected 正则表达式 visible in replace mode; texts=%v", tt.Texts())
	}
	if !tt.HasText("区分大小写") {
		t.Fatalf("expected 区分大小写 visible in replace mode; texts=%v", tt.Texts())
	}

	// Switch to "strip-copy" -> no extra options shown.
	if err := tt.Click("查找替换"); err != nil {
		t.Fatalf("open mode dropdown for strip-copy: %v", err)
	}
	tt.Frame()
	if err := tt.Click("去掉“拷贝”后缀"); err != nil {
		t.Fatalf("select strip-copy: %v", err)
	}
	tt.Frame()
	if tt.HasText("查找") {
		t.Fatalf("expected 查找 hidden in strip-copy mode; texts=%v", tt.Texts())
	}

	// Switch back to "affix" -> preserved prefix value is still intact.
	if err := tt.Click("去掉“拷贝”后缀"); err != nil {
		t.Fatalf("open mode dropdown for affix: %v", err)
	}
	tt.Frame()
	if err := tt.Click("加前后缀"); err != nil {
		t.Fatalf("select affix: %v", err)
	}
	tt.Frame()
	if !tt.HasText("前缀") {
		t.Fatalf("expected 前缀 visible again after switching back to affix; texts=%v", tt.Texts())
	}
	if got := tc.GenericParams.Peek()["prefix"]; got != "PRE_" {
		t.Fatalf("hidden param prefix lost in GenericParams: got %v, want PRE_", got)
	}
	if got := tc.genericTextDraft("prefix", "").Peek(); got != "PRE_" {
		t.Fatalf("hidden param prefix lost in draft signal: got %q, want PRE_", got)
	}
}

func TestToolsModelDropdownTriggersComfyAutoSyncAndStaysOpenOnUpdate(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	autoSyncCount := 0
	outpaintGetStateCount := 0
	a.rpcOverride = func(method string, args any, out any) error {
		switch method {
		case "comfy.autoSync":
			autoSyncCount++
		case "outpaint.getState":
			outpaintGetStateCount++
			if dst, ok := out.(*OutpaintStateResult); ok {
				*dst = OutpaintStateResult{
					DefaultModelID: "comfyui:op_1",
					Models: []OutpaintModelSummary{
						{ID: "comfyui:op_1", Name: "Outpaint Flow 1", Provider: "ComfyUI", ProviderID: "comfyui"},
					},
				}
			}
		}
		return nil
	}

	makeSnap := func(catRev int, eraseModels []SerializedEraseModel) *HostSnapshot {
		snap := &HostSnapshot{
			ComfyCatalogRevision: catRev,
			Tools: []SerializedToolDef{
				{ID: "image-erase", Name: "擦除"},
				{ID: "outpaint", Name: "扩图"},
			},
			EraseModels: eraseModels,
			Settings: HostSettingsSnapshot{
				Language:     "zh",
				EraseModelID: "comfyui:erase_1",
			},
		}
		snap.Settings.ComfyConfig.Enabled = true
		snap.Settings.ComfyConfig.BaseURL = "http://127.0.0.1:8188"
		return snap
	}

	erase1 := SerializedEraseModel{ID: "comfyui:erase_1", Name: "Erase Flow 1", Provider: "ComfyUI", ProviderID: "comfyui"}
	erase2 := SerializedEraseModel{ID: "comfyui:erase_2", Name: "Erase Flow 2", Provider: "ComfyUI", ProviderID: "comfyui"}
	a.Snapshot.Set(makeSnap(1, []SerializedEraseModel{erase1}))
	tc := NewToolsController()
	tc.SelectedToolID.Set("image-erase")

	tt := ui.NewTester(func() {
		RenderToolsView(a, tc, true, func() {})
	}, 360, 680)
	tt.SetReduceMotion(true)
	tt.Frame()

	// Open Erase model dropdown -> triggers comfy.autoSync and stays open on live update.
	if err := tt.Click("Erase Flow 1"); err != nil {
		t.Fatalf("open erase model dropdown: %v", err)
	}
	tt.Frame()
	if autoSyncCount != 1 {
		t.Fatalf("erase dropdown autoSyncCount=%d, want 1", autoSyncCount)
	}
	a.Snapshot.Set(makeSnap(2, []SerializedEraseModel{erase1, erase2}))
	tt.Frame()
	if !tt.HasText("Erase Flow 2") {
		t.Fatalf("expected Erase Flow 2 to appear live in open dropdown; texts=%v", tt.Texts())
	}

	// Switch to Outpaint: ComfyCatalogRevision bump must refresh outpaint.getState even if VisibleModels unchanged.
	tc.SelectedToolID.Set("outpaint")
	tt.Frame()
	if outpaintGetStateCount != 1 {
		t.Fatalf("initial outpaintGetStateCount=%d, want 1", outpaintGetStateCount)
	}
	a.Snapshot.Set(makeSnap(3, []SerializedEraseModel{erase1, erase2}))
	tt.Frame()
	if outpaintGetStateCount != 2 {
		t.Fatalf("ComfyCatalogRevision bump did not refresh outpaint.getState: count=%d, want 2", outpaintGetStateCount)
	}
	if err := tt.Click("Outpaint Flow 1"); err != nil {
		t.Fatalf("open outpaint model dropdown: %v", err)
	}
	tt.Frame()
	if autoSyncCount != 2 {
		t.Fatalf("outpaint dropdown autoSyncCount=%d, want 2", autoSyncCount)
	}
}

func TestLayerDecompToolUsesGetInitAndNeverShowsRawIDAcrossProviderToggle(t *testing.T) {
	a := NewAppState(nil, nil, nil)
	nextInitID := "enabled-m2"
	a.rpcOverride = func(method string, _ any, out any) error {
		if method == "layerDecomp.getInit" {
			raw, _ := json.Marshal(map[string]any{"modelId": nextInitID})
			_ = json.Unmarshal(raw, out)
		}
		return nil
	}

	makeSnap := func(models ...SerializedLayerModel) *HostSnapshot {
		return &HostSnapshot{
			Tools:       []SerializedToolDef{{ID: "layer-decomposition", Name: "图层分离"}},
			LayerModels: models,
			Settings:    HostSettingsSnapshot{Language: "zh"},
		}
	}

	m1 := SerializedLayerModel{ID: "disabled-m1", Name: "Disabled Model 1", Provider: "P1", ProviderID: "p1"}
	m2 := SerializedLayerModel{ID: "enabled-m2", Name: "Enabled Model 2", Provider: "P2", ProviderID: "p2"}

	// Start with a stale model ID that is not in the enabled layerModels list.
	a.Snapshot.Set(makeSnap(m2))
	tc := NewToolsController()
	tc.SelectedToolID.Set("layer-decomposition")
	tc.LayerModelID.Set(m1.ID)

	tt := ui.NewTester(func() {
		RenderToolsView(a, tc, true, func() {})
	}, 360, 680)
	tt.Frame()

	if got := tc.LayerModelID.Peek(); got != m2.ID {
		t.Fatalf("LayerModelID=%q, want %q", got, m2.ID)
	}
	if tt.HasText(m1.ID) {
		t.Fatalf("must not render raw internal model ID %q; texts=%v", m1.ID, tt.Texts())
	}
	if !tt.HasText(m2.Name) {
		t.Fatalf("expected %q to render; texts=%v", m2.Name, tt.Texts())
	}

	// Disable all providers: selection clears and does not render raw IDs.
	nextInitID = ""
	a.Snapshot.Set(makeSnap())
	tt.Frame()
	if got := tc.LayerModelID.Peek(); got != "" {
		t.Fatalf("empty layerModels must clear LayerModelID, got %q", got)
	}
	if tt.HasText(m2.ID) {
		t.Fatalf("must not render stale raw ID %q when empty; texts=%v", m2.ID, tt.Texts())
	}

	// Re-enable original provider: getInit restores m1 and renders its label.
	nextInitID = m1.ID
	a.Snapshot.Set(makeSnap(m1, m2))
	tt.Frame()
	if got := tc.LayerModelID.Peek(); got != m1.ID {
		t.Fatalf("re-enabled provider LayerModelID=%q, want %q", got, m1.ID)
	}
	if !tt.HasText(m1.Name) {
		t.Fatalf("expected restored label %q; texts=%v", m1.Name, tt.Texts())
	}
}
