package nativeui

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
)

func TestTaskContextMenuSurvivesNowTickAndSnapshotUpdates(t *testing.T) {
	origTimeout := taskDiagRPCTimeout
	origLogFn := taskDiagLogPathFn
	taskDiagRPCTimeout = 50 * time.Millisecond
	taskDiagLogPathFn = func() string { return "" }
	t.Cleanup(func() {
		taskDiagRPCTimeout = origTimeout
		taskDiagLogPathFn = origLogFn
	})

	tmpDir := t.TempDir()
	outFile := filepath.Join(tmpDir, "diag.txt")
	actions := &stubDesktopActions{savePath: outFile}
	host, err := companion.NewHostService(companion.Options{
		ConfigDir: tmpDir,
		Actions:   actions,
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}

	app := NewAppState(nil, host, nil)
	activeDoc := 10
	baseNow := int64(1700000010000)
	app.NowTick.Set(baseNow)
	app.LocalOnboardingDismissed.Set(true)
	app.ActiveTab.Set(TabTasks)
	app.Snapshot.Set(&HostSnapshot{
		PluginVersion:    "0.4.1",
		ActiveDocumentID: &activeDoc,
		Settings:         HostSettingsSnapshot{Language: "zh"},
		Tasks: []SerializedTask{
			{
				TaskID:       "10_1700000000_target",
				DocumentID:   10,
				DocumentName: "doc-a.psd",
				TabType:      "create",
				ModelID:      "fal-flux-pro",
				Prompt:       "target running task",
				Status:       "running",
				Stage:        "generate",
				Progress:     20,
				TargetCount:  1,
				IsOpen:       true,
				CreatedAt:    baseNow - 5000,
			},
			{
				TaskID:       "10_1700000000_other",
				DocumentID:   10,
				DocumentName: "doc-a.psd",
				TabType:      "create",
				ModelID:      "fal-flux-pro",
				Prompt:       "other completed task",
				Status:       "completed",
				TargetCount:  1,
				IsOpen:       true,
				CreatedAt:    baseNow - 15000,
			},
		},
	})

	var rpcMu sync.Mutex
	var diagTaskIDs []string
	app.rpcSyncOverride = func(_ context.Context, method string, args any, out any) error {
		if method == "tasks.getDiagnosticContext" {
			if m, ok := args.(map[string]any); ok {
				if tid, ok := m["taskId"].(string); ok {
					rpcMu.Lock()
					diagTaskIDs = append(diagTaskIDs, tid)
					rpcMu.Unlock()
				}
			}
			// Simulate JS host timeout so BuildTaskDiagnosticReport uses the task snapshot passed in.
			return context.DeadlineExceeded
		}
		return json.Unmarshal([]byte(`{}`), out)
	}

	tt := ui.NewTester(NewNativeCompanionView(app), 380, 700)
	tt.Frame()

	// 1. Open context menu on target task card while it is running.
	if err := tt.RightClick("· target running task"); err != nil {
		t.Fatalf("right-click target task: %v", err)
	}
	tt.Advance(160 * time.Millisecond)
	if _, ok := tt.AccessByRole(ui.RoleMenuItem, "导出诊断日志…"); !ok {
		t.Fatalf("expected export diagnostic menu item right after opening; texts=%v", tt.Texts())
	}

	// 2. Simulate multiple NowTick beats while menu is open.
	for i := 1; i <= 3; i++ {
		app.NowTick.Set(baseNow + int64(i)*1000)
		tt.Advance(120 * time.Millisecond)
	}

	// 3. Simulate Snapshot updates: progress changes, another task added/removed, and target transitions running -> completed.
	completedAt := baseNow + 4000
	app.Snapshot.Set(&HostSnapshot{
		PluginVersion:    "0.4.1",
		ActiveDocumentID: &activeDoc,
		Settings:         HostSettingsSnapshot{Language: "zh"},
		Tasks: []SerializedTask{
			{
				TaskID:       "10_1700000000_newest",
				DocumentID:   10,
				DocumentName: "doc-a.psd",
				TabType:      "create",
				ModelID:      "fal-flux-pro",
				Prompt:       "newly added running task",
				Status:       "running",
				Stage:        "generate",
				Progress:     10,
				TargetCount:  1,
				IsOpen:       true,
				CreatedAt:    baseNow + 3500,
			},
			{
				TaskID:       "10_1700000000_target",
				DocumentID:   10,
				DocumentName: "doc-a.psd",
				TabType:      "create",
				ModelID:      "fal-flux-pro",
				Prompt:       "target running task",
				Status:       "completed",
				Progress:     100,
				TargetCount:  1,
				CompletedAt:  &completedAt,
				IsOpen:       true,
				CreatedAt:    baseNow - 5000,
			},
		},
	})
	tt.Advance(120 * time.Millisecond)

	// 4. Press menu item, fire both NowTick and Snapshot mid-click, then release: action must still run once.
	itemRect, ok := tt.Find("导出诊断日志…")
	if !ok {
		t.Fatalf("expected context menu to stay open across NowTick/Snapshot updates; texts=%v", tt.Texts())
	}
	center := itemRect.Center()
	tt.Press(center, 0)
	tt.Frame()

	app.NowTick.Set(baseNow + 5000)
	snapCopy := *app.Snapshot.Peek()
	snapCopy.Tasks = append([]SerializedTask(nil), snapCopy.Tasks...)
	snapCopy.Tasks[0].Progress = 55
	app.Snapshot.Set(&snapCopy)
	tt.Frame()

	tt.Release(center)
	tt.Advance(160 * time.Millisecond)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, statErr := os.Stat(outFile); statErr == nil && !app.IsPending("diag-export:10_1700000000_target") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	actions.mu.Lock()
	saveCalled := actions.saveCalled
	actions.mu.Unlock()
	if saveCalled != 1 {
		t.Fatalf("expected export save dialog to be called once, got %d", saveCalled)
	}

	rpcMu.Lock()
	gotIDs := append([]string(nil), diagTaskIDs...)
	rpcMu.Unlock()
	if len(gotIDs) != 1 || gotIDs[0] != "10_1700000000_target" {
		t.Fatalf("expected diagnostic RPC once for target task, got %v", gotIDs)
	}

	raw, rerr := os.ReadFile(outFile)
	if rerr != nil {
		t.Fatalf("read exported diagnostic report: %v", rerr)
	}
	if !strings.Contains(string(raw), "completed") {
		t.Fatalf("expected exported report to reflect latest completed status, got:\n%s", string(raw))
	}
	if _, stillOpen := tt.AccessByRole(ui.RoleMenuItem, "导出诊断日志…"); stillOpen {
		t.Fatalf("expected context menu to close after clicking item")
	}
}

func TestTaskContextMenuRemovedTaskClickIsSafeNoOp(t *testing.T) {
	tmpDir := t.TempDir()
	actions := &stubDesktopActions{savePath: filepath.Join(tmpDir, "should-not-write.txt")}
	host, err := companion.NewHostService(companion.Options{
		ConfigDir: tmpDir,
		Actions:   actions,
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}

	app := NewAppState(nil, host, nil)
	activeDoc := 10
	baseNow := int64(1700000010000)
	app.NowTick.Set(baseNow)
	app.LocalOnboardingDismissed.Set(true)
	app.ActiveTab.Set(TabTasks)
	app.Snapshot.Set(&HostSnapshot{
		PluginVersion:    "0.4.1",
		ActiveDocumentID: &activeDoc,
		Settings:         HostSettingsSnapshot{Language: "zh"},
		Tasks: []SerializedTask{
			{
				TaskID:       "10_1700000000_vanish",
				DocumentID:   10,
				DocumentName: "doc-a.psd",
				TabType:      "create",
				ModelID:      "fal-flux-pro",
				Prompt:       "vanishing task",
				Status:       "completed",
				TargetCount:  1,
				IsOpen:       true,
				CreatedAt:    baseNow - 5000,
			},
			{
				TaskID:       "10_1700000000_keep",
				DocumentID:   10,
				DocumentName: "doc-a.psd",
				TabType:      "create",
				ModelID:      "fal-flux-pro",
				Prompt:       "remaining task",
				Status:       "running",
				TargetCount:  1,
				IsOpen:       true,
				CreatedAt:    baseNow - 1000,
			},
		},
	})

	var rpcCalls int
	app.rpcOverride = func(_ string, _ any, _ any) error {
		rpcCalls++
		return nil
	}

	tt := ui.NewTester(NewNativeCompanionView(app), 380, 700)
	tt.Frame()

	if err := tt.RightClick("· vanishing task"); err != nil {
		t.Fatalf("right-click vanishing task: %v", err)
	}
	tt.Advance(160 * time.Millisecond)

	// Remove the target task from Snapshot while the menu is open.
	app.Snapshot.Set(&HostSnapshot{
		PluginVersion:    "0.4.1",
		ActiveDocumentID: &activeDoc,
		Settings:         HostSettingsSnapshot{Language: "zh"},
		Tasks: []SerializedTask{
			{
				TaskID:       "10_1700000000_keep",
				DocumentID:   10,
				DocumentName: "doc-a.psd",
				TabType:      "create",
				ModelID:      "fal-flux-pro",
				Prompt:       "remaining task",
				Status:       "running",
				TargetCount:  1,
				IsOpen:       true,
				CreatedAt:    baseNow - 1000,
			},
		},
	})
	tt.Advance(120 * time.Millisecond)

	if _, ok := tt.AccessByRole(ui.RoleMenuItem, "导出诊断日志…"); !ok {
		t.Fatalf("expected menu to remain open until clicked or dismissed")
	}
	if err := tt.Click("导出诊断日志…"); err != nil {
		t.Fatalf("click menu item for removed task: %v", err)
	}
	tt.Advance(160 * time.Millisecond)

	time.Sleep(50 * time.Millisecond)
	actions.mu.Lock()
	saveCalled := actions.saveCalled
	actions.mu.Unlock()
	if saveCalled != 0 {
		t.Fatalf("expected no export for removed task, got %d calls", saveCalled)
	}
	if rpcCalls != 0 {
		t.Fatalf("expected no RPC calls for removed task, got %d", rpcCalls)
	}
	if _, stillOpen := tt.AccessByRole(ui.RoleMenuItem, "导出诊断日志…"); stillOpen {
		t.Fatalf("expected context menu to close after clicking item for removed task")
	}
}

func TestTasksCardButtonsAndKeyboardMenuSurviveNowTick(t *testing.T) {
	app := NewAppState(nil, nil, nil)
	activeDoc := 10
	baseNow := int64(1700000010000)
	app.NowTick.Set(baseNow)
	app.LocalOnboardingDismissed.Set(true)
	app.ActiveTab.Set(TabTasks)
	app.Snapshot.Set(&HostSnapshot{
		PluginVersion:    "0.4.1",
		ActiveDocumentID: &activeDoc,
		Settings:         HostSettingsSnapshot{Language: "zh"},
		Tasks: []SerializedTask{
			{
				TaskID:           "10_1700000000_live",
				DocumentID:       10,
				DocumentName:     "doc-a.psd",
				TabType:          "create",
				ModelID:          "fal-flux-pro",
				Prompt:           "live ticking task",
				Status:           "running",
				Stage:            "generate",
				EstimatedSeconds: 20,
				TargetCount:      1,
				IsOpen:           true,
				CreatedAt:        baseNow - 2000,
			},
		},
	})

	var rpcMu sync.Mutex
	var calls []string
	app.rpcOverride = func(method string, args any, _ any) error {
		tid := ""
		if m, ok := args.(map[string]any); ok {
			tid, _ = m["taskId"].(string)
		}
		rpcMu.Lock()
		calls = append(calls, method+":"+tid)
		rpcMu.Unlock()
		return nil
	}

	tt := ui.NewTester(NewNativeCompanionView(app), 380, 700)
	tt.Frame()

	// 1. Card icon button must not drop clicks when NowTick fires between press and release,
	//    and live progress text must still update in-place.
	btnRect, ok := tt.Find("复制生成参数")
	if !ok {
		t.Fatalf("expected copy parameters icon button; texts=%v", tt.Texts())
	}
	tt.Press(btnRect.Center(), 0)
	tt.Frame()
	app.NowTick.Set(baseNow + 8000)
	tt.Frame()
	tt.Release(btnRect.Center())
	tt.Frame()

	rpcMu.Lock()
	gotCalls := append([]string(nil), calls...)
	rpcMu.Unlock()
	if len(gotCalls) != 1 || gotCalls[0] != "tasks.copyParameters:10_1700000000_live" {
		t.Fatalf("expected card button click to survive NowTick, got calls=%v", gotCalls)
	}
	if !tt.HasText("45%") {
		t.Fatalf("expected live progress text to update on NowTick to 45%%; texts=%v", tt.Texts())
	}

	// 2. Keyboard Shift+F10 while focus is inside the card opens that card's context menu.
	tt.Key(ui.Shift, ui.KeyF10)
	tt.Advance(160 * time.Millisecond)
	if _, ok := tt.AccessByRole(ui.RoleMenuItem, "导出诊断日志…"); !ok {
		t.Fatalf("expected Shift+F10 on focused card button to open context menu; texts=%v", tt.Texts())
	}
	tt.Key(0, ui.KeyEscape)
	tt.Advance(160 * time.Millisecond)

	// 3. Right-clicking outside any card (e.g. document header) must not open a card context menu.
	if err := tt.RightClick("doc-a.psd"); err != nil {
		t.Fatalf("right-click document header: %v", err)
	}
	tt.Advance(160 * time.Millisecond)
	if _, ok := tt.AccessByRole(ui.RoleMenuItem, "导出诊断日志…"); ok {
		t.Fatalf("expected no context menu when right-clicking outside a task card")
	}

	for _, u := range tt.Untracked() {
		if strings.Contains(u, "tasks_view.go") {
			t.Fatalf("unexpected untracked signal read in tasks_view.go: %s", u)
		}
	}
}

func TestTaskContextMenuCancelGenerateSkipsNonRunningTask(t *testing.T) {
	app := NewAppState(nil, nil, nil)
	activeDoc := 10
	baseNow := int64(1700000010000)
	app.NowTick.Set(baseNow)
	app.LocalOnboardingDismissed.Set(true)
	app.ActiveTab.Set(TabTasks)

	setTasks := func(tasks ...SerializedTask) {
		app.Snapshot.Set(&HostSnapshot{
			PluginVersion:    "0.4.1",
			ActiveDocumentID: &activeDoc,
			Settings:         HostSettingsSnapshot{Language: "zh"},
			Tasks:            tasks,
		})
	}
	makeTask := func(id, prompt, status string, offsetMs int64) SerializedTask {
		return SerializedTask{
			TaskID:       id,
			DocumentID:   10,
			DocumentName: "doc-a.psd",
			TabType:      "create",
			ModelID:      "fal-flux-pro",
			Prompt:       prompt,
			Status:       status,
			Stage:        "generate",
			TargetCount:  1,
			IsOpen:       true,
			CreatedAt:    baseNow - offsetMs,
		}
	}

	setTasks(
		makeTask("task-finish", "finishes while menu open", "running", 1000),
		makeTask("task-fail", "fails while menu open", "running", 2000),
		makeTask("task-stay", "stays running", "running", 3000),
	)

	var rpcMu sync.Mutex
	var calls []string
	app.rpcOverride = func(method string, args any, _ any) error {
		tid := ""
		if m, ok := args.(map[string]any); ok {
			tid, _ = m["taskId"].(string)
		}
		rpcMu.Lock()
		calls = append(calls, method+":"+tid)
		rpcMu.Unlock()
		return nil
	}

	cancelLabel := app.T("btn_cancel_generate")
	clearLabel := app.T("btn_clear_task")
	tt := ui.NewTester(NewNativeCompanionView(app), 380, 700)
	tt.Frame()

	// 1. Running task completes while menu is open -> clicking "cancel" must be a no-op.
	if err := tt.RightClick("· finishes while menu open"); err != nil {
		t.Fatalf("right-click task-finish: %v", err)
	}
	tt.Advance(160 * time.Millisecond)
	setTasks(
		makeTask("task-finish", "finishes while menu open", "completed", 1000),
		makeTask("task-fail", "fails while menu open", "running", 2000),
		makeTask("task-stay", "stays running", "running", 3000),
	)
	tt.Advance(120 * time.Millisecond)
	if err := tt.Click(cancelLabel); err != nil {
		t.Fatalf("click cancel after completion: %v", err)
	}
	tt.Advance(160 * time.Millisecond)

	// 2. Running task fails while menu is open -> clicking "cancel" must also be a no-op.
	if err := tt.RightClick("· fails while menu open"); err != nil {
		t.Fatalf("right-click task-fail: %v", err)
	}
	tt.Advance(160 * time.Millisecond)
	setTasks(
		makeTask("task-finish", "finishes while menu open", "completed", 1000),
		makeTask("task-fail", "fails while menu open", "failed", 2000),
		makeTask("task-stay", "stays running", "running", 3000),
	)
	tt.Advance(120 * time.Millisecond)
	if err := tt.Click(cancelLabel); err != nil {
		t.Fatalf("click cancel after failure: %v", err)
	}
	tt.Advance(160 * time.Millisecond)

	rpcMu.Lock()
	afterStale := append([]string(nil), calls...)
	rpcMu.Unlock()
	if len(afterStale) != 0 {
		t.Fatalf("expected no tasks.dismiss for completed/failed tasks via cancel item, got %v", afterStale)
	}

	// 3. Task still running -> clicking "cancel" still calls tasks.dismiss.
	if err := tt.RightClick("· stays running"); err != nil {
		t.Fatalf("right-click task-stay: %v", err)
	}
	tt.Advance(160 * time.Millisecond)
	if err := tt.Click(cancelLabel); err != nil {
		t.Fatalf("click cancel on still-running task: %v", err)
	}
	tt.Advance(160 * time.Millisecond)

	// 4. Finished task -> "clear task" still calls tasks.dismiss.
	if err := tt.RightClick("· finishes while menu open"); err != nil {
		t.Fatalf("right-click completed task-finish: %v", err)
	}
	tt.Advance(160 * time.Millisecond)
	if err := tt.Click(clearLabel); err != nil {
		t.Fatalf("click clear task on completed task: %v", err)
	}
	tt.Advance(160 * time.Millisecond)

	rpcMu.Lock()
	gotCalls := append([]string(nil), calls...)
	rpcMu.Unlock()
	want := []string{"tasks.dismiss:task-stay", "tasks.dismiss:task-finish"}
	if len(gotCalls) != len(want) || gotCalls[0] != want[0] || gotCalls[1] != want[1] {
		t.Fatalf("expected dismiss calls %v, got %v", want, gotCalls)
	}
}
