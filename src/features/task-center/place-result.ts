import { chooseFitModeForMedia } from "../../core/media/image-inspection";
import {
  placeImageToSelection,
  replaceLayerContent,
  layerExists,
  applyPlacementMask,
  fitLayerToRegion,
  type MaskMode,
  type PlacedMediaInfo,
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
  fitPhotometricModel,
  fitSpatialColorField,
  resolveRegistrationQuality,
  resizeRegistrationFrameToMaxEdge,
  type PhotometricModel,
  type RegistrationFrame,
  type RegistrationResult,
} from "../../core/registration";
import type { CropStitchPlan } from "../../core/types/comfyui";
import { captureStablePlacedLayerFrame } from "../../photoshop/queries/registration";
import type { SelectionBounds } from "../../photoshop/queries/selection";
import { autoAlignPlacedResult } from "./auto-align-result";
import { applyPhotometricAdjustment } from "../../photoshop/commands/photometric";
import { applySpatialHarmonizationToSmartObject } from "../../photoshop/commands/spatial-harmonize";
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
import {
  placeImageToNewArtboard,
  spreadImagesToArtboards,
  type PlaceImageToArtboardResult,
} from "../../photoshop/commands/artboard";
import { formatRatioTag } from "../../core/types/artboard";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import { t } from "../../i18n";

export interface PlacementPatch {
  layerId?: number | null;
  artboardId?: number | null;
  selectedUrl?: string | null;
  clearPendingPlacement?: boolean;
  registrationStatus?: RegistrationPlacementStatus | null;
  registrationResult?: RegistrationResult | null;
  lastPlacementSettingsKey?: string | null;
  eraseStencilLayerId?: number | null;
}

function resolveArtboardBaseName(task: Task): string {
  if (task.toolResult?.kind === "comfyui-outputs" && task.toolResult.workflowName) {
    return task.toolResult.workflowName;
  }
  const cleanPrompt = task.prompt?.trim();
  if (cleanPrompt) {
    return cleanPrompt.length > 20 ? cleanPrompt.slice(0, 20) : cleanPrompt;
  }
  return task.tabType === "edit"
    ? t("artboard_default_edit")
    : t("artboard_default_gen");
}

let artboardWarningListener: (() => void) | null = null;

/** Register a host-level toast listener for PSD 25,000px / 12-artboard warnings. */
export function setArtboardPsdWarningListener(listener: (() => void) | null): void {
  artboardWarningListener = listener;
}

export function isArtboardCompatibleComfyTask(task: Task): boolean {
  if (task.toolResult?.kind !== "comfyui-outputs") return false;
  const outputs = task.toolResult.outputs;
  if (outputs.length === 0) return false;
  return outputs.every(
    (o) =>
      o.role === "edit_result" ||
      o.role === "generated_layer" ||
      o.role === "rgba_cutout" ||
      o.role === "svg_vector",
  );
}

const placementQueues = new Map<string, Promise<unknown>>();
const inFlightPlacements = new Map<
  string,
  { key: string; promise: Promise<void> }
>();
const inFlightComfyPlacements = new Map<
  string,
  { key: string; promise: Promise<PlaceComfyOutputsResult> }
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

const FORMAL_REGISTRATION_QUALITY = "precise" as const;
const IDENTITY_TRANSFORM = { a: 1, b: 0, tx: 0, ty: 0 } as const;

function roundedMetric(value: number | undefined, digits = 3): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Number(value.toFixed(digits));
}

function attachPhotometricDiagnostics(
  registrationResult: RegistrationResult | null,
  photometric: PhotometricModel | null,
): void {
  if (!registrationResult?.diagnostics || !photometric) return;
  registrationResult.photometric = photometric;
  registrationResult.diagnostics.photometricKind = photometric.kind;
  registrationResult.diagnostics.photometricAccepted = photometric.accepted;
  registrationResult.diagnostics.photometricRejectionReason =
    photometric.rejectionReason;
  registrationResult.diagnostics.photometricBaselineRmse =
    photometric.baselineRmse;
  registrationResult.diagnostics.colorRmse = photometric.rmse;
  registrationResult.diagnostics.photometricImprovement =
    photometric.validationImprovement;
  registrationResult.diagnostics.photometricExcludedFraction =
    photometric.excludedFraction;
  registrationResult.diagnostics.photometricHasColorMatrix = Boolean(
    photometric.colorMatrix,
  );
  registrationResult.diagnostics.photometricOklabRmse = photometric.oklabRmse;
  registrationResult.diagnostics.photometricBaselineOklabRmse =
    photometric.baselineOklabRmse;
}

async function applyVerifiedColorCorrection(options: {
  placedLayerId: number;
  documentId: number;
  bounds: SelectionBounds;
  registrationReference: RegistrationFrame;
  alignedFrame: RegistrationFrame | null;
  photometric: PhotometricModel | null;
  registrationResult?: RegistrationResult | null;
  skipReason?: string | null;
  mode?: string;
}): Promise<void> {
  const {
    placedLayerId,
    documentId,
    bounds,
    registrationReference,
    alignedFrame,
    photometric,
    registrationResult,
    mode,
  } = options;

  if (options.skipReason) {
    recordDiagnostic("color", "skipped", {
      mode,
      reason: options.skipReason,
    });
    console.log("[Registration] Color correction", {
      applied: false,
      reason: options.skipReason,
    });
    return;
  }

  // Stage 3a: Ultra-low-frequency harmonic spatial seam/illumination harmonization.
  // Applied to the Smart Object contents BEFORE global Smart Filters (pre-compensated
  // by G^-1) so global Curves + optional Channel Mixer remain editable on a single layer.
  if (alignedFrame) {
    try {
      const spatialField = fitSpatialColorField(
        registrationReference,
        alignedFrame,
        photometric,
      );
      if (spatialField) {
        let spatialApplied = false;
        if (spatialField.accepted) {
          spatialApplied = await applySpatialHarmonizationToSmartObject({
            documentId,
            layerId: placedLayerId,
            bounds,
            field: spatialField,
            globalModel: photometric,
          });
        }
        const spatialReason = spatialApplied
          ? undefined
          : (spatialField.rejectionReason ?? "smart-object-update-skipped");
        if (registrationResult?.diagnostics) {
          registrationResult.diagnostics.spatialHarmonizationApplied =
            spatialApplied;
          registrationResult.diagnostics.spatialHarmonizationBaselineRmse =
            spatialField.baselineRmse;
          registrationResult.diagnostics.spatialHarmonizationRmse =
            spatialField.rmse;
          registrationResult.diagnostics.spatialHarmonizationBaselineSeamRmse =
            spatialField.baselineSeamRmse;
          registrationResult.diagnostics.spatialHarmonizationSeamRmse =
            spatialField.seamRmse;
          registrationResult.diagnostics.spatialHarmonizationMaxDelta =
            spatialField.maxAbsDelta;
          registrationResult.diagnostics.spatialHarmonizationReason =
            spatialReason;
        }
        recordDiagnostic("color", "spatial", {
          applied: spatialApplied,
          baselineRmse: roundedMetric(spatialField.baselineRmse),
          rmse: roundedMetric(spatialField.rmse),
          baselineSeamRmse: roundedMetric(spatialField.baselineSeamRmse),
          seamRmse: roundedMetric(spatialField.seamRmse),
          maxAbsDelta: roundedMetric(spatialField.maxAbsDelta, 2),
          reason: spatialReason,
        });
        console.log("[Registration] Spatial harmonization", {
          applied: spatialApplied,
          grid: `${spatialField.gridWidth}x${spatialField.gridHeight}`,
          baselineRmse: Number(spatialField.baselineRmse.toFixed(3)),
          rmse: Number(spatialField.rmse.toFixed(3)),
          baselineSeamRmse: Number(spatialField.baselineSeamRmse.toFixed(3)),
          seamRmse: Number(spatialField.seamRmse.toFixed(3)),
          maxAbsDelta: Number(spatialField.maxAbsDelta.toFixed(2)),
          reason: spatialApplied ? undefined : spatialField.rejectionReason,
        });
      }
    } catch (error) {
      recordDiagnostic("color", "spatial_error", { error });
      console.warn(
        "[Registration] Spatial harmonization unavailable; continuing with global filters:",
        error,
      );
    }
  }

  const globalSkipReason = !photometric
    ? "photometric-model-unavailable"
    : !photometric.accepted
      ? (photometric.rejectionReason ?? "photometric-validation-rejected")
      : null;
  if (globalSkipReason) {
    recordDiagnostic("color", "global", {
      applied: false,
      mode,
      kind: photometric?.kind,
      baselineRmse: roundedMetric(photometric?.baselineRmse),
      rmse: roundedMetric(photometric?.rmse),
      excludedFraction: roundedMetric(photometric?.excludedFraction),
      reason: globalSkipReason,
    });
    console.log("[Registration] Color correction", {
      applied: false,
      reason: globalSkipReason,
    });
    return;
  }
  if (!photometric) return;
  try {
    const applied = await applyPhotometricAdjustment(
      placedLayerId,
      photometric,
      documentId,
      false,
    );
    recordDiagnostic("color", "global", {
      applied,
      mode,
      kind: photometric.kind,
      hasColorMatrix: Boolean(photometric.colorMatrix),
      baselineRmse: roundedMetric(photometric.baselineRmse),
      rmse: roundedMetric(photometric.rmse),
      oklabRmse: roundedMetric(photometric.oklabRmse),
      excludedFraction: roundedMetric(photometric.excludedFraction),
    });
    console.log("[Registration] Color correction", {
      applied,
      kind: photometric.kind,
      hasColorMatrix: Boolean(photometric.colorMatrix),
      excludedFraction: photometric.excludedFraction,
      baselineRmse: photometric.baselineRmse,
      rmse: photometric.rmse,
      oklabRmse: photometric.oklabRmse,
      validationImprovement: photometric.validationImprovement,
    });
  } catch (error) {
    recordDiagnostic("color", "global_error", {
      mode,
      kind: photometric.kind,
      error,
    });
    console.warn("[Registration] Color correction unavailable:", error);
  }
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
  isCancelled?: () => boolean;
}): Promise<{
  registrationStatus: RegistrationPlacementStatus | null;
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
    isCancelled,
  } = options;
  const checkCancelled = () => {
    if (isCancelled?.()) throw new Error("Cancelled");
  };
  checkCancelled();

  let registrationStatus: RegistrationPlacementStatus | null =
    currentSettings.autoAlignmentEnabled ? "unavailable" : null;
  let registrationResult: RegistrationResult | null = null;
  let finalAlignedFrame: RegistrationFrame | null = null;
  let baselineReady = !currentSettings.autoAlignmentEnabled;

  console.log("[Registration] Placement settings", {
    reference: `${registrationReference.width}x${registrationReference.height}`,
    enabled: [
      currentSettings.autoAlignmentEnabled ? "auto-alignment" : null,
      automaticMaskEnabled ? "automatic-mask" : null,
      currentSettings.colorCorrectionEnabled ? "color-correction" : null,
    ].filter(Boolean),
    rotationEnabled: REGISTRATION_ROTATION_ENABLED,
  });

  if (currentSettings.autoAlignmentEnabled) {
    try {
      registrationResult = await autoAlignPlacedResult(
        documentId,
        placedLayerId,
        bounds,
        registrationReference,
        {
          forceApplyResult: false,
          verifyAfterApply: true,
          localDeformationEnabled: true,
          automaticMaskEnabled,
          photometricScope: "auto",
          onFinalFrame: (frame) => {
            finalAlignedFrame = frame;
          },
          featureMaxEdge: registrationProfile.featureMaxEdge,
          maxKeypoints: registrationProfile.maxKeypoints,
          ransacIterations: registrationProfile.ransacIterations,
          enableAnisotropicRefinement:
            registrationProfile.enableAnisotropicRefinement,
          refinementSchedule: registrationProfile.refinementSchedule,
        },
      );
      // autoAlignPlacedResult always runs fitLayerToRegion before sampling/registering.
      baselineReady = true;
      registrationStatus = registrationResult
        ? registrationResult.success
          ? "applied"
          : "rejected"
        : "unavailable";
      recordDiagnostic("align", "outcome", {
        status: registrationStatus,
        success: registrationResult?.success ?? false,
        rollback: registrationResult?.diagnostics?.baselineRollbackApplied ?? false,
        hasFrame: Boolean(finalAlignedFrame),
        reason: registrationResult?.diagnostics?.reason,
      });
    } catch (error) {
      registrationStatus = "error";
      console.warn(
        "[Registration] Auto alignment failed; using legacy placement:",
        error,
      );
      // Ensure deferred placement still fits the layer to bounds before color/masking.
      try {
        await fitLayerToRegion(placedLayerId, bounds, documentId);
        baselineReady = true;
      } catch (fitError) {
        baselineReady = false;
        console.warn(
          "[Registration] Fallback fitLayerToRegion failed after alignment error:",
          fitError,
        );
      }
      recordDiagnostic("align", "error", {
        baselineReady,
        error,
      });
    }
  }

  checkCancelled();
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

  checkCancelled();
  if (currentSettings.colorCorrectionEnabled) {
    if (currentSettings.autoAlignmentEnabled && registrationResult?.success) {
      const skipReason = registrationResult.diagnostics.forced
        ? "forced-geometry-is-not-safe-for-color-fitting"
        : registrationResult.diagnostics.captureStable === false
          ? "capture-unstable"
          : null;
      const photometric = skipReason
        ? null
        : finalAlignedFrame
          ? fitPhotometricModel(
              registrationReference,
              finalAlignedFrame,
              IDENTITY_TRANSFORM,
              "auto",
            )
          : (registrationResult.photometric ?? null);
      if (finalAlignedFrame) {
        attachPhotometricDiagnostics(registrationResult, photometric);
      }
      await applyVerifiedColorCorrection({
        placedLayerId,
        documentId,
        bounds,
        registrationReference,
        alignedFrame: finalAlignedFrame,
        photometric,
        registrationResult,
        skipReason,
        mode: "aligned",
      });
    } else if (currentSettings.autoAlignmentEnabled && !baselineReady) {
      await applyVerifiedColorCorrection({
        placedLayerId,
        documentId,
        bounds,
        registrationReference,
        alignedFrame: null,
        photometric: null,
        registrationResult,
        skipReason: "baseline-fit-failed",
        mode: "error_fallback",
      });
    } else {
      // Independent color correction path: used when auto alignment is disabled,
      // rolled back to the fitLayerToRegion baseline, rejected, or errored with
      // baseline recovery so geometry rejection never suppresses color matching.
      const colorMode = !currentSettings.autoAlignmentEnabled
        ? "independent"
        : registrationResult?.diagnostics?.baselineRollbackApplied
          ? "rollback_fallback"
          : registrationResult
            ? "rejected_fallback"
            : registrationStatus === "error"
              ? "error_fallback"
              : "unavailable_fallback";
      try {
        let colorFrame: RegistrationFrame | null =
          finalAlignedFrame &&
          registrationResult?.diagnostics?.captureStable !== false
            ? finalAlignedFrame
            : null;
        let skipReason: string | null = null;
        if (
          !colorFrame &&
          currentSettings.autoAlignmentEnabled &&
          registrationStatus === "unavailable"
        ) {
          // Alignment already attempted captureStablePlacedLayerFrame on the exact
          // same placedLayerId + bounds and got unavailable; avoid a redundant retry round.
          skipReason = "capture-unavailable";
        } else if (!colorFrame) {
          const capture = await captureStablePlacedLayerFrame(
            documentId,
            placedLayerId,
            bounds,
            registrationReference.width,
            registrationReference.height,
          );
          if (!capture) {
            skipReason = "capture-unavailable";
          } else if (!capture.stable) {
            skipReason = "capture-unstable";
          } else {
            colorFrame = capture.frame;
          }
        }
        const photometric =
          !skipReason && colorFrame
            ? fitPhotometricModel(
                registrationReference,
                colorFrame,
                IDENTITY_TRANSFORM,
                "auto",
              )
            : null;
        attachPhotometricDiagnostics(registrationResult, photometric);
        await applyVerifiedColorCorrection({
          placedLayerId,
          documentId,
          bounds,
          registrationReference,
          alignedFrame: !skipReason ? colorFrame : null,
          photometric,
          registrationResult,
          skipReason,
          mode: colorMode,
        });
      } catch (error) {
        recordDiagnostic("color", "capture_error", {
          mode: colorMode,
          error,
        });
        console.warn("[Registration] Color correction capture failed:", error);
      }
    }
  }

  checkCancelled();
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

  // Honor `outputDestination === "new-artboard"` consistently for visual ComfyUI outputs
  // whether invoked from auto-place, Task Center thumb click, or `placeComfyTaskResult`.
  if (
    task.outputDestination === "new-artboard" &&
    task.tabType !== "erase" &&
    isArtboardCompatibleComfyTask(task)
  ) {
    const targetUrl = selectedUrl || task.resultUrls[0];
    if (!targetUrl) {
      throw new Error("Missing output image for ComfyUI artboard placement");
    }
    const existingLayerId = task.lastPlacedLayerId;
    const stillExists = existingLayerId
      ? layerExists(existingLayerId, task.documentId)
      : false;
    if (
      options.skipIfUnchanged &&
      task.lastPlacedArtboardId &&
      stillExists &&
      targetUrl === task.currentSelectedUrl
    ) {
      return {
        documentId: task.documentId,
        placed: [
          {
            index: 0,
            role: comfyResult.outputs[0]?.role ?? "generated_layer",
            layerId: existingLayerId ?? undefined,
          },
        ],
        primaryLayerId: existingLayerId ?? null,
      };
    }
    const placed = await placeImageToNewArtboard({
      url: targetUrl,
      documentId: task.documentId,
      layerName: task.prompt || resolveArtboardBaseName(task),
      baseName: resolveArtboardBaseName(task),
      ratioLabel: task.outputAspectRatio
        ? formatRatioTag(task.outputAspectRatio)
        : undefined,
      reuseArtboardId: task.lastPlacedArtboardId ?? null,
      replaceLayerId: stillExists ? existingLayerId : null,
      allowedHttpOrigins: getComfyAllowedHttpOrigins(),
      isCancelled: options.isCancelled,
    });
    if (placed.exceedsPsdWarning) {
      artboardWarningListener?.();
    }
    updatePlacement(task.taskId, {
      layerId: placed.layerId,
      artboardId: placed.artboardId,
      selectedUrl: targetUrl,
      clearPendingPlacement: true,
      registrationStatus: null,
      registrationResult: null,
    });
    return {
      documentId: placed.documentId,
      placed: [
        {
          index: 0,
          role: comfyResult.outputs[0]?.role ?? "generated_layer",
          layerId: placed.layerId,
        },
      ],
      primaryLayerId: placed.layerId,
    };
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
    FORMAL_REGISTRATION_QUALITY,
  );
  const registrationReference = task.registrationReference
    ? resizeRegistrationFrameToMaxEdge(
        task.registrationReference,
        registrationProfile.frameMaxEdge,
      )
    : null;
  const alignBounds = fullCropPlan?.cropBounds ?? task.selectionBounds;
  const canPostProcess = Boolean(
    task.tabType === "edit" &&
      registrationReference &&
      alignBounds &&
      currentSettings &&
      (currentSettings.autoAlignmentEnabled ||
        currentSettings.colorCorrectionEnabled),
  );
  const hasPostProcessEdit =
    canPostProcess &&
    comfyResult.outputs.some(
      (artifact) =>
        artifact.role === "edit_result" &&
        artifact.postProcess !== "raw" &&
        artifact.postProcess !== "pixel_exact" &&
        artifact.hasAlpha !== true &&
        artifact.format !== "svg",
    );
  const shouldDeferRegionPlacement = Boolean(
    hasPostProcessEdit && currentSettings?.autoAlignmentEnabled,
  );

  const stackTotal = comfyResult.outputs.filter(
    (artifact) => artifact.role === "layer_stack",
  ).length;
  let stackCursor = 0;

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
          : artifact.hasAlpha === true || artifact.format === "svg"
            ? fallbackMaskMode === "hidden"
              ? "hidden"
              : "none"
            : hasPostProcessEdit
              ? "none"
              : fallbackMaskMode
        : undefined;

    let resolvedLayerName =
      artifact.layerName || comfyResult.workflowName || task.prompt || undefined;
    if (artifact.role === "layer_stack") {
      stackCursor += 1;
      if (!artifact.layerName && stackTotal > 1) {
        const baseName = comfyResult.workflowName || task.prompt || "Layer";
        resolvedLayerName = `${baseName} ${stackCursor}`;
      }
    }

    items.push({
      role: artifact.role,
      imageUrl: url,
      layerName: resolvedLayerName,
      blendMode: artifact.blendMode,
      opacity: artifact.opacity,
      postProcess: artifact.postProcess,
      hasAlpha: artifact.hasAlpha,
      format: artifact.format,
      bounds,
      zIndex: i,
      ...(isSingleEditOutput && stillExists && layerId
        ? { replaceLayerId: layerId }
        : {}),
      featherRadius: feather,
      ...(itemMaskMode ? { maskMode: itemMaskMode } : {}),
    });
  }

  let registrationStatus: RegistrationPlacementStatus | null =
    shouldDeferRegionPlacement ? "unavailable" : null;
  let registrationResult: RegistrationResult | null = null;

  const finalizeEditResult = hasPostProcessEdit
    ? async (placedLayerId: number, context: ComfyEditFinalizeContext) => {
        if (context.output.postProcess === "raw") return;
        const region =
          context.output.bounds ?? context.cropPlan?.cropBounds ?? alignBounds!;

        const preserveTransparentOrVector = Boolean(
          context.output.hasAlpha === true ||
            context.output.format === "svg" ||
            context.media?.hasMeaningfulAlpha ||
            context.media?.isVector,
        );
        if (preserveTransparentOrVector) {
          recordDiagnostic("place", "postprocess_skipped", {
            reason:
              context.output.format === "svg" || context.media?.isVector
                ? "vector_media"
                : "transparent_media",
            format: context.media?.format ?? context.output.format,
            hasMeaningfulAlpha: context.media?.hasMeaningfulAlpha ?? context.output.hasAlpha,
            comfy: true,
          });
          if (context.regionPlacementDeferred) {
            const fitMode = chooseFitModeForMedia(context.media, region);
            await fitLayerToRegion(
              placedLayerId,
              region,
              context.documentId,
              fitMode === "cover" ? "contain" : fitMode,
            );
          }
          if (registrationResult == null) {
            registrationStatus = null;
          }
          if (
            fallbackMaskMode === "hidden" &&
            context.output.maskMode !== "hidden"
          ) {
            await applyPlacementMask(
              placedLayerId,
              region,
              feather,
              "hidden",
              context.documentId,
            );
          }
          return;
        }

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
            isCancelled: options.isCancelled,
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
          if (
            hasCropReveal &&
            activeCropPlan &&
            task.maskMode !== "none" &&
            fallbackMaskMode !== "hidden"
          ) {
            await applyCropStitchRevealMask(
              placedLayerId,
              activeCropPlan,
              context.documentId,
              { manageHistory: false },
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
    deferRegionPlacement: shouldDeferRegionPlacement,
    finalizeEditResult,
    applyRevealMask:
      !hasPostProcessEdit &&
      task.maskMode !== "none" &&
      fallbackMaskMode !== "hidden",
    isCancelled: options.isCancelled,
  });

  if (shouldDeferRegionPlacement) {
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
    ...(!shouldDeferRegionPlacement &&
    task.tabType === "edit" &&
    (task.registrationStatus !== null || task.registrationResult !== null)
      ? { registrationStatus: null, registrationResult: null }
      : {}),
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
  const dedupeKey = !options.isCancelled
    ? placementRequestKey(task, options.selectedUrl ?? task.resultUrls[0] ?? "")
    : null;
  if (dedupeKey !== null) {
    const active = inFlightComfyPlacements.get(task.taskId);
    if (active && active.key === dedupeKey) {
      return active.promise;
    }
  }

  const previous = placementQueues.get(task.taskId) ?? Promise.resolve();
  const queued = previous
    .catch(() => undefined)
    .then(() => {
      if (options.isCancelled?.()) throw new Error("Cancelled");
      const state = useTaskStore.getState?.();
      if (state && !state.tasks[task.taskId]) {
        throw new Error("Task was removed");
      }
      const current = state?.tasks[task.taskId] ?? task;
      return executeComfyResultPlacement(
        current,
        options.selectedUrl,
        updatePlacement,
        { isCancelled: options.isCancelled, skipIfUnchanged: false },
      );
    });
  const tracked = queued.finally(() => {
    if (inFlightComfyPlacements.get(task.taskId)?.promise === tracked) {
      inFlightComfyPlacements.delete(task.taskId);
    }
    if (placementQueues.get(task.taskId) === tracked) {
      placementQueues.delete(task.taskId);
    }
  });
  if (dedupeKey !== null) {
    inFlightComfyPlacements.set(task.taskId, {
      key: dedupeKey,
      promise: tracked,
    });
  }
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

  if (
    task.outputDestination === "new-artboard" &&
    task.tabType !== "erase" &&
    (task.toolResult?.kind !== "comfyui-outputs" ||
      isArtboardCompatibleComfyTask(task))
  ) {
    const layerId = task.lastPlacedLayerId;
    const stillExists = layerId ? layerExists(layerId, task.documentId) : false;
    if (
      task.lastPlacedArtboardId &&
      stillExists &&
      url === task.currentSelectedUrl
    ) {
      return;
    }
    const placed = await placeImageToNewArtboard({
      url,
      documentId: task.documentId,
      layerName: task.prompt || resolveArtboardBaseName(task),
      baseName: resolveArtboardBaseName(task),
      ratioLabel: task.outputAspectRatio
        ? formatRatioTag(task.outputAspectRatio)
        : undefined,
      reuseArtboardId: task.lastPlacedArtboardId ?? null,
      replaceLayerId: stillExists ? layerId : null,
      allowedHttpOrigins:
        task.toolResult?.kind === "comfyui-outputs"
          ? getComfyAllowedHttpOrigins()
          : undefined,
    });
    if (placed.exceedsPsdWarning) {
      artboardWarningListener?.();
    }
    updatePlacement(task.taskId, {
      layerId: placed.layerId,
      artboardId: placed.artboardId,
      selectedUrl: url,
      clearPendingPlacement: true,
      registrationStatus: null,
      registrationResult: null,
    });
    return;
  }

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
  const shouldPostProcess = Boolean(
    task.tabType === "edit" &&
      task.registrationReference &&
      task.selectionBounds &&
      currentSettings &&
      (currentSettings.autoAlignmentEnabled ||
        currentSettings.colorCorrectionEnabled),
  );
  const shouldAutoAlign = Boolean(
    shouldPostProcess && currentSettings?.autoAlignmentEnabled,
  );
  if (
    task.tabType === "edit" &&
    !shouldPostProcess &&
    currentSettings &&
    (currentSettings.autoAlignmentEnabled ||
      currentSettings.colorCorrectionEnabled)
  ) {
    recordDiagnostic("place", "postprocess_skipped", {
      reason: !task.registrationReference
        ? "missing_registration_reference"
        : "missing_selection_bounds",
      hasRef: Boolean(task.registrationReference),
      hasBounds: Boolean(task.selectionBounds),
      autoAlign: currentSettings.autoAlignmentEnabled,
      colorCorrect: currentSettings.colorCorrectionEnabled,
    });
  }
  const registrationProfile = resolveRegistrationQuality(
    FORMAL_REGISTRATION_QUALITY,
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
  let inspectedMedia: PlacedMediaInfo | null = null;
  const finalizeAlignedPlacement =
    shouldPostProcess &&
    registrationReference &&
    task.selectionBounds &&
    currentSettings
      ? async (placedLayerId: number) => {
          // Transparent cutouts and SVG vectors must bypass alignment/warp/color-correction
          // so alpha edges, transparent padding, and vector Smart Objects remain untouched.
          if (inspectedMedia?.hasMeaningfulAlpha || inspectedMedia?.isVector) {
            recordDiagnostic("place", "postprocess_skipped", {
              reason: inspectedMedia.isVector
                ? "vector_media"
                : "transparent_media",
              format: inspectedMedia.format,
              hasMeaningfulAlpha: inspectedMedia.hasMeaningfulAlpha,
            });
            if (shouldAutoAlign) {
              const fitMode = chooseFitModeForMedia(
                inspectedMedia,
                task.selectionBounds!,
              );
              await fitLayerToRegion(
                placedLayerId,
                task.selectionBounds!,
                task.documentId,
                fitMode === "cover" ? "contain" : fitMode,
              );
            }
            registrationStatus = null;
            registrationResult = null;
            if (fallbackMaskMode === "hidden") {
              await applyPlacementMask(
                placedLayerId,
                task.selectionBounds!,
                feather,
                "hidden",
                task.documentId,
              );
            }
            return;
          }

          const outcome = await runEditAlignmentAndPhotometric({
            documentId: task.documentId,
            placedLayerId,
            bounds: task.selectionBounds!,
            registrationReference,
            currentSettings,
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

  const mediaHook = shouldPostProcess
    ? {
        onMediaInspected: (media: PlacedMediaInfo) => {
          inspectedMedia = media;
        },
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
      shouldPostProcess ? "none" : fallbackMaskMode,
      shouldAutoAlign,
      finalizeAlignedPlacement,
      mediaHook,
    );
  } else {
    newId = await placeImageToSelection(
      url,
      task.selectionBounds,
      task.prompt,
      feather,
      task.documentId,
      shouldPostProcess ? "none" : fallbackMaskMode,
      undefined,
      shouldAutoAlign,
      finalizeAlignedPlacement,
      mediaHook,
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
    ...(!shouldAutoAlign &&
    task.tabType === "edit" &&
    (task.registrationStatus !== null || task.registrationResult !== null)
      ? { registrationStatus: null, registrationResult: null }
      : {}),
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

/**
 * Place a specific result URL onto a brand-new Artboard (never overwriting
 * the task's existing placed artboard) — triggered by the Task Center `+ 放新画板` action.
 */
export function placeResultToNewArtboard(
  task: Task,
  url: string,
  updatePlacement: (taskId: string, patch: PlacementPatch) => void,
): Promise<PlaceImageToArtboardResult> {
  const previous = placementQueues.get(task.taskId) ?? Promise.resolve();
  const queued = previous
    .catch(() => undefined)
    .then(async () => {
      const state = useTaskStore.getState?.();
      if (state && !state.tasks[task.taskId]) {
        throw new Error("Task was removed");
      }
      const current = state?.tasks[task.taskId] ?? task;
      if (!current.isOpen) {
        throw new Error(
          "Please associate this task with an open document first",
        );
      }
      const placed = await placeImageToNewArtboard({
        url,
        documentId: current.documentId,
        layerName: current.prompt || resolveArtboardBaseName(current),
        baseName: resolveArtboardBaseName(current),
        ratioLabel: current.outputAspectRatio
          ? formatRatioTag(current.outputAspectRatio)
          : undefined,
        reuseArtboardId: null,
        replaceLayerId: null,
        allowedHttpOrigins:
          current.toolResult?.kind === "comfyui-outputs"
            ? getComfyAllowedHttpOrigins()
            : undefined,
      });
      // Do NOT overwrite the task's primary `lastPlacedLayerId` / `lastPlacedArtboardId`
      // so future thumbnail switches never delete or overwrite independent artboards spun off here.
      updatePlacement(current.taskId, {
        clearPendingPlacement: true,
      });
      return placed;
    });
  const tracked = queued.finally(() => {
    if (placementQueues.get(task.taskId) === tracked) {
      placementQueues.delete(task.taskId);
    }
  });
  placementQueues.set(task.taskId, tracked);
  return tracked;
}

const inFlightSpreads = new Map<
  string,
  Promise<PlaceImageToArtboardResult[]>
>();

/**
 * Spread every result URL of a completed multi-image task onto individual
 * adjacent Artboards in one serialized batch.
 */
export function spreadAllResultsToArtboards(
  task: Task,
  updatePlacement: (taskId: string, patch: PlacementPatch) => void,
): Promise<PlaceImageToArtboardResult[]> {
  const existingSpread = inFlightSpreads.get(task.taskId);
  if (existingSpread) {
    return existingSpread;
  }
  const previous = placementQueues.get(task.taskId) ?? Promise.resolve();
  const queued = previous
    .catch(() => undefined)
    .then(async () => {
      const state = useTaskStore.getState?.();
      if (state && !state.tasks[task.taskId]) {
        throw new Error("Task was removed");
      }
      const current = state?.tasks[task.taskId] ?? task;
      if (!current.isOpen) {
        throw new Error(
          "Please associate this task with an open document first",
        );
      }
      if (!current.resultUrls.length) {
        throw new Error("No generated images to spread");
      }
      const spread = await spreadImagesToArtboards({
        urls: current.resultUrls,
        documentId: current.documentId,
        baseName: resolveArtboardBaseName(current),
        ratioLabel: current.outputAspectRatio
          ? formatRatioTag(current.outputAspectRatio)
          : undefined,
        allowedHttpOrigins:
          current.toolResult?.kind === "comfyui-outputs"
            ? getComfyAllowedHttpOrigins()
            : undefined,
      });
      const placed = spread.results;
      if (placed.length > 0) {
        // Keep the task's primary placement pointer intact so later thumb clicks
        // do not delete or overwrite the newly spread artboards.
        updatePlacement(current.taskId, {
          clearPendingPlacement: true,
        });
      }
      return placed;
    });
  const tracked = queued.finally(() => {
    if (inFlightSpreads.get(task.taskId) === tracked) {
      inFlightSpreads.delete(task.taskId);
    }
    if (placementQueues.get(task.taskId) === tracked) {
      placementQueues.delete(task.taskId);
    }
  });
  inFlightSpreads.set(task.taskId, tracked);
  placementQueues.set(task.taskId, tracked);
  return tracked;
}
