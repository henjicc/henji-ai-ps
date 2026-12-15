import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";
import { ensureTaskAssets } from "./task-assets";
import type { RegistrationFrame } from "../../core/registration";
import type { SelectionBounds } from "../../photoshop/queries/selection";
import { getDefaultSdkGenerationBridge } from "../../infrastructure/ai-sdk/generation-client";
import { sanitizeLogValue } from "../../infrastructure/ai-sdk/logger";
import { persistTaskHistoryImmediately } from "../../store/task-persistence";
import {
  useTaskStore,
  isTaskCancellationRequested,
  releaseTaskCancellationRequest,
  TASK_STATUS_COMPLETED,
} from "../../store/task-store";

export function taskGenerationCallbacks(taskId: string) {
  return {
    onPrepared(bounds: SelectionBounds, reference: RegistrationFrame | null) {
      useTaskStore.getState().prepareTask(taskId, bounds, reference);
    },
    async onPending(checkpoint: GenerationCheckpoint) {
      useTaskStore.getState().checkpointTask(taskId, checkpoint);
      // A disk error must not discard a remotely accepted, potentially paid task.
      try {
        await persistTaskHistoryImmediately(useTaskStore.getState().tasks);
      } catch (error) {
        console.warn(
          "[TaskHistory] checkpoint save failed",
          sanitizeLogValue(error),
        );
      }
    },
  };
}

/** Queries an existing remote task only. This path never submits a new generation. */
export async function resumeGenerationTask(taskId: string): Promise<void> {
  const task = await ensureTaskAssets(taskId);
  if (
    !task?.checkpoint ||
    task.status === "running" ||
    task.status === TASK_STATUS_COMPLETED
  ) {
    return;
  }
  useTaskStore.getState().resumeTask(taskId);
  try {
    const result = await getDefaultSdkGenerationBridge().generateDetailed({
      legacyModelId: task.modelId,
      payload: {},
      requestId: taskId,
      resume: task.checkpoint,
      resumeTrigger: "manual",
      isCancelled: () => isTaskCancellationRequested(taskId),
    });
    if (task.toolResult?.kind === "layer-decomposition") {
      if (result.structuredOutput?.kind !== "layer-stack")
        throw new Error("Missing layer stack result");
      useTaskStore.getState().setToolResult(taskId, {
        ...task.toolResult,
        stack: result.structuredOutput,
      });
    }
    const urls =
      result.structuredOutput?.kind === "layer-stack"
        ? result.structuredOutput.outputs.map((layer) => layer.url)
        : result.url
            .split("|||")
            .map((url) => url.trim())
            .filter(Boolean);
    useTaskStore
      .getState()
      .completeTask(
        taskId,
        urls,
        task.selectionBounds,
        task.registrationReference,
      );
  } catch (error) {
    if (!isTaskCancellationRequested(taskId)) {
      const sanitized = sanitizeLogValue(
        error instanceof Error ? error.message : String(error),
      );
      useTaskStore
        .getState()
        .failTask(
          taskId,
          typeof sanitized === "string" ? sanitized : String(sanitized),
        );
    }
  } finally {
    releaseTaskCancellationRequest(taskId);
  }
}
