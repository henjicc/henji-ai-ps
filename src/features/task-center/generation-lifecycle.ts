import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";
import { ensureTaskAssets } from "./task-assets";
import type { RegistrationFrame } from "../../core/registration";
import type { SelectionBounds } from "../../photoshop/queries/selection";
import type { EraseRevealMask } from "../../tools/erase/geometry";
import { getDefaultSdkGenerationBridge } from "../../infrastructure/ai-sdk/generation-client";
import { sanitizeLogValue } from "../../infrastructure/ai-sdk/logger";
import { persistTaskCheckpointImmediately } from "../../store/task-persistence";
import {
  useTaskStore,
  isTaskCancellationRequested,
  releaseTaskCancellationRequest,
  TASK_STATUS_COMPLETED,
  TASK_STATUS_RUNNING,
} from "../../store/task-store";

const activeResumes = new Set<string>();

export function taskGenerationCallbacks(taskId: string) {
  return {
    onPrepared(
      bounds: SelectionBounds,
      reference: RegistrationFrame | null,
      eraseMask?: EraseRevealMask | null,
    ) {
      useTaskStore.getState().prepareTask(taskId, bounds, reference, eraseMask);
    },
    async onPending(checkpoint: GenerationCheckpoint) {
      useTaskStore.getState().checkpointTask(taskId, checkpoint);
      // A disk error must not discard a remotely accepted, potentially paid task.
      try {
        await persistTaskCheckpointImmediately(useTaskStore.getState().tasks);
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
  if (activeResumes.has(taskId)) return;
  activeResumes.add(taskId);
  try {
    const task = await ensureTaskAssets(taskId);
    if (
      !task?.checkpoint ||
      task.status === TASK_STATUS_RUNNING ||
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
      const current = useTaskStore.getState().tasks[taskId];
      if (
        !current ||
        current.status !== TASK_STATUS_RUNNING ||
        isTaskCancellationRequested(taskId)
      ) {
        return;
      }
      if (current.toolResult?.kind === "layer-decomposition") {
        if (result.structuredOutput?.kind !== "layer-stack")
          throw new Error("Missing layer stack result");
        useTaskStore.getState().setToolResult(taskId, {
          ...current.toolResult,
          stack: result.structuredOutput,
        });
      }
      const urls =
        result.structuredOutput?.kind === "layer-stack"
          ? result.structuredOutput.outputs.map((layer) => layer.url)
          : result.urls.map((url) => url.trim()).filter(Boolean);
      useTaskStore
        .getState()
        .completeTask(
          taskId,
          urls,
          current.selectionBounds,
          current.registrationReference,
        );
    } catch (error) {
      const current = useTaskStore.getState().tasks[taskId];
      if (
        current?.status === TASK_STATUS_RUNNING &&
        !isTaskCancellationRequested(taskId)
      ) {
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
  } finally {
    activeResumes.delete(taskId);
  }
}
