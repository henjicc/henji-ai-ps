import {
  placeImageToSelection,
  replaceLayerContent,
  layerExists,
} from "../../photoshop/commands/layer";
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
