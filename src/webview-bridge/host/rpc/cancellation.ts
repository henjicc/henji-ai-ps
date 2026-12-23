import {
  TASK_STATUS_CANCELLED,
  isTaskCancellationRequested,
  useTaskStore,
} from "../../../store/task-store";

export function isCancellationError(
  error: unknown,
  options: {
    flag?: boolean;
    taskId?: string | null;
  } = {},
): boolean {
  if (options.flag) return true;
  if (options.taskId) {
    if (isTaskCancellationRequested(options.taskId)) return true;
    const task = useTaskStore.getState().tasks[options.taskId];
    if (task?.status === TASK_STATUS_CANCELLED) return true;
  }
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (code === "cancelled") return true;
    const message = (error as { message?: unknown }).message;
    if (message === "Cancelled") return true;
  }
  return false;
}
