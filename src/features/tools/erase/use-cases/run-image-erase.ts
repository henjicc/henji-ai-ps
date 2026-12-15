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
import { findEraseModelById } from "../../../../models/erase";
import {
  assertProviderEnabledForSubmission,
  assertProviderReadyForSubmission,
  getDefaultSdkGenerationBridge,
  type SdkGenerationBridge,
} from "../../../../infrastructure/ai-sdk";
import type { EraseModel } from "../../../../core/types/erase";
import type { CancelCheck, GenPayload } from "../../../../core/types";
import {
  useTaskStore,
  getCurrentDocumentContext,
  isTaskCancellationRequested,
  releaseTaskCancellationRequest,
  TASK_STATUS_COMPLETED,
} from "../../../../store/task-store";
import { useEraseStore } from "../../../../store/erase-store";
import { autoPlaceIfActive } from "../../../task-center/place-result";
import { t } from "../../../../i18n";

// Matches the Edit tab's own default feather value; applied to the erase
// result's reveal-mask (expand-then-feather, see applyRevealMaskFromLayer).
const ERASE_DEFAULT_FEATHER = 25;

export interface RunSdkEraseInput {
  modelId: string;
  payload: GenPayload;
  requestId: string;
  isCancelled?: CancelCheck;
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

/** Create the red paint layer and enter full-page drawing mode. */
export async function enterEraseDrawing(
  modelId: string,
  modelOptions: Record<string, string> = {},
): Promise<void> {
  const ctx = getCurrentDocumentContext();
  if (!ctx) throw new Error(t("error_no_doc"));

  await resolveReadyEraseModel(modelId);

  const { layerId, prevForegroundColor, prevToolId } = await enterEraseMode(
    t("label_erase_mask_layer"),
  );
  useEraseStore.getState().startDrawing({
    modelId,
    modelOptions,
    documentId: ctx.documentId,
    documentName: ctx.documentName,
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
    if (redLayerId != null) {
      await deleteLayerIfExists(redLayerId, documentId ?? undefined);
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
    redLayerId,
    prevForegroundColor,
    prevToolId,
  } = useEraseStore.getState();
  if (!modelId || documentId == null || redLayerId == null) return;

  const exitAndRestore = async () => {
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

  const created = useTaskStore.getState().createTask({
    documentId,
    documentName,
    tabType: "erase",
    modelId,
    prompt: model.name,
    feather: ERASE_DEFAULT_FEATHER,
    maskMode: "none",
  });
  if (!created) {
    await exitAndRestore();
    return;
  }

  let capturedStencilLayerId: number | null = null;
  const discardStencil = () => {
    const stencilId =
      capturedStencilLayerId ??
      useTaskStore.getState().tasks[created.taskId]?.eraseStencilLayerId;
    if (stencilId != null) {
      deleteLayerIfExists(stencilId, documentId).catch(() => {});
    }
  };

  let generationCompleted = false;
  try {
    const { image, mask, region, stencilLayerId } = await captureEraseInputs(
      redLayerId,
      created.taskId,
    );
    capturedStencilLayerId = stencilLayerId;
    useTaskStore.getState().setEraseStencilLayerId(created.taskId, stencilLayerId);

    // Drawing mode's job is done once inputs are captured; submission +
    // progress now live in the task center, same as Edit-tab generation.
    await exitAndRestore();

    const payload = model.createPayload({
      image,
      mask,
      outputFormat: model.defaultOutputFormat,
      options: modelOptions,
    });

    const isCancelled = () =>
      isTaskCancellationRequested(created.taskId);

    assertProviderEnabledForSubmission(model.providerId || model.provider, {
      providerLabel: model.provider,
    });
    const resultUrls = await runSdkErase({
      modelId: model.id,
      payload,
      requestId: created.taskId,
      isCancelled,
    });
    if (!resultUrls || resultUrls.length === 0) {
      throw new Error(t("error_no_images"));
    }

    useTaskStore.getState().completeTask(created.taskId, resultUrls, {
      left: region.left,
      top: region.top,
      right: region.left + region.width,
      bottom: region.top + region.height,
      width: region.width,
      height: region.height,
    });
    generationCompleted =
      useTaskStore.getState().tasks[created.taskId]?.status ===
      TASK_STATUS_COMPLETED;
    if (!generationCompleted) discardStencil();
  } catch (e) {
    const cancelled = isTaskCancellationRequested(created.taskId);
    await exitAndRestore();
    discardStencil();
    // capture may fail before the red layer is swapped for the stencil
    // (e.g. nothing painted) — best-effort no-op if it's already gone.
    deleteLayerIfExists(redLayerId, documentId).catch(() => {});
    if (!cancelled) {
      const rawMsg = e instanceof Error ? e.message : String(e);
      const msg = rawMsg === "erase_no_paint" ? t("error_no_erase_paint") : rawMsg;
      useTaskStore.getState().failTask(created.taskId, msg);
      await app.showAlert(t("error_erase_failed") + `: ${msg}`);
    }
  } finally {
    releaseTaskCancellationRequest(created.taskId);
  }

  if (!generationCompleted) return;
  try {
    await autoPlaceIfActive(created.taskId);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await app.showAlert(t("error_place_failed") + `: ${msg}`);
  }
}

/**
 * "使用现有选区": skip drawing mode entirely and build the erase mask straight
 * from the document's current selection. Shows an alert and does nothing if
 * there's no active selection — the user can either draw a mask or make one
 * themselves and click this again.
 */
export async function eraseFromExistingSelection(
  modelId: string,
  modelOptions: Record<string, string> = {},
): Promise<void> {
  const ctx = getCurrentDocumentContext();
  if (!ctx) throw new Error(t("error_no_doc"));

  const model = await resolveReadyEraseModel(modelId);

  const bounds = await getSelectionBounds();
  if (!bounds) {
    await app.showAlert(t("error_no_selection_for_erase"));
    return;
  }

  const created = useTaskStore.getState().createTask({
    documentId: ctx.documentId,
    documentName: ctx.documentName,
    tabType: "erase",
    modelId,
    prompt: model.name,
    feather: ERASE_DEFAULT_FEATHER,
    maskMode: "none",
  });
  if (!created) return;

  let capturedStencilLayerId: number | null = null;
  const discardStencil = () => {
    const stencilId =
      capturedStencilLayerId ??
      useTaskStore.getState().tasks[created.taskId]?.eraseStencilLayerId;
    if (stencilId != null) {
      deleteLayerIfExists(stencilId, ctx.documentId).catch(() => {});
    }
  };

  let generationCompleted = false;
  try {
    const { image, mask, region, stencilLayerId } = await captureEraseInputsFromSelection(
      created.taskId,
    );
    capturedStencilLayerId = stencilLayerId;
    useTaskStore.getState().setEraseStencilLayerId(created.taskId, stencilLayerId);

    const payload = model.createPayload({
      image,
      mask,
      outputFormat: model.defaultOutputFormat,
      options: modelOptions,
    });

    const isCancelled = () =>
      isTaskCancellationRequested(created.taskId);

    assertProviderEnabledForSubmission(model.providerId || model.provider, {
      providerLabel: model.provider,
    });
    const resultUrls = await runSdkErase({
      modelId: model.id,
      payload,
      requestId: created.taskId,
      isCancelled,
    });
    if (!resultUrls || resultUrls.length === 0) {
      throw new Error(t("error_no_images"));
    }

    useTaskStore.getState().completeTask(created.taskId, resultUrls, {
      left: region.left,
      top: region.top,
      right: region.left + region.width,
      bottom: region.top + region.height,
      width: region.width,
      height: region.height,
    });
    generationCompleted =
      useTaskStore.getState().tasks[created.taskId]?.status ===
      TASK_STATUS_COMPLETED;
    if (!generationCompleted) discardStencil();
  } catch (e) {
    const cancelled = isTaskCancellationRequested(created.taskId);
    discardStencil();
    if (!cancelled) {
      const rawMsg = e instanceof Error ? e.message : String(e);
      const msg = rawMsg === "erase_no_paint" ? t("error_no_erase_paint") : rawMsg;
      useTaskStore.getState().failTask(created.taskId, msg);
      await app.showAlert(t("error_erase_failed") + `: ${msg}`);
    }
  } finally {
    releaseTaskCancellationRequest(created.taskId);
  }

  if (!generationCompleted) return;
  try {
    await autoPlaceIfActive(created.taskId);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await app.showAlert(t("error_place_failed") + `: ${msg}`);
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

  const bounds = await getSelectionBounds();
  if (!bounds) {
    await app.showAlert(t("error_no_selection_for_erase"));
    return;
  }

  const baseStencilLayerId = await createStencilFromSelection(`erase_base_${Date.now()}`);
  useEraseStore.getState().startAdjustingSelection({
    modelId,
    modelOptions,
    documentId: ctx.documentId,
    documentName: ctx.documentName,
    baseStencilLayerId,
  });
}

/** Restore the original (pre-adjustment) selection, discard the base snapshot, and exit. */
export async function cancelSelectionAdjustment(): Promise<void> {
  const { baseStencilLayerId, documentId } = useEraseStore.getState();
  useEraseStore.getState().setBusy(true);
  try {
    if (baseStencilLayerId != null) {
      // size=0/smooth=0 just reloads the base snapshot, i.e. the original selection.
      await applySelectionAdjustment(baseStencilLayerId, 0, 0);
      await deleteLayerIfExists(baseStencilLayerId, documentId ?? undefined);
    }
  } finally {
    useEraseStore.getState().exit();
  }
}

/**
 * Discard the base snapshot, leave the adjustment view, and run the erase
 * pipeline on whatever the live selection currently is (i.e. the user's
 * expand/contract/smooth adjustments already baked in).
 */
export async function confirmSelectionAdjustment(): Promise<void> {
  const { modelId, modelOptions, baseStencilLayerId, documentId } = useEraseStore.getState();
  if (!modelId) {
    useEraseStore.getState().exit();
    return;
  }

  await resolveReadyEraseModel(modelId);

  useEraseStore.getState().setBusy(true);
  if (baseStencilLayerId != null) {
    await deleteLayerIfExists(baseStencilLayerId, documentId ?? undefined);
  }
  useEraseStore.getState().exit();

  await eraseFromExistingSelection(modelId, modelOptions);
}
