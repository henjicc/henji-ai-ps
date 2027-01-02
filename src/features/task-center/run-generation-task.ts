import type { RegistrationFrame, RegistrationQuality } from "../../core/registration";
import type {
  ComfyOutputArtifact,
  ComfyToolTaskResult,
} from "../../core/types/comfyui";
import type { OutputDestination } from "../../core/types/artboard";
import type { ToolTaskResult } from "../../core/types/tool-task-result";
import type { MaskMode } from "../../photoshop/commands/layer";
import type { DocumentTargetSnapshot } from "../../photoshop/queries/document-identity";
import type {
  SelectionBounds,
  SelectionSnapshot,
} from "../../photoshop/queries/selection";
import type { EraseRevealMask } from "../../tools/erase/geometry";
import { t } from "../../i18n";
import {
  getCurrentDocumentContext,
  isTaskCancellationRequested,
  recordTaskTrace,
  releaseTaskCancellationRequest,
  TASK_STATUS_COMPLETED,
  TASK_STATUS_RUNNING,
  useTaskStore,
  type StoredTaskReferenceImage,
  type TabType,
} from "../../store/task-store";
import { clampBatchCount } from "../../core/use-cases/run-generation";
import { taskGenerationCallbacks } from "./generation-lifecycle";
import {
  autoPlaceFirstResultIfActive,
  autoPlaceIfActive,
} from "./place-result";

export interface GenerationTaskExecutionContext {
  taskId: string;
  targetCount: number;
  targetDocument: DocumentTargetSnapshot;
  isCancelled: () => boolean;
  onPrepared: ReturnType<typeof taskGenerationCallbacks>["onPrepared"];
  onSelectionSnapshot: ReturnType<
    typeof taskGenerationCallbacks
  >["onSelectionSnapshot"];
  onPending: ReturnType<typeof taskGenerationCallbacks>["onPending"];
  onToolResult: (result: ToolTaskResult) => void;
  /** Signals that PS capture finished and the task can safely run detached. */
  onCaptureComplete: () => void;
  /** Appends subtask results immediately and triggers first-arrival auto-placement. */
  onSubtaskResult: (info: {
    slotIndex: number;
    urls: string[];
    comfyOutputs?: ComfyOutputArtifact[];
    comfyPromptId?: string;
  }) => void;
  /** Records an individual subtask failure while sibling slots keep running. */
  onSubtaskError: (info: { slotIndex: number; error: unknown }) => void;
}

export interface PinnedGenerationDocumentContext {
  documentId: number;
  documentName: string;
  documentWidth?: number | null;
  documentHeight?: number | null;
}

export interface GenerationTaskOutput {
  resultUrls: string[];
  bounds: SelectionBounds | null;
  registrationReference?: RegistrationFrame | null;
  comfyToolResult?: ComfyToolTaskResult;
  revealMask?: EraseRevealMask | null;
  selectionSnapshot?: SelectionSnapshot;
}

export interface RunGenerationTaskOptions {
  tabType: Extract<TabType, "create" | "erase">;
  attachCanvas?: boolean;
  modelId: string;
  prompt: string;
  generationOptions?: Record<string, unknown>;
  feather: number;
  maskMode: MaskMode;
  registrationQuality?: RegistrationQuality;
  eraseStencilLayerId?: number | null;
  outputDestination?: OutputDestination;
  outputAspectRatio?: string;
  sourceArtboardId?: number | null;
  includeFullCanvasRef?: boolean;
  followSelection?: boolean;
  referenceImages?: StoredTaskReferenceImage[];
  targetCount?: number;
  documentContext?: PinnedGenerationDocumentContext;
  autoPlace?: boolean;
  onTaskCreated?: (taskId: string) => void;
  onCaptureComplete?: () => void;
  execute: (
    context: GenerationTaskExecutionContext,
  ) => Promise<GenerationTaskOutput>;
  onNoDocument?: () => Promise<void> | void;
  onGenerationError?: (message: string) => Promise<void> | void;
  onPlacementError?: (message: string) => Promise<void> | void;
}

export interface RunGenerationTaskResult {
  taskId: string | null;
  status: "no_document" | "completed" | "failed" | "cancelled";
  placed: boolean;
}

/**
 * Shared generation task lifecycle orchestrator for Create and Erase.
 * Separates input capture, remote acceptance (checkpoint), incremental batch
 * arrival + first-result auto-placement, and safe host placement so panels stay
 * thin and paid results are never lost.
 */
export async function runGenerationTask(
  options: RunGenerationTaskOptions,
): Promise<RunGenerationTaskResult> {
  const ctx = options.documentContext ?? getCurrentDocumentContext();
  if (!ctx) {
    if (options.onNoDocument) {
      await options.onNoDocument();
      return { taskId: null, status: "no_document", placed: false };
    }
    throw new Error(t("error_no_doc"));
  }

  const targetCount = clampBatchCount(options.targetCount);
  const created = useTaskStore.getState().createTask({
    documentId: ctx.documentId,
    documentName: ctx.documentName,
    tabType: options.tabType,
    attachCanvas: options.attachCanvas,
    generationOptions: options.generationOptions,
    modelId: options.modelId,
    prompt: options.prompt,
    feather: options.feather,
    maskMode: options.maskMode,
    registrationQuality: options.registrationQuality,
    eraseStencilLayerId: options.eraseStencilLayerId,
    outputDestination: options.outputDestination,
    outputAspectRatio: options.outputAspectRatio,
    sourceArtboardId: options.sourceArtboardId,
    includeFullCanvasRef: options.includeFullCanvasRef,
    followSelection: options.followSelection,
    referenceImages: options.referenceImages,
    targetCount,
  });
  if (!created) {
    return { taskId: null, status: "failed", placed: false };
  }
  options.onTaskCreated?.(created.taskId);

  const pinnedWidth =
    options.documentContext?.documentWidth ??
    created.documentWidth ??
    ctx.documentWidth;
  const pinnedHeight =
    options.documentContext?.documentHeight ??
    created.documentHeight ??
    ctx.documentHeight;
  const targetDocument: DocumentTargetSnapshot = {
    documentId: created.documentId ?? ctx.documentId,
    ...(typeof pinnedWidth === "number" && typeof pinnedHeight === "number"
      ? { width: pinnedWidth, height: pinnedHeight }
      : {}),
  };
  const callbacks = taskGenerationCallbacks(created.taskId);
  const isCancelled = () => isTaskCancellationRequested(created.taskId);

  let captureNotified = false;
  const notifyCaptureComplete = () => {
    if (captureNotified) return;
    captureNotified = true;
    options.onCaptureComplete?.();
  };

  let placedDuringStream = false;
  const pendingStreamPlacements: Array<Promise<void>> = [];

  const onSubtaskResult: GenerationTaskExecutionContext["onSubtaskResult"] = (
    info,
  ) => {
    if (isCancelled()) return;
    const store = useTaskStore.getState();
    const current = store.tasks[created.taskId];
    if (!current || current.status !== TASK_STATUS_RUNNING) return;
    if (typeof store.appendTaskResults !== "function") return;

    const appended = store.appendTaskResults(created.taskId, info.urls, {
      ...(info.comfyOutputs ? { comfyOutputs: info.comfyOutputs } : {}),
      ...(info.comfyOutputs
        ? { toolResultKind: "comfyui-outputs" as const }
        : {}),
      ...(info.comfyPromptId ? { comfyPromptId: info.comfyPromptId } : {}),
    });

    if (
      options.autoPlace !== false &&
      appended.firstNewUrl &&
      typeof autoPlaceFirstResultIfActive === "function"
    ) {
      const placePromise = autoPlaceFirstResultIfActive(
        created.taskId,
        appended.firstNewUrl,
        isCancelled,
      )
        .then((didPlace) => {
          if (didPlace) placedDuringStream = true;
        })
        .catch(async (error) => {
          const msg = error instanceof Error ? error.message : String(error);
          await options.onPlacementError?.(msg);
        });
      pendingStreamPlacements.push(placePromise);
    }
  };

  const onSubtaskError: GenerationTaskExecutionContext["onSubtaskError"] = () => {
    if (isCancelled()) return;
    const store = useTaskStore.getState();
    if (typeof store.incrementFailedSubtasks === "function") {
      store.incrementFailedSubtasks(created.taskId, 1);
    }
  };

  let generationCompleted = false;
  try {
    recordTaskTrace(created.taskId, "capture", {
      detail: "start",
      dedupeSameStage: true,
    });
    const output = await options.execute({
      taskId: created.taskId,
      targetCount,
      targetDocument,
      isCancelled,
      onPrepared: callbacks.onPrepared,
      onSelectionSnapshot: callbacks.onSelectionSnapshot,
      onPending: callbacks.onPending,
      onToolResult: (result) => {
        useTaskStore.getState().setToolResult(created.taskId, result);
      },
      onCaptureComplete: notifyCaptureComplete,
      onSubtaskResult,
      onSubtaskError,
    });
    notifyCaptureComplete();

    const current = useTaskStore.getState().tasks[created.taskId];
    if (isCancelled() || current?.status !== TASK_STATUS_RUNNING) {
      await Promise.allSettled(pendingStreamPlacements);
      return {
        taskId: created.taskId,
        status: "cancelled",
        placed: placedDuringStream,
      };
    }
    if (output.comfyToolResult) {
      const existingComfy =
        current.toolResult?.kind === "comfyui-outputs"
          ? current.toolResult
          : null;
      if (
        !existingComfy ||
        output.comfyToolResult.outputs.length >= existingComfy.outputs.length
      ) {
        useTaskStore
          .getState()
          .setToolResult(created.taskId, output.comfyToolResult);
      }
    }
    if (
      output.selectionSnapshot &&
      (current.hadUserSelection === undefined ||
        current.isPartialSelection === undefined)
    ) {
      useTaskStore
        .getState()
        .setSelectionSnapshot(created.taskId, output.selectionSnapshot);
    }
    if (output.revealMask && !current.eraseMask) {
      useTaskStore
        .getState()
        .prepareTask(
          created.taskId,
          output.bounds,
          output.registrationReference ?? current.registrationReference,
          output.revealMask,
        );
    }
    useTaskStore
      .getState()
      .completeTask(
        created.taskId,
        output.resultUrls,
        output.bounds,
        output.registrationReference ?? null,
      );
    generationCompleted =
      useTaskStore.getState().tasks[created.taskId]?.status ===
      TASK_STATUS_COMPLETED;
  } catch (error) {
    if (isCancelled()) {
      useTaskStore.getState().cancelTask(created.taskId);
      await Promise.allSettled(pendingStreamPlacements);
      return {
        taskId: created.taskId,
        status: "cancelled",
        placed: placedDuringStream,
      };
    }
    // Preserve any results that already arrived during a multi-image fan-out.
    const existing = useTaskStore.getState().tasks[created.taskId];
    if (
      existing &&
      existing.status === TASK_STATUS_RUNNING &&
      Array.isArray(existing.resultUrls) &&
      existing.resultUrls.length > 0
    ) {
      useTaskStore
        .getState()
        .completeTask(
          created.taskId,
          existing.resultUrls,
          existing.selectionBounds,
          existing.registrationReference,
        );
      generationCompleted =
        useTaskStore.getState().tasks[created.taskId]?.status ===
        TASK_STATUS_COMPLETED;
    } else {
      const msg = error instanceof Error ? error.message : String(error);
      useTaskStore.getState().failTask(created.taskId, msg, error);
      await options.onGenerationError?.(msg);
      return { taskId: created.taskId, status: "failed", placed: false };
    }
  } finally {
    releaseTaskCancellationRequest(created.taskId);
  }

  if (pendingStreamPlacements.length > 0) {
    await Promise.allSettled(pendingStreamPlacements);
  }

  if (!generationCompleted) {
    return {
      taskId: created.taskId,
      status: "cancelled",
      placed: placedDuringStream,
    };
  }

  if (options.autoPlace === false) {
    return { taskId: created.taskId, status: "completed", placed: false };
  }

  const latestTask = useTaskStore.getState().tasks[created.taskId];
  if (
    placedDuringStream ||
    latestTask?.autoPlacedFirst ||
    latestTask?.lastPlacedLayerId != null
  ) {
    return {
      taskId: created.taskId,
      status: "completed",
      placed: placedDuringStream || latestTask?.lastPlacedLayerId != null,
    };
  }

  try {
    await autoPlaceIfActive(created.taskId);
    return { taskId: created.taskId, status: "completed", placed: true };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await options.onPlacementError?.(msg);
    return { taskId: created.taskId, status: "completed", placed: false };
  }
}
