import {
  placeImageToSelection,
  replaceLayerContent,
  layerExists,
  applyPlacementMask,
  type MaskMode,
} from "../../photoshop/commands/layer";
import {
  applyCropStitchRevealMask,
  placeComfyOutputs,
  type ComfyEditFinalizeContext,
  type ComfyPlaceOutputItem,
  type PlaceComfyOutputsResult,
} from "../../photoshop/commands/comfy-place";
import {
  useTaskStore,
  getActiveDocumentId,
  TASK_STATUS_COMPLETED,
  TASK_STATUS_RUNNING,
} from "../../store/task-store";
import type { RegistrationPlacementStatus, Task } from "../../store/task-store";
import {
  REGISTRATION_ROTATION_ENABLED,
  resolveRegistrationQuality,
  resizeRegistrationFrameToMaxEdge,
  type RegistrationFrame,
  type RegistrationResult,
} from "../../core/registration";
import type { CropStitchPlan } from "../../core/types/comfyui";
import type { SelectionBounds } from "../../photoshop/queries/selection";
import { autoAlignPlacedResult } from "./auto-align-result";
import { applyPhotometricAdjustment } from "../../photoshop/commands/photometric";
import {
  getCurrentPlacementSettings,
  placementSettingsKey,
} from "./placement-settings";

type PlacementSettings = ReturnType<typeof getCurrentPlacementSettings>;
import {
  applyVerifiedSelectiveCompositeMask,
  detectVerifiedSelectiveComposite,
} from "./selective-composite";
import { isValidEraseRevealMask } from "../../tools/erase/geometry";
import {
  getComfyAllowedHttpOrigins,
  resolveComfyGrayscaleBuffer,
} from "../../infrastructure/comfyui";

export interface PlacementPatch {
  layerId?: number | null;
  selectedUrl?: string | null;
  clearPendingPlacement?: boolean;
  registrationStatus?: RegistrationPlacementStatus | null;
  registrationResult?: RegistrationResult | null;
  lastPlacementSettingsKey?: string | null;
  eraseStencilLayerId?: number | null;
}

const placementQueues = new Map<string, Promise<unknown>>();
const inFlightPlacements = new Map<
  string,
  { key: string; promise: Promise<void> }
>();

function placementRequestKey(task: Task, url: string): string {
  const settingsKey =
    task.tabType === "edit"
      ? placementSettingsKey(getCurrentPlacementSettings())
      : "";
  return `${url}\u0000${settingsKey}`;
}

function isSubRegionOf(
  inner: SelectionBounds,
  outer: SelectionBounds,
): boolean {
  return (
    inner.left > outer.left ||
    inner.top > outer.top ||
    inner.right < outer.right ||
    inner.bottom < outer.bottom
  );
}

async function runEditAlignmentAndPhotometric(options: {
  documentId: number;
  placedLayerId: number;
  bounds: SelectionBounds;
  registrationReference: RegistrationFrame;
  currentSettings: PlacementSettings;
  registrationProfile: ReturnType<typeof resolveRegistrationQuality>;
  automaticMaskEnabled: boolean;
  feather: number;
}): Promise<{
  registrationStatus: RegistrationPlacementStatus;
  registrationResult: RegistrationResult | null;
  automaticMaskApplied: boolean;
}> {
  const {
    documentId,
    placedLayerId,
    bounds,
    registrationReference,
    currentSettings,
    registrationProfile,
    automaticMaskEnabled,
    feather,
  } = options;

  let registrationStatus: RegistrationPlacementStatus = "unavailable";
  let registrationResult: RegistrationResult | null = null;

  try {
    console.log("[Registration] Placement settings", {
      quality: currentSettings.registrationQuality,
      reference: `${registrationReference.width}x${registrationReference.height}`,
      enabled: [
        currentSettings.localDeformationAlignmentEnabled ? "local-warp" : null,
        currentSettings.postPlacementVerificationEnabled ? "post-verify" : null,
        automaticMaskEnabled ? "automatic-mask" : null,
        currentSettings.photometricCorrectionEnabled
          ? `photometric:${currentSettings.photometricCorrectionScope}`
          : null,
        currentSettings.forceRegistrationResult ? "force-geometry" : null,
        currentSettings.forcePhotometricCorrection ? "force-photometric" : null,
      ].filter(Boolean),
      rotationEnabled: REGISTRATION_ROTATION_ENABLED,
    });
    registrationResult = await autoAlignPlacedResult(
      documentId,
      placedLayerId,
      bounds,
      registrationReference,
      {
        forceApplyResult: currentSettings.forceRegistrationResult,
        verifyAfterApply: currentSettings.postPlacementVerificationEnabled,
        localDeformationEnabled:
          currentSettings.localDeformationAlignmentEnabled,
        automaticMaskEnabled,
        photometricScope: currentSettings.photometricCorrectionScope,
        featureMaxEdge: registrationProfile.featureMaxEdge,
        maxKeypoints: registrationProfile.maxKeypoints,
        ransacIterations: registrationProfile.ransacIterations,
        enableAnisotropicRefinement:
          registrationProfile.enableAnisotropicRefinement,
        refinementSchedule: registrationProfile.refinementSchedule,
      },
    );
    registrationStatus = registrationResult
      ? registrationResult.success
        ? "applied"
        : "rejected"
      : "unavailable";
  } catch (error) {
    registrationStatus = "error";
    console.warn(
      "[Registration] Auto alignment failed; using legacy placement:",
      error,
    );
  }

  let automaticMask = null;
  if (automaticMaskEnabled && registrationResult) {
    try {
      automaticMask = await detectVerifiedSelectiveComposite(
        documentId,
        placedLayerId,
        bounds,
        registrationReference,
        registrationResult,
        feather,
      );
    } catch (error) {
      console.warn("[Registration] Selective composite unavailable:", error);
    }
  }

  if (currentSettings.photometricCorrectionEnabled) {
    const photometric = registrationResult?.photometric;
    const skipReason = !registrationResult
      ? "registration-unavailable"
      : !registrationResult.success
        ? "geometry-rejected"
        : registrationResult.diagnostics.forced
          ? "forced-geometry-is-not-safe-for-color-fitting"
          : registrationResult.diagnostics.captureStable === false
            ? "capture-unstable"
            : !photometric
              ? "photometric-model-unavailable"
              : !photometric.accepted &&
                  !currentSettings.forcePhotometricCorrection
                ? (photometric.rejectionReason ??
                  "photometric-validation-rejected")
                : null;
    if (skipReason) {
      console.log("[Registration] Photometric correction", {
        applied: false,
        reason: skipReason,
      });
    } else if (photometric) {
      try {
        const applied = await applyPhotometricAdjustment(
          placedLayerId,
          photometric,
          documentId,
          currentSettings.forcePhotometricCorrection,
        );
        console.log("[Registration] Photometric correction", {
          applied,
          forced:
            !photometric.accepted &&
            currentSettings.forcePhotometricCorrection,
          kind: photometric.kind,
          excludedFraction: photometric.excludedFraction,
          validationImprovement: photometric.validationImprovement,
        });
      } catch (error) {
        console.warn(
          "[Registration] Photometric adjustment unavailable:",
          error,
        );
      }
    }
  }

  let automaticMaskApplied = false;
  if (automaticMask) {
    try {
      automaticMaskApplied = await applyVerifiedSelectiveCompositeMask(
        placedLayerId,
        bounds,
        automaticMask,
        documentId,
        feather,
      );
    } catch (error) {
      console.warn(
        "[Registration] Automatic mask write failed; using selection mask:",
        error,
      );
    }
  }

  return {
    registrationStatus,
    registrationResult,
    automaticMaskApplied,
  };
}

async function executeComfyResultPlacement(
  task: Task,
  selectedUrl: string | undefined,
  updatePlacement: (taskId: string, patch: PlacementPatch) => void,
  options: { isCancelled?: () => boolean; skipIfUnchanged?: boolean } = {},
): Promise<PlaceComfyOutputsResult> {
  if (!task.isOpen) {
    throw new Error("Please associate this task with an open document first");
  }
  const comfyResult = task.toolResult;
  if (!comfyResult || comfyResult.kind !== "comfyui-outputs") {
    throw new Error("ComfyUI workflow output metadata is missing");
  }

  const currentSettings =
    task.tabType === "edit" ? getCurrentPlacementSettings() : null;
  const currentSettingsKey = currentSettings
    ? placementSettingsKey(currentSettings)
    : null;
  const layerId = task.lastPlacedLayerId;
  const stillExists = layerId ? layerExists(layerId, task.documentId) : false;

  const isSingleEditOutput =
    comfyResult.outputs.length === 1 &&
    comfyResult.outputs[0].role === "edit_result";
  if (
    options.skipIfUnchanged &&
    isSingleEditOutput &&
    stillExists &&
    selectedUrl &&
    selectedUrl === task.currentSelectedUrl &&
    (!currentSettingsKey ||
      task.lastPlacementSettingsKey === currentSettingsKey)
  ) {
    return {
      documentId: task.documentId,
      placed: [{ index: 0, role: "edit_result", layerId: layerId ?? undefined }],
      primaryLayerId: layerId ?? null,
    };
  }

  const fullCropPlan: CropStitchPlan | null = comfyResult.cropPlan
    ? {
        ...comfyResult.cropPlan,
        ...(isValidEraseRevealMask(task.eraseMask)
          ? { revealMask: task.eraseMask }
          : {}),
      }
    : null;

  const feather =
    task.maskMode === "selection" || task.maskMode === "auto"
      ? task.feather
      : 0;
  const fallbackMaskMode: MaskMode =
    task.maskMode === "auto" ? "selection" : task.maskMode;
  const automaticMaskEnabled = task.maskMode === "auto";
  const registrationProfile = resolveRegistrationQuality(
    currentSettings?.registrationQuality,
  );
  const registrationReference = task.registrationReference
    ? resizeRegistrationFrameToMaxEdge(
        task.registrationReference,
        registrationProfile.frameMaxEdge,
      )
    : null;
  const alignBounds = fullCropPlan?.cropBounds ?? task.selectionBounds;
  const canAutoAlign = Boolean(
    task.tabType === "edit" &&
      registrationReference &&
      alignBounds &&
      currentSettings,
  );
  const hasAlignableEdit =
    canAutoAlign &&
    comfyResult.outputs.some(
      (artifact) =>
        artifact.role === "edit_result" &&
        artifact.postProcess !== "raw" &&
        artifact.postProcess !== "pixel_exact",
    );

  const items: ComfyPlaceOutputItem[] = [];
  for (let i = 0; i < comfyResult.outputs.length; i += 1) {
    const artifact = comfyResult.outputs[i];
    const url = task.resultUrls[artifact.resultIndex];
    const bounds = fullCropPlan?.cropBounds ?? task.selectionBounds ?? undefined;

    if (artifact.role === "ps_mask" || artifact.role === "ps_selection") {
      const maskBuffer = await resolveComfyGrayscaleBuffer({
        remoteFile: artifact.remoteFile,
        fallbackUrl: url,
        isCancelled: options.isCancelled,
      });
      if (!maskBuffer) {
        throw new Error(
          `Failed to decode grayscale mask for ComfyUI ${artifact.role} output`,
        );
      }
      items.push({
        role: artifact.role,
        maskBuffer,
        layerName: artifact.layerName,
        bounds,
        featherRadius: feather,
      });
      continue;
    }

    if (!url) {
      throw new Error(`Missing output image for ComfyUI ${artifact.role} output`);
    }

    const itemMaskMode: MaskMode | undefined =
      artifact.role === "edit_result"
        ? artifact.postProcess === "raw"
          ? "none"
          : hasAlignableEdit
            ? "none"
            : fallbackMaskMode
        : undefined;

    items.push({
      role: artifact.role,
      imageUrl: url,
      layerName:
        artifact.layerName || comfyResult.workflowName || task.prompt || undefined,
      blendMode: artifact.blendMode,
      opacity: artifact.opacity,
      postProcess: artifact.postProcess,
      bounds,
      zIndex: i,
      ...(isSingleEditOutput && stillExists && layerId
        ? { replaceLayerId: layerId }
        : {}),
      featherRadius: feather,
      ...(itemMaskMode ? { maskMode: itemMaskMode } : {}),
    });
  }

  let registrationStatus: RegistrationPlacementStatus | null = hasAlignableEdit
    ? "unavailable"
    : null;
  let registrationResult: RegistrationResult | null = null;

  const finalizeEditResult = hasAlignableEdit
    ? async (placedLayerId: number, context: ComfyEditFinalizeContext) => {
        if (context.output.postProcess === "raw") return;
        const region =
          context.output.bounds ?? context.cropPlan?.cropBounds ?? alignBounds!;

        let automaticMaskApplied = false;
        if (
          context.output.postProcess !== "pixel_exact" &&
          registrationReference &&
          currentSettings
        ) {
          const outcome = await runEditAlignmentAndPhotometric({
            documentId: context.documentId,
            placedLayerId,
            bounds: region,
            registrationReference,
            currentSettings,
            registrationProfile,
            automaticMaskEnabled,
            feather,
          });
          registrationStatus = outcome.registrationStatus;
          registrationResult = outcome.registrationResult;
          automaticMaskApplied = outcome.automaticMaskApplied;
        }

        if (!automaticMaskApplied) {
          const activeCropPlan = context.cropPlan;
          const hasCropReveal =
            activeCropPlan != null &&
            (isValidEraseRevealMask(activeCropPlan.revealMask) ||
              isSubRegionOf(
                activeCropPlan.selectionBounds,
                activeCropPlan.cropBounds,
              ));
          if (hasCropReveal && activeCropPlan && task.maskMode !== "none") {
            await applyCropStitchRevealMask(
              placedLayerId,
              activeCropPlan,
              context.documentId,
            );
          } else {
            await applyPlacementMask(
              placedLayerId,
              region,
              feather,
              fallbackMaskMode,
              context.documentId,
            );
          }
        }
      }
    : undefined;

  const expectedSize =
    task.documentWidth !== undefined && task.documentHeight !== undefined
      ? { width: task.documentWidth, height: task.documentHeight }
      : comfyResult.source.width !== undefined &&
          comfyResult.source.height !== undefined
        ? {
            width: comfyResult.source.width,
            height: comfyResult.source.height,
          }
        : undefined;

  const placedResult = await placeComfyOutputs({
    documentId: task.documentId,
    expectedSize,
    outputs: items,
    cropPlan: fullCropPlan,
    groupName: comfyResult.workflowName || task.prompt || "ComfyUI Layers",
    allowedHttpOrigins: getComfyAllowedHttpOrigins(),
    deferRegionPlacement: hasAlignableEdit,
    finalizeEditResult,
    applyRevealMask: !hasAlignableEdit && task.maskMode !== "none",
    isCancelled: options.isCancelled,
  });

  if (hasAlignableEdit) {
    updatePlacement(task.taskId, {
      registrationStatus,
      registrationResult,
    });
  }

  updatePlacement(task.taskId, {
    layerId: placedResult.primaryLayerId,
    selectedUrl: selectedUrl || task.resultUrls[0] || null,
    clearPendingPlacement: true,
    lastPlacementSettingsKey: currentSettingsKey,
  });

  return placedResult;
}

/**
 * Serialized multi-semantic placement entry for ComfyUI tasks, shared by
 * auto-placement and Task Center tool placement.
 */
export function placeComfyTaskResult(
  task: Task,
  updatePlacement: (taskId: string, patch: PlacementPatch) => void,
  options: { selectedUrl?: string; isCancelled?: () => boolean } = {},
): Promise<PlaceComfyOutputsResult> {
  const previous = placementQueues.get(task.taskId) ?? Promise.resolve();
  const queued = previous
    .catch(() => undefined)
    .then(() => {
      const state = useTaskStore.getState?.();
      const current = state?.tasks[task.taskId] ?? task;
      return executeComfyResultPlacement(
        current,
        options.selectedUrl,
        updatePlacement,
        { isCancelled: options.isCancelled, skipIfUnchanged: false },
      );
    });
  const tracked = queued.finally(() => {
    if (placementQueues.get(task.taskId) === tracked) {
      placementQueues.delete(task.taskId);
    }
  });
  placementQueues.set(task.taskId, tracked);
  return tracked;
}

/**
 * Place a result URL into the task's document/selection, replacing the existing
 * placed layer when re-selecting. Mirrors the original results.js behavior, but
 * targets the task's own document (no need to switch first).
 */
async function executeResultPlacement(
  task: Task,
  url: string,
  updatePlacement: (taskId: string, patch: PlacementPatch) => void,
): Promise<void> {
  if (!task.isOpen) throw new Error("Please associate this task with an open document first");

  if (task.toolResult?.kind === "comfyui-outputs") {
    await executeComfyResultPlacement(task, url, updatePlacement, {
      skipIfUnchanged: true,
    });
    return;
  }

  const layerId = task.lastPlacedLayerId;
  const stillExists = layerId ? layerExists(layerId, task.documentId) : false;
  const currentSettings =
    task.tabType === "edit" ? getCurrentPlacementSettings() : null;
  const currentSettingsKey = currentSettings
    ? placementSettingsKey(currentSettings)
    : null;
  if (
    stillExists &&
    url === task.currentSelectedUrl &&
    (!currentSettingsKey ||
      task.lastPlacementSettingsKey === currentSettingsKey)
  ) {
    return;
  }

  if (task.tabType === "erase") {
    if (!task.selectionBounds) {
      throw new Error("Erase placement bounds are missing");
    }
    const hasLiveStencil =
      task.eraseStencilLayerId != null &&
      layerExists(task.eraseStencilLayerId, task.documentId);
    const revealMask = isValidEraseRevealMask(task.eraseMask)
      ? task.eraseMask
      : null;
    if (!hasLiveStencil && !revealMask) {
      throw new Error(
        "Erase reveal mask is missing or corrupted; original document was not modified",
      );
    }
    const revealFromLayerId = hasLiveStencil ? task.eraseStencilLayerId : null;
    const newId =
      stillExists && layerId
        ? await replaceLayerContent(
            layerId,
            url,
            task.selectionBounds,
            task.prompt,
            task.feather,
            task.documentId,
            "none",
            false,
            undefined,
            {
              revealFromLayerId,
              revealMask,
              requireRevealMask: true,
            },
          )
        : await placeImageToSelection(
            url,
            task.selectionBounds,
            task.prompt,
            task.feather,
            task.documentId,
            "none",
            revealFromLayerId,
            false,
            undefined,
            {
              revealMask,
              requireRevealMask: true,
            },
          );
    if (newId == null) {
      throw new Error("Failed to place generated image");
    }
    updatePlacement(task.taskId, {
      layerId: newId,
      selectedUrl: url,
      clearPendingPlacement: true,
      ...(hasLiveStencil ? { eraseStencilLayerId: null } : {}),
    });
    return;
  }

  const feather =
    task.maskMode === "selection" || task.maskMode === "auto"
      ? task.feather
      : 0;
  const fallbackMaskMode =
    task.maskMode === "auto" ? "selection" : task.maskMode;
  const automaticMaskEnabled = task.maskMode === "auto";
  const shouldAutoAlign = Boolean(
    task.tabType === "edit" &&
    task.registrationReference &&
    task.selectionBounds,
  );
  const registrationProfile = resolveRegistrationQuality(
    currentSettings?.registrationQuality,
  );
  const registrationReference = task.registrationReference
    ? resizeRegistrationFrameToMaxEdge(
        task.registrationReference,
        registrationProfile.frameMaxEdge,
      )
    : null;

  let registrationStatus: RegistrationPlacementStatus | null = shouldAutoAlign
    ? "unavailable"
    : null;
  let registrationResult: RegistrationResult | null = null;
  const finalizeAlignedPlacement =
    shouldAutoAlign && registrationReference && task.selectionBounds
      ? async (placedLayerId: number) => {
          const outcome = await runEditAlignmentAndPhotometric({
            documentId: task.documentId,
            placedLayerId,
            bounds: task.selectionBounds!,
            registrationReference,
            currentSettings: currentSettings!,
            registrationProfile,
            automaticMaskEnabled,
            feather,
          });
          registrationStatus = outcome.registrationStatus;
          registrationResult = outcome.registrationResult;
          if (!outcome.automaticMaskApplied) {
            await applyPlacementMask(
              placedLayerId,
              task.selectionBounds!,
              feather,
              fallbackMaskMode,
              task.documentId,
            );
          }
        }
      : undefined;

  let newId: number | null;
  if (stillExists && layerId) {
    newId = await replaceLayerContent(
      layerId,
      url,
      task.selectionBounds,
      task.prompt,
      feather,
      task.documentId,
      shouldAutoAlign ? "none" : fallbackMaskMode,
      shouldAutoAlign,
      finalizeAlignedPlacement,
    );
  } else {
    newId = await placeImageToSelection(
      url,
      task.selectionBounds,
      task.prompt,
      feather,
      task.documentId,
      shouldAutoAlign ? "none" : fallbackMaskMode,
      undefined,
      shouldAutoAlign,
      finalizeAlignedPlacement,
    );
  }
  if (newId == null) {
    throw new Error("Failed to place generated image");
  }

  if (shouldAutoAlign) {
    updatePlacement(task.taskId, {
      registrationStatus,
      registrationResult,
    });
  }

  updatePlacement(task.taskId, {
    layerId: newId,
    selectedUrl: url,
    clearPendingPlacement: true,
    lastPlacementSettingsKey: currentSettingsKey,
  });
}

/** Serialize placement per task so auto-place and rapid result clicks cannot
 * create competing layers from the same stale task snapshot. */
export function placeResultForTask(
  task: Task,
  url: string,
  updatePlacement: (taskId: string, patch: PlacementPatch) => void,
): Promise<void> {
  const requestKey = placementRequestKey(task, url);
  const active = inFlightPlacements.get(task.taskId);
  if (active && active.key === requestKey) {
    return active.promise;
  }

  const previous = placementQueues.get(task.taskId) ?? Promise.resolve();
  const queued = previous.catch(() => undefined).then(() => {
    const state = useTaskStore.getState?.();
    if (state && !state.tasks[task.taskId]) return;
    const current = state?.tasks[task.taskId] ?? task;
    return executeResultPlacement(current, url, updatePlacement);
  });
  const tracked = queued.finally(() => {
    if (inFlightPlacements.get(task.taskId)?.promise === tracked) {
      inFlightPlacements.delete(task.taskId);
    }
    if (placementQueues.get(task.taskId) === tracked) {
      placementQueues.delete(task.taskId);
    }
  });
  inFlightPlacements.set(task.taskId, { key: requestKey, promise: tracked });
  placementQueues.set(task.taskId, tracked);
  return tracked;
}

/**
 * 任务完成后，若当前激活文档仍是该任务所属文档，自动放置第一张结果。
 * 不满足条件时静默跳过，不抛错。
 */
export async function autoPlaceIfActive(taskId: string): Promise<void> {
  const store = useTaskStore.getState();
  const task = store.tasks[taskId];
  if (!task) return;
  if (task.status !== TASK_STATUS_COMPLETED) return;
  if (!task.resultUrls.length) return;
  if (getActiveDocumentId() !== task.documentId) return;

  // 同一文档还有其他任务在运行时，不自动放置，让用户从任务面板手动选择
  const otherRunning = Object.values(store.tasks).some(
    (t) =>
      t.taskId !== taskId &&
      t.documentId === task.documentId &&
      t.status === TASK_STATUS_RUNNING,
  );
  if (otherRunning) return;

  await placeResultForTask(task, task.resultUrls[0], store.updatePlacement);
}
