import {
  loadDeferredHistoryAssets,
  scheduleTaskHistoryPersistence,
} from "../../store/task-persistence";
import { useTaskStore, type Task } from "../../store/task-store";

const loading = new Map<string, Promise<Task>>();

export async function ensureTaskAssets(taskId: string): Promise<Task> {
  const task = useTaskStore.getState().tasks[taskId];
  if (!task) throw new Error("Task is unavailable");
  if (!task.deferredHistory) return task;
  const pending = loading.get(taskId);
  if (pending) return pending;
  const operation = loadDeferredHistoryAssets(taskId)
    .then(({ repaired, ...assets }) => {
      if (!useTaskStore.getState().tasks[taskId]) {
        assets.resultUrls
          .filter((url) => url.startsWith("blob:"))
          .forEach((url) => URL.revokeObjectURL(url));
        assets.referenceImages
          ?.filter((ref) => ref.url.startsWith("blob:"))
          .forEach((ref) => URL.revokeObjectURL(ref.url));
        throw new Error("Task was removed");
      }
      useTaskStore.getState().setHistoryAssets(taskId, assets);
      if (repaired) {
        scheduleTaskHistoryPersistence(useTaskStore.getState().tasks);
      }
      return useTaskStore.getState().tasks[taskId];
    })
    .finally(() => loading.delete(taskId));
  loading.set(taskId, operation);
  return operation;
}
