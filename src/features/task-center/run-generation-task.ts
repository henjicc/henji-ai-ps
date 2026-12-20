import type { RegistrationFrame, RegistrationQuality } from "../../core/registration";
import type { ComfyToolTaskResult } from "../../core/types/comfyui";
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
  releaseTaskCancellationRequest,
  TASK_STATUS_COMPLETED,
  TASK_STATUS_RUNNING,
  useTaskStore,
  type StoredTaskReferenceImage,
  type TabType,
} from "../../store/task-store";
import { taskGenerationCallbacks } from "./generation-lifecycle";
import { autoPlaceIfActive } from "./place-result";

export interface GenerationTaskExecutionContext {
  taskId: string;
  targetDocument: DocumentTargetSnapshot;
  isCancelled: () => boolean;
  onPrepared: ReturnType<typeof taskGenerationCallbacks>["onPrepared"];
  onSelectionSnapshot: ReturnType<
    typeof taskGenerationCallbacks
  >["onSelectionSnapshot"];
  onPending: ReturnType<typeof taskGenerationCallbacks>["onPending"];
  onToolResult: (result: ToolTaskResult) => void;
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
  documentContext?: PinnedGenerationDocumentContext;
  autoPlace?: boolean;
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
 * Separates input capture, remote acceptance (checkpoint), generation completion,
 * and safe host placement so panels stay thin and paid results are never lost.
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
  });
  if (!created) {
    return { taskId: null, status: "failed", placed: false };
  }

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

  let generationCompleted = false;
  try {
    const output = await options.execute({
      taskId: created.taskId,
      targetDocument,
      isCancelled,
      onPrepared: callbacks.onPrepared,
      onSelectionSnapshot: callbacks.onSelectionSnapshot,
      onPending: callbacks.onPending,
      onToolResult: (result) => {
        useTaskStore.getState().setToolResult(created.taskId, result);
      },
    });
    const current = useTaskStore.getState().tasks[created.taskId];
    if (isCancelled() || current?.status !== TASK_STATUS_RUNNING) {
      return { taskId: created.taskId, status: "cancelled", placed: false };
    }
    if (output.comfyToolResult) {
      useTaskStore
        .getState()
        .setToolResult(created.taskId, output.comfyToolResult);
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
      return { taskId: created.taskId, status: "cancelled", placed: false };
    }
    const msg = error instanceof Error ? error.message : String(error);
    useTaskStore.getState().failTask(created.taskId, msg);
    await options.onGenerationError?.(msg);
    return { taskId: created.taskId, status: "failed", placed: false };
  } finally {
    releaseTaskCancellationRequest(created.taskId);
  }

  if (!generationCompleted) {
    return { taskId: created.taskId, status: "cancelled", placed: false };
  }

  if (options.autoPlace === false) {
    return { taskId: created.taskId, status: "completed", placed: false };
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
