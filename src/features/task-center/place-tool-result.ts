import { importLayerStack } from "../../photoshop/commands/layer-stack";
import {
  placeUpscaleResult,
  type UpscaleDestination,
} from "../../photoshop/commands/upscale-result";
import { useTaskStore } from "../../store/task-store";
import { ensureTaskAssets } from "./task-assets";

const activePlacements = new Set<string>();

export async function placeToolTaskResult(
  taskId: string,
  destination?: UpscaleDestination,
) {
  if (activePlacements.has(taskId)) return;
  const task = await ensureTaskAssets(taskId);
  if (activePlacements.has(taskId)) return;
  if (!task?.toolResult || task.status !== "completed") return;
  const result = task.toolResult;
  if (
    !task.isOpen &&
    !(
      result.kind === "upscale" &&
      (destination ?? result.destination) === "new-document"
    )
  ) {
    throw new Error("Please associate this task with an open document first");
  }
  if (
    !(
      result.kind === "upscale" &&
      (destination ?? result.destination) === "new-document"
    ) &&
    task.documentWidth !== undefined &&
    task.documentHeight !== undefined &&
    (result.source.width !== task.documentWidth ||
      result.source.height !== task.documentHeight)
  ) {
    throw new Error("Target document dimensions no longer match task source");
  }
  activePlacements.add(taskId);
  try {
    if (result.kind === "upscale") {
      await placeUpscaleResult(
        task.resultUrls[0],
        { ...result.source, documentId: task.documentId },
        destination ?? result.destination,
        result.name,
        () => false,
      );
    } else {
      if (!result.stack) throw new Error("Missing layer stack result");
      await importLayerStack(
        {
          ...result.stack,
          outputs: result.stack.outputs.map((layer, index) => ({
            ...layer,
            url: task.resultUrls[index] || layer.url,
          })),
        },
        { ...result.source, documentId: task.documentId },
        () => false,
      );
    }
    useTaskStore
      .getState()
      .updatePlacement(taskId, { clearPendingPlacement: true });
  } finally {
    activePlacements.delete(taskId);
  }
}
