import {
  placeImageToSelection,
  replaceLayerContent,
  layerExists,
} from "../../photoshop/commands/layer";
import {
  useTaskStore,
  getActiveDocumentId,
  TASK_STATUS_COMPLETED,
  TASK_STATUS_RUNNING,
} from "../../store/task-store";
import type { Task } from "../../store/task-store";

interface PlacementPatch {
  layerId?: number | null;
  selectedUrl?: string | null;
  clearPendingPlacement?: boolean;
}

/**
 * Place a result URL into the task's document/selection, replacing the existing
 * placed layer when re-selecting. Mirrors the original results.js behavior, but
 * targets the task's own document (no need to switch first).
 */
export async function placeResultForTask(
  task: Task,
  url: string,
  updatePlacement: (taskId: string, patch: PlacementPatch) => void,
): Promise<void> {
  const layerId = task.lastPlacedLayerId;
  const stillExists = layerId
    ? layerExists(layerId, task.documentId)
    : false;
  if (stillExists && url === task.currentSelectedUrl) return;

  if (task.tabType === "erase") {
    const newId = await placeImageToSelection(
      url,
      task.selectionBounds,
      task.prompt,
      task.feather,
      task.documentId,
      "none",
      task.eraseStencilLayerId,
    );
    updatePlacement(task.taskId, {
      layerId: newId,
      selectedUrl: url,
      clearPendingPlacement: true,
    });
    return;
  }

  const feather = task.maskMode === "selection" ? task.feather : 0;

  let newId: number | null;
  if (stillExists && layerId) {
    newId = await replaceLayerContent(
      layerId,
      url,
      task.selectionBounds,
      task.prompt,
      feather,
      task.documentId,
      task.maskMode,
    );
  } else {
    newId = await placeImageToSelection(
      url,
      task.selectionBounds,
      task.prompt,
      feather,
      task.documentId,
      task.maskMode,
    );
  }

  updatePlacement(task.taskId, {
    layerId: newId,
    selectedUrl: url,
    clearPendingPlacement: true,
  });
}

/**
 * 任务完成后，若当前激活文档仍是该任务所属文档，自动放置第一张结果。
 * 不满足条件时静默跳过，不抛错。
 */
export async function autoPlaceIfActive(taskId: string): Promise<void> {
  const store = useTaskStore.getState();
  const task = store.tasks[taskId];
  if (!task) return;
  if (task.status !== TASK_STATUS_COMPLETED) return;
  if (!task.resultUrls.length) return;
  if (getActiveDocumentId() !== task.documentId) return;

  // 同一文档还有其他任务在运行时，不自动放置，让用户从任务面板手动选择
  const otherRunning = Object.values(store.tasks).some(
    (t) => t.taskId !== taskId && t.documentId === task.documentId && t.status === TASK_STATUS_RUNNING,
  );
  if (otherRunning) return;

  await placeResultForTask(task, task.resultUrls[0], store.updatePlacement);
}
