import type { ToolTaskResult } from "../../core/types/tool-task-result";
import {
  normalizeProviderConcurrencyKey,
  providerConcurrencyScheduler,
  type AsyncMutex,
  type ProviderConcurrencyScheduler,
} from "../../core/scheduler/provider-concurrency";
import { psCaptureMutex } from "../../core/use-cases/run-generation";
import type { DocumentTargetSnapshot } from "../../photoshop/queries/document-identity";
import {
  getCurrentDocumentContext,
  useTaskStore,
  isTaskCancellationRequested,
  recordTaskTrace,
  releaseTaskCancellationRequest,
  TASK_STATUS_RUNNING,
} from "../../store/task-store";
import { useTaskLiveStore } from "../../store/task-live-store";
import { taskGenerationCallbacks } from "./generation-lifecycle";
import { t } from "../../i18n";

export interface ToolTaskContext {
  requestId: string;
  targetDocument: DocumentTargetSnapshot;
  isCancelled: () => boolean;
  onPending: ReturnType<typeof taskGenerationCallbacks>["onPending"];
  onCaptured: (result: ToolTaskResult) => void;
}

function inferProviderId(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  if (!trimmed) return "unknown";
  if (trimmed.startsWith("comfyui:")) return "comfyui";
  const prefix = trimmed.split("-")[0];
  return normalizeProviderConcurrencyKey(prefix || trimmed);
}

function assertCapturedSourceMatchesTask(
  task: {
    documentId: number;
    documentWidth?: number;
    documentHeight?: number;
  },
  metadata: ToolTaskResult,
): void {
  const source = metadata.source;
  if (source.documentId !== task.documentId) {
    throw new Error("Captured source document does not match task document");
  }
  if (
    task.documentWidth !== undefined &&
    task.documentHeight !== undefined &&
    source.width !== undefined &&
    source.height !== undefined &&
    (source.width !== task.documentWidth ||
      source.height !== task.documentHeight)
  ) {
    throw new Error("Captured source dimensions do not match task document");
  }
}

/** Generation belongs to the task, so switching tool views cannot lose a paid result. */
export async function runToolTask<T>(options: {
  kind: Exclude<ToolTaskResult["kind"], "comfyui-outputs">;
  modelId: string;
  providerId?: string;
  parameters?: Record<string, unknown>;
  prompt: string;
  isCancelled?: () => boolean;
  captureMutex?: AsyncMutex;
  concurrencyScheduler?: ProviderConcurrencyScheduler;
  onTaskCreated?: (taskId: string) => void;
  /**
   * Fires as soon as PS capture finishes (when a provider slot is immediately
   * available) or as soon as the job enters the provider queue (when busy),
   * letting non-blocking RPC callers return `{ taskId }` immediately.
   */
  onReadyToDetach?: (taskId: string) => void;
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
    targetCount: 1,
  });
  if (!task) throw new Error("Unable to create task");
  options.onTaskCreated?.(task.taskId);

  const targetDocument: DocumentTargetSnapshot = {
    documentId: task.documentId,
    width: task.documentWidth ?? context.documentWidth,
    height: task.documentHeight ?? context.documentHeight,
  };
  const isCancelled = () =>
    Boolean(options.isCancelled?.()) || isTaskCancellationRequested(task.taskId);

  const providerKey = normalizeProviderConcurrencyKey(
    options.providerId ?? inferProviderId(options.modelId),
  );
  const scheduler =
    options.concurrencyScheduler ?? providerConcurrencyScheduler;
  const captureLock = options.captureMutex ?? psCaptureMutex;

  let detachNotified = false;
  const markReadyToDetach = () => {
    if (detachNotified) return;
    detachNotified = true;
    options.onReadyToDetach?.(task.taskId);
  };

  try {
    const output = await scheduler.schedule({
      providerId: providerKey,
      taskId: task.taskId,
      slotIndex: 0,
      isCancelled,
      onStateChange: (snapshot) => {
        if (isCancelled()) return;
        const phase =
          snapshot.activeSlots > 0
            ? ("executing" as const)
            : snapshot.queuedSlots > 0
              ? ("queued" as const)
              : undefined;
        useTaskLiveStore.getState().setLiveState(task.taskId, {
          providerId: snapshot.providerId,
          activeSlots: snapshot.activeSlots,
          queuedSlots: snapshot.queuedSlots,
          queuePosition: snapshot.queuePosition,
          completedCount: 0,
          failedCount: 0,
          targetCount: 1,
          ...(phase ? { phase } : {}),
        });
        if (snapshot.activeSlots === 0 && snapshot.queuedSlots > 0) {
          markReadyToDetach();
        }
      },
      run: async () => {
        let releaseCaptureLock!: () => void;
        const captureReleased = new Promise<void>((resolve) => {
          releaseCaptureLock = resolve;
        });
        let markCaptureAcquired!: () => void;
        const captureAcquired = new Promise<void>((resolve) => {
          markCaptureAcquired = resolve;
        });
        let released = false;
        const safeReleaseCapture = () => {
          if (released) return;
          released = true;
          releaseCaptureLock();
        };

        const captureLockDone = captureLock.runExclusive(async () => {
          markCaptureAcquired();
          await captureReleased;
        });
        await captureAcquired;

        const captureStart = Date.now();
        recordTaskTrace(task.taskId, "capture", {
          detail: options.kind,
          dedupeSameStage: true,
        });
        try {
          if (isCancelled()) throw new Error("Cancelled");
          return await options.generate({
            requestId: task.taskId,
            targetDocument,
            isCancelled,
            onPending: taskGenerationCallbacks(task.taskId).onPending,
            onCaptured: (capturedResult) => {
              try {
                assertCapturedSourceMatchesTask(task, capturedResult);
                useTaskStore
                  .getState()
                  .setToolResult(task.taskId, capturedResult);
                recordTaskTrace(task.taskId, "capture", {
                  detail: "done",
                  durationMs: Math.max(0, Date.now() - captureStart),
                  patch: {
                    ...(capturedResult.source.width
                      ? { inputWidth: capturedResult.source.width }
                      : {}),
                    ...(capturedResult.source.height
                      ? { inputHeight: capturedResult.source.height }
                      : {}),
                  },
                });
              } finally {
                safeReleaseCapture();
                markReadyToDetach();
              }
            },
          });
        } finally {
          safeReleaseCapture();
          await captureLockDone.catch(() => undefined);
        }
      },
    });
    const result = options.result(output);
    assertCapturedSourceMatchesTask(task, result.metadata);
    if (
      isCancelled() ||
      useTaskStore.getState().tasks[task.taskId]?.status !== TASK_STATUS_RUNNING
    ) {
      throw new Error("Cancelled");
    }
    useTaskStore.getState().setToolResult(task.taskId, result.metadata);
    useTaskStore.getState().completeTask(task.taskId, result.urls, null);
    markReadyToDetach();
    return { ...output, taskId: task.taskId };
  } catch (error) {
    if (isCancelled()) useTaskStore.getState().cancelTask(task.taskId);
    else
      useTaskStore
        .getState()
        .failTask(
          task.taskId,
          error instanceof Error ? error.message : String(error),
          error,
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
