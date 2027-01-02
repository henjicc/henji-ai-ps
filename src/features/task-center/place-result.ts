import {
  buildPlacementFailureTraceOptions,
  type TaskTraceEmitOptions,
  type TaskTraceStage,
} from "../../core/types/task-diagnostic";
import { chooseFitModeForMedia } from "../../core/media/image-inspection";
import { AsyncMutex } from "../../core/scheduler/provider-concurrency";
import {
  placeImageToSelection,
  replaceLayerContent,
  layerExists,
  applyPlacementMask,
  fitLayerToRegion,
  transformLayerByRegistration,
  type MaskMode,
  type PlacedLayerModalContext,
  type PlacedMediaInfo,
  type PreparedPlacementMedia,
} from "../../photoshop/commands/layer";
import {
  applySmartObjectLocalWarp,
  resetSmartObjectTransform,
} from "../../photoshop/commands/local-warp";
import { applyOpticalFlowAndSpatialHarmonizationToSmartObject } from "../../photoshop/commands/optical-flow-warp";
import {
  applyCropStitchRevealMask,
  placeComfyOutputs,
  type ComfyEditFinalizeContext,
  type ComfyPlaceOutputItem,
  type PlaceComfyOutputsResult,
} from "../../photoshop/commands/comfy-place";
import {
  beginTaskPlacement,
  endTaskPlacement,
  recordTaskTrace,
  useTaskStore,
  getActiveDocumentId,
  TASK_STATUS_COMPLETED,
  TASK_STATUS_RUNNING,
} from "../../store/task-store";
import type { RegistrationPlacementStatus, Task } from "../../store/task-store";
import { ensureTaskAssets } from "./task-assets";
import {
  REGISTRATION_ROTATION_ENABLED,
  fitPhotometricModel,
  fitSpatialColorField,
  prepareSmoothedFrame,
  resolveRegistrationQuality,
  resizeRegistrationFrameToMaxEdge,
  scaleLocalDeformation,
  type DenseOpticalFlowField,
  type PhotometricModel,
  type PreparedSmoothedFramePair,
  type RegistrationFrame,
  type RegistrationResult,
  type SpatialColorField,
} from "../../core/registration";
import type { CropStitchPlan } from "../../core/types/comfyui";
import {
  captureStablePlacedLayerFrame,
  type RegistrationCaptureOptions,
} from "../../photoshop/queries/registration";
import type { SelectionBounds } from "../../photoshop/queries/selection";
import {
  autoAlignPlacedResult,
  type AlignmentStageTiming,
} from "./auto-align-result";
import {
  runPrePlacementPipeline,
  type InMemoryPrePlacementPlan,
  type PrePlacementPlan,
} from "./pre-placement-pipeline";
import { applyPhotometricAdjustment } from "../../photoshop/commands/photometric";
import { applySpatialHarmonizationToSmartObject } from "../../photoshop/commands/spatial-harmonize";
import {
  getCurrentPlacementSettings,
  placementSettingsKey,
} from "./placement-settings";
import {
  isStrictPartialSelection,
  resolveEffectiveMaskMode,
  type EffectiveMaskMode,
} from "../../core/mask-mode";

type PlacementSettings = ReturnType<typeof getCurrentPlacementSettings>;

export {
  isStrictPartialSelection,
  resolveEffectiveMaskMode,
  type EffectiveMaskMode,
};

/**
 * Determine whether a task was initiated with a partial user selection
 * strictly smaller than its container (active artboard or full document,
 * `<= 1px` edge tolerance). Prefers the explicit `task.isPartialSelection`
 * snapshot captured during generation to avoid extra Photoshop queries.
 */
export function resolveTaskIsPartialSelection(
  task: Pick<
    Task,
    | "isPartialSelection"
    | "hadUserSelection"
    | "originalSelectionBounds"
    | "selectionBounds"
    | "documentWidth"
    | "documentHeight"
    | "toolResult"
  >,
): boolean {
  if (typeof task.isPartialSelection === "boolean") {
    return task.isPartialSelection;
  }
  if (task.hadUserSelection === false) {
    return false;
  }

  const comfyPlan =
    task.toolResult?.kind === "comfyui-outputs"
      ? task.toolResult.cropPlan
      : undefined;
  const candidateBounds =
    task.originalSelectionBounds ??
    comfyPlan?.selectionBounds ??
    task.selectionBounds;
  if (!candidateBounds) {
    return false;
  }

  const docW =
    task.documentWidth ??
    comfyPlan?.documentWidth ??
    (task.toolResult?.kind === "comfyui-outputs"
      ? task.toolResult.source.width
      : undefined);
  const docH =
    task.documentHeight ??
    comfyPlan?.documentHeight ??
    (task.toolResult?.kind === "comfyui-outputs"
      ? task.toolResult.source.height
      : undefined);

  if (
    typeof docW === "number" &&
    Number.isFinite(docW) &&
    docW > 0 &&
    typeof docH === "number" &&
    Number.isFinite(docH) &&
    docH > 0
  ) {
    return isStrictPartialSelection(true, candidateBounds, {
      left: 0,
      top: 0,
      right: docW,
      bottom: docH,
    });
  }

  if (task.hadUserSelection === true) {
    return true;
  }
  return candidateBounds.left > 1 || candidateBounds.top > 1;
}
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
import { placeImageToNewDocument } from "../../photoshop/commands/new-document";
import { formatRatioTag, isCrossAspectRatio } from "../../core/types/artboard";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import { t } from "../../i18n";

export interface PlacementPatch {
  layerId?: number | null;
  artboardId?: number | null;
  placedDocumentId?: number;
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
  return task.attachCanvas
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

/** Whether the task's results get their own document, independent of the source document being open. */
export function placesIntoNewDocument(task: Task): boolean {
  return (
    task.outputDestination === "new-document" &&
    task.tabType !== "erase" &&
    (task.toolResult?.kind !== "comfyui-outputs" ||
      isArtboardCompatibleComfyTask(task))
  );
}

async function executeNewDocumentPlacement(
  task: Task,
  url: string,
  updatePlacement: (taskId: string, patch: PlacementPatch) => void,
  isCancelled?: () => boolean,
): Promise<{ documentId: number; layerId: number }> {
  const documentId = task.placedDocumentId ?? null;
  const layerId = task.lastPlacedLayerId;
  const stillExists =
    documentId != null && layerId != null && layerExists(layerId, documentId);
  if (stillExists && url === task.currentSelectedUrl) {
    return { documentId, layerId };
  }
  const placed = await placeImageToNewDocument({
    url,
    sourceDocumentId: task.documentId,
    documentName: resolveArtboardBaseName(task),
    layerName: task.prompt || resolveArtboardBaseName(task),
    reuseDocumentId: documentId,
    replaceLayerId: stillExists ? layerId : null,
    allowedHttpOrigins:
      task.toolResult?.kind === "comfyui-outputs"
        ? getComfyAllowedHttpOrigins()
        : undefined,
    isCancelled,
  });
  updatePlacement(task.taskId, {
    layerId: placed.layerId,
    placedDocumentId: placed.documentId,
    selectedUrl: url,
    clearPendingPlacement: true,
    registrationStatus: null,
    registrationResult: null,
  });
  return placed;
}

/**
 * Global FIFO mutex serializing Photoshop modal layer placements across all
 * concurrent tasks so simultaneous arrivals never contend for `executeAsModal`.
 */
export const globalPlacementChain = new AsyncMutex();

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
  const settingsKey = task.attachCanvas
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

async function applyFusedSmartObjectAndGlobalColor(options: {
  placedLayerId: number;
  documentId: number;
  bounds: SelectionBounds;
  opticalFlowField?: DenseOpticalFlowField | null;
  spatialField?: SpatialColorField | null;
  photometric: PhotometricModel | null;
  registrationResult?: RegistrationResult | null;
  colorCorrectionEnabled: boolean;
  skipReason?: string | null;
  mode?: string;
  preBakedSmartObject?: boolean;
  executionContext?: unknown;
}): Promise<void> {
  const {
    placedLayerId,
    documentId,
    bounds,
    opticalFlowField = null,
    spatialField = null,
    photometric,
    registrationResult,
    colorCorrectionEnabled,
    skipReason,
    mode,
    preBakedSmartObject = false,
    executionContext,
  } = options;

  const hasFlow = Boolean(opticalFlowField?.accepted);
  const canRunColor = colorCorrectionEnabled && !skipReason;
  const hasSpatial = Boolean(canRunColor && spatialField?.accepted);
  const isPreBaked = Boolean(preBakedSmartObject && (hasFlow || hasSpatial));

  let fusedApplied = false;
  if (isPreBaked) {
    fusedApplied = true;
  } else if (hasFlow || hasSpatial) {
    try {
      if (hasFlow) {
        fusedApplied =
          await applyOpticalFlowAndSpatialHarmonizationToSmartObject({
            documentId,
            layerId: placedLayerId,
            bounds,
            opticalFlow: opticalFlowField,
            spatialField: hasSpatial ? spatialField : null,
            globalModel: hasSpatial ? photometric : null,
            ...(executionContext !== undefined ? { executionContext } : {}),
          });
      } else if (hasSpatial && spatialField) {
        fusedApplied = await applySpatialHarmonizationToSmartObject({
          documentId,
          layerId: placedLayerId,
          bounds,
          field: spatialField,
          globalModel: photometric,
          ...(executionContext !== undefined ? { executionContext } : {}),
        });
      }
    } catch (error) {
      if (hasFlow) {
        if (registrationResult?.diagnostics) {
          registrationResult.diagnostics.opticalFlowApplied = false;
          registrationResult.diagnostics.opticalFlowReason =
            error instanceof Error ? error.message : String(error);
        }
        recordDiagnostic("align", "optical_flow_error", { error });
      }
      if (hasSpatial) {
        recordDiagnostic("color", "spatial_error", { error });
        console.warn(
          "[Registration] Spatial harmonization unavailable; continuing with global filters:",
          error,
        );
      }
    }
  }

  if (hasFlow && opticalFlowField) {
    const flowApplied = fusedApplied;
    if (registrationResult?.diagnostics) {
      registrationResult.diagnostics.opticalFlowApplied = flowApplied;
      registrationResult.diagnostics.opticalFlowReason = flowApplied
        ? undefined
        : (registrationResult.diagnostics.opticalFlowReason ??
          "smart-object-optical-flow-skipped");
    }
    recordDiagnostic("align", "optical_flow", {
      applied: flowApplied,
      preBaked: isPreBaked,
      fusedWithSpatial: hasSpatial,
      anchors: opticalFlowField.acceptedAnchors,
      maxDisp: roundedMetric(
        registrationResult?.diagnostics?.opticalFlowMaxDocumentDisplacement,
        3,
      ),
      minJac: roundedMetric(opticalFlowField.minJacobianDet, 3),
      reason: flowApplied
        ? undefined
        : registrationResult?.diagnostics?.opticalFlowReason,
    });
  }

  if (!colorCorrectionEnabled) {
    return;
  }

  if (skipReason) {
    recordDiagnostic("color", "skipped", {
      mode,
      reason: skipReason,
    });
    console.log("[Registration] Color correction", {
      applied: false,
      reason: skipReason,
    });
    return;
  }

  if (spatialField) {
    const spatialApplied = hasSpatial && fusedApplied;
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
      registrationResult.diagnostics.spatialHarmonizationReason = spatialReason;
    }
    recordDiagnostic("color", "spatial", {
      applied: spatialApplied,
      preBaked: Boolean(hasSpatial && isPreBaked),
      fusedWithFlow: hasFlow,
      baselineRmse: roundedMetric(spatialField.baselineRmse),
      rmse: roundedMetric(spatialField.rmse),
      baselineSeamRmse: roundedMetric(spatialField.baselineSeamRmse),
      seamRmse: roundedMetric(spatialField.seamRmse),
      maxAbsDelta: roundedMetric(spatialField.maxAbsDelta, 2),
      reason: spatialReason,
    });
    console.log("[Registration] Spatial harmonization", {
      applied: spatialApplied,
      preBaked: Boolean(hasSpatial && isPreBaked),
      grid: `${spatialField.gridWidth}x${spatialField.gridHeight}`,
      baselineRmse: Number(spatialField.baselineRmse.toFixed(3)),
      rmse: Number(spatialField.rmse.toFixed(3)),
      baselineSeamRmse: Number(spatialField.baselineSeamRmse.toFixed(3)),
      seamRmse: Number(spatialField.seamRmse.toFixed(3)),
      maxAbsDelta: Number(spatialField.maxAbsDelta.toFixed(2)),
      reason: spatialApplied ? undefined : spatialField.rejectionReason,
    });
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

async function applyPrePlacementPlanToLayer(options: {
  plan: InMemoryPrePlacementPlan;
  documentId: number;
  placedLayerId: number;
  bounds: SelectionBounds;
  registrationReference: RegistrationFrame;
  currentSettings: PlacementSettings;
  executionContext?: unknown;
  isCancelled?: () => boolean;
}): Promise<{
  registrationStatus: RegistrationPlacementStatus | null;
  registrationResult: RegistrationResult | null;
}> {
  const {
    plan,
    documentId,
    placedLayerId,
    bounds,
    registrationReference,
    currentSettings,
    executionContext,
    isCancelled,
  } = options;
  const checkCancelled = () => {
    if (isCancelled?.()) throw new Error("Cancelled");
  };
  checkCancelled();

  const psApplyStart = Date.now();
  const registrationResult = plan.registrationResult;
  const registrationStatus: RegistrationPlacementStatus | null =
    currentSettings.autoAlignmentEnabled
      ? registrationResult
        ? registrationResult.success
          ? "applied"
          : "rejected"
        : "unavailable"
      : null;

  let activeFlowField = plan.opticalFlowField;

  if (currentSettings.autoAlignmentEnabled) {
    await fitLayerToRegion(placedLayerId, bounds, documentId);
    if (plan.applyGlobalTransform && registrationResult?.success) {
      await transformLayerByRegistration(
        placedLayerId,
        registrationResult.transform,
        registrationReference,
        bounds,
        documentId,
      );
      if (
        plan.localDeformation &&
        plan.localDeformationScale != null &&
        !plan.localDeformationPreBaked
      ) {
        try {
          await applySmartObjectLocalWarp(
            placedLayerId,
            scaleLocalDeformation(
              plan.localDeformation,
              plan.localDeformationScale,
            ),
            registrationReference,
            documentId,
            bounds,
          );
        } catch (warpError) {
          console.warn(
            "[Registration] Precomputed local warp failed in Photoshop; restoring global alignment:",
            warpError,
          );
          await resetSmartObjectTransform(placedLayerId, documentId);
          await fitLayerToRegion(placedLayerId, bounds, documentId);
          await transformLayerByRegistration(
            placedLayerId,
            registrationResult.transform,
            registrationReference,
            bounds,
            documentId,
          );
          registrationResult.diagnostics.localDeformationApplied = false;
          registrationResult.diagnostics.localDeformationReason =
            warpError instanceof Error ? warpError.message : String(warpError);
          if (activeFlowField) {
            activeFlowField = null;
            registrationResult.diagnostics.opticalFlowApplied = false;
            registrationResult.diagnostics.opticalFlowReason =
              "local-warp-apply-failed";
          }
        }
      }
    }
    recordDiagnostic("align", "outcome", {
      mode: "in_memory",
      status: registrationStatus,
      success: registrationResult?.success ?? false,
      rollback:
        registrationResult?.diagnostics?.baselineRollbackApplied ?? false,
      hasFrame: true,
      reason: registrationResult?.diagnostics?.reason,
    });
  }

  checkCancelled();
  await applyFusedSmartObjectAndGlobalColor({
    placedLayerId,
    documentId,
    bounds,
    opticalFlowField: activeFlowField,
    spatialField: plan.spatialField,
    photometric: plan.photometric,
    registrationResult,
    colorCorrectionEnabled: currentSettings.colorCorrectionEnabled,
    skipReason: plan.colorSkipReason,
    mode: plan.colorMode,
    preBakedSmartObject: plan.preBakedSmartObject,
    executionContext,
  });

  if (
    currentSettings.autoAlignmentEnabled &&
    !activeFlowField &&
    registrationResult?.diagnostics &&
    registrationResult.diagnostics.opticalFlowReason !== undefined
  ) {
    recordDiagnostic("align", "optical_flow", {
      mode: "in_memory",
      applied: false,
      anchors: registrationResult.diagnostics.opticalFlowAnchors,
      maxDisp: roundedMetric(
        registrationResult.diagnostics.opticalFlowMaxDocumentDisplacement,
        3,
      ),
      minJac: roundedMetric(
        registrationResult.diagnostics.opticalFlowMinJacobianDet,
        3,
      ),
      reason: registrationResult.diagnostics.opticalFlowReason,
    });
  }

  checkCancelled();
  const psApplyMs = Date.now() - psApplyStart;
  recordDiagnostic("align", "pipeline_timing", {
    mode: "in_memory",
    preBaked: plan.preBakedSmartObject,
    decodeMs: plan.timing.decodeMs,
    renderMs: plan.timing.renderMs,
    globalMs: plan.timing.globalMs,
    changeMaskMs: plan.timing.changeMaskMs,
    localDeformMs: plan.timing.localDeformMs,
    rollbackMs: plan.timing.rollbackMs,
    opticalFlowMs: plan.timing.opticalFlowMs,
    photometricMs: plan.timing.photometricMs,
    spatialMs: plan.timing.spatialMs,
    autoMaskMs: plan.timing.autoMaskMs,
    bakeMs: plan.timing.bakeMs,
    psApplyMs,
    totalMs: plan.timing.precomputeTotalMs + psApplyMs,
  });

  return {
    registrationStatus,
    registrationResult,
  };
}

async function runEditAlignmentAndPhotometric(options: {
  documentId: number;
  placedLayerId: number;
  bounds: SelectionBounds;
  registrationReference: RegistrationFrame;
  currentSettings: PlacementSettings;
  registrationProfile: ReturnType<typeof resolveRegistrationQuality>;
  captureOptions?: RegistrationCaptureOptions;
  fallbackReason?: string;
  preDecodeMs?: number;
  isCancelled?: () => boolean;
}): Promise<{
  registrationStatus: RegistrationPlacementStatus | null;
  registrationResult: RegistrationResult | null;
}> {
  const {
    documentId,
    placedLayerId,
    bounds,
    registrationReference,
    currentSettings,
    registrationProfile,
    captureOptions,
    fallbackReason,
    preDecodeMs = 0,
    isCancelled,
  } = options;
  const totalStart = Date.now();
  const checkCancelled = () => {
    if (isCancelled?.()) throw new Error("Cancelled");
  };
  checkCancelled();

  const alignTiming: AlignmentStageTiming = {
    captureMs: 0,
    globalMs: 0,
    changeMaskMs: 0,
    localDeformMs: 0,
    postVerifyMs: 0,
    rollbackMs: 0,
    opticalFlowMs: 0,
  };
  let photometricMs = 0;
  let spatialMs = 0;
  const autoMaskMs = 0;
  let psApplyMs = 0;

  let registrationStatus: RegistrationPlacementStatus | null =
    currentSettings.autoAlignmentEnabled ? "unavailable" : null;
  let registrationResult: RegistrationResult | null = null;
  let finalAlignedFrame: RegistrationFrame | null = null;
  let deferredOpticalFlowField: DenseOpticalFlowField | null = null;
  let baselineReady = !currentSettings.autoAlignmentEnabled;

  console.log("[Registration] Placement settings", {
    reference: `${registrationReference.width}x${registrationReference.height}`,
    enabled: [
      currentSettings.autoAlignmentEnabled ? "auto-alignment" : null,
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
          automaticMaskEnabled: false,
          photometricScope: "auto",
          onFinalFrame: (frame) => {
            finalAlignedFrame = frame;
          },
          deferOpticalFlowApply: true,
          onDeferredOpticalFlow: (field) => {
            deferredOpticalFlowField = field;
          },
          ...(captureOptions ? { captureOptions } : {}),
          timing: alignTiming,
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
        mode: "ps_fallback",
        status: registrationStatus,
        success: registrationResult?.success ?? false,
        rollback:
          registrationResult?.diagnostics?.baselineRollbackApplied ?? false,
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
  if (currentSettings.colorCorrectionEnabled) {
    let colorFrame: RegistrationFrame | null = null;
    let photometric: PhotometricModel | null = null;
    let spatialField: SpatialColorField | null = null;
    let skipReason: string | null = null;
    let colorMode = "aligned";
    let shouldApplyColor = true;

    if (currentSettings.autoAlignmentEnabled && registrationResult?.success) {
      colorMode = "aligned";
      skipReason = registrationResult.diagnostics.forced
        ? "forced-geometry-is-not-safe-for-color-fitting"
        : registrationResult.diagnostics.captureStable === false
          ? "capture-unstable"
          : null;
      colorFrame = skipReason ? null : finalAlignedFrame;
      if (!skipReason) {
        if (colorFrame) {
          const photoStart = Date.now();
          const prepared: PreparedSmoothedFramePair = {
            refPrepared: prepareSmoothedFrame(registrationReference),
            movPrepared: prepareSmoothedFrame(colorFrame),
          };
          photometric = fitPhotometricModel(
            registrationReference,
            colorFrame,
            IDENTITY_TRANSFORM,
            "auto",
            prepared,
          );
          photometricMs = Date.now() - photoStart;
          attachPhotometricDiagnostics(registrationResult, photometric);

          const spatialStart = Date.now();
          try {
            spatialField = fitSpatialColorField(
              registrationReference,
              colorFrame,
              photometric,
              prepared,
            );
          } catch (error) {
            recordDiagnostic("color", "spatial_error", { error });
            console.warn(
              "[Registration] Spatial harmonization unavailable; continuing with global filters:",
              error,
            );
          }
          spatialMs = Date.now() - spatialStart;
        } else {
          photometric = registrationResult.photometric ?? null;
        }
      }
    } else if (currentSettings.autoAlignmentEnabled && !baselineReady) {
      colorMode = "error_fallback";
      skipReason = "baseline-fit-failed";
    } else {
      // Independent color correction path: used when auto alignment is disabled,
      // rolled back to the fitLayerToRegion baseline, rejected, or errored with
      // baseline recovery so geometry rejection never suppresses color matching.
      colorMode = !currentSettings.autoAlignmentEnabled
        ? "independent"
        : registrationResult?.diagnostics?.baselineRollbackApplied
          ? "rollback_fallback"
          : registrationResult
            ? "rejected_fallback"
            : registrationStatus === "error"
              ? "error_fallback"
              : "unavailable_fallback";
      try {
        colorFrame =
          finalAlignedFrame &&
          registrationResult?.diagnostics?.captureStable !== false
            ? finalAlignedFrame
            : null;
        if (
          !colorFrame &&
          currentSettings.autoAlignmentEnabled &&
          registrationStatus === "unavailable"
        ) {
          // Alignment already attempted captureStablePlacedLayerFrame on the exact
          // same placedLayerId + bounds and got unavailable; avoid a redundant retry round.
          skipReason = "capture-unavailable";
        } else if (!colorFrame) {
          const captureStart = Date.now();
          const capture = captureOptions
            ? await captureStablePlacedLayerFrame(
                documentId,
                placedLayerId,
                bounds,
                registrationReference.width,
                registrationReference.height,
                captureOptions,
              )
            : await captureStablePlacedLayerFrame(
                documentId,
                placedLayerId,
                bounds,
                registrationReference.width,
                registrationReference.height,
              );
          alignTiming.captureMs += Date.now() - captureStart;
          if (!capture) {
            skipReason = "capture-unavailable";
          } else if (!capture.stable) {
            skipReason = "capture-unstable";
          } else {
            colorFrame = capture.frame;
          }
        }
        if (!skipReason && colorFrame) {
          const photoStart = Date.now();
          const prepared: PreparedSmoothedFramePair = {
            refPrepared: prepareSmoothedFrame(registrationReference),
            movPrepared: prepareSmoothedFrame(colorFrame),
          };
          photometric = fitPhotometricModel(
            registrationReference,
            colorFrame,
            IDENTITY_TRANSFORM,
            "auto",
            prepared,
          );
          photometricMs = Date.now() - photoStart;
          attachPhotometricDiagnostics(registrationResult, photometric);

          const spatialStart = Date.now();
          try {
            spatialField = fitSpatialColorField(
              registrationReference,
              colorFrame,
              photometric,
              prepared,
            );
          } catch (error) {
            recordDiagnostic("color", "spatial_error", { error });
            console.warn(
              "[Registration] Spatial harmonization unavailable; continuing with global filters:",
              error,
            );
          }
          spatialMs = Date.now() - spatialStart;
        }
      } catch (error) {
        shouldApplyColor = false;
        recordDiagnostic("color", "capture_error", {
          mode: colorMode,
          error,
        });
        console.warn("[Registration] Color correction capture failed:", error);
      }
    }

    if (shouldApplyColor || deferredOpticalFlowField) {
      const psStart = Date.now();
      await applyFusedSmartObjectAndGlobalColor({
        placedLayerId,
        documentId,
        bounds,
        opticalFlowField: deferredOpticalFlowField,
        spatialField,
        photometric,
        registrationResult,
        colorCorrectionEnabled: shouldApplyColor,
        skipReason,
        mode: colorMode,
        executionContext: captureOptions?.executionContext,
      });
      psApplyMs += Date.now() - psStart;
    }
  } else if (deferredOpticalFlowField) {
    const psStart = Date.now();
    await applyFusedSmartObjectAndGlobalColor({
      placedLayerId,
      documentId,
      bounds,
      opticalFlowField: deferredOpticalFlowField,
      spatialField: null,
      photometric: null,
      registrationResult,
      colorCorrectionEnabled: false,
      executionContext: captureOptions?.executionContext,
    });
    psApplyMs += Date.now() - psStart;
  }

  checkCancelled();
  recordDiagnostic("align", "pipeline_timing", {
    mode: "ps_fallback",
    preBaked: false,
    ...(fallbackReason ? { fallbackReason } : {}),
    decodeMs: preDecodeMs,
    captureMs: alignTiming.captureMs,
    globalMs: alignTiming.globalMs,
    changeMaskMs: alignTiming.changeMaskMs,
    localDeformMs: alignTiming.localDeformMs,
    postVerifyMs: alignTiming.postVerifyMs,
    rollbackMs: alignTiming.rollbackMs,
    opticalFlowMs: alignTiming.opticalFlowMs,
    photometricMs,
    spatialMs,
    autoMaskMs,
    bakeMs: 0,
    psApplyMs,
    totalMs: preDecodeMs + (Date.now() - totalStart),
  });

  return {
    registrationStatus,
    registrationResult,
  };
}

async function executeComfyResultPlacement(
  task: Task,
  selectedUrl: string | undefined,
  updatePlacement: (taskId: string, patch: PlacementPatch) => void,
  options: {
    isCancelled?: () => boolean;
    skipIfUnchanged?: boolean;
    urlIndex?: number;
  } = {},
): Promise<PlaceComfyOutputsResult> {
  const intoNewDocument = placesIntoNewDocument(task);
  if (!task.isOpen && !intoNewDocument) {
    throw new Error("Please associate this task with an open document first");
  }
  const comfyResult = task.toolResult;
  if (!comfyResult || comfyResult.kind !== "comfyui-outputs") {
    throw new Error("ComfyUI workflow output metadata is missing");
  }

  const pureVisualComfy = isArtboardCompatibleComfyTask(task);
  const explicitUrlIndex =
    typeof options.urlIndex === "number" &&
    Number.isInteger(options.urlIndex) &&
    options.urlIndex >= 0
      ? options.urlIndex
      : undefined;
  const selectedUrlIndex =
    selectedUrl && task.resultUrls.length > 0
      ? task.resultUrls.indexOf(selectedUrl)
      : -1;
  const targetResultIndex: number | undefined =
    explicitUrlIndex !== undefined
      ? explicitUrlIndex
      : pureVisualComfy
        ? selectedUrlIndex >= 0
          ? selectedUrlIndex
          : comfyResult.outputs.length > 1
            ? (comfyResult.outputs[0]?.resultIndex ?? 0)
            : undefined
        : undefined;
  const resolvedSelectedUrl =
    selectedUrl ||
    (targetResultIndex !== undefined
      ? task.resultUrls[targetResultIndex]
      : undefined) ||
    task.resultUrls[0];

  if (intoNewDocument) {
    if (!resolvedSelectedUrl) {
      throw new Error("Missing output image for ComfyUI placement");
    }
    const placed = await executeNewDocumentPlacement(
      task,
      resolvedSelectedUrl,
      updatePlacement,
      options.isCancelled,
    );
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

  // Honor `outputDestination === "new-artboard"` consistently for visual ComfyUI outputs
  // whether invoked from auto-place, Task Center thumb click, or `placeComfyTaskResult`.
  if (
    task.outputDestination === "new-artboard" &&
    task.tabType !== "erase" &&
    pureVisualComfy
  ) {
    const targetUrl = resolvedSelectedUrl;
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

  const currentSettings = task.attachCanvas
    ? getCurrentPlacementSettings()
    : null;
  const currentSettingsKey = currentSettings
    ? placementSettingsKey(currentSettings)
    : null;
  const layerId = task.lastPlacedLayerId;
  const stillExists = layerId ? layerExists(layerId, task.documentId) : false;

  const isSingleEditOutput =
    comfyResult.outputs.length === 1 &&
    comfyResult.outputs[0].role === "edit_result";
  const isSingleVisualPlacement =
    pureVisualComfy &&
    (comfyResult.outputs.length === 1 || targetResultIndex !== undefined);
  if (
    options.skipIfUnchanged &&
    (isSingleEditOutput || isSingleVisualPlacement) &&
    stillExists &&
    resolvedSelectedUrl &&
    resolvedSelectedUrl === task.currentSelectedUrl &&
    (!currentSettingsKey ||
      task.lastPlacementSettingsKey === currentSettingsKey)
  ) {
    const matchedOutput =
      targetResultIndex !== undefined
        ? comfyResult.outputs.find((o) => o.resultIndex === targetResultIndex)
        : comfyResult.outputs[0];
    return {
      documentId: task.documentId,
      placed: [
        {
          index: targetResultIndex ?? 0,
          role: matchedOutput?.role ?? "edit_result",
          layerId: layerId ?? undefined,
        },
      ],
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

  const isPartialSelection = resolveTaskIsPartialSelection(task);
  const effectiveMaskMode = task.attachCanvas
    ? resolveEffectiveMaskMode(task.maskMode, isPartialSelection)
    : "none";
  const feather = effectiveMaskMode === "selection" ? task.feather : 0;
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
  const isCrossRatioComfy = Boolean(
    alignBounds &&
      isCrossAspectRatio(
        task.outputAspectRatio,
        alignBounds.width,
        alignBounds.height,
      ),
  );
  const canPostProcess = Boolean(
    task.attachCanvas &&
      !isCrossRatioComfy &&
      registrationReference &&
      alignBounds &&
      currentSettings &&
      (currentSettings.autoAlignmentEnabled ||
        currentSettings.colorCorrectionEnabled),
  );
  const activeOutputsForPostProcess =
    targetResultIndex !== undefined
      ? comfyResult.outputs.filter(
          (artifact, idx) => (artifact.resultIndex ?? idx) === targetResultIndex,
        )
      : comfyResult.outputs;
  const hasPostProcessEdit =
    canPostProcess &&
    activeOutputsForPostProcess.some(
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
      if (targetResultIndex !== undefined) {
        continue;
      }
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
        resultIndex: artifact.resultIndex,
        featherRadius: feather,
      });
      continue;
    }

    if (!url) {
      if (
        targetResultIndex !== undefined &&
        artifact.resultIndex !== targetResultIndex
      ) {
        continue;
      }
      throw new Error(`Missing output image for ComfyUI ${artifact.role} output`);
    }

    const itemMaskMode: MaskMode | undefined =
      artifact.role === "edit_result"
        ? artifact.postProcess === "raw"
          ? "none"
          : artifact.hasAlpha === true || artifact.format === "svg"
            ? effectiveMaskMode === "hidden"
              ? "hidden"
              : "none"
            : hasPostProcessEdit
              ? "none"
              : effectiveMaskMode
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
      resultIndex: artifact.resultIndex,
      ...(isSingleEditOutput && stillExists && layerId
        ? { replaceLayerId: layerId }
        : {}),
      featherRadius: feather,
      ...(itemMaskMode ? { maskMode: itemMaskMode } : {}),
      ...(isCrossRatioComfy &&
      (artifact.role === "generated_layer" || artifact.role === "edit_result")
        ? { fitMode: "contain" as const }
        : {}),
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
            effectiveMaskMode === "hidden" &&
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
            captureOptions: { inModal: true },
            isCancelled: options.isCancelled,
          });
          registrationStatus = outcome.registrationStatus;
          registrationResult = outcome.registrationResult;
        }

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
          effectiveMaskMode === "selection"
        ) {
          await applyCropStitchRevealMask(
            placedLayerId,
            activeCropPlan,
            context.documentId,
            { manageHistory: false },
          );
        } else if (effectiveMaskMode !== "none") {
          await applyPlacementMask(
            placedLayerId,
            region,
            feather,
            effectiveMaskMode,
            context.documentId,
          );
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
      !hasPostProcessEdit && effectiveMaskMode === "selection",
    ...(isSingleVisualPlacement && stillExists && layerId
      ? { replaceLayerId: layerId }
      : {}),
    ...(targetResultIndex !== undefined ? { targetResultIndex } : {}),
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
    selectedUrl: resolvedSelectedUrl || null,
    clearPendingPlacement: true,
    lastPlacementSettingsKey: currentSettingsKey,
    ...(!shouldDeferRegionPlacement &&
    task.attachCanvas &&
    (task.registrationStatus !== null || task.registrationResult !== null)
      ? { registrationStatus: null, registrationResult: null }
      : {}),
  });

  return placedResult;
}

function createTaskRemovedCancelCheck(taskId: string): () => boolean {
  return () => {
    const state = useTaskStore.getState?.();
    return Boolean(state && !state.tasks[taskId]);
  };
}

function safeRecordTaskTrace(
  taskId: string,
  stage: TaskTraceStage,
  options?: TaskTraceEmitOptions,
): void {
  if (typeof recordTaskTrace === "function") {
    recordTaskTrace(taskId, stage, options);
  }
}

function hasPriorTaskPlacement(task: Task): boolean {
  return (
    task.diagnostics?.lastPlacementStatus !== undefined ||
    task.lastPlacedLayerId != null ||
    task.lastPlacedArtboardId != null ||
    task.placedDocumentId != null
  );
}

function isPlacementCancelError(
  error: unknown,
  isCancelled?: () => boolean,
): boolean {
  if (isCancelled?.()) return true;
  return error instanceof Error && error.message === "Cancelled";
}

/**
 * Serialized multi-semantic placement entry for ComfyUI tasks, shared by
 * auto-placement and Task Center tool placement.
 */
export function placeComfyTaskResult(
  task: Task,
  updatePlacement: (taskId: string, patch: PlacementPatch) => void,
  options: {
    selectedUrl?: string;
    urlIndex?: number;
    isCancelled?: () => boolean;
    trigger?: "auto" | "manual";
    skipTrace?: boolean;
  } = {},
): Promise<PlaceComfyOutputsResult> {
  const isTaskRemoved = createTaskRemovedCancelCheck(task.taskId);
  const isCancelled = (): boolean =>
    Boolean(options.isCancelled?.() || isTaskRemoved());
  const dedupeUrl =
    options.selectedUrl ??
    (options.urlIndex !== undefined
      ? task.resultUrls[options.urlIndex]
      : undefined) ??
    task.resultUrls[0] ??
    "";
  const dedupeKey = !options.isCancelled
    ? `${placementRequestKey(task, dedupeUrl)}\u0000idx:${options.urlIndex ?? ""}`
    : null;
  if (dedupeKey !== null) {
    const active = inFlightComfyPlacements.get(task.taskId);
    if (active && active.key === dedupeKey) {
      return active.promise;
    }
  }

  const previous = placementQueues.get(task.taskId) ?? Promise.resolve();
  beginTaskPlacement(task.taskId);
  const queued = previous
    .catch(() => undefined)
    .then(() =>
      globalPlacementChain.runExclusive(async () => {
        if (options.isCancelled?.()) throw new Error("Cancelled");
        const state = useTaskStore.getState?.();
        if (state && !state.tasks[task.taskId]) {
          throw new Error("Task was removed");
        }
        const current = state?.tasks[task.taskId] ?? task;
        const trigger = options.trigger ?? "manual";
        const action = trigger === "auto" ? "comfy_auto" : "comfy";
        const shouldTrace = !options.skipTrace;
        if (shouldTrace && trigger !== "auto" && hasPriorTaskPlacement(current)) {
          safeRecordTaskTrace(current.taskId, "retry", {
            detail: "place_comfy",
          });
        }
        const placeStart = Date.now();
        if (shouldTrace) {
          safeRecordTaskTrace(current.taskId, "place", {
            detail: `${action}:start`,
          });
        }
        try {
          const placed = await executeComfyResultPlacement(
            current,
            options.selectedUrl,
            updatePlacement,
            {
              isCancelled,
              skipIfUnchanged: false,
              ...(options.urlIndex !== undefined
                ? { urlIndex: options.urlIndex }
                : {}),
            },
          );
          if (shouldTrace) {
            safeRecordTaskTrace(current.taskId, "place", {
              detail: `${action}:ok`,
              durationMs: Math.max(0, Date.now() - placeStart),
              meta: { count: placed.placed.length },
              patch: {
                lastPlacementStatus: "succeeded",
                lastPlacementAction: action,
                lastPlacementAt: Date.now(),
              },
            });
          }
          return placed;
        } catch (error) {
          if (shouldTrace) {
            if (isPlacementCancelError(error, isCancelled)) {
              safeRecordTaskTrace(current.taskId, "place", {
                detail: `${action}:cancelled`,
                durationMs: Math.max(0, Date.now() - placeStart),
              });
            } else {
              safeRecordTaskTrace(
                current.taskId,
                "place",
                buildPlacementFailureTraceOptions(
                  action,
                  error,
                  Date.now() - placeStart,
                ),
              );
            }
          }
          throw error;
        }
      }),
    );
  const tracked = queued.finally(() => {
    endTaskPlacement(task.taskId);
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
  options: { isCancelled?: () => boolean } = {},
): Promise<void> {
  const isCancelled = options.isCancelled;
  if (isCancelled?.()) throw new Error("Cancelled");
  if (placesIntoNewDocument(task)) {
    await executeNewDocumentPlacement(task, url, updatePlacement, isCancelled);
    return;
  }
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
      isCancelled,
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
      isCancelled,
      skipIfUnchanged: true,
    });
    return;
  }

  const layerId = task.lastPlacedLayerId;
  const stillExists = layerId ? layerExists(layerId, task.documentId) : false;
  const currentSettings = task.attachCanvas
    ? getCurrentPlacementSettings()
    : null;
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
              isCancelled,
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
              isCancelled,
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

  const isPartialSelection = resolveTaskIsPartialSelection(task);
  const effectiveMaskMode = task.attachCanvas
    ? resolveEffectiveMaskMode(task.maskMode, isPartialSelection)
    : "none";
  const feather = effectiveMaskMode === "selection" ? task.feather : 0;
  const isCrossRatioPlacement = Boolean(
    task.selectionBounds &&
      isCrossAspectRatio(
        task.outputAspectRatio,
        task.selectionBounds.width,
        task.selectionBounds.height,
      ),
  );
  const shouldPostProcess = Boolean(
    task.attachCanvas &&
      !isCrossRatioPlacement &&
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
    task.attachCanvas &&
    !shouldPostProcess &&
    currentSettings &&
    (currentSettings.autoAlignmentEnabled ||
      currentSettings.colorCorrectionEnabled)
  ) {
    recordDiagnostic("place", "postprocess_skipped", {
      reason: isCrossRatioPlacement
        ? "cross_aspect_ratio"
        : !task.registrationReference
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
  let prePlacementPlan: PrePlacementPlan | null = null;
  let modalContext: PlacedLayerModalContext | null = null;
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
            if (effectiveMaskMode === "hidden") {
              await applyPlacementMask(
                placedLayerId,
                task.selectionBounds!,
                feather,
                "hidden",
                task.documentId,
              );
              modalContext?.markSelectionCleared();
            }
            return;
          }

          if (isCancelled?.()) throw new Error("Cancelled");
          const executionContext = modalContext?.executionContext;
          const captureOptions: RegistrationCaptureOptions = {
            inModal: true,
            ...(executionContext !== undefined ? { executionContext } : {}),
          };

          const alignStart = Date.now();
          const outcome =
            prePlacementPlan?.mode === "in_memory"
              ? await applyPrePlacementPlanToLayer({
                  plan: prePlacementPlan,
                  documentId: task.documentId,
                  placedLayerId,
                  bounds: task.selectionBounds!,
                  registrationReference,
                  currentSettings,
                  executionContext,
                  isCancelled,
                })
              : await runEditAlignmentAndPhotometric({
                  documentId: task.documentId,
                  placedLayerId,
                  bounds: task.selectionBounds!,
                  registrationReference,
                  currentSettings,
                  registrationProfile,
                  captureOptions,
                  fallbackReason: prePlacementPlan?.fallbackReason,
                  preDecodeMs: prePlacementPlan?.timing.decodeMs,
                  isCancelled,
                });
          safeRecordTaskTrace(task.taskId, "align_color", {
            detail:
              prePlacementPlan?.mode === "in_memory"
                ? "in_memory"
                : "ps_fallback",
            durationMs: Math.max(0, Date.now() - alignStart),
            meta: {
              ...(outcome.registrationStatus
                ? { status: outcome.registrationStatus }
                : {}),
              colorCorrection: currentSettings.colorCorrectionEnabled,
            },
          });
          registrationStatus = outcome.registrationStatus;
          registrationResult = outcome.registrationResult;
          if (effectiveMaskMode !== "none") {
            await applyPlacementMask(
              placedLayerId,
              task.selectionBounds!,
              feather,
              effectiveMaskMode,
              task.documentId,
            );
            modalContext?.markSelectionCleared();
          }
        }
      : undefined;

  const fallbackDocBounds =
    task.documentWidth &&
    task.documentHeight &&
    task.documentWidth > 0 &&
    task.documentHeight > 0
      ? { width: task.documentWidth, height: task.documentHeight }
      : null;

  const mediaHook =
    shouldPostProcess &&
    registrationReference &&
    task.selectionBounds &&
    currentSettings
      ? {
          onMediaInspected: (media: PlacedMediaInfo) => {
            inspectedMedia = media;
            safeRecordTaskTrace(task.taskId, "decode", {
              detail: media.format || "image",
              dedupeSameStage: true,
              patch: {
                ...(typeof media.width === "number" && media.width > 0
                  ? { outputWidth: media.width }
                  : {}),
                ...(typeof media.height === "number" && media.height > 0
                  ? { outputHeight: media.height }
                  : {}),
              },
            });
          },
          prepareBeforeModal: async (payload: PreparedPlacementMedia) => {
            if (isCancelled?.()) throw new Error("Cancelled");
            safeRecordTaskTrace(task.taskId, "decode", {
              detail: payload.media.format || "image",
              dedupeSameStage: true,
              patch: {
                ...(typeof payload.media.width === "number" &&
                payload.media.width > 0
                  ? { outputWidth: payload.media.width }
                  : {}),
                ...(typeof payload.media.height === "number" &&
                payload.media.height > 0
                  ? { outputHeight: payload.media.height }
                  : {}),
                ...(payload.bytes?.byteLength > 0
                  ? { outputBytes: payload.bytes.byteLength }
                  : {}),
              },
            });
            if (payload.media.hasMeaningfulAlpha || payload.media.isVector) {
              return;
            }
            try {
              prePlacementPlan = await runPrePlacementPipeline({
                imageBytes: payload.bytes,
                media: payload.media,
                documentMode: payload.documentMode,
                documentBounds: payload.documentBounds ?? fallbackDocBounds,
                targetRegion: task.selectionBounds!,
                registrationReference,
                autoAlignmentEnabled: currentSettings.autoAlignmentEnabled,
                colorCorrectionEnabled: currentSettings.colorCorrectionEnabled,
                automaticMaskEnabled: false,
                featherRadius: feather,
                registrationProfile,
                isCancelled,
              });
              if (
                prePlacementPlan.mode === "in_memory" &&
                prePlacementPlan.preBakedSmartObject &&
                prePlacementPlan.overrideBytes
              ) {
                const overrideBytes = prePlacementPlan.overrideBytes;
                const overrideExtension =
                  prePlacementPlan.overrideExtension ?? "png";
                prePlacementPlan.overrideBytes = undefined;
                return { overrideBytes, overrideExtension };
              }
            } catch (error) {
              if (error instanceof Error && error.message === "Cancelled") {
                throw error;
              }
              recordDiagnostic("align", "precompute_error", { error });
              console.warn(
                "[Registration] Pre-placement in-memory pipeline failed; falling back to Photoshop sampling:",
                error,
              );
              prePlacementPlan = null;
            }
          },
          onModalEntered: (ctx: PlacedLayerModalContext) => {
            modalContext = ctx;
          },
        }
      : undefined;

  const placementOptions =
    mediaHook || isCancelled || isCrossRatioPlacement
      ? {
          ...(mediaHook ?? {}),
          ...(isCrossRatioPlacement ? { fitMode: "contain" as const } : {}),
          ...(isCancelled ? { isCancelled } : {}),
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
      shouldPostProcess ? "none" : effectiveMaskMode,
      shouldAutoAlign,
      finalizeAlignedPlacement,
      placementOptions,
    );
  } else {
    newId = await placeImageToSelection(
      url,
      task.selectionBounds,
      task.prompt,
      feather,
      task.documentId,
      shouldPostProcess ? "none" : effectiveMaskMode,
      undefined,
      shouldAutoAlign,
      finalizeAlignedPlacement,
      placementOptions,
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
    task.attachCanvas &&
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
  options: {
    isCancelled?: () => boolean;
    trigger?: "auto" | "manual";
  } = {},
): Promise<void> {
  const isTaskRemoved = createTaskRemovedCancelCheck(task.taskId);
  const isCancelled = (): boolean =>
    Boolean(options.isCancelled?.() || isTaskRemoved());

  const requestKey = !options.isCancelled ? placementRequestKey(task, url) : null;
  if (requestKey !== null) {
    const active = inFlightPlacements.get(task.taskId);
    if (active && active.key === requestKey) {
      return active.promise;
    }
  }

  const trigger = options.trigger ?? "manual";
  const action = trigger === "auto" ? "auto" : "manual";
  const previous = placementQueues.get(task.taskId) ?? Promise.resolve();
  beginTaskPlacement(task.taskId);
  const queued = previous.catch(() => undefined).then(() =>
    globalPlacementChain.runExclusive(async () => {
      if (isCancelled()) throw new Error("Cancelled");
      const state = useTaskStore.getState?.();
      if (state && !state.tasks[task.taskId]) return;
      const current = state?.tasks[task.taskId] ?? task;
      if (trigger !== "auto" && hasPriorTaskPlacement(current)) {
        safeRecordTaskTrace(current.taskId, "retry", { detail: "place" });
      }
      const placeStart = Date.now();
      safeRecordTaskTrace(current.taskId, "place", {
        detail: `${action}:start`,
        ...(current.outputDestination
          ? { meta: { destination: current.outputDestination } }
          : {}),
      });
      try {
        await executeResultPlacement(current, url, updatePlacement, {
          isCancelled,
        });
        safeRecordTaskTrace(current.taskId, "place", {
          detail: `${action}:ok`,
          durationMs: Math.max(0, Date.now() - placeStart),
          patch: {
            lastPlacementStatus: "succeeded",
            lastPlacementAction: action,
            lastPlacementAt: Date.now(),
          },
        });
      } catch (error) {
        if (isPlacementCancelError(error, isCancelled)) {
          safeRecordTaskTrace(current.taskId, "place", {
            detail: `${action}:cancelled`,
            durationMs: Math.max(0, Date.now() - placeStart),
          });
        } else {
          safeRecordTaskTrace(
            current.taskId,
            "place",
            buildPlacementFailureTraceOptions(
              action,
              error,
              Date.now() - placeStart,
            ),
          );
        }
        throw error;
      }
    }),
  );
  const tracked = queued.finally(() => {
    endTaskPlacement(task.taskId);
    if (inFlightPlacements.get(task.taskId)?.promise === tracked) {
      inFlightPlacements.delete(task.taskId);
    }
    if (placementQueues.get(task.taskId) === tracked) {
      placementQueues.delete(task.taskId);
    }
  });
  if (requestKey !== null) {
    inFlightPlacements.set(task.taskId, { key: requestKey, promise: tracked });
  }
  placementQueues.set(task.taskId, tracked);
  return tracked;
}

/**
 * 首张结果流式到达时（允许 `status === "running"` 或 `"completed"`），若当前激活文档
 * 仍是该任务所属文档，通过原子标记 `markAutoPlacedFirst` 保证同一任务终身只自动落图
 * 1 次，并经 `globalPlacementChain` 与其他并发任务严格串行落图。
 * 后续第 2..6 张到达时绝不自动覆盖用户正在查看的画布。
 */
export async function autoPlaceFirstResultIfActive(
  taskId: string,
  firstUrl: string,
  isCancelled?: () => boolean,
): Promise<boolean> {
  if (isCancelled?.()) return false;
  let store = useTaskStore.getState?.();
  let task = store?.tasks?.[taskId];
  if (!task) return false;
  if (
    task.status !== TASK_STATUS_RUNNING &&
    task.status !== TASK_STATUS_COMPLETED
  ) {
    return false;
  }
  if (task.deferredHistory) {
    try {
      task = await ensureTaskAssets(taskId);
      store = useTaskStore.getState?.();
    } catch (error) {
      if (!isPlacementCancelError(error, isCancelled)) {
        safeRecordTaskTrace(
          taskId,
          "place",
          buildPlacementFailureTraceOptions("auto", error, 0),
        );
      }
      throw error;
    }
  }
  const targetUrl = (firstUrl || task.resultUrls[0] || "").trim();
  if (!targetUrl) return false;
  // A new document never touches what the user is currently working on.
  if (
    !placesIntoNewDocument(task) &&
    getActiveDocumentId() !== task.documentId
  ) {
    return false;
  }

  if (typeof store.markAutoPlacedFirst === "function") {
    if (!store.markAutoPlacedFirst(taskId)) {
      return false;
    }
  } else if (task.autoPlacedFirst || task.lastPlacedLayerId != null) {
    return false;
  }

  try {
    await placeResultForTask(task, targetUrl, store.updatePlacement, {
      isCancelled,
      trigger: "auto",
    });
    return true;
  } catch (error) {
    if (
      (isCancelled?.() || !useTaskStore.getState?.()?.tasks?.[taskId]) &&
      error instanceof Error &&
      error.message === "Cancelled"
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * 任务完成后，若当前激活文档仍是该任务所属文档且尚未完成首张自动落图，自动放置第一张结果。
 * 不满足条件时静默跳过，不抛错。
 */
export async function autoPlaceIfActive(taskId: string): Promise<void> {
  const store = useTaskStore.getState?.();
  let task = store?.tasks?.[taskId];
  if (!task) return;
  if (
    task.status !== TASK_STATUS_COMPLETED &&
    task.status !== TASK_STATUS_RUNNING
  ) {
    return;
  }
  if (task.deferredHistory) {
    task = await ensureTaskAssets(taskId);
  }
  if (!task.resultUrls.length) return;
  if (task.autoPlacedFirst || task.lastPlacedLayerId != null) return;
  await autoPlaceFirstResultIfActive(taskId, task.resultUrls[0]);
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
  beginTaskPlacement(task.taskId);
  const queued = previous
    .catch(() => undefined)
    .then(() =>
      globalPlacementChain.runExclusive(async () => {
        const state = useTaskStore.getState?.();
        if (state && !state.tasks[task.taskId]) {
          throw new Error("Task was removed");
        }
        const current = state?.tasks[task.taskId] ?? task;
        const isCancelled = createTaskRemovedCancelCheck(task.taskId);
        if (current.diagnostics?.lastPlacementStatus === "failed") {
          safeRecordTaskTrace(current.taskId, "retry", {
            detail: "place_artboard",
          });
        }
        const placeStart = Date.now();
        safeRecordTaskTrace(current.taskId, "place", {
          detail: "new_artboard:start",
        });
        try {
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
            isCancelled,
          });
          // Do NOT overwrite the task's primary `lastPlacedLayerId` / `lastPlacedArtboardId`
          // so future thumbnail switches never delete or overwrite independent artboards spun off here.
          updatePlacement(current.taskId, {
            clearPendingPlacement: true,
          });
          safeRecordTaskTrace(current.taskId, "place", {
            detail: "new_artboard:ok",
            durationMs: Math.max(0, Date.now() - placeStart),
            patch: {
              lastPlacementStatus: "succeeded",
              lastPlacementAction: "new_artboard",
              lastPlacementAt: Date.now(),
            },
          });
          return placed;
        } catch (error) {
          if (isPlacementCancelError(error, isCancelled)) {
            safeRecordTaskTrace(current.taskId, "place", {
              detail: "new_artboard:cancelled",
              durationMs: Math.max(0, Date.now() - placeStart),
            });
          } else {
            safeRecordTaskTrace(
              current.taskId,
              "place",
              buildPlacementFailureTraceOptions(
                "new_artboard",
                error,
                Date.now() - placeStart,
              ),
            );
          }
          throw error;
        }
      }),
    );
  const tracked = queued.finally(() => {
    endTaskPlacement(task.taskId);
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
  beginTaskPlacement(task.taskId);
  const queued = previous
    .catch(() => undefined)
    .then(() =>
      globalPlacementChain.runExclusive(async () => {
        const state = useTaskStore.getState?.();
        if (state && !state.tasks[task.taskId]) {
          throw new Error("Task was removed");
        }
        const current = state?.tasks[task.taskId] ?? task;
        const isCancelled = createTaskRemovedCancelCheck(task.taskId);
        if (current.diagnostics?.lastPlacementStatus === "failed") {
          safeRecordTaskTrace(current.taskId, "retry", {
            detail: "spread_artboards",
          });
        }
        const placeStart = Date.now();
        safeRecordTaskTrace(current.taskId, "place", {
          detail: "spread_artboards:start",
        });
        try {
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
            isCancelled,
          });
          const placed = spread.results;
          if (placed.length > 0) {
            // Keep the task's primary placement pointer intact so later thumb clicks
            // do not delete or overwrite the newly spread artboards.
            updatePlacement(current.taskId, {
              clearPendingPlacement: true,
            });
          }
          safeRecordTaskTrace(current.taskId, "place", {
            detail: "spread_artboards:ok",
            durationMs: Math.max(0, Date.now() - placeStart),
            meta: { count: placed.length },
            patch: {
              lastPlacementStatus: "succeeded",
              lastPlacementAction: "spread_artboards",
              lastPlacementAt: Date.now(),
            },
          });
          return placed;
        } catch (error) {
          if (isPlacementCancelError(error, isCancelled)) {
            safeRecordTaskTrace(current.taskId, "place", {
              detail: "spread_artboards:cancelled",
              durationMs: Math.max(0, Date.now() - placeStart),
            });
          } else {
            safeRecordTaskTrace(
              current.taskId,
              "place",
              buildPlacementFailureTraceOptions(
                "spread_artboards",
                error,
                Date.now() - placeStart,
              ),
            );
          }
          throw error;
        }
      }),
    );
  const tracked = queued.finally(() => {
    endTaskPlacement(task.taskId);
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
