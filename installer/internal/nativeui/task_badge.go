package nativeui

import (
	"fmt"
	"math"
	"strings"
	"time"
)

// TaskBadgeKind mirrors src/webview/utils/taskBadge.ts TaskBadgeKind.
type TaskBadgeKind string

const (
	TaskBadgeNone      TaskBadgeKind = "none"
	TaskBadgeRunning   TaskBadgeKind = "running"
	TaskBadgeCompleted TaskBadgeKind = "completed"
	TaskBadgeFailed    TaskBadgeKind = "failed"
)

// TaskAttentionState mirrors TaskAttentionState in taskBadge.ts.
type TaskAttentionState struct {
	Initialized        bool
	KnownStatusByID    map[string]string
	UnreadCompletedIDs []string
	UnreadFailedIDs    []string
	LatestHighlightID  string
}

// TaskBadgeSummary mirrors TaskBadgeSummary in taskBadge.ts.
type TaskBadgeSummary struct {
	RunningCount         int
	ActiveTaskCount      int
	QueuedTaskCount      int
	UnreadCompletedCount int
	UnreadFailedCount    int
	BadgeKind            TaskBadgeKind
	BadgeCount           int
	PrimaryRunningTask   *SerializedTask
	HighlightTask        *SerializedTask
}

// IsTaskQueuedOnly mirrors isTaskQueuedOnly in taskBadge.ts.
func IsTaskQueuedOnly(task SerializedTask) bool {
	live := task.LiveState
	if live == nil {
		return false
	}
	if live.ActiveSlots != nil {
		queued := 0
		if live.QueuedSlots != nil {
			queued = *live.QueuedSlots
		}
		return *live.ActiveSlots == 0 && queued > 0
	}
	st := live.Stage
	if st == "" {
		st = live.Phase
	}
	return st == "queued"
}

// ComputeLiveTaskProgress mirrors computeLiveTaskProgress in taskBadge.ts.
func ComputeLiveTaskProgress(task SerializedTask, nowMs int64) int {
	if task.Stage == "capture" {
		return 5
	}
	live := task.LiveState
	targetCount := 1
	if live != nil && live.TargetCount != nil && *live.TargetCount > 1 {
		targetCount = *live.TargetCount
	} else if task.TargetCount > 1 {
		targetCount = task.TargetCount
	}

	completedCount := min(targetCount, len(task.ResultURLs))
	if live != nil && live.CompletedCount != nil {
		completedCount = *live.CompletedCount
	}
	failedCount := task.FailedSubtasks
	if live != nil && live.FailedCount != nil {
		failedCount = *live.FailedCount
	}

	if IsTaskQueuedOnly(task) {
		if targetCount > 1 && completedCount+failedCount > 0 {
			pct := int(math.Round(float64(completedCount+failedCount) / float64(targetCount) * 100))
			return max(5, min(99, pct))
		}
		return 5
	}

	if targetCount > 1 {
		activeSlots := 0
		if live != nil && live.ActiveSlots != nil {
			activeSlots = *live.ActiveSlots
		}
		if completedCount == 0 && failedCount == 0 && activeSlots == 0 {
			if live != nil && live.Progress != nil {
				return max(5, min(99, int(math.Round(*live.Progress))))
			}
			return 5
		}
		ratio := (float64(completedCount+failedCount) + float64(activeSlots)*0.35) / float64(targetCount)
		return max(5, min(99, int(math.Round(ratio*100))))
	}

	if live != nil && live.Progress != nil {
		return max(0, min(99, int(math.Round(*live.Progress))))
	}
	if strings.HasPrefix(task.ModelID, "comfyui:") {
		return max(5, min(95, int(math.Round(task.Progress))))
	}
	elapsed := max(int64(0), (nowMs-task.CreatedAt)/1000)
	est := math.Max(10, task.EstimatedSeconds)
	if est <= 0 {
		est = 60
	}
	p := int(math.Round(float64(elapsed) / est * 90))
	return min(95, max(int(math.Round(task.Progress)), p))
}

// ClearTaskAttention clears unread completed/failed task highlights.
func ClearTaskAttention(prev TaskAttentionState) TaskAttentionState {
	prev.UnreadCompletedIDs = nil
	prev.UnreadFailedIDs = nil
	prev.LatestHighlightID = ""
	return prev
}

// ReconcileTaskAttention mirrors reconcileTaskAttention in taskBadge.ts.
func ReconcileTaskAttention(prev TaskAttentionState, tasks []SerializedTask, viewingTasksTab bool) TaskAttentionState {
	nextKnown := make(map[string]string, len(tasks))
	liveIDs := make(map[string]bool, len(tasks))
	for _, tk := range tasks {
		nextKnown[tk.TaskID] = tk.Status
		liveIDs[tk.TaskID] = true
	}
	if !prev.Initialized || viewingTasksTab {
		return TaskAttentionState{
			Initialized:     true,
			KnownStatusByID: nextKnown,
		}
	}
	compSet := map[string]bool{}
	for _, id := range prev.UnreadCompletedIDs {
		if liveIDs[id] {
			compSet[id] = true
		}
	}
	failSet := map[string]bool{}
	for _, id := range prev.UnreadFailedIDs {
		if liveIDs[id] {
			failSet[id] = true
		}
	}
	highlight := ""
	if prev.LatestHighlightID != "" && liveIDs[prev.LatestHighlightID] {
		highlight = prev.LatestHighlightID
	}
	for _, tk := range tasks {
		prevStatus := prev.KnownStatusByID[tk.TaskID]
		if prevStatus != "completed" && tk.Status == "completed" {
			compSet[tk.TaskID] = true
			delete(failSet, tk.TaskID)
			highlight = tk.TaskID
		} else if prevStatus != "failed" && tk.Status == "failed" {
			failSet[tk.TaskID] = true
			delete(compSet, tk.TaskID)
			highlight = tk.TaskID
		}
	}
	outComp := make([]string, 0, len(compSet))
	for id := range compSet {
		outComp = append(outComp, id)
	}
	outFail := make([]string, 0, len(failSet))
	for id := range failSet {
		outFail = append(outFail, id)
	}
	return TaskAttentionState{
		Initialized:        true,
		KnownStatusByID:    nextKnown,
		UnreadCompletedIDs: outComp,
		UnreadFailedIDs:    outFail,
		LatestHighlightID:  highlight,
	}
}

// ComputeTaskBadgeSummary mirrors computeTaskBadgeSummary in taskBadge.ts.
func ComputeTaskBadgeSummary(att TaskAttentionState, tasks []SerializedTask) TaskBadgeSummary {
	var running []SerializedTask
	byID := make(map[string]*SerializedTask, len(tasks))
	for i := range tasks {
		byID[tasks[i].TaskID] = &tasks[i]
		if tasks[i].Status == "running" {
			running = append(running, tasks[i])
		}
	}
	queuedCount := 0
	var firstActive *SerializedTask
	for i := range running {
		if IsTaskQueuedOnly(running[i]) {
			queuedCount++
		} else if firstActive == nil {
			cp := running[i]
			firstActive = &cp
		}
	}
	sum := TaskBadgeSummary{
		RunningCount:         len(running),
		ActiveTaskCount:      len(running) - queuedCount,
		QueuedTaskCount:      queuedCount,
		UnreadCompletedCount: len(att.UnreadCompletedIDs),
		UnreadFailedCount:    len(att.UnreadFailedIDs),
	}
	if sum.RunningCount > 0 {
		sum.BadgeKind = TaskBadgeRunning
		sum.BadgeCount = sum.RunningCount
	} else if sum.UnreadFailedCount > 0 {
		sum.BadgeKind = TaskBadgeFailed
		sum.BadgeCount = sum.UnreadFailedCount
	} else if sum.UnreadCompletedCount > 0 {
		sum.BadgeKind = TaskBadgeCompleted
		sum.BadgeCount = sum.UnreadCompletedCount
	} else {
		sum.BadgeKind = TaskBadgeNone
	}
	if firstActive != nil {
		sum.PrimaryRunningTask = firstActive
	} else if len(running) > 0 {
		cp := running[0]
		sum.PrimaryRunningTask = &cp
	}
	if att.LatestHighlightID != "" && byID[att.LatestHighlightID] != nil {
		sum.HighlightTask = byID[att.LatestHighlightID]
	} else if len(att.UnreadFailedIDs) > 0 && byID[att.UnreadFailedIDs[0]] != nil {
		sum.HighlightTask = byID[att.UnreadFailedIDs[0]]
	} else if len(att.UnreadCompletedIDs) > 0 && byID[att.UnreadCompletedIDs[0]] != nil {
		sum.HighlightTask = byID[att.UnreadCompletedIDs[0]]
	}
	return sum
}

// FormatTaskTimestamp mirrors formatTaskTimestamp in taskTime.ts.
func FormatTaskTimestamp(tsMs int64, now time.Time) string {
	if tsMs <= 0 {
		return ""
	}
	t := time.UnixMilli(tsMs)
	hm := t.Format("15:04")
	if t.Year() == now.Year() && t.Month() == now.Month() && t.Day() == now.Day() {
		return hm
	}
	if t.Year() == now.Year() {
		return fmt.Sprintf("%02d-%02d %s", int(t.Month()), t.Day(), hm)
	}
	return t.Format("2006-01-02")
}

// TaskTypeBadgeLabelKey returns the i18n label key for non-create tasks.
func TaskTypeBadgeLabelKey(tabType string) string {
	switch tabType {
	case "outpaint":
		return "task_type_outpaint"
	case "erase":
		return "task_type_erase"
	case "upscale":
		return "task_type_upscale"
	case "layer-decomposition":
		return "task_type_layer_decomposition"
	default:
		return ""
	}
}

// CanBindTaskToCurrentDocument mirrors canBindTaskToCurrentDocument in taskTime.ts.
func CanBindTaskToCurrentDocument(task SerializedTask) bool {
	return !task.CanPlace && task.Status != "running" &&
		(task.HasCheckpoint || (task.Status == "completed" && len(task.ResultURLs) > 0))
}
