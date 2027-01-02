package nativeui

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/applog"
	"github.com/henjicc/henji-ai-ps/installer/internal/diagnostics"
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
)

// Package-level hooks for deterministic unit testing.
var (
	taskDiagRPCTimeout = 3 * time.Second
	taskDiagLogPathFn  = applog.Path
)

type jsTaskDiagnosticRecord struct {
	ProviderID         string                       `json:"providerId,omitempty"`
	ProviderTaskID     string                       `json:"providerTaskId,omitempty"`
	ComfyPromptID      string                       `json:"comfyPromptId,omitempty"`
	ComfyWorkflowID    string                       `json:"comfyWorkflowId,omitempty"`
	ComfyErrorNodeID   string                       `json:"comfyErrorNodeId,omitempty"`
	ComfyErrorNodeName string                       `json:"comfyErrorNodeName,omitempty"`
	ComfyErrorNodeType string                       `json:"comfyErrorNodeType,omitempty"`
	HTTPStatus         int                          `json:"httpStatus,omitempty"`
	ErrorCode           string                       `json:"errorCode,omitempty"`
	ErrorDetail         string                       `json:"errorDetail,omitempty"`
	ErrorStack          string                       `json:"errorStack,omitempty"`
	LastPlacementStatus string                       `json:"lastPlacementStatus,omitempty"`
	LastPlacementAction string                       `json:"lastPlacementAction,omitempty"`
	LastPlacementAt     *int64                       `json:"lastPlacementAt,omitempty"`
	LastPlacementError  string                       `json:"lastPlacementError,omitempty"`
	LastPlacementStack  string                       `json:"lastPlacementStack,omitempty"`
	InputWidth         int                          `json:"inputWidth,omitempty"`
	InputHeight        int                          `json:"inputHeight,omitempty"`
	RefImageCount      int                          `json:"refImageCount,omitempty"`
	OutputCount        int                          `json:"outputCount,omitempty"`
	OutputWidth        int                          `json:"outputWidth,omitempty"`
	OutputHeight       int                          `json:"outputHeight,omitempty"`
	OutputBytes        int64                        `json:"outputBytes,omitempty"`
	TotalEvents        int                          `json:"totalEvents"`
	DroppedEvents      int                          `json:"droppedEvents"`
	Events             []diagnostics.TaskTraceEvent `json:"events"`
}

type jsTaskDiagnosticContext struct {
	TaskID              string                   `json:"taskId"`
	TabType             string                   `json:"tabType"`
	AttachCanvas        *bool                    `json:"attachCanvas,omitempty"`
	ModelID             string                   `json:"modelId"`
	ModelName           string                   `json:"modelName,omitempty"`
	ProviderID          string                   `json:"providerId"`
	ProviderName        string                   `json:"providerName,omitempty"`
	Status              string                   `json:"status"`
	Stage               string                   `json:"stage,omitempty"`
	Progress            float64                  `json:"progress"`
	CreatedAt           int64                    `json:"createdAt"`
	CompletedAt         *int64                   `json:"completedAt"`
	Interrupted         bool                     `json:"interrupted,omitempty"`
	HasCheckpoint       bool                     `json:"hasCheckpoint"`
	CheckpointEngine    string                   `json:"checkpointEngine,omitempty"`
	TargetCount         int                      `json:"targetCount"`
	FailedSubtasks      int                      `json:"failedSubtasks"`
	ResultCount         int                      `json:"resultCount"`
	PromptChars         int                      `json:"promptChars"`
	NegativePromptChars int                      `json:"negativePromptChars,omitempty"`
	SafeParams          map[string]any           `json:"safeParams,omitempty"`
	LiveState           *SerializedTaskLiveState `json:"liveState,omitempty"`
	ToolResultKind      string                   `json:"toolResultKind,omitempty"`
	ErrorMessage        string                   `json:"errorMessage"`
	DocumentWidth       int                      `json:"documentWidth,omitempty"`
	DocumentHeight      int                      `json:"documentHeight,omitempty"`
	SelectionWidth      int                      `json:"selectionWidth,omitempty"`
	SelectionHeight     int                      `json:"selectionHeight,omitempty"`
	OutputDestination   string                   `json:"outputDestination,omitempty"`
	OutputAspectRatio   string                   `json:"outputAspectRatio,omitempty"`
	MaskMode            string                   `json:"maskMode,omitempty"`
	Feather             *int                     `json:"feather,omitempty"`
	HasTrace            bool                     `json:"hasTrace"`
	Diagnostics         *jsTaskDiagnosticRecord  `json:"diagnostics,omitempty"`
}

type diskHistoryFile struct {
	Tasks []diskPersistedTask `json:"tasks"`
}

type diskPersistedTask struct {
	Task struct {
		TaskID            string                  `json:"taskId"`
		DocumentName      string                  `json:"documentName"`
		DocumentWidth     int                     `json:"documentWidth"`
		DocumentHeight    int                     `json:"documentHeight"`
		OutputDestination string                  `json:"outputDestination"`
		OutputAspectRatio string                  `json:"outputAspectRatio"`
		MaskMode          string                  `json:"maskMode"`
		Feather           *int                    `json:"feather"`
		Prompt            string                  `json:"prompt"`
		ErrorMessage      string                  `json:"errorMessage"`
		GenerationOptions map[string]any          `json:"generationOptions"`
		Diagnostics       *jsTaskDiagnosticRecord `json:"diagnostics"`
	} `json:"task"`
	Results []struct {
		FileName string `json:"fileName"`
	} `json:"results"`
}

// BuildTaskDiagnosticReport assembles a complete sanitized diagnostic report on the Go side.
// It queries the JS host with a short timeout (~3s) and degrades cleanly to Go snapshots,
// persisted history.json (if present), and companion.log when QuickJS is unresponsive.
func BuildTaskDiagnosticReport(ctx context.Context, a *AppState, task SerializedTask) string {
	if ctx == nil {
		ctx = context.Background()
	}
	now := time.Now()
	snap := a.Snapshot.Peek()
	bridge := a.BridgeStatus.Peek()

	appVer := ""
	comfyEndpoint := ""
	if snap != nil {
		appVer = snap.PluginVersion
		comfyEndpoint = strings.TrimSpace(snap.Settings.ComfyConfig.BaseURL)
	}

	redactLiterals := make([]string, 0, 4)
	if strings.TrimSpace(task.Prompt) != "" {
		redactLiterals = append(redactLiterals, task.Prompt)
	}
	if strings.TrimSpace(task.DocumentName) != "" {
		redactLiterals = append(redactLiterals, task.DocumentName)
	}

	in := diagnostics.TaskReportInput{
		Now:        now,
		AppVersion: appVer,
		Platform:   updater.CurrentInstallerPlatformKey(),
		SystemSnapshot: diagnostics.SnapshotInput{
			AppVersion:    appVer,
			Platform:      updater.CurrentInstallerPlatformKey(),
			ComfyEndpoint: comfyEndpoint,
		},
		Bridge: diagnostics.TaskBridgeInfo{
			Connected:      bridge.Connected,
			PSVersion:      bridge.PSVersion,
			BridgeVersion:  bridge.BridgeVersion,
			BridgeOutdated: bridge.BridgeOutdated,
			Displaced:      bridge.Displaced,
			Theme:          bridge.Theme,
			Error:          bridge.Error,
		},
		TaskID:           task.TaskID,
		TabType:          task.TabType,
		AttachCanvas:     task.AttachCanvas,
		ModelID:          task.ModelID,
		Status:           task.Status,
		CurrentStage:     deriveSnapshotStage(task),
		Progress:         task.Progress,
		CreatedAtMs:      task.CreatedAt,
		CompletedAtMs:    task.CompletedAt,
		Interrupted:      task.Interrupted,
		HasCheckpoint:    task.HasCheckpoint,
		TargetCount:      max(1, task.TargetCount),
		FailedSubtasks:   task.FailedSubtasks,
		ResultCount:      len(task.ResultURLs),
		PromptChars:      len([]rune(task.Prompt)),
		ToolResultKind:   task.ToolResultKind,
		ErrorMessage:     task.ErrorMessage,
		CompanionLogPath: taskDiagLogPathFn(),
	}

	// Enrich model/provider label from Go snapshot if available.
	if snap != nil {
		for _, m := range snap.AllModels {
			if m.ID == task.ModelID {
				in.ModelName = m.Name
				in.ProviderID = m.ProviderID
				in.ProviderName = m.Provider
				break
			}
		}
	}

	// Query JS host with short timeout so hung/stuck JS never blocks export.
	timeout := taskDiagRPCTimeout
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	rpcCtx, cancel := context.WithTimeout(ctx, timeout)
	var jsCtx jsTaskDiagnosticContext
	rpcErr := a.RPCSync(rpcCtx, "tasks.getDiagnosticContext", map[string]any{"taskId": task.TaskID}, &jsCtx)
	cancel()

	if rpcErr == nil && jsCtx.TaskID != "" {
		applyJSDiagnosticContext(&in, &jsCtx)
	} else if rpcErr != nil {
		if errors.Is(rpcErr, context.DeadlineExceeded) || errors.Is(rpcCtx.Err(), context.DeadlineExceeded) {
			in.JSHostUnresponsive = true
		} else {
			in.JSHostError = rpcErr.Error()
		}
		// Best-effort read-only disk fallback from history.json so persisted traces survive JS hang.
		if a.Host != nil && strings.TrimSpace(a.Host.HistoryDir()) != "" {
			if diskTask, totalBytes, ok := readTaskFromHistoryDisk(a.Host.HistoryDir(), task.TaskID); ok {
				in.RecoveredFromDisk = true
				applyDiskFallback(&in, diskTask, totalBytes, &redactLiterals)
			}
		}
	}

	// Sum persisted output file bytes from HistoryDir if still unknown.
	if in.OutputBytes <= 0 && a.Host != nil && strings.TrimSpace(a.Host.HistoryDir()) != "" {
		if _, totalBytes, ok := readTaskFromHistoryDisk(a.Host.HistoryDir(), task.TaskID); ok && totalBytes > 0 {
			in.OutputBytes = totalBytes
		}
	}

	// Merge Go-side thumbnail decode trace if ImageCache recorded one for this task.
	if a.Images != nil {
		if tr, ok := a.Images.ThumbnailTraceForTask(task.TaskID); ok {
			dur := tr.DurationMs
			detail := "ok"
			if tr.Err != "" {
				detail = "error: " + tr.Err
			}
			meta := map[string]any{}
			if tr.Width > 0 && tr.Height > 0 {
				meta["width"] = tr.Width
				meta["height"] = tr.Height
				if in.OutputWidth <= 0 {
					in.OutputWidth = tr.Width
					in.OutputHeight = tr.Height
				}
			}
			in.Events = append(in.Events, diagnostics.TaskTraceEvent{
				Ts:         tr.Ts,
				Stage:      "thumbnail",
				Detail:     detail,
				DurationMs: &dur,
				Meta:       meta,
			})
			in.HasTrace = true
			if in.TotalEvents < len(in.Events) {
				in.TotalEvents = len(in.Events) + in.DroppedEvent
			}
		}
	}

	in.RedactLiterals = redactLiterals
	return diagnostics.BuildTaskReport(ctx, in)
}

func deriveSnapshotStage(task SerializedTask) string {
	if task.LiveState != nil {
		if task.LiveState.Stage != "" {
			return task.LiveState.Stage
		}
		if task.LiveState.Phase != "" {
			return task.LiveState.Phase
		}
	}
	if task.Stage != "" {
		return task.Stage
	}
	return task.Status
}

func applyJSDiagnosticContext(in *diagnostics.TaskReportInput, js *jsTaskDiagnosticContext) {
	if js.ModelName != "" {
		in.ModelName = js.ModelName
	}
	if js.ProviderID != "" {
		in.ProviderID = js.ProviderID
	}
	if js.ProviderName != "" {
		in.ProviderName = js.ProviderName
	}
	if js.Status != "" {
		in.Status = js.Status
	}
	if js.Stage != "" && in.CurrentStage == "" {
		in.CurrentStage = js.Stage
	}
	if js.LiveState != nil {
		if js.LiveState.Stage != "" {
			in.CurrentStage = js.LiveState.Stage
		} else if js.LiveState.Phase != "" {
			in.CurrentStage = js.LiveState.Phase
		}
	}
	if js.CompletedAt != nil {
		in.CompletedAtMs = js.CompletedAt
	}
	in.Interrupted = js.Interrupted
	in.HasCheckpoint = js.HasCheckpoint
	in.CheckpointEngine = js.CheckpointEngine
	if js.TargetCount > 0 {
		in.TargetCount = js.TargetCount
	}
	in.FailedSubtasks = js.FailedSubtasks
	if js.ResultCount > 0 {
		in.ResultCount = js.ResultCount
	}
	if js.PromptChars > 0 {
		in.PromptChars = js.PromptChars
	}
	in.NegativePromptChars = js.NegativePromptChars
	in.SafeParams = js.SafeParams
	if js.ToolResultKind != "" {
		in.ToolResultKind = js.ToolResultKind
	}
	if js.ErrorMessage != "" {
		in.ErrorMessage = js.ErrorMessage
	}
	in.DocumentWidth = js.DocumentWidth
	in.DocumentHeight = js.DocumentHeight
	in.SelectionWidth = js.SelectionWidth
	in.SelectionHeight = js.SelectionHeight
	in.OutputDestination = js.OutputDestination
	in.OutputAspectRatio = js.OutputAspectRatio
	in.MaskMode = js.MaskMode
	in.Feather = js.Feather
	in.HasTrace = js.HasTrace

	if d := js.Diagnostics; d != nil {
		applyDiagnosticRecord(in, d)
	}
}

func applyDiagnosticRecord(in *diagnostics.TaskReportInput, d *jsTaskDiagnosticRecord) {
	if d.ProviderID != "" {
		in.ProviderID = d.ProviderID
	}
	if d.ProviderTaskID != "" {
		in.ProviderTaskID = d.ProviderTaskID
	}
	if d.ComfyPromptID != "" {
		in.ComfyPromptID = d.ComfyPromptID
	}
	if d.ComfyWorkflowID != "" {
		in.ComfyWorkflowID = d.ComfyWorkflowID
	}
	if d.ComfyErrorNodeID != "" {
		in.ComfyErrorNodeID = d.ComfyErrorNodeID
	}
	if d.ComfyErrorNodeName != "" {
		in.ComfyErrorNodeName = d.ComfyErrorNodeName
	}
	if d.ComfyErrorNodeType != "" {
		in.ComfyErrorNodeType = d.ComfyErrorNodeType
	}
	if d.HTTPStatus > 0 {
		in.HTTPStatus = d.HTTPStatus
	}
	if d.ErrorCode != "" {
		in.ErrorCode = d.ErrorCode
	}
	if d.ErrorDetail != "" {
		in.ErrorDetail = d.ErrorDetail
	}
	if d.ErrorStack != "" {
		in.ErrorStack = d.ErrorStack
	}
	if d.LastPlacementStatus != "" {
		in.LastPlacementStatus = d.LastPlacementStatus
	}
	if d.LastPlacementAction != "" {
		in.LastPlacementAction = d.LastPlacementAction
	}
	if d.LastPlacementAt != nil {
		in.LastPlacementAtMs = d.LastPlacementAt
	}
	if d.LastPlacementError != "" {
		in.LastPlacementError = d.LastPlacementError
	}
	if d.LastPlacementStack != "" {
		in.LastPlacementStack = d.LastPlacementStack
	}
	if d.InputWidth > 0 {
		in.InputWidth = d.InputWidth
		in.InputHeight = d.InputHeight
	}
	if d.RefImageCount > 0 {
		in.RefImageCount = d.RefImageCount
	}
	if d.OutputCount > 0 && in.ResultCount == 0 {
		in.ResultCount = d.OutputCount
	}
	if d.OutputWidth > 0 {
		in.OutputWidth = d.OutputWidth
		in.OutputHeight = d.OutputHeight
	}
	if d.OutputBytes > 0 {
		in.OutputBytes = d.OutputBytes
	}
	if len(d.Events) > 0 {
		in.Events = append([]diagnostics.TaskTraceEvent(nil), d.Events...)
		in.HasTrace = true
		in.TotalEvents = d.TotalEvents
		in.DroppedEvent = d.DroppedEvents
		last := d.Events[len(d.Events)-1]
		if last.Detail != "" {
			in.CurrentStage = last.Stage + " (" + last.Detail + ")"
		} else if last.Stage != "" {
			in.CurrentStage = last.Stage
		}
	}
}

func applyDiskFallback(in *diagnostics.TaskReportInput, entry *diskPersistedTask, totalBytes int64, redactLiterals *[]string) {
	if entry == nil {
		return
	}
	if strings.TrimSpace(entry.Task.Prompt) != "" {
		*redactLiterals = append(*redactLiterals, entry.Task.Prompt)
		if in.PromptChars == 0 {
			in.PromptChars = len([]rune(entry.Task.Prompt))
		}
	}
	if strings.TrimSpace(entry.Task.DocumentName) != "" {
		*redactLiterals = append(*redactLiterals, entry.Task.DocumentName)
	}
	if entry.Task.DocumentWidth > 0 && in.DocumentWidth == 0 {
		in.DocumentWidth = entry.Task.DocumentWidth
		in.DocumentHeight = entry.Task.DocumentHeight
	}
	if entry.Task.OutputDestination != "" && in.OutputDestination == "" {
		in.OutputDestination = entry.Task.OutputDestination
	}
	if entry.Task.OutputAspectRatio != "" && in.OutputAspectRatio == "" {
		in.OutputAspectRatio = entry.Task.OutputAspectRatio
	}
	if entry.Task.MaskMode != "" && in.MaskMode == "" {
		in.MaskMode = entry.Task.MaskMode
	}
	if entry.Task.Feather != nil && in.Feather == nil {
		in.Feather = entry.Task.Feather
	}
	if entry.Task.ErrorMessage != "" && in.ErrorMessage == "" {
		in.ErrorMessage = entry.Task.ErrorMessage
	}
	if len(entry.Task.GenerationOptions) > 0 && len(in.SafeParams) == 0 {
		if neg, ok := entry.Task.GenerationOptions["negativePrompt"].(string); ok && strings.TrimSpace(neg) != "" {
			*redactLiterals = append(*redactLiterals, neg)
			in.NegativePromptChars = len([]rune(neg))
		}
		in.SafeParams = entry.Task.GenerationOptions
	}
	if totalBytes > 0 && in.OutputBytes <= 0 {
		in.OutputBytes = totalBytes
	}
	if entry.Task.Diagnostics != nil {
		applyDiagnosticRecord(in, entry.Task.Diagnostics)
	}
}

func readTaskFromHistoryDisk(historyDir, taskID string) (*diskPersistedTask, int64, bool) {
	if strings.TrimSpace(historyDir) == "" || strings.TrimSpace(taskID) == "" {
		return nil, 0, false
	}
	candidates := []string{
		filepath.Join(historyDir, "history.json"),
		filepath.Join(historyDir, "history.backup.json"),
	}
	for _, p := range candidates {
		raw, err := os.ReadFile(p)
		if err != nil || len(raw) == 0 {
			continue
		}
		var hist diskHistoryFile
		if json.Unmarshal(raw, &hist) != nil {
			continue
		}
		for i := range hist.Tasks {
			if hist.Tasks[i].Task.TaskID == taskID {
				entry := &hist.Tasks[i]
				var totalBytes int64
				for _, res := range entry.Results {
					if res.FileName == "" || strings.ContainsAny(res.FileName, `/\`) {
						continue
					}
					if st, serr := os.Stat(filepath.Join(historyDir, res.FileName)); serr == nil && !st.IsDir() {
						totalBytes += st.Size()
					}
				}
				return entry, totalBytes, true
			}
		}
	}
	return nil, 0, false
}

// copyTaskDiagnosticReport builds the report asynchronously and copies it to clipboard.
func copyTaskDiagnosticReport(a *AppState, task SerializedTask) {
	key := "diag-copy:" + task.TaskID
	a.RunPending(key, func() error {
		report := BuildTaskDiagnosticReport(context.Background(), a, task)
		if a.Host == nil {
			return errors.New(a.T("task_diag_copy_failed"))
		}
		if err := a.Host.ClipboardWriteText(report); err != nil {
			applog.Warn("diag", "copy task report failed: %v", err)
			return errors.New(a.T("task_diag_copy_failed"))
		}
		a.PushToast("success", a.T("task_diag_copied"))
		return nil
	})
}

// exportTaskDiagnosticReport builds the report asynchronously and saves it as a UTF-8 .txt file.
// Cancelling the native save dialog returns cleanly without an error toast.
func exportTaskDiagnosticReport(a *AppState, task SerializedTask) {
	key := "diag-export:" + task.TaskID
	a.RunPending(key, func() error {
		if a.Host == nil {
			return errors.New(a.T("task_diag_export_failed"))
		}
		report := BuildTaskDiagnosticReport(context.Background(), a, task)
		suggested := diagnostics.BuildTaskExportFilename(task.TaskID, time.Now())
		entry, err := a.Host.DialogSaveFile(suggested, []string{"txt"})
		if err != nil {
			applog.Warn("diag", "export task report dialog failed: %v", err)
			return errors.New(a.T("task_diag_export_failed"))
		}
		if entry == nil || strings.TrimSpace(entry.NativePath) == "" {
			return nil
		}
		if werr := os.WriteFile(entry.NativePath, []byte(report), 0o600); werr != nil {
			applog.Warn("diag", "export task report write failed: %v", werr)
			return errors.New(a.T("task_diag_export_failed"))
		}
		a.PushToast("success", a.T("task_diag_exported"))
		return nil
	})
}

// copyTaskPromptText writes task.Prompt to the clipboard asynchronously with toast feedback.
func copyTaskPromptText(a *AppState, prompt string) {
	if strings.TrimSpace(prompt) == "" {
		return
	}
	go func() {
		if a.Host == nil {
			a.PushToast("error", a.T("error_copy_failed"))
			return
		}
		if err := a.Host.ClipboardWriteText(prompt); err != nil {
			a.PushToast("error", err.Error())
			return
		}
		a.PushToast("success", a.T("toast_prompt_copied"))
	}()
}
