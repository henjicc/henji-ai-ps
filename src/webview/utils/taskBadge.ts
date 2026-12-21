import type { TabType, TaskStatus } from "../../store/task-store";
import type { SerializedTask } from "../../webview-bridge/protocol";

export type TaskTypeBadgeIcon = "expand" | "eraser" | "upscale" | "layers";

export interface TaskTypeBadgeInfo {
  tabType: Exclude<TabType, "create">;
  labelKey: string;
  icon: TaskTypeBadgeIcon;
}

/**
 * Resolve concise badge metadata (i18n label key + semantic icon) for tool tasks
 * shown in Task Center rows and live status indicators. Create tasks omit a tag.
 */
export function getTaskTypeBadge(tabType: TabType): TaskTypeBadgeInfo | null {
  switch (tabType) {
    case "outpaint":
      return {
        tabType: "outpaint",
        labelKey: "task_type_outpaint",
        icon: "expand",
      };
    case "erase":
      return {
        tabType: "erase",
        labelKey: "task_type_erase",
        icon: "eraser",
      };
    case "upscale":
      return {
        tabType: "upscale",
        labelKey: "task_type_upscale",
        icon: "upscale",
      };
    case "layer-decomposition":
      return {
        tabType: "layer-decomposition",
        labelKey: "task_type_layer_decomposition",
        icon: "layers",
      };
    case "create":
    default:
      return null;
  }
}

export interface TaskAttentionState {
  initialized: boolean;
  knownStatusById: Record<string, TaskStatus>;
  unreadCompletedIds: string[];
  unreadFailedIds: string[];
  latestHighlightId: string | null;
}

export const INITIAL_TASK_ATTENTION: TaskAttentionState = {
  initialized: false,
  knownStatusById: {},
  unreadCompletedIds: [],
  unreadFailedIds: [],
  latestHighlightId: null,
};

export type TaskBadgeKind = "none" | "running" | "completed" | "failed";

export interface TaskBadgeSummary {
  runningCount: number;
  activeTaskCount: number;
  queuedTaskCount: number;
  unreadCompletedCount: number;
  unreadFailedCount: number;
  badgeKind: TaskBadgeKind;
  badgeCount: number;
  primaryRunningTask: SerializedTask | null;
  highlightTask: SerializedTask | null;
}

/**
 * Returns true when a running task has zero active execution slots and is
 * waiting purely in a concurrency or ComfyUI queue.
 */
export function isTaskQueuedOnly(task: SerializedTask): boolean {
  const live = task.liveState;
  if (!live) return false;
  if (typeof live.activeSlots === "number") {
    return live.activeSlots === 0 && (live.queuedSlots ?? 0) > 0;
  }
  return (live.stage ?? live.phase) === "queued";
}

/**
 * Compute smooth progress percentage (0..99) for a running task across
 * capture, pure-queued, multi-image fan-out, ComfyUI live-step, and elapsed
 * cloud single-image modes.
 */
export function computeLiveTaskProgress(
  task: SerializedTask,
  now: number,
): number {
  if (task.stage === "capture") return 5;
  const live = task.liveState;
  const targetCount = Math.max(1, live?.targetCount ?? task.targetCount ?? 1);

  if (isTaskQueuedOnly(task)) {
    const completed =
      typeof live?.completedCount === "number"
        ? live.completedCount
        : Math.min(targetCount, task.resultUrls.length);
    const failed =
      typeof live?.failedCount === "number"
        ? live.failedCount
        : (task.failedSubtasks ?? 0);
    if (targetCount > 1 && completed + failed > 0) {
      return Math.max(
        5,
        Math.min(99, Math.round(((completed + failed) / targetCount) * 100)),
      );
    }
    return 5;
  }

  if (targetCount > 1) {
    const completed =
      typeof live?.completedCount === "number"
        ? live.completedCount
        : Math.min(targetCount, task.resultUrls.length);
    const failed =
      typeof live?.failedCount === "number"
        ? live.failedCount
        : (task.failedSubtasks ?? 0);
    const activeSlots =
      typeof live?.activeSlots === "number" ? live.activeSlots : 0;
    if (completed === 0 && failed === 0 && activeSlots === 0) {
      if (typeof live?.progress === "number") {
        return Math.max(5, Math.min(99, Math.round(live.progress)));
      }
      return 5;
    }
    const ratio = (completed + failed + activeSlots * 0.35) / targetCount;
    return Math.max(5, Math.min(99, Math.round(ratio * 100)));
  }

  if (typeof live?.progress === "number") {
    return Math.max(0, Math.min(99, Math.round(live.progress)));
  }
  // ComfyUI tasks report real execution progress via WebSocket; do not fabricate
  // elapsed-time inflation before the first live event arrives.
  if (task.modelId.startsWith("comfyui:")) {
    return Math.max(5, Math.min(95, task.progress));
  }
  const elapsed = Math.max(0, Math.floor((now - task.createdAt) / 1000));
  const est = Math.max(10, task.estimatedSeconds || 60);
  return Math.min(
    95,
    Math.max(task.progress, Math.round((elapsed / est) * 90)),
  );
}

export function clearTaskAttention(
  prev: TaskAttentionState,
): TaskAttentionState {
  if (
    prev.unreadCompletedIds.length === 0 &&
    prev.unreadFailedIds.length === 0 &&
    prev.latestHighlightId === null
  ) {
    return prev;
  }
  return {
    ...prev,
    unreadCompletedIds: [],
    unreadFailedIds: [],
    latestHighlightId: null,
  };
}

/**
 * Reconcile incoming host task snapshots against previously seen task statuses.
 * Historical tasks present on initial hydration are never marked as unread;
 * only tasks transitioning into `completed` or `failed` while the user is on
 * another tab raise unread attention until the user views the Tasks tab or
 * dismisses the mini dock.
 */
export function reconcileTaskAttention(
  prev: TaskAttentionState,
  tasks: readonly SerializedTask[],
  viewingTasksTab: boolean,
): TaskAttentionState {
  const nextKnown: Record<string, TaskStatus> = {};
  const liveIds = new Set<string>();
  for (const task of tasks) {
    nextKnown[task.taskId] = task.status;
    liveIds.add(task.taskId);
  }

  if (!prev.initialized) {
    return {
      initialized: true,
      knownStatusById: nextKnown,
      unreadCompletedIds: [],
      unreadFailedIds: [],
      latestHighlightId: null,
    };
  }

  if (viewingTasksTab) {
    return {
      initialized: true,
      knownStatusById: nextKnown,
      unreadCompletedIds: [],
      unreadFailedIds: [],
      latestHighlightId: null,
    };
  }

  const unreadCompleted = new Set(
    prev.unreadCompletedIds.filter((id) => liveIds.has(id)),
  );
  const unreadFailed = new Set(
    prev.unreadFailedIds.filter((id) => liveIds.has(id)),
  );
  let latestHighlightId =
    prev.latestHighlightId && liveIds.has(prev.latestHighlightId)
      ? prev.latestHighlightId
      : null;

  for (const task of tasks) {
    const previousStatus = prev.knownStatusById[task.taskId];
    if (previousStatus !== "completed" && task.status === "completed") {
      unreadCompleted.add(task.taskId);
      unreadFailed.delete(task.taskId);
      latestHighlightId = task.taskId;
    } else if (previousStatus !== "failed" && task.status === "failed") {
      unreadFailed.add(task.taskId);
      unreadCompleted.delete(task.taskId);
      latestHighlightId = task.taskId;
    }
  }

  return {
    initialized: true,
    knownStatusById: nextKnown,
    unreadCompletedIds: [...unreadCompleted],
    unreadFailedIds: [...unreadFailed],
    latestHighlightId,
  };
}

export function computeTaskBadgeSummary(
  attention: TaskAttentionState,
  tasks: readonly SerializedTask[],
): TaskBadgeSummary {
  const runningTasks = tasks.filter((t) => t.status === "running");
  const runningCount = runningTasks.length;
  let queuedTaskCount = 0;
  let firstActiveTask: SerializedTask | null = null;
  for (const task of runningTasks) {
    if (isTaskQueuedOnly(task)) {
      queuedTaskCount += 1;
    } else if (!firstActiveTask) {
      firstActiveTask = task;
    }
  }
  const activeTaskCount = runningCount - queuedTaskCount;
  const unreadCompletedCount = attention.unreadCompletedIds.length;
  const unreadFailedCount = attention.unreadFailedIds.length;

  let badgeKind: TaskBadgeKind = "none";
  let badgeCount = 0;
  if (runningCount > 0) {
    badgeKind = "running";
    badgeCount = runningCount;
  } else if (unreadFailedCount > 0) {
    badgeKind = "failed";
    badgeCount = unreadFailedCount;
  } else if (unreadCompletedCount > 0) {
    badgeKind = "completed";
    badgeCount = unreadCompletedCount;
  }

  const byId = new Map(tasks.map((t) => [t.taskId, t]));
  const highlightTask =
    (attention.latestHighlightId ? byId.get(attention.latestHighlightId) : null) ??
    (attention.unreadFailedIds[0] ? byId.get(attention.unreadFailedIds[0]) : null) ??
    (attention.unreadCompletedIds[0]
      ? byId.get(attention.unreadCompletedIds[0])
      : null) ??
    null;

  return {
    runningCount,
    activeTaskCount,
    queuedTaskCount,
    unreadCompletedCount,
    unreadFailedCount,
    badgeKind,
    badgeCount,
    primaryRunningTask: firstActiveTask ?? runningTasks[0] ?? null,
    highlightTask,
  };
}
