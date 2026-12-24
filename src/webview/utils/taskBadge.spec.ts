import { describe, expect, it } from "vitest";
import type { SerializedTask } from "../../webview-bridge/protocol";
import {
  clearTaskAttention,
  computeLiveTaskProgress,
  computeTaskBadgeSummary,
  getTaskTypeBadge,
  INITIAL_TASK_ATTENTION,
  isTaskQueuedOnly,
  reconcileTaskAttention,
} from "./taskBadge";

function makeTask(
  taskId: string,
  status: SerializedTask["status"],
  tabType: SerializedTask["tabType"] = "create",
): SerializedTask {
  return {
    taskId,
    documentId: 1,
    documentName: "doc.psd",
    tabType,
    modelId: "apimart-gpt-image-26",
    prompt: "test",
    status,
    progress: status === "completed" ? 100 : 30,
    estimatedSeconds: 30,
    createdAt: 1000,
    completedAt: status === "completed" ? 2000 : null,
    errorMessage: status === "failed" ? "boom" : "",
    resultUrls: status === "completed" ? ["data:image/png;base64,AA=="] : [],
    currentSelectedIndex: 0,
    hasPlacedLayer: false,
    hasPendingPlacement: false,
    isOpen: true,
    canPlace: true,
    deferredHistory: false,
    interrupted: false,
    hasCheckpoint: false,
    toolResultKind: null,
  };
}

describe("taskBadge attention state", () => {
  it("does not mark historical tasks on initial hydration as unread", () => {
    const initialTasks = [
      makeTask("old-1", "completed"),
      makeTask("old-2", "failed"),
    ];
    const state = reconcileTaskAttention(
      INITIAL_TASK_ATTENTION,
      initialTasks,
      false,
    );
    const summary = computeTaskBadgeSummary(state, initialTasks);
    expect(summary.badgeKind).toBe("none");
    expect(summary.badgeCount).toBe(0);
  });

  it("tracks running count, transitions to unread completed/failed, and clears on entering Tasks tab", () => {
    const s0 = reconcileTaskAttention(INITIAL_TASK_ATTENTION, [], false);
    const runningList = [makeTask("t1", "running"), makeTask("t2", "running")];
    const s1 = reconcileTaskAttention(s0, runningList, false);
    expect(computeTaskBadgeSummary(s1, runningList)).toMatchObject({
      badgeKind: "running",
      badgeCount: 2,
      unreadCompletedCount: 0,
    });

    // t1 finishes while t2 still running -> running badge remains primary, unread completed recorded
    const midList = [makeTask("t1", "completed"), makeTask("t2", "running")];
    const s2 = reconcileTaskAttention(s1, midList, false);
    expect(computeTaskBadgeSummary(s2, midList)).toMatchObject({
      badgeKind: "running",
      badgeCount: 1,
      unreadCompletedCount: 1,
    });

    // t2 fails -> failed takes precedence over completed when nothing is running
    const endList = [makeTask("t1", "completed"), makeTask("t2", "failed")];
    const s3 = reconcileTaskAttention(s2, endList, false);
    expect(computeTaskBadgeSummary(s3, endList)).toMatchObject({
      badgeKind: "failed",
      badgeCount: 1,
      unreadCompletedCount: 1,
      unreadFailedCount: 1,
    });

    // Entering Tasks tab clears all unread counters immediately
    const s4 = reconcileTaskAttention(s3, endList, true);
    expect(computeTaskBadgeSummary(s4, endList)).toMatchObject({
      badgeKind: "none",
      badgeCount: 0,
    });
  });

  it("supports dismissing unread dock without changing tabs and prunes deleted tasks", () => {
    const s0 = reconcileTaskAttention(INITIAL_TASK_ATTENTION, [], false);
    const s1 = reconcileTaskAttention(s0, [makeTask("t1", "running")], false);
    const done = [makeTask("t1", "completed")];
    const s2 = reconcileTaskAttention(s1, done, false);
    expect(computeTaskBadgeSummary(s2, done).badgeKind).toBe("completed");

    const dismissed = clearTaskAttention(s2);
    expect(computeTaskBadgeSummary(dismissed, done).badgeKind).toBe("none");

    // Deleting a task removes stale unread IDs
    const s3 = reconcileTaskAttention(s2, [], false);
    expect(s3.unreadCompletedIds).toEqual([]);
    expect(s3.latestHighlightId).toBeNull();
  });

  it("resolves task type badge metadata for outpaint and tool tabs and tracks outpaint attention", () => {
    expect(getTaskTypeBadge("outpaint")).toEqual({
      tabType: "outpaint",
      labelKey: "task_type_outpaint",
      icon: "expand",
    });
    expect(getTaskTypeBadge("erase")).toEqual({
      tabType: "erase",
      labelKey: "task_type_erase",
      icon: "eraser",
    });
    expect(getTaskTypeBadge("upscale")?.labelKey).toBe("task_type_upscale");
    expect(getTaskTypeBadge("layer-decomposition")?.labelKey).toBe(
      "task_type_layer_decomposition",
    );
    expect(getTaskTypeBadge("create")).toBeNull();

    const s0 = reconcileTaskAttention(INITIAL_TASK_ATTENTION, [], false);
    const running = [makeTask("op-1", "running", "outpaint")];
    const s1 = reconcileTaskAttention(s0, running, false);
    const runningSummary = computeTaskBadgeSummary(s1, running);
    expect(runningSummary.badgeKind).toBe("running");
    expect(runningSummary.primaryRunningTask?.tabType).toBe("outpaint");

    const completed = [makeTask("op-1", "completed", "outpaint")];
    const s2 = reconcileTaskAttention(s1, completed, false);
    const doneSummary = computeTaskBadgeSummary(s2, completed);
    expect(doneSummary.badgeKind).toBe("completed");
    expect(doneSummary.highlightTask?.tabType).toBe("outpaint");
  });

  it("separates active and queued tasks in badge summary and prefers an active primary task", () => {
    const queuedTask: SerializedTask = {
      ...makeTask("t-queued", "running"),
      liveState: {
        phase: "queued",
        activeSlots: 0,
        queuedSlots: 1,
        queuePosition: 2,
        targetCount: 1,
      },
    };
    const activeTask: SerializedTask = {
      ...makeTask("t-active", "running"),
      liveState: {
        phase: "executing",
        activeSlots: 1,
        queuedSlots: 0,
        targetCount: 1,
      },
    };
    const tasks = [queuedTask, activeTask];
    const state = reconcileTaskAttention(INITIAL_TASK_ATTENTION, tasks, false);
    const summary = computeTaskBadgeSummary(state, tasks);

    expect(isTaskQueuedOnly(queuedTask)).toBe(true);
    expect(isTaskQueuedOnly(activeTask)).toBe(false);
    expect(summary.runningCount).toBe(2);
    expect(summary.activeTaskCount).toBe(1);
    expect(summary.queuedTaskCount).toBe(1);
    expect(summary.primaryRunningTask?.taskId).toBe("t-active");
  });

  it("computes batch fan-out progress smoothly and prevents elapsed inflation while queued", () => {
    const queuedBatch: SerializedTask = {
      ...makeTask("batch-q", "running"),
      createdAt: 0,
      targetCount: 6,
      liveState: {
        phase: "queued",
        activeSlots: 0,
        queuedSlots: 6,
        queuePosition: 2,
        completedCount: 0,
        failedCount: 0,
        targetCount: 6,
      },
    };
    expect(computeLiveTaskProgress(queuedBatch, 120_000)).toBe(5);

    const runningBatch: SerializedTask = {
      ...makeTask("batch-r", "running"),
      targetCount: 6,
      liveState: {
        phase: "executing",
        activeSlots: 4,
        queuedSlots: 0,
        completedCount: 2,
        failedCount: 0,
        targetCount: 6,
      },
    };
    // (2 + 0 + 4 * 0.35) / 6 = 56.67% -> 57%
    expect(computeLiveTaskProgress(runningBatch, 10_000)).toBe(57);

    const runningSingleCloud: SerializedTask = {
      ...makeTask("single-cloud", "running"),
      createdAt: 0,
      progress: 0,
      estimatedSeconds: 30,
      liveState: {
        phase: "executing",
        activeSlots: 1,
        queuedSlots: 0,
        targetCount: 1,
      },
    };
    // Elapsed 15s / 30s * 90 = 45%
    expect(computeLiveTaskProgress(runningSingleCloud, 15_000)).toBe(45);
  });
});
