import type { RegistrationFrame, SimilarityTransform } from "./types";
import { quickselect } from "./quickselect";
import {
  PHOTOMETRIC_CURVE_KNOTS,
  buildAffineCurvePoints,
  buildCurveLut,
  determinant3x3,
  oklabDiffFromRgbInto,
  rgbToOklabInto,
  sampleLut,
  sanitizeCurvePoints,
  type CurvePoint,
  type PhotometricColorMatrix,
} from "./photometric-curves";

export type PhotometricCorrectionScope = "auto" | "luminance" | "color";
export type PhotometricModelKind = "identity" | "luminance" | "rgb" | "curve";

interface ColorSample {
  x: number;
  y: number;
  reference: [number, number, number];
  moving: [number, number, number];
  movingLuma: number;
  lumaBin: number;
  priorWeight: number;
  isSeam: boolean;
  validation: boolean;
  excluded: boolean;
  weight: number;
}

interface AffineCandidate {
  kind: "luminance" | "rgb";
  gains: [number, number, number];
  biases: [number, number, number];
}

export interface PreparedSmoothedFrame {
  width: number;
  height: number;
  rgb: Float32Array;
  gradient: Float32Array;
  unclippedMask: Uint8Array;
  validMask?: Uint8Array;
}

export type PreparedFrame = PreparedSmoothedFrame;

export interface PreparedSmoothedFramePair {
  refPrepared: PreparedSmoothedFrame;
  movPrepared: PreparedSmoothedFrame;
}

export interface FastAffinePhotometricOptions {
  transform?: SimilarityTransform;
  prepared?: PreparedSmoothedFramePair;
  /** Target sample budget (defaults to 16_000 for fast change-mask estimation). */
  maxSamples?: number;
}

interface ToneBandMetrics {
  count: number;
  rmse: number;
  oklabRmse: number;
}

interface EvaluationMetrics {
  rmse: number;
  oklabRmse: number;
  seamRmse: number;
  count: number;
  clipping: number;
  bands: [ToneBandMetrics, ToneBandMetrics, ToneBandMetrics];
  shadowChromaBias: number;
}

export interface PhotometricModel {
  /** Apply reference ~= gain * moving + bias (also serves as affine summary for curve mode). */
  gains: [number, number, number];
  biases: [number, number, number];
  kind: PhotometricModelKind;
  /** Validated 9-knot smooth monotone R/G/B curves when kind === "curve". */
  channelCurves?: [CurvePoint[], CurvePoint[], CurvePoint[]];
  /** Optional validated 3x3 + offset cross-channel matrix applied after Curves. */
  colorMatrix?: PhotometricColorMatrix;
  accepted: boolean;
  rejectionReason?: string;
  brightnessGain: number;
  brightnessBias: number;
  saturationScale: number;
  /** Validation sRGB RMSE after the selected mapping. */
  rmse: number;
  baselineRmse: number;
  /** Perceptual OKLab validation RMSE (scaled by 100). */
  oklabRmse?: number;
  baselineOklabRmse?: number;
  /** Outer seam-ring validation RMSE. */
  seamRmse?: number;
  baselineSeamRmse?: number;
  validationImprovement: number;
  outlierFraction: number;
  excludedFraction: number;
  validationSamples: number;
  iterations: number;
  samples: number;
}

const MAX_SAMPLES = 16_000;
const MIN_VALIDATION_SAMPLES = 96;
const MAX_EXCLUDED_FRACTION = 0.68;
const LUMINANCE_WEIGHTS = [0.299, 0.587, 0.114] as const;
const CURVE_MAX_DEVIATION = 52;
const CURVE_MIN_SLOPE = 0.42;
const CURVE_MAX_SLOPE = 1.78;
const LUMA_STRAT_BINS = 8;
const LUMA_STRAT_MIN_SCALE = 0.35;
const LUMA_STRAT_MAX_SCALE = 5.0;
const SHADOW_LUMA_MAX = 85;
const MIDTONE_LUMA_MAX = 170;
const MIN_TONE_BAND_SAMPLES = 32;
const MAX_BAND_OKLAB_REGRESSION_ABS = 0.35;
const MAX_BAND_OKLAB_REGRESSION_REL = 0.15;
const MAX_SHADOW_CHROMA_BIAS_REGRESSION = 0.6;
const CURVE_WORST_BAND_PRIORITY_GAIN = 0.35;

function sampleLuma(rgb: readonly [number, number, number]): number {
  return (
    rgb[0] * LUMINANCE_WEIGHTS[0] +
    rgb[1] * LUMINANCE_WEIGHTS[1] +
    rgb[2] * LUMINANCE_WEIGHTS[2]
  );
}

function lumaToBin(luma: number): number {
  const bin = Math.floor((luma / 256) * LUMA_STRAT_BINS);
  return bin < 0 ? 0 : bin >= LUMA_STRAT_BINS ? LUMA_STRAT_BINS - 1 : bin;
}

/** Compute 8-bin luminance stratification weights so a dominant flat highlight
 * (e.g., 85% blue sky) cannot drown out textured shadow regions (e.g., 15% dark
 * buildings), plus the raw shadow weight fraction for dark-support regularization. */
function computeLumaStratification(
  active: readonly ColorSample[],
  weights?: Float64Array,
): { scales: Float64Array; rawShadowFrac: number; totalWeight: number } {
  const binTotals = new Float64Array(LUMA_STRAT_BINS);
  const binCounts = new Int32Array(LUMA_STRAT_BINS);
  let totalWeight = 0;
  let shadowWeight = 0;

  for (let i = 0; i < active.length; i++) {
    const sample = active[i];
    const baseW = weights ? weights[i] : sample.weight;
    if (baseW <= 0) continue;
    const w = baseW * sample.priorWeight;
    if (w <= 0) continue;
    const bin = sample.lumaBin;
    binTotals[bin] += w;
    binCounts[bin]++;
    totalWeight += w;
    if (sample.movingLuma < SHADOW_LUMA_MAX) {
      shadowWeight += w;
    }
  }

  const scales = new Float64Array(LUMA_STRAT_BINS);
  scales.fill(1);
  if (totalWeight <= 1e-6) {
    return { scales, rawShadowFrac: 0, totalWeight: 0 };
  }

  let populatedBins = 0;
  const minPopWeight = totalWeight * 0.005;
  for (let b = 0; b < LUMA_STRAT_BINS; b++) {
    if (binCounts[b] >= 4 && binTotals[b] >= minPopWeight) {
      populatedBins++;
    }
  }
  const meanBinWeight = totalWeight / Math.max(1, populatedBins);
  for (let b = 0; b < LUMA_STRAT_BINS; b++) {
    if (binCounts[b] >= 4 && binTotals[b] >= minPopWeight) {
      scales[b] = clamp(
        meanBinWeight / binTotals[b],
        LUMA_STRAT_MIN_SCALE,
        LUMA_STRAT_MAX_SCALE,
      );
    }
  }

  return {
    scales,
    rawShadowFrac: shadowWeight / totalWeight,
    totalWeight,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Separable [1, 2, 1] Gaussian pre-smoothing + local gradient magnitude.
 * Removes high-frequency resampling/VAE micro-texture noise that otherwise
 * causes OLS regression dilution and false outlier inflation. */
export function prepareSmoothedFrame(
  frame: RegistrationFrame,
): PreparedSmoothedFrame {
  const { width, height, validMask, data, components } = frame;
  const count = width * height;
  const src = new Float32Array(count * 3);
  const unclippedMask = new Uint8Array(count);
  let allUnclipped = !validMask;

  if (components === 3) {
    for (let i = 0, o = 0; i < count; i++, o += 3) {
      const r = data[o];
      const g = data[o + 1];
      const b = data[o + 2];
      src[o] = r;
      src[o + 1] = g;
      src[o + 2] = b;
      if (
        (!validMask || validMask[i]) &&
        r > 1 &&
        r < 254 &&
        g > 1 &&
        g < 254 &&
        b > 1 &&
        b < 254
      ) {
        unclippedMask[i] = 1;
      } else {
        allUnclipped = false;
      }
    }
  } else if (components === 4) {
    for (let i = 0, srcOff = 0, dstOff = 0; i < count; i++, srcOff += 4, dstOff += 3) {
      const r = data[srcOff];
      const g = data[srcOff + 1];
      const b = data[srcOff + 2];
      src[dstOff] = r;
      src[dstOff + 1] = g;
      src[dstOff + 2] = b;
      if (
        (!validMask || validMask[i]) &&
        r > 1 &&
        r < 254 &&
        g > 1 &&
        g < 254 &&
        b > 1 &&
        b < 254
      ) {
        unclippedMask[i] = 1;
      } else {
        allUnclipped = false;
      }
    }
  } else if (components >= 3) {
    for (let i = 0; i < count; i++) {
      const srcOff = i * components;
      const dstOff = i * 3;
      const r = data[srcOff];
      const g = data[srcOff + 1];
      const b = data[srcOff + 2];
      src[dstOff] = r;
      src[dstOff + 1] = g;
      src[dstOff + 2] = b;
      if (
        (!validMask || validMask[i]) &&
        r > 1 &&
        r < 254 &&
        g > 1 &&
        g < 254 &&
        b > 1 &&
        b < 254
      ) {
        unclippedMask[i] = 1;
      } else {
        allUnclipped = false;
      }
    }
  } else {
    for (let i = 0; i < count; i++) {
      const v = data[i * components];
      const dstOff = i * 3;
      src[dstOff] = v;
      src[dstOff + 1] = v;
      src[dstOff + 2] = v;
      if ((!validMask || validMask[i]) && v > 1 && v < 254) {
        unclippedMask[i] = 1;
      } else {
        allUnclipped = false;
      }
    }
  }

  let rgb = src;
  if (width >= 8 && height >= 8) {
    const vert = new Float32Array(count * 3);
    const w3 = width * 3;
    let prevH = new Float32Array(w3);
    let currH = new Float32Array(w3);
    let nextH = new Float32Array(w3);
    const lastX = width - 1;
    const lo = lastX * 3;

    if (allUnclipped) {
      currH[0] = (src[0] * 3 + src[3]) * 0.25;
      currH[1] = (src[1] * 3 + src[4]) * 0.25;
      currH[2] = (src[2] * 3 + src[5]) * 0.25;
      for (let x = 1, o = 3; x < lastX; x++, o += 3) {
        currH[o] = (src[o - 3] + src[o] * 2 + src[o + 3]) * 0.25;
        currH[o + 1] = (src[o - 2] + src[o + 1] * 2 + src[o + 4]) * 0.25;
        currH[o + 2] = (src[o - 1] + src[o + 2] * 2 + src[o + 5]) * 0.25;
      }
      currH[lo] = (src[lo - 3] + src[lo] * 3) * 0.25;
      currH[lo + 1] = (src[lo - 2] + src[lo + 1] * 3) * 0.25;
      currH[lo + 2] = (src[lo - 1] + src[lo + 2] * 3) * 0.25;
      prevH.set(currH);

      for (let y = 0; y < height; y++) {
        if (y + 1 < height) {
          const sRow = (y + 1) * w3;
          nextH[0] = (src[sRow] * 3 + src[sRow + 3]) * 0.25;
          nextH[1] = (src[sRow + 1] * 3 + src[sRow + 4]) * 0.25;
          nextH[2] = (src[sRow + 2] * 3 + src[sRow + 5]) * 0.25;
          for (let x = 1, o = 3; x < lastX; x++, o += 3) {
            const s = sRow + o;
            nextH[o] = (src[s - 3] + src[s] * 2 + src[s + 3]) * 0.25;
            nextH[o + 1] = (src[s - 2] + src[s + 1] * 2 + src[s + 4]) * 0.25;
            nextH[o + 2] = (src[s - 1] + src[s + 2] * 2 + src[s + 5]) * 0.25;
          }
          const sl = sRow + lo;
          nextH[lo] = (src[sl - 3] + src[sl] * 3) * 0.25;
          nextH[lo + 1] = (src[sl - 2] + src[sl + 1] * 3) * 0.25;
          nextH[lo + 2] = (src[sl - 1] + src[sl + 2] * 3) * 0.25;
        } else {
          nextH = currH;
        }
        const dRow = y * w3;
        for (let i = 0; i < w3; i++) {
          vert[dRow + i] = (prevH[i] + currH[i] * 2 + nextH[i]) * 0.25;
        }
        const tmp = prevH;
        prevH = currH;
        currH = nextH;
        nextH = tmp;
      }
    } else {
      const invW = new Float32Array([0, 1, 0.5, 1 / 3, 0.25]);
      for (let x = 0; x < width; x++) {
        const x3 = x * 3;
        if (validMask && !validMask[x]) continue;
        const left = x > 0 ? x - 1 : x;
        const right = x < lastX ? x + 1 : x;
        const wL = unclippedMask[left];
        const wR = unclippedMask[right];
        const wC = unclippedMask[x] << 1;
        const wSum = wL + wC + wR;
        if (wSum === 4) {
          const oL = left * 3;
          const oR = right * 3;
          currH[x3] = (src[oL] + src[x3] * 2 + src[oR]) * 0.25;
          currH[x3 + 1] = (src[oL + 1] + src[x3 + 1] * 2 + src[oR + 1]) * 0.25;
          currH[x3 + 2] = (src[oL + 2] + src[x3 + 2] * 2 + src[oR + 2]) * 0.25;
        } else if (wSum === 0) {
          currH[x3] = src[x3];
          currH[x3 + 1] = src[x3 + 1];
          currH[x3 + 2] = src[x3 + 2];
        } else {
          const scale = invW[wSum];
          const oL = left * 3;
          const oR = right * 3;
          currH[x3] = (src[oL] * wL + src[x3] * wC + src[oR] * wR) * scale;
          currH[x3 + 1] =
            (src[oL + 1] * wL + src[x3 + 1] * wC + src[oR + 1] * wR) * scale;
          currH[x3 + 2] =
            (src[oL + 2] * wL + src[x3 + 2] * wC + src[oR + 2] * wR) * scale;
        }
      }
      prevH.set(currH);

      for (let y = 0; y < height; y++) {
        const yUp = y > 0 ? y - 1 : 0;
        const yDn = y + 1 < height ? y + 1 : y;
        if (y + 1 < height) {
          const nextRow = (y + 1) * width;
          for (let x = 0; x < width; x++) {
            const idx = nextRow + x;
            const x3 = x * 3;
            if (validMask && !validMask[idx]) {
              nextH[x3] = 0;
              nextH[x3 + 1] = 0;
              nextH[x3 + 2] = 0;
              continue;
            }
            const left = x > 0 ? idx - 1 : idx;
            const right = x < lastX ? idx + 1 : idx;
            const wL = unclippedMask[left];
            const wR = unclippedMask[right];
            const wC = unclippedMask[idx] << 1;
            const wSum = wL + wC + wR;
            const oC = idx * 3;
            if (wSum === 4) {
              const oL = left * 3;
              const oR = right * 3;
              nextH[x3] = (src[oL] + src[oC] * 2 + src[oR]) * 0.25;
              nextH[x3 + 1] = (src[oL + 1] + src[oC + 1] * 2 + src[oR + 1]) * 0.25;
              nextH[x3 + 2] = (src[oL + 2] + src[oC + 2] * 2 + src[oR + 2]) * 0.25;
            } else if (wSum === 0) {
              nextH[x3] = src[oC];
              nextH[x3 + 1] = src[oC + 1];
              nextH[x3 + 2] = src[oC + 2];
            } else {
              const scale = invW[wSum];
              const oL = left * 3;
              const oR = right * 3;
              nextH[x3] = (src[oL] * wL + src[oC] * wC + src[oR] * wR) * scale;
              nextH[x3 + 1] =
                (src[oL + 1] * wL + src[oC + 1] * wC + src[oR + 1] * wR) * scale;
              nextH[x3 + 2] =
                (src[oL + 2] * wL + src[oC + 2] * wC + src[oR + 2] * wR) * scale;
            }
          }
        } else {
          nextH = currH;
        }
        const row = y * width;
        const upRow = yUp * width;
        const dnRow = yDn * width;
        const dRow = row * 3;
        for (let x = 0; x < width; x++) {
          const idx = row + x;
          if (validMask && !validMask[idx]) continue;
          const x3 = x * 3;
          const wU = unclippedMask[upRow + x];
          const wD = unclippedMask[dnRow + x];
          const wC = unclippedMask[idx] << 1;
          const wSum = wU + wC + wD;
          const oC = dRow + x3;
          if (wSum === 4) {
            vert[oC] = (prevH[x3] + currH[x3] * 2 + nextH[x3]) * 0.25;
            vert[oC + 1] =
              (prevH[x3 + 1] + currH[x3 + 1] * 2 + nextH[x3 + 1]) * 0.25;
            vert[oC + 2] =
              (prevH[x3 + 2] + currH[x3 + 2] * 2 + nextH[x3 + 2]) * 0.25;
          } else if (wSum === 0) {
            vert[oC] = currH[x3];
            vert[oC + 1] = currH[x3 + 1];
            vert[oC + 2] = currH[x3 + 2];
          } else {
            const scale = invW[wSum];
            vert[oC] = (prevH[x3] * wU + currH[x3] * wC + nextH[x3] * wD) * scale;
            vert[oC + 1] =
              (prevH[x3 + 1] * wU + currH[x3 + 1] * wC + nextH[x3 + 1] * wD) *
              scale;
            vert[oC + 2] =
              (prevH[x3 + 2] * wU + currH[x3 + 2] * wC + nextH[x3 + 2] * wD) *
              scale;
          }
        }
        const tmp = prevH;
        prevH = currH;
        currH = nextH;
        nextH = tmp;
      }
    }
    rgb = vert;
  }

  const gradient = new Float32Array(count);
  const w3 = width * 3;
  const inv3 = 1 / 3;
  if (!validMask) {
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        const c = idx * 3;
        const l = c - 3;
        const r = c + 3;
        const u = c - w3;
        const d = c + w3;
        const dx0 = (rgb[r] - rgb[l]) * 0.5;
        const dy0 = (rgb[d] - rgb[u]) * 0.5;
        const dx1 = (rgb[r + 1] - rgb[l + 1]) * 0.5;
        const dy1 = (rgb[d + 1] - rgb[u + 1]) * 0.5;
        const dx2 = (rgb[r + 2] - rgb[l + 2]) * 0.5;
        const dy2 = (rgb[d + 2] - rgb[u + 2]) * 0.5;
        gradient[idx] =
          (Math.sqrt(dx0 * dx0 + dy0 * dy0) +
            Math.sqrt(dx1 * dx1 + dy1 * dy1) +
            Math.sqrt(dx2 * dx2 + dy2 * dy2)) *
          inv3;
      }
    }
  } else {
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        if (!validMask[idx]) continue;
        const c = idx * 3;
        const l = c - 3;
        const r = c + 3;
        const u = c - w3;
        const d = c + w3;
        const dx0 = (rgb[r] - rgb[l]) * 0.5;
        const dy0 = (rgb[d] - rgb[u]) * 0.5;
        const dx1 = (rgb[r + 1] - rgb[l + 1]) * 0.5;
        const dy1 = (rgb[d + 1] - rgb[u + 1]) * 0.5;
        const dx2 = (rgb[r + 2] - rgb[l + 2]) * 0.5;
        const dy2 = (rgb[d + 2] - rgb[u + 2]) * 0.5;
        gradient[idx] =
          (Math.sqrt(dx0 * dx0 + dy0 * dy0) +
            Math.sqrt(dx1 * dx1 + dy1 * dy1) +
            Math.sqrt(dx2 * dx2 + dy2 * dy2)) *
          inv3;
      }
    }
  }

  return { width, height, rgb, gradient, unclippedMask, validMask };
}

function residual(
  sample: ColorSample,
  gains: readonly number[],
  biases: readonly number[],
): number {
  const e0 = sample.reference[0] - (gains[0] * sample.moving[0] + biases[0]);
  const e1 = sample.reference[1] - (gains[1] * sample.moving[1] + biases[1]);
  const e2 = sample.reference[2] - (gains[2] * sample.moving[2] + biases[2]);
  return Math.sqrt((e0 * e0 + e1 * e1 + e2 * e2) * (1 / 3));
}

/** Solve a small dense linear system Ax = b via Gaussian elimination with partial pivoting. */
function solveLinearSystem(matrix: Float64Array, rhs: Float64Array, n: number): Float64Array | null {
  const a = new Float64Array(matrix);
  const b = new Float64Array(rhs);
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(a[col * n + col]);
    for (let row = col + 1; row < n; row++) {
      const candidate = Math.abs(a[row * n + col]);
      if (candidate > pivotAbs) {
        pivotAbs = candidate;
        pivotRow = row;
      }
    }
    if (pivotAbs < 1e-12) return null;
    if (pivotRow !== col) {
      for (let k = col; k < n; k++) {
        const tmp = a[col * n + k];
        a[col * n + k] = a[pivotRow * n + k];
        a[pivotRow * n + k] = tmp;
      }
      const tmpB = b[col];
      b[col] = b[pivotRow];
      b[pivotRow] = tmpB;
    }
    const diag = a[col * n + col];
    for (let row = col + 1; row < n; row++) {
      const factor = a[row * n + col] / diag;
      if (factor === 0) continue;
      for (let k = col + 1; k < n; k++) {
        a[row * n + k] -= factor * a[col * n + k];
      }
      b[row] -= factor * b[col];
    }
  }
  const x = new Float64Array(n);
  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row];
    for (let k = row + 1; k < n; k++) {
      sum -= a[row * n + k] * x[k];
    }
    x[row] = sum / a[row * n + row];
    if (!Number.isFinite(x[row])) return null;
  }
  return x;
}

interface SolvedAffineChannel {
  gain: number;
  bias: number;
  sx: number;
  sxx: number;
  sxy: number;
  darkPriorRisk: number;
}

function solveAffine(
  active: readonly ColorSample[],
  channel: number | null,
  lumaScales: Float64Array,
  rawShadowFrac: number,
): SolvedAffineChannel {
  let sw = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < active.length; i++) {
    const sample = active[i];
    if (sample.weight <= 0) continue;
    const weight = sample.weight * sample.priorWeight * lumaScales[sample.lumaBin];
    if (weight <= 0) continue;
    if (channel === null) {
      for (let current = 0; current < 3; current++) {
        const x = sample.moving[current];
        const y = sample.reference[current];
        sw += weight;
        sx += weight * x;
        sy += weight * y;
        sxx += weight * x * x;
        sxy += weight * x * y;
      }
    } else {
      const x = sample.moving[channel];
      const y = sample.reference[channel];
      sw += weight;
      sx += weight * x;
      sy += weight * y;
      sxx += weight * x * x;
      sxy += weight * x * y;
    }
  }
  if (sw <= 1e-6) {
    return { gain: 1, bias: 0, sx: 0, sxx: 0, sxy: 0, darkPriorRisk: 0 };
  }

  // Gentle black-point prior when shadows are sparse or highlights dominate,
  // preventing high-leverage (gain > 1, bias << 0) extrapolation into dark grays.
  const meanX = sx / sw;
  const lowSupportDeficit = clamp((0.2 - rawShadowFrac) / 0.2, 0, 1);
  const highMeanFactor = clamp((meanX - 135) / 65, 0, 1);
  const darkPriorRisk = Math.max(
    lowSupportDeficit,
    highMeanFactor * (1 - clamp(rawShadowFrac / 0.35, 0, 1)),
  );
  const zeroPrior =
    sw *
    (channel === null
      ? 0.0002 + 0.01 * darkPriorRisk
      : 0.0005 + 0.04 * darkPriorRisk);
  const swReg = sw + zeroPrior;
  const denominator = swReg * sxx - sx * sx;
  if (Math.abs(denominator) < 1e-6) {
    return { gain: 1, bias: 0, sx, sxx, sxy, darkPriorRisk };
  }
  return {
    gain: clamp((swReg * sxy - sx * sy) / denominator, 0.65, 1.5),
    bias: clamp((sy * sxx - sx * sxy) / denominator, -48, 48),
    sx,
    sxx,
    sxy,
    darkPriorRisk,
  };
}

function finalizeSolvedAffineChannel(
  sw: number,
  sx: number,
  sy: number,
  sxx: number,
  sxy: number,
  rawShadowFrac: number,
): SolvedAffineChannel {
  if (sw <= 1e-6) {
    return { gain: 1, bias: 0, sx: 0, sxx: 0, sxy: 0, darkPriorRisk: 0 };
  }
  const meanX = sx / sw;
  const lowSupportDeficit = clamp((0.2 - rawShadowFrac) / 0.2, 0, 1);
  const highMeanFactor = clamp((meanX - 135) / 65, 0, 1);
  const darkPriorRisk = Math.max(
    lowSupportDeficit,
    highMeanFactor * (1 - clamp(rawShadowFrac / 0.35, 0, 1)),
  );
  const zeroPrior = sw * (0.0005 + 0.04 * darkPriorRisk);
  const swReg = sw + zeroPrior;
  const denominator = swReg * sxx - sx * sx;
  if (Math.abs(denominator) < 1e-6) {
    return { gain: 1, bias: 0, sx, sxx, sxy, darkPriorRisk };
  }
  return {
    gain: clamp((swReg * sxy - sx * sy) / denominator, 0.65, 1.5),
    bias: clamp((sy * sxx - sx * sxy) / denominator, -48, 48),
    sx,
    sxx,
    sxy,
    darkPriorRisk,
  };
}

function solveRgbAffine(
  active: readonly ColorSample[],
  lumaScales: Float64Array,
  rawShadowFrac: number,
): { gains: [number, number, number]; biases: [number, number, number] } {
  // Single pass over active samples for all 3 RGB channels simultaneously.
  let sw = 0;
  let sx0 = 0;
  let sy0 = 0;
  let sxx0 = 0;
  let sxy0 = 0;
  let sx1 = 0;
  let sy1 = 0;
  let sxx1 = 0;
  let sxy1 = 0;
  let sx2 = 0;
  let sy2 = 0;
  let sxx2 = 0;
  let sxy2 = 0;
  for (let i = 0; i < active.length; i++) {
    const sample = active[i];
    if (sample.weight <= 0) continue;
    const w = sample.weight * sample.priorWeight * lumaScales[sample.lumaBin];
    if (w <= 0) continue;
    sw += w;
    const x0 = sample.moving[0];
    const y0 = sample.reference[0];
    sx0 += w * x0;
    sy0 += w * y0;
    sxx0 += w * x0 * x0;
    sxy0 += w * x0 * y0;
    const x1 = sample.moving[1];
    const y1 = sample.reference[1];
    sx1 += w * x1;
    sy1 += w * y1;
    sxx1 += w * x1 * x1;
    sxy1 += w * x1 * y1;
    const x2 = sample.moving[2];
    const y2 = sample.reference[2];
    sx2 += w * x2;
    sy2 += w * y2;
    sxx2 += w * x2 * x2;
    sxy2 += w * x2 * y2;
  }
  const f0 = finalizeSolvedAffineChannel(sw, sx0, sy0, sxx0, sxy0, rawShadowFrac);
  const f1 = finalizeSolvedAffineChannel(sw, sx1, sy1, sxx1, sxy1, rawShadowFrac);
  const f2 = finalizeSolvedAffineChannel(sw, sx2, sy2, sxx2, sxy2, rawShadowFrac);
  const fits = [f0, f1, f2] as const;

  const meanBias = (f0.bias + f1.bias + f2.bias) / 3;
  const risk = Math.max(f0.darkPriorRisk, f1.darkPriorRisk, f2.darkPriorRisk);
  // Constrain per-channel intercept spread |bias_c - meanBias| when shadow
  // support is weak so neutral dark areas are not pushed green/yellow.
  const maxBiasSpread = 22 - 17 * risk;

  const gains: [number, number, number] = [f0.gain, f1.gain, f2.gain];
  const biases: [number, number, number] = [f0.bias, f1.bias, f2.bias];
  for (let c = 0; c < 3; c++) {
    const f = fits[c];
    const dev = f.bias - meanBias;
    if (Math.abs(dev) > maxBiasSpread) {
      const clampedBias = clamp(
        meanBias + clamp(dev, -maxBiasSpread, maxBiasSpread),
        -48,
        48,
      );
      biases[c] = clampedBias;
      if (f.sxx > 1e-6) {
        gains[c] = clamp((f.sxy - clampedBias * f.sx) / f.sxx, 0.65, 1.5);
      }
    }
  }
  return { gains, biases };
}

function solveSubsetAffine(
  subset: readonly ColorSample[],
  channel: number | null,
): { gain: number; bias: number } {
  let sw = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (const sample of subset) {
    const channels = channel === null ? [0, 1, 2] : [channel];
    for (const current of channels) {
      const x = sample.moving[current];
      const y = sample.reference[current];
      sw += 1;
      sx += x;
      sy += y;
      sxx += x * x;
      sxy += x * y;
    }
  }
  const denominator = sw * sxx - sx * sx;
  if (sw <= 0 || Math.abs(denominator) < 1e-6) {
    return {
      gain: 1,
      bias: sw > 0 ? clamp((sy - sx) / sw, -48, 48) : 0,
    };
  }
  return {
    gain: clamp((sw * sxy - sx * sy) / denominator, 0.65, 1.5),
    bias: clamp((sy * sxx - sx * sxy) / denominator, -48, 48),
  };
}

function candidateFromSubset(
  subset: readonly ColorSample[],
  kind: AffineCandidate["kind"],
): AffineCandidate {
  if (kind === "luminance") {
    const fit = solveSubsetAffine(subset, null);
    return {
      kind,
      gains: [fit.gain, fit.gain, fit.gain],
      biases: [fit.bias, fit.bias, fit.bias],
    };
  }
  const fits = [0, 1, 2].map((channel) => solveSubsetAffine(subset, channel));
  return {
    kind,
    gains: fits.map((fit) => fit.gain) as [number, number, number],
    biases: fits.map((fit) => fit.bias) as [number, number, number],
  };
}

function candidateFromPair(
  a: ColorSample,
  b: ColorSample,
  kind: AffineCandidate["kind"],
): AffineCandidate {
  if (kind === "luminance") {
    return candidateFromSubset([a, b], "luminance");
  }
  const gains: [number, number, number] = [1, 1, 1];
  const biases: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const dx = b.moving[c] - a.moving[c];
    if (Math.abs(dx) >= 12) {
      const gain = clamp((b.reference[c] - a.reference[c]) / dx, 0.65, 1.5);
      const bias = clamp(
        0.5 *
          (a.reference[c] -
            gain * a.moving[c] +
            (b.reference[c] - gain * b.moving[c])),
        -48,
        48,
      );
      gains[c] = gain;
      biases[c] = bias;
    } else {
      gains[c] = 1;
      biases[c] = clamp(
        0.5 * (a.reference[c] - a.moving[c] + (b.reference[c] - b.moving[c])),
        -48,
        48,
      );
    }
  }
  return { kind, gains, biases };
}

/** Deterministic high-breakdown MSAC seed so local edits covering >50% of the
 * selection cannot pull the initial photometric fit off the unchanged core. */
function seedCandidate(
  active: readonly ColorSample[],
  kind: AffineCandidate["kind"],
  width: number,
  height: number,
): AffineCandidate {
  const candidates: AffineCandidate[] = [
    { kind, gains: [1, 1, 1], biases: [0, 0, 0] },
    candidateFromSubset(active, kind),
  ];

  // Selection margins are usually unchanged context in local Photoshop edits.
  const marginX = width * 0.18;
  const marginY = height * 0.18;
  const strips = [
    active.filter((s) => s.y < marginY),
    active.filter((s) => s.y > height - marginY),
    active.filter((s) => s.x < marginX),
    active.filter((s) => s.x > width - marginX),
    active.filter((s) => s.isSeam),
  ];
  for (const strip of strips) {
    if (strip.length >= 8) {
      candidates.push(candidateFromSubset(strip, kind));
    }
  }

  // Deterministic prime-step pairs provide >99.9% hit rate up to 65% edited area.
  const n = active.length;
  if (n >= 4) {
    const pairCount = 48;
    const strideA = Math.max(1, Math.floor(n / pairCount));
    const offsetB = Math.max(1, Math.floor(n * 0.37));
    for (let k = 0; k < pairCount; k++) {
      const idxA = (k * strideA + k * 13) % n;
      const idxB = (idxA + offsetB + k * 29) % n;
      if (idxA === idxB) continue;
      candidates.push(candidateFromPair(active[idxA], active[idxB], kind));
    }
  }

  const evalStride = Math.max(1, Math.floor(n / 600));
  const evalSamples: ColorSample[] = [];
  for (let i = 0; i < n; i += evalStride) {
    evalSamples.push(active[i]);
  }
  const capSq = 10 * 10;
  let best = candidates[0];
  let bestLoss = Infinity;
  for (const candidate of candidates) {
    let loss = 0;
    for (const sample of evalSamples) {
      const err = residual(sample, candidate.gains, candidate.biases);
      const errSq = err * err;
      loss += errSq < capSq ? errSq : capSq;
    }
    if (loss < bestLoss) {
      bestLoss = loss;
      best = candidate;
    }
  }
  return best;
}

function fitAffineCandidate(
  samples: ColorSample[],
  kind: AffineCandidate["kind"],
  width: number,
  height: number,
): AffineCandidate {
  const active = samples.filter(
    (sample) => !sample.validation && !sample.excluded,
  );
  if (!active.length) {
    return { kind, gains: [1, 1, 1], biases: [0, 0, 0] };
  }
  const seed = seedCandidate(active, kind, width, height);
  let gains: [number, number, number] = [...seed.gains];
  let biases: [number, number, number] = [...seed.biases];

  const nActive = active.length;
  const residualsBuf = new Float64Array(nActive);
  const scratchBuf = new Float64Array(nActive);
  const k25 = Math.min(nActive - 1, Math.max(0, Math.floor((nActive - 1) * 0.25)));
  const k50 = Math.min(nActive - 1, Math.max(0, Math.floor((nActive - 1) * 0.5)));

  const updateWeights = () => {
    for (let index = 0; index < nActive; index++) {
      const err = residual(active[index], gains, biases);
      residualsBuf[index] = err;
      scratchBuf[index] = err;
    }
    const q25 = quickselect(scratchBuf, k25, 0, nActive - 1);
    const cutoff = Math.max(10, q25 * 3.5);
    let positiveCount = 0;
    for (let index = 0; index < nActive; index++) {
      const error = residualsBuf[index];
      if (error >= cutoff) {
        active[index].weight = 0;
      } else {
        const ratio = error / cutoff;
        const w = (1 - ratio * ratio) * (1 - ratio * ratio);
        active[index].weight = w;
        if (w > 0) positiveCount++;
      }
    }
    if (positiveCount < 8) {
      const q50 = quickselect(scratchBuf, k50, k25, nActive - 1);
      const fallbackDelta = Math.max(3, q50 * 1.5);
      for (let index = 0; index < nActive; index++) {
        const error = residualsBuf[index];
        active[index].weight =
          error <= fallbackDelta
            ? 1
            : fallbackDelta / Math.max(fallbackDelta, error);
      }
    }
  };

  for (const sample of samples) {
    sample.weight = 0;
  }
  updateWeights();

  for (let iteration = 0; iteration < 5; iteration++) {
    const prevG0 = gains[0];
    const prevG1 = gains[1];
    const prevG2 = gains[2];
    const prevB0 = biases[0];
    const prevB1 = biases[1];
    const prevB2 = biases[2];
    const { scales, rawShadowFrac } = computeLumaStratification(active);
    if (kind === "luminance") {
      const fit = solveAffine(active, null, scales, rawShadowFrac);
      gains = [fit.gain, fit.gain, fit.gain];
      biases = [fit.bias, fit.bias, fit.bias];
    } else {
      const fit = solveRgbAffine(active, scales, rawShadowFrac);
      gains = fit.gains;
      biases = fit.biases;
    }
    if (
      iteration >= 1 &&
      Math.abs(gains[0] - prevG0) < 1e-4 &&
      Math.abs(gains[1] - prevG1) < 1e-4 &&
      Math.abs(gains[2] - prevG2) < 1e-4 &&
      Math.abs(biases[0] - prevB0) < 0.02 &&
      Math.abs(biases[1] - prevB1) < 0.02 &&
      Math.abs(biases[2] - prevB2) < 0.02
    ) {
      break;
    }
    if (iteration < 4) {
      updateWeights();
    }
  }
  return { kind, gains, biases };
}

/** Project knot outputs onto safe monotone slope & deviation constraints. */
function projectMonotoneCurve(
  values: Float64Array,
  knots: readonly number[],
): CurvePoint[] {
  const n = knots.length;
  const out = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    out[j] = clamp(
      values[j],
      Math.max(0, knots[j] - CURVE_MAX_DEVIATION),
      Math.min(255, knots[j] + CURVE_MAX_DEVIATION),
    );
  }
  // Alternating slope + box projection converges smoothly in <= 16 sweeps.
  for (let sweep = 0; sweep < 16; sweep++) {
    for (let j = 0; j < n - 1; j++) {
      const dx = knots[j + 1] - knots[j];
      const minStep = dx * CURVE_MIN_SLOPE;
      const maxStep = dx * CURVE_MAX_SLOPE;
      const diff = out[j + 1] - out[j];
      if (diff < minStep) {
        const fix = (minStep - diff) * 0.5;
        out[j] -= fix;
        out[j + 1] += fix;
      } else if (diff > maxStep) {
        const fix = (diff - maxStep) * 0.5;
        out[j] += fix;
        out[j + 1] -= fix;
      }
    }
    for (let j = 0; j < n; j++) {
      out[j] = clamp(
        out[j],
        Math.max(0, knots[j] - CURVE_MAX_DEVIATION),
        Math.min(255, knots[j] + CURVE_MAX_DEVIATION),
      );
    }
  }
  // Final forward pass guarantees strict non-decreasing monotonicity.
  for (let j = 1; j < n; j++) {
    if (out[j] < out[j - 1]) out[j] = out[j - 1];
  }
  return sanitizeCurvePoints(
    knots.map((input, j) => ({ input, output: Math.round(out[j]) })),
  );
}

interface MonotoneCurveFitOptions {
  /** Include Pass-0 excluded samples (used when breaking Pass-0 linear false exclusion). */
  ignoreExcluded?: boolean;
  /** Optional per-active-sample initial robust weights (length matches active training set). */
  initialWeights?: Float64Array;
}

/** Fit a smooth 9-knot monotone non-linear tone curve per R/G/B channel using
 * tone-stratified, low-gradient & seam-weighted Tikhonov-regularized least squares.
 * Anchors unobserved shadow/highlight tails to the shared luminance affine prior
 * decayed toward identity, rather than a potentially extrapolated per-channel line. */
function fitMonotoneCurveCandidate(
  samples: ColorSample[],
  luminancePrior: AffineCandidate,
  options?: MonotoneCurveFitOptions,
): [CurvePoint[], CurvePoint[], CurvePoint[]] | null {
  const ignoreExcluded = Boolean(options?.ignoreExcluded);
  const active = samples.filter(
    (sample) => !sample.validation && (ignoreExcluded || !sample.excluded),
  );
  const nActive = active.length;
  if (nActive < 48) return null;

  const knots = PHOTOMETRIC_CURVE_KNOTS;
  const kCount = knots.length;

  const lumGain =
    luminancePrior.gains[0] * LUMINANCE_WEIGHTS[0] +
    luminancePrior.gains[1] * LUMINANCE_WEIGHTS[1] +
    luminancePrior.gains[2] * LUMINANCE_WEIGHTS[2];
  const lumBias =
    luminancePrior.biases[0] * LUMINANCE_WEIGHTS[0] +
    luminancePrior.biases[1] * LUMINANCE_WEIGHTS[1] +
    luminancePrior.biases[2] * LUMINANCE_WEIGHTS[2];

  // Shared neutral anchor decayed smoothly toward identity at shadow/highlight tails.
  const neutralKnotPriors = new Float64Array(kCount);
  for (let j = 0; j < kCount; j++) {
    const k = knots[j];
    const lumMapped = clamp(lumGain * k + lumBias, 0, 255);
    const kNorm = k / 255;
    const tailBlend = Math.min(1, Math.min(kNorm, 1 - kNorm) / 0.25);
    neutralKnotPriors[j] = k + tailBlend * (lumMapped - k);
  }

  const weights = new Float64Array(nActive);
  if (options?.initialWeights && options.initialWeights.length === nActive) {
    weights.set(options.initialWeights);
  } else {
    weights.fill(1);
  }

  const residualsBuf = new Float64Array(nActive);
  const scratchBuf = new Float64Array(nActive);
  const k25 = Math.min(nActive - 1, Math.max(0, Math.floor((nActive - 1) * 0.25)));

  const solvePass = (): [CurvePoint[], CurvePoint[], CurvePoint[]] | null => {
    const { scales: binScales, totalWeight } = computeLumaStratification(
      active,
      weights,
    );
    if (totalWeight <= 1e-6) return null;

    // Accumulate all 3 channels' 9x9 normal equations in a single scan over active samples.
    const mats = [
      new Float64Array(kCount * kCount),
      new Float64Array(kCount * kCount),
      new Float64Array(kCount * kCount),
    ];
    const rhss = [
      new Float64Array(kCount),
      new Float64Array(kCount),
      new Float64Array(kCount),
    ];
    let weightSum = 0;
    const invSpan32 = 1 / 32;
    const invSpanLast = 1 / 31; // 255 - 224

    for (let i = 0; i < nActive; i++) {
      const sample = active[i];
      const baseW = weights[i];
      if (baseW <= 0) continue;
      const w = baseW * sample.priorWeight * binScales[sample.lumaBin];
      if (w <= 0) continue;
      weightSum += w;

      for (let channel = 0; channel < 3; channel++) {
        let x = sample.moving[channel];
        if (x < 0) x = 0;
        else if (x > 255) x = 255;
        const y = sample.reference[channel];
        const seg = x >= 224 ? 7 : x >> 5;
        const t =
          seg === 7
            ? (x - 224) * invSpanLast
            : (x - (seg << 5)) * invSpan32;
        const phi0 = 1 - t;
        const phi1 = t;
        const mat = mats[channel];
        const rhs = rhss[channel];
        const row0 = seg * kCount;
        const row1 = row0 + kCount;
        const w0 = w * phi0;
        const w1 = w * phi1;
        mat[row0 + seg] += w0 * phi0;
        mat[row0 + seg + 1] += w0 * phi1;
        mat[row1 + seg] += w1 * phi0;
        mat[row1 + seg + 1] += w1 * phi1;
        rhs[seg] += w0 * y;
        rhs[seg + 1] += w1 * y;
      }
    }
    if (weightSum <= 1e-6) return null;

    const lambdaSmooth = weightSum * 0.014;
    const lambdaAnchor = weightSum * 0.0022;
    const curves: CurvePoint[][] = [];
    for (let channel = 0; channel < 3; channel++) {
      const mat = mats[channel];
      const rhs = rhss[channel];

      // Second-difference smoothness penalty: prevents oscillation or banding.
      for (let j = 1; j < kCount - 1; j++) {
        const rPrev = (j - 1) * kCount;
        const rCurr = j * kCount;
        const rNext = (j + 1) * kCount;
        mat[rPrev + j - 1] += lambdaSmooth;
        mat[rPrev + j] -= 2 * lambdaSmooth;
        mat[rPrev + j + 1] += lambdaSmooth;
        mat[rCurr + j - 1] -= 2 * lambdaSmooth;
        mat[rCurr + j] += 4 * lambdaSmooth;
        mat[rCurr + j + 1] -= 2 * lambdaSmooth;
        mat[rNext + j - 1] += lambdaSmooth;
        mat[rNext + j] -= 2 * lambdaSmooth;
        mat[rNext + j + 1] += lambdaSmooth;
      }

      // Anchor unobserved tails toward the neutral luminance-to-identity prior.
      for (let j = 0; j < kCount; j++) {
        const priorVal = neutralKnotPriors[j];
        mat[j * kCount + j] += lambdaAnchor;
        rhs[j] += lambdaAnchor * priorVal;
      }

      const solved = solveLinearSystem(mat, rhs, kCount);
      if (!solved) return null;
      curves.push(projectMonotoneCurve(solved, knots));
    }

    return curves as [CurvePoint[], CurvePoint[], CurvePoint[]];
  };

  let curves = solvePass();
  if (!curves) return null;

  // One self-consistent IRLS refinement pass using the curve's own residuals so
  // isolated outliers are downweighted without discarding dark regions rejected by linear RGB.
  const lut0 = buildCurveLut(curves[0]);
  const lut1 = buildCurveLut(curves[1]);
  const lut2 = buildCurveLut(curves[2]);
  const inv3 = 1 / 3;
  for (let i = 0; i < nActive; i++) {
    const s = active[i];
    const e0 = s.reference[0] - sampleLut(lut0, s.moving[0]);
    const e1 = s.reference[1] - sampleLut(lut1, s.moving[1]);
    const e2 = s.reference[2] - sampleLut(lut2, s.moving[2]);
    const err = Math.sqrt((e0 * e0 + e1 * e1 + e2 * e2) * inv3);
    residualsBuf[i] = err;
    scratchBuf[i] = err;
  }
  const q25 = quickselect(scratchBuf, k25, 0, nActive - 1);
  const cutoff = Math.max(10, q25 * 3.5);
  let posCount = 0;
  for (let i = 0; i < nActive; i++) {
    const err = residualsBuf[i];
    if (err >= cutoff) {
      weights[i] = 0;
    } else {
      const ratio = err / cutoff;
      const t = 1 - ratio * ratio;
      weights[i] = t * t;
      if (weights[i] > 0) posCount++;
    }
  }
  if (posCount >= 48) {
    const refined = solvePass();
    if (refined) curves = refined;
  }

  return curves;
}

/** Fit a ridge-regularized 3x3 + offset color matrix on curve-corrected samples
 * to capture saturation loss and cross-channel hue shifts (Channel Mixer Smart Filter). */
function fitColorMatrixCandidate(
  samples: ColorSample[],
  stage1Luts: [Float32Array, Float32Array, Float32Array],
): PhotometricColorMatrix | null {
  const active = samples.filter(
    (sample) => !sample.validation && !sample.excluded,
  );
  const nActive = active.length;
  if (nActive < 64) return null;

  // Derive robust weights from Stage 1 residuals rather than stale affine weights.
  const residualsBuf = new Float64Array(nActive);
  const scratchBuf = new Float64Array(nActive);
  const weights = new Float64Array(nActive);
  const inv3 = 1 / 3;
  for (let i = 0; i < nActive; i++) {
    const s = active[i];
    const e0 = s.reference[0] - sampleLut(stage1Luts[0], s.moving[0]);
    const e1 = s.reference[1] - sampleLut(stage1Luts[1], s.moving[1]);
    const e2 = s.reference[2] - sampleLut(stage1Luts[2], s.moving[2]);
    const err = Math.sqrt((e0 * e0 + e1 * e1 + e2 * e2) * inv3);
    residualsBuf[i] = err;
    scratchBuf[i] = err;
  }
  const k25 = Math.min(nActive - 1, Math.max(0, Math.floor((nActive - 1) * 0.25)));
  const q25 = quickselect(scratchBuf, k25, 0, nActive - 1);
  const cutoff = Math.max(12, q25 * 4.0);
  let posCount = 0;
  for (let i = 0; i < nActive; i++) {
    const err = residualsBuf[i];
    if (err < cutoff) {
      const ratio = err / cutoff;
      const t = 1 - ratio * ratio;
      weights[i] = t * t;
      posCount++;
    }
  }
  if (posCount < 64) return null;

  const { scales: binScales } = computeLumaStratification(active, weights);

  const baseMat = new Float64Array(16);
  const rhsList = [new Float64Array(4), new Float64Array(4), new Float64Array(4)];
  const rhs0 = rhsList[0];
  const rhs1 = rhsList[1];
  const rhs2 = rhsList[2];
  const lut0 = stage1Luts[0];
  const lut1 = stage1Luts[1];
  const lut2 = stage1Luts[2];
  const inv255 = 1 / 255;
  let totalWeight = 0;
  let m00 = 0;
  let m01 = 0;
  let m02 = 0;
  let m03 = 0;
  let m11 = 0;
  let m12 = 0;
  let m13 = 0;
  let m22 = 0;
  let m23 = 0;

  for (let i = 0; i < nActive; i++) {
    const sample = active[i];
    const baseW = weights[i];
    if (baseW <= 0) continue;
    const w = baseW * sample.priorWeight * binScales[sample.lumaBin];
    if (w <= 0) continue;
    totalWeight += w;
    const u0 = sampleLut(lut0, sample.moving[0]) * inv255;
    const u1 = sampleLut(lut1, sample.moving[1]) * inv255;
    const u2 = sampleLut(lut2, sample.moving[2]) * inv255;
    const w0 = w * u0;
    const w1 = w * u1;
    const w2 = w * u2;
    m00 += w0 * u0;
    m01 += w0 * u1;
    m02 += w0 * u2;
    m03 += w0;
    m11 += w1 * u1;
    m12 += w1 * u2;
    m13 += w1;
    m22 += w2 * u2;
    m23 += w2;

    const r0 = sample.reference[0] * inv255;
    const r1 = sample.reference[1] * inv255;
    const r2 = sample.reference[2] * inv255;
    rhs0[0] += w0 * r0;
    rhs0[1] += w1 * r0;
    rhs0[2] += w2 * r0;
    rhs0[3] += w * r0;
    rhs1[0] += w0 * r1;
    rhs1[1] += w1 * r1;
    rhs1[2] += w2 * r1;
    rhs1[3] += w * r1;
    rhs2[0] += w0 * r2;
    rhs2[1] += w1 * r2;
    rhs2[2] += w2 * r2;
    rhs2[3] += w * r2;
  }
  if (totalWeight <= 1e-6) return null;
  baseMat[0] = m00;
  baseMat[1] = m01;
  baseMat[2] = m02;
  baseMat[3] = m03;
  baseMat[4] = m01;
  baseMat[5] = m11;
  baseMat[6] = m12;
  baseMat[7] = m13;
  baseMat[8] = m02;
  baseMat[9] = m12;
  baseMat[10] = m22;
  baseMat[11] = m23;
  baseMat[12] = m03;
  baseMat[13] = m13;
  baseMat[14] = m23;
  baseMat[15] = totalWeight;

  const lambdaDiag = totalWeight * 0.003;
  const lambdaOff = totalWeight * 0.005;
  const lambdaBias = totalWeight * 0.008;

  const rows: [
    [number, number, number],
    [number, number, number],
    [number, number, number],
  ] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  const offsets: [number, number, number] = [0, 0, 0];

  for (let ch = 0; ch < 3; ch++) {
    const mat = new Float64Array(baseMat);
    const rhs = new Float64Array(rhsList[ch]);
    for (let j = 0; j < 3; j++) {
      if (j === ch) {
        mat[j * 4 + j] += lambdaDiag;
        rhs[j] += lambdaDiag; // pull diagonal toward 1
      } else {
        mat[j * 4 + j] += lambdaOff; // pull off-diagonals toward 0
      }
    }
    mat[3 * 4 + 3] += lambdaBias;

    const solved = solveLinearSystem(mat, rhs, 4);
    if (!solved) return null;

    // Quantize to 0.1% steps matching Photoshop Channel Mixer slider precision.
    const r0 = Math.round(solved[0] * 1000) / 1000;
    const r1 = Math.round(solved[1] * 1000) / 1000;
    const r2 = Math.round(solved[2] * 1000) / 1000;
    const off = Math.round(solved[3] * 255 * 10) / 10;

    const diag = ch === 0 ? r0 : ch === 1 ? r1 : r2;
    const offMax = Math.max(
      ch === 0 ? 0 : Math.abs(r0),
      ch === 1 ? 0 : Math.abs(r1),
      ch === 2 ? 0 : Math.abs(r2),
    );
    const rowSum = r0 + r1 + r2;
    if (
      diag < 0.75 ||
      diag > 1.35 ||
      offMax > 0.3 ||
      rowSum < 0.8 ||
      rowSum > 1.25 ||
      Math.abs(off) > 20
    ) {
      return null;
    }
    rows[ch] = [r0, r1, r2];
    offsets[ch] = off;
  }

  const det = determinant3x3(rows);
  if (!Number.isFinite(det) || det < 0.65 || det > 1.5) return null;

  const maxOffDiag = Math.max(
    Math.abs(rows[0][1]),
    Math.abs(rows[0][2]),
    Math.abs(rows[1][0]),
    Math.abs(rows[1][2]),
    Math.abs(rows[2][0]),
    Math.abs(rows[2][1]),
  );
  if (maxOffDiag < 0.015) return null;

  return { rows, offsets };
}

export interface ValidMaskSamplingGeometry {
  step: number;
  seamDistMap: Uint16Array | null;
  invSeamSpan: number;
}

/**
 * Inspect `validMask` to adapt sampling density when only a sub-region is valid
 * (e.g. outpaint strips with 25%-50% original pixels) and compute an exact 2-pass
 * Manhattan distance map to internal `validMask === 0` boundaries so seam boost
 * targets the true outpaint seam rather than outer canvas edges.
 */
export function buildValidMaskSamplingGeometry(
  refMask: Uint8Array | undefined,
  refW: number,
  refH: number,
  maxSamples: number,
): ValidMaskSamplingGeometry {
  const totalPixels = refW * refH;
  if (!refMask || refMask.length < totalPixels || totalPixels <= 0) {
    return {
      step: Math.max(2, Math.ceil(Math.sqrt(totalPixels / maxSamples))),
      seamDistMap: null,
      invSeamSpan: 0,
    };
  }

  let validCount = 0;
  let minX = refW;
  let maxX = -1;
  let minY = refH;
  let maxY = -1;
  for (let y = 0; y < refH; y++) {
    const row = y * refW;
    for (let x = 0; x < refW; x++) {
      if (refMask[row + x]) {
        validCount++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  const validFraction = validCount / totalPixels;
  const hasInteriorBoundary = validCount > 0 && validCount < totalPixels;

  let step: number;
  if (validCount > 0 && validFraction < 0.85) {
    const minStep = validCount < 2000 ? 1 : 2;
    step = Math.max(minStep, Math.ceil(Math.sqrt(validCount / maxSamples)));
  } else {
    step = Math.max(2, Math.ceil(Math.sqrt(totalPixels / maxSamples)));
  }

  if (!hasInteriorBoundary) {
    return { step, seamDistMap: null, invSeamSpan: 0 };
  }

  const INF = 65534;
  const dist = new Uint16Array(totalPixels);
  for (let i = 0; i < totalPixels; i++) {
    dist[i] = refMask[i] ? INF : 0;
  }
  for (let y = 0; y < refH; y++) {
    const row = y * refW;
    for (let x = 0; x < refW; x++) {
      const idx = row + x;
      let d = dist[idx];
      if (d === 0) continue;
      if (x > 0) {
        const dl = dist[idx - 1] + 1;
        if (dl < d) d = dl;
      }
      if (y > 0) {
        const du = dist[idx - refW] + 1;
        if (du < d) d = du;
      }
      dist[idx] = d;
    }
  }
  for (let y = refH - 1; y >= 0; y--) {
    const row = y * refW;
    for (let x = refW - 1; x >= 0; x--) {
      const idx = row + x;
      let d = dist[idx];
      if (d === 0) continue;
      if (x + 1 < refW) {
        const dr = dist[idx + 1] + 1;
        if (dr < d) d = dr;
      }
      if (y + 1 < refH) {
        const dd = dist[idx + refW] + 1;
        if (dd < d) d = dd;
      }
      dist[idx] = d;
    }
  }

  const validW = Math.max(1, maxX - minX + 1);
  const validH = Math.max(1, maxY - minY + 1);
  const seamSpan = Math.max(1, Math.min(validW, validH));
  return {
    step,
    seamDistMap: dist,
    invSeamSpan: 1 / seamSpan,
  };
}

function collectSamples(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  transform: SimilarityTransform,
  prepared?: PreparedSmoothedFramePair,
  maxSamples = MAX_SAMPLES,
): { samples: ColorSample[]; step: number } | null {
  const ta = transform.a;
  const tb = transform.b;
  const tc = transform.c ?? -tb;
  const td = transform.d ?? ta;
  const det = ta * td - tb * tc;
  if (Math.abs(det) < 1e-8) return null;
  const invDet = 1 / det;
  const ia = td * invDet;
  const ic = -tc * invDet;
  const ib = -tb * invDet;
  const id = ta * invDet;
  const ttx = transform.tx;
  const tty = transform.ty;
  const isIdentity =
    ta === 1 && tb === 0 && tc === 0 && td === 1 && ttx === 0 && tty === 0;

  const refW = reference.width;
  const refH = reference.height;
  const movW = moving.width;
  const movH = moving.height;

  const refPrepared =
    prepared?.refPrepared &&
    prepared.refPrepared.width === refW &&
    prepared.refPrepared.height === refH
      ? prepared.refPrepared
      : prepareSmoothedFrame(reference);
  const movPrepared =
    prepared?.movPrepared &&
    prepared.movPrepared.width === movW &&
    prepared.movPrepared.height === movH
      ? prepared.movPrepared
      : prepareSmoothedFrame(moving);

  const refRgb = refPrepared.rgb;
  const refGradArr = refPrepared.gradient;
  const refUnclipped = refPrepared.unclippedMask;
  const refMask = refPrepared.validMask;
  const movRgb = movPrepared.rgb;
  const movGradArr = movPrepared.gradient;
  const movUnclipped = movPrepared.unclippedMask;
  const movMask = movPrepared.validMask;

  const { step, seamDistMap, invSeamSpan } = buildValidMaskSamplingGeometry(
    refMask,
    refW,
    refH,
    maxSamples,
  );
  const samples: ColorSample[] = [];
  const start = Math.max(1, Math.floor(step / 2));
  const maxMovX = movW - 1;
  const maxMovY = movH - 1;
  const invRefW = 1 / refW;
  const invRefH = 1 / refH;

  for (let y = start; y < refH - 1; y += step) {
    const refRow = y * refW;
    const ny = Math.min(y * invRefH, (refH - 1 - y) * invRefH);
    const gridY = Math.floor(y / step);
    const dyT = y - tty;
    const baseSx = ic * dyT - ia * ttx;
    const baseSy = id * dyT - ib * ttx;
    for (let x = start; x < refW - 1; x += step) {
      const idx = refRow + x;
      if (!refUnclipped[idx]) continue;
      if (refMask && !refMask[idx]) continue;
      const rOff = idx * 3;
      const r0 = refRgb[rOff];
      const r1 = refRgb[rOff + 1];
      const r2 = refRgb[rOff + 2];
      if (
        r0 <= 1 ||
        r0 >= 254 ||
        r1 <= 1 ||
        r1 >= 254 ||
        r2 <= 1 ||
        r2 >= 254
      ) {
        continue;
      }

      let m0: number;
      let m1: number;
      let m2: number;
      let movGrad: number;

      if (isIdentity) {
        if (!movUnclipped[idx]) continue;
        if (
          movMask &&
          (!movMask[idx] ||
            !movMask[idx + 1] ||
            !movMask[idx + movW] ||
            !movMask[idx + movW + 1])
        ) {
          continue;
        }
        m0 = movRgb[rOff];
        m1 = movRgb[rOff + 1];
        m2 = movRgb[rOff + 2];
        movGrad = movGradArr[idx];
      } else {
        const sx = ia * x + baseSx;
        const sy = ib * x + baseSy;
        const rx = Math.round(sx);
        const ry = Math.round(sy);
        if (
          rx >= 0 &&
          ry >= 0 &&
          rx < movW &&
          ry < movH &&
          !movUnclipped[ry * movW + rx]
        ) {
          continue;
        }
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        if (x0 < 0 || y0 < 0 || x0 >= maxMovX || y0 >= maxMovY) continue;
        const i00 = y0 * movW + x0;
        const i10 = i00 + 1;
        const i01 = i00 + movW;
        const i11 = i01 + 1;
        if (
          movMask &&
          (!movMask[i00] || !movMask[i10] || !movMask[i01] || !movMask[i11])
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
        const o00 = i00 * 3;
        const o10 = i10 * 3;
        const o01 = i01 * 3;
        const o11 = i11 * 3;
        m0 =
          movRgb[o00] * w00 +
          movRgb[o10] * w10 +
          movRgb[o01] * w01 +
          movRgb[o11] * w11;
        m1 =
          movRgb[o00 + 1] * w00 +
          movRgb[o10 + 1] * w10 +
          movRgb[o01 + 1] * w01 +
          movRgb[o11 + 1] * w11;
        m2 =
          movRgb[o00 + 2] * w00 +
          movRgb[o10 + 2] * w10 +
          movRgb[o01 + 2] * w01 +
          movRgb[o11 + 2] * w11;
        movGrad =
          movGradArr[i00] * w00 +
          movGradArr[i10] * w10 +
          movGradArr[i01] * w01 +
          movGradArr[i11] * w11;
      }

      if (
        m0 <= 1 ||
        m0 >= 254 ||
        m1 <= 1 ||
        m1 >= 254 ||
        m2 <= 1 ||
        m2 >= 254
      ) {
        continue;
      }

      const refGrad = refGradArr[idx];
      const grad = refGrad > movGrad ? refGrad : movGrad;
      const gScaled = grad / 32;
      const flatWeight = 1 / (1 + gScaled * gScaled);
      const normEdgeDist = seamDistMap
        ? Math.min(1, seamDistMap[idx] * invSeamSpan)
        : Math.min(Math.min(x * invRefW, (refW - 1 - x) * invRefW), ny);
      const isSeam = seamDistMap ? normEdgeDist < 0.22 : normEdgeDist < 0.2;
      // When an interior validMask seam exists (outpaint), the core interior is
      // masked off (alpha=0) and only the seam is visible; prioritize seam accuracy
      // so interior average residuals cannot dilute border color alignment.
      const seamBoost = seamDistMap
        ? 1 + 2.2 * Math.exp(-normEdgeDist / 0.16)
        : 1 + 0.45 * Math.exp(-normEdgeDist / 0.14);

      const gridX = Math.floor(x / step);
      const hash = (gridX * 73856093) ^ (gridY * 19349663);
      const movingLuma =
        m0 * LUMINANCE_WEIGHTS[0] +
        m1 * LUMINANCE_WEIGHTS[1] +
        m2 * LUMINANCE_WEIGHTS[2];
      samples.push({
        x,
        y,
        reference: [r0, r1, r2],
        moving: [m0, m1, m2],
        movingLuma,
        lumaBin: lumaToBin(movingLuma),
        priorWeight: flatWeight * seamBoost,
        isSeam,
        validation: (hash & 3) === 0,
        excluded: false,
        weight: 1,
      });
    }
  }
  return { samples, step };
}

/** Sample a single pixel with an on-the-fly unclipped-aware 3x3 [1,2,1]x[1,2,1]
 * Gaussian kernel so fast affine estimation avoids full-frame Float32 buffers. */
function sampleFastSmoothedAt(
  frame: RegistrationFrame,
  cx: number,
  cy: number,
  outRgb: Float64Array,
): number {
  const { width, height, data, components, validMask } = frame;
  const smooth = width >= 8 && height >= 8;
  const idx = cy * width + cx;
  const off = idx * components;
  const cR = data[off];
  const cG = components >= 3 ? data[off + 1] : cR;
  const cB = components >= 3 ? data[off + 2] : cR;
  if (!smooth) {
    outRgb[0] = cR;
    outRgb[1] = cG;
    outRgb[2] = cB;
    return 0;
  }
  let sR = 0;
  let sG = 0;
  let sB = 0;
  let wSum = 0;
  for (let oy = -1; oy <= 1; oy++) {
    const py = cy + oy;
    const wy = oy === 0 ? 2 : 1;
    const row = py * width;
    for (let ox = -1; ox <= 1; ox++) {
      const px = cx + ox;
      const pIdx = row + px;
      if (validMask && !validMask[pIdx]) continue;
      const pOff = pIdx * components;
      const r = data[pOff];
      const g = components >= 3 ? data[pOff + 1] : r;
      const b = components >= 3 ? data[pOff + 2] : r;
      if (r <= 1 || r >= 254 || g <= 1 || g >= 254 || b <= 1 || b >= 254) {
        continue;
      }
      const w = wy * (ox === 0 ? 2 : 1);
      sR += r * w;
      sG += g * w;
      sB += b * w;
      wSum += w;
    }
  }
  if (wSum > 0) {
    const invW = 1 / wSum;
    outRgb[0] = sR * invW;
    outRgb[1] = sG * invW;
    outRgb[2] = sB * invW;
  } else {
    outRgb[0] = cR;
    outRgb[1] = cG;
    outRgb[2] = cB;
  }
  // Cheap 4-neighbor gradient magnitude proxy for flat-region weighting.
  const lOff = (idx - 1) * components;
  const rOff = (idx + 1) * components;
  const uOff = (idx - width) * components;
  const dOff = (idx + width) * components;
  const dx0 = (data[rOff] - data[lOff]) * 0.5;
  const dy0 = (data[dOff] - data[uOff]) * 0.5;
  if (components >= 3) {
    const dx1 = (data[rOff + 1] - data[lOff + 1]) * 0.5;
    const dy1 = (data[dOff + 1] - data[uOff + 1]) * 0.5;
    const dx2 = (data[rOff + 2] - data[lOff + 2]) * 0.5;
    const dy2 = (data[dOff + 2] - data[uOff + 2]) * 0.5;
    return (
      (Math.sqrt(dx0 * dx0 + dy0 * dy0) +
        Math.sqrt(dx1 * dx1 + dy1 * dy1) +
        Math.sqrt(dx2 * dx2 + dy2 * dy2)) *
      (1 / 3)
    );
  }
  return Math.sqrt(dx0 * dx0 + dy0 * dy0);
}

function collectFastAffineSamples(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  transform: SimilarityTransform,
  maxSamples: number,
): { samples: ColorSample[]; step: number } | null {
  const ta = transform.a;
  const tb = transform.b;
  const tc = transform.c ?? -tb;
  const td = transform.d ?? ta;
  const det = ta * td - tb * tc;
  if (Math.abs(det) < 1e-8) return null;
  const invDet = 1 / det;
  const ia = td * invDet;
  const ic = -tc * invDet;
  const ib = -tb * invDet;
  const id = ta * invDet;
  const ttx = transform.tx;
  const tty = transform.ty;
  const isIdentity =
    ta === 1 && tb === 0 && tc === 0 && td === 1 && ttx === 0 && tty === 0;

  const refW = reference.width;
  const refH = reference.height;
  const movW = moving.width;
  const movH = moving.height;
  const maxMovX = movW - 1;
  const maxMovY = movH - 1;
  const refData = reference.data;
  const refComp = reference.components;
  const refMask = reference.validMask;
  const movData = moving.data;
  const movComp = moving.components;
  const movMask = moving.validMask;

  const { step, seamDistMap, invSeamSpan } = buildValidMaskSamplingGeometry(
    refMask,
    refW,
    refH,
    maxSamples,
  );
  const start = Math.max(1, Math.floor(step / 2));
  const samples: ColorSample[] = [];
  const invRefW = 1 / refW;
  const invRefH = 1 / refH;
  const refTmp = new Float64Array(3);
  const movTmp = new Float64Array(3);

  for (let y = start; y < refH - 1; y += step) {
    const refRow = y * refW;
    const ny = Math.min(y * invRefH, (refH - 1 - y) * invRefH);
    const gridY = Math.floor(y / step);
    const dyT = y - tty;
    const baseSx = ic * dyT - ia * ttx;
    const baseSy = id * dyT - ib * ttx;
    for (let x = start; x < refW - 1; x += step) {
      const idx = refRow + x;
      if (refMask && !refMask[idx]) continue;
      const rRawOff = idx * refComp;
      const rc0 = refData[rRawOff];
      const rc1 = refComp >= 3 ? refData[rRawOff + 1] : rc0;
      const rc2 = refComp >= 3 ? refData[rRawOff + 2] : rc0;
      if (
        rc0 <= 1 ||
        rc0 >= 254 ||
        rc1 <= 1 ||
        rc1 >= 254 ||
        rc2 <= 1 ||
        rc2 >= 254
      ) {
        continue;
      }

      let m0: number;
      let m1: number;
      let m2: number;
      let movGrad: number;

      if (isIdentity) {
        if (
          movMask &&
          (!movMask[idx] ||
            !movMask[idx + 1] ||
            !movMask[idx + movW] ||
            !movMask[idx + movW + 1])
        ) {
          continue;
        }
        const mRawOff = idx * movComp;
        const mc0 = movData[mRawOff];
        const mc1 = movComp >= 3 ? movData[mRawOff + 1] : mc0;
        const mc2 = movComp >= 3 ? movData[mRawOff + 2] : mc0;
        if (
          mc0 <= 1 ||
          mc0 >= 254 ||
          mc1 <= 1 ||
          mc1 >= 254 ||
          mc2 <= 1 ||
          mc2 >= 254
        ) {
          continue;
        }
        movGrad = sampleFastSmoothedAt(moving, x, y, movTmp);
        m0 = movTmp[0];
        m1 = movTmp[1];
        m2 = movTmp[2];
      } else {
        const sx = ia * x + baseSx;
        const sy = ib * x + baseSy;
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        if (x0 < 0 || y0 < 0 || x0 >= maxMovX || y0 >= maxMovY) continue;
        const i00 = y0 * movW + x0;
        const i10 = i00 + 1;
        const i01 = i00 + movW;
        const i11 = i01 + 1;
        if (
          movMask &&
          (!movMask[i00] || !movMask[i10] || !movMask[i01] || !movMask[i11])
        ) {
          continue;
        }
        const rx = Math.round(sx);
        const ry = Math.round(sy);
        if (rx >= 0 && ry >= 0 && rx < movW && ry < movH) {
          const mCenterOff = (ry * movW + rx) * movComp;
          const mc0 = movData[mCenterOff];
          const mc1 = movComp >= 3 ? movData[mCenterOff + 1] : mc0;
          const mc2 = movComp >= 3 ? movData[mCenterOff + 2] : mc0;
          if (
            mc0 <= 1 ||
            mc0 >= 254 ||
            mc1 <= 1 ||
            mc1 >= 254 ||
            mc2 <= 1 ||
            mc2 >= 254
          ) {
            continue;
          }
        }
        const fx = sx - x0;
        const fy = sy - y0;
        const invFx = 1 - fx;
        const invFy = 1 - fy;
        const w00 = invFx * invFy;
        const w10 = fx * invFy;
        const w01 = invFx * fy;
        const w11 = fx * fy;
        const o00 = i00 * movComp;
        const o10 = i10 * movComp;
        const o01 = i01 * movComp;
        const o11 = i11 * movComp;
        if (movComp >= 3) {
          m0 =
            movData[o00] * w00 +
            movData[o10] * w10 +
            movData[o01] * w01 +
            movData[o11] * w11;
          m1 =
            movData[o00 + 1] * w00 +
            movData[o10 + 1] * w10 +
            movData[o01 + 1] * w01 +
            movData[o11 + 1] * w11;
          m2 =
            movData[o00 + 2] * w00 +
            movData[o10 + 2] * w10 +
            movData[o01 + 2] * w01 +
            movData[o11 + 2] * w11;
          const gx0 = movData[o10] - movData[o00];
          const gy0 = movData[o01] - movData[o00];
          const gx1 = movData[o10 + 1] - movData[o00 + 1];
          const gy1 = movData[o01 + 1] - movData[o00 + 1];
          const gx2 = movData[o10 + 2] - movData[o00 + 2];
          const gy2 = movData[o01 + 2] - movData[o00 + 2];
          movGrad =
            (Math.sqrt(gx0 * gx0 + gy0 * gy0) +
              Math.sqrt(gx1 * gx1 + gy1 * gy1) +
              Math.sqrt(gx2 * gx2 + gy2 * gy2)) *
            (1 / 3);
        } else {
          const mv =
            movData[o00] * w00 +
            movData[o10] * w10 +
            movData[o01] * w01 +
            movData[o11] * w11;
          m0 = mv;
          m1 = mv;
          m2 = mv;
          const gx0 = movData[o10] - movData[o00];
          const gy0 = movData[o01] - movData[o00];
          movGrad = Math.sqrt(gx0 * gx0 + gy0 * gy0);
        }
      }

      if (
        m0 <= 1 ||
        m0 >= 254 ||
        m1 <= 1 ||
        m1 >= 254 ||
        m2 <= 1 ||
        m2 >= 254
      ) {
        continue;
      }

      const refGrad = sampleFastSmoothedAt(reference, x, y, refTmp);
      const r0 = refTmp[0];
      const r1 = refTmp[1];
      const r2 = refTmp[2];
      if (
        r0 <= 1 ||
        r0 >= 254 ||
        r1 <= 1 ||
        r1 >= 254 ||
        r2 <= 1 ||
        r2 >= 254
      ) {
        continue;
      }

      const grad = refGrad > movGrad ? refGrad : movGrad;
      const gScaled = grad / 32;
      const flatWeight = 1 / (1 + gScaled * gScaled);
      const normEdgeDist = seamDistMap
        ? Math.min(1, seamDistMap[idx] * invSeamSpan)
        : Math.min(Math.min(x * invRefW, (refW - 1 - x) * invRefW), ny);
      const isSeam = seamDistMap ? normEdgeDist < 0.22 : normEdgeDist < 0.2;
      // When an interior validMask seam exists (outpaint), the core interior is
      // masked off (alpha=0) and only the seam is visible; prioritize seam accuracy
      // so interior average residuals cannot dilute border color alignment.
      const seamBoost = seamDistMap
        ? 1 + 2.2 * Math.exp(-normEdgeDist / 0.16)
        : 1 + 0.45 * Math.exp(-normEdgeDist / 0.14);

      const gridX = Math.floor(x / step);
      const hash = (gridX * 73856093) ^ (gridY * 19349663);
      const movingLuma =
        m0 * LUMINANCE_WEIGHTS[0] +
        m1 * LUMINANCE_WEIGHTS[1] +
        m2 * LUMINANCE_WEIGHTS[2];
      samples.push({
        x,
        y,
        reference: [r0, r1, r2],
        moving: [m0, m1, m2],
        movingLuma,
        lumaBin: lumaToBin(movingLuma),
        priorWeight: flatWeight * seamBoost,
        isSeam,
        validation: (hash & 3) === 0,
        excluded: false,
        weight: 1,
      });
    }
  }
  return { samples, step };
}

/** Detect high-residual cells and expand spatially coherent edited regions by
 * one sampling cell to exclude their antialiased boundaries. Isolated 1-2 cell
 * texture/resampling spikes are excluded individually without 3x3 dilation so
 * fine natural textures (grass, foliage, fabric) do not inflate excludedFraction. */
function excludeChangedRegion(
  samples: ColorSample[],
  residualFn: (sample: ColorSample) => number,
  width: number,
  height: number,
  step: number,
): number {
  const n = samples.length;
  const sampleErrors = new Float64Array(n);
  const scratch = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const err = residualFn(samples[i]);
    sampleErrors[i] = err;
    scratch[i] = err;
  }
  const k10 = Math.min(n - 1, Math.max(0, Math.floor((n - 1) * 0.1)));
  const k20 = Math.min(n - 1, Math.max(0, Math.floor((n - 1) * 0.2)));
  const k28 = Math.min(n - 1, Math.max(0, Math.floor((n - 1) * 0.28)));
  const q10 = n > 0 ? quickselect(scratch, k10, 0, n - 1) : 0;
  const q20 = n > 0 ? quickselect(scratch, k20, k10, n - 1) : 0;
  const q28 = n > 0 ? quickselect(scratch, k28, k20, n - 1) : 0;
  const coreSpread = Math.max(0, q28 - q10);
  const threshold = Math.max(8, q20 + Math.max(4, coreSpread * 6));
  const gridWidth = Math.ceil(width / step);
  const gridHeight = Math.ceil(height / step);
  const changed = new Uint8Array(gridWidth * gridHeight);
  for (let i = 0; i < n; i++) {
    if (sampleErrors[i] < threshold) continue;
    const gridX = Math.floor(samples[i].x / step);
    const gridY = Math.floor(samples[i].y / step);
    changed[gridY * gridWidth + gridX] = 1;
  }
  const expanded = new Uint8Array(changed.length);
  for (let y = 0; y < gridHeight; y++) {
    for (let x = 0; x < gridWidth; x++) {
      const idx = y * gridWidth + x;
      if (!changed[idx]) continue;
      let clusterCount = 0;
      for (let oy = -1; oy <= 1; oy++) {
        const ny = y + oy;
        if (ny < 0 || ny >= gridHeight) continue;
        for (let ox = -1; ox <= 1; ox++) {
          const nx = x + ox;
          if (nx < 0 || nx >= gridWidth) continue;
          if (changed[ny * gridWidth + nx]) clusterCount++;
        }
      }
      if (clusterCount >= 3) {
        for (let oy = -1; oy <= 1; oy++) {
          const targetY = y + oy;
          if (targetY < 0 || targetY >= gridHeight) continue;
          for (let ox = -1; ox <= 1; ox++) {
            const targetX = x + ox;
            if (targetX < 0 || targetX >= gridWidth) continue;
            expanded[targetY * gridWidth + targetX] = 1;
          }
        }
      } else {
        expanded[idx] = 1;
      }
    }
  }
  let changedExclusion = 0;
  for (const sample of samples) {
    const gridX = Math.floor(sample.x / step);
    const gridY = Math.floor(sample.y / step);
    const nextExcluded = expanded[gridY * gridWidth + gridX] === 1;
    if (sample.excluded !== nextExcluded) {
      sample.excluded = nextExcluded;
      changedExclusion++;
    }
  }
  return changedExclusion;
}

function identityLuts(): [Float32Array, Float32Array, Float32Array] {
  const id = new Float32Array(256);
  for (let i = 0; i < 256; i++) id[i] = i;
  return [id, id, id];
}

function lutsFromAffine(
  candidate: AffineCandidate,
): [Float32Array, Float32Array, Float32Array] {
  return [
    buildCurveLut(buildAffineCurvePoints(candidate.gains[0], candidate.biases[0])),
    buildCurveLut(buildAffineCurvePoints(candidate.gains[1], candidate.biases[1])),
    buildCurveLut(buildAffineCurvePoints(candidate.gains[2], candidate.biases[2])),
  ];
}

function evaluateMapping(
  samples: readonly ColorSample[],
  luts: [Float32Array, Float32Array, Float32Array],
  matrix: PhotometricColorMatrix | null,
  refOklabCache: Float32Array,
  validationSamples: readonly ColorSample[],
  validationBands: Uint8Array,
): EvaluationMetrics {
  let squared = 0;
  let oklabSq = 0;
  let seamSq = 0;
  let seamCount = 0;
  let clipped = 0;
  const bandCounts = [0, 0, 0];
  const bandSrgbSq = [0, 0, 0];
  const bandOklabSq = [0, 0, 0];
  let shadowSumDa = 0;
  let shadowSumDb = 0;
  const diffOut = new Float64Array(3);
  const count = validationSamples.length;
  const lut0 = luts[0];
  const lut1 = luts[1];
  const lut2 = luts[2];
  const inv3 = 1 / 3;

  const r00 = matrix ? matrix.rows[0][0] : 0;
  const r01 = matrix ? matrix.rows[0][1] : 0;
  const r02 = matrix ? matrix.rows[0][2] : 0;
  const r10 = matrix ? matrix.rows[1][0] : 0;
  const r11 = matrix ? matrix.rows[1][1] : 0;
  const r12 = matrix ? matrix.rows[1][2] : 0;
  const r20 = matrix ? matrix.rows[2][0] : 0;
  const r21 = matrix ? matrix.rows[2][1] : 0;
  const r22 = matrix ? matrix.rows[2][2] : 0;
  const off0 = matrix ? matrix.offsets[0] : 0;
  const off1 = matrix ? matrix.offsets[1] : 0;
  const off2 = matrix ? matrix.offsets[2] : 0;

  for (let idx = 0; idx < count; idx++) {
    const sample = validationSamples[idx];
    const m0 = sample.moving[0];
    const m1 = sample.moving[1];
    const m2 = sample.moving[2];
    let p0 = sampleLut(lut0, m0);
    let p1 = sampleLut(lut1, m1);
    let p2 = sampleLut(lut2, m2);
    let raw0 = p0;
    let raw1 = p1;
    let raw2 = p2;
    if (matrix) {
      raw0 = r00 * p0 + r01 * p1 + r02 * p2 + off0;
      raw1 = r10 * p0 + r11 * p1 + r12 * p2 + off1;
      raw2 = r20 * p0 + r21 * p1 + r22 * p2 + off2;
      p0 = raw0 < 0 ? 0 : raw0 > 255 ? 255 : raw0;
      p1 = raw1 < 0 ? 0 : raw1 > 255 ? 255 : raw1;
      p2 = raw2 < 0 ? 0 : raw2 > 255 ? 255 : raw2;
    }

    const e0 = sample.reference[0] - p0;
    const e1 = sample.reference[1] - p1;
    const e2 = sample.reference[2] - p2;
    const errSq = (e0 * e0 + e1 * e1 + e2 * e2) * inv3;
    squared += errSq;
    if (sample.isSeam) {
      seamSq += errSq;
      seamCount++;
    }

    const labOff = idx * 3;
    const labDistSq = oklabDiffFromRgbInto(
      refOklabCache[labOff],
      refOklabCache[labOff + 1],
      refOklabCache[labOff + 2],
      p0,
      p1,
      p2,
      diffOut,
    );
    oklabSq += labDistSq;

    const band = validationBands[idx];
    bandCounts[band]++;
    bandSrgbSq[band] += errSq;
    bandOklabSq[band] += labDistSq;
    if (band === 0) {
      shadowSumDa += diffOut[1];
      shadowSumDb += diffOut[2];
    }

    if (m0 > 2 && m0 < 253 && (raw0 <= 0.5 || raw0 >= 254.5)) clipped++;
    if (m1 > 2 && m1 < 253 && (raw1 <= 0.5 || raw1 >= 254.5)) clipped++;
    if (m2 > 2 && m2 < 253 && (raw2 <= 0.5 || raw2 >= 254.5)) clipped++;
  }
  void samples;

  const bands: [ToneBandMetrics, ToneBandMetrics, ToneBandMetrics] = [
    {
      count: bandCounts[0],
      rmse: Math.sqrt(bandSrgbSq[0] / Math.max(1, bandCounts[0])),
      oklabRmse: Math.sqrt(bandOklabSq[0] / Math.max(1, bandCounts[0])),
    },
    {
      count: bandCounts[1],
      rmse: Math.sqrt(bandSrgbSq[1] / Math.max(1, bandCounts[1])),
      oklabRmse: Math.sqrt(bandOklabSq[1] / Math.max(1, bandCounts[1])),
    },
    {
      count: bandCounts[2],
      rmse: Math.sqrt(bandSrgbSq[2] / Math.max(1, bandCounts[2])),
      oklabRmse: Math.sqrt(bandOklabSq[2] / Math.max(1, bandCounts[2])),
    },
  ];
  const shadowChromaBias =
    bandCounts[0] > 0
      ? Math.hypot(shadowSumDa / bandCounts[0], shadowSumDb / bandCounts[0])
      : 0;

  return {
    rmse: Math.sqrt(squared / Math.max(1, count)),
    oklabRmse: Math.sqrt(oklabSq / Math.max(1, count)),
    seamRmse: Math.sqrt(seamSq / Math.max(1, seamCount)),
    count,
    clipping: clipped / Math.max(1, count * 3),
    bands,
    shadowChromaBias,
  };
}

/** Reject any candidate that worsens any valid luminance band (Shadow / Midtone /
 * Highlight) or introduces a systematic chromatic cast in shadows. */
function passesToneBandGate(
  candidate: EvaluationMetrics,
  identity: EvaluationMetrics,
): boolean {
  for (let b = 0; b < 3; b++) {
    const idBand = identity.bands[b];
    if (idBand.count < MIN_TONE_BAND_SAMPLES) continue;
    const candBand = candidate.bands[b];
    const diff = candBand.oklabRmse - idBand.oklabRmse;
    const rel = diff / Math.max(0.5, idBand.oklabRmse);
    if (
      diff > MAX_BAND_OKLAB_REGRESSION_ABS &&
      rel > MAX_BAND_OKLAB_REGRESSION_REL
    ) {
      return false;
    }
  }
  if (
    identity.bands[0].count >= MIN_TONE_BAND_SAMPLES &&
    candidate.shadowChromaBias - identity.shadowChromaBias >
      MAX_SHADOW_CHROMA_BIAS_REGRESSION
  ) {
    return false;
  }
  return true;
}

function worstValidBandOklabRmse(metrics: EvaluationMetrics): number {
  let worst = 0;
  for (let b = 0; b < 3; b++) {
    if (metrics.bands[b].count < MIN_TONE_BAND_SAMPLES) continue;
    if (metrics.bands[b].oklabRmse > worst) {
      worst = metrics.bands[b].oklabRmse;
    }
  }
  return worst;
}

function saturation(rgb: [number, number, number]): number {
  const max = Math.max(...rgb);
  const min = Math.min(...rgb);
  return max <= 1 ? 0 : (max - min) / max;
}

function curveReachesSafetyLimit(
  curves: readonly (readonly CurvePoint[])[],
): boolean {
  return curves.some((channelPts) =>
    channelPts.some(
      (pt) => Math.abs(pt.output - pt.input) >= CURVE_MAX_DEVIATION - 0.01,
    ),
  );
}

export function fitPhotometricModel(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  transform: SimilarityTransform,
  scope: PhotometricCorrectionScope = "auto",
  prepared?: PreparedSmoothedFramePair,
): PhotometricModel | null {
  const collected = collectSamples(reference, moving, transform, prepared);
  if (!collected || collected.samples.length < 100) return null;
  const { samples, step } = collected;

  // The first robust color fit exists only to discover edited pixels. Those
  // pixels are then hard-excluded; they never participate in the final fit.
  // On pass 2, refit a preliminary smooth monotone curve across ALL training
  // samples (ignoring Pass 0's exclusions) using min(identity, lum, rgb) robust
  // residuals so shadows wrongly excluded by Pass 0's linear RGB extrapolation
  // are rescued while genuine local edits stay excluded.
  let iterations = 0;
  for (let iteration = 0; iteration < 2; iteration++) {
    iterations++;
    const initial = fitAffineCandidate(
      samples,
      "rgb",
      reference.width,
      reference.height,
    );
    let residualFn = (sample: ColorSample) =>
      residual(sample, initial.gains, initial.biases);
    if (iteration >= 1 && scope !== "luminance") {
      const lumInitial = fitAffineCandidate(
        samples,
        "luminance",
        reference.width,
        reference.height,
      );
      const trainSamples = samples.filter((sample) => !sample.validation);
      const nTrain = trainSamples.length;
      if (nTrain >= 48) {
        const minErrs = new Float64Array(nTrain);
        const errScratch = new Float64Array(nTrain);
        const inv3 = 1 / 3;
        for (let i = 0; i < nTrain; i++) {
          const s = trainSamples[i];
          const e0 = s.reference[0] - s.moving[0];
          const e1 = s.reference[1] - s.moving[1];
          const e2 = s.reference[2] - s.moving[2];
          const idErr = Math.sqrt((e0 * e0 + e1 * e1 + e2 * e2) * inv3);
          const lumErr = residual(s, lumInitial.gains, lumInitial.biases);
          const rgbErr = residual(s, initial.gains, initial.biases);
          const bestErr = Math.min(idErr, lumErr, rgbErr);
          minErrs[i] = bestErr;
          errScratch[i] = bestErr;
        }
        const k25 = Math.min(
          nTrain - 1,
          Math.max(0, Math.floor((nTrain - 1) * 0.25)),
        );
        const q25 = quickselect(errScratch, k25, 0, nTrain - 1);
        const cutoff = Math.max(16, q25 * 4.5);
        const prelimWeights = new Float64Array(nTrain);
        let posCount = 0;
        for (let i = 0; i < nTrain; i++) {
          const err = minErrs[i];
          if (err < cutoff) {
            const ratio = err / cutoff;
            const t = 1 - ratio * ratio;
            prelimWeights[i] = t * t;
            posCount++;
          }
        }
        if (posCount >= 48) {
          const prelimCurves = fitMonotoneCurveCandidate(samples, lumInitial, {
            ignoreExcluded: true,
            initialWeights: prelimWeights,
          });
          if (prelimCurves && !curveReachesSafetyLimit(prelimCurves)) {
            const prelimLuts: [Float32Array, Float32Array, Float32Array] = [
              buildCurveLut(prelimCurves[0]),
              buildCurveLut(prelimCurves[1]),
              buildCurveLut(prelimCurves[2]),
            ];
            residualFn = (sample: ColorSample) => {
              const e0 =
                sample.reference[0] -
                sampleLut(prelimLuts[0], sample.moving[0]);
              const e1 =
                sample.reference[1] -
                sampleLut(prelimLuts[1], sample.moving[1]);
              const e2 =
                sample.reference[2] -
                sampleLut(prelimLuts[2], sample.moving[2]);
              return Math.sqrt((e0 * e0 + e1 * e1 + e2 * e2) * inv3);
            };
          }
        }
      }
    }
    if (
      excludeChangedRegion(
        samples,
        residualFn,
        reference.width,
        reference.height,
        step,
      ) === 0
    ) {
      break;
    }
  }

  const excluded = samples.filter((sample) => sample.excluded).length;
  const excludedFraction = excluded / samples.length;
  const luminance = fitAffineCandidate(
    samples,
    "luminance",
    reference.width,
    reference.height,
  );
  const color = fitAffineCandidate(
    samples,
    "rgb",
    reference.width,
    reference.height,
  );

  const validationSamples = samples.filter(
    (sample) => sample.validation && !sample.excluded,
  );
  const refOklabCache = new Float32Array(validationSamples.length * 3);
  const validationBands = new Uint8Array(validationSamples.length);
  for (let i = 0; i < validationSamples.length; i++) {
    const ref = validationSamples[i].reference;
    rgbToOklabInto(ref[0], ref[1], ref[2], refOklabCache, i * 3);
    const refLuma = sampleLuma(ref);
    validationBands[i] =
      refLuma < SHADOW_LUMA_MAX ? 0 : refLuma < MIDTONE_LUMA_MAX ? 1 : 2;
  }

  const idLuts = identityLuts();
  const lumLuts = lutsFromAffine(luminance);
  const rgbLuts = lutsFromAffine(color);

  const identityEvaluation = evaluateMapping(
    samples,
    idLuts,
    null,
    refOklabCache,
    validationSamples,
    validationBands,
  );
  const luminanceEvaluation = evaluateMapping(
    samples,
    lumLuts,
    null,
    refOklabCache,
    validationSamples,
    validationBands,
  );
  const colorEvaluation = evaluateMapping(
    samples,
    rgbLuts,
    null,
    refOklabCache,
    validationSamples,
    validationBands,
  );

  const lumPassesGate = passesToneBandGate(
    luminanceEvaluation,
    identityEvaluation,
  );
  const rgbPassesGate = passesToneBandGate(
    colorEvaluation,
    identityEvaluation,
  );

  const identityAffine: AffineCandidate = {
    kind: "luminance",
    gains: [1, 1, 1],
    biases: [0, 0, 0],
  };

  let selectedKind: PhotometricModelKind = "identity";
  let selectedAffine: AffineCandidate = identityAffine;
  let selectedLuts = idLuts;
  let selectedEvaluation = identityEvaluation;
  let selectedCurves: [CurvePoint[], CurvePoint[], CurvePoint[]] | undefined;
  let toneBandRejected = false;

  if (scope === "luminance") {
    if (lumPassesGate) {
      selectedKind = "luminance";
      selectedAffine = luminance;
      selectedLuts = lumLuts;
      selectedEvaluation = luminanceEvaluation;
    } else {
      toneBandRejected = true;
    }
  } else if (scope === "color") {
    if (rgbPassesGate) {
      selectedKind = "rgb";
      selectedAffine = color;
      selectedLuts = rgbLuts;
      selectedEvaluation = colorEvaluation;
    } else if (lumPassesGate) {
      selectedKind = "luminance";
      selectedAffine = luminance;
      selectedLuts = lumLuts;
      selectedEvaluation = luminanceEvaluation;
    } else {
      toneBandRejected = true;
    }
  } else {
    const colorMustGain = Math.max(0.35, identityEvaluation.rmse * 0.03);
    if (rgbPassesGate && lumPassesGate) {
      if (colorEvaluation.rmse + colorMustGain < luminanceEvaluation.rmse) {
        selectedKind = "rgb";
        selectedAffine = color;
        selectedLuts = rgbLuts;
        selectedEvaluation = colorEvaluation;
      } else {
        selectedKind = "luminance";
        selectedAffine = luminance;
        selectedLuts = lumLuts;
        selectedEvaluation = luminanceEvaluation;
      }
    } else if (rgbPassesGate) {
      selectedKind = "rgb";
      selectedAffine = color;
      selectedLuts = rgbLuts;
      selectedEvaluation = colorEvaluation;
    } else if (lumPassesGate) {
      selectedKind = "luminance";
      selectedAffine = luminance;
      selectedLuts = lumLuts;
      selectedEvaluation = luminanceEvaluation;
    } else {
      toneBandRejected = true;
    }
  }

  // Stage 1B: Non-linear monotone 9-knot curve upgrade (beats linear on gamma/S-curve/split-tone,
  // and can win outright when linear rgb is vetoed by the tone-band shadow gate).
  // Never bypass an already saturated global luminance safety limit with a clamped curve.
  const luminanceHitLimit =
    luminance.gains[0] <= 0.6501 ||
    luminance.gains[0] >= 1.4999 ||
    Math.abs(luminance.biases[0]) >= 47.99;
  if (
    scope !== "luminance" &&
    excludedFraction <= MAX_EXCLUDED_FRACTION &&
    !luminanceHitLimit
  ) {
    const curveCandidate = fitMonotoneCurveCandidate(samples, luminance);
    if (curveCandidate && !curveReachesSafetyLimit(curveCandidate)) {
      const curveLuts: [Float32Array, Float32Array, Float32Array] = [
        buildCurveLut(curveCandidate[0]),
        buildCurveLut(curveCandidate[1]),
        buildCurveLut(curveCandidate[2]),
      ];
      const curveEvaluation = evaluateMapping(
        samples,
        curveLuts,
        null,
        refOklabCache,
        validationSamples,
        validationBands,
      );
      const curvePassesGate =
        curveEvaluation.clipping <= 0.03 &&
        passesToneBandGate(curveEvaluation, identityEvaluation);
      if (curvePassesGate) {
        const curveMustGain = Math.max(0.25, identityEvaluation.rmse * 0.025);
        const selectedWorstBand = worstValidBandOklabRmse(selectedEvaluation);
        const curveWorstBand = worstValidBandOklabRmse(curveEvaluation);
        const beatsByWorstBand =
          selectedKind !== "identity" &&
          selectedWorstBand - curveWorstBand >= CURVE_WORST_BAND_PRIORITY_GAIN &&
          curveEvaluation.rmse <= selectedEvaluation.rmse + 0.15 &&
          curveEvaluation.oklabRmse <= selectedEvaluation.oklabRmse + 0.05;
        const beatsOverall =
          curveEvaluation.rmse + curveMustGain < selectedEvaluation.rmse &&
          curveEvaluation.oklabRmse <= selectedEvaluation.oklabRmse + 0.05;
        const winsStandalone =
          selectedKind === "identity" &&
          curveEvaluation.rmse < identityEvaluation.rmse;

        if (winsStandalone || beatsOverall || beatsByWorstBand) {
          selectedKind = "curve";
          selectedAffine = color;
          selectedLuts = curveLuts;
          selectedEvaluation = curveEvaluation;
          selectedCurves = curveCandidate;
          toneBandRejected = false;
        }
      }
    }
  }

  // Stage 2: Optional 3x3 cross-channel matrix (Channel Mixer Smart Filter) for
  // saturation attenuation and hue cross-talk that 1D curves cannot fix.
  let selectedMatrix: PhotometricColorMatrix | undefined;
  const stage1Improved =
    selectedKind !== "identity" &&
    selectedEvaluation.rmse < identityEvaluation.rmse - 0.2;
  const matrixInputLuts = stage1Improved ? selectedLuts : idLuts;
  const matrixBaselineEval = stage1Improved
    ? selectedEvaluation
    : identityEvaluation;

  if (scope !== "luminance" && excludedFraction <= MAX_EXCLUDED_FRACTION) {
    const matrixCandidate = fitColorMatrixCandidate(samples, matrixInputLuts);
    if (matrixCandidate) {
      const matrixEvaluation = evaluateMapping(
        samples,
        matrixInputLuts,
        matrixCandidate,
        refOklabCache,
        validationSamples,
        validationBands,
      );
      const rmseGain = matrixBaselineEval.rmse - matrixEvaluation.rmse;
      const oklabGain =
        matrixBaselineEval.oklabRmse - matrixEvaluation.oklabRmse;
      const strongRmseGain =
        rmseGain >= Math.max(0.2, matrixBaselineEval.rmse * 0.03);
      const strongPerceptualGain =
        rmseGain >= 0.1 &&
        oklabGain >= Math.max(0.12, matrixBaselineEval.oklabRmse * 0.05);
      if (
        matrixEvaluation.clipping <= 0.03 &&
        passesToneBandGate(matrixEvaluation, identityEvaluation) &&
        (strongRmseGain || strongPerceptualGain)
      ) {
        selectedMatrix = matrixCandidate;
        if (!stage1Improved) {
          selectedKind = "identity";
          selectedCurves = undefined;
        }
        selectedEvaluation = matrixEvaluation;
        toneBandRejected = false;
      }
    }
  }

  const absoluteImprovement = identityEvaluation.rmse - selectedEvaluation.rmse;
  const relativeImprovement =
    absoluteImprovement / Math.max(1, identityEvaluation.rmse);
  const oklabAbsoluteImprovement =
    identityEvaluation.oklabRmse - selectedEvaluation.oklabRmse;
  const oklabRelativeImprovement =
    oklabAbsoluteImprovement / Math.max(0.5, identityEvaluation.oklabRmse);

  const curveHitLimit = Boolean(
    selectedKind === "curve" &&
      selectedCurves &&
      curveReachesSafetyLimit(selectedCurves),
  );
  const affineHitLimit =
    (selectedKind === "luminance" || selectedKind === "rgb") &&
    (selectedAffine.gains.some((gain) => gain <= 0.6501 || gain >= 1.4999) ||
      selectedAffine.biases.some((bias) => Math.abs(bias) >= 47.99));
  const reachedSafetyLimit = affineHitLimit || curveHitLimit;

  const meetsImprovementGate =
    (absoluteImprovement >= 0.75 && relativeImprovement >= 0.08) ||
    (Boolean(selectedMatrix) &&
      absoluteImprovement >= 0.45 &&
      oklabAbsoluteImprovement >= 0.4 &&
      oklabRelativeImprovement >= 0.12);

  let rejectionReason: string | undefined;
  if (excludedFraction > MAX_EXCLUDED_FRACTION) {
    rejectionReason = "changed area is too large";
  } else if (selectedEvaluation.count < MIN_VALIDATION_SAMPLES) {
    rejectionReason = "insufficient unchanged validation samples";
  } else if (selectedKind === "identity" && !selectedMatrix && toneBandRejected) {
    rejectionReason = "correction degraded a tone band";
  } else if (reachedSafetyLimit) {
    rejectionReason = "correction reached safety limits";
  } else if (selectedEvaluation.rmse > 24) {
    rejectionReason = "residual color error is too large";
  } else if (selectedEvaluation.clipping > 0.03) {
    rejectionReason = "correction would clip too many colors";
  } else if (!meetsImprovementGate) {
    rejectionReason = "validation improvement is too small";
  }
  const accepted = !rejectionReason;

  let referenceSaturation = 0;
  let movingSaturation = 0;
  let saturationSamples = 0;
  for (const sample of samples) {
    if (sample.excluded) continue;
    referenceSaturation += saturation(sample.reference);
    movingSaturation += saturation(sample.moving);
    saturationSamples++;
  }
  const meanReferenceSaturation =
    referenceSaturation / Math.max(1, saturationSamples);
  const meanMovingSaturation =
    movingSaturation / Math.max(1, saturationSamples);
  const brightnessGain = selectedAffine.gains.reduce(
    (sum, value, index) => sum + value * LUMINANCE_WEIGHTS[index],
    0,
  );
  const brightnessBias = selectedAffine.biases.reduce(
    (sum, value, index) => sum + value * LUMINANCE_WEIGHTS[index],
    0,
  );

  return {
    gains: selectedAffine.gains,
    biases: selectedAffine.biases,
    kind: selectedKind,
    ...(selectedCurves ? { channelCurves: selectedCurves } : {}),
    ...(selectedMatrix ? { colorMatrix: selectedMatrix } : {}),
    accepted,
    rejectionReason,
    brightnessGain,
    brightnessBias,
    saturationScale:
      meanMovingSaturation > 1e-4
        ? clamp(meanReferenceSaturation / meanMovingSaturation, 0.25, 4)
        : 1,
    rmse: selectedEvaluation.rmse,
    baselineRmse: identityEvaluation.rmse,
    oklabRmse: selectedEvaluation.oklabRmse,
    baselineOklabRmse: identityEvaluation.oklabRmse,
    seamRmse: selectedEvaluation.seamRmse,
    baselineSeamRmse: identityEvaluation.seamRmse,
    validationImprovement: relativeImprovement,
    outlierFraction: excludedFraction,
    excludedFraction,
    validationSamples: selectedEvaluation.count,
    iterations,
    samples: samples.length,
  };
}

function evaluateAffineDirect(
  validationSamples: readonly ColorSample[],
  gains: readonly [number, number, number],
  biases: readonly [number, number, number],
): { rmse: number; seamRmse: number; count: number; clipping: number } {
  const count = validationSamples.length;
  const g0 = gains[0];
  const g1 = gains[1];
  const g2 = gains[2];
  const b0 = biases[0];
  const b1 = biases[1];
  const b2 = biases[2];
  const inv3 = 1 / 3;
  let squared = 0;
  let seamSq = 0;
  let seamCount = 0;
  let clipped = 0;
  for (let i = 0; i < count; i++) {
    const sample = validationSamples[i];
    const m0 = sample.moving[0];
    const m1 = sample.moving[1];
    const m2 = sample.moving[2];
    const raw0 = g0 * m0 + b0;
    const raw1 = g1 * m1 + b1;
    const raw2 = g2 * m2 + b2;
    const p0 = raw0 < 0 ? 0 : raw0 > 255 ? 255 : raw0;
    const p1 = raw1 < 0 ? 0 : raw1 > 255 ? 255 : raw1;
    const p2 = raw2 < 0 ? 0 : raw2 > 255 ? 255 : raw2;
    const e0 = sample.reference[0] - p0;
    const e1 = sample.reference[1] - p1;
    const e2 = sample.reference[2] - p2;
    const errSq = (e0 * e0 + e1 * e1 + e2 * e2) * inv3;
    squared += errSq;
    if (sample.isSeam) {
      seamSq += errSq;
      seamCount++;
    }
    if (m0 > 2 && m0 < 253 && (raw0 <= 0.5 || raw0 >= 254.5)) clipped++;
    if (m1 > 2 && m1 < 253 && (raw1 <= 0.5 || raw1 >= 254.5)) clipped++;
    if (m2 > 2 && m2 < 253 && (raw2 <= 0.5 || raw2 >= 254.5)) clipped++;
  }
  return {
    rmse: Math.sqrt(squared / Math.max(1, count)),
    seamRmse: Math.sqrt(seamSq / Math.max(1, seamCount)),
    count,
    clipping: clipped / Math.max(1, count * 3),
  };
}

const IDENTITY_TRANSFORM: SimilarityTransform = { a: 1, b: 0, tx: 0, ty: 0 };
const FAST_AFFINE_DEFAULT_MAX_SAMPLES = 16_000;

/** Lightweight linear-only photometric fit for change-mask estimation.
 * Skips 9-knot monotone curves, 3x3 cross-channel matrix fitting, full-frame
 * smoothing buffers (when `prepared` is omitted), and OKLab validation passes. */
export function fitFastAffinePhotometric(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  transformOrOptions?: SimilarityTransform | FastAffinePhotometricOptions,
): PhotometricModel | null {
  let transform: SimilarityTransform = IDENTITY_TRANSFORM;
  let prepared: PreparedSmoothedFramePair | undefined;
  let maxSamples = FAST_AFFINE_DEFAULT_MAX_SAMPLES;
  if (transformOrOptions) {
    if ("a" in transformOrOptions && typeof transformOrOptions.a === "number") {
      transform = transformOrOptions;
    } else {
      const opts = transformOrOptions as FastAffinePhotometricOptions;
      if (opts.transform) transform = opts.transform;
      prepared = opts.prepared;
      if (opts.maxSamples !== undefined) maxSamples = opts.maxSamples;
    }
  }

  const collected = prepared
    ? collectSamples(reference, moving, transform, prepared, maxSamples)
    : collectFastAffineSamples(reference, moving, transform, maxSamples);
  if (!collected || collected.samples.length < 100) return null;
  const { samples, step } = collected;

  let iterations = 0;
  for (let iteration = 0; iteration < 2; iteration++) {
    iterations++;
    const initial = fitAffineCandidate(
      samples,
      "rgb",
      reference.width,
      reference.height,
    );
    const residualFn = (sample: ColorSample) =>
      residual(sample, initial.gains, initial.biases);
    if (
      excludeChangedRegion(
        samples,
        residualFn,
        reference.width,
        reference.height,
        step,
      ) === 0
    ) {
      break;
    }
  }

  const excluded = samples.filter((sample) => sample.excluded).length;
  const excludedFraction = excluded / samples.length;
  const luminance = fitAffineCandidate(
    samples,
    "luminance",
    reference.width,
    reference.height,
  );
  const color = fitAffineCandidate(
    samples,
    "rgb",
    reference.width,
    reference.height,
  );

  const validationSamples = samples.filter(
    (sample) => sample.validation && !sample.excluded,
  );
  const identityEvaluation = evaluateAffineDirect(
    validationSamples,
    [1, 1, 1],
    [0, 0, 0],
  );
  const luminanceEvaluation = evaluateAffineDirect(
    validationSamples,
    luminance.gains,
    luminance.biases,
  );
  const colorEvaluation = evaluateAffineDirect(
    validationSamples,
    color.gains,
    color.biases,
  );

  let selectedKind: PhotometricModelKind = "luminance";
  let selectedAffine: AffineCandidate = luminance;
  let selectedEvaluation = luminanceEvaluation;
  const colorMustGain = Math.max(0.35, identityEvaluation.rmse * 0.03);
  if (colorEvaluation.rmse + colorMustGain < luminanceEvaluation.rmse) {
    selectedKind = "rgb";
    selectedAffine = color;
    selectedEvaluation = colorEvaluation;
  }

  const absoluteImprovement = identityEvaluation.rmse - selectedEvaluation.rmse;
  const relativeImprovement =
    absoluteImprovement / Math.max(1, identityEvaluation.rmse);
  const affineHitLimit =
    selectedAffine.gains.some((gain) => gain <= 0.6501 || gain >= 1.4999) ||
    selectedAffine.biases.some((bias) => Math.abs(bias) >= 47.99);

  let rejectionReason: string | undefined;
  if (excludedFraction > MAX_EXCLUDED_FRACTION) {
    rejectionReason = "changed area is too large";
  } else if (selectedEvaluation.count < MIN_VALIDATION_SAMPLES) {
    rejectionReason = "insufficient unchanged validation samples";
  } else if (affineHitLimit) {
    rejectionReason = "correction reached safety limits";
  } else if (selectedEvaluation.rmse > 24) {
    rejectionReason = "residual color error is too large";
  } else if (selectedEvaluation.clipping > 0.03) {
    rejectionReason = "correction would clip too many colors";
  } else if (!(absoluteImprovement >= 0.75 && relativeImprovement >= 0.08)) {
    rejectionReason = "validation improvement is too small";
  }

  let referenceSaturation = 0;
  let movingSaturation = 0;
  let saturationSamples = 0;
  for (const sample of samples) {
    if (sample.excluded) continue;
    referenceSaturation += saturation(sample.reference);
    movingSaturation += saturation(sample.moving);
    saturationSamples++;
  }
  const meanReferenceSaturation =
    referenceSaturation / Math.max(1, saturationSamples);
  const meanMovingSaturation =
    movingSaturation / Math.max(1, saturationSamples);
  const brightnessGain =
    selectedAffine.gains[0] * LUMINANCE_WEIGHTS[0] +
    selectedAffine.gains[1] * LUMINANCE_WEIGHTS[1] +
    selectedAffine.gains[2] * LUMINANCE_WEIGHTS[2];
  const brightnessBias =
    selectedAffine.biases[0] * LUMINANCE_WEIGHTS[0] +
    selectedAffine.biases[1] * LUMINANCE_WEIGHTS[1] +
    selectedAffine.biases[2] * LUMINANCE_WEIGHTS[2];

  return {
    gains: selectedAffine.gains,
    biases: selectedAffine.biases,
    kind: selectedKind,
    accepted: !rejectionReason,
    rejectionReason,
    brightnessGain,
    brightnessBias,
    saturationScale:
      meanMovingSaturation > 1e-4
        ? clamp(meanReferenceSaturation / meanMovingSaturation, 0.25, 4)
        : 1,
    rmse: selectedEvaluation.rmse,
    baselineRmse: identityEvaluation.rmse,
    seamRmse: selectedEvaluation.seamRmse,
    baselineSeamRmse: identityEvaluation.seamRmse,
    validationImprovement: relativeImprovement,
    outlierFraction: excludedFraction,
    excludedFraction,
    validationSamples: selectedEvaluation.count,
    iterations,
    samples: samples.length,
  };
}
