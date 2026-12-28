import {
  chooseFitModeForMedia,
  type InspectedImageMedia,
} from "../../core/media/image-inspection";
import {
  clampRegionToDocument,
  computePlacedRect,
  decodeImageToRgba,
  isInProcessImageDecoderAvailable,
  renderSourceToReferenceFrame,
  type InMemoryFitMode,
} from "../../core/media/in-memory-frame";
import {
  applyOpticalFlowAndSpatialHarmonizationMapped,
  estimateDenseOpticalFlow,
  estimateLocalDeformation,
  fitPhotometricModel,
  fitSpatialColorField,
  localDeformationStructuralScore,
  prepareSmoothedFrame,
  registerImages,
  scaleLocalDeformation,
  transformComponents,
  warpFrameByLocalDeformation,
  type DenseOpticalFlowField,
  type LocalDeformationResult,
  type PhotometricModel,
  type PreparedSmoothedFramePair,
  type RegistrationFrame,
  type RegistrationOptions,
  type RegistrationResult,
  type SimilarityTransform,
  type SourceToFieldAffine,
  type SpatialColorField,
} from "../../core/registration";
import type { resolveRegistrationQuality } from "../../core/registration";
import type { SelectionBounds } from "../../photoshop/queries/selection";
import { encodeCompressedPng } from "../../infrastructure/comfyui/png-encoder";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import {
  getOrAnalyzeAlignedFrame,
  tryBuildStructuralImage,
  warpFrameByOpticalFlowInMemory,
  type AlignmentStageTiming,
  type FrameAnalysisCacheRef,
} from "./local-deformation-alignment";
import {
  computeSelectiveCompositeMask,
  evaluateSelectiveCompositeMask,
  refineRegistrationUsingUnchangedRegions,
  type SelectiveCompositeResult,
} from "./selective-composite";

const IDENTITY_TRANSFORM: SimilarityTransform = { a: 1, b: 0, tx: 0, ty: 0 };
const CHANGE_AWARE_REFINEMENT_THRESHOLD = 0.01;
const PASS2_SKIP_MIN_CONFIDENCE = 0.94;
const PASS2_SKIP_MIN_INLIER_RATIO = 0.7;
const PASS2_SKIP_MAX_CHANGED_FRACTION = 0.2;
const ANALYSIS_SHARED_MAX_EDGE = 512;
const MAX_PREBAKE_PIXELS = 16_000_000;
const MIN_UNCHANGED_FRACTION = 0.3;
const EARLY_EXIT_STRUCTURAL_SCORE = 0.97;
const MAX_LOCAL_DOCUMENT_DISPLACEMENT = 14;
const MAX_OPTICAL_FLOW_DOCUMENT_DISPLACEMENT = 12;
const MIN_LOCAL_ACTUAL_SCORE_GAIN = 0.0005;
const BASELINE_ROLLBACK_TOLERANCE = 0.002;
const WARP_TRIAL_SCALES = [1, 0.5, -0.5] as const;

const yieldToUi = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

export interface PrePlacementTiming {
  decodeMs: number;
  renderMs: number;
  globalMs: number;
  changeMaskMs: number;
  localDeformMs: number;
  rollbackMs: number;
  opticalFlowMs: number;
  photometricMs: number;
  spatialMs: number;
  autoMaskMs: number;
  bakeMs: number;
  precomputeTotalMs: number;
}

export interface PrePlacementPipelineInput {
  imageBytes: Uint8Array;
  media: InspectedImageMedia;
  documentMode?: unknown;
  documentBounds: { width: number; height: number } | null;
  targetRegion: SelectionBounds;
  registrationReference: RegistrationFrame;
  autoAlignmentEnabled: boolean;
  colorCorrectionEnabled: boolean;
  automaticMaskEnabled?: boolean;
  featherRadius: number;
  registrationProfile: ReturnType<typeof resolveRegistrationQuality>;
  isCancelled?: () => boolean;
}

export interface InMemoryPrePlacementPlan {
  mode: "in_memory";
  registrationResult: RegistrationResult | null;
  applyGlobalTransform: boolean;
  localDeformation: LocalDeformationResult | null;
  localDeformationScale: number | null;
  opticalFlowField: DenseOpticalFlowField | null;
  photometric: PhotometricModel | null;
  spatialField: SpatialColorField | null;
  colorSkipReason: string | null;
  colorMode: string;
  selectiveComposite: SelectiveCompositeResult | null;
  preBakedSmartObject: boolean;
  /** True when `localDeformation` was fused into `overrideBytes` during pre-bake
   * so Photoshop does not need to apply a separate `customEnvelopeWarp`. */
  localDeformationPreBaked?: boolean;
  overrideBytes?: Uint8Array;
  overrideExtension?: string;
  timing: PrePlacementTiming;
}

export interface PsFallbackPrePlacementPlan {
  mode: "ps_fallback";
  fallbackReason: string;
  timing: PrePlacementTiming;
}

export type PrePlacementPlan =
  | InMemoryPrePlacementPlan
  | PsFallbackPrePlacementPlan;

function emptyTiming(): PrePlacementTiming {
  return {
    decodeMs: 0,
    renderMs: 0,
    globalMs: 0,
    changeMaskMs: 0,
    localDeformMs: 0,
    rollbackMs: 0,
    opticalFlowMs: 0,
    photometricMs: 0,
    spatialMs: 0,
    autoMaskMs: 0,
    bakeMs: 0,
    precomputeTotalMs: 0,
  };
}

function rounded(value: number | undefined, digits = 4): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Number(value.toFixed(digits));
}

/**
 * Only RGB documents qualify for the in-memory pipeline. CMYK, Lab, Grayscale,
 * Duotone, Indexed, and unknown/missing document modes fall back to Photoshop's
 * native ACE color engine and Imaging API sampling path.
 */
export function isRgbDocumentMode(mode: unknown): boolean {
  if (typeof mode === "string") {
    const normalized = mode.trim().toLowerCase();
    return (
      normalized === "rgbcolormode" ||
      normalized === "rgbcolor" ||
      normalized === "rgb"
    );
  }
  if (mode && typeof mode === "object" && "_value" in mode) {
    return isRgbDocumentMode((mode as { _value?: unknown })._value);
  }
  return false;
}

function combineEvaluationMask(
  frame: RegistrationFrame,
  reference: RegistrationFrame,
): RegistrationFrame {
  if (!reference.validMask) return frame;
  const validMask = new Uint8Array(reference.validMask.length);
  for (let index = 0; index < validMask.length; index++) {
    if (
      reference.validMask[index] &&
      (!frame.validMask || frame.validMask[index])
    ) {
      validMask[index] = 255;
    }
  }
  return { ...frame, validMask };
}

function applyMaskToFrame(
  frame: RegistrationFrame,
  validMask?: Uint8Array,
): RegistrationFrame {
  if (!validMask) return frame;
  const combined = new Uint8Array(validMask.length);
  for (let i = 0; i < combined.length; i++) {
    if (validMask[i] && (!frame.validMask || frame.validMask[i])) {
      combined[i] = 255;
    }
  }
  return { ...frame, validMask: combined };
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

/**
 * Resample a `RegistrationFrame` in memory by a global `SimilarityTransform`
 * (moving -> reference) via inverse-mapping bilinear interpolation, matching
 * `inverseTransformPoint` in `src/core/registration/transform.ts`.
 */
export function warpFrameByGlobalTransform(
  frame: RegistrationFrame,
  transform: SimilarityTransform,
): RegistrationFrame {
  const { width, height, components, data, validMask } = frame;
  const { a, b, c, d } = transformComponents(transform);
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-8 || width <= 0 || height <= 0) {
    return frame;
  }
  if (
    a === 1 &&
    b === 0 &&
    c === 0 &&
    d === 1 &&
    transform.tx === 0 &&
    transform.ty === 0
  ) {
    return frame;
  }

  const invDet = 1 / det;
  const ia = d * invDet;
  const ic = -c * invDet;
  const ib = -b * invDet;
  const id = a * invDet;
  const tx = transform.tx;
  const ty = transform.ty;
  const maxX = width - 1;
  const maxY = height - 1;

  const out = new Uint8Array(data.length);
  const outMask = new Uint8Array(width * height);

  if (ib === 0 && ic === 0 && ia > 0) {
    // Axis-aligned fast path (standard rotation=0): precompute X lookup tables once
    // and hoist Y interpolation coordinates outside the inner X loop.
    const x0Arr = new Int32Array(width);
    const x1Arr = new Int32Array(width);
    const fxArr = new Float32Array(width);
    const xInArr = new Uint8Array(width);
    const baseSx = -ia * tx;
    for (let x = 0; x < width; x += 1) {
      const sx = ia * x + baseSx;
      if (sx >= 0 && sx <= maxX) {
        const x0 = Math.floor(sx);
        x0Arr[x] = x0;
        x1Arr[x] = x0 < maxX ? x0 + 1 : maxX;
        fxArr[x] = sx - x0;
        xInArr[x] = 1;
      }
    }
    for (let y = 0; y < height; y += 1) {
      const sy = id * (y - ty);
      if (sy < 0 || sy > maxY) continue;
      const y0 = Math.floor(sy);
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const fy = sy - y0;
      const invFy = 1 - fy;
      const srcRow0 = y0 * width;
      const srcRow1 = y1 * width;
      const rowIdx = y * width;

      for (let x = 0; x < width; x += 1) {
        if (!xInArr[x]) continue;
        const x0 = x0Arr[x];
        const x1 = x1Arr[x];
        const p00 = srcRow0 + x0;
        const p10 = srcRow0 + x1;
        const p01 = srcRow1 + x0;
        const p11 = srcRow1 + x1;
        if (
          validMask &&
          (!validMask[p00] || !validMask[p10] || !validMask[p01] || !validMask[p11])
        ) {
          continue;
        }
        const fx = fxArr[x];
        const invFx = 1 - fx;
        const w00 = invFx * invFy;
        const w10 = fx * invFy;
        const w01 = invFx * fy;
        const w11 = fx * fy;
        const idx = rowIdx + x;
        const dstOff = idx * components;
        const o00 = p00 * components;
        const o10 = p10 * components;
        const o01 = p01 * components;
        const o11 = p11 * components;
        if (components === 4) {
          out[dstOff] =
            (data[o00] * w00 +
              data[o10] * w10 +
              data[o01] * w01 +
              data[o11] * w11 +
              0.5) |
            0;
          out[dstOff + 1] =
            (data[o00 + 1] * w00 +
              data[o10 + 1] * w10 +
              data[o01 + 1] * w01 +
              data[o11 + 1] * w11 +
              0.5) |
            0;
          out[dstOff + 2] =
            (data[o00 + 2] * w00 +
              data[o10 + 2] * w10 +
              data[o01 + 2] * w01 +
              data[o11 + 2] * w11 +
              0.5) |
            0;
          out[dstOff + 3] =
            (data[o00 + 3] * w00 +
              data[o10 + 3] * w10 +
              data[o01 + 3] * w01 +
              data[o11 + 3] * w11 +
              0.5) |
            0;
        } else if (components === 3) {
          out[dstOff] =
            (data[o00] * w00 +
              data[o10] * w10 +
              data[o01] * w01 +
              data[o11] * w11 +
              0.5) |
            0;
          out[dstOff + 1] =
            (data[o00 + 1] * w00 +
              data[o10 + 1] * w10 +
              data[o01 + 1] * w01 +
              data[o11 + 1] * w11 +
              0.5) |
            0;
          out[dstOff + 2] =
            (data[o00 + 2] * w00 +
              data[o10 + 2] * w10 +
              data[o01 + 2] * w01 +
              data[o11 + 2] * w11 +
              0.5) |
            0;
        } else {
          for (let ch = 0; ch < components; ch += 1) {
            out[dstOff + ch] =
              (data[o00 + ch] * w00 +
                data[o10 + ch] * w10 +
                data[o01 + ch] * w01 +
                data[o11 + ch] * w11 +
                0.5) |
              0;
          }
        }
        outMask[idx] = 255;
      }
    }
    return { width, height, components, data: out, validMask: outMask };
  }

  for (let y = 0; y < height; y += 1) {
    const dyT = y - ty;
    const baseSx = ic * dyT - ia * tx;
    const baseSy = id * dyT - ib * tx;
    const rowIdx = y * width;

    for (let x = 0; x < width; x += 1) {
      const sx = ia * x + baseSx;
      const sy = ib * x + baseSy;
      if (sx < 0 || sy < 0 || sx > maxX || sy > maxY) continue;

      const x0 = sx | 0;
      const y0 = sy | 0;
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const p00 = y0 * width + x0;
      const p10 = y0 * width + x1;
      const p01 = y1 * width + x0;
      const p11 = y1 * width + x1;
      if (
        validMask &&
        (!validMask[p00] || !validMask[p10] || !validMask[p01] || !validMask[p11])
      ) {
        continue;
      }

      const fx = sx - x0;
      const fy = sy - y0;
      const invFx = 1 - fx;
      const invFy = 1 - fy;
      const w00 = invFx * invFy;
      const w10 = fx * invFy;
      const w01 = invFx * fy;
      const w11 = fx * fy;

      const idx = rowIdx + x;
      const dstOff = idx * components;
      const o00 = p00 * components;
      const o10 = p10 * components;
      const o01 = p01 * components;
      const o11 = p11 * components;
      if (components === 4) {
        out[dstOff] =
          (data[o00] * w00 +
            data[o10] * w10 +
            data[o01] * w01 +
            data[o11] * w11 +
            0.5) |
          0;
        out[dstOff + 1] =
          (data[o00 + 1] * w00 +
            data[o10 + 1] * w10 +
            data[o01 + 1] * w01 +
            data[o11 + 1] * w11 +
            0.5) |
          0;
        out[dstOff + 2] =
          (data[o00 + 2] * w00 +
            data[o10 + 2] * w10 +
            data[o01 + 2] * w01 +
            data[o11 + 2] * w11 +
            0.5) |
          0;
        out[dstOff + 3] =
          (data[o00 + 3] * w00 +
            data[o10 + 3] * w10 +
            data[o01 + 3] * w01 +
            data[o11 + 3] * w11 +
            0.5) |
          0;
      } else if (components === 3) {
        out[dstOff] =
          (data[o00] * w00 +
            data[o10] * w10 +
            data[o01] * w01 +
            data[o11] * w11 +
            0.5) |
          0;
        out[dstOff + 1] =
          (data[o00 + 1] * w00 +
            data[o10 + 1] * w10 +
            data[o01 + 1] * w01 +
            data[o11 + 1] * w11 +
            0.5) |
          0;
        out[dstOff + 2] =
          (data[o00 + 2] * w00 +
            data[o10 + 2] * w10 +
            data[o01 + 2] * w01 +
            data[o11 + 2] * w11 +
            0.5) |
          0;
      } else {
        for (let ch = 0; ch < components; ch += 1) {
          out[dstOff + ch] =
            (data[o00 + ch] * w00 +
              data[o10 + ch] * w10 +
              data[o01 + ch] * w01 +
              data[o11 + ch] * w11 +
              0.5) |
            0;
        }
      }
      outMask[idx] = 255;
    }
  }

  return { width, height, components, data: out, validMask: outMask };
}

function logInMemoryGlobalRegistration(result: RegistrationResult): void {
  const d = result.diagnostics;
  recordDiagnostic("align", "global", {
    mode: "in_memory",
    applied: result.success,
    model: result.model,
    confidence: rounded(result.confidence, 3),
    dx: rounded(d.translationX, 3),
    dy: rounded(d.translationY, 3),
    scaleX: rounded(d.scaleX ?? d.scale, 5),
    scaleY: rounded(d.scaleY ?? d.scale, 5),
    inliers: d.inliers,
    matches: d.matches,
    captureStable: true,
    ms: d.elapsedMs,
    reason: d.reason,
  });
}

/**
 * Derive the exact affine map from native-resolution source pixel centers
 * `(sx + 0.5, sy + 0.5)` to normalized alignment-field coordinates `(u, v)`
 * in `[0, 1]^2` over `clampedBounds`, composing `computePlacedRect` (`fitMode`),
 * document clamping, and optional global registration transform.
 */
export function buildSourceToFieldAffine(options: {
  sourceSize: { width: number; height: number };
  targetRegion: Pick<SelectionBounds, "left" | "top" | "right" | "bottom">;
  clampedBounds: { left: number; top: number; width: number; height: number };
  fitMode: InMemoryFitMode;
  frameSize: { width: number; height: number };
  globalTransform?: SimilarityTransform | null;
}): SourceToFieldAffine {
  const {
    sourceSize,
    targetRegion,
    clampedBounds,
    fitMode,
    frameSize,
    globalTransform,
  } = options;
  const srcW = Math.max(1, sourceSize.width);
  const srcH = Math.max(1, sourceSize.height);
  const clampedW = Math.max(1, clampedBounds.width);
  const clampedH = Math.max(1, clampedBounds.height);
  const refW = Math.max(1, frameSize.width);
  const refH = Math.max(1, frameSize.height);

  const placed = computePlacedRect(
    { width: srcW, height: srcH },
    targetRegion,
    fitMode,
  );
  const sU = placed.width / (srcW * clampedW);
  const oU = (placed.left - clampedBounds.left) / clampedW;
  const sV = placed.height / (srcH * clampedH);
  const oV = (placed.top - clampedBounds.top) / clampedH;

  const t = globalTransform ?? IDENTITY_TRANSFORM;
  const { a, b, c, d } = transformComponents(t);
  const tx = t.tx;
  const ty = t.ty;
  const aspectHOverW = refH / refW;
  const aspectWOverH = refW / refH;

  const uAx = a * sU;
  const uAy = c * aspectHOverW * sV;
  const uB = a * oU + c * aspectHOverW * oV + (tx + 0.5 * (1 - a - c)) / refW;

  const vAx = b * aspectWOverH * sU;
  const vAy = d * sV;
  const vB = b * aspectWOverH * oU + d * oV + (ty + 0.5 * (1 - b - d)) / refH;

  const det = uAx * vAy - uAy * vAx;
  const invDet = Math.abs(det) > 1e-12 ? 1 / det : 0;
  return {
    uAx,
    uAy,
    uB,
    vAx,
    vAy,
    vB,
    invSxDu: vAy * invDet,
    invSxDv: -uAy * invDet,
    invSyDu: -vAx * invDet,
    invSyDv: uAx * invDet,
  };
}

/** Fast area-weighted box downsampler for RegistrationFrame with zero phase
 * shift on both 2:1 and non-integer scale ratios. Keeps a validMask output
 * pixel valid only when every contributing source pixel is valid. */
function downsampleRegistrationFrameBox(
  frame: RegistrationFrame,
  maxEdge = ANALYSIS_SHARED_MAX_EDGE,
): RegistrationFrame {
  const { width: srcW, height: srcH, components, data, validMask } = frame;
  const longEdge = Math.max(srcW, srcH);
  if (longEdge <= maxEdge || srcW <= 0 || srcH <= 0) {
    return frame;
  }
  const scale = maxEdge / longEdge;
  const dstW = Math.min(srcW, Math.max(1, Math.round(srcW * scale)));
  const dstH = Math.min(srcH, Math.max(1, Math.round(srcH * scale)));
  if (dstW >= srcW && dstH >= srcH) {
    return frame;
  }

  const out = new Uint8Array(dstW * dstH * components);
  const outMask = validMask ? new Uint8Array(dstW * dstH) : undefined;
  const ratioX = srcW / dstW;
  const ratioY = srcH / dstH;

  const ixStartArr = new Int32Array(dstW);
  const ixEndArr = new Int32Array(dstW);
  const u0Arr = new Float32Array(dstW);
  const u1Arr = new Float32Array(dstW);
  for (let x = 0; x < dstW; x += 1) {
    const u0 = x * ratioX;
    const u1 = (x + 1) * ratioX;
    u0Arr[x] = u0;
    u1Arr[x] = u1;
    ixStartArr[x] = Math.floor(u0);
    ixEndArr[x] = Math.min(srcW - 1, Math.ceil(u1) - 1);
  }

  // Exact separable 2-pass area-weighted box filter when unmasked (3- or 4-ch):
  // reads each source pixel once instead of repeatedly inside nested 2D loops.
  if (!validMask && (components === 3 || components === 4)) {
    const invRatioX = 1 / ratioX;
    const invRatioY = 1 / ratioY;
    const horiz = new Float32Array(srcH * dstW * components);
    if (components === 3) {
      for (let y = 0; y < srcH; y += 1) {
        const srcRow = y * srcW * 3;
        const hRow = y * dstW * 3;
        for (let x = 0; x < dstW; x += 1) {
          const u0 = u0Arr[x];
          const u1 = u1Arr[x];
          const ixStart = ixStartArr[x];
          const ixEnd = ixEndArr[x];
          let rSum = 0;
          let gSum = 0;
          let bSum = 0;
          for (let ix = ixStart; ix <= ixEnd; ix += 1) {
            const left = ix > u0 ? ix : u0;
            const right = ix + 1 < u1 ? ix + 1 : u1;
            const wx = right - left;
            const o = srcRow + ix * 3;
            rSum += data[o] * wx;
            gSum += data[o + 1] * wx;
            bSum += data[o + 2] * wx;
          }
          const hOff = hRow + x * 3;
          horiz[hOff] = rSum * invRatioX;
          horiz[hOff + 1] = gSum * invRatioX;
          horiz[hOff + 2] = bSum * invRatioX;
        }
      }
      for (let y = 0; y < dstH; y += 1) {
        const v0 = y * ratioY;
        const v1 = (y + 1) * ratioY;
        const iyStart = Math.floor(v0);
        const iyEnd = Math.min(srcH - 1, Math.ceil(v1) - 1);
        const dstRow = y * dstW * 3;
        for (let x = 0; x < dstW; x += 1) {
          let rSum = 0;
          let gSum = 0;
          let bSum = 0;
          const x3 = x * 3;
          for (let iy = iyStart; iy <= iyEnd; iy += 1) {
            const top = iy > v0 ? iy : v0;
            const bot = iy + 1 < v1 ? iy + 1 : v1;
            const wy = bot - top;
            const hOff = iy * dstW * 3 + x3;
            rSum += horiz[hOff] * wy;
            gSum += horiz[hOff + 1] * wy;
            bSum += horiz[hOff + 2] * wy;
          }
          const dOff = dstRow + x3;
          out[dOff] = (rSum * invRatioY + 0.5) | 0;
          out[dOff + 1] = (gSum * invRatioY + 0.5) | 0;
          out[dOff + 2] = (bSum * invRatioY + 0.5) | 0;
        }
      }
    } else {
      for (let y = 0; y < srcH; y += 1) {
        const srcRow = y * srcW * 4;
        const hRow = y * dstW * 4;
        for (let x = 0; x < dstW; x += 1) {
          const u0 = u0Arr[x];
          const u1 = u1Arr[x];
          const ixStart = ixStartArr[x];
          const ixEnd = ixEndArr[x];
          let rSum = 0;
          let gSum = 0;
          let bSum = 0;
          let aSum = 0;
          for (let ix = ixStart; ix <= ixEnd; ix += 1) {
            const left = ix > u0 ? ix : u0;
            const right = ix + 1 < u1 ? ix + 1 : u1;
            const wx = right - left;
            const o = srcRow + ix * 4;
            rSum += data[o] * wx;
            gSum += data[o + 1] * wx;
            bSum += data[o + 2] * wx;
            aSum += data[o + 3] * wx;
          }
          const hOff = hRow + x * 4;
          horiz[hOff] = rSum * invRatioX;
          horiz[hOff + 1] = gSum * invRatioX;
          horiz[hOff + 2] = bSum * invRatioX;
          horiz[hOff + 3] = aSum * invRatioX;
        }
      }
      for (let y = 0; y < dstH; y += 1) {
        const v0 = y * ratioY;
        const v1 = (y + 1) * ratioY;
        const iyStart = Math.floor(v0);
        const iyEnd = Math.min(srcH - 1, Math.ceil(v1) - 1);
        const dstRow = y * dstW * 4;
        for (let x = 0; x < dstW; x += 1) {
          let rSum = 0;
          let gSum = 0;
          let bSum = 0;
          let aSum = 0;
          const x4 = x * 4;
          for (let iy = iyStart; iy <= iyEnd; iy += 1) {
            const top = iy > v0 ? iy : v0;
            const bot = iy + 1 < v1 ? iy + 1 : v1;
            const wy = bot - top;
            const hOff = iy * dstW * 4 + x4;
            rSum += horiz[hOff] * wy;
            gSum += horiz[hOff + 1] * wy;
            bSum += horiz[hOff + 2] * wy;
            aSum += horiz[hOff + 3] * wy;
          }
          const dOff = dstRow + x4;
          out[dOff] = (rSum * invRatioY + 0.5) | 0;
          out[dOff + 1] = (gSum * invRatioY + 0.5) | 0;
          out[dOff + 2] = (bSum * invRatioY + 0.5) | 0;
          out[dOff + 3] = (aSum * invRatioY + 0.5) | 0;
        }
      }
    }
    return {
      width: dstW,
      height: dstH,
      components,
      data: out,
      validMask: outMask,
    };
  }

  const isRgbOrRgba = components === 3 || components === 4;
  for (let y = 0; y < dstH; y += 1) {
    const v0 = y * ratioY;
    const v1 = (y + 1) * ratioY;
    const iyStart = Math.floor(v0);
    const iyEnd = Math.min(srcH - 1, Math.ceil(v1) - 1);
    const dstRow = y * dstW;

    for (let x = 0; x < dstW; x += 1) {
      const u0 = u0Arr[x];
      const u1 = u1Arr[x];
      const ixStart = ixStartArr[x];
      const ixEnd = ixEndArr[x];
      const dstPixel = dstRow + x;
      const dstOff = dstPixel * components;

      if (isRgbOrRgba) {
        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let aSum = 0;
        let wSum = 0;
        let allValid = true;
        for (let iy = iyStart; iy <= iyEnd; iy += 1) {
          const wy = (iy + 1 < v1 ? iy + 1 : v1) - (iy > v0 ? iy : v0);
          const rowPixel = iy * srcW;
          for (let ix = ixStart; ix <= ixEnd; ix += 1) {
            const p = rowPixel + ix;
            if (validMask && !validMask[p]) {
              allValid = false;
              continue;
            }
            const wx = (ix + 1 < u1 ? ix + 1 : u1) - (ix > u0 ? ix : u0);
            const w = wx * wy;
            const o = p * components;
            rSum += data[o] * w;
            gSum += data[o + 1] * w;
            bSum += data[o + 2] * w;
            if (components === 4) aSum += data[o + 3] * w;
            wSum += w;
          }
        }
        if (wSum > 0) {
          const invW = 1 / wSum;
          out[dstOff] = (rSum * invW + 0.5) | 0;
          out[dstOff + 1] = (gSum * invW + 0.5) | 0;
          out[dstOff + 2] = (bSum * invW + 0.5) | 0;
          if (components === 4) out[dstOff + 3] = (aSum * invW + 0.5) | 0;
          if (outMask && allValid) {
            outMask[dstPixel] = 255;
          }
        }
      } else {
        let allValid = true;
        for (let c = 0; c < components; c += 1) {
          let sum = 0;
          let wSum = 0;
          for (let iy = iyStart; iy <= iyEnd; iy += 1) {
            const wy = (iy + 1 < v1 ? iy + 1 : v1) - (iy > v0 ? iy : v0);
            const rowPixel = iy * srcW;
            for (let ix = ixStart; ix <= ixEnd; ix += 1) {
              const p = rowPixel + ix;
              if (validMask && !validMask[p]) {
                allValid = false;
                continue;
              }
              const wx = (ix + 1 < u1 ? ix + 1 : u1) - (ix > u0 ? ix : u0);
              const w = wx * wy;
              sum += data[p * components + c] * w;
              wSum += w;
            }
          }
          if (wSum > 0) {
            out[dstOff + c] = (sum / wSum + 0.5) | 0;
          }
        }
        if (outMask && allValid) {
          outMask[dstPixel] = 255;
        }
      }
    }
  }

  return {
    width: dstW,
    height: dstH,
    components,
    data: out,
    validMask: outMask,
  };
}

function downsampleValidMaskStrict(
  mask: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  baseMask?: Uint8Array,
): Uint8Array {
  if (srcW === dstW && srcH === dstH) {
    if (!baseMask) return mask;
    const combined = new Uint8Array(mask.length);
    for (let i = 0; i < combined.length; i += 1) {
      if (mask[i] && baseMask[i]) combined[i] = 255;
    }
    return combined;
  }
  const out = new Uint8Array(dstW * dstH);
  const ratioX = srcW / dstW;
  const ratioY = srcH / dstH;
  const ixStartArr = new Int32Array(dstW);
  const ixEndArr = new Int32Array(dstW);
  for (let x = 0; x < dstW; x += 1) {
    ixStartArr[x] = Math.floor(x * ratioX);
    ixEndArr[x] = Math.min(srcW - 1, Math.ceil((x + 1) * ratioX) - 1);
  }
  for (let y = 0; y < dstH; y += 1) {
    const iyStart = Math.floor(y * ratioY);
    const iyEnd = Math.min(srcH - 1, Math.ceil((y + 1) * ratioY) - 1);
    const dstRow = y * dstW;
    for (let x = 0; x < dstW; x += 1) {
      const dstPixel = dstRow + x;
      if (baseMask && !baseMask[dstPixel]) continue;
      const ixStart = ixStartArr[x];
      const ixEnd = ixEndArr[x];
      let allValid = true;
      outer: for (let iy = iyStart; iy <= iyEnd; iy += 1) {
        const rowPixel = iy * srcW;
        for (let ix = ixStart; ix <= ixEnd; ix += 1) {
          if (!mask[rowPixel + ix]) {
            allValid = false;
            break outer;
          }
        }
      }
      if (allValid) out[dstPixel] = 255;
    }
  }
  return out;
}

function scaleOpticalFlowFieldToFrame(
  field: DenseOpticalFlowField,
  targetWidth: number,
  targetHeight: number,
): DenseOpticalFlowField {
  if (field.frameWidth === targetWidth && field.frameHeight === targetHeight) {
    return field;
  }
  const scaleX = targetWidth / Math.max(1, field.frameWidth);
  const scaleY = targetHeight / Math.max(1, field.frameHeight);
  const displacements = new Float32Array(field.displacements.length);
  let maxDisplacement = 0;
  for (let i = 0; i < field.displacements.length; i += 2) {
    const dx = field.displacements[i] * scaleX;
    const dy = field.displacements[i + 1] * scaleY;
    displacements[i] = dx;
    displacements[i + 1] = dy;
    const mag = Math.hypot(dx, dy);
    if (mag > maxDisplacement) maxDisplacement = mag;
  }
  return {
    ...field,
    frameWidth: targetWidth,
    frameHeight: targetHeight,
    displacements,
    maxDisplacement,
  };
}

function stripOpaqueAlpha(
  pixels: Uint8Array,
  channels: 3 | 4,
): { data: Uint8Array; channels: 3 | 4 } {
  if (channels === 3) {
    return { data: pixels, channels: 3 };
  }
  for (let i = 3; i < pixels.byteLength; i += 4) {
    if (pixels[i] !== 255) {
      return { data: pixels, channels: 4 };
    }
  }
  const rgb = new Uint8Array((pixels.byteLength >>> 2) * 3);
  for (let src = 0, dst = 0; src < pixels.byteLength; src += 4, dst += 3) {
    rgb[dst] = pixels[src];
    rgb[dst + 1] = pixels[src + 1];
    rgb[dst + 2] = pixels[src + 2];
  }
  return { data: rgb, channels: 3 };
}

/**
 * Pure in-memory pre-placement alignment, local deformation, dense optical flow,
 * photometric, spatial harmonization, and automatic change-mask planner.
 *
 * Runs completely before Photoshop `executeAsModal` with zero
 * `captureStablePlacedLayerFrame` polling rounds. Falls back cleanly to
 * `{ mode: "ps_fallback" }` whenever any strict admission gate is not met
 * (non-RGB document, non-sRGB ICC, transparent cutout, vector, or decoder unavailable).
 */
export async function runPrePlacementPipeline(
  input: PrePlacementPipelineInput,
): Promise<PrePlacementPlan> {
  const totalStart = Date.now();
  const timing = emptyTiming();
  const {
    imageBytes,
    media,
    documentMode,
    documentBounds,
    targetRegion,
    registrationReference,
    autoAlignmentEnabled,
    colorCorrectionEnabled,
    automaticMaskEnabled = false,
    featherRadius,
    registrationProfile,
    isCancelled,
  } = input;

  const checkCancelled = () => {
    if (isCancelled?.()) throw new Error("Cancelled");
  };
  const fallback = (fallbackReason: string): PsFallbackPrePlacementPlan => {
    timing.precomputeTotalMs = Date.now() - totalStart;
    return { mode: "ps_fallback", fallbackReason, timing };
  };

  if (!autoAlignmentEnabled && !colorCorrectionEnabled) {
    return fallback("postprocess-disabled");
  }
  if (!isRgbDocumentMode(documentMode)) {
    return fallback("non-rgb-document");
  }
  if (media.isVector) {
    return fallback("vector-media");
  }
  if (media.hasMeaningfulAlpha) {
    return fallback("meaningful-alpha");
  }
  if (media.hasNonSrgbIcc) {
    return fallback("non-srgb-icc");
  }
  if (
    !documentBounds ||
    documentBounds.width <= 0 ||
    documentBounds.height <= 0
  ) {
    return fallback("missing-document-bounds");
  }
  if (
    !registrationReference ||
    registrationReference.width <= 0 ||
    registrationReference.height <= 0
  ) {
    return fallback("missing-registration-reference");
  }
  const clamped = clampRegionToDocument(targetRegion, documentBounds);
  if (!clamped) {
    return fallback("bounds-out-of-document");
  }
  if (
    autoAlignmentEnabled &&
    (targetRegion.left < -1 ||
      targetRegion.top < -1 ||
      targetRegion.right > documentBounds.width + 1 ||
      targetRegion.bottom > documentBounds.height + 1)
  ) {
    return fallback("clipped-out-of-bounds-selection");
  }

  // Native multi-core Go CV acceleration fast path (companion QuickJS-NG host):
  // executes decode, render, global Harris/BRIEF/RANSAC + gradient refinement,
  // 4x4 Bezier local deformation, diffeomorphic optical flow, OKLab photometric
  // Curves + Channel Mixer, bilateral spatial harmonization, and Catmull-Rom
  // PNG baking in compiled Go (~1s vs >60s interpreted QuickJS).
  const nativePrePlace = (
    globalThis as {
      __HENJI_NATIVE_PREPLACE__?: (
        metaJson: string,
        rawBytes: Uint8Array,
        refData: Uint8Array,
        refValidMask?: Uint8Array | null,
      ) => Promise<{
        planJson: string;
        overrideBytes: Uint8Array | null;
        autoMaskBytes?: Uint8Array | null;
      } | null>;
    }
  ).__HENJI_NATIVE_PREPLACE__;
  if (typeof nativePrePlace === "function") {
    checkCancelled();
    try {
      const metaJson = JSON.stringify({
        media,
        documentMode,
        documentBounds,
        targetRegion,
        refWidth: registrationReference.width,
        refHeight: registrationReference.height,
        refComponents: registrationReference.components,
        autoAlignmentEnabled,
        colorCorrectionEnabled,
        automaticMaskEnabled,
        featherRadius,
        registrationProfile,
      });
      const nativeRes = await nativePrePlace(
        metaJson,
        imageBytes,
        registrationReference.data,
        registrationReference.validMask ?? null,
      );
      checkCancelled();
      if (nativeRes?.planJson) {
        const parsed = JSON.parse(nativeRes.planJson) as PrePlacementPlan;
        if (parsed.mode === "ps_fallback") {
          parsed.timing = {
            ...emptyTiming(),
            ...parsed.timing,
            precomputeTotalMs: Date.now() - totalStart,
          };
          return parsed;
        }
        if (parsed.mode === "in_memory") {
          if (
            parsed.opticalFlowField &&
            !(parsed.opticalFlowField.displacements instanceof Float32Array)
          ) {
            parsed.opticalFlowField.displacements = new Float32Array(
              parsed.opticalFlowField.displacements ?? [],
            );
          }
          if (parsed.spatialField) {
            if (!(parsed.spatialField.deltas instanceof Float32Array)) {
              parsed.spatialField.deltas = new Float32Array(
                parsed.spatialField.deltas ?? [],
              );
            }
            if (
              parsed.spatialField.cellLuma &&
              !(parsed.spatialField.cellLuma instanceof Float32Array)
            ) {
              parsed.spatialField.cellLuma = new Float32Array(
                parsed.spatialField.cellLuma,
              );
            }
          }
          if (parsed.selectiveComposite?.mask) {
            if (
              nativeRes.autoMaskBytes &&
              nativeRes.autoMaskBytes.byteLength ===
                parsed.selectiveComposite.mask.width *
                  parsed.selectiveComposite.mask.height
            ) {
              parsed.selectiveComposite.mask.data = nativeRes.autoMaskBytes;
            } else {
              parsed.selectiveComposite = {
                applied: false,
                mask: null,
                reason:
                  parsed.selectiveComposite.reason ??
                  "final mask is unavailable",
                captureStable: true,
              };
            }
          }
          if (nativeRes.overrideBytes && nativeRes.overrideBytes.byteLength > 0) {
            parsed.overrideBytes = nativeRes.overrideBytes;
            parsed.overrideExtension = parsed.overrideExtension || "png";
          }
          parsed.timing = {
            ...emptyTiming(),
            ...parsed.timing,
            precomputeTotalMs: Date.now() - totalStart,
          };
          if (parsed.registrationResult) {
            logInMemoryGlobalRegistration(parsed.registrationResult);
            const diag = parsed.registrationResult.diagnostics;
            if (diag && !diag.forced) {
              recordDiagnostic("align", "local_warp", {
                mode: "in_memory",
                applied: diag.localDeformationApplied ?? false,
                anchors: diag.localDeformationAcceptedPoints,
                scale: diag.localDeformationAppliedScale,
                gain: rounded(diag.localDeformationActualScoreGain, 5),
                maxDisp: rounded(diag.localDeformationMaxDocumentDisplacement, 3),
                reason: diag.localDeformationReason,
              });
              if (diag.baselineRollbackApplied) {
                recordDiagnostic("align", "baseline_rollback", {
                  mode: "in_memory",
                  reason: diag.reason,
                });
              }
            }
          }
          return parsed;
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message === "Cancelled") {
        throw err;
      }
      // Fall back transparently to the pure-TS pipeline below on native bridge errors.
    }
  }

  checkCancelled();
  const decodeStart = Date.now();
  const decodeMaxEdge = Math.max(
    registrationReference.width,
    registrationReference.height,
    1024,
  );
  // Decode images up to ~4.5MP directly at native resolution once whenever
  // either an in-process C++ decoder is active OR the source is a PNG (which
  // pure-TS decodePngToRgba must decompress at native resolution anyway).
  // Eliminates both an intermediate box downscale and a second full decode in Step 7.
  const canSinglePassNativeDecode =
    (isInProcessImageDecoderAvailable() || media.format === "png") &&
    typeof media.width === "number" &&
    typeof media.height === "number" &&
    media.width > 0 &&
    media.height > 0 &&
    media.width * media.height <= 4_500_000;
  const decoded = await decodeImageToRgba(
    imageBytes,
    media.mimeType,
    canSinglePassNativeDecode ? undefined : { maxEdge: decodeMaxEdge },
  );
  timing.decodeMs = Date.now() - decodeStart;
  if (!decoded) {
    return fallback("decode-unavailable");
  }

  checkCancelled();
  const renderStart = Date.now();
  const fitMode = chooseFitModeForMedia(media, targetRegion);
  const baselineFrame = renderSourceToReferenceFrame(
    decoded,
    targetRegion,
    documentBounds,
    {
      width: registrationReference.width,
      height: registrationReference.height,
    },
    fitMode,
  );
  timing.renderMs = Date.now() - renderStart;
  if (!baselineFrame) {
    return fallback("baseline-render-unavailable");
  }

  const stageTiming: AlignmentStageTiming = {
    captureMs: 0,
    globalMs: 0,
    changeMaskMs: 0,
    localDeformMs: 0,
    postVerifyMs: 0,
    rollbackMs: 0,
    opticalFlowMs: 0,
  };

  let registrationResult: RegistrationResult | null = null;
  let applyGlobalTransform = false;
  let localDeformation: LocalDeformationResult | null = null;
  let localDeformationScale: number | null = null;
  let opticalFlowField: DenseOpticalFlowField | null = null;
  let alignedFrame: RegistrationFrame = baselineFrame;
  let colorInputFrame: RegistrationFrame = baselineFrame;

  let sharedSmallRef: RegistrationFrame | null = null;
  let sharedSmallAligned: RegistrationFrame | null = null;
  const getSharedSmallRef = (): RegistrationFrame => {
    if (!sharedSmallRef) {
      sharedSmallRef = downsampleRegistrationFrameBox(
        registrationReference,
        ANALYSIS_SHARED_MAX_EDGE,
      );
    }
    return sharedSmallRef;
  };

  if (autoAlignmentEnabled) {
    await yieldToUi();
    checkCancelled();
    const regOptions: Partial<RegistrationOptions> = {
      forceApplyResult: false,
      photometricScope: "auto",
      computePhotometric: false,
      featureMaxEdge: registrationProfile.featureMaxEdge,
      maxKeypoints: registrationProfile.maxKeypoints,
      ransacIterations: registrationProfile.ransacIterations,
      enableAnisotropicRefinement:
        registrationProfile.enableAnisotropicRefinement,
      refinementSchedule: registrationProfile.refinementSchedule,
    };

    const globalStart = Date.now();
    let result = registerImages(registrationReference, baselineFrame, regOptions);
    result.diagnostics.captureAttempts = 0;
    result.diagnostics.captureStable = true;
    result.diagnostics.captureDifference = 0;
    let globalComputeMs = Date.now() - globalStart;

    let reusableChangeMask = null;
    const highConfidenceSkipPass2 =
      !automaticMaskEnabled &&
      !result.diagnostics.forced &&
      Number.isFinite(result.confidence) &&
      result.confidence >= PASS2_SKIP_MIN_CONFIDENCE &&
      Number.isFinite(result.diagnostics.inlierRatio) &&
      result.diagnostics.inlierRatio >= PASS2_SKIP_MIN_INLIER_RATIO &&
      Number.isFinite(result.diagnostics.changedFraction) &&
      result.diagnostics.changedFraction < PASS2_SKIP_MAX_CHANGED_FRACTION;
    if (result.success && highConfidenceSkipPass2) {
      result.diagnostics.changeAwareRefinementApplied = false;
      result.diagnostics.changeAwareRefinementReason =
        "pass1-high-confidence-early-exit";
    }
    const shouldRunChangeAwareRefinement =
      result.success &&
      !highConfidenceSkipPass2 &&
      (automaticMaskEnabled ||
        (Number.isFinite(result.diagnostics.changedFraction) &&
          result.diagnostics.changedFraction >=
            CHANGE_AWARE_REFINEMENT_THRESHOLD));
    if (shouldRunChangeAwareRefinement) {
      await yieldToUi();
      checkCancelled();
      const pass1Transform = result.transform;
      const pass2Start = Date.now();
      const refinement = refineRegistrationUsingUnchangedRegions(
        registrationReference,
        baselineFrame,
        result,
        regOptions,
      );
      globalComputeMs += Date.now() - pass2Start;
      result = refinement.result;
      Object.assign(result.diagnostics, {
        captureAttempts: 0,
        captureStable: true,
        captureDifference: 0,
        changeAwareRefinementApplied: refinement.diagnostics.applied,
        changeAwareMaskFraction: refinement.diagnostics.preliminaryMaskFraction,
        changeAwareRetainedFraction: refinement.diagnostics.retainedFraction,
        changeAwareScoreBefore: refinement.diagnostics.scoreBefore,
        changeAwareScoreAfter: refinement.diagnostics.scoreAfter,
        changeAwareScoreGain: refinement.diagnostics.scoreGain,
        changeAwareRefinementReason: refinement.diagnostics.reason,
      });
      if (refinement.preliminaryMask) {
        const tDelta = refinement.diagnostics.applied
          ? Math.hypot(
              result.transform.tx - pass1Transform.tx,
              result.transform.ty - pass1Transform.ty,
            )
          : 0;
        if (!refinement.diagnostics.applied || tDelta <= 2.5) {
          reusableChangeMask = refinement.preliminaryMask;
        }
      }
    }
    timing.globalMs = globalComputeMs;
    logInMemoryGlobalRegistration(result);
    registrationResult = result;

    if (result.success) {
      applyGlobalTransform = true;
      const globallyAlignedFrame = warpFrameByGlobalTransform(
        baselineFrame,
        result.transform,
      );
      alignedFrame = globallyAlignedFrame;

      const analysisCache: FrameAnalysisCacheRef = { current: null };

      // Step 3: Pure in-memory Layer 2 local 4x4 Bezier deformation + [1, 0.5, -0.5] trials
      if (!result.diagnostics.forced) {
        await yieldToUi();
        checkCancelled();
        const localChangeMaskBefore = stageTiming.changeMaskMs;
        const localStart = Date.now();
        const analysis = getOrAnalyzeAlignedFrame(
          registrationReference,
          globallyAlignedFrame,
          MIN_UNCHANGED_FRACTION,
          analysisCache,
          stageTiming,
          reusableChangeMask,
        );
        const {
          changeMask: localMask,
          retainedFraction,
          evalReference,
          evalMoving,
          evalRefStructural: refStructural,
          evalMovStructural: movStructural,
        } = analysis;
        const localMaskFraction = localMask.diagnostics.maskFraction;
        result.diagnostics.localDeformationMaskReliable =
          localMask.diagnostics.reliable;
        result.diagnostics.localDeformationMaskReason =
          localMask.diagnostics.fallbackReason;
        result.diagnostics.localDeformationMaskFraction = localMaskFraction;
        result.diagnostics.localDeformationRetainedFraction = retainedFraction;

        const precomputedBoth =
          refStructural || movStructural
            ? {
                ...(refStructural ? { referenceStructural: refStructural } : {}),
                ...(movStructural ? { movingStructural: movStructural } : {}),
              }
            : undefined;

        const combinedMoving = combineEvaluationMask(evalMoving, evalReference);
        const baselineScore = precomputedBoth
          ? localDeformationStructuralScore(
              evalReference,
              combinedMoving,
              precomputedBoth,
            )
          : localDeformationStructuralScore(evalReference, combinedMoving);
        analysis.structuralScore = baselineScore;

        if (
          Number.isFinite(baselineScore) &&
          baselineScore >= EARLY_EXIT_STRUCTURAL_SCORE
        ) {
          result.diagnostics.localDeformationApplied = false;
          result.diagnostics.localDeformationScoreBefore = baselineScore;
          result.diagnostics.localDeformationReason =
            "global alignment already meets structural precision";
        } else {
          const deformation = precomputedBoth
            ? estimateLocalDeformation(
                evalReference,
                evalMoving,
                precomputedBoth,
              )
            : estimateLocalDeformation(evalReference, evalMoving);
          const maxDocumentDisplacement = Math.max(
            (deformation.maxDisplacement * targetRegion.width) /
              registrationReference.width,
            (deformation.maxDisplacement * targetRegion.height) /
              registrationReference.height,
          );
          result.diagnostics.localDeformationAcceptedPoints =
            deformation.acceptedPoints;
          result.diagnostics.localDeformationCoverage = deformation.coverage;
          result.diagnostics.localDeformationScoreBefore =
            deformation.scoreBefore;
          result.diagnostics.localDeformationScoreAfter = deformation.scoreAfter;
          result.diagnostics.localDeformationScoreGain = deformation.scoreGain;
          result.diagnostics.localDeformationMaxDisplacement =
            deformation.maxDisplacement;
          result.diagnostics.localDeformationMaxDocumentDisplacement =
            maxDocumentDisplacement;
          result.diagnostics.localDeformationRoughness = deformation.roughness;
          result.diagnostics.localDeformationRemovedTranslationX =
            deformation.removedTranslationX;
          result.diagnostics.localDeformationRemovedTranslationY =
            deformation.removedTranslationY;
          result.diagnostics.localDeformationRemovedScaleX =
            deformation.removedScaleX;
          result.diagnostics.localDeformationRemovedScaleY =
            deformation.removedScaleY;

          if (!deformation.success) {
            result.diagnostics.localDeformationApplied = false;
            result.diagnostics.localDeformationReason = deformation.reason;
          } else if (maxDocumentDisplacement > MAX_LOCAL_DOCUMENT_DISPLACEMENT) {
            result.diagnostics.localDeformationApplied = false;
            result.diagnostics.localDeformationReason =
              "local deformation exceeds document-space safety limit";
          } else {
            const measuredGains: number[] = [];
            for (const scale of WARP_TRIAL_SCALES) {
              const candidateFrame = warpFrameByLocalDeformation(
                globallyAlignedFrame,
                deformation,
                scale,
              );
              const maskedCandidate = combineEvaluationMask(
                candidateFrame,
                evalReference,
              );
              const candidateMovStruct = tryBuildStructuralImage(maskedCandidate);
              const candidatePrecomputed =
                refStructural || candidateMovStruct
                  ? {
                      ...(refStructural
                        ? { referenceStructural: refStructural }
                        : {}),
                      ...(candidateMovStruct
                        ? { movingStructural: candidateMovStruct }
                        : {}),
                    }
                  : undefined;
              const candidateScore = candidatePrecomputed
                ? localDeformationStructuralScore(
                    evalReference,
                    maskedCandidate,
                    candidatePrecomputed,
                  )
                : localDeformationStructuralScore(
                    evalReference,
                    maskedCandidate,
                  );
              const actualScoreGain = candidateScore - deformation.scoreBefore;
              if (Number.isFinite(actualScoreGain)) {
                measuredGains.push(actualScoreGain);
              }
              if (actualScoreGain >= MIN_LOCAL_ACTUAL_SCORE_GAIN) {
                localDeformation = deformation;
                localDeformationScale = scale;
                alignedFrame = candidateFrame;
                result.diagnostics.localDeformationApplied = true;
                result.diagnostics.localDeformationAppliedScale = scale;
                result.diagnostics.localDeformationActualScoreGain =
                  actualScoreGain;
                // For small local warps (<= 3px), the dilated change mask and
                // reference structural gradients remain valid; seeding the cache
                // eliminates redundant detectChangeMask + Sobel passes in Steps 4 & 5.
                if (
                  deformation.maxDisplacement * Math.abs(scale) <= 3 &&
                  candidateMovStruct
                ) {
                  analysisCache.current = {
                    frame: candidateFrame,
                    changeMask: localMask,
                    retainedFraction,
                    evalReference,
                    evalMoving: maskedCandidate,
                    evalRefStructural: refStructural,
                    evalMovStructural: candidateMovStruct,
                    structuralScore: candidateScore,
                  };
                } else {
                  analysisCache.current = null;
                }
                break;
              }
            }
            if (!localDeformation) {
              result.diagnostics.localDeformationApplied = false;
              if (measuredGains.length) {
                result.diagnostics.localDeformationActualScoreGain = Math.max(
                  ...measuredGains,
                );
              }
              result.diagnostics.localDeformationReason =
                "no tested local warp amplitude improved the actual render";
            }
          }
        }
        const localChangeMaskDelta =
          stageTiming.changeMaskMs - localChangeMaskBefore;
        timing.localDeformMs = Math.max(
          0,
          Date.now() - localStart - localChangeMaskDelta,
        );
        recordDiagnostic("align", "local_warp", {
          mode: "in_memory",
          applied: result.diagnostics.localDeformationApplied ?? false,
          anchors: result.diagnostics.localDeformationAcceptedPoints,
          scale: result.diagnostics.localDeformationAppliedScale,
          gain: rounded(result.diagnostics.localDeformationActualScoreGain, 5),
          maxDisp: rounded(
            result.diagnostics.localDeformationMaxDocumentDisplacement,
            3,
          ),
          reason: result.diagnostics.localDeformationReason,
        });

        // Step 4: Pure in-memory baseline safety rollback check
        await yieldToUi();
        checkCancelled();
        const rbChangeMaskBefore = stageTiming.changeMaskMs;
        const rollbackStart = Date.now();
        const rollbackAnalysis = getOrAnalyzeAlignedFrame(
          registrationReference,
          alignedFrame,
          MIN_UNCHANGED_FRACTION,
          analysisCache,
          stageTiming,
        );
        const rbRef = rollbackAnalysis.evalReference;
        const rbRefStructural = rollbackAnalysis.evalRefStructural;
        const rbMovStructural = rollbackAnalysis.evalMovStructural;
        let alignedScore = rollbackAnalysis.structuralScore;
        if (alignedScore === undefined) {
          const rbPrecomputed =
            rbRefStructural || rbMovStructural
              ? {
                  ...(rbRefStructural
                    ? { referenceStructural: rbRefStructural }
                    : {}),
                  ...(rbMovStructural
                    ? { movingStructural: rbMovStructural }
                    : {}),
                }
              : undefined;
          const maskedAligned = applyMaskToFrame(
            rollbackAnalysis.evalMoving,
            rbRef.validMask,
          );
          alignedScore = rbPrecomputed
            ? localDeformationStructuralScore(
                rbRef,
                maskedAligned,
                rbPrecomputed,
              )
            : localDeformationStructuralScore(rbRef, maskedAligned);
          rollbackAnalysis.structuralScore = alignedScore;
        }
        const evalBaseline = applyMaskToFrame(baselineFrame, rbRef.validMask);
        const baselineStructScore = rbRefStructural
          ? localDeformationStructuralScore(rbRef, evalBaseline, {
              referenceStructural: rbRefStructural,
            })
          : localDeformationStructuralScore(rbRef, evalBaseline);
        const rbChangeMaskDelta = stageTiming.changeMaskMs - rbChangeMaskBefore;
        timing.rollbackMs = Math.max(
          0,
          Date.now() - rollbackStart - rbChangeMaskDelta,
        );

        if (
          Number.isFinite(alignedScore) &&
          Number.isFinite(baselineStructScore) &&
          alignedScore < baselineStructScore - BASELINE_ROLLBACK_TOLERANCE
        ) {
          result.success = false;
          result.diagnostics.baselineRollbackApplied = true;
          result.diagnostics.localDeformationApplied = false;
          result.diagnostics.postVerificationApplied = false;
          result.diagnostics.reason =
            "aligned render degraded below selection fit baseline";
          applyGlobalTransform = false;
          localDeformation = null;
          localDeformationScale = null;
          alignedFrame = baselineFrame;
          analysisCache.current = null;
          recordDiagnostic("align", "baseline_rollback", {
            mode: "in_memory",
            baselineScore: rounded(baselineStructScore, 5),
            alignedScore: rounded(alignedScore, 5),
            delta: rounded(alignedScore - baselineStructScore, 5),
            reason: result.diagnostics.reason,
          });
        }

        // Step 5: Pure in-memory Layer 4 dense optical flow decision on shared 512px pair
        if (result.success) {
          await yieldToUi();
          checkCancelled();
          const flowChangeMaskBefore = stageTiming.changeMaskMs;
          const flowStart = Date.now();
          const flowAnalysis = getOrAnalyzeAlignedFrame(
            registrationReference,
            alignedFrame,
            MIN_UNCHANGED_FRACTION,
            analysisCache,
            stageTiming,
          );
          let currentScore = flowAnalysis.structuralScore;
          if (currentScore === undefined) {
            const flowPrecomputed =
              flowAnalysis.evalRefStructural || flowAnalysis.evalMovStructural
                ? {
                    ...(flowAnalysis.evalRefStructural
                      ? { referenceStructural: flowAnalysis.evalRefStructural }
                      : {}),
                    ...(flowAnalysis.evalMovStructural
                      ? { movingStructural: flowAnalysis.evalMovStructural }
                      : {}),
                  }
                : undefined;
            const maskedFlow = combineEvaluationMask(
              flowAnalysis.evalMoving,
              flowAnalysis.evalReference,
            );
            currentScore = flowPrecomputed
              ? localDeformationStructuralScore(
                  flowAnalysis.evalReference,
                  maskedFlow,
                  flowPrecomputed,
                )
              : localDeformationStructuralScore(
                  flowAnalysis.evalReference,
                  maskedFlow,
                );
            flowAnalysis.structuralScore = currentScore;
          }

          if (
            Number.isFinite(currentScore) &&
            currentScore >= EARLY_EXIT_STRUCTURAL_SCORE
          ) {
            result.diagnostics.opticalFlowApplied = false;
            result.diagnostics.opticalFlowScoreBefore = currentScore;
            result.diagnostics.opticalFlowReason =
              "aligned render already meets structural precision";
          } else {
            const smallRef = getSharedSmallRef();
            sharedSmallAligned = downsampleRegistrationFrameBox(
              alignedFrame,
              ANALYSIS_SHARED_MAX_EDGE,
            );
            const sameResolution =
              smallRef.width === flowAnalysis.evalReference.width &&
              smallRef.height === flowAnalysis.evalReference.height;

            let rawField: DenseOpticalFlowField | null;
            if (sameResolution) {
              const flowOptions =
                flowAnalysis.evalRefStructural ||
                flowAnalysis.evalMovStructural ||
                Number.isFinite(currentScore)
                  ? {
                      ...(flowAnalysis.evalRefStructural
                        ? { referenceStructural: flowAnalysis.evalRefStructural }
                        : {}),
                      ...(flowAnalysis.evalMovStructural
                        ? { movingStructural: flowAnalysis.evalMovStructural }
                        : {}),
                      ...(Number.isFinite(currentScore)
                        ? { currentScore }
                        : {}),
                    }
                  : undefined;
              rawField = flowOptions
                ? estimateDenseOpticalFlow(
                    flowAnalysis.evalReference,
                    flowAnalysis.evalMoving,
                    flowOptions,
                  )
                : estimateDenseOpticalFlow(
                    flowAnalysis.evalReference,
                    flowAnalysis.evalMoving,
                  );
            } else {
              const smallEvalRef: RegistrationFrame =
                flowAnalysis.evalReference.validMask
                  ? {
                      ...smallRef,
                      validMask: downsampleValidMaskStrict(
                        flowAnalysis.evalReference.validMask,
                        flowAnalysis.evalReference.width,
                        flowAnalysis.evalReference.height,
                        smallRef.width,
                        smallRef.height,
                        smallRef.validMask,
                      ),
                    }
                  : smallRef;
              const smallEvalMov: RegistrationFrame =
                flowAnalysis.evalMoving.validMask
                  ? {
                      ...sharedSmallAligned,
                      validMask: downsampleValidMaskStrict(
                        flowAnalysis.evalMoving.validMask,
                        flowAnalysis.evalMoving.width,
                        flowAnalysis.evalMoving.height,
                        sharedSmallAligned.width,
                        sharedSmallAligned.height,
                        sharedSmallAligned.validMask,
                      ),
                    }
                  : sharedSmallAligned;
              const smallRefStruct = tryBuildStructuralImage(smallEvalRef);
              const smallMovStruct = tryBuildStructuralImage(smallEvalMov);
              const smallBoth =
                smallRefStruct || smallMovStruct
                  ? {
                      ...(smallRefStruct
                        ? { referenceStructural: smallRefStruct }
                        : {}),
                      ...(smallMovStruct
                        ? { movingStructural: smallMovStruct }
                        : {}),
                    }
                  : undefined;
              const smallScoreBefore = smallBoth
                ? localDeformationStructuralScore(
                    smallEvalRef,
                    combineEvaluationMask(smallEvalMov, smallEvalRef),
                    smallBoth,
                  )
                : undefined;
              const smallFlowOptions =
                smallRefStruct ||
                smallMovStruct ||
                (smallScoreBefore !== undefined &&
                  Number.isFinite(smallScoreBefore))
                  ? {
                      ...(smallRefStruct
                        ? { referenceStructural: smallRefStruct }
                        : {}),
                      ...(smallMovStruct
                        ? { movingStructural: smallMovStruct }
                        : {}),
                      ...(smallScoreBefore !== undefined &&
                      Number.isFinite(smallScoreBefore)
                        ? { currentScore: smallScoreBefore }
                        : {}),
                    }
                  : undefined;
              rawField = smallFlowOptions
                ? estimateDenseOpticalFlow(
                    smallEvalRef,
                    smallEvalMov,
                    smallFlowOptions,
                  )
                : estimateDenseOpticalFlow(smallEvalRef, smallEvalMov);
            }

            const field = rawField
              ? scaleOpticalFlowFieldToFrame(
                  rawField,
                  registrationReference.width,
                  registrationReference.height,
                )
              : null;

            if (!field) {
              result.diagnostics.opticalFlowApplied = false;
              result.diagnostics.opticalFlowReason =
                "optical-flow estimation unavailable";
            } else {
              const maxDocDisp = Math.max(
                (field.maxDisplacement * targetRegion.width) /
                  registrationReference.width,
                (field.maxDisplacement * targetRegion.height) /
                  registrationReference.height,
              );
              result.diagnostics.opticalFlowAnchors = field.acceptedAnchors;
              result.diagnostics.opticalFlowMaxDocumentDisplacement = maxDocDisp;
              result.diagnostics.opticalFlowMinJacobianDet =
                field.minJacobianDet;
              result.diagnostics.opticalFlowScoreBefore = field.scoreBefore;
              result.diagnostics.opticalFlowScoreAfter = field.scoreAfter;

              if (!field.accepted) {
                result.diagnostics.opticalFlowApplied = false;
                result.diagnostics.opticalFlowReason = field.rejectionReason;
              } else if (maxDocDisp > MAX_OPTICAL_FLOW_DOCUMENT_DISPLACEMENT) {
                result.diagnostics.opticalFlowApplied = false;
                result.diagnostics.opticalFlowReason =
                  "optical-flow displacement exceeds document-space safety limit";
              } else {
                opticalFlowField = field;
                if (automaticMaskEnabled) {
                  colorInputFrame = warpFrameByOpticalFlowInMemory(
                    alignedFrame,
                    field,
                  );
                }
                sharedSmallAligned = warpFrameByOpticalFlowInMemory(
                  sharedSmallAligned,
                  field,
                );
              }
            }
          }
          const flowChangeMaskDelta =
            stageTiming.changeMaskMs - flowChangeMaskBefore;
          timing.opticalFlowMs = Math.max(
            0,
            Date.now() - flowStart - flowChangeMaskDelta,
          );
        }
      }
      if (!opticalFlowField) {
        colorInputFrame = alignedFrame;
      }
    } else {
      colorInputFrame = baselineFrame;
    }
  }

  timing.changeMaskMs = stageTiming.changeMaskMs;

  // Step 6a: Automatic selective composite change mask
  let selectiveComposite: SelectiveCompositeResult | null = null;
  if (automaticMaskEnabled && registrationResult) {
    await yieldToUi();
    checkCancelled();
    const autoMaskStart = Date.now();
    if (!registrationResult.success || registrationResult.diagnostics.forced) {
      selectiveComposite = {
        applied: false,
        mask: null,
        reason: "registration is not safe for selective compositing",
      };
    } else {
      const autoMask = computeSelectiveCompositeMask(
        registrationReference,
        colorInputFrame,
        targetRegion,
        featherRadius,
      );
      selectiveComposite = evaluateSelectiveCompositeMask(autoMask, true);
    }
    timing.autoMaskMs = Date.now() - autoMaskStart;
  }

  // Step 6b: Shared 512px `prepareSmoothedFrame` -> Stage 1+2 Global Photometric + Stage 3a Spatial Harmonization
  let photometric: PhotometricModel | null = null;
  let spatialField: SpatialColorField | null = null;
  let colorSkipReason: string | null = null;
  const colorMode = !autoAlignmentEnabled
    ? "independent"
    : registrationResult?.success
      ? "aligned"
      : registrationResult?.diagnostics?.baselineRollbackApplied
        ? "rollback_fallback"
        : "rejected_fallback";

  if (colorCorrectionEnabled) {
    await yieldToUi();
    checkCancelled();
    if (
      autoAlignmentEnabled &&
      registrationResult?.success &&
      registrationResult.diagnostics.forced
    ) {
      colorSkipReason = "forced-geometry-is-not-safe-for-color-fitting";
    } else {
      const photoStart = Date.now();
      const colorRef = getSharedSmallRef();
      const colorMov =
        sharedSmallAligned ??
        downsampleRegistrationFrameBox(
          colorInputFrame,
          ANALYSIS_SHARED_MAX_EDGE,
        );
      const prepared: PreparedSmoothedFramePair = {
        refPrepared: prepareSmoothedFrame(colorRef),
        movPrepared: prepareSmoothedFrame(colorMov),
      };
      photometric = fitPhotometricModel(
        colorRef,
        colorMov,
        IDENTITY_TRANSFORM,
        "auto",
        prepared,
      );
      timing.photometricMs = Date.now() - photoStart;
      attachPhotometricDiagnostics(registrationResult, photometric);

      await yieldToUi();
      checkCancelled();
      const spatialStart = Date.now();
      spatialField = fitSpatialColorField(
        colorRef,
        colorMov,
        photometric,
        prepared,
      );
      timing.spatialMs = Date.now() - spatialStart;
    }
  }

  // Step 7: Native-resolution pure in-memory pre-place baking whenever optical
  // flow and/or spatial harmonization hit — fusing any accepted 4x4 local
  // deformation into the same single-pass Catmull-Rom resample so Photoshop
  // never has to run customEnvelopeWarp + duplicate-doc layer capture + replace.
  let preBakedSmartObject = false;
  let localDeformationPreBaked = false;
  let overrideBytes: Uint8Array | undefined;
  let overrideExtension: string | undefined;

  const acceptedOpticalFlow = Boolean(opticalFlowField?.accepted);
  const acceptedSpatialField = Boolean(
    colorCorrectionEnabled && !colorSkipReason && spatialField?.accepted,
  );
  const acceptedLocalDeformation = Boolean(
    localDeformation && localDeformationScale != null,
  );

  if (acceptedOpticalFlow || acceptedSpatialField) {
    await yieldToUi();
    checkCancelled();

    const nativeW =
      (decoded.sourceWidth && decoded.sourceWidth > 0
        ? decoded.sourceWidth
        : undefined) ??
      (media.width && media.width > 0 ? media.width : undefined) ??
      decoded.width;
    const nativeH =
      (decoded.sourceHeight && decoded.sourceHeight > 0
        ? decoded.sourceHeight
        : undefined) ??
      (media.height && media.height > 0 ? media.height : undefined) ??
      decoded.height;

    if (nativeW > 0 && nativeH > 0 && nativeW * nativeH <= MAX_PREBAKE_PIXELS) {
      let bakeComputeMs = 0;
      let nativeDecoded: typeof decoded | null = null;
      const bakeDecodeStart = Date.now();
      if (nativeW <= decoded.width && nativeH <= decoded.height) {
        nativeDecoded = decoded;
      } else {
        try {
          const full = await decodeImageToRgba(imageBytes, media.mimeType);
          if (
            full &&
            full.width > 0 &&
            full.height > 0 &&
            full.width * full.height <= MAX_PREBAKE_PIXELS &&
            full.width >= decoded.width &&
            full.height >= decoded.height &&
            (!decoded.sourceWidth || full.width === decoded.sourceWidth) &&
            (!decoded.sourceHeight || full.height === decoded.sourceHeight)
          ) {
            nativeDecoded = full;
          }
        } catch {
          nativeDecoded = null;
        }
      }
      bakeComputeMs += Date.now() - bakeDecodeStart;

      if (nativeDecoded) {
        checkCancelled();
        const bakePixelStart = Date.now();
        const mapping = buildSourceToFieldAffine({
          sourceSize: {
            width: nativeDecoded.width,
            height: nativeDecoded.height,
          },
          targetRegion,
          clampedBounds: clamped,
          fitMode,
          frameSize: {
            width: registrationReference.width,
            height: registrationReference.height,
          },
          globalTransform:
            applyGlobalTransform && registrationResult?.success
              ? registrationResult.transform
              : null,
        });
        const det = mapping.uAx * mapping.vAy - mapping.uAy * mapping.vAx;
        if (Number.isFinite(det) && Math.abs(det) > 1e-12) {
          const compactInput = stripOpaqueAlpha(nativeDecoded.rgba, 4);
          const scaledLocalInput = acceptedLocalDeformation
            ? {
                deformation: scaleLocalDeformation(
                  localDeformation!,
                  localDeformationScale!,
                ),
                frameWidth: registrationReference.width,
                frameHeight: registrationReference.height,
              }
            : null;
          const bakedPixels = applyOpticalFlowAndSpatialHarmonizationMapped(
            compactInput.data,
            nativeDecoded.width,
            nativeDecoded.height,
            compactInput.channels,
            mapping,
            acceptedOpticalFlow ? opticalFlowField : null,
            acceptedSpatialField ? spatialField : null,
            acceptedSpatialField ? photometric : null,
            scaledLocalInput,
          );
          bakeComputeMs += Date.now() - bakePixelStart;

          await yieldToUi();
          checkCancelled();

          const encodeStart = Date.now();
          const encoded = encodeCompressedPng(
            bakedPixels,
            nativeDecoded.width,
            nativeDecoded.height,
            compactInput.channels,
            1,
          );
          bakeComputeMs += Date.now() - encodeStart;

          preBakedSmartObject = true;
          localDeformationPreBaked = acceptedLocalDeformation;
          overrideBytes = encoded;
          overrideExtension = "png";
        }
      }
      timing.bakeMs = bakeComputeMs;
    }
  }

  timing.precomputeTotalMs = Date.now() - totalStart;
  return {
    mode: "in_memory",
    registrationResult,
    applyGlobalTransform,
    localDeformation,
    localDeformationScale,
    opticalFlowField,
    photometric,
    spatialField,
    colorSkipReason,
    colorMode,
    selectiveComposite,
    preBakedSmartObject,
    localDeformationPreBaked,
    overrideBytes,
    overrideExtension,
    timing,
  };
}
