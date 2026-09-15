import type { ToolTaskResult } from "../../core/types/tool-task-result";
import {
  getCurrentDocumentContext,
  useTaskStore,
  isTaskCancellationRequested,
  releaseTaskCancellationRequest,
} from "../../store/task-store";
import { taskGenerationCallbacks } from "./generation-lifecycle";
import { t } from "../../i18n";

export interface ToolTaskContext {
  requestId: string;
  isCancelled: () => boolean;
  onPending: ReturnType<typeof taskGenerationCallbacks>["onPending"];
  onCaptured: (result: ToolTaskResult) => void;
}

/** Generation belongs to the task, so switching tool views cannot lose a paid result. */
export async function runToolTask<T>(options: {
  kind: ToolTaskResult["kind"];
  modelId: string;
  parameters?: Record<string, unknown>;
  prompt: string;
  isCancelled: () => boolean;
  generate: (context: ToolTaskContext) => Promise<T>;
  result: (output: T) => { urls: string[]; metadata: ToolTaskResult };
}): Promise<T & { taskId: string }> {
  const context = getCurrentDocumentContext();
  if (!context) throw new Error(t("error_no_doc"));
  const task = useTaskStore.getState().createTask({
    ...context,
    tabType: options.kind,
    modelId: options.modelId,
    generationOptions: options.parameters,
    prompt: options.prompt,
    feather: 0,
    maskMode: "none",
  });
  if (!task) throw new Error("Unable to create task");
  const isCancelled = () =>
    options.isCancelled() || isTaskCancellationRequested(task.taskId);
  try {
    const output = await options.generate({
      requestId: task.taskId,
      isCancelled,
      onPending: taskGenerationCallbacks(task.taskId).onPending,
      onCaptured: (result) =>
        useTaskStore.getState().setToolResult(task.taskId, result),
    });
    const result = options.result(output);
    if (isCancelled()) throw new Error("Cancelled");
    useTaskStore.getState().setToolResult(task.taskId, result.metadata);
    useTaskStore.getState().completeTask(task.taskId, result.urls, null);
    return { ...output, taskId: task.taskId };
  } catch (error) {
    if (isCancelled()) useTaskStore.getState().cancelTask(task.taskId);
    else
      useTaskStore
        .getState()
        .failTask(
          task.taskId,
          error instanceof Error ? error.message : String(error),
        );
    throw error;
  } finally {
    releaseTaskCancellationRequest(task.taskId);
  }
}

export function markToolResultPlaced(taskId: string | undefined) {
  if (taskId)
    useTaskStore
      .getState()
      .updatePlacement(taskId, { clearPendingPlacement: true });
}
