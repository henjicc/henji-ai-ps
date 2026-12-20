import { describe, expect, it } from "vitest";
import type { SerializedTask } from "../../webview-bridge/protocol";
import {
  clearTaskAttention,
  computeTaskBadgeSummary,
  getTaskTypeBadge,
  INITIAL_TASK_ATTENTION,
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
});
