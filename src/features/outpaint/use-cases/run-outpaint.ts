import { AiRuntimeError } from "@henjicc/ai-sdk/runtime";
import {
  OUTPAINT_DEFAULT_MAX_RATIO,
  OUTPAINT_DEFAULT_MIN_RATIO,
  OUTPAINT_DEFAULT_MODEL_MAX_EDGE,
  OUTPAINT_PADDING_GREEN,
  buildInwardFeatheredOutpaintMask,
  buildOutpaintPrompt,
  chooseAdaptivePaddingColor,
  composeOutpaintInputCanvas,
  makeOutpaintRect,
  planOutpaintExecution,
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
import { chooseFitModeForMedia } from "../../../core/media/image-inspection";
import {
  decodeImageToRgba,
  renderSourceToReferenceFrame,
} from "../../../core/media/in-memory-frame";
import {
  fitPhotometricModel,
  registerImages,
  resizeRegistrationFrameToMaxEdge,
  resolveRegistrationQuality,
  type PhotometricModel,
  type RegistrationFrame,
  type RegistrationResult,
  type SimilarityTransform,
} from "../../../core/registration";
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
  extractComfyWorkflowId,
  getCachedComfyCapabilities,
  getComfyConnectionConfig,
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
import { recordDiagnostic } from "../../../infrastructure/diagnostics/ring-buffer";
import {
  getAutoAlignmentEnabled,
  getColorCorrectionEnabled,
  isProviderEnabled,
} from "../../../infrastructure/storage";
import {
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
import { computeComfyModelSize } from "../../../photoshop/queries/comfy-capture";
import { captureFullCanvasReference } from "../../../photoshop/queries/full-canvas-reference";
import {
  readCompositePixelsResilient,
  restoreRgbToWhiteCanvas,
  type RawImagingPixelRead,
} from "../../../photoshop/queries/imaging-capture";
import type { SelectionBounds } from "../../../photoshop/queries/selection";
import { adaptSizeForApi } from "../../../shared/utils";
import { encodeJpeg } from "../../../shared/utils/jpeg-encoder";
import {
  calculateAutoSizeDimensions,
  findClosestRatio,
  parseRatio,
} from "../../../shared/utils/size";
import { useOutpaintStore } from "../../../store/outpaint-store";
import { useTaskLiveStore } from "../../../store/task-live-store";
import {
  TAB_OUTPAINT,
  TASK_STATUS_RUNNING,
  isTaskCancellationRequested,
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
  onTaskCreated?: (taskId: string) => void;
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
      nativeModel,
    };
  }

  const editModel =
    ModelManager.getModel(modelId) ??
    ModelManager.getAllModels().find((m) => m.id === modelId);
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

function extractRgbaSubRect(
  rgba: Uint8Array,
  width: number,
  height: number,
  rect: OutpaintRect,
): { data: Uint8Array; width: number; height: number } {
  const left = Math.max(0, Math.min(width, Math.round(rect.left)));
  const top = Math.max(0, Math.min(height, Math.round(rect.top)));
  const right = Math.max(left, Math.min(width, Math.round(rect.right)));
  const bottom = Math.max(top, Math.min(height, Math.round(rect.bottom)));
  const outW = right - left;
  const outH = bottom - top;
  if (outW <= 0 || outH <= 0) {
    return { data: new Uint8Array(0), width: 0, height: 0 };
  }
  const out = new Uint8Array(outW * outH * 4);
  for (let y = 0; y < outH; y += 1) {
    const srcStart = ((top + y) * width + left) * 4;
    out.set(rgba.subarray(srcStart, srcStart + outW * 4), y * outW * 4);
  }
  return { data: out, width: outW, height: outH };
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

async function placeOutpaintStripResult(options: {
  documentId: number;
  imageUrl: string;
  job: OutpaintStripJob;
  docRegion: SelectionBounds;
  registrationReference: RegistrationFrame;
  layerName: string;
  autoAlignmentEnabled: boolean;
  colorCorrectionEnabled: boolean;
  isCancelled: () => boolean;
}): Promise<number> {
  const {
    documentId,
    imageUrl,
    job,
    docRegion,
    registrationReference,
    layerName,
    autoAlignmentEnabled,
    colorCorrectionEnabled,
    isCancelled,
  } = options;

  let registrationResult: RegistrationResult | null = null;
  let photometricModel: PhotometricModel | null = null;
  let modalExecutionContext: unknown;

  const placedLayerId = await placeImageToSelection(
    imageUrl,
    docRegion,
    layerName,
    0,
    documentId,
    "none",
    null,
    false,
    async (layerId: number) => {
      if (isCancelled()) throw new Error("Cancelled");

      if (autoAlignmentEnabled && registrationResult?.success) {
        await transformLayerByRegistration(
          layerId,
          registrationResult.transform,
          registrationReference,
          docRegion,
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
      const inwardMask = buildInwardFeatheredOutpaintMask({
        width: maskSize.width,
        height: maskSize.height,
        validRect: scaledValidForMask,
        featherPx: scaledFeatherPx,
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
      isCancelled,
      onModalEntered: (ctx: PlacedLayerModalContext) => {
        modalExecutionContext = ctx.executionContext;
        // Outpaint writes its own inward-feathered mask; no selection needs clearing.
        ctx.markSelectionCleared();
      },
      prepareBeforeModal: async ({ bytes, media, documentBounds }) => {
        if (isCancelled()) throw new Error("Cancelled");
        if (!autoAlignmentEnabled && !colorCorrectionEnabled) return;
        if (media.isVector || !documentBounds) return;

        const maxDecodeEdge = Math.max(
          registrationReference.width,
          registrationReference.height,
          1024,
        );
        const decoded = await decodeImageToRgba(bytes, media.mimeType, {
          maxEdge: maxDecodeEdge,
        });
        if (!decoded) return;

        const fitMode = chooseFitModeForMedia(media, docRegion);
        const movingFrame = renderSourceToReferenceFrame(
          {
            width: decoded.width,
            height: decoded.height,
            rgba: decoded.rgba,
            sourceWidth: decoded.sourceWidth ?? media.width,
            sourceHeight: decoded.sourceHeight ?? media.height,
          },
          docRegion,
          documentBounds,
          {
            width: registrationReference.width,
            height: registrationReference.height,
          },
          fitMode,
        );
        if (!movingFrame) return;

        // Strictly Layer 1 Global Registration on validMask only:
        // 4x4 Bezier Warp, dense optical flow, change-aware refinement, and
        // auto-mask are intentionally bypassed so anchor-free expanded regions
        // are never distorted by polynomial extrapolation.
        if (autoAlignmentEnabled) {
          const regProfile = resolveRegistrationQuality("precise");
          registrationResult = registerImages(
            registrationReference,
            movingFrame,
            {
              computePhotometric: false,
              useValidMaskCoverage: true,
              featureMaxEdge: regProfile.featureMaxEdge,
              maxKeypoints: regProfile.maxKeypoints,
              ransacIterations: regProfile.ransacIterations,
              enableAnisotropicRefinement:
                regProfile.enableAnisotropicRefinement,
              refinementSchedule: regProfile.refinementSchedule,
              forceApplyResult: false,
            },
          );
          recordDiagnostic("align", "outpaint_global", {
            jobId: job.id,
            success: registrationResult.success,
            model: registrationResult.model,
            inliers: registrationResult.diagnostics.inliers,
            coverage: Number(registrationResult.diagnostics.coverage.toFixed(3)),
            reason: registrationResult.diagnostics.reason,
          });
        }

        // Strictly Stage 1+2 Global Photometric (Curves + optional 3x3 Channel
        // Mixer) fitted purely on validMask; no spatial color field extrapolation.
        if (colorCorrectionEnabled) {
          const alignedTransform = registrationResult?.success
            ? registrationResult.transform
            : IDENTITY_TRANSFORM;
          photometricModel = fitPhotometricModel(
            registrationReference,
            movingFrame,
            alignedTransform,
            "auto",
          );
          recordDiagnostic("color", "outpaint_global", {
            jobId: job.id,
            accepted: Boolean(photometricModel?.accepted),
            kind: photometricModel?.kind,
            reason: photometricModel?.rejectionReason,
          });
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

  if (!isProviderEnabled(providerKey)) {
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
  } else if (!targetModel.isComfyUi) {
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

  // Pre-validate ComfyUI workflow package locally before creating a task, while
  // deferring network preflight/telemetry until after the cancellable task probe exists.
  let pendingComfySetup: {
    pkg: HenjiWorkflowPackage;
    connConfig: ComfyConnectionConfig;
    modelOverrides?: Record<string, string>;
  } | null = null;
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
    pendingComfySetup = { pkg, connConfig, modelOverrides };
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
  input.onTaskCreated?.(taskId);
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
  let comfyRuntime: ComfyPreparedRuntime | null = null;

  try {
    checkCancelled();
    reportProgress(4, "prepare");

    if (pendingComfySetup) {
      const { pkg, connConfig, modelOverrides } = pendingComfySetup;
      const preCaptureContext = !input.comfyUiGenerationBridge
        ? await resolveComfyPreCaptureContext(pkg, connConfig, {
            isCancelled,
            modelOverrides,
          })
        : { preflight: undefined, telemetry: null };
      checkCancelled();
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

    // 1. Expand canvas once if using preset/manual mode; skip when already expanded by Crop Tool.
    if (!alreadyExpanded) {
      const expandRes = await expandCanvasForOutpaint({
        documentId: canvasCtx.documentId,
        expansion,
        isArtboard: canvasCtx.isArtboard,
        activeArtboardId: canvasCtx.activeArtboardId,
        activeArtboardRect: canvasCtx.activeArtboardRect,
      });
      expandedBounds = { ...expandRes.expandedBounds };
    } else {
      await finishOutpaintCropSession({ restoreTool: true }).catch(
        () => undefined,
      );
      useOutpaintStore.getState().cancelCropSession();
    }

    const docOriginX = expandedBounds.left;
    const docOriginY = expandedBounds.top;
    const toDocRect = (r: OutpaintRect): SelectionBounds => ({
      left: docOriginX + r.left,
      top: docOriginY + r.top,
      right: docOriginX + r.right,
      bottom: docOriginY + r.bottom,
      width: r.width,
      height: r.height,
    });
    const fullDocSize = canvasCtx.isArtboard
      ? {
          width: Math.max(canvasCtx.width, expandedBounds.right),
          height: Math.max(canvasCtx.height, expandedBounds.bottom),
        }
      : {
          width: expandedBounds.width,
          height: expandedBounds.height,
        };

    reportProgress(10, "capture");

    const forceEnglish =
      !targetModel.isNativeOutpaint &&
      !targetModel.isComfyUi &&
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
          ...collectModelOptions(targetModel.editModel, controls, true, true),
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

    // 2. Execute stages serially; within each stage, generate concurrently then place serially.
    const totalStages = plan.stages.length;
    for (let stageIdx = 0; stageIdx < totalStages; stageIdx += 1) {
      const stageJobs = plan.stages[stageIdx];
      const stageStartPct = 10 + (stageIdx / totalStages) * 85;
      const stageSpanPct = 85 / totalStages;

      checkCancelled();
      reportProgress(stageStartPct + stageSpanPct * 0.1, "capture");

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
          const cleanRgba = await captureRegionRgba(
            canvasCtx.documentId,
            docValidRect,
            { width: sizing.sentWidth, height: sizing.sentHeight },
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
            registrationReference: composedForReg.registrationFrame,
            nativePayload: {
              imageDataUrl,
              sizing,
              prompt: trimmedPrompt,
            },
          });
          continue;
        }

        // Branch B (ComfyUI) and Branch C (Cloud Edit) share region capture + adaptive padding.
        const editModel = targetModel.editModel!;
        const captureSize =
          targetModel.isComfyUi && comfyRuntime
            ? computeComfyModelSize(
                { width: job.region.width, height: job.region.height },
                comfyRuntime.effectiveSizeConstraint,
              )
            : fitToMaxEdge(
                job.region.width,
                job.region.height,
                Math.min(
                  editModel.maxInputImageDimension ??
                    DEFAULT_CLOUD_UPLOAD_MAX_EDGE,
                  DEFAULT_CLOUD_UPLOAD_MAX_EDGE,
                ),
              );

        const regionRgba = await captureRegionRgba(
          canvasCtx.documentId,
          docRegion,
          captureSize,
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

        // Scan the real border of validOrigRect (not transparent margins) to pick green vs magenta.
        const validCrop = extractRgbaSubRect(
          regionRgba,
          captureSize.width,
          captureSize.height,
          scaledValidRect,
        );
        const padColor = chooseAdaptivePaddingColor(
          validCrop.data,
          validCrop.width,
          validCrop.height,
        );

        const composed = composeOutpaintInputCanvas({
          regionRgba,
          regionW: captureSize.width,
          regionH: captureSize.height,
          validRectInRegion: scaledValidRect,
          padRgb: padColor.rgb,
        });
        const registrationReference = resizeRegistrationFrameToMaxEdge(
          composed.registrationFrame,
          regProfile.frameMaxEdge,
        );

        let effectivePrompt = buildOutpaintPrompt({
          userPrompt: trimmedPrompt,
          padColor,
          edges: job.edges,
          isStrip: plan.effectiveMode === "strip",
          language: promptLanguage,
        });
        const referenceImages: string[] = [];

        if (job.includeFullCanvasRef && modelSpec.supportsFullCanvasRef) {
          const fullMaxEdge = editModel.maxInputImageDimension
            ? Math.min(FULL_CANVAS_REF_MAX_EDGE, editModel.maxInputImageDimension)
            : FULL_CANVAS_REF_MAX_EDGE;
          const fullCanvasRef = await captureFullCanvasReference(
            docRegion,
            fullDocSize,
            fullMaxEdge,
            canvasCtx.documentId,
            undefined,
            canvasCtx.isArtboard ? expandedBounds : undefined,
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

        if (targetModel.isComfyUi) {
          preparedJobs.push({
            job,
            docRegion,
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
        } else {
          // Lossless 3-channel PNG prevents JPEG ringing/chroma bleed along bright padding edges.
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
            registrationReference,
            cloudEditPayload: {
              inputDataUrl: uint8ArrayToDataUrl(pngBytes, "image/png"),
              prompt: effectivePrompt,
              referenceImages,
              padColor,
            },
          });
        }
      }

      checkCancelled();
      reportProgress(stageStartPct + stageSpanPct * 0.25, "generate");

      // 2b. Run all model generations in this stage concurrently.
      // When any sibling strip fails, flip `stageAborted` immediately so remaining
      // strips cancel their in-flight ComfyUI / cloud requests instead of running as zombies.
      let stageAborted = false;
      const stripIsCancelled = (): boolean => isCancelled() || stageAborted;
      const stagePromises = preparedJobs.map(async (prepared) => {
        try {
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
            const { sourceMedia, maskMedia, prompt, referenceImages, width, height } =
              prepared.comfyPayload;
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
            let reqW = Math.max(
              8,
              Math.round(prepared.job.region.width / 8) * 8,
            );
            let reqH = Math.max(
              8,
              Math.round(prepared.job.region.height / 8) * 8,
            );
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
            const resolvedAspectRatio = cloudEditRatios
              ? findClosestRatio(
                  Math.max(1, prepared.job.region.width),
                  Math.max(1, prepared.job.region.height),
                  cloudEditRatios,
                )?.ratioStr
              : undefined;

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
            const payload = editModel.createPayload({
              ...standardOptions,
              ...collectModelOptions(editModel, controls, true, true),
              ...(resolvedAspectRatio ? { resolvedAspectRatio } : {}),
            });
            const urls = await sdkBridge.generate({
              legacyModelId: editModel.id,
              payload,
              requestId: jobRequestId,
              isCancelled: stripIsCancelled,
            });
            if (!urls || urls.length === 0) {
              throw new Error(t("error_no_images"));
            }
            return urls[0];
          }

          throw new Error("Unsupported outpaint execution branch");
        } catch (stripError) {
          stageAborted = true;
          throw stripError;
        }
      });

      let generatedUrls: string[];
      try {
        generatedUrls = await Promise.all(stagePromises);
      } catch (stageError) {
        stageAborted = true;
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

      // 2c. Place all strip results of this stage serially into Photoshop.
      for (let i = 0; i < preparedJobs.length; i += 1) {
        checkCancelled();
        const prepared = preparedJobs[i];
        const imageUrl = generatedUrls[i];
        const layerId = await placeOutpaintStripResult({
          documentId: canvasCtx.documentId,
          imageUrl,
          job: prepared.job,
          docRegion: prepared.docRegion,
          registrationReference: prepared.registrationReference,
          layerName: buildStripLayerName(
            targetModel.name,
            prepared.job,
            plan.effectiveMode,
          ),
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
    useTaskStore.getState().failTask(taskId, errorMessage);
    throw error;
  } finally {
    releaseTaskCancellationRequest(taskId);
  }
}
