import { app } from "../../../../photoshop/host";
import {
  enterEraseMode,
  captureEraseInputs,
  captureEraseInputsFromSelection,
  createStencilFromSelection,
  applySelectionAdjustment,
  deleteLayerIfExists,
  restorePreviousToolState,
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
import type { CancelCheck, GenPayload } from "../../../../core/types";
import {
  useTaskStore,
  getCurrentDocumentContext,
} from "../../../../store/task-store";
import { useEraseStore } from "../../../../store/erase-store";
import { runGenerationTask } from "../../../task-center/run-generation-task";
import { t } from "../../../../i18n";

// Matches the Edit tab's own default feather value; applied to the erase
// result's reveal-mask (expand-then-feather, see applyRevealMaskFromLayer).
const ERASE_DEFAULT_FEATHER = 25;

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
  const model = findEraseModelById(modelId);
  if (!model) throw new Error(t("error_no_erase_model"));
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
export async function confirmErase(): Promise<void> {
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

  let capturedStencilLayerId: number | null = null;
  let activeTaskId: string | null = null;
  const discardStencil = () => {
    const stencilId =
      capturedStencilLayerId ??
      (activeTaskId
        ? useTaskStore.getState().tasks[activeTaskId]?.eraseStencilLayerId
        : null);
    if (stencilId != null) {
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
    }) => {
      activeTaskId = taskId;
      try {
        const { image, mask, region, stencilLayerId, revealMask } =
          await captureEraseInputs(redLayerId, taskId, targetDocument);
        capturedStencilLayerId = stencilLayerId;
        useTaskStore.getState().setEraseStencilLayerId(taskId, stencilLayerId);

        const bounds = {
          left: region.left,
          top: region.top,
          right: region.left + region.width,
          bottom: region.top + region.height,
          width: region.width,
          height: region.height,
        };
        // Persist bounds + original reveal mask BEFORE remote submission so
        // restart-resume can recover exact placement even after checkpoint cleanup.
        onPrepared(bounds, null, revealMask);

        // Drawing mode's job is done once inputs are captured; submission +
        // progress now live in the task center, same as Edit-tab generation.
        await exitAndRestore();

        if (isCancelled()) {
          throw new Error("cancelled");
        }

        const payload = model.createPayload({
          image,
          mask,
          outputFormat: model.defaultOutputFormat,
          options: modelOptions,
        });

        assertProviderEnabledForSubmission(model.providerId || model.provider, {
          providerLabel: model.provider,
        });
        const resultUrls = await runSdkErase({
          modelId: model.id,
          payload,
          requestId: taskId,
          isCancelled,
          onPending,
        });
        if (!resultUrls || resultUrls.length === 0) {
          throw new Error(t("error_no_images"));
        }

        return { resultUrls, bounds };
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
    onGenerationError: async (msg) => {
      await app.showAlert(t("error_erase_failed") + `: ${msg}`);
    },
    onPlacementError: async (msg) => {
      await app.showAlert(t("error_place_failed") + `: ${msg}`);
    },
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

  const bounds = await getSelectionBounds(ctx.documentId, expectedSize);
  if (!bounds) {
    await app.showAlert(t("error_no_selection_for_erase"));
    return;
  }

  let capturedStencilLayerId: number | null = null;
  let activeTaskId: string | null = null;
  const discardStencil = () => {
    const stencilId =
      capturedStencilLayerId ??
      (activeTaskId
        ? useTaskStore.getState().tasks[activeTaskId]?.eraseStencilLayerId
        : null);
    if (stencilId != null) {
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
    }) => {
      activeTaskId = taskId;
      try {
        const { image, mask, region, stencilLayerId, revealMask } =
          await captureEraseInputsFromSelection(taskId, targetDocument);
        capturedStencilLayerId = stencilLayerId;
        useTaskStore.getState().setEraseStencilLayerId(taskId, stencilLayerId);

        const bounds = {
          left: region.left,
          top: region.top,
          right: region.left + region.width,
          bottom: region.top + region.height,
          width: region.width,
          height: region.height,
        };
        onPrepared(bounds, null, revealMask);

        if (isCancelled()) {
          throw new Error("cancelled");
        }

        const payload = model.createPayload({
          image,
          mask,
          outputFormat: model.defaultOutputFormat,
          options: modelOptions,
        });

        assertProviderEnabledForSubmission(model.providerId || model.provider, {
          providerLabel: model.provider,
        });
        const resultUrls = await runSdkErase({
          modelId: model.id,
          payload,
          requestId: taskId,
          isCancelled,
          onPending,
        });
        if (!resultUrls || resultUrls.length === 0) {
          throw new Error(t("error_no_images"));
        }

        return { resultUrls, bounds };
      } catch (e) {
        discardStencil();
        const rawMsg = e instanceof Error ? e.message : String(e);
        if (rawMsg === "erase_no_paint") {
          throw new Error(t("error_no_erase_paint"));
        }
        throw e;
      }
    },
    onGenerationError: async (msg) => {
      await app.showAlert(t("error_erase_failed") + `: ${msg}`);
    },
    onPlacementError: async (msg) => {
      await app.showAlert(t("error_place_failed") + `: ${msg}`);
    },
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
export async function confirmSelectionAdjustment(): Promise<void> {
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

  useEraseStore.getState().setBusy(true);
  if (baseStencilLayerId != null) {
    await deleteLayerIfExists(baseStencilLayerId, documentId);
  }
  useEraseStore.getState().exit();

  await eraseFromExistingSelection(modelId, modelOptions, {
    documentId,
    documentName,
    documentWidth,
    documentHeight,
  });
}
