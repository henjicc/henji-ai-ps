import type { Task } from "./task-store";

export const TASK_HISTORY_LIMIT = 50;

export interface TaskSummary {
  total: number;
  running: number;
  completed: number;
  pending: number;
  failed: number;
}

export function getTaskSummary(tasks: Record<string, Task>): TaskSummary {
  const list = Object.values(tasks);
  return {
    total: list.length,
    running: list.filter((task) => task.status === "running").length,
    completed: list.filter((task) => task.status === "completed").length,
    pending: list.filter(
      (task) => task.status === "completed" && task.hasPendingPlacement,
    ).length,
    failed: list.filter((task) => task.status === "failed").length,
  };
}

export function isHandledTask(task: Task): boolean {
  return task.status === "completed" && !task.hasPendingPlacement;
}

/**
 * Bound session history without ever discarding running, failed, or unplaced
 * results. The limit is therefore soft when every retained task needs action.
 */
export function pruneTaskHistory(
  tasks: Record<string, Task>,
  limit = TASK_HISTORY_LIMIT,
): Record<string, Task> {
  const overflow = Object.keys(tasks).length - limit;
  if (overflow <= 0) return tasks;

  const removable = Object.values(tasks)
    .filter(isHandledTask)
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, overflow);
  if (removable.length === 0) return tasks;

  const next = { ...tasks };
  removable.forEach((task) => delete next[task.taskId]);
  return next;
}
