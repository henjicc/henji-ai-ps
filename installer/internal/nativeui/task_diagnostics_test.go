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

type stubDesktopActions struct {
	mu           sync.Mutex
	clipboard    string
	savePath     string
	saveErr      error
	saveCalled   int
	lastSaveName string
}

func (s *stubDesktopActions) OpenFiles(bool, []string) ([]string, error) { return nil, nil }
func (s *stubDesktopActions) OpenFolder() (string, error)                { return "", nil }
func (s *stubDesktopActions) SaveFile(suggestedName string, _ []string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.saveCalled++
	s.lastSaveName = suggestedName
	return s.savePath, s.saveErr
}
func (s *stubDesktopActions) ShowAlert(string) error    { return nil }
func (s *stubDesktopActions) OpenExternal(string) error { return nil }
func (s *stubDesktopActions) WriteClipboardText(text string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.clipboard = text
	return nil
}

func TestBuildTaskDiagnosticReportWhenJSHostTimesOut(t *testing.T) {
	origTimeout := taskDiagRPCTimeout
	origLogFn := taskDiagLogPathFn
	taskDiagRPCTimeout = 60 * time.Millisecond
	taskDiagLogPathFn = func() string { return "" }
	t.Cleanup(func() {
		taskDiagRPCTimeout = origTimeout
		taskDiagLogPathFn = origLogFn
	})

	tmpCfg := t.TempDir()
	actions := &stubDesktopActions{}
	host, err := companion.NewHostService(companion.Options{
		ConfigDir: tmpCfg,
		Actions:   actions,
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}

	// Write a persisted history.json so disk fallback can also recover trace on JS hang.
	histDir := host.HistoryDir()
	if err := os.MkdirAll(histDir, 0o700); err != nil {
		t.Fatalf("mkdir history: %v", err)
	}
	createdMs := time.Now().Add(-30 * time.Second).UnixMilli()
	histPayload := map[string]any{
		"version": 3,
		"savedAt": time.Now().UnixMilli(),
		"tasks": []map[string]any{
			{
				"task": map[string]any{
					"taskId":       "1_1700000000_hung99",
					"documentName": "private_client_file.psd",
					"prompt":       "SecretPromptTextNeverShow",
					"diagnostics": map[string]any{
						"providerId":     "fal",
						"providerTaskId": "fal-req-777",
						"totalEvents":    2,
						"droppedEvents":  0,
						"events": []map[string]any{
							{"ts": createdMs, "stage": "created", "detail": "create"},
							{"ts": createdMs + 500, "stage": "polling", "detail": "async"},
						},
					},
				},
				"results": []any{},
			},
		},
	}
	rawHist, _ := json.Marshal(histPayload)
	if err := os.WriteFile(filepath.Join(histDir, "history.json"), rawHist, 0o600); err != nil {
		t.Fatalf("write history.json: %v", err)
	}

	app := NewAppState(nil, host, nil)
	app.Snapshot.Set(&HostSnapshot{
		PluginVersion: "0.4.1",
		AllModels: []SerializedModelSummary{
			{ID: "fal-flux-pro", Name: "Flux Pro", Provider: "fal.ai", ProviderID: "fal"},
		},
	})
	app.BridgeStatus.Set(companion.BridgeStatus{
		Connected:     true,
		PSVersion:     "27.3.0",
		BridgeVersion: "0.4.1",
	})
	// Simulate hung JS host that blocks until context expires.
	app.rpcSyncOverride = func(ctx context.Context, _ string, _ any, _ any) error {
		<-ctx.Done()
		return ctx.Err()
	}

	task := SerializedTask{
		TaskID:       "1_1700000000_hung99",
		TabType:      "create",
		ModelID:      "fal-flux-pro",
		DocumentName: "private_client_file.psd",
		Prompt:       "SecretPromptTextNeverShow",
		Status:       "running",
		Stage:        "generate",
		CreatedAt:    createdMs,
		TargetCount:  1,
	}

	start := time.Now()
	report := BuildTaskDiagnosticReport(context.Background(), app, task)
	elapsed := time.Since(start)
	if elapsed > 2*time.Second {
		t.Fatalf("expected fast timeout fallback, took %v", elapsed)
	}

	for _, want := range []string{
		"脚本引擎未响应",
		"1_1700000000_hung99",
		"fal-req-777",
		"polling (async)",
		"promptChars: 25",
	} {
		if !strings.Contains(report, want) {
			t.Errorf("timeout fallback report missing %q\n%s", want, report)
		}
	}
	for _, forbidden := range []string{"SecretPromptTextNeverShow", "private_client_file.psd"} {
		if strings.Contains(report, forbidden) {
			t.Errorf("timeout fallback report leaked %q", forbidden)
		}
	}
}

func TestExportTaskDiagnosticReportCancelAndWrite(t *testing.T) {
	origTimeout := taskDiagRPCTimeout
	origLogFn := taskDiagLogPathFn
	taskDiagRPCTimeout = 50 * time.Millisecond
	taskDiagLogPathFn = func() string { return "" }
	t.Cleanup(func() {
		taskDiagRPCTimeout = origTimeout
		taskDiagLogPathFn = origLogFn
	})

	tmpDir := t.TempDir()
	actions := &stubDesktopActions{savePath: ""} // Empty path simulates user cancelling save dialog
	host, err := companion.NewHostService(companion.Options{
		ConfigDir: tmpDir,
		Actions:   actions,
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}

	app := NewAppState(nil, host, nil)
	app.Snapshot.Set(&HostSnapshot{PluginVersion: "0.4.1"})
	app.rpcSyncOverride = func(_ context.Context, _ string, _ any, out any) error {
		return json.Unmarshal([]byte(`{"taskId":"2_1700000000_old123","tabType":"upscale","modelId":"fal-seedvr","providerId":"fal","status":"completed","createdAt":1700000000000,"promptChars":0,"hasTrace":false}`), out)
	}

	task := SerializedTask{
		TaskID:    "2_1700000000_old123",
		TabType:   "upscale",
		ModelID:   "fal-seedvr",
		Status:    "completed",
		CreatedAt: 1700000000000,
	}

	// 1. Cancel save dialog: no error toast should be pushed.
	exportTaskDiagnosticReport(app, task)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if !app.IsPending("diag-export:" + task.TaskID) {
			actions.mu.Lock()
			called := actions.saveCalled
			actions.mu.Unlock()
			if called > 0 {
				break
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	for _, toast := range app.Toasts.Peek() {
		if toast.Tone == "error" {
			t.Fatalf("unexpected error toast on cancel: %+v", toast)
		}
	}

	// 2. Confirm save dialog: writes UTF-8 report with legacy no-trace notice.
	outFile := filepath.Join(tmpDir, "exported.txt")
	actions.mu.Lock()
	actions.savePath = outFile
	actions.mu.Unlock()

	exportTaskDiagnosticReport(app, task)
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, statErr := os.Stat(outFile); statErr == nil && !app.IsPending("diag-export:"+task.TaskID) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	raw, rerr := os.ReadFile(outFile)
	if rerr != nil {
		t.Fatalf("expected exported report file: %v", rerr)
	}
	text := string(raw)
	if !strings.Contains(text, "无过程记录") {
		t.Fatalf("expected legacy no-trace note in exported report:\n%s", text)
	}
	if !strings.HasSuffix(actions.lastSaveName, ".txt") || !strings.Contains(actions.lastSaveName, "old123") {
		t.Fatalf("unexpected suggested filename: %q", actions.lastSaveName)
	}
}

func TestTaskContextMenuItemsByState(t *testing.T) {
	app := NewAppState(nil, nil, nil)
	activeDoc := 10
	app.LocalOnboardingDismissed.Set(true)
	app.ActiveTab.Set(TabTasks)
	app.Snapshot.Set(&HostSnapshot{
		ActiveDocumentID: &activeDoc,
		Settings:         HostSettingsSnapshot{Language: "zh"},
		Tasks: []SerializedTask{
			{
				TaskID:       "10_1700000000_run001",
				DocumentID:   10,
				DocumentName: "doc-a.psd",
				TabType:      "create",
				ModelID:      "fal-flux-pro",
				Prompt:       "running task prompt",
				Status:       "running",
				IsOpen:       true,
				CreatedAt:    time.Now().UnixMilli(),
			},
			{
				TaskID:        "11_1700000000_chk002",
				DocumentID:    11,
				DocumentName:  "doc-b.psd",
				TabType:       "create",
				ModelID:       "fal-flux-pro",
				Prompt:        "failed task prompt",
				Status:        "failed",
				HasCheckpoint: true,
				IsOpen:        true,
				CreatedAt:     time.Now().Add(-time.Minute).UnixMilli(),
			},
		},
	})

	tt := ui.NewTester(NewNativeCompanionView(app), 360, 680)
	tt.Frame()

	// Right-click running task card -> Cancel + diagnostic items
	if err := tt.RightClick("· running task prompt"); err != nil {
		t.Fatalf("right-click running task: %v", err)
	}
	tt.Advance(160 * time.Millisecond)
	for _, want := range []string{"复制提示词", "恢复参数与选区", "复制生成参数", "取消生成", "复制诊断日志", "导出诊断日志…"} {
		if _, ok := tt.AccessByRole(ui.RoleMenuItem, want); !ok {
			t.Errorf("running task context menu missing item %q", want)
		}
	}
	tt.Key(0, ui.KeyEscape)
	tt.Advance(120 * time.Millisecond)

	// Right-click failed task with checkpoint on another open doc -> Switch doc + Resume + Clear + diagnostic items
	if err := tt.RightClick("· failed task prompt"); err != nil {
		t.Fatalf("right-click failed task: %v", err)
	}
	tt.Advance(160 * time.Millisecond)
	for _, want := range []string{"复制提示词", "切换到该文档", "继续查询结果", "清除任务", "复制诊断日志", "导出诊断日志…"} {
		if _, ok := tt.AccessByRole(ui.RoleMenuItem, want); !ok {
			t.Errorf("failed task context menu missing item %q", want)
		}
	}
}
