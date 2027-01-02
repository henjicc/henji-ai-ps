import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";
import type { ComfyToolTaskResult } from "../../core/types/comfyui";
import { ensureTaskAssets } from "./task-assets";
import type { RegistrationFrame } from "../../core/registration";
import type {
  SelectionBounds,
  SelectionSnapshot,
} from "../../photoshop/queries/selection";
import type { EraseRevealMask } from "../../tools/erase/geometry";
import { getDefaultSdkGenerationBridge } from "../../infrastructure/ai-sdk/generation-client";
import {
  extractComfyWorkflowId,
  getCachedComfyCapabilities,
  getComfyConnectionConfig,
  getComfyWorkflowPackage,
  getDefaultComfyUiGenerationBridge,
} from "../../infrastructure/comfyui";
import { getDefaultRunningHubGenerationBridge } from "../../infrastructure/runninghub";
import * as storage from "../../infrastructure/storage";
import { sanitizeLogValue } from "../../infrastructure/ai-sdk/logger";
import { persistTaskCheckpointImmediately } from "../../store/task-persistence";
import { useTaskLiveStore } from "../../store/task-live-store";
import { resolveLayerStackFromResult } from "../tools/layer-decomposition/models";
import {
  useTaskStore,
  isTaskCancellationRequested,
  releaseTaskCancellationRequest,
  TASK_STATUS_COMPLETED,
  TASK_STATUS_RUNNING,
} from "../../store/task-store";

const activeResumes = new Set<string>();

export function taskGenerationCallbacks(taskId: string) {
  const onSelectionSnapshot = (snapshot: SelectionSnapshot) => {
    useTaskStore.getState().setSelectionSnapshot(taskId, snapshot);
  };
  const onPrepared = Object.assign(
    (
      bounds: SelectionBounds,
      reference: RegistrationFrame | null,
      eraseMask?: EraseRevealMask | null,
    ) => {
      useTaskStore.getState().prepareTask(taskId, bounds, reference, eraseMask);
    },
    { onSelectionSnapshot },
  );
  return {
    onPrepared,
    onSelectionSnapshot,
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
      if (task.checkpoint.engine === "comfyui") {
        const config = await getComfyConnectionConfig();
        const comfyResult = await getDefaultComfyUiGenerationBridge().resume({
          checkpoint: task.checkpoint,
          config,
          requestId: taskId,
          capabilities: getCachedComfyCapabilities(config.baseUrl) ?? undefined,
          isCancelled: () => isTaskCancellationRequested(taskId),
          onLiveUpdate: (liveState) => {
            useTaskLiveStore.getState().setLiveState(taskId, liveState);
          },
        });
        const current = useTaskStore.getState().tasks[taskId];
        if (
          !current ||
          current.status !== TASK_STATUS_RUNNING ||
          isTaskCancellationRequested(taskId)
        ) {
          return;
        }
        const workflowId =
          typeof task.checkpoint.params?.workflowId === "string" &&
          task.checkpoint.params.workflowId.trim()
            ? task.checkpoint.params.workflowId.trim()
            : (extractComfyWorkflowId(current.modelId) ?? current.modelId);
        const existingComfyResult =
          current.toolResult?.kind === "comfyui-outputs"
            ? current.toolResult
            : undefined;
        const fallbackCropPlan =
          !existingComfyResult?.cropPlan &&
          current.selectionBounds &&
          current.documentWidth &&
          current.documentHeight
            ? {
                documentWidth: current.documentWidth,
                documentHeight: current.documentHeight,
                selectionBounds: current.selectionBounds,
                cropBounds: current.selectionBounds,
                modelInputSize: {
                  width: current.selectionBounds.width,
                  height: current.selectionBounds.height,
                },
                featherRadius: current.feather,
                maskExpandPixels: 0,
              }
            : undefined;
        const nextToolResult: ComfyToolTaskResult = existingComfyResult
          ? {
              ...existingComfyResult,
              outputs: comfyResult.outputs,
            }
          : {
              kind: "comfyui-outputs",
              workflowId,
              workflowName:
                getComfyWorkflowPackage(workflowId)?.name ?? workflowId,
              source: {
                documentId: current.documentId,
                width: current.documentWidth,
                height: current.documentHeight,
                name: current.documentName,
              },
              ...(fallbackCropPlan ? { cropPlan: fallbackCropPlan } : {}),
              outputs: comfyResult.outputs,
            };
        useTaskStore.getState().setToolResult(taskId, nextToolResult);
        useTaskStore
          .getState()
          .completeTask(
            taskId,
            comfyResult.resultUrls,
            current.selectionBounds,
            current.registrationReference,
          );
        return;
      }

      if (task.checkpoint.engine === "runninghub") {
        const rhResult = await getDefaultRunningHubGenerationBridge().resume({
          checkpoint: task.checkpoint,
          readApiKeyForSite: (site) => storage.getRunningHubApiKey(site),
          requestId: taskId,
          isCancelled: () => isTaskCancellationRequested(taskId),
          onLiveUpdate: (patch) => {
            useTaskLiveStore.getState().setLiveState(taskId, patch);
          },
        });
        const current = useTaskStore.getState().tasks[taskId];
        if (
          !current ||
          current.status !== TASK_STATUS_RUNNING ||
          isTaskCancellationRequested(taskId)
        ) {
          return;
        }
        useTaskStore
          .getState()
          .completeTask(
            taskId,
            rhResult.resultUrls,
            current.selectionBounds,
            current.registrationReference,
          );
        return;
      }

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
      let resolvedLayerStack: ReturnType<
        typeof resolveLayerStackFromResult
      > = null;
      if (current.toolResult?.kind === "layer-decomposition") {
        resolvedLayerStack = resolveLayerStackFromResult(task.modelId, result);
        if (!resolvedLayerStack)
          throw new Error("Missing layer stack result");
        useTaskStore.getState().setToolResult(taskId, {
          ...current.toolResult,
          stack: resolvedLayerStack,
        });
      }
      const urls = resolvedLayerStack
        ? resolvedLayerStack.outputs.map((layer) => layer.url)
        : result.structuredOutput?.kind === "layer-stack"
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
            error,
          );
      }
    } finally {
      releaseTaskCancellationRequest(taskId);
    }
  } finally {
    activeResumes.delete(taskId);
  }
}
