import { AiRuntimeError } from "@henjicc/ai-sdk/runtime";
import {
  OUTPAINT_DEFAULT_MAX_RATIO,
  OUTPAINT_DEFAULT_MIN_RATIO,
  OUTPAINT_DEFAULT_MODEL_MAX_EDGE,
  OUTPAINT_PADDING_GREEN,
  buildInwardFeatheredOutpaintMask,
  buildOutpaintPrompt,
  chooseLeastPresentVividColor,
  composeOutpaintInputCanvas,
  computeSupersetOutpaintRect,
  makeOutpaintRect,
  planOutpaintExecution,
  type OutpaintEdge,
  type OutpaintExecutionPlan,
  type OutpaintExpansion,
  type OutpaintMode,
  type OutpaintPaddingColor,
  type OutpaintRect,
  type OutpaintStripJob,
} from "../../../core/outpaint";
import {
  FAL_OUTPAINT_LIMITS,
  FAL_OUTPAINT_MODEL_ID,
  falImageAppsV2Outpaint,
  findOutpaintNativeModelById,
  isOutpaintEligibleEditModel,
  type OutpaintNativeModel,
  type OutpaintSelectableModel,
} from "../../../models/outpaint";
import { ModelManager } from "../../../core/models/model-manager";
import {
  getEffectiveModelSettings,
  resolveEffectiveResolution,
} from "../../../core/models/model-channel";
import {
  collectModelOptions,
  type GenControls,
} from "../../../core/models/model-ui-controls";
import { appendFullCanvasContextPrompt } from "../../../core/media/full-canvas-reference";
import {
  computePlacedRect,
  decodeImageToRgba,
  renderSourceToReferenceFrame,
} from "../../../core/media/in-memory-frame";
import {
  applyOpticalFlowAndSpatialHarmonizationMapped,
  fitPhotometricModel,
  fitSpatialColorField,
  prepareSmoothedFrame,
  registerImages,
  registrationPlacement,
  resizeRegistrationFrameToMaxEdge,
  resolveRegistrationQuality,
  transformComponents,
  type PhotometricModel,
  type RegistrationFrame,
  type RegistrationResult,
  type SimilarityTransform,
  type SpatialColorField,
} from "../../../core/registration";
import {
  buildSourceToFieldAffine,
  isRgbDocumentMode,
  warpFrameByGlobalTransform,
} from "../../task-center/pre-placement-pipeline";
import {
  providerConcurrencyScheduler,
  type AsyncMutex,
} from "../../../core/scheduler/provider-concurrency";
import { buildPlacementFailureTraceOptions } from "../../../core/types/task-diagnostic";
import type { CancelCheck, GenerateOptions, Model } from "../../../core/types";
import type {
  ComfyCapabilities,
  ComfyPreflightResult,
  HenjiWorkflowPackage,
} from "../../../core/types/comfyui";
import {
  getDefaultSdkGenerationBridge,
  getSdkGenerationBinding,
  type SdkGenerationBridge,
} from "../../../infrastructure/ai-sdk";
import { getManifestEntryById } from "../../../infrastructure/ai-sdk/model-manifest";
import {
  ComfyClientError,
  compileWorkflowToModel,
  extractComfyWorkflowId,
  findComfyWorkflowRecordByModelId,
  formatPreflightBlockMessage,
  getCachedComfyCapabilities,
  getComfyConnectionConfig,
  getComfyObjectInfoCache,
  getComfyWorkflowModelOverrides,
  getComfyWorkflowPackage,
  getDefaultComfyUiGenerationBridge,
  isComfyModelId,
  resolveComfyPreCaptureContext,
  resolveComfyWorkflowPackage,
  resolveEffectiveComfySizeConstraint,
  type ComfyConnectionConfig,
  type ComfyUiGenerationBridge,
  type ComfyUploadMedia,
} from "../../../infrastructure/comfyui";
import {
  encodeCompressedPng,
  uint8ArrayToDataUrl,
} from "../../../infrastructure/comfyui/png-encoder";
import {
  assertExtensionModelEnabled,
  executeExtensionImageGeneration,
  isExtensionModelId,
} from "../../../infrastructure/extensions/runtime";
import { recordDiagnostic } from "../../../infrastructure/diagnostics/ring-buffer";
import {
  getAutoAlignmentEnabled,
  getColorCorrectionEnabled,
  isProviderEnabled,
} from "../../../infrastructure/storage";
import {
  fitLayerToRegion,
  placeImageToSelection,
  transformLayerByRegistration,
  type PlacedLayerModalContext,
} from "../../../photoshop/commands/layer";
import {
  expandCanvasForOutpaint,
  finishOutpaintCropSession,
  queryOutpaintCanvasContext,
  writeOutpaintInwardMaskInModal,
} from "../../../photoshop/commands/outpaint-crop";
import { applyPhotometricAdjustment } from "../../../photoshop/commands/photometric";
import { runInModal } from "../../../photoshop/modal";
import { queryArtboardContext } from "../../../photoshop/queries/artboards";
import { computeComfyModelSize } from "../../../photoshop/queries/comfy-capture";
import { captureFullCanvasReference } from "../../../photoshop/queries/full-canvas-reference";
import {
  readCompositePixelsResilient,
  restoreRgbToWhiteCanvas,
  type RawImagingPixelRead,
} from "../../../photoshop/queries/imaging-capture";
import { captureStablePlacedLayerFrame } from "../../../photoshop/queries/registration";
import type { SelectionBounds } from "../../../photoshop/queries/selection";
import { adaptSizeForApi } from "../../../shared/utils";
import { encodeJpeg } from "../../../shared/utils/jpeg-encoder";
import {
  calculateAutoSizeDimensions,
  parseRatio,
} from "../../../shared/utils/size";
import { useOutpaintStore } from "../../../store/outpaint-store";
import { useTaskLiveStore } from "../../../store/task-live-store";
import {
  TAB_OUTPAINT,
  TASK_STATUS_RUNNING,
  isTaskCancellationRequested,
  recordTaskTrace,
  releaseTaskCancellationRequest,
  useTaskStore,
} from "../../../store/task-store";
import { t } from "../../../i18n";

const IDENTITY_TRANSFORM: SimilarityTransform = { a: 1, b: 0, tx: 0, ty: 0 };
const FAL_MAX_SOURCE_EDGE = 2048;
const FAL_PNG_PIXEL_LIMIT = 1_500_000;
const DEFAULT_CLOUD_UPLOAD_MAX_EDGE = 2048;
const FULL_CANVAS_REF_MAX_EDGE = 1536;
const OUTPAINT_MASK_MAX_EDGE = 2048;
const COVERAGE_EPSILON = 1e-4;
const MIN_PHYSICAL_ALIGN_SCALE = 0.78;
const MAX_PHYSICAL_ALIGN_SCALE = 1.28;
const MAX_SAFE_COVER_BOOST = 1.08;
const SEAM_COVERAGE_MARGIN_PX = 4;

const OPAQUE_BACKGROUND_CONTROL_IDS: readonly string[] = [
  "background",
  "gptBackground",
  "nbBackground",
  "seedreamBackground",
];

export interface OutpaintTaskCreatedInfo {
  taskId: string;
  effectiveMode: "whole" | "strip";
  totalCalls: number;
}

export interface CoverageRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface OutpaintModelSpec {
  maxEdge: number;
  minRatio: number;
  maxRatio: number;
  maxSideExpand?: number;
  supportsFullCanvasRef: boolean;
  hasChannels: boolean;
}

export interface FalNativeOutpaintSizing {
  sentWidth: number;
  sentHeight: number;
  expandLeft: number;
  expandRight: number;
  expandTop: number;
  expandBottom: number;
  scale: number;
  scaledForLimit: boolean;
}

export interface RunOutpaintGenerationInput {
  modelId: string;
  mode?: OutpaintMode;
  expansion: OutpaintExpansion;
  /** Original image rect in target canvas coordinates (when already expanded by Crop Tool). */
  originalRect?: OutpaintRect | null;
  /** True when the user already committed expansion via Photoshop's Crop Tool. */
  alreadyExpandedByCrop?: boolean;
  prompt?: string;
  controls?: GenControls;
  documentId?: number;
  featherWidth?: number;
  language?: "zh" | "en";
  isCancelled?: CancelCheck;
  onProgress?: (progress: number, stage?: string) => void;
  /**
   * Synchronously invoked right after initial validation, non-destructive
   * canvas expansion, and `createTask` succeed so the host can unblock the UI.
   */
  onTaskCreated?: (info: OutpaintTaskCreatedInfo) => void;
  /** Optional mutex serializing Photoshop canvas expansion and pixel captures across concurrent tasks. */
  captureMutex?: AsyncMutex;
  /** Test / host lifecycle injection seams. */
  sdkGenerationBridge?: SdkGenerationBridge;
  comfyUiGenerationBridge?: ComfyUiGenerationBridge;
}

export interface RunOutpaintGenerationResult {
  taskId: string;
  status: "completed" | "failed" | "cancelled";
  plan: OutpaintExecutionPlan;
  placedLayerIds: number[];
  resultUrls: string[];
  errorMessage?: string;
}

interface ResolvedOutpaintTargetModel {
  id: string;
  name: string;
  provider: string;
  providerId: string;
  kind: "native-outpaint" | "edit-model" | "comfyui-workflow";
  isNativeOutpaint: boolean;
  isComfyUi: boolean;
  isExtension: boolean;
  extTask?: "image" | "outpaint";
  nativeModel?: OutpaintNativeModel;
  editModel?: Model;
}

interface ComfyPreparedRuntime {
  pkg: HenjiWorkflowPackage;
  connConfig: ComfyConnectionConfig;
  modelOverrides?: Record<string, string>;
  preflight?: ComfyPreflightResult;
  effectiveSizeConstraint: ReturnType<typeof resolveEffectiveComfySizeConstraint>;
  capabilities?: ComfyCapabilities;
}

interface PreparedStripJob {
  job: OutpaintStripJob;
  docRegion: SelectionBounds;
  /** Placement rectangle in artboard/canvas-local coordinates (`localPlacementRect ⊇ job.region`). */
  localPlacementRect: OutpaintRect;
  /** Placement rectangle in document coordinates (`docPlacementRegion ⊇ docRegion`). */
  docPlacementRegion: SelectionBounds;
  registrationReference: RegistrationFrame;
  nativePayload?: {
    imageDataUrl: string;
    sizing: FalNativeOutpaintSizing;
    prompt: string;
  };
  comfyPayload?: {
    sourceMedia: ComfyUploadMedia;
    maskMedia: ComfyUploadMedia;
    prompt: string;
    referenceImages: string[];
    width: number;
    height: number;
  };
  cloudEditPayload?: {
    inputDataUrl: string;
    prompt: string;
    referenceImages: string[];
    padColor: OutpaintPaddingColor;
    sendWidth: number;
    sendHeight: number;
    apiRatioLabel: string | null;
  };
}

function sanitizeExpansion(expansion: OutpaintExpansion): OutpaintExpansion {
  const clean = (v: number) =>
    Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0;
  return {
    top: clean(expansion.top),
    right: clean(expansion.right),
    bottom: clean(expansion.bottom),
    left: clean(expansion.left),
  };
}

function fitToMaxEdge(
  width: number,
  height: number,
  maxEdge: number,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const safeMax = Math.max(64, Math.round(maxEdge));
  const longest = Math.max(safeW, safeH);
  if (longest <= safeMax) {
    return { width: safeW, height: safeH };
  }
  const scale = safeMax / longest;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

function resolutionLabelToMaxEdge(label: unknown): number | null {
  if (typeof label !== "string") return null;
  const normalized = label.trim().toUpperCase();
  if (normalized === "4K") return 4096;
  if (normalized === "3K") return 3072;
  if (normalized === "2K") return 2048;
  if (normalized === "1.5K") return 1536;
  if (normalized === "1K") return 1024;
  if (normalized === "0.5K") return 512;
  return null;
}

/**
 * Derive outpaint planner capability bounds (max edge, min/max aspect ratios,
 * native side expand cap, and full-canvas reference support) for any selectable
 * native, cloud edit, or local ComfyUI model.
 */
export function resolveOutpaintModelSpec(
  selectable: Pick<
    OutpaintSelectableModel,
    "id" | "isNativeOutpaint" | "isComfyUi" | "nativeModel" | "editModel"
  >,
  controls?: GenControls,
): OutpaintModelSpec {
  if (selectable.isNativeOutpaint && selectable.nativeModel) {
    return {
      maxEdge: 2048,
      minRatio: 0.25,
      maxRatio: 4,
      maxSideExpand: selectable.nativeModel.capabilities.maxSideExpand,
      supportsFullCanvasRef: false,
      hasChannels: false,
    };
  }

  const editModel = selectable.editModel;
  if (!editModel) {
    return {
      maxEdge: OUTPAINT_DEFAULT_MODEL_MAX_EDGE,
      minRatio: OUTPAINT_DEFAULT_MIN_RATIO,
      maxRatio: OUTPAINT_DEFAULT_MAX_RATIO,
      supportsFullCanvasRef: false,
      hasChannels: false,
    };
  }

  const settings = getEffectiveModelSettings(
    editModel,
    controls?.channel,
    true,
    true,
  );
  const supportsFullCanvasRef = Boolean(
    settings.refImagesEnabled && settings.maxRefImages >= 1,
  );
  const hasChannels = Boolean(editModel.channels && editModel.channels.length > 1);

  if (selectable.isComfyUi) {
    const workflowId = extractComfyWorkflowId(editModel.id);
    const pkg = workflowId ? getComfyWorkflowPackage(workflowId) : undefined;
    const resolvedRes = resolveEffectiveResolution(
      settings,
      controls?.resolution,
    );
    const fromLabel = resolutionLabelToMaxEdge(resolvedRes);
    const pkgMaxSide = pkg?.binding.inputs.size?.maxSide;
    const maxEdge =
      fromLabel ??
      (typeof pkgMaxSide === "number" && Number.isFinite(pkgMaxSide)
        ? Math.max(512, Math.min(4096, Math.round(pkgMaxSide)))
        : OUTPAINT_DEFAULT_MODEL_MAX_EDGE);
    return {
      maxEdge,
      minRatio: OUTPAINT_DEFAULT_MIN_RATIO,
      maxRatio: OUTPAINT_DEFAULT_MAX_RATIO,
      supportsFullCanvasRef,
      hasChannels,
    };
  }

  const resolvedRes = resolveEffectiveResolution(settings, controls?.resolution);
  const maxEdge =
    resolutionLabelToMaxEdge(resolvedRes) ??
    resolutionLabelToMaxEdge(controls?.autoSizeMode) ??
    OUTPAINT_DEFAULT_MODEL_MAX_EDGE;

  const parsedRatios = (settings.supportedRatios ?? [])
    .map((r) => parseRatio(r)?.ratio)
    .filter((r): r is number => typeof r === "number" && Number.isFinite(r) && r > 0);
  const minRatio =
    parsedRatios.length >= 2
      ? Math.min(...parsedRatios)
      : OUTPAINT_DEFAULT_MIN_RATIO;
  const maxRatio =
    parsedRatios.length >= 2
      ? Math.max(...parsedRatios)
      : OUTPAINT_DEFAULT_MAX_RATIO;

  return {
    maxEdge,
    minRatio,
    maxRatio,
    supportsFullCanvasRef,
    hasChannels,
  };
}

/**
 * Compute proportional downscaling for Fal's native `fal-image-apps-v2-outpaint`
 * so no single expansion side ever exceeds 700px (and the sent source stays
 * bounded for upload), keeping the returned image aspect/proportions exact.
 */
export function computeFalNativeOutpaintSizing(
  origW: number,
  origH: number,
  expansion: OutpaintExpansion,
): FalNativeOutpaintSizing {
  const safeW = Math.max(1, Math.round(origW));
  const safeH = Math.max(1, Math.round(origH));
  const clean = sanitizeExpansion(expansion);
  const maxExp = Math.max(clean.left, clean.right, clean.top, clean.bottom);
  const maxLimit = FAL_OUTPAINT_LIMITS.maxSideExpand;

  const scaleByExpand = maxExp > maxLimit ? maxLimit / maxExp : 1;
  const longestOrig = Math.max(safeW, safeH);
  const scaleBySource =
    longestOrig > FAL_MAX_SOURCE_EDGE ? FAL_MAX_SOURCE_EDGE / longestOrig : 1;
  const scale = Math.min(scaleByExpand, scaleBySource);

  const scaleSide = (px: number) =>
    px > 0 ? Math.max(1, Math.min(maxLimit, Math.round(px * scale))) : 0;

  return {
    sentWidth: Math.max(1, Math.round(safeW * scale)),
    sentHeight: Math.max(1, Math.round(safeH * scale)),
    expandLeft: scaleSide(clean.left),
    expandRight: scaleSide(clean.right),
    expandTop: scaleSide(clean.top),
    expandBottom: scaleSide(clean.bottom),
    scale,
    scaledForLimit: maxExp > maxLimit,
  };
}

function resolveTargetModel(modelId: string): ResolvedOutpaintTargetModel {
  const nativeModel = findOutpaintNativeModelById(modelId);
  if (nativeModel) {
    return {
      id: nativeModel.id,
      name: nativeModel.name,
      provider: nativeModel.provider,
      providerId: nativeModel.providerId.toLowerCase(),
      kind: "native-outpaint",
      isNativeOutpaint: true,
      isComfyUi: false,
      isExtension: false,
      nativeModel,
    };
  }

  if (isExtensionModelId(modelId)) {
    const ext = assertExtensionModelEnabled(modelId);
    const eligible =
      ext.kind === "outpaint" ||
      (ext.kind === "image" && isOutpaintEligibleEditModel(ext.model));
    if (!eligible) {
      throw new Error(
        `Outpaint model is unavailable or unsupported: ${modelId}`,
      );
    }
    return {
      id: ext.id,
      name: ext.name,
      provider: ext.providerName,
      providerId: ext.providerId,
      kind: "edit-model",
      isNativeOutpaint: false,
      isComfyUi: false,
      isExtension: true,
      extTask: ext.kind === "outpaint" ? "outpaint" : "image",
      editModel: ext.model,
    };
  }

  let editModel =
    ModelManager.getModel(modelId) ??
    ModelManager.getAllModels().find((m) => m.id === modelId);
  if (!editModel && isComfyModelId(modelId)) {
    const rec = findComfyWorkflowRecordByModelId(modelId);
    if (rec) {
      editModel = compileWorkflowToModel(rec.pkg, getComfyObjectInfoCache());
    }
  }
  if (!editModel || !isOutpaintEligibleEditModel(editModel)) {
    throw new Error(`Outpaint model is unavailable or unsupported: ${modelId}`);
  }
  const providerId = (editModel.providerId || editModel.provider).toLowerCase();
  const isComfyUi = providerId === "comfyui" || isComfyModelId(editModel.id);
  return {
    id: editModel.id,
    name: editModel.name,
    provider: editModel.provider,
    providerId,
    kind: isComfyUi ? "comfyui-workflow" : "edit-model",
    isNativeOutpaint: false,
    isComfyUi,
    isExtension: false,
    editModel,
  };
}

function rgbToOpaqueRgba(
  rgb: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const pixelCount = width * height;
  const rgba = new Uint8Array(pixelCount * 4);
  for (let i = 0; i < pixelCount; i += 1) {
    const s = i * 3;
    const d = i * 4;
    rgba[d] = rgb[s];
    rgba[d + 1] = rgb[s + 1];
    rgba[d + 2] = rgb[s + 2];
    rgba[d + 3] = 255;
  }
  return rgba;
}

function rgbaToRgb(
  rgba: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const pixelCount = width * height;
  const rgb = new Uint8Array(pixelCount * 3);
  for (let i = 0; i < pixelCount; i += 1) {
    const s = i * 4;
    const d = i * 3;
    rgb[d] = rgba[s];
    rgb[d + 1] = rgba[s + 1];
    rgb[d + 2] = rgba[s + 2];
  }
  return rgb;
}

/**
 * Verify that applying `transform` (around `placedRect`'s center via Photoshop's
 * `QCSAverage` transform geometry) still covers 100% of `requiredRegion` with
 * zero exposed blank edges or corners.
 */
export function doesTransformCoverRegion(
  placedRect: CoverageRect,
  transform: SimilarityTransform,
  requiredRegion: CoverageRect,
  frameSize?: { width: number; height: number },
  placementRegion?: { width: number; height: number },
): boolean {
  if (
    placedRect.width <= 0 ||
    placedRect.height <= 0 ||
    requiredRegion.width <= 0 ||
    requiredRegion.height <= 0
  ) {
    return false;
  }

  const refFrame = frameSize ?? {
    width: Math.max(1, placedRect.width),
    height: Math.max(1, placedRect.height),
  };
  const refRegion = placementRegion ?? {
    width: Math.max(1, placedRect.width),
    height: Math.max(1, placedRect.height),
  };
  const { scaleX, scaleY, angle, offsetX, offsetY } = registrationPlacement(
    transform,
    refFrame,
    refRegion,
  );
  if (
    !Number.isFinite(scaleX) ||
    !Number.isFinite(scaleY) ||
    !Number.isFinite(angle) ||
    !Number.isFinite(offsetX) ||
    !Number.isFinite(offsetY) ||
    scaleX <= 0 ||
    scaleY <= 0
  ) {
    return false;
  }

  const cx = placedRect.left + placedRect.width / 2;
  const cy = placedRect.top + placedRect.height / 2;
  const ncx = cx + offsetX;
  const ncy = cy + offsetY;
  const shw = (placedRect.width / 2) * scaleX;
  const shh = (placedRect.height / 2) * scaleY;

  const rad = (angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const corners: ReadonlyArray<readonly [number, number]> = [
    [requiredRegion.left, requiredRegion.top],
    [requiredRegion.right, requiredRegion.top],
    [requiredRegion.right, requiredRegion.bottom],
    [requiredRegion.left, requiredRegion.bottom],
  ];

  for (const [px, py] of corners) {
    const dx = px - ncx;
    const dy = py - ncy;
    const localX = dx * cos + dy * sin;
    const localY = -dx * sin + dy * cos;
    if (
      Math.abs(localX) > shw + COVERAGE_EPSILON ||
      Math.abs(localY) > shh + COVERAGE_EPSILON
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Compute the minimal document-space rectangle that actually has non-zero mask
 * opacity and therefore must be covered by the aligned AI layer.
 *
 * For single-edge strips (e.g. `s0-left-0`), the unexpanded interior side sits
 * deep inside the original image where the inward mask is strictly 0, so it only
 * needs coverage up to `featherWidth + 4px` past the seam.
 */
export function computeRequiredCoverageRegion(
  docRegion: SelectionBounds,
  job: Pick<OutpaintStripJob, "region" | "validOrigRect" | "featherWidth">,
): CoverageRect {
  const regW = Math.max(1, job.region.width);
  const regH = Math.max(1, job.region.height);
  const hasLeftExp = job.validOrigRect.left > 0;
  const hasRightExp = job.validOrigRect.right < regW;
  const hasTopExp = job.validOrigRect.top > 0;
  const hasBottomExp = job.validOrigRect.bottom < regH;
  const seamMargin =
    Math.max(0, Math.round(job.featherWidth)) + SEAM_COVERAGE_MARGIN_PX;

  let left = docRegion.left;
  let right = docRegion.right;
  let top = docRegion.top;
  let bottom = docRegion.bottom;

  if (hasLeftExp && !hasRightExp && !hasTopExp && !hasBottomExp) {
    right = Math.min(
      docRegion.right,
      Math.max(docRegion.left + 1, docRegion.left + job.validOrigRect.left + seamMargin),
    );
  } else if (hasRightExp && !hasLeftExp && !hasTopExp && !hasBottomExp) {
    left = Math.max(
      docRegion.left,
      Math.min(docRegion.right - 1, docRegion.left + job.validOrigRect.right - seamMargin),
    );
  } else if (hasTopExp && !hasBottomExp && !hasLeftExp && !hasRightExp) {
    bottom = Math.min(
      docRegion.bottom,
      Math.max(docRegion.top + 1, docRegion.top + job.validOrigRect.top + seamMargin),
    );
  } else if (hasBottomExp && !hasTopExp && !hasLeftExp && !hasRightExp) {
    top = Math.max(
      docRegion.top,
      Math.min(docRegion.bottom - 1, docRegion.top + job.validOrigRect.bottom - seamMargin),
    );
  }

  return {
    left,
    top,
    right,
    bottom,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
  };
}

type CoverGuardResolution =
  | {
      action: "apply";
      transform: SimilarityTransform;
      compensated: boolean;
      requiredBoost: number;
    }
  | { action: "skip"; reason: string; requiredBoost: number };

/**
 * Enforce zero blank exposure across `requiredRegion` (the actual masked-in area)
 * while preserving high-precision alignment:
 * - Reject physically implausible scales (`scaleX, scaleY ∉ [0.78, 1.28]`)
 * - Pass through untouched (zero distortion) when `requiredRegion` is 100% covered
 * - Apply minimal per-axis scale compensation around center for small deficits
 *   (`requiredBoost <= 1.08`), leaving already-covered axes untouched
 * - Reject only extreme degenerate shrinkage (`requiredBoost > 1.08`)
 */
function resolveCoverSafeRegistrationTransform(
  placedRect: CoverageRect,
  transform: SimilarityTransform,
  requiredRegion: CoverageRect,
  frameSize: { width: number; height: number },
  placementRegion: { width: number; height: number },
): CoverGuardResolution {
  const { scaleX, scaleY, angle, offsetX, offsetY } = registrationPlacement(
    transform,
    frameSize,
    placementRegion,
  );
  if (
    !Number.isFinite(scaleX) ||
    !Number.isFinite(scaleY) ||
    !Number.isFinite(angle) ||
    !Number.isFinite(offsetX) ||
    !Number.isFinite(offsetY) ||
    scaleX < MIN_PHYSICAL_ALIGN_SCALE ||
    scaleX > MAX_PHYSICAL_ALIGN_SCALE ||
    scaleY < MIN_PHYSICAL_ALIGN_SCALE ||
    scaleY > MAX_PHYSICAL_ALIGN_SCALE
  ) {
    return {
      action: "skip",
      reason: "invalid_transform",
      requiredBoost: Infinity,
    };
  }

  if (
    doesTransformCoverRegion(
      placedRect,
      transform,
      requiredRegion,
      frameSize,
      placementRegion,
    )
  ) {
    return {
      action: "apply",
      transform,
      compensated: false,
      requiredBoost: 1,
    };
  }

  const cx = placedRect.left + placedRect.width / 2;
  const cy = placedRect.top + placedRect.height / 2;
  const ncx = cx + offsetX;
  const ncy = cy + offsetY;
  const shw = (placedRect.width / 2) * scaleX;
  const shh = (placedRect.height / 2) * scaleY;
  const rad = (angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const corners: ReadonlyArray<readonly [number, number]> = [
    [requiredRegion.left, requiredRegion.top],
    [requiredRegion.right, requiredRegion.top],
    [requiredRegion.right, requiredRegion.bottom],
    [requiredRegion.left, requiredRegion.bottom],
  ];

  let maxLocalX = 0;
  let maxLocalY = 0;
  for (const [px, py] of corners) {
    const dx = px - ncx;
    const dy = py - ncy;
    maxLocalX = Math.max(maxLocalX, Math.abs(dx * cos + dy * sin));
    maxLocalY = Math.max(maxLocalY, Math.abs(-dx * sin + dy * cos));
  }

  const boostX = shw > 0 ? maxLocalX / shw : Infinity;
  const boostY = shh > 0 ? maxLocalY / shh : Infinity;
  const requiredBoost = Math.max(1, boostX, boostY);

  if (
    !Number.isFinite(requiredBoost) ||
    requiredBoost > MAX_SAFE_COVER_BOOST
  ) {
    return {
      action: "skip",
      reason: "coverage_guard_rejected",
      requiredBoost,
    };
  }

  const kX = boostX > 1 + COVERAGE_EPSILON ? boostX + 2e-4 : 1;
  const kY = boostY > 1 + COVERAGE_EPSILON ? boostY + 2e-4 : 1;
  if (
    scaleX * kX > MAX_PHYSICAL_ALIGN_SCALE ||
    scaleY * kY > MAX_PHYSICAL_ALIGN_SCALE
  ) {
    return {
      action: "skip",
      reason: "coverage_guard_rejected",
      requiredBoost,
    };
  }

  const { a, b, c, d } = transformComponents(transform);
  const frameCenterX = (frameSize.width - 1) / 2;
  const frameCenterY = (frameSize.height - 1) / 2;
  const mappedCenterX = a * frameCenterX + c * frameCenterY + transform.tx;
  const mappedCenterY = b * frameCenterX + d * frameCenterY + transform.ty;
  const na = a * kX;
  const nb = b * kX;
  const nc = c * kY;
  const nd = d * kY;
  const compensated: SimilarityTransform = {
    a: na,
    b: nb,
    c: nc,
    d: nd,
    tx: mappedCenterX - (na * frameCenterX + nc * frameCenterY),
    ty: mappedCenterY - (nb * frameCenterX + nd * frameCenterY),
  };

  if (
    doesTransformCoverRegion(
      placedRect,
      compensated,
      requiredRegion,
      frameSize,
      placementRegion,
    )
  ) {
    return {
      action: "apply",
      transform: compensated,
      compensated: true,
      requiredBoost,
    };
  }
  return {
    action: "skip",
    reason: "coverage_guard_rejected",
    requiredBoost,
  };
}

function forceOpaqueBackgroundOptions(
  model: Model,
  collected: Partial<GenerateOptions>,
): Partial<GenerateOptions> {
  const patched: Partial<GenerateOptions> = { ...collected };
  const uiControlIds = new Set((model.uiControls ?? []).map((c) => c.id));
  for (const controlId of OPAQUE_BACKGROUND_CONTROL_IDS) {
    if (uiControlIds.has(controlId) || controlId in patched) {
      patched[controlId] = "opaque";
    }
  }
  return patched;
}

function collectPaddedEdges(
  validRect: OutpaintRect,
  canvasW: number,
  canvasH: number,
  fallbackEdges: readonly OutpaintEdge[],
): OutpaintEdge[] {
  const edges: OutpaintEdge[] = [];
  if (validRect.top > 0) edges.push("top");
  if (validRect.right < canvasW) edges.push("right");
  if (validRect.bottom < canvasH) edges.push("bottom");
  if (validRect.left > 0) edges.push("left");
  return edges.length > 0 ? edges : [...fallbackEdges];
}

function copyRgbaIntoRect(
  srcRgba: Uint8Array,
  srcW: number,
  srcH: number,
  dstRgba: Uint8Array,
  dstW: number,
  dstH: number,
  dstRect: OutpaintRect,
): void {
  if (
    dstRect.width === srcW &&
    dstRect.height === srcH &&
    dstRect.left >= 0 &&
    dstRect.top >= 0 &&
    dstRect.right <= dstW &&
    dstRect.bottom <= dstH
  ) {
    for (let y = 0; y < srcH; y += 1) {
      const srcStart = y * srcW * 4;
      const dstStart = ((dstRect.top + y) * dstW + dstRect.left) * 4;
      dstRgba.set(srcRgba.subarray(srcStart, srcStart + srcW * 4), dstStart);
    }
    return;
  }
  blitRgbaBilinearIntoRect(
    srcRgba,
    srcW,
    srcH,
    dstRgba,
    dstW,
    dstH,
    dstRect,
  );
}

function blitRgbaBilinearIntoRect(
  srcRgba: Uint8Array,
  srcW: number,
  srcH: number,
  dstRgba: Uint8Array,
  dstW: number,
  dstH: number,
  dstRect: OutpaintRect,
): void {
  const left = Math.max(0, Math.min(dstW, Math.round(dstRect.left)));
  const top = Math.max(0, Math.min(dstH, Math.round(dstRect.top)));
  const right = Math.max(left, Math.min(dstW, Math.round(dstRect.right)));
  const bottom = Math.max(top, Math.min(dstH, Math.round(dstRect.bottom)));
  const rectW = right - left;
  const rectH = bottom - top;
  if (rectW <= 0 || rectH <= 0 || srcW <= 0 || srcH <= 0) return;

  const maxSrcX = srcW - 1;
  const maxSrcY = srcH - 1;
  for (let ry = 0; ry < rectH; ry += 1) {
    const sy = Math.max(
      0,
      Math.min(maxSrcY, ((ry + 0.5) / rectH) * srcH - 0.5),
    );
    const y0 = Math.floor(sy);
    const y1 = Math.min(maxSrcY, y0 + 1);
    const fy = sy - y0;
    const invFy = 1 - fy;
    const dstRow = (top + ry) * dstW;

    for (let rx = 0; rx < rectW; rx += 1) {
      const sx = Math.max(
        0,
        Math.min(maxSrcX, ((rx + 0.5) / rectW) * srcW - 0.5),
      );
      const x0 = Math.floor(sx);
      const x1 = Math.min(maxSrcX, x0 + 1);
      const fx = sx - x0;
      const invFx = 1 - fx;

      const w00 = invFx * invFy;
      const w10 = fx * invFy;
      const w01 = invFx * fy;
      const w11 = fx * fy;

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;
      const dOff = (dstRow + left + rx) * 4;

      dstRgba[dOff] = Math.round(
        srcRgba[i00] * w00 +
          srcRgba[i10] * w10 +
          srcRgba[i01] * w01 +
          srcRgba[i11] * w11,
      );
      dstRgba[dOff + 1] = Math.round(
        srcRgba[i00 + 1] * w00 +
          srcRgba[i10 + 1] * w10 +
          srcRgba[i01 + 1] * w01 +
          srcRgba[i11 + 1] * w11,
      );
      dstRgba[dOff + 2] = Math.round(
        srcRgba[i00 + 2] * w00 +
          srcRgba[i10 + 2] * w10 +
          srcRgba[i01 + 2] * w01 +
          srcRgba[i11 + 2] * w11,
      );
      dstRgba[dOff + 3] = 255;
    }
  }
}

async function captureRegionRgba(
  documentId: number,
  docRect: SelectionBounds,
  targetSize: { width: number; height: number },
): Promise<Uint8Array> {
  let pixelRead: RawImagingPixelRead | null = null;
  await runInModal("Capture Outpaint Region", async () => {
    pixelRead = await readCompositePixelsResilient(
      documentId,
      docRect,
      targetSize,
      {
        applyAlpha: true,
        diagnosticTarget: "outpaint-region",
      },
    );
  });
  const rgb = restoreRgbToWhiteCanvas(
    pixelRead,
    docRect,
    targetSize.width,
    targetSize.height,
  );
  return rgbToOpaqueRgba(rgb, targetSize.width, targetSize.height);
}

function buildStripLayerName(
  modelName: string,
  job: OutpaintStripJob,
  effectiveMode: "whole" | "strip",
): string {
  if (effectiveMode === "whole") {
    return `Outpaint · ${modelName}`;
  }
  const edgeTag = job.edges.join("+");
  const segTag =
    job.segmentCount && job.segmentCount > 1
      ? ` #${(job.segmentIndex ?? 0) + 1}/${job.segmentCount}`
      : "";
  return `Outpaint (${edgeTag}${segTag}) · ${modelName}`;
}

function embedCapturedRegionIntoReferenceFrame(
  captured: RegistrationFrame,
  docRegion: SelectionBounds,
  docPlacementRegion: SelectionBounds,
  referenceSize: { width: number; height: number },
): RegistrationFrame {
  const refW = referenceSize.width;
  const refH = referenceSize.height;
  const sx = refW / Math.max(1, docPlacementRegion.width);
  const sy = refH / Math.max(1, docPlacementRegion.height);
  const dstRect = makeOutpaintRect(
    (docRegion.left - docPlacementRegion.left) * sx,
    (docRegion.top - docPlacementRegion.top) * sy,
    (docRegion.right - docPlacementRegion.left) * sx,
    (docRegion.bottom - docPlacementRegion.top) * sy,
  );
  if (
    dstRect.left === 0 &&
    dstRect.top === 0 &&
    dstRect.width === refW &&
    dstRect.height === refH &&
    captured.width === refW &&
    captured.height === refH
  ) {
    return captured;
  }

  const comps = captured.components;
  const dstData = new Uint8Array(refW * refH * comps);
  const dstMask = new Uint8Array(refW * refH);
  const left = Math.max(0, Math.min(refW, dstRect.left));
  const top = Math.max(0, Math.min(refH, dstRect.top));
  const right = Math.max(left, Math.min(refW, dstRect.right));
  const bottom = Math.max(top, Math.min(refH, dstRect.bottom));
  const rectW = right - left;
  const rectH = bottom - top;
  if (rectW <= 0 || rectH <= 0 || captured.width <= 0 || captured.height <= 0) {
    return { width: refW, height: refH, components: comps, data: dstData, validMask: dstMask };
  }

  const maxSrcX = captured.width - 1;
  const maxSrcY = captured.height - 1;
  const srcData = captured.data;
  const srcMask = captured.validMask;
  for (let ry = 0; ry < rectH; ry += 1) {
    const syCoord = Math.max(
      0,
      Math.min(maxSrcY, Math.round(((ry + 0.5) / rectH) * captured.height - 0.5)),
    );
    const srcRow = syCoord * captured.width;
    const dstRow = (top + ry) * refW;
    for (let rx = 0; rx < rectW; rx += 1) {
      const sxCoord = Math.max(
        0,
        Math.min(maxSrcX, Math.round(((rx + 0.5) / rectW) * captured.width - 0.5)),
      );
      const sIdx = srcRow + sxCoord;
      const dIdx = dstRow + left + rx;
      const sOff = sIdx * comps;
      const dOff = dIdx * comps;
      for (let c = 0; c < comps; c += 1) {
        dstData[dOff + c] = srcData[sOff + c];
      }
      dstMask[dIdx] = srcMask ? srcMask[sIdx] : 255;
    }
  }
  return {
    width: refW,
    height: refH,
    components: comps,
    data: dstData,
    validMask: dstMask,
  };
}

async function placeOutpaintStripResult(options: {
  documentId: number;
  imageUrl: string;
  job: OutpaintStripJob;
  docRegion: SelectionBounds;
  docPlacementRegion: SelectionBounds;
  registrationReference: RegistrationFrame;
  layerName: string;
  targetArtboardId?: number | null;
  autoAlignmentEnabled: boolean;
  colorCorrectionEnabled: boolean;
  isCancelled: () => boolean;
}): Promise<number> {
  const {
    documentId,
    imageUrl,
    job,
    docRegion,
    docPlacementRegion,
    registrationReference,
    layerName,
    targetArtboardId,
    autoAlignmentEnabled,
    colorCorrectionEnabled,
    isCancelled,
  } = options;

  let registrationResult: RegistrationResult | null = null;
  let safeRegistrationTransform: SimilarityTransform | null = null;
  let photometricModel: PhotometricModel | null = null;
  let spatialField: SpatialColorField | null = null;
  let modalExecutionContext: unknown;
  let needsModalCaptureFallback = false;
  let fallbackMediaSize: { width: number; height: number } | null = null;
  const requiredCoverageRegion = computeRequiredCoverageRegion(docRegion, job);
  const OUTPAINT_SPATIAL_MAX_EDGE = 512;
  const OUTPAINT_MAX_PREBAKE_PIXELS = 16_000_000;

  const runAlignmentAndColorOnMovingFrame = (
    movingFrame: RegistrationFrame,
    placedRect: CoverageRect,
    source: "pre_modal" | "modal_capture_fallback",
    allowSpatialPreBake = false,
  ) => {
    // Strictly Layer 1 Global Registration on validMask only:
    // 4x4 Bezier Warp, dense optical flow, change-aware refinement, and
    // auto-mask are intentionally bypassed so anchor-free expanded regions
    // are never distorted by polynomial extrapolation.
    if (autoAlignmentEnabled) {
      const regProfile = resolveRegistrationQuality("precise");
      registrationResult = registerImages(registrationReference, movingFrame, {
        computePhotometric: false,
        useValidMaskCoverage: true,
        featureMaxEdge: regProfile.featureMaxEdge,
        maxKeypoints: regProfile.maxKeypoints,
        ransacIterations: regProfile.ransacIterations,
        enableAnisotropicRefinement: regProfile.enableAnisotropicRefinement,
        refinementSchedule: regProfile.refinementSchedule,
        forceApplyResult: false,
      });
      let coverageGuardStatus = "not_applicable";
      let requiredBoost: number | null = null;
      if (registrationResult.success) {
        const guarded = resolveCoverSafeRegistrationTransform(
          placedRect,
          registrationResult.transform,
          requiredCoverageRegion,
          registrationReference,
          docPlacementRegion,
        );
        requiredBoost = guarded.requiredBoost;
        if (guarded.action === "apply") {
          safeRegistrationTransform = guarded.transform;
          coverageGuardStatus = guarded.compensated
            ? "compensated"
            : "passed";
        } else {
          safeRegistrationTransform = null;
          coverageGuardStatus = guarded.reason;
        }
      }
      const appliedTransform =
        safeRegistrationTransform ?? registrationResult.transform;
      const placementMetrics = appliedTransform
        ? registrationPlacement(
            appliedTransform,
            registrationReference,
            docPlacementRegion,
          )
        : null;
      recordDiagnostic("align", "outpaint_global", {
        jobId: job.id,
        source,
        success: registrationResult.success,
        applied: Boolean(safeRegistrationTransform),
        coverageGuard: coverageGuardStatus,
        model: registrationResult.model,
        inliers: registrationResult.diagnostics.inliers,
        coverage: Number(registrationResult.diagnostics.coverage.toFixed(3)),
        ...(placementMetrics
          ? {
              dx: Number(placementMetrics.offsetX.toFixed(2)),
              dy: Number(placementMetrics.offsetY.toFixed(2)),
              scaleX: Number(placementMetrics.scaleX.toFixed(4)),
              scaleY: Number(placementMetrics.scaleY.toFixed(4)),
            }
          : {}),
        ...(requiredBoost !== null && Number.isFinite(requiredBoost)
          ? { requiredBoost: Number(requiredBoost.toFixed(4)) }
          : {}),
        reason: registrationResult.diagnostics.reason,
      });
    }

    // Seam-focused Stage 1+2 Global Photometric (Curves + optional 3x3 Channel
    // Mixer) + Stage 3a Outpaint-Safe Spatial Harmonization (with screened
    // outward decay to 0 so seam drift is eliminated without far-field distortion).
    if (colorCorrectionEnabled) {
      const alignedTransform =
        safeRegistrationTransform && registrationResult?.success
          ? safeRegistrationTransform
          : IDENTITY_TRANSFORM;
      photometricModel = fitPhotometricModel(
        registrationReference,
        movingFrame,
        alignedTransform,
        "auto",
      );
      recordDiagnostic("color", "outpaint_global", {
        jobId: job.id,
        source,
        accepted: Boolean(photometricModel?.accepted),
        kind: photometricModel?.kind,
        hasColorMatrix: Boolean(photometricModel?.colorMatrix),
        ...(photometricModel
          ? {
              baselineRmse: Number(photometricModel.baselineRmse.toFixed(2)),
              rmse: Number(photometricModel.rmse.toFixed(2)),
              ...(typeof photometricModel.seamRmse === "number"
                ? { seamRmse: Number(photometricModel.seamRmse.toFixed(2)) }
                : {}),
            }
          : {}),
        validationSamples: photometricModel?.validationSamples,
        reason: photometricModel?.rejectionReason,
      });

      spatialField = null;
      if (allowSpatialPreBake) {
        const alignedMoving =
          alignedTransform === IDENTITY_TRANSFORM
            ? movingFrame
            : warpFrameByGlobalTransform(movingFrame, alignedTransform);
        const colorRef = resizeRegistrationFrameToMaxEdge(
          registrationReference,
          OUTPAINT_SPATIAL_MAX_EDGE,
        );
        const colorMov = resizeRegistrationFrameToMaxEdge(
          alignedMoving,
          OUTPAINT_SPATIAL_MAX_EDGE,
        );
        const prepared = {
          refPrepared: prepareSmoothedFrame(colorRef),
          movPrepared: prepareSmoothedFrame(colorMov),
        };
        spatialField = fitSpatialColorField(
          colorRef,
          colorMov,
          photometricModel,
          prepared,
          { mode: "outpaint" },
        );
        recordDiagnostic("color", "outpaint_spatial", {
          jobId: job.id,
          source,
          accepted: Boolean(spatialField?.accepted),
          ...(spatialField
            ? {
                baselineSeamRmse: Number(
                  spatialField.baselineSeamRmse.toFixed(2),
                ),
                seamRmse: Number(spatialField.seamRmse.toFixed(2)),
                maxAbsDelta: Number(spatialField.maxAbsDelta.toFixed(2)),
              }
            : {}),
          reason: spatialField?.rejectionReason,
        });
      }
    }
  };

  const placedLayerId = await placeImageToSelection(
    imageUrl,
    docPlacementRegion,
    layerName,
    0,
    documentId,
    "none",
    null,
    true,
    async (layerId: number) => {
      if (isCancelled()) throw new Error("Cancelled");

      // Always fit placed Smart Object using strict `cover` onto `docPlacementRegion`
      // so accidental alpha channels never trigger `contain` letterboxing.
      await fitLayerToRegion(layerId, docPlacementRegion, documentId, "cover");

      if (
        needsModalCaptureFallback &&
        (autoAlignmentEnabled || colorCorrectionEnabled)
      ) {
        const sx =
          registrationReference.width / Math.max(1, docPlacementRegion.width);
        const sy =
          registrationReference.height / Math.max(1, docPlacementRegion.height);
        const captureW = Math.max(1, Math.round(docRegion.width * sx));
        const captureH = Math.max(1, Math.round(docRegion.height * sy));
        const captured = await captureStablePlacedLayerFrame(
          documentId,
          layerId,
          docRegion,
          captureW,
          captureH,
          { inModal: true, executionContext: modalExecutionContext },
        );
        if (isCancelled()) throw new Error("Cancelled");
        if (captured?.frame) {
          const fallbackMovingFrame = embedCapturedRegionIntoReferenceFrame(
            captured.frame,
            docRegion,
            docPlacementRegion,
            registrationReference,
          );
          const fallbackPlacedRect = fallbackMediaSize
            ? computePlacedRect(fallbackMediaSize, docPlacementRegion, "cover")
            : { ...docPlacementRegion };
          runAlignmentAndColorOnMovingFrame(
            fallbackMovingFrame,
            fallbackPlacedRect,
            "modal_capture_fallback",
          );
        } else {
          recordDiagnostic("align", "outpaint_decode_fallback", {
            jobId: job.id,
            reason: "capture_fallback_returned_null",
          });
        }
      }

      if (autoAlignmentEnabled && safeRegistrationTransform) {
        await transformLayerByRegistration(
          layerId,
          safeRegistrationTransform,
          registrationReference,
          docPlacementRegion,
          documentId,
        );
      }

      if (colorCorrectionEnabled && photometricModel?.accepted) {
        try {
          await applyPhotometricAdjustment(
            layerId,
            photometricModel,
            documentId,
            false,
          );
        } catch (colorErr) {
          console.warn(
            "[Outpaint] Photometric Smart Filter unavailable; skipping color filter:",
            colorErr,
          );
        }
      }

      const maskSize = fitToMaxEdge(
        job.region.width,
        job.region.height,
        OUTPAINT_MASK_MAX_EDGE,
      );
      const maskScaleX = maskSize.width / Math.max(1, job.region.width);
      const maskScaleY = maskSize.height / Math.max(1, job.region.height);
      const scaledValidForMask = makeOutpaintRect(
        job.validOrigRect.left * maskScaleX,
        job.validOrigRect.top * maskScaleY,
        job.validOrigRect.right * maskScaleX,
        job.validOrigRect.bottom * maskScaleY,
      );
      const scaledFeatherPx = Math.max(
        0,
        Math.round(job.featherWidth * Math.min(maskScaleX, maskScaleY)),
      );
      let scaledOverlapEdges: Partial<Record<OutpaintEdge, number>> | undefined;
      if (job.overlapFeather) {
        scaledOverlapEdges = {};
        if (job.overlapFeather.top && job.overlapFeather.top > 0) {
          scaledOverlapEdges.top = Math.max(
            1,
            Math.round(job.overlapFeather.top * maskScaleY),
          );
        }
        if (job.overlapFeather.bottom && job.overlapFeather.bottom > 0) {
          scaledOverlapEdges.bottom = Math.max(
            1,
            Math.round(job.overlapFeather.bottom * maskScaleY),
          );
        }
        if (job.overlapFeather.left && job.overlapFeather.left > 0) {
          scaledOverlapEdges.left = Math.max(
            1,
            Math.round(job.overlapFeather.left * maskScaleX),
          );
        }
        if (job.overlapFeather.right && job.overlapFeather.right > 0) {
          scaledOverlapEdges.right = Math.max(
            1,
            Math.round(job.overlapFeather.right * maskScaleX),
          );
        }
      }
      const inwardMask = buildInwardFeatheredOutpaintMask({
        width: maskSize.width,
        height: maskSize.height,
        validRect: scaledValidForMask,
        featherPx: scaledFeatherPx,
        overlapEdges: scaledOverlapEdges,
      });

      await writeOutpaintInwardMaskInModal({
        documentId,
        layerId,
        maskData: inwardMask,
        width: maskSize.width,
        height: maskSize.height,
        bounds: docRegion,
        executionContext: modalExecutionContext,
      });
    },
    {
      targetArtboardId,
      isCancelled,
      onModalEntered: (ctx: PlacedLayerModalContext) => {
        modalExecutionContext = ctx.executionContext;
        // Outpaint writes its own inward-feathered mask; no selection needs clearing.
        ctx.markSelectionCleared();
      },
      prepareBeforeModal: async ({
        bytes,
        media,
        documentMode,
        documentBounds,
      }) => {
        if (isCancelled()) throw new Error("Cancelled");
        if (!autoAlignmentEnabled && !colorCorrectionEnabled) return;
        if (media.isVector || !documentBounds) return;
        if (media.width && media.height) {
          fallbackMediaSize = { width: media.width, height: media.height };
        }

        // Fast path: execute Layer 1 alignment, cover guard, seam-focused global
        // photometric, Stage 3a outpaint spatial harmonization, and native PNG
        // pre-bake inside the multi-core Go engine (~0.3-0.5s vs ~30s in QuickJS).
        const nativePrePlace = (
          globalThis as {
            __HENJI_NATIVE_PREPLACE__?: (
              metaJson: string,
              imageBytes: Uint8Array,
              refData: Uint8Array,
              refValidMask: Uint8Array | null,
            ) => Promise<{
              planJson: string;
              overrideBytes: Uint8Array | null;
              autoMaskBytes: Uint8Array | null;
            } | null>;
          }
        ).__HENJI_NATIVE_PREPLACE__;
        if (typeof nativePrePlace === "function") {
          const regProfile = resolveRegistrationQuality("precise");
          const nativeMeta = {
            media,
            documentMode,
            documentBounds,
            targetRegion: docPlacementRegion,
            refWidth: registrationReference.width,
            refHeight: registrationReference.height,
            refComponents: registrationReference.components,
            autoAlignmentEnabled,
            colorCorrectionEnabled,
            automaticMaskEnabled: false,
            featherRadius: 0,
            registrationProfile: {
              ...regProfile,
              useValidMaskCoverage: true,
            },
            outpaintMode: true,
            outpaintRequiredCoverage: requiredCoverageRegion,
          };
          const nativeRes = await nativePrePlace(
            JSON.stringify(nativeMeta),
            bytes,
            registrationReference.data,
            registrationReference.validMask ?? null,
          );
          if (isCancelled()) throw new Error("Cancelled");
          if (nativeRes?.planJson) {
            const parsed = JSON.parse(nativeRes.planJson) as {
              mode?: string;
              fallbackReason?: string;
              registrationResult?: RegistrationResult | null;
              applyGlobalTransform?: boolean;
              safeRegistrationTransform?: SimilarityTransform | null;
              outpaintCoverGuardStatus?: string;
              outpaintRequiredBoost?: number;
              photometric?: PhotometricModel | null;
              spatialField?: SpatialColorField | null;
              preBakedSmartObject?: boolean;
              overrideExtension?: string;
              timing?: { precomputeTotalMs?: number };
            };
            if (parsed.mode === "in_memory") {
              registrationResult = parsed.registrationResult ?? null;
              safeRegistrationTransform =
                parsed.applyGlobalTransform && parsed.safeRegistrationTransform
                  ? parsed.safeRegistrationTransform
                  : null;
              photometricModel = parsed.photometric ?? null;
              spatialField = parsed.spatialField ?? null;

              if (autoAlignmentEnabled && registrationResult) {
                const appliedT =
                  safeRegistrationTransform ?? registrationResult.transform;
                const placementMetrics = appliedT
                  ? registrationPlacement(
                      appliedT,
                      registrationReference,
                      docPlacementRegion,
                    )
                  : null;
                recordDiagnostic("align", "outpaint_global", {
                  jobId: job.id,
                  source: "native_pre_modal",
                  success: registrationResult.success,
                  applied: Boolean(safeRegistrationTransform),
                  coverageGuard:
                    parsed.outpaintCoverGuardStatus ?? "not_applicable",
                  model: registrationResult.model,
                  inliers: registrationResult.diagnostics.inliers,
                  coverage: Number(
                    registrationResult.diagnostics.coverage.toFixed(3),
                  ),
                  ...(placementMetrics
                    ? {
                        dx: Number(placementMetrics.offsetX.toFixed(2)),
                        dy: Number(placementMetrics.offsetY.toFixed(2)),
                        scaleX: Number(placementMetrics.scaleX.toFixed(4)),
                        scaleY: Number(placementMetrics.scaleY.toFixed(4)),
                      }
                    : {}),
                  ...(typeof parsed.outpaintRequiredBoost === "number" &&
                  Number.isFinite(parsed.outpaintRequiredBoost)
                    ? {
                        requiredBoost: Number(
                          parsed.outpaintRequiredBoost.toFixed(4),
                        ),
                      }
                    : {}),
                  reason: registrationResult.diagnostics.reason,
                });
              }

              if (colorCorrectionEnabled) {
                recordDiagnostic("color", "outpaint_global", {
                  jobId: job.id,
                  source: "native_pre_modal",
                  accepted: Boolean(photometricModel?.accepted),
                  kind: photometricModel?.kind,
                  hasColorMatrix: Boolean(photometricModel?.colorMatrix),
                  ...(photometricModel
                    ? {
                        baselineRmse: Number(
                          photometricModel.baselineRmse.toFixed(2),
                        ),
                        rmse: Number(photometricModel.rmse.toFixed(2)),
                        ...(typeof photometricModel.seamRmse === "number"
                          ? {
                              seamRmse: Number(
                                photometricModel.seamRmse.toFixed(2),
                              ),
                            }
                          : {}),
                      }
                    : {}),
                  validationSamples: photometricModel?.validationSamples,
                  reason: photometricModel?.rejectionReason,
                });
                if (spatialField) {
                  recordDiagnostic("color", "outpaint_spatial", {
                    jobId: job.id,
                    source: "native_pre_modal",
                    accepted: Boolean(spatialField.accepted),
                    preBaked: Boolean(parsed.preBakedSmartObject),
                    baselineSeamRmse: Number(
                      spatialField.baselineSeamRmse.toFixed(2),
                    ),
                    seamRmse: Number(spatialField.seamRmse.toFixed(2)),
                    maxAbsDelta: Number(spatialField.maxAbsDelta.toFixed(2)),
                    reason: spatialField.rejectionReason,
                  });
                }
              }

              if (
                parsed.preBakedSmartObject &&
                nativeRes.overrideBytes &&
                nativeRes.overrideBytes.byteLength > 0
              ) {
                return {
                  overrideBytes: nativeRes.overrideBytes,
                  overrideExtension: parsed.overrideExtension || "png",
                };
              }
              return;
            }
            if (
              parsed.fallbackReason === "decode-unavailable" ||
              parsed.fallbackReason === "baseline-render-unavailable"
            ) {
              needsModalCaptureFallback = true;
              return;
            }
          }
        }

        const maxDecodeEdge = Math.max(
          registrationReference.width,
          registrationReference.height,
          1024,
        );
        const decoded = await decodeImageToRgba(bytes, media.mimeType, {
          maxEdge: maxDecodeEdge,
        });
        if (!decoded) {
          needsModalCaptureFallback = true;
          recordDiagnostic("align", "outpaint_decode_fallback", {
            jobId: job.id,
            mimeType: media.mimeType,
            bytes: bytes.byteLength,
            reason: "decode_image_returned_null",
          });
          return;
        }

        // Project in `docPlacementRegion`-local space with strict `cover` so negative
        // superset margins outside canvas stay aligned 1:1 with `registrationReference`.
        const localPlacementRegion = {
          left: 0,
          top: 0,
          right: docPlacementRegion.width,
          bottom: docPlacementRegion.height,
          width: docPlacementRegion.width,
          height: docPlacementRegion.height,
        };
        const localPlacementBounds = {
          width: docPlacementRegion.width,
          height: docPlacementRegion.height,
        };
        const movingFrame = renderSourceToReferenceFrame(
          {
            width: decoded.width,
            height: decoded.height,
            rgba: decoded.rgba,
            sourceWidth: decoded.sourceWidth ?? media.width,
            sourceHeight: decoded.sourceHeight ?? media.height,
          },
          localPlacementRegion,
          localPlacementBounds,
          {
            width: registrationReference.width,
            height: registrationReference.height,
          },
          "cover",
        );
        if (!movingFrame) {
          needsModalCaptureFallback = true;
          recordDiagnostic("align", "outpaint_decode_fallback", {
            jobId: job.id,
            mimeType: media.mimeType,
            bytes: bytes.byteLength,
            reason: "render_moving_frame_null",
          });
          return;
        }

        const geomW = decoded.sourceWidth ?? media.width ?? decoded.width;
        const geomH = decoded.sourceHeight ?? media.height ?? decoded.height;
        const placedRect = computePlacedRect(
          { width: geomW, height: geomH },
          docPlacementRegion,
          "cover",
        );
        const allowSpatialPreBake = Boolean(
          colorCorrectionEnabled &&
            isRgbDocumentMode(documentMode) &&
            !media.hasNonSrgbIcc,
        );
        runAlignmentAndColorOnMovingFrame(
          movingFrame,
          placedRect,
          "pre_modal",
          allowSpatialPreBake,
        );

        // Pre-bake accepted Stage 3a outpaint spatial harmonization in JS fallback
        // (preserving editable Photoshop Curves / Channel Mixer Smart Filters).
        if (
          allowSpatialPreBake &&
          spatialField?.accepted &&
          geomW > 0 &&
          geomH > 0 &&
          geomW * geomH <= OUTPAINT_MAX_PREBAKE_PIXELS
        ) {
          let nativeDecoded: typeof decoded | null = null;
          if (geomW <= decoded.width && geomH <= decoded.height) {
            nativeDecoded = decoded;
          } else {
            try {
              const full = await decodeImageToRgba(bytes, media.mimeType);
              if (
                full &&
                full.width > 0 &&
                full.height > 0 &&
                full.width * full.height <= OUTPAINT_MAX_PREBAKE_PIXELS &&
                full.width >= decoded.width &&
                full.height >= decoded.height
              ) {
                nativeDecoded = full;
              }
            } catch {
              nativeDecoded = null;
            }
          }
          if (nativeDecoded) {
            const mapping = buildSourceToFieldAffine({
              sourceSize: {
                width: nativeDecoded.width,
                height: nativeDecoded.height,
              },
              targetRegion: localPlacementRegion,
              clampedBounds: localPlacementRegion,
              fitMode: "cover",
              frameSize: {
                width: registrationReference.width,
                height: registrationReference.height,
              },
              globalTransform:
                safeRegistrationTransform && registrationResult?.success
                  ? safeRegistrationTransform
                  : null,
            });
            const det =
              mapping.uAx * mapping.vAy - mapping.uAy * mapping.vAx;
            if (Number.isFinite(det) && Math.abs(det) > 1e-12) {
              const rgb = rgbaToRgb(
                nativeDecoded.rgba,
                nativeDecoded.width,
                nativeDecoded.height,
              );
              const baked = applyOpticalFlowAndSpatialHarmonizationMapped(
                rgb,
                nativeDecoded.width,
                nativeDecoded.height,
                3,
                mapping,
                null,
                spatialField,
                photometricModel,
                null,
              );
              const encoded = encodeCompressedPng(
                baked,
                nativeDecoded.width,
                nativeDecoded.height,
                3,
                1,
              );
              return { overrideBytes: encoded, overrideExtension: "png" };
            }
          }
        }
      },
    },
  );

  if (placedLayerId == null) {
    throw new Error("Failed to place outpaint layer in target document");
  }
  return placedLayerId;
}

/**
 * Full Phase 1 + Phase 2 Outpaint execution engine:
 * - Expands canvas non-destructively (unless already expanded via Crop Tool)
 * - Routes across Native Fal Outpaint, Local ComfyUI dual-mode workflows, and 76+ Cloud Edit models
 * - Runs multi-stage strip plans serially across stages (re-capturing Stage 0 results for seamless
 *   corner absorption in Stage 1) and concurrently within each stage
 * - Places every result losslessly with validMask-constrained Layer 1 alignment, Stage 1+2 global
 *   photometric calibration, and inward-feathered mask (`255` expanded, `0` original core).
 */
export async function runOutpaintGeneration(
  input: RunOutpaintGenerationInput,
): Promise<RunOutpaintGenerationResult> {
  if (input.isCancelled?.()) {
    throw new Error("Cancelled");
  }
  const expansion = sanitizeExpansion(input.expansion);
  if (
    expansion.top + expansion.right + expansion.bottom + expansion.left <=
    0
  ) {
    throw new Error("Outpaint requires at least one expanded edge");
  }

  const controls: GenControls = input.controls ?? {};
  const targetModel = resolveTargetModel(input.modelId);
  const providerKey = targetModel.providerId;

  if (targetModel.isExtension) {
    assertExtensionModelEnabled(targetModel.id);
  } else if (!isProviderEnabled(providerKey)) {
    throw new Error(t("error_provider_disabled") + ` (${targetModel.provider})`);
  }

  const sdkBridge =
    input.sdkGenerationBridge ?? getDefaultSdkGenerationBridge();
  const comfyBridge =
    input.comfyUiGenerationBridge ?? getDefaultComfyUiGenerationBridge();

  if (targetModel.isNativeOutpaint) {
    const trimmedPrompt = (input.prompt ?? "").trim();
    if (trimmedPrompt.length > FAL_OUTPAINT_LIMITS.maxPromptLength) {
      throw new Error(
        `Fal outpaint prompt must be at most ${FAL_OUTPAINT_LIMITS.maxPromptLength} characters`,
      );
    }
    if (
      !getSdkGenerationBinding(FAL_OUTPAINT_MODEL_ID) ||
      !sdkBridge.supports(FAL_OUTPAINT_MODEL_ID)
    ) {
      throw new AiRuntimeError(
        "sdk_binding_missing",
        `Registered Photoshop model has no SDK binding: ${FAL_OUTPAINT_MODEL_ID}`,
      );
    }
    await sdkBridge.assertCanSubmit?.(FAL_OUTPAINT_MODEL_ID);
  } else if (!targetModel.isComfyUi && !targetModel.isExtension) {
    if (
      !getSdkGenerationBinding(targetModel.id) ||
      !sdkBridge.supports(targetModel.id)
    ) {
      throw new AiRuntimeError(
        "sdk_binding_missing",
        `Registered Photoshop model has no SDK binding: ${targetModel.id}`,
      );
    }
    await sdkBridge.assertCanSubmit?.(targetModel.id);
  }

  const canvasCtx = await queryOutpaintCanvasContext(input.documentId);
  if (input.isCancelled?.()) {
    throw new Error("Cancelled");
  }
  if (!canvasCtx) {
    throw new Error(t("error_no_doc"));
  }

  const alreadyExpanded = Boolean(input.alreadyExpandedByCrop);
  let expandedBounds: SelectionBounds =
    canvasCtx.isArtboard && canvasCtx.activeArtboardRect
      ? { ...canvasCtx.activeArtboardRect }
      : {
          left: 0,
          top: 0,
          right: canvasCtx.width,
          bottom: canvasCtx.height,
          width: canvasCtx.width,
          height: canvasCtx.height,
        };

  let origW: number;
  let origH: number;
  if (alreadyExpanded) {
    if (
      input.originalRect &&
      input.originalRect.width > 0 &&
      input.originalRect.height > 0
    ) {
      origW = Math.round(input.originalRect.width);
      origH = Math.round(input.originalRect.height);
    } else {
      origW = expandedBounds.width - expansion.left - expansion.right;
      origH = expandedBounds.height - expansion.top - expansion.bottom;
    }
    if (origW <= 0 || origH <= 0) {
      throw new Error("Invalid original image bounds after crop expansion");
    }
  } else {
    origW = canvasCtx.workingWidth;
    origH = canvasCtx.workingHeight;
  }

  const modelSpec = resolveOutpaintModelSpec(targetModel, controls);
  const requestedMode: OutpaintMode = targetModel.isNativeOutpaint
    ? "whole"
    : (input.mode ?? "auto");
  const plan = planOutpaintExecution({
    origW,
    origH,
    expansion,
    mode: requestedMode,
    modelMaxEdge: modelSpec.maxEdge,
    modelMinRatio: modelSpec.minRatio,
    modelMaxRatio: modelSpec.maxRatio,
    featherWidth: input.featherWidth,
  });
  if (plan.stages.length === 0 || plan.totalCalls === 0) {
    throw new Error("Outpaint plan has no executable stages");
  }

  // Validate ComfyUI workflow & preflight BEFORE mutating the Photoshop canvas
  // so offline/missing-node/missing-model failures never leave an expanded canvas.
  let comfyRuntime: ComfyPreparedRuntime | null = null;
  if (targetModel.isComfyUi && targetModel.editModel) {
    const workflowId = extractComfyWorkflowId(targetModel.id);
    const pkg = workflowId
      ? await resolveComfyWorkflowPackage(workflowId)
      : undefined;
    if (!pkg) {
      throw new Error(t("comfy_error_workflow_not_found"));
    }
    const connConfig = await getComfyConnectionConfig();
    if (input.isCancelled?.()) {
      throw new Error("Cancelled");
    }
    const modelOverrides = getComfyWorkflowModelOverrides(pkg.id);
    const collectedOutpaintOptions = collectModelOptions(
      targetModel.editModel,
      controls,
      true,
      true,
    );
    const preCaptureUserParams: Record<string, unknown> = {};
    for (const param of pkg.binding.params) {
      if (collectedOutpaintOptions[param.id] !== undefined) {
        preCaptureUserParams[param.id] = collectedOutpaintOptions[param.id];
      }
    }
    const preCaptureContext = !input.comfyUiGenerationBridge
      ? await resolveComfyPreCaptureContext(pkg, connConfig, {
          isCancelled: input.isCancelled,
          modelOverrides,
          userParams: preCaptureUserParams,
        })
      : { preflight: undefined, telemetry: null };
    if (input.isCancelled?.()) {
      throw new Error("Cancelled");
    }
    if (preCaptureContext.preflight && !preCaptureContext.preflight.ok) {
      throw new ComfyClientError(
        "preflight_failed",
        formatPreflightBlockMessage(preCaptureContext.preflight),
      );
    }
    const effectiveSizeConstraint = resolveEffectiveComfySizeConstraint(pkg, {
      telemetry: preCaptureContext.telemetry,
      preflightBudget: preCaptureContext.preflight?.vramBudget,
      isEditMode: true,
      selectedTier: controls.resolution,
    });
    comfyRuntime = {
      pkg,
      connConfig,
      modelOverrides,
      preflight: preCaptureContext.preflight,
      effectiveSizeConstraint,
      capabilities:
        getCachedComfyCapabilities(connConfig.baseUrl) ?? undefined,
    };
  }

  const runWithCaptureMutex = <T>(fn: () => Promise<T>): Promise<T> =>
    input.captureMutex ? input.captureMutex.runExclusive(fn) : fn();

  // 1. Expand canvas once (or close crop session) before creating the task and
  // firing `onTaskCreated` so the host can unblock the UI immediately afterward.
  if (!alreadyExpanded) {
    const expandRes = await runWithCaptureMutex(() =>
      expandCanvasForOutpaint({
        documentId: canvasCtx.documentId,
        expansion,
        isArtboard: canvasCtx.isArtboard,
        activeArtboardId: canvasCtx.activeArtboardId,
        activeArtboardRect: canvasCtx.activeArtboardRect,
      }),
    );
    expandedBounds = { ...expandRes.expandedBounds };
  } else {
    await runWithCaptureMutex(() =>
      finishOutpaintCropSession({ restoreTool: true }).catch(() => undefined),
    );
    useOutpaintStore.getState().cancelCropSession();
  }
  if (input.isCancelled?.()) {
    throw new Error("Cancelled");
  }

  const trimmedPrompt = (input.prompt ?? "").trim();
  const createdTask = useTaskStore.getState().createTask({
    documentId: canvasCtx.documentId,
    documentName: canvasCtx.documentName,
    tabType: TAB_OUTPAINT,
    attachCanvas: true,
    modelId: targetModel.id,
    prompt: trimmedPrompt || targetModel.name,
    generationOptions: {
      mode: plan.effectiveMode,
      expansion,
      totalCalls: plan.totalCalls,
      ...controls,
    },
    feather: 0,
    maskMode: "none",
    sourceArtboardId: canvasCtx.activeArtboardId,
  });
  if (!createdTask) {
    throw new Error("Unable to create outpaint task");
  }

  const taskId = createdTask.taskId;
  useTaskLiveStore.getState().setLiveState(taskId, {
    providerId: providerKey,
    targetCount: plan.totalCalls,
    completedCount: 0,
    failedCount: 0,
  });
  input.onTaskCreated?.({
    taskId,
    effectiveMode: plan.effectiveMode,
    totalCalls: plan.totalCalls,
  });
  const isCancelled = (): boolean =>
    Boolean(input.isCancelled?.() || isTaskCancellationRequested(taskId));
  const checkCancelled = () => {
    if (isCancelled()) throw new Error("Cancelled");
  };
  const reportProgress = (progress: number, stage?: string) => {
    const clamped = Math.max(0, Math.min(99, Math.round(progress)));
    useTaskStore.getState().setProgress(taskId, clamped);
    input.onProgress?.(clamped, stage);
  };

  const autoAlignmentEnabled = getAutoAlignmentEnabled();
  const colorCorrectionEnabled = getColorCorrectionEnabled();
  const regProfile = resolveRegistrationQuality("precise");

  const placedLayerIds: number[] = [];
  const allResultUrls: string[] = [];
  let completedJobsCount = 0;
  let nextSlotIndex = 0;

  try {
    checkCancelled();
    reportProgress(4, "prepare");

    const targetArtboardId = canvasCtx.isArtboard
      ? canvasCtx.activeArtboardId
      : null;
    const toDocRect = (r: OutpaintRect): SelectionBounds => ({
      left: expandedBounds.left + r.left,
      top: expandedBounds.top + r.top,
      right: expandedBounds.left + r.right,
      bottom: expandedBounds.top + r.bottom,
      width: r.width,
      height: r.height,
    });
    const refreshLiveArtboardBounds = async (): Promise<void> => {
      if (targetArtboardId == null) return;
      try {
        const liveCtx = await queryArtboardContext(canvasCtx.documentId);
        const liveAb = liveCtx.artboards.find((ab) => ab.id === targetArtboardId);
        if (
          liveAb?.bounds &&
          Math.abs(liveAb.bounds.width - expandedBounds.width) <= 2 &&
          Math.abs(liveAb.bounds.height - expandedBounds.height) <= 2
        ) {
          expandedBounds = { ...liveAb.bounds };
        }
      } catch {
        // Keep last known bounds if live metadata query is unavailable.
      }
    };
    const resolveFullDocSize = () =>
      canvasCtx.isArtboard
        ? {
            width: Math.max(canvasCtx.width, expandedBounds.right),
            height: Math.max(canvasCtx.height, expandedBounds.bottom),
          }
        : {
            width: expandedBounds.width,
            height: expandedBounds.height,
          };

    reportProgress(10, "capture");
    recordTaskTrace(taskId, "capture", {
      detail: plan.effectiveMode,
      dedupeSameStage: true,
      patch: {
        providerId: providerKey,
        inputWidth: expandedBounds.width,
        inputHeight: expandedBounds.height,
      },
    });

    const forceEnglish =
      !targetModel.isNativeOutpaint &&
      !targetModel.isComfyUi &&
      !targetModel.isExtension &&
      getManifestEntryById(targetModel.id)?.sdkModel.meta?.promptLanguage ===
        "en";
    const promptLanguage: "zh" | "en" | undefined = forceEnglish
      ? "en"
      : input.language;

    // Pre-fetch dynamic supported ratios once for cloud edit models if applicable.
    let cloudEditRatios: string[] | null = null;
    if (targetModel.editModel && !targetModel.isComfyUi) {
      const editSettings = getEffectiveModelSettings(
        targetModel.editModel,
        controls.channel,
        true,
        true,
      );
      const dynamicRatios = await targetModel.editModel
        .resolveSupportedRatios?.({
          prompt: trimmedPrompt || "outpaint",
          width: 1024,
          height: 1024,
          isEditMode: true,
          selectionImage: "https://preflight.local/outpaint.png",
          referenceImages: [],
          ...forceOpaqueBackgroundOptions(
            targetModel.editModel,
            collectModelOptions(targetModel.editModel, controls, true, true),
          ),
        })
        .catch(() => undefined);
      cloudEditRatios =
        dynamicRatios && dynamicRatios.length > 0
          ? dynamicRatios
          : Array.isArray(editSettings.supportedRatios) &&
              editSettings.supportedRatios.length > 0
            ? editSettings.supportedRatios
            : null;
    }

    // 2. Execute stages serially; within each stage, schedule concurrently then place serially.
    const totalStages = plan.stages.length;
    for (let stageIdx = 0; stageIdx < totalStages; stageIdx += 1) {
      const stageJobs = plan.stages[stageIdx];
      const stageStartPct = 10 + (stageIdx / totalStages) * 85;
      const stageSpanPct = 85 / totalStages;

      checkCancelled();
      reportProgress(stageStartPct + stageSpanPct * 0.1, "capture");
      await refreshLiveArtboardBounds();

      const preparedJobs: PreparedStripJob[] = [];

      // 2a. Capture inputs for every job in this stage from current live canvas.
      // For Stage 1 (vertical strips), Stage 0's horizontal layers are already placed
      // and composited on canvas, so Stage 1 seamlessly sees the extended sides & corners.
      for (const job of stageJobs) {
        checkCancelled();
        const docRegion = toDocRect(job.region);

        if (targetModel.isNativeOutpaint) {
          const sizing = computeFalNativeOutpaintSizing(origW, origH, expansion);
          const docValidRect = toDocRect({
            left: job.region.left + job.validOrigRect.left,
            top: job.region.top + job.validOrigRect.top,
            right: job.region.left + job.validOrigRect.right,
            bottom: job.region.top + job.validOrigRect.bottom,
            width: job.validOrigRect.width,
            height: job.validOrigRect.height,
          });
          const cleanRgba = await runWithCaptureMutex(() =>
            captureRegionRgba(canvasCtx.documentId, docValidRect, {
              width: sizing.sentWidth,
              height: sizing.sentHeight,
            }),
          );
          checkCancelled();
          const cleanRgb = rgbaToRgb(
            cleanRgba,
            sizing.sentWidth,
            sizing.sentHeight,
          );
          const imageDataUrl =
            sizing.sentWidth * sizing.sentHeight <= FAL_PNG_PIXEL_LIMIT
              ? uint8ArrayToDataUrl(
                  encodeCompressedPng(
                    cleanRgb,
                    sizing.sentWidth,
                    sizing.sentHeight,
                    3,
                    4,
                  ),
                  "image/png",
                )
              : uint8ArrayToDataUrl(
                  encodeJpeg(
                    cleanRgb,
                    sizing.sentWidth,
                    sizing.sentHeight,
                    94,
                    3,
                  ),
                  "image/jpeg",
                );

          // Construct registration reference frame with validMask=255 strictly inside original core.
          const regSize = fitToMaxEdge(
            job.region.width,
            job.region.height,
            regProfile.frameMaxEdge,
          );
          const sx = regSize.width / Math.max(1, job.region.width);
          const sy = regSize.height / Math.max(1, job.region.height);
          const scaledValidRect = makeOutpaintRect(
            job.validOrigRect.left * sx,
            job.validOrigRect.top * sy,
            job.validOrigRect.right * sx,
            job.validOrigRect.bottom * sy,
          );
          const regCanvas = new Uint8Array(regSize.width * regSize.height * 4);
          blitRgbaBilinearIntoRect(
            cleanRgba,
            sizing.sentWidth,
            sizing.sentHeight,
            regCanvas,
            regSize.width,
            regSize.height,
            scaledValidRect,
          );
          const composedForReg = composeOutpaintInputCanvas({
            regionRgba: regCanvas,
            regionW: regSize.width,
            regionH: regSize.height,
            validRectInRegion: scaledValidRect,
            padRgb: OUTPAINT_PADDING_GREEN.rgb,
          });

          preparedJobs.push({
            job,
            docRegion,
            localPlacementRect: job.region,
            docPlacementRegion: docRegion,
            registrationReference: composedForReg.registrationFrame,
            nativePayload: {
              imageDataUrl,
              sizing,
              prompt: trimmedPrompt,
            },
          });
          continue;
        }

        const editModel = targetModel.editModel!;

        // Branch B (ComfyUI): Strategy B mirror-blur fill + precise pixel comfyMask (no vivid color bleed).
        if (targetModel.isComfyUi && comfyRuntime) {
          const captureSize = computeComfyModelSize(
            { width: job.region.width, height: job.region.height },
            comfyRuntime.effectiveSizeConstraint,
          );
          const regionRgba = await runWithCaptureMutex(() =>
            captureRegionRgba(canvasCtx.documentId, docRegion, captureSize),
          );
          checkCancelled();
          const sx = captureSize.width / Math.max(1, job.region.width);
          const sy = captureSize.height / Math.max(1, job.region.height);
          const scaledValidRect = makeOutpaintRect(
            job.validOrigRect.left * sx,
            job.validOrigRect.top * sy,
            job.validOrigRect.right * sx,
            job.validOrigRect.bottom * sy,
          );
          const composed = composeOutpaintInputCanvas({
            regionRgba,
            regionW: captureSize.width,
            regionH: captureSize.height,
            validRectInRegion: scaledValidRect,
            fillMode: "mirror-blur",
          });
          const registrationReference = resizeRegistrationFrameToMaxEdge(
            composed.registrationFrame,
            regProfile.frameMaxEdge,
          );

          let effectivePrompt = buildOutpaintPrompt({
            userPrompt: trimmedPrompt,
            fillMode: "mirror-blur",
            edges: job.edges,
            isStrip: plan.effectiveMode === "strip",
            language: promptLanguage,
          });
          const referenceImages: string[] = [];

          if (job.includeFullCanvasRef && modelSpec.supportsFullCanvasRef) {
            const fullMaxEdge = editModel.maxInputImageDimension
              ? Math.min(
                  FULL_CANVAS_REF_MAX_EDGE,
                  editModel.maxInputImageDimension,
                )
              : FULL_CANVAS_REF_MAX_EDGE;
            const fullCanvasRef = await runWithCaptureMutex(() =>
              captureFullCanvasReference(
                docRegion,
                resolveFullDocSize(),
                fullMaxEdge,
                canvasCtx.documentId,
                undefined,
                canvasCtx.isArtboard ? expandedBounds : undefined,
              ),
            );
            checkCancelled();
            if (fullCanvasRef) {
              referenceImages.push(fullCanvasRef);
              effectivePrompt = appendFullCanvasContextPrompt(
                effectivePrompt,
                referenceImages.length + 1,
                {
                  forceEnglish,
                  uiLanguage: promptLanguage,
                },
              );
            }
          }

          preparedJobs.push({
            job,
            docRegion,
            localPlacementRect: job.region,
            docPlacementRegion: docRegion,
            registrationReference,
            comfyPayload: {
              sourceMedia: {
                kind: "raw",
                pixels: composed.rgba,
                width: composed.width,
                height: composed.height,
                channels: 4,
              },
              maskMedia: {
                kind: "raw",
                pixels: composed.comfyMask,
                width: composed.width,
                height: composed.height,
                channels: 1,
              },
              prompt: effectivePrompt,
              referenceImages,
              width: composed.width,
              height: composed.height,
            },
          });
          continue;
        }

        // Branch C (Cloud Edit): Superset outer bounding rect matching exact discrete R_api
        // + Strategy A 6-hue least-present vivid solid padding.
        const superset = computeSupersetOutpaintRect({
          region: job.region,
          validOrigRect: job.validOrigRect,
          supportedRatios: cloudEditRatios,
          activeEdges: job.edges,
        });
        const maxUploadEdge = Math.min(
          editModel.maxInputImageDimension ?? DEFAULT_CLOUD_UPLOAD_MAX_EDGE,
          DEFAULT_CLOUD_UPLOAD_MAX_EDGE,
        );
        const sendSize = fitToMaxEdge(
          superset.sendRect.width,
          superset.sendRect.height,
          maxUploadEdge,
        );
        const sx = sendSize.width / Math.max(1, superset.sendRect.width);
        const sy = sendSize.height / Math.max(1, superset.sendRect.height);
        const regionCaptureSize = {
          width: Math.max(1, Math.round(job.region.width * sx)),
          height: Math.max(1, Math.round(job.region.height * sy)),
        };

        const regionRgba = await runWithCaptureMutex(() =>
          captureRegionRgba(canvasCtx.documentId, docRegion, regionCaptureSize),
        );
        checkCancelled();

        const sendRgba = new Uint8Array(sendSize.width * sendSize.height * 4);
        const regionRectInSend = makeOutpaintRect(
          superset.regionOffsetInSend.x * sx,
          superset.regionOffsetInSend.y * sy,
          (superset.regionOffsetInSend.x + job.region.width) * sx,
          (superset.regionOffsetInSend.y + job.region.height) * sy,
        );
        copyRgbaIntoRect(
          regionRgba,
          regionCaptureSize.width,
          regionCaptureSize.height,
          sendRgba,
          sendSize.width,
          sendSize.height,
          regionRectInSend,
        );

        const scaledValidRectInSend = makeOutpaintRect(
          superset.validOrigRectInSend.left * sx,
          superset.validOrigRectInSend.top * sy,
          superset.validOrigRectInSend.right * sx,
          superset.validOrigRectInSend.bottom * sy,
        );

        const padColor = chooseLeastPresentVividColor(
          sendRgba,
          sendSize.width,
          sendSize.height,
          scaledValidRectInSend,
        );

        const composed = composeOutpaintInputCanvas({
          regionRgba: sendRgba,
          regionW: sendSize.width,
          regionH: sendSize.height,
          validRectInRegion: scaledValidRectInSend,
          padRgb: padColor.rgb,
          fillMode: "solid",
        });
        const registrationReference = resizeRegistrationFrameToMaxEdge(
          composed.registrationFrame,
          regProfile.frameMaxEdge,
        );

        const promptEdges = collectPaddedEdges(
          scaledValidRectInSend,
          sendSize.width,
          sendSize.height,
          job.edges,
        );
        let effectivePrompt = buildOutpaintPrompt({
          userPrompt: trimmedPrompt,
          padColor,
          fillMode: "solid",
          edges: promptEdges,
          isStrip: plan.effectiveMode === "strip",
          language: promptLanguage,
        });
        const referenceImages: string[] = [];

        if (job.includeFullCanvasRef && modelSpec.supportsFullCanvasRef) {
          const fullMaxEdge = editModel.maxInputImageDimension
            ? Math.min(FULL_CANVAS_REF_MAX_EDGE, editModel.maxInputImageDimension)
            : FULL_CANVAS_REF_MAX_EDGE;
          const fullCanvasRef = await runWithCaptureMutex(() =>
            captureFullCanvasReference(
              docRegion,
              resolveFullDocSize(),
              fullMaxEdge,
              canvasCtx.documentId,
              undefined,
              canvasCtx.isArtboard ? expandedBounds : undefined,
            ),
          );
          checkCancelled();
          if (fullCanvasRef) {
            referenceImages.push(fullCanvasRef);
            effectivePrompt = appendFullCanvasContextPrompt(
              effectivePrompt,
              referenceImages.length + 1,
              {
                forceEnglish,
                uiLanguage: promptLanguage,
              },
            );
          }
        }

        // Lossless 3-channel PNG prevents JPEG ringing/chroma bleed along vivid padding edges.
        const rgb = rgbaToRgb(composed.rgba, composed.width, composed.height);
        const pngBytes = encodeCompressedPng(
          rgb,
          composed.width,
          composed.height,
          3,
          4,
        );
        preparedJobs.push({
          job,
          docRegion,
          localPlacementRect: superset.sendRect,
          docPlacementRegion: toDocRect(superset.sendRect),
          registrationReference,
          cloudEditPayload: {
            inputDataUrl: uint8ArrayToDataUrl(pngBytes, "image/png"),
            prompt: effectivePrompt,
            referenceImages,
            padColor,
            sendWidth: superset.sendRect.width,
            sendHeight: superset.sendRect.height,
            apiRatioLabel: superset.apiRatioLabel,
          },
        });
      }

      checkCancelled();
      reportProgress(stageStartPct + stageSpanPct * 0.25, "generate");

      // 2b. Schedule all model generations in this stage through `providerConcurrencyScheduler`
      // (enforcing per-provider limits: 4 concurrent cloud / 1 serial ComfyUI, zero-cost queue cancel).
      let stageAborted = false;
      const stripIsCancelled = (): boolean => isCancelled() || stageAborted;
      const stagePromises = preparedJobs.map(async (prepared) => {
        const slotIndex = nextSlotIndex;
        nextSlotIndex += 1;
        try {
          const url = await providerConcurrencyScheduler.schedule({
            providerId: providerKey,
            taskId,
            slotIndex,
            isCancelled: stripIsCancelled,
            onStateChange: (snapshot) => {
              useTaskLiveStore.getState().setLiveState(taskId, {
                providerId: snapshot.providerId,
                activeSlots: snapshot.activeSlots,
                queuedSlots: snapshot.queuedSlots,
                ...(snapshot.queuedSlots > 0
                  ? {
                      phase: "queued" as const,
                      queuePosition: snapshot.queuePosition,
                    }
                  : !targetModel.isComfyUi
                    ? { queuePosition: undefined }
                    : {}),
              });
            },
            run: async () => {
              if (stripIsCancelled()) throw new Error("Cancelled");
              const jobRequestId = `${taskId}:${prepared.job.id}`;

              if (targetModel.isNativeOutpaint && prepared.nativePayload) {
                const { imageDataUrl, sizing, prompt } = prepared.nativePayload;
                const payload = falImageAppsV2Outpaint.createPayload({
                  image: imageDataUrl,
                  expandLeft: sizing.expandLeft,
                  expandRight: sizing.expandRight,
                  expandTop: sizing.expandTop,
                  expandBottom: sizing.expandBottom,
                  zoomOutPercentage: 0,
                  ...(prompt ? { prompt } : {}),
                });
                const urls = await sdkBridge.generate({
                  legacyModelId: FAL_OUTPAINT_MODEL_ID,
                  payload,
                  requestId: jobRequestId,
                  isCancelled: stripIsCancelled,
                });
                if (!urls || urls.length === 0) {
                  throw new Error(t("error_no_images"));
                }
                return urls[0];
              }

              if (targetModel.isComfyUi && comfyRuntime && prepared.comfyPayload) {
                const editModel = targetModel.editModel!;
                const {
                  sourceMedia,
                  maskMedia,
                  prompt,
                  referenceImages,
                  width,
                  height,
                } = prepared.comfyPayload;
                const payload = editModel.createPayload({
                  prompt,
                  width,
                  height,
                  selectionImage: null,
                  referenceImages,
                  isEditMode: true,
                  watermark: false,
                  ...collectModelOptions(editModel, controls, true, true),
                });
                const executed = await comfyBridge.execute({
                  workflow: comfyRuntime.pkg,
                  payload,
                  requestId: jobRequestId,
                  config: comfyRuntime.connConfig,
                  sourceMedia,
                  maskMedia,
                  modelOverrides: comfyRuntime.modelOverrides,
                  preflight: comfyRuntime.preflight,
                  runPreflight: !comfyRuntime.preflight,
                  capabilities: comfyRuntime.capabilities,
                  isCancelled: stripIsCancelled,
                  onLiveUpdate: (liveState) => {
                    useTaskLiveStore.getState().setLiveState(taskId, liveState);
                  },
                });
                if (!executed.resultUrls || executed.resultUrls.length === 0) {
                  throw new Error(t("error_no_images"));
                }
                return executed.resultUrls[0];
              }

              if (prepared.cloudEditPayload && targetModel.editModel) {
                const editModel = targetModel.editModel;
                const settings = getEffectiveModelSettings(
                  editModel,
                  controls.channel,
                  true,
                  true,
                );
                let reqW = prepared.cloudEditPayload.sendWidth;
                let reqH = prepared.cloudEditPayload.sendHeight;
                if (settings.capabilities.auto_size && controls.autoSizeMode) {
                  const autoDims = calculateAutoSizeDimensions(
                    reqW,
                    reqH,
                    controls.autoSizeMode,
                  );
                  reqW = autoDims.width;
                  reqH = autoDims.height;
                }
                const adapted = adaptSizeForApi(reqW, reqH);
                const resolvedAspectRatio =
                  prepared.cloudEditPayload.apiRatioLabel ?? undefined;

                const standardOptions: GenerateOptions = {
                  prompt: prepared.cloudEditPayload.prompt,
                  width: adapted.width,
                  height: adapted.height,
                  selectionImage: prepared.cloudEditPayload.inputDataUrl,
                  referenceImages: prepared.cloudEditPayload.referenceImages,
                  isEditMode: true,
                  quantity: 1,
                  quantityPrefix: "",
                  watermark: false,
                };
                const opaqueOptions = forceOpaqueBackgroundOptions(
                  editModel,
                  collectModelOptions(editModel, controls, true, true),
                );
                const payload = editModel.createPayload({
                  ...standardOptions,
                  ...opaqueOptions,
                  ...(resolvedAspectRatio ? { resolvedAspectRatio } : {}),
                });
                let urls: string[];
                if (targetModel.isExtension) {
                  assertExtensionModelEnabled(editModel.id);
                  urls = await executeExtensionImageGeneration(
                    editModel.id,
                    {
                      ...payload,
                      _extTask: targetModel.extTask ?? "outpaint",
                    },
                    {
                      requestId: jobRequestId,
                      isCancelled: stripIsCancelled,
                    },
                  );
                } else {
                  urls = await sdkBridge.generate({
                    legacyModelId: editModel.id,
                    payload,
                    requestId: jobRequestId,
                    isCancelled: stripIsCancelled,
                  });
                }
                if (!urls || urls.length === 0) {
                  throw new Error(t("error_no_images"));
                }
                return urls[0];
              }

              throw new Error("Unsupported outpaint execution branch");
            },
          });
          completedJobsCount += 1;
          useTaskLiveStore.getState().setLiveState(taskId, {
            completedCount: completedJobsCount,
          });
          return url;
        } catch (stripError) {
          stageAborted = true;
          providerConcurrencyScheduler.cancelTask(taskId);
          throw stripError;
        }
      });

      let generatedUrls: string[];
      try {
        generatedUrls = await Promise.all(stagePromises);
      } catch (stageError) {
        stageAborted = true;
        providerConcurrencyScheduler.cancelTask(taskId);
        let settleTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled(stagePromises),
            new Promise<void>((resolve) => {
              settleTimer = setTimeout(resolve, 6_000);
            }),
          ]);
        } finally {
          if (settleTimer !== undefined) clearTimeout(settleTimer);
        }
        throw stageError;
      }

      checkCancelled();
      reportProgress(stageStartPct + stageSpanPct * 0.72, "place");
      const stagePlaceStart = Date.now();
      const placeAction = `outpaint_stage_${stageIdx}`;
      recordTaskTrace(taskId, "place", {
        detail: `${placeAction}:start`,
        meta: { strips: preparedJobs.length },
      });

      // 2c. Place all strip results of this stage serially into Photoshop.
      try {
        for (let i = 0; i < preparedJobs.length; i += 1) {
          checkCancelled();
          await refreshLiveArtboardBounds();
          const prepared = preparedJobs[i];
          const imageUrl = generatedUrls[i];
          const liveDocRegion = toDocRect(prepared.job.region);
          const liveDocPlacementRegion = toDocRect(prepared.localPlacementRect);
          const layerId = await placeOutpaintStripResult({
            documentId: canvasCtx.documentId,
            imageUrl,
            job: prepared.job,
            docRegion: liveDocRegion,
            docPlacementRegion: liveDocPlacementRegion,
            registrationReference: prepared.registrationReference,
            layerName: buildStripLayerName(
              targetModel.name,
              prepared.job,
              plan.effectiveMode,
            ),
            targetArtboardId,
            autoAlignmentEnabled,
            colorCorrectionEnabled,
            isCancelled,
          });
          placedLayerIds.push(layerId);
          allResultUrls.push(imageUrl);
          const placedFrac = (i + 1) / preparedJobs.length;
          reportProgress(
            stageStartPct + stageSpanPct * (0.72 + 0.28 * placedFrac),
            "place",
          );
        }
        recordTaskTrace(taskId, "place", {
          detail: `${placeAction}:ok`,
          durationMs: Math.max(0, Date.now() - stagePlaceStart),
          meta: { strips: preparedJobs.length },
          patch: {
            lastPlacementStatus: "succeeded",
            lastPlacementAction: placeAction,
            lastPlacementAt: Date.now(),
          },
        });
      } catch (placeError) {
        if (
          isCancelled() ||
          (placeError instanceof Error && placeError.message === "Cancelled")
        ) {
          recordTaskTrace(taskId, "place", {
            detail: `${placeAction}:cancelled`,
            durationMs: Math.max(0, Date.now() - stagePlaceStart),
          });
        } else {
          recordTaskTrace(
            taskId,
            "place",
            buildPlacementFailureTraceOptions(
              placeAction,
              placeError,
              Date.now() - stagePlaceStart,
            ),
          );
        }
        throw placeError;
      }
    }

    const currentTask = useTaskStore.getState().tasks[taskId];
    if (isCancelled() || currentTask?.status !== TASK_STATUS_RUNNING) {
      useTaskStore.getState().cancelTask(taskId);
      return {
        taskId,
        status: "cancelled",
        plan,
        placedLayerIds,
        resultUrls: allResultUrls,
      };
    }

    useTaskStore
      .getState()
      .completeTask(taskId, allResultUrls, expandedBounds, null);
    useTaskStore.getState().updatePlacement(taskId, {
      layerId: placedLayerIds[placedLayerIds.length - 1] ?? null,
      selectedUrl: allResultUrls[allResultUrls.length - 1] ?? null,
      clearPendingPlacement: true,
    });

    return {
      taskId,
      status: "completed",
      plan,
      placedLayerIds,
      resultUrls: allResultUrls,
    };
  } catch (error) {
    providerConcurrencyScheduler.cancelTask(taskId);
    if (
      isCancelled() ||
      (error instanceof Error && error.message === "Cancelled") ||
      (error instanceof ComfyClientError && error.code === "cancelled")
    ) {
      useTaskStore.getState().cancelTask(taskId);
      return {
        taskId,
        status: "cancelled",
        plan,
        placedLayerIds,
        resultUrls: allResultUrls,
      };
    }
    const errorMessage = error instanceof Error ? error.message : String(error);
    useTaskStore.getState().failTask(taskId, errorMessage, error);
    throw error;
  } finally {
    providerConcurrencyScheduler.cancelTask(taskId);
    useTaskLiveStore.getState().clearLiveState(taskId);
    releaseTaskCancellationRequest(taskId);
  }
}
