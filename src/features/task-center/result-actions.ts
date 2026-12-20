import { saveResultImage } from "../../infrastructure/filesystem/save-result";
import { copyText } from "../../infrastructure/clipboard";
import { useTaskStore } from "../../store/task-store";
import { ensureTaskAssets } from "./task-assets";

export async function saveTaskResult(taskId: string, index: number) {
  const task = await ensureTaskAssets(taskId);
  return saveResultImage(
    task.resultUrls[index],
    `${task.modelId}-${index + 1}`,
  );
}

export async function copyTaskParameters(taskId: string) {
  const task = useTaskStore.getState().tasks[taskId];
  if (!task) return;
  await copyText(
    JSON.stringify(
      {
        model: task.modelId,
        mode: task.tabType,
        attachCanvas: task.attachCanvas,
        prompt: task.prompt,
        parameters: task.generationOptions ?? {},
        selection: task.originalSelectionBounds ?? task.selectionBounds,
        feather: task.feather,
        maskMode: task.maskMode,
        outputDestination: task.outputDestination,
        outputAspectRatio: task.outputAspectRatio,
        includeFullCanvasRef: task.includeFullCanvasRef,
        followSelection: task.followSelection,
      },
      null,
      2,
    ),
  );
}
