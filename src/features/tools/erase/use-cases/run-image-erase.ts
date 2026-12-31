import { app } from "../../../../photoshop/host";
import {
  enterEraseMode,
  captureEraseInputs,
  captureEraseInputsFromSelection,
  createStencilFromSelection,
  applySelectionAdjustment,
  deleteLayerIfExists,
  restorePreviousToolState,
  type CaptureEraseResult,
} from "../../../../photoshop/commands/erase-mask";
import { getSelectionBounds } from "../../../../photoshop/queries/selection";
import type { DocumentTargetSnapshot } from "../../../../photoshop/queries/document-identity";
import { findEraseModelById } from "../../../../models/erase";
import {
  assertProviderEnabledForSubmission,
  assertProviderReadyForSubmission,
  getDefaultSdkGenerationBridge,
  type SdkGenerationBridge,
} from "../../../../infrastructure/ai-sdk";
import type { EraseModel } from "../../../../core/types/erase";
import type { GenerationCheckpoint } from "../../../../core/types/generation-checkpoint";
import type {
  CancelCheck,
  GenPayload,
  ModelUiControlValue,
} from "../../../../core/types";
import { parseAnyDataUrl } from "../../../../core/media/image-inspection";
import { decodePngToRgba } from "../../../../core/media/png-decoder";
import {
  encodedMediaFromDataUrl,
  executeComfyToolWorkflow,
  isComfyModelId,
  type ComfyUploadMedia,
} from "../../../../infrastructure/comfyui";
import {
  assertExtensionModelEnabled,
  executeExtensionImageGeneration,
  isExtensionModelId,
} from "../../../../infrastructure/extensions/runtime";
import { getComfyUiConfig } from "../../../../infrastructure/storage";
import {
  useTaskStore,
  getCurrentDocumentContext,
} from "../../../../store/task-store";
import { useTaskLiveStore } from "../../../../store/task-live-store";
import { useEraseStore } from "../../../../store/erase-store";
import {
  normalizeProviderConcurrencyKey,
  providerConcurrencyScheduler,
  type AsyncMutex,
  type ProviderConcurrencyScheduler,
  type TaskConcurrencySnapshot,
} from "../../../../core/scheduler/provider-concurrency";
import {
  clampBatchCount,
  psCaptureMutex,
} from "../../../../core/use-cases/run-generation";
import { runGenerationTask } from "../../../task-center/run-generation-task";
import { t } from "../../../../i18n";

// Matches the Edit tab's own default feather value; applied to the erase
// result's reveal-mask (expand-then-feather, see applyRevealMaskFromLayer).
const ERASE_DEFAULT_FEATHER = 25;

export interface EraseRunOptions {
  /** Number of independent erase calls to fan out (1..6, default 1). */
  count?: number;
  captureMutex?: AsyncMutex;
  concurrencyScheduler?: ProviderConcurrencyScheduler;
  onTaskCreated?: (taskId: string) => void;
  onCaptureComplete?: () => void;
  onGenerationError?: (message: string) => Promise<void> | void;
  onPlacementError?: (message: string) => Promise<void> | void;
}

function isEraseCancelledError(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.message === "Cancelled" || error.message === "cancelled") {
      return true;
    }
  }
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (code === "cancelled") return true;
  }
  return false;
}

function resolveComfyEraseMedia(captured: CaptureEraseResult): {
  sourceMedia: ComfyUploadMedia;
  maskMedia: ComfyUploadMedia;
  width: number;
  height: number;
} {
  const sourceMedia: ComfyUploadMedia = captured.imageRaw
    ? {
        kind: "raw",
        pixels: captured.imageRaw.pixels,
        width: captured.imageRaw.width,
        height: captured.imageRaw.height,
        channels: 3,
      }
    : encodedMediaFromDataUrl(captured.image);

  let maskMedia: ComfyUploadMedia;
  if (captured.maskRaw) {
    maskMedia = {
      kind: "raw",
      pixels: captured.maskRaw.pixels,
      width: captured.maskRaw.width,
      height: captured.maskRaw.height,
      channels: 1,
    };
  } else {
    const parsed = parseAnyDataUrl(captured.mask);
    const decoded = parsed ? decodePngToRgba(parsed.bytes) : null;
    if (decoded) {
      const pixelCount = decoded.width * decoded.height;
      const gray = new Uint8Array(pixelCount);
      for (let i = 0; i < pixelCount; i += 1) {
        gray[i] = decoded.rgba[i * 4];
      }
      maskMedia = {
        kind: "raw",
        pixels: gray,
        width: decoded.width,
        height: decoded.height,
        channels: 1,
      };
    } else {
      maskMedia = encodedMediaFromDataUrl(captured.mask);
    }
  }

  return {
    sourceMedia,
    maskMedia,
    width: captured.imageRaw?.width ?? captured.region.width,
    height: captured.imageRaw?.height ?? captured.region.height,
  };
}

async function runEraseFanOut(options: {
  taskId: string;
  model: EraseModel;
  payload: GenPayload;
  captured?: CaptureEraseResult;
  count: number;
  scheduler: ProviderConcurrencyScheduler;
  isCancelled: () => boolean;
  onPending: (checkpoint: GenerationCheckpoint) => Promise<void>;
  onSubtaskResult: (info: { slotIndex: number; urls: string[] }) => void;
  onSubtaskError: (info: { slotIndex: number; error: unknown }) => void;
}): Promise<string[]> {
  const {
    taskId,
    model,
    payload,
    captured,
    count,
    scheduler,
    isCancelled,
    onPending,
    onSubtaskResult,
    onSubtaskError,
  } = options;
  const providerKey = normalizeProviderConcurrencyKey(
    model.providerId || model.provider,
  );
  let completedCount = 0;
  let failedCount = 0;
  let lastConcurrency: TaskConcurrencySnapshot = {
    providerId: providerKey,
    activeSlots: 0,
    queuedSlots: 0,
  };
  const collectedUrls: string[] = [];
  const seenUrls = new Set<string>();
  let firstError: unknown = null;

  const syncLiveState = () => {
    if (isCancelled()) return;
    const phase =
      lastConcurrency.activeSlots > 0
        ? ("executing" as const)
        : lastConcurrency.queuedSlots > 0
          ? ("queued" as const)
          : undefined;
    useTaskLiveStore.getState().setLiveState(taskId, {
      providerId: lastConcurrency.providerId,
      activeSlots: lastConcurrency.activeSlots,
      queuedSlots: lastConcurrency.queuedSlots,
      queuePosition: lastConcurrency.queuePosition,
      completedCount,
      failedCount,
      targetCount: count,
      ...(phase ? { phase } : {}),
    });
  };

  const slots = Array.from({ length: count }, (_, slotIndex) =>
    scheduler
      .schedule({
        providerId: providerKey,
        taskId,
        slotIndex,
        isCancelled,
        onStateChange: (snapshot) => {
          lastConcurrency = snapshot;
          syncLiveState();
        },
        run: async () => {
          if (isCancelled()) throw new Error("Cancelled");
          let urls: string[];
          if (isExtensionModelId(model.id)) {
            assertExtensionModelEnabled(model.id, { kind: "erase" });
            urls = await executeExtensionImageGeneration(
              model.id,
              {
                ...payload,
                _extTask: "erase",
                _extIsEditMode: true,
                ...(captured
                  ? {
                      _imagesToUpload: [captured.image],
                      // `captured.mask` is already a white=erase, black=keep PNG data URL
                      // on both Imaging API and legacy capture paths; no inversion needed.
                      _extMaskImage: captured.mask,
                      _extWidth: captured.imageRaw?.width ?? captured.region.width,
                      _extHeight:
                        captured.imageRaw?.height ?? captured.region.height,
                    }
                  : {}),
              },
              {
                requestId: `${taskId}#${slotIndex}`,
                isCancelled,
              },
            );
          } else if (isComfyModelId(model.id)) {
            if (!captured) {
              throw new Error(t("error_invalid_image_data"));
            }
            const media = resolveComfyEraseMedia(captured);
            const executed = await executeComfyToolWorkflow({
              modelId: model.id,
              requestId: `${taskId}#${slotIndex}`,
              sourceMedia: media.sourceMedia,
              maskMedia: media.maskMedia,
              width: media.width,
              height: media.height,
              comfyParams:
                (payload._comfyParams as
                  | Record<string, ModelUiControlValue>
                  | undefined) ?? {},
              taskMode: "erase",
              isCancelled,
              onPending: slotIndex === 0 ? onPending : undefined,
            });
            urls = executed.resultUrls;
          } else {
            urls = await runSdkErase({
              modelId: model.id,
              payload: { ...payload },
              requestId: `${taskId}#${slotIndex}`,
              isCancelled,
              onPending: slotIndex === 0 ? onPending : undefined,
            });
          }
          const validUrls = (urls ?? [])
            .map((u) => (typeof u === "string" ? u.trim() : ""))
            .filter(Boolean);
          if (validUrls.length === 0) {
            throw new Error(t("error_no_images"));
          }
          return validUrls;
        },
      })
      .then((urls) => {
        if (isCancelled()) return;
        completedCount += 1;
        const freshUrls: string[] = [];
        for (const url of urls) {
          if (!seenUrls.has(url)) {
            seenUrls.add(url);
            collectedUrls.push(url);
            freshUrls.push(url);
          }
        }
        syncLiveState();
        if (freshUrls.length > 0) {
          onSubtaskResult({ slotIndex, urls: freshUrls });
        }
      })
      .catch((error) => {
        if (isCancelled() || isEraseCancelledError(error)) {
          return;
        }
        failedCount += 1;
        if (firstError === null) firstError = error;
        syncLiveState();
        onSubtaskError({ slotIndex, error });
      }),
  );

  await Promise.allSettled(slots);

  if (isCancelled()) {
    throw new Error("Cancelled");
  }
  if (collectedUrls.length === 0) {
    throw firstError ?? new Error(t("error_no_images"));
  }
  return collectedUrls;
}

export interface RunSdkEraseInput {
  modelId: string;
  payload: GenPayload;
  requestId: string;
  isCancelled?: CancelCheck;
  onPending?: (checkpoint: GenerationCheckpoint) => Promise<void>;
  sdkGenerationBridge?: SdkGenerationBridge;
}

export async function runSdkErase(input: RunSdkEraseInput): Promise<string[]> {
  const bridge = input.sdkGenerationBridge ?? getDefaultSdkGenerationBridge();
  if (!bridge.supports(input.modelId)) {
    throw new Error(`No SDK erase binding for model: ${input.modelId}`);
  }
  return bridge.generate({
    legacyModelId: input.modelId,
    payload: input.payload,
    requestId: input.requestId,
    isCancelled: input.isCancelled,
    onPending: input.onPending,
  });
}

async function resolveReadyEraseModel(modelId: string): Promise<EraseModel> {
  if (isExtensionModelId(modelId)) {
    assertExtensionModelEnabled(modelId, { kind: "erase" });
  }
  const model = findEraseModelById(modelId);
  if (!model) throw new Error(t("error_no_erase_model"));
  if (isExtensionModelId(model.id)) {
    return model;
  }
  if (
    isComfyModelId(model.id) ||
    (model.providerId || model.provider).toLowerCase() === "comfyui"
  ) {
    const cfg = getComfyUiConfig();
    if (!cfg.enabled || !cfg.baseUrl.trim()) {
      throw new Error(t("comfy_error_disabled"));
    }
    return model;
  }
  await assertProviderReadyForSubmission(model.providerId || model.provider, {
    providerLabel: model.provider,
  });
  return model;
}

function buildDocumentTarget(
  documentId: number,
  width?: number | null,
  height?: number | null,
): DocumentTargetSnapshot {
  return {
    documentId,
    ...(typeof width === "number" && typeof height === "number"
      ? { width, height }
      : {}),
  };
}

/** Create the red paint layer and enter full-page drawing mode. */
export async function enterEraseDrawing(
  modelId: string,
  modelOptions: Record<string, string> = {},
): Promise<void> {
  const ctx = getCurrentDocumentContext();
  if (!ctx) throw new Error(t("error_no_doc"));

  await resolveReadyEraseModel(modelId);

  const target = buildDocumentTarget(
    ctx.documentId,
    ctx.documentWidth,
    ctx.documentHeight,
  );
  const { layerId, prevForegroundColor, prevToolId } = await enterEraseMode(
    t("label_erase_mask_layer"),
    target,
  );
  useEraseStore.getState().startDrawing({
    modelId,
    modelOptions,
    documentId: ctx.documentId,
    documentName: ctx.documentName,
    documentWidth: ctx.documentWidth ?? null,
    documentHeight: ctx.documentHeight ?? null,
    redLayerId: layerId,
    prevForegroundColor,
    prevToolId,
  });
}

/** Discard the red paint layer, restore the user's prior tool/color, and leave drawing mode. */
export async function cancelErase(): Promise<void> {
  const { redLayerId, documentId, prevForegroundColor, prevToolId } =
    useEraseStore.getState();
  useEraseStore.getState().setBusy(true);
  try {
    if (redLayerId != null && documentId != null) {
      await deleteLayerIfExists(redLayerId, documentId);
    }
    await restorePreviousToolState(prevForegroundColor, prevToolId);
  } finally {
    useEraseStore.getState().exit();
  }
}

/**
 * Confirm: export the painted region as image+mask, hand off to the task
 * center (same async lifecycle as Edit-tab generation), and leave drawing
 * mode. The caller (EraseDrawingView) is expected to surface thrown errors.
 */
export async function confirmErase(
  options: EraseRunOptions = {},
): Promise<void> {
  const {
    modelId,
    modelOptions,
    documentId,
    documentName,
    documentWidth,
    documentHeight,
    redLayerId,
    prevForegroundColor,
    prevToolId,
  } = useEraseStore.getState();
  if (!modelId || documentId == null || redLayerId == null) return;

  let exited = false;
  const exitAndRestore = async () => {
    if (exited) return;
    exited = true;
    await restorePreviousToolState(prevForegroundColor, prevToolId);
    useEraseStore.getState().exit();
  };

  let model: EraseModel;
  try {
    model = await resolveReadyEraseModel(modelId);
  } catch (error) {
    await exitAndRestore();
    throw error;
  }

  useEraseStore.getState().setBusy(true);

  const effectiveCount = clampBatchCount(options.count);
  const captureLock = options.captureMutex ?? psCaptureMutex;
  const scheduler =
    options.concurrencyScheduler ?? providerConcurrencyScheduler;

  let capturedStencilLayerId: number | null = null;
  let activeTaskId: string | null = null;
  let stencilDiscarded = false;
  const discardStencil = () => {
    if (stencilDiscarded) return;
    const stencilId =
      capturedStencilLayerId ??
      (activeTaskId
        ? useTaskStore.getState().tasks[activeTaskId]?.eraseStencilLayerId
        : null);
    if (stencilId != null) {
      stencilDiscarded = true;
      capturedStencilLayerId = null;
      deleteLayerIfExists(stencilId, documentId).catch(() => {});
    }
  };

  const outcome = await runGenerationTask({
    tabType: "erase",
    modelId,
    prompt: model.name,
    generationOptions: modelOptions,
    feather: ERASE_DEFAULT_FEATHER,
    maskMode: "none",
    targetCount: effectiveCount,
    onTaskCreated: options.onTaskCreated,
    onCaptureComplete: options.onCaptureComplete,
    documentContext: {
      documentId,
      documentName,
      documentWidth,
      documentHeight,
    },
    execute: async ({
      taskId,
      targetDocument,
      isCancelled,
      onPrepared,
      onPending,
      onCaptureComplete,
      onSubtaskResult,
      onSubtaskError,
    }) => {
      activeTaskId = taskId;
      try {
        const captured = await captureLock.runExclusive(async () => {
          const inputs = await captureEraseInputs(
            redLayerId,
            taskId,
            targetDocument,
          );
          capturedStencilLayerId = inputs.stencilLayerId;
          useTaskStore
            .getState()
            .setEraseStencilLayerId(taskId, inputs.stencilLayerId);

          const bounds = {
            left: inputs.region.left,
            top: inputs.region.top,
            right: inputs.region.left + inputs.region.width,
            bottom: inputs.region.top + inputs.region.height,
            width: inputs.region.width,
            height: inputs.region.height,
          };
          // Persist bounds + original reveal mask BEFORE remote submission so
          // restart-resume can recover exact placement even after checkpoint cleanup.
          onPrepared(bounds, null, inputs.revealMask);

          // Drawing mode's job is done once inputs are captured; submission +
          // progress now live in the task center, same as Edit-tab generation.
          await exitAndRestore();
          return { ...inputs, bounds };
        });

        onCaptureComplete();

        if (isCancelled()) {
          throw new Error("Cancelled");
        }

        const payload = model.createPayload({
          image: captured.image,
          mask: captured.mask,
          outputFormat: model.defaultOutputFormat,
          options: modelOptions,
        });

        if (isExtensionModelId(model.id)) {
          assertExtensionModelEnabled(model.id, { kind: "erase" });
        } else if (isComfyModelId(model.id)) {
          const cfg = getComfyUiConfig();
          if (!cfg.enabled || !cfg.baseUrl.trim()) {
            throw new Error(t("comfy_error_disabled"));
          }
        } else {
          assertProviderEnabledForSubmission(model.providerId || model.provider, {
            providerLabel: model.provider,
          });
        }

        const resultUrls = await runEraseFanOut({
          taskId,
          model,
          payload,
          captured,
          count: effectiveCount,
          scheduler,
          isCancelled,
          onPending,
          onSubtaskResult,
          onSubtaskError,
        });

        return { resultUrls, bounds: captured.bounds };
      } catch (e) {
        await exitAndRestore();
        discardStencil();
        // capture may fail before the red layer is swapped for the stencil
        // (e.g. nothing painted) — best-effort no-op if it's already gone.
        deleteLayerIfExists(redLayerId, documentId).catch(() => {});
        const rawMsg = e instanceof Error ? e.message : String(e);
        if (rawMsg === "erase_no_paint") {
          throw new Error(t("error_no_erase_paint"));
        }
        throw e;
      }
    },
    onGenerationError:
      options.onGenerationError ??
      (async (msg) => {
        await app.showAlert(t("error_erase_failed") + `: ${msg}`);
      }),
    onPlacementError:
      options.onPlacementError ??
      (async (msg) => {
        await app.showAlert(t("error_place_failed") + `: ${msg}`);
      }),
  });

  if (outcome.taskId === null) {
    await exitAndRestore();
  }
  if (outcome.status !== "completed") {
    discardStencil();
  }
}

/**
 * "使用现有选区": skip drawing mode entirely and build the erase mask straight
 * from the document's current selection. Shows an alert and does nothing if
 * there's no active selection — the user can either draw a mask or make one
 * themselves and click this again.
 */
export interface PinnedEraseDocumentContext {
  documentId: number;
  documentName: string;
  documentWidth?: number | null;
  documentHeight?: number | null;
}

export async function eraseFromExistingSelection(
  modelId: string,
  modelOptions: Record<string, string> = {},
  pinnedContext?: PinnedEraseDocumentContext,
  options: EraseRunOptions = {},
): Promise<void> {
  const ctx = pinnedContext ?? getCurrentDocumentContext();
  if (!ctx) throw new Error(t("error_no_doc"));

  const model = await resolveReadyEraseModel(modelId);
  const target = buildDocumentTarget(
    ctx.documentId,
    ctx.documentWidth,
    ctx.documentHeight,
  );
  const expectedSize =
    target.width !== undefined && target.height !== undefined
      ? { width: target.width, height: target.height }
      : undefined;

  const effectiveCount = clampBatchCount(options.count);
  const captureLock = options.captureMutex ?? psCaptureMutex;
  const scheduler =
    options.concurrencyScheduler ?? providerConcurrencyScheduler;

  const initialBounds = await captureLock.runExclusive(() =>
    getSelectionBounds(ctx.documentId, expectedSize),
  );
  if (!initialBounds) {
    await app.showAlert(t("error_no_selection_for_erase"));
    return;
  }

  let capturedStencilLayerId: number | null = null;
  let activeTaskId: string | null = null;
  let stencilDiscarded = false;
  const discardStencil = () => {
    if (stencilDiscarded) return;
    const stencilId =
      capturedStencilLayerId ??
      (activeTaskId
        ? useTaskStore.getState().tasks[activeTaskId]?.eraseStencilLayerId
        : null);
    if (stencilId != null) {
      stencilDiscarded = true;
      capturedStencilLayerId = null;
      deleteLayerIfExists(stencilId, ctx.documentId).catch(() => {});
    }
  };

  const outcome = await runGenerationTask({
    tabType: "erase",
    modelId,
    prompt: model.name,
    generationOptions: modelOptions,
    feather: ERASE_DEFAULT_FEATHER,
    maskMode: "none",
    targetCount: effectiveCount,
    onTaskCreated: options.onTaskCreated,
    onCaptureComplete: options.onCaptureComplete,
    documentContext: {
      documentId: ctx.documentId,
      documentName: ctx.documentName,
      documentWidth: ctx.documentWidth,
      documentHeight: ctx.documentHeight,
    },
    execute: async ({
      taskId,
      targetDocument,
      isCancelled,
      onPrepared,
      onPending,
      onCaptureComplete,
      onSubtaskResult,
      onSubtaskError,
    }) => {
      activeTaskId = taskId;
      try {
        const captured = await captureLock.runExclusive(async () => {
          const inputs = await captureEraseInputsFromSelection(
            taskId,
            targetDocument,
          );
          capturedStencilLayerId = inputs.stencilLayerId;
          useTaskStore
            .getState()
            .setEraseStencilLayerId(taskId, inputs.stencilLayerId);

          const bounds = {
            left: inputs.region.left,
            top: inputs.region.top,
            right: inputs.region.left + inputs.region.width,
            bottom: inputs.region.top + inputs.region.height,
            width: inputs.region.width,
            height: inputs.region.height,
          };
          onPrepared(bounds, null, inputs.revealMask);
          return { ...inputs, bounds };
        });

        onCaptureComplete();

        if (isCancelled()) {
          throw new Error("Cancelled");
        }

        const payload = model.createPayload({
          image: captured.image,
          mask: captured.mask,
          outputFormat: model.defaultOutputFormat,
          options: modelOptions,
        });

        if (isExtensionModelId(model.id)) {
          assertExtensionModelEnabled(model.id, { kind: "erase" });
        } else if (isComfyModelId(model.id)) {
          const cfg = getComfyUiConfig();
          if (!cfg.enabled || !cfg.baseUrl.trim()) {
            throw new Error(t("comfy_error_disabled"));
          }
        } else {
          assertProviderEnabledForSubmission(model.providerId || model.provider, {
            providerLabel: model.provider,
          });
        }

        const resultUrls = await runEraseFanOut({
          taskId,
          model,
          payload,
          captured,
          count: effectiveCount,
          scheduler,
          isCancelled,
          onPending,
          onSubtaskResult,
          onSubtaskError,
        });

        return { resultUrls, bounds: captured.bounds };
      } catch (e) {
        discardStencil();
        const rawMsg = e instanceof Error ? e.message : String(e);
        if (rawMsg === "erase_no_paint") {
          throw new Error(t("error_no_erase_paint"));
        }
        throw e;
      }
    },
    onGenerationError:
      options.onGenerationError ??
      (async (msg) => {
        await app.showAlert(t("error_erase_failed") + `: ${msg}`);
      }),
    onPlacementError:
      options.onPlacementError ??
      (async (msg) => {
        await app.showAlert(t("error_place_failed") + `: ${msg}`);
      }),
  });

  if (outcome.status !== "completed") {
    discardStencil();
  }
}

/**
 * "使用现有选区" entry point: snapshot the current selection into a base
 * layer and enter the full-page selection-adjustment view (expand/contract/
 * smooth previews), instead of submitting immediately. Shows an alert and
 * does nothing if there's no active selection.
 */
export async function startSelectionAdjustment(
  modelId: string,
  modelOptions: Record<string, string> = {},
): Promise<void> {
  const ctx = getCurrentDocumentContext();
  if (!ctx) throw new Error(t("error_no_doc"));

  await resolveReadyEraseModel(modelId);
  const target = buildDocumentTarget(
    ctx.documentId,
    ctx.documentWidth,
    ctx.documentHeight,
  );
  const expectedSize =
    target.width !== undefined && target.height !== undefined
      ? { width: target.width, height: target.height }
      : undefined;

  const bounds = await getSelectionBounds(ctx.documentId, expectedSize);
  if (!bounds) {
    await app.showAlert(t("error_no_selection_for_erase"));
    return;
  }

  const baseStencilLayerId = await createStencilFromSelection(
    `erase_base_${Date.now()}`,
    target,
  );
  useEraseStore.getState().startAdjustingSelection({
    modelId,
    modelOptions,
    documentId: ctx.documentId,
    documentName: ctx.documentName,
    documentWidth: ctx.documentWidth ?? null,
    documentHeight: ctx.documentHeight ?? null,
    baseStencilLayerId,
  });
}

/** Restore the original (pre-adjustment) selection, discard the base snapshot, and exit. */
export async function cancelSelectionAdjustment(): Promise<void> {
  const {
    baseStencilLayerId,
    documentId,
    documentWidth,
    documentHeight,
  } = useEraseStore.getState();
  useEraseStore.getState().setBusy(true);
  try {
    if (baseStencilLayerId != null && documentId != null) {
      const target = buildDocumentTarget(
        documentId,
        documentWidth,
        documentHeight,
      );
      // size=0/smooth=0 just reloads the base snapshot, i.e. the original selection.
      try {
        await applySelectionAdjustment(baseStencilLayerId, 0, 0, target);
      } catch (error) {
        console.warn(
          "[Erase] Could not restore selection on target document:",
          error,
        );
      }
      await deleteLayerIfExists(baseStencilLayerId, documentId);
    }
  } finally {
    useEraseStore.getState().exit();
  }
}

/**
 * Discard the base snapshot, leave the adjustment view, and run the erase
 * pipeline strictly on the original target document.
 */
export async function confirmSelectionAdjustment(
  options: EraseRunOptions = {},
): Promise<void> {
  const {
    modelId,
    modelOptions,
    baseStencilLayerId,
    documentId,
    documentName,
    documentWidth,
    documentHeight,
  } = useEraseStore.getState();
  if (!modelId || documentId == null) {
    useEraseStore.getState().exit();
    return;
  }

  await resolveReadyEraseModel(modelId);

  const captureLock = options.captureMutex ?? psCaptureMutex;
  const expectedSize =
    typeof documentWidth === "number" && typeof documentHeight === "number"
      ? { width: documentWidth, height: documentHeight }
      : undefined;
  const currentBounds = await captureLock.runExclusive(() =>
    getSelectionBounds(documentId, expectedSize),
  );
  if (!currentBounds) {
    await app.showAlert(t("error_no_selection_for_erase"));
    return;
  }

  useEraseStore.getState().setBusy(true);
  if (baseStencilLayerId != null) {
    await deleteLayerIfExists(baseStencilLayerId, documentId);
  }
  useEraseStore.getState().exit();

  await eraseFromExistingSelection(
    modelId,
    modelOptions,
    {
      documentId,
      documentName,
      documentWidth,
      documentHeight,
    },
    options,
  );
}
