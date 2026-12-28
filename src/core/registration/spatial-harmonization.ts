import type { RegistrationFrame } from "./types";
import {
  buildValidMaskSamplingGeometry,
  prepareSmoothedFrame,
  type PhotometricModel,
  type PreparedSmoothedFramePair,
} from "./photometric";
import {
  applyCompiledPhotometric,
  compilePhotometricTransform,
  oklabDiffFromRgbInto,
  rgbToOklabInto,
} from "./photometric-curves";
import { quickselect } from "./quickselect";

export interface SpatialColorField {
  gridWidth: number;
  gridHeight: number;
  /** Row-major [dr, dg, db] per grid cell in post-global RGB space (0..255). */
  deltas: Float32Array;
  /** Optional per-cell mean reference luminance (0..255) for edge-aware
   * joint bilateral upsampling so bright-sky deltas never bleed across skylines. */
  cellLuma?: Float32Array;
  accepted: boolean;
  rejectionReason?: string;
  baselineRmse: number;
  rmse: number;
  baselineSeamRmse: number;
  seamRmse: number;
  maxAbsDelta: number;
  anchoredFraction: number;
  anchoredSides: number;
  validationSamples: number;
}

export interface SpatialColorFieldOptions {
  /** `"outpaint"` anchors strictly on `validMask` + its interior seam boundary
   * and applies stronger screened damping in unanchored expansion zones so deltas
   * match the seam locally and decay smoothly to 0 outward without extrapolation drift. */
  mode?: "default" | "outpaint";
}

interface SpatialSample {
  x: number;
  y: number;
  nx: number;
  ny: number;
  ref: [number, number, number];
  refLuma: number;
  delta: [number, number, number];
  flatWeight: number;
  isSeam: boolean;
  validation: boolean;
  excluded: boolean;
}

const MAX_SPATIAL_SAMPLES = 12_000;
const MIN_SPATIAL_VALIDATION_SAMPLES = 96;
const MAX_SPATIAL_DELTA = 22;
const MAX_OUTPAINT_SPATIAL_DELTA = 18;
const MAX_PRECOMP_STEP = 24;
const MIN_PEAK_DELTA = 1.5;
const MIN_ANCHORED_FRACTION = 0.25;
const MIN_ANCHORED_SIDES = 2;
const OUTPAINT_MIN_SEAM_ANCHOR_FRACTION = 0.35;
const OUTPAINT_UNANCHORED_LAMBDA_ZERO = 0.18;
const SPATIAL_BILATERAL_LUMA_SIGMA = 45;
export const SPATIAL_BILATERAL_INV_SIGMA_SQ =
  1 / (SPATIAL_BILATERAL_LUMA_SIGMA * SPATIAL_BILATERAL_LUMA_SIGMA);
const SHADOW_LUMA_MAX = 85;
const MIN_SHADOW_VALIDATION_SAMPLES = 32;
const MAX_SHADOW_RMSE_REGRESSION = 0.15;
const MAX_SHADOW_CHROMA_BIAS_REGRESSION = 0.45;

export const SPATIAL_DARK_ATTEN_OFFSET = 12;
export const SPATIAL_DARK_ATTEN_INV_SPAN = 1 / 68;
export const SPATIAL_DARK_ATTEN_MIN = 0.15;
export const SPATIAL_CHROMA_MIN_LIMIT = 1.5;
export const SPATIAL_CHROMA_LUMA_SCALE = 0.08;

const SHELL_GAPS = [132, 57, 23, 10, 4, 1] as const;

/** Zero-allocation in-place Shell sort keeping parallel (value, weight) arrays paired. */
function sortValueWeightPairsInPlace(
  values: Float32Array,
  weights: Float32Array,
  length: number,
): void {
  for (let g = 0; g < SHELL_GAPS.length; g++) {
    const gap = SHELL_GAPS[g];
    if (gap >= length) continue;
    for (let i = gap; i < length; i++) {
      const v = values[i];
      const w = weights[i];
      let j = i;
      while (j >= gap && values[j - gap] > v) {
        values[j] = values[j - gap];
        weights[j] = weights[j - gap];
        j -= gap;
      }
      values[j] = v;
      weights[j] = w;
    }
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function solve3x3(mat: Float64Array, rhs: Float64Array): [number, number, number] | null {
  const a = new Float64Array(mat);
  const b = new Float64Array(rhs);
  for (let col = 0; col < 3; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(a[col * 3 + col]);
    for (let row = col + 1; row < 3; row++) {
      const v = Math.abs(a[row * 3 + col]);
      if (v > pivotAbs) {
        pivotAbs = v;
        pivotRow = row;
      }
    }
    if (pivotAbs < 1e-10) return null;
    if (pivotRow !== col) {
      for (let k = col; k < 3; k++) {
        const tmp = a[col * 3 + k];
        a[col * 3 + k] = a[pivotRow * 3 + k];
        a[pivotRow * 3 + k] = tmp;
      }
      const tmpB = b[col];
      b[col] = b[pivotRow];
      b[pivotRow] = tmpB;
    }
    const diag = a[col * 3 + col];
    for (let row = col + 1; row < 3; row++) {
      const f = a[row * 3 + col] / diag;
      for (let k = col + 1; k < 3; k++) {
        a[row * 3 + k] -= f * a[col * 3 + k];
      }
      b[row] -= f * b[col];
    }
  }
  const x2 = b[2] / a[8];
  const x1 = (b[1] - a[5] * x2) / a[4];
  const x0 = (b[0] - a[1] * x1 - a[2] * x2) / a[0];
  if (!Number.isFinite(x0) || !Number.isFinite(x1) || !Number.isFinite(x2)) {
    return null;
  }
  return [x0, x1, x2];
}

/** Robust IRLS 2D linear illumination plane per channel so smooth spatial
 * lighting gradients are separated from true local edits during exclusion. */
function fitRobustResidualPlane(
  samples: readonly SpatialSample[],
): [[number, number, number], [number, number, number], [number, number, number]] {
  const planes: [
    [number, number, number],
    [number, number, number],
    [number, number, number],
  ] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const weights = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    weights[i] = samples[i].validation ? 0 : samples[i].flatWeight;
  }

  const resBuf = new Float32Array(samples.length);
  const resScratch = new Float32Array(samples.length);
  const inv3 = 1 / 3;

  for (let iter = 0; iter < 4; iter++) {
    const baseMat = new Float64Array(9);
    const rhsList = [new Float64Array(3), new Float64Array(3), new Float64Array(3)];
    let totalW = 0;
    for (let i = 0; i < samples.length; i++) {
      const w = weights[i];
      if (w <= 0) continue;
      totalW += w;
      const s = samples[i];
      const u = s.nx - 0.5;
      const v = s.ny - 0.5;
      baseMat[0] += w * u * u;
      baseMat[1] += w * u * v;
      baseMat[2] += w * u;
      baseMat[4] += w * v * v;
      baseMat[5] += w * v;
      baseMat[8] += w;
      for (let c = 0; c < 3; c++) {
        rhsList[c][0] += w * u * s.delta[c];
        rhsList[c][1] += w * v * s.delta[c];
        rhsList[c][2] += w * s.delta[c];
      }
    }
    baseMat[3] = baseMat[1];
    baseMat[6] = baseMat[2];
    baseMat[7] = baseMat[5];
    if (totalW <= 1e-6) break;
    const ridge = totalW * 0.01;
    baseMat[0] += ridge;
    baseMat[4] += ridge;
    baseMat[8] += ridge * 0.1;

    for (let c = 0; c < 3; c++) {
      const solved = solve3x3(baseMat, rhsList[c]);
      if (solved) {
        planes[c] = [
          clamp(solved[0], -48, 48),
          clamp(solved[1], -48, 48),
          clamp(solved[2], -24, 24),
        ];
      }
    }

    const p00 = planes[0][0];
    const p01 = planes[0][1];
    const p02 = planes[0][2];
    const p10 = planes[1][0];
    const p11 = planes[1][1];
    const p12 = planes[1][2];
    const p20 = planes[2][0];
    const p21 = planes[2][1];
    const p22 = planes[2][2];

    let trainCount = 0;
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].validation) continue;
      const s = samples[i];
      const u = s.nx - 0.5;
      const v = s.ny - 0.5;
      const d0 = s.delta[0] - (p00 * u + p01 * v + p02);
      const d1 = s.delta[1] - (p10 * u + p11 * v + p12);
      const d2 = s.delta[2] - (p20 * u + p21 * v + p22);
      const err = Math.sqrt((d0 * d0 + d1 * d1 + d2 * d2) * inv3);
      resBuf[i] = err;
      resScratch[trainCount++] = err;
    }
    const q35 =
      trainCount > 0
        ? quickselect(
            resScratch,
            Math.floor((trainCount - 1) * 0.35),
            0,
            trainCount - 1,
          )
        : 0;
    const cutoff = Math.max(10, q35 * 3.5);
    const invCutoff = 1 / cutoff;
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].validation) continue;
      const err = resBuf[i];
      if (err >= cutoff) {
        weights[i] = 0;
      } else {
        const ratio = err * invCutoff;
        const t = 1 - ratio * ratio;
        weights[i] = samples[i].flatWeight * t * t;
      }
    }
  }
  return planes;
}

/** Exclude genuine edited regions after subtracting the smooth linear lighting
 * plane so left-to-right or top-to-bottom lighting gradients are preserved while
 * edited objects never leak into the harmonic spatial field. */
function excludeEditedSpatialSamples(
  samples: SpatialSample[],
  width: number,
  height: number,
  step: number,
): void {
  const planes = fitRobustResidualPlane(samples);
  const n = samples.length;
  const planeErrors = new Float32Array(n);
  const scratchErrors = new Float32Array(n);
  const inv3 = 1 / 3;
  const p00 = planes[0][0];
  const p01 = planes[0][1];
  const p02 = planes[0][2];
  const p10 = planes[1][0];
  const p11 = planes[1][1];
  const p12 = planes[1][2];
  const p20 = planes[2][0];
  const p21 = planes[2][1];
  const p22 = planes[2][2];
  for (let i = 0; i < n; i++) {
    const s = samples[i];
    const u = s.nx - 0.5;
    const v = s.ny - 0.5;
    const d0 = s.delta[0] - (p00 * u + p01 * v + p02);
    const d1 = s.delta[1] - (p10 * u + p11 * v + p12);
    const d2 = s.delta[2] - (p20 * u + p21 * v + p22);
    const planeErr = Math.sqrt((d0 * d0 + d1 * d1 + d2 * d2) * inv3);
    // Unchanged regions with tiny raw residuals (e.g. unbiased dark buildings below
    // a color-shifted bright sky) must not be misclassified as edited holes just
    // because they deviate from the sky-dominated linear lighting plane.
    const rawErr = Math.sqrt(
      (s.delta[0] * s.delta[0] +
        s.delta[1] * s.delta[1] +
        s.delta[2] * s.delta[2]) *
        inv3,
    );
    const err = planeErr < rawErr ? planeErr : rawErr;
    planeErrors[i] = err;
    scratchErrors[i] = err;
  }
  const k10 = Math.min(n - 1, Math.max(0, Math.floor((n - 1) * 0.1)));
  const k20 = Math.min(n - 1, Math.max(0, Math.floor((n - 1) * 0.2)));
  const k28 = Math.min(n - 1, Math.max(0, Math.floor((n - 1) * 0.28)));
  const q10 = n > 0 ? quickselect(scratchErrors, k10, 0, n - 1) : 0;
  const q20 = n > 0 ? quickselect(scratchErrors, k20, k10, n - 1) : 0;
  const q28 = n > 0 ? quickselect(scratchErrors, k28, k20, n - 1) : 0;
  const coreSpread = Math.max(0, q28 - q10);
  const threshold = Math.max(9, q20 + Math.max(5, coreSpread * 6));

  const gw = Math.ceil(width / step);
  const gh = Math.ceil(height / step);
  const changed = new Uint8Array(gw * gh);
  for (let i = 0; i < samples.length; i++) {
    if (planeErrors[i] < threshold) continue;
    const gx = Math.floor(samples[i].x / step);
    const gy = Math.floor(samples[i].y / step);
    changed[gy * gw + gx] = 1;
  }
  const expanded = new Uint8Array(changed.length);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const idx = y * gw + x;
      if (!changed[idx]) continue;
      let clusterCount = 0;
      for (let oy = -1; oy <= 1; oy++) {
        const ny = y + oy;
        if (ny < 0 || ny >= gh) continue;
        for (let ox = -1; ox <= 1; ox++) {
          const nx = x + ox;
          if (nx < 0 || nx >= gw) continue;
          if (changed[ny * gw + nx]) clusterCount++;
        }
      }
      if (clusterCount >= 3) {
        for (let oy = -1; oy <= 1; oy++) {
          const ty = y + oy;
          if (ty < 0 || ty >= gh) continue;
          for (let ox = -1; ox <= 1; ox++) {
            const tx = x + ox;
            if (tx < 0 || tx >= gw) continue;
            expanded[ty * gw + tx] = 1;
          }
        }
      } else {
        expanded[idx] = 1;
      }
    }
  }
  for (const s of samples) {
    const gx = Math.floor(s.x / step);
    const gy = Math.floor(s.y / step);
    s.excluded = expanded[gy * gw + gx] === 1;
  }
}

/** Bilinearly (or joint-bilaterally when `pixelLuma` and `field.cellLuma` are
 * provided) sample [dr, dg, db] from a solved coarse SpatialColorField at
 * normalized coordinates (nx, ny) in [0, 1]. */
export function sampleSpatialDelta(
  field: Pick<SpatialColorField, "gridWidth" | "gridHeight" | "deltas" | "cellLuma">,
  nx: number,
  ny: number,
  pixelLuma?: number,
): [number, number, number] {
  const gx = clamp(nx * field.gridWidth - 0.5, 0, field.gridWidth - 1);
  const gy = clamp(ny * field.gridHeight - 0.5, 0, field.gridHeight - 1);
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(field.gridWidth - 1, x0 + 1);
  const y1 = Math.min(field.gridHeight - 1, y0 + 1);
  const fx = gx - x0;
  const fy = gy - y0;
  const invFx = 1 - fx;
  const invFy = 1 - fy;
  const c00 = y0 * field.gridWidth + x0;
  const c10 = y0 * field.gridWidth + x1;
  const c01 = y1 * field.gridWidth + x0;
  const c11 = y1 * field.gridWidth + x1;
  const i00 = c00 * 3;
  const i10 = c10 * 3;
  const i01 = c01 * 3;
  const i11 = c11 * 3;
  const d = field.deltas;
  const cl = field.cellLuma;
  if (pixelLuma !== undefined && cl) {
    const d00 = pixelLuma - cl[c00];
    const t00 = d00 * d00 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
    const w00 = (invFx * invFy) / (1 + t00 * (1 + t00));

    const d10 = pixelLuma - cl[c10];
    const t10 = d10 * d10 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
    const w10 = (fx * invFy) / (1 + t10 * (1 + t10));

    const d01 = pixelLuma - cl[c01];
    const t01 = d01 * d01 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
    const w01 = (invFx * fy) / (1 + t01 * (1 + t01));

    const d11 = pixelLuma - cl[c11];
    const t11 = d11 * d11 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
    const w11 = (fx * fy) / (1 + t11 * (1 + t11));

    const wSum = w00 + w10 + w01 + w11;
    if (wSum > 1e-8) {
      const invW = 1 / wSum;
      return [
        (d[i00] * w00 + d[i10] * w10 + d[i01] * w01 + d[i11] * w11) * invW,
        (d[i00 + 1] * w00 + d[i10 + 1] * w10 + d[i01 + 1] * w01 + d[i11 + 1] * w11) * invW,
        (d[i00 + 2] * w00 + d[i10 + 2] * w10 + d[i01 + 2] * w01 + d[i11 + 2] * w11) * invW,
      ];
    }
  }
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const top = d[i00 + c] * invFx + d[i10 + c] * fx;
    const bot = d[i01 + c] * invFx + d[i11 + c] * fx;
    out[c] = top * invFy + bot * fy;
  }
  return out;
}

/** Fit an ultra-low-frequency harmonic/Poisson spatial residual field on the
 * post-global-corrected aligned frame to eliminate spatially varying lighting
 * gradients and feathered selection-box seams. */
export function fitSpatialColorField(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  globalModel: PhotometricModel | null,
  prepared?: PreparedSmoothedFramePair,
  options?: SpatialColorFieldOptions,
): SpatialColorField | null {
  if (
    reference.width !== moving.width ||
    reference.height !== moving.height ||
    reference.width < 24 ||
    reference.height < 24
  ) {
    return null;
  }
  const { width, height } = reference;
  const outpaintMode = options?.mode === "outpaint";
  const maxDelta = outpaintMode ? MAX_OUTPAINT_SPATIAL_DELTA : MAX_SPATIAL_DELTA;
  const refPrepared =
    prepared?.refPrepared &&
    prepared.refPrepared.width === width &&
    prepared.refPrepared.height === height
      ? prepared.refPrepared
      : prepareSmoothedFrame(reference);
  const movPrepared =
    prepared?.movPrepared &&
    prepared.movPrepared.width === width &&
    prepared.movPrepared.height === height
      ? prepared.movPrepared
      : prepareSmoothedFrame(moving);
  const compiled = globalModel?.accepted
    ? compilePhotometricTransform(globalModel)
    : null;

  const samplingGeom =
    outpaintMode && refPrepared.validMask
      ? buildValidMaskSamplingGeometry(
          refPrepared.validMask,
          width,
          height,
          MAX_SPATIAL_SAMPLES,
        )
      : {
          step: Math.max(
            2,
            Math.ceil(Math.sqrt((width * height) / MAX_SPATIAL_SAMPLES)),
          ),
          seamDistMap: null,
          invSeamSpan: 0,
        };
  const { step, seamDistMap, invSeamSpan } = samplingGeom;
  const samples: SpatialSample[] = [];
  const start = Math.max(1, Math.floor(step / 2));
  for (let y = start; y < height - 1; y += step) {
    for (let x = start; x < width - 1; x += step) {
      const idx = y * width + x;
      if (refPrepared.validMask && !refPrepared.validMask[idx]) continue;
      if (movPrepared.validMask && !movPrepared.validMask[idx]) continue;
      const o = idx * 3;
      const r0 = refPrepared.rgb[o];
      const r1 = refPrepared.rgb[o + 1];
      const r2 = refPrepared.rgb[o + 2];
      const m0 = movPrepared.rgb[o];
      const m1 = movPrepared.rgb[o + 1];
      const m2 = movPrepared.rgb[o + 2];
      if (
        r0 <= 1 ||
        r0 >= 254 ||
        r1 <= 1 ||
        r1 >= 254 ||
        r2 <= 1 ||
        r2 >= 254 ||
        m0 <= 1 ||
        m0 >= 254 ||
        m1 <= 1 ||
        m1 >= 254 ||
        m2 <= 1 ||
        m2 >= 254
      ) {
        continue;
      }
      const gOut = compiled
        ? applyCompiledPhotometric(compiled, m0, m1, m2)
        : ([m0, m1, m2] as [number, number, number]);
      const grad = Math.max(refPrepared.gradient[idx], movPrepared.gradient[idx]);
      const flatWeight = 1 / (1 + (grad / 24) * (grad / 24));
      const nx = (x + 0.5) / width;
      const ny = (y + 0.5) / height;
      const normEdgeDist = seamDistMap
        ? Math.min(1, seamDistMap[idx] * invSeamSpan)
        : Math.min(nx, 1 - nx, ny, 1 - ny);
      const gridX = Math.floor(x / step);
      const gridY = Math.floor(y / step);
      const hash = (gridX * 73856093) ^ (gridY * 19349663);
      const refLuma = r0 * 0.299 + r1 * 0.587 + r2 * 0.114;
      samples.push({
        x,
        y,
        nx,
        ny,
        ref: [r0, r1, r2],
        refLuma,
        delta: [r0 - gOut[0], r1 - gOut[1], r2 - gOut[2]],
        flatWeight,
        isSeam: seamDistMap ? normEdgeDist < 0.22 : normEdgeDist < 0.2,
        validation: (hash & 3) === 0,
        excluded: false,
      });
    }
  }
  if (samples.length < 200) return null;

  excludeEditedSpatialSamples(samples, width, height, step);

  const aspect = width / height;
  const gridWidth = clamp(
    Math.round(width >= height ? 24 : 24 * aspect),
    10,
    24,
  );
  const gridHeight = clamp(
    Math.round(height >= width ? 24 : 24 / aspect),
    10,
    24,
  );
  const cellCount = gridWidth * gridHeight;
  const cellCounts = new Int32Array(cellCount);
  let trainCount = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (s.validation || s.excluded) continue;
    const cx = Math.min(gridWidth - 1, Math.floor(s.nx * gridWidth));
    const cy = Math.min(gridHeight - 1, Math.floor(s.ny * gridHeight));
    cellCounts[cy * gridWidth + cx]++;
    trainCount++;
  }

  const cellOffsets = new Int32Array(cellCount + 1);
  let maxCellLen = 0;
  for (let i = 0; i < cellCount; i++) {
    const c = cellCounts[i];
    if (c > maxCellLen) maxCellLen = c;
    cellOffsets[i + 1] = cellOffsets[i] + c;
  }

  const bucketD0 = new Float32Array(trainCount);
  const bucketD1 = new Float32Array(trainCount);
  const bucketD2 = new Float32Array(trainCount);
  const bucketW = new Float32Array(trainCount);
  const bucketLuma = new Float32Array(trainCount);
  const cursor = new Int32Array(cellOffsets.subarray(0, cellCount));

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (s.validation || s.excluded) continue;
    const cx = Math.min(gridWidth - 1, Math.floor(s.nx * gridWidth));
    const cy = Math.min(gridHeight - 1, Math.floor(s.ny * gridHeight));
    const pos = cursor[cy * gridWidth + cx]++;
    bucketD0[pos] = s.delta[0];
    bucketD1[pos] = s.delta[1];
    bucketD2[pos] = s.delta[2];
    bucketW[pos] = s.flatWeight;
    bucketLuma[pos] = s.refLuma;
  }

  const target = new Float32Array(cellCount * 3);
  const cellWeight = new Float32Array(cellCount);
  const cellLuma = new Float32Array(cellCount);
  const hasLuma = new Uint8Array(cellCount);
  const sortV = new Float32Array(Math.max(1, maxCellLen));
  const sortW = new Float32Array(Math.max(1, maxCellLen));
  let anchoredCells = 0;
  let anchoredLumaSum = 0;

  // Identify validMask coverage per coarse grid cell in outpaint mode so seam
  // cells (touching expansion zones) receive high anchor weight and outer expansion
  // cells receive screened decay back toward 0.
  let validCellFlags: Uint8Array | null = null;
  let seamCellFlags: Uint8Array | null = null;
  let validCellCount = cellCount;
  let totalSeamBoundaryCells = 0;
  if (outpaintMode && refPrepared.validMask) {
    validCellFlags = new Uint8Array(cellCount);
    const cellValidPx = new Int32Array(cellCount);
    const cellTotalPx = new Int32Array(cellCount);
    const vMask = refPrepared.validMask;
    const scanStep = Math.max(1, Math.min(4, step));
    for (let y = 0; y < height; y += scanStep) {
      const cy = Math.min(gridHeight - 1, Math.floor(((y + 0.5) / height) * gridHeight));
      const rowOff = y * width;
      const cellRow = cy * gridWidth;
      for (let x = 0; x < width; x += scanStep) {
        const cx = Math.min(gridWidth - 1, Math.floor(((x + 0.5) / width) * gridWidth));
        const cIdx = cellRow + cx;
        cellTotalPx[cIdx]++;
        if (vMask[rowOff + x]) cellValidPx[cIdx]++;
      }
    }
    validCellCount = 0;
    for (let i = 0; i < cellCount; i++) {
      if (cellTotalPx[i] > 0 && cellValidPx[i] / cellTotalPx[i] >= 0.2) {
        validCellFlags[i] = 1;
        validCellCount++;
      }
    }
    seamCellFlags = new Uint8Array(cellCount);
    for (let cy = 0; cy < gridHeight; cy++) {
      for (let cx = 0; cx < gridWidth; cx++) {
        const idx = cy * gridWidth + cx;
        if (!validCellFlags[idx]) continue;
        const touchesExpanded =
          (cx > 0 && !validCellFlags[idx - 1]) ||
          (cx + 1 < gridWidth && !validCellFlags[idx + 1]) ||
          (cy > 0 && !validCellFlags[idx - gridWidth]) ||
          (cy + 1 < gridHeight && !validCellFlags[idx + gridWidth]);
        if (touchesExpanded) {
          seamCellFlags[idx] = 1;
          totalSeamBoundaryCells++;
        }
      }
    }
  }

  for (let cy = 0; cy < gridHeight; cy++) {
    for (let cx = 0; cx < gridWidth; cx++) {
      const idx = cy * gridWidth + cx;
      const startOff = cellOffsets[idx];
      const len = cellCounts[idx];
      if (len < 3) continue;
      anchoredCells++;
      let borderScale = 1.0;
      if (outpaintMode && seamCellFlags) {
        if (seamCellFlags[idx]) {
          borderScale = 2.5;
        }
      } else {
        const isBorderRing =
          cx < 2 || cx >= gridWidth - 2 || cy < 2 || cy >= gridHeight - 2;
        if (isBorderRing) borderScale = 2.0;
      }
      const densityScale = Math.min(1, len / 8);
      cellWeight[idx] = borderScale * densityScale;

      // Filter cross-edge cells (e.g. a cell straddling a skyline between bright sky
      // and dark buildings) to their majority luminance mode so one side never contaminates the other.
      for (let k = 0; k < len; k++) {
        sortV[k] = bucketLuma[startOff + k];
        sortW[k] = 1;
      }
      sortValueWeightPairsInPlace(sortV, sortW, len);
      const medianLuma = sortV[len >> 1];
      let keepCount = 0;
      for (let k = 0; k < len; k++) {
        if (Math.abs(bucketLuma[startOff + k] - medianLuma) <= SPATIAL_BILATERAL_LUMA_SIGMA) {
          keepCount++;
        }
      }
      const useFiltered = keepCount >= 3;
      const effLen = useFiltered ? keepCount : len;

      let lumaWSum = 0;
      let lumaValSum = 0;
      let lumaRawSum = 0;
      for (let k = 0; k < len; k++) {
        const p = startOff + k;
        const lum = bucketLuma[p];
        if (useFiltered && Math.abs(lum - medianLuma) > SPATIAL_BILATERAL_LUMA_SIGMA) {
          continue;
        }
        const w = bucketW[p];
        lumaWSum += w;
        lumaValSum += lum * w;
        lumaRawSum += lum;
      }
      const meanLuma = lumaWSum > 1e-6 ? lumaValSum / lumaWSum : lumaRawSum / effLen;
      cellLuma[idx] = meanLuma;
      hasLuma[idx] = 1;
      anchoredLumaSum += meanLuma;

      const trim = effLen >= 7 ? Math.floor(effLen * 0.15) : 0;
      const endTrim = effLen - trim;
      for (let c = 0; c < 3; c++) {
        const srcCh = c === 0 ? bucketD0 : c === 1 ? bucketD1 : bucketD2;
        let outK = 0;
        for (let k = 0; k < len; k++) {
          const p = startOff + k;
          if (
            useFiltered &&
            Math.abs(bucketLuma[p] - medianLuma) > SPATIAL_BILATERAL_LUMA_SIGMA
          ) {
            continue;
          }
          sortV[outK] = srcCh[p];
          sortW[outK] = bucketW[p];
          outK++;
        }
        sortValueWeightPairsInPlace(sortV, sortW, effLen);
        let wSum = 0;
        let vSum = 0;
        for (let k = trim; k < endTrim; k++) {
          const w = sortW[k];
          wSum += w;
          vSum += sortV[k] * w;
        }
        target[idx * 3 + c] = wSum > 1e-6 ? vSum / wSum : 0;
      }
    }
  }

  // Initialize unanchored hole cells' luminance from observed neighbors so
  // bilateral diffusion weights stay well-defined across edited holes.
  const fallbackLuma = anchoredCells > 0 ? anchoredLumaSum / anchoredCells : 128;
  const filledLuma = new Uint8Array(hasLuma);
  const nextLuma = new Float32Array(cellLuma);
  const nextFilled = new Uint8Array(filledLuma);
  const maxPropagate = gridWidth + gridHeight;
  for (let stepIter = 0; stepIter < maxPropagate; stepIter++) {
    let anyUnfilled = false;
    let anyUpdated = false;
    for (let cy = 0; cy < gridHeight; cy++) {
      for (let cx = 0; cx < gridWidth; cx++) {
        const idx = cy * gridWidth + cx;
        if (filledLuma[idx]) continue;
        anyUnfilled = true;
        let sum = 0;
        let cnt = 0;
        if (cx > 0 && filledLuma[idx - 1]) {
          sum += cellLuma[idx - 1];
          cnt++;
        }
        if (cx + 1 < gridWidth && filledLuma[idx + 1]) {
          sum += cellLuma[idx + 1];
          cnt++;
        }
        if (cy > 0 && filledLuma[idx - gridWidth]) {
          sum += cellLuma[idx - gridWidth];
          cnt++;
        }
        if (cy + 1 < gridHeight && filledLuma[idx + gridWidth]) {
          sum += cellLuma[idx + gridWidth];
          cnt++;
        }
        if (cnt > 0) {
          nextLuma[idx] = sum / cnt;
          nextFilled[idx] = 1;
          anyUpdated = true;
        }
      }
    }
    if (!anyUnfilled || !anyUpdated) break;
    cellLuma.set(nextLuma);
    filledLuma.set(nextFilled);
  }
  for (let i = 0; i < cellCount; i++) {
    if (!filledLuma[i]) cellLuma[i] = fallbackLuma;
  }
  // Smooth hole cell luminance lightly while keeping observed cells fixed.
  for (let smoothIter = 0; smoothIter < 2; smoothIter++) {
    nextLuma.set(cellLuma);
    for (let cy = 0; cy < gridHeight; cy++) {
      for (let cx = 0; cx < gridWidth; cx++) {
        const idx = cy * gridWidth + cx;
        if (hasLuma[idx]) continue;
        let sum = 0;
        let cnt = 0;
        if (cx > 0) {
          sum += cellLuma[idx - 1];
          cnt++;
        }
        if (cx + 1 < gridWidth) {
          sum += cellLuma[idx + 1];
          cnt++;
        }
        if (cy > 0) {
          sum += cellLuma[idx - gridWidth];
          cnt++;
        }
        if (cy + 1 < gridHeight) {
          sum += cellLuma[idx + gridWidth];
          cnt++;
        }
        if (cnt > 0) nextLuma[idx] = sum / cnt;
      }
    }
    cellLuma.set(nextLuma);
  }

  // Precompute luminance-aware bilateral diffusion edge weights so bright-sky
  // residuals cannot bleed across skylines into dark architectural shadows.
  const invSigmaSq = 1 / (SPATIAL_BILATERAL_LUMA_SIGMA * SPATIAL_BILATERAL_LUMA_SIGMA);
  const edgeH = new Float32Array(cellCount);
  const edgeV = new Float32Array(cellCount);
  for (let cy = 0; cy < gridHeight; cy++) {
    const rowOff = cy * gridWidth;
    for (let cx = 0; cx < gridWidth; cx++) {
      const idx = rowOff + cx;
      const lum = cellLuma[idx];
      if (cx + 1 < gridWidth) {
        const diff = lum - cellLuma[idx + 1];
        edgeH[idx] = Math.exp(-(diff * diff) * invSigmaSq);
      }
      if (cy + 1 < gridHeight) {
        const diff = lum - cellLuma[idx + gridWidth];
        edgeV[idx] = Math.exp(-(diff * diff) * invSigmaSq);
      }
    }
  }

  const anchoredFraction =
    outpaintMode && validCellFlags
      ? anchoredCells / Math.max(1, validCellCount)
      : anchoredCells / cellCount;
  let anchoredSides = 0;
  let outpaintSeamAnchored = true;
  if (outpaintMode && seamCellFlags && totalSeamBoundaryCells > 0) {
    let anchoredSeamCells = 0;
    for (let i = 0; i < cellCount; i++) {
      if (seamCellFlags[i] && cellWeight[i] > 0) {
        anchoredSeamCells++;
      }
    }
    const seamFrac = anchoredSeamCells / totalSeamBoundaryCells;
    outpaintSeamAnchored =
      anchoredSeamCells >= 2 && seamFrac >= OUTPAINT_MIN_SEAM_ANCHOR_FRACTION;
    anchoredSides = outpaintSeamAnchored ? Math.min(4, anchoredSeamCells) : 0;
  } else {
    const sideRatio = (
      coords: Array<[number, number]>,
    ): number => {
      let hit = 0;
      for (const [x, y] of coords) {
        if (cellWeight[y * gridWidth + x] > 0) hit++;
      }
      return coords.length ? hit / coords.length : 0;
    };
    const topCoords: Array<[number, number]> = [];
    const bottomCoords: Array<[number, number]> = [];
    const leftCoords: Array<[number, number]> = [];
    const rightCoords: Array<[number, number]> = [];
    for (let x = 0; x < gridWidth; x++) {
      topCoords.push([x, 0], [x, Math.min(1, gridHeight - 1)]);
      bottomCoords.push([x, gridHeight - 1], [x, Math.max(0, gridHeight - 2)]);
    }
    for (let y = 0; y < gridHeight; y++) {
      leftCoords.push([0, y], [Math.min(1, gridWidth - 1), y]);
      rightCoords.push([gridWidth - 1, y], [Math.max(0, gridWidth - 2), y]);
    }
    anchoredSides = [topCoords, bottomCoords, leftCoords, rightCoords].filter(
      (side) => sideRatio(side) >= 0.25,
    ).length;
  }

  // Solve bilateral-weighted screened harmonic PDE:
  // min sum W_p (S_p - T_p)^2 + lap sum w_pq (S_p - S_q)^2 + zero_p sum S_p^2
  // In outpaint mode, unanchored expansion cells use higher screening damping so
  // seam deltas decay smoothly and monotonically toward 0 outward (no overshoot).
  const deltas = new Float32Array(target);
  const lambdaLap = 1.8;
  const lambdaZero = 0.025;
  const omega = 1.5;

  for (let iter = 0; iter < 90; iter++) {
    for (let cy = 0; cy < gridHeight; cy++) {
      for (let cx = 0; cx < gridWidth; cx++) {
        const idx = cy * gridWidth + cx;
        const w = cellWeight[idx];
        let neighborWeightSum = 0;
        let sum0 = 0;
        let sum1 = 0;
        let sum2 = 0;
        if (cx > 0) {
          const ew = edgeH[idx - 1];
          const n = (idx - 1) * 3;
          sum0 += deltas[n] * ew;
          sum1 += deltas[n + 1] * ew;
          sum2 += deltas[n + 2] * ew;
          neighborWeightSum += ew;
        }
        if (cx + 1 < gridWidth) {
          const ew = edgeH[idx];
          const n = (idx + 1) * 3;
          sum0 += deltas[n] * ew;
          sum1 += deltas[n + 1] * ew;
          sum2 += deltas[n + 2] * ew;
          neighborWeightSum += ew;
        }
        if (cy > 0) {
          const ew = edgeV[idx - gridWidth];
          const n = (idx - gridWidth) * 3;
          sum0 += deltas[n] * ew;
          sum1 += deltas[n + 1] * ew;
          sum2 += deltas[n + 2] * ew;
          neighborWeightSum += ew;
        }
        if (cy + 1 < gridHeight) {
          const ew = edgeV[idx];
          const n = (idx + gridWidth) * 3;
          sum0 += deltas[n] * ew;
          sum1 += deltas[n + 1] * ew;
          sum2 += deltas[n + 2] * ew;
          neighborWeightSum += ew;
        }
        const cellZero =
          outpaintMode && validCellFlags && !validCellFlags[idx]
            ? OUTPAINT_UNANCHORED_LAMBDA_ZERO
            : lambdaZero;
        const denom = w + lambdaLap * neighborWeightSum + cellZero;
        const o = idx * 3;
        const gs0 = (w * target[o] + lambdaLap * sum0) / denom;
        const gs1 = (w * target[o + 1] + lambdaLap * sum1) / denom;
        const gs2 = (w * target[o + 2] + lambdaLap * sum2) / denom;
        deltas[o] = clamp(
          deltas[o] + omega * (gs0 - deltas[o]),
          -maxDelta,
          maxDelta,
        );
        deltas[o + 1] = clamp(
          deltas[o + 1] + omega * (gs1 - deltas[o + 1]),
          -maxDelta,
          maxDelta,
        );
        deltas[o + 2] = clamp(
          deltas[o + 2] + omega * (gs2 - deltas[o + 2]),
          -maxDelta,
          maxDelta,
        );
      }
    }
  }

  let maxAbsDelta = 0;
  for (let i = 0; i < deltas.length; i++) {
    const a = Math.abs(deltas[i]);
    if (a > maxAbsDelta) maxAbsDelta = a;
  }

  const fieldStub = { gridWidth, gridHeight, deltas, cellLuma };
  let baseSq = 0;
  let afterSq = 0;
  let baseSeamSq = 0;
  let afterSeamSq = 0;
  let valCount = 0;
  let seamCount = 0;
  let baseShadowSq = 0;
  let afterShadowSq = 0;
  let baseShadowSumDa = 0;
  let baseShadowSumDb = 0;
  let afterShadowSumDa = 0;
  let afterShadowSumDb = 0;
  let shadowValCount = 0;
  const refLabTmp = new Float64Array(3);
  const diffLabTmp = new Float64Array(3);

  for (const s of samples) {
    if (!s.validation || s.excluded) continue;
    const baseR = clamp(s.ref[0] - s.delta[0], 0, 255);
    const baseG = clamp(s.ref[1] - s.delta[1], 0, 255);
    const baseB = clamp(s.ref[2] - s.delta[2], 0, 255);
    const baseLuma = 0.299 * baseR + 0.587 * baseG + 0.114 * baseB;
    const rawPred = sampleSpatialDelta(fieldStub, s.nx, s.ny, baseLuma);
    const darkAtten = clamp(
      (baseLuma - SPATIAL_DARK_ATTEN_OFFSET) * SPATIAL_DARK_ATTEN_INV_SPAN,
      SPATIAL_DARK_ATTEN_MIN,
      1,
    );
    let pr0 = rawPred[0] * darkAtten;
    let pr1 = rawPred[1] * darkAtten;
    let pr2 = rawPred[2] * darkAtten;
    const meanP = (pr0 + pr1 + pr2) * (1 / 3);
    const maxChroma = Math.max(
      SPATIAL_CHROMA_MIN_LIMIT,
      baseLuma * SPATIAL_CHROMA_LUMA_SCALE,
    );
    pr0 = meanP + clamp(pr0 - meanP, -maxChroma, maxChroma);
    pr1 = meanP + clamp(pr1 - meanP, -maxChroma, maxChroma);
    pr2 = meanP + clamp(pr2 - meanP, -maxChroma, maxChroma);

    const bSq =
      (s.delta[0] * s.delta[0] +
        s.delta[1] * s.delta[1] +
        s.delta[2] * s.delta[2]) /
      3;
    const e0 = s.delta[0] - pr0;
    const e1 = s.delta[1] - pr1;
    const e2 = s.delta[2] - pr2;
    const aSq = (e0 * e0 + e1 * e1 + e2 * e2) / 3;
    baseSq += bSq;
    afterSq += aSq;
    valCount++;
    if (s.isSeam) {
      baseSeamSq += bSq;
      afterSeamSq += aSq;
      seamCount++;
    }
    if (s.refLuma < SHADOW_LUMA_MAX) {
      baseShadowSq += bSq;
      afterShadowSq += aSq;
      shadowValCount++;
      const rr = s.ref[0];
      const rg = s.ref[1];
      const rb = s.ref[2];
      rgbToOklabInto(rr, rg, rb, refLabTmp, 0);
      oklabDiffFromRgbInto(
        refLabTmp[0],
        refLabTmp[1],
        refLabTmp[2],
        baseR,
        baseG,
        baseB,
        diffLabTmp,
      );
      baseShadowSumDa += diffLabTmp[1];
      baseShadowSumDb += diffLabTmp[2];

      const afterR = clamp(baseR + pr0, 0, 255);
      const afterG = clamp(baseG + pr1, 0, 255);
      const afterB = clamp(baseB + pr2, 0, 255);
      oklabDiffFromRgbInto(
        refLabTmp[0],
        refLabTmp[1],
        refLabTmp[2],
        afterR,
        afterG,
        afterB,
        diffLabTmp,
      );
      afterShadowSumDa += diffLabTmp[1];
      afterShadowSumDb += diffLabTmp[2];
    }
  }

  const baselineRmse = Math.sqrt(baseSq / Math.max(1, valCount));
  const rmse = Math.sqrt(afterSq / Math.max(1, valCount));
  const baselineSeamRmse = Math.sqrt(baseSeamSq / Math.max(1, seamCount));
  const seamRmse = Math.sqrt(afterSeamSq / Math.max(1, seamCount));
  const baselineShadowRmse = Math.sqrt(baseShadowSq / Math.max(1, shadowValCount));
  const shadowRmse = Math.sqrt(afterShadowSq / Math.max(1, shadowValCount));
  const baselineShadowChromaBias =
    shadowValCount > 0
      ? Math.hypot(
          baseShadowSumDa / shadowValCount,
          baseShadowSumDb / shadowValCount,
        )
      : 0;
  const shadowChromaBias =
    shadowValCount > 0
      ? Math.hypot(
          afterShadowSumDa / shadowValCount,
          afterShadowSumDb / shadowValCount,
        )
      : 0;

  const overallGain = baselineRmse - rmse;
  const overallRel = overallGain / Math.max(1, baselineRmse);
  const seamGain = baselineSeamRmse - seamRmse;
  const seamRel = seamGain / Math.max(1, baselineSeamRmse);
  const shadowDegraded =
    shadowValCount >= MIN_SHADOW_VALIDATION_SAMPLES &&
    (shadowRmse > baselineShadowRmse + MAX_SHADOW_RMSE_REGRESSION ||
      shadowChromaBias >
        baselineShadowChromaBias + MAX_SHADOW_CHROMA_BIAS_REGRESSION);

  let rejectionReason: string | undefined;
  const insufficientAnchors = outpaintMode
    ? anchoredFraction < MIN_ANCHORED_FRACTION || !outpaintSeamAnchored
    : anchoredFraction < MIN_ANCHORED_FRACTION ||
      anchoredSides < MIN_ANCHORED_SIDES;
  const seamGainThresh = outpaintMode ? 0.45 : 0.55;
  const seamRelThresh = outpaintMode ? 0.08 : 0.1;
  if (insufficientAnchors) {
    rejectionReason = "insufficient spatial anchors";
  } else if (valCount < MIN_SPATIAL_VALIDATION_SAMPLES) {
    rejectionReason = "insufficient validation samples";
  } else if (maxAbsDelta < MIN_PEAK_DELTA) {
    rejectionReason = "spatial residual is negligible";
  } else if (shadowDegraded) {
    rejectionReason = "spatial field degraded shadow tone or chroma";
  } else if (rmse > baselineRmse - 0.1 || (seamCount >= 16 && seamRmse > baselineSeamRmse)) {
    rejectionReason = "spatial field did not improve validation error";
  } else if (
    !(overallGain >= 0.35 && overallRel >= 0.06) &&
    !(seamCount >= 16 && seamGain >= seamGainThresh && seamRel >= seamRelThresh)
  ) {
    rejectionReason = "spatial improvement is too small";
  }

  return {
    gridWidth,
    gridHeight,
    deltas,
    cellLuma,
    accepted: !rejectionReason,
    rejectionReason,
    baselineRmse,
    rmse,
    baselineSeamRmse,
    seamRmse,
    maxAbsDelta,
    anchoredFraction,
    anchoredSides,
    validationSamples: valCount,
  };
}

/** Apply a validated SpatialColorField directly to RGB or RGBA pixels in-place.
 * When a global PhotometricModel will be applied afterwards via Photoshop Smart
 * Filters (Curves + Channel Mixer), pre-compensates via G^-1(G(I) + delta) so
 * the final rendered composite equals G(I) + delta without losing editable filters. */
export function applySpatialFieldToPixels(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4,
  field: SpatialColorField,
  globalModel: PhotometricModel | null,
): void {
  if (!field.accepted || width <= 0 || height <= 0) return;
  const compiled = globalModel?.accepted
    ? compilePhotometricTransform(globalModel)
    : null;

  const gridWidth = field.gridWidth;
  const gridHeight = field.gridHeight;
  const maxGx = gridWidth - 1;
  const maxGy = gridHeight - 1;
  const deltas = field.deltas;
  const cellLuma = field.cellLuma ?? null;
  const invW = 1 / width;
  const invH = 1 / height;

  // Precompute 1D X grid indices and blend weights once across image width.
  const x0IdxArr = new Int32Array(width);
  const x1IdxArr = new Int32Array(width);
  const fxArr = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    let gx = ((x + 0.5) * invW) * gridWidth - 0.5;
    if (gx < 0) gx = 0;
    else if (gx > maxGx) gx = maxGx;
    const x0 = gx | 0;
    const x1 = x0 < maxGx ? x0 + 1 : maxGx;
    x0IdxArr[x] = x0;
    x1IdxArr[x] = x1;
    fxArr[x] = gx - x0;
  }

  // Row-contracted 1D delta strip for non-bilateral fields without cellLuma.
  const rowDeltas = cellLuma ? null : new Float32Array(gridWidth * 3);
  const hasAlpha = channels === 4;

  if (!compiled) {
    for (let y = 0; y < height; y++) {
      let gy = ((y + 0.5) * invH) * gridHeight - 0.5;
      if (gy < 0) gy = 0;
      else if (gy > maxGy) gy = maxGy;
      const y0 = gy | 0;
      const y1 = y0 < maxGy ? y0 + 1 : maxGy;
      const fy = gy - y0;
      const invFy = 1 - fy;
      const r0Cell = y0 * gridWidth;
      const r1Cell = y1 * gridWidth;
      if (rowDeltas) {
        const r0Base = r0Cell * 3;
        const r1Base = r1Cell * 3;
        for (let i = 0; i < gridWidth * 3; i++) {
          rowDeltas[i] = deltas[r0Base + i] * invFy + deltas[r1Base + i] * fy;
        }
      }

      const rowOff = y * width * channels;
      for (let x = 0; x < width; x++) {
        const off = rowOff + x * channels;
        if (hasAlpha && pixels[off + 3] === 0) continue;
        const x0 = x0IdxArr[x];
        const x1 = x1IdxArr[x];
        const fx = fxArr[x];
        const invFx = 1 - fx;
        const r = pixels[off];
        const g = pixels[off + 1];
        const b = pixels[off + 2];

        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        let darkAtten = (luma - SPATIAL_DARK_ATTEN_OFFSET) * SPATIAL_DARK_ATTEN_INV_SPAN;
        if (darkAtten < SPATIAL_DARK_ATTEN_MIN) darkAtten = SPATIAL_DARK_ATTEN_MIN;
        else if (darkAtten > 1) darkAtten = 1;

        let rawDr: number;
        let rawDg: number;
        let rawDb: number;
        if (cellLuma) {
          const c00 = r0Cell + x0;
          const c10 = r0Cell + x1;
          const c01 = r1Cell + x0;
          const c11 = r1Cell + x1;
          const d00 = luma - cellLuma[c00];
          const t00 = d00 * d00 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
          const w00 = (invFx * invFy) / (1 + t00 * (1 + t00));
          const d10 = luma - cellLuma[c10];
          const t10 = d10 * d10 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
          const w10 = (fx * invFy) / (1 + t10 * (1 + t10));
          const d01 = luma - cellLuma[c01];
          const t01 = d01 * d01 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
          const w01 = (invFx * fy) / (1 + t01 * (1 + t01));
          const d11 = luma - cellLuma[c11];
          const t11 = d11 * d11 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
          const w11 = (fx * fy) / (1 + t11 * (1 + t11));
          const wSum = w00 + w10 + w01 + w11;
          const invW = wSum > 1e-8 ? 1 / wSum : 0;
          const i00 = c00 * 3;
          const i10 = c10 * 3;
          const i01 = c01 * 3;
          const i11 = c11 * 3;
          rawDr =
            (deltas[i00] * w00 +
              deltas[i10] * w10 +
              deltas[i01] * w01 +
              deltas[i11] * w11) *
            invW;
          rawDg =
            (deltas[i00 + 1] * w00 +
              deltas[i10 + 1] * w10 +
              deltas[i01 + 1] * w01 +
              deltas[i11 + 1] * w11) *
            invW;
          rawDb =
            (deltas[i00 + 2] * w00 +
              deltas[i10 + 2] * w10 +
              deltas[i01 + 2] * w01 +
              deltas[i11 + 2] * w11) *
            invW;
        } else {
          const o0 = x0 * 3;
          const o1 = x1 * 3;
          rawDr = rowDeltas![o0] * invFx + rowDeltas![o1] * fx;
          rawDg = rowDeltas![o0 + 1] * invFx + rowDeltas![o1 + 1] * fx;
          rawDb = rowDeltas![o0 + 2] * invFx + rowDeltas![o1 + 2] * fx;
        }

        let dr = rawDr * darkAtten;
        let dg = rawDg * darkAtten;
        let db = rawDb * darkAtten;

        const meanD = (dr + dg + db) * (1 / 3);
        const lumaChroma = luma * SPATIAL_CHROMA_LUMA_SCALE;
        const maxChroma =
          lumaChroma > SPATIAL_CHROMA_MIN_LIMIT ? lumaChroma : SPATIAL_CHROMA_MIN_LIMIT;
        let cr = dr - meanD;
        let cg = dg - meanD;
        let cb = db - meanD;
        if (cr > maxChroma) cr = maxChroma;
        else if (cr < -maxChroma) cr = -maxChroma;
        if (cg > maxChroma) cg = maxChroma;
        else if (cg < -maxChroma) cg = -maxChroma;
        if (cb > maxChroma) cb = maxChroma;
        else if (cb < -maxChroma) cb = -maxChroma;
        dr = meanD + cr;
        dg = meanD + cg;
        db = meanD + cb;

        const nr = r + dr;
        const ng = g + dg;
        const nb = b + db;
        pixels[off] = nr <= 0 ? 0 : nr >= 255 ? 255 : Math.round(nr);
        pixels[off + 1] = ng <= 0 ? 0 : ng >= 255 ? 255 : Math.round(ng);
        pixels[off + 2] = nb <= 0 ? 0 : nb >= 255 ? 255 : Math.round(nb);
      }
    }
    return;
  }

  const lut0 = compiled.luts[0];
  const lut1 = compiled.luts[1];
  const lut2 = compiled.luts[2];
  const invLut0 = compiled.inverseLuts[0];
  const invLut1 = compiled.inverseLuts[1];
  const invLut2 = compiled.inverseLuts[2];
  const colorMatrix = compiled.colorMatrix;
  const inverseMatrix = compiled.inverseMatrix;

  const m00 = colorMatrix ? colorMatrix.rows[0][0] : 0;
  const m01 = colorMatrix ? colorMatrix.rows[0][1] : 0;
  const m02 = colorMatrix ? colorMatrix.rows[0][2] : 0;
  const m10 = colorMatrix ? colorMatrix.rows[1][0] : 0;
  const m11 = colorMatrix ? colorMatrix.rows[1][1] : 0;
  const m12 = colorMatrix ? colorMatrix.rows[1][2] : 0;
  const m20 = colorMatrix ? colorMatrix.rows[2][0] : 0;
  const m21 = colorMatrix ? colorMatrix.rows[2][1] : 0;
  const m22 = colorMatrix ? colorMatrix.rows[2][2] : 0;
  const mo0 = colorMatrix ? colorMatrix.offsets[0] : 0;
  const mo1 = colorMatrix ? colorMatrix.offsets[1] : 0;
  const mo2 = colorMatrix ? colorMatrix.offsets[2] : 0;

  const im00 = inverseMatrix ? inverseMatrix.rows[0][0] : 0;
  const im01 = inverseMatrix ? inverseMatrix.rows[0][1] : 0;
  const im02 = inverseMatrix ? inverseMatrix.rows[0][2] : 0;
  const im10 = inverseMatrix ? inverseMatrix.rows[1][0] : 0;
  const im11 = inverseMatrix ? inverseMatrix.rows[1][1] : 0;
  const im12 = inverseMatrix ? inverseMatrix.rows[1][2] : 0;
  const im20 = inverseMatrix ? inverseMatrix.rows[2][0] : 0;
  const im21 = inverseMatrix ? inverseMatrix.rows[2][1] : 0;
  const im22 = inverseMatrix ? inverseMatrix.rows[2][2] : 0;
  const imo0 = inverseMatrix ? inverseMatrix.offsets[0] : 0;
  const imo1 = inverseMatrix ? inverseMatrix.offsets[1] : 0;
  const imo2 = inverseMatrix ? inverseMatrix.offsets[2] : 0;

  for (let y = 0; y < height; y++) {
    let gy = ((y + 0.5) * invH) * gridHeight - 0.5;
    if (gy < 0) gy = 0;
    else if (gy > maxGy) gy = maxGy;
    const y0 = gy | 0;
    const y1 = y0 < maxGy ? y0 + 1 : maxGy;
    const fy = gy - y0;
    const invFy = 1 - fy;
    const r0Cell = y0 * gridWidth;
    const r1Cell = y1 * gridWidth;
    if (rowDeltas) {
      const r0Base = r0Cell * 3;
      const r1Base = r1Cell * 3;
      for (let i = 0; i < gridWidth * 3; i++) {
        rowDeltas[i] = deltas[r0Base + i] * invFy + deltas[r1Base + i] * fy;
      }
    }

    const rowOff = y * width * channels;
    for (let x = 0; x < width; x++) {
      const off = rowOff + x * channels;
      if (hasAlpha && pixels[off + 3] === 0) continue;
      const x0 = x0IdxArr[x];
      const x1 = x1IdxArr[x];
      const fx = fxArr[x];
      const invFx = 1 - fx;

      const r = pixels[off];
      const g = pixels[off + 1];
      const b = pixels[off + 2];

      // Evaluate global photometric transform first so bilateral edge weights,
      // shadow attenuation, and chroma clamps match the post-global space used in fitting.
      let gr = lut0[r];
      let gg = lut1[g];
      let gb = lut2[b];
      if (colorMatrix) {
        const cmr = gr;
        const cmg = gg;
        const cmb = gb;
        const tr = m00 * cmr + m01 * cmg + m02 * cmb + mo0;
        const tg = m10 * cmr + m11 * cmg + m12 * cmb + mo1;
        const tb = m20 * cmr + m21 * cmg + m22 * cmb + mo2;
        gr = tr < 0 ? 0 : tr > 255 ? 255 : tr;
        gg = tg < 0 ? 0 : tg > 255 ? 255 : tg;
        gb = tb < 0 ? 0 : tb > 255 ? 255 : tb;
      }

      const luma = 0.299 * gr + 0.587 * gg + 0.114 * gb;
      let darkAtten = (luma - SPATIAL_DARK_ATTEN_OFFSET) * SPATIAL_DARK_ATTEN_INV_SPAN;
      if (darkAtten < SPATIAL_DARK_ATTEN_MIN) darkAtten = SPATIAL_DARK_ATTEN_MIN;
      else if (darkAtten > 1) darkAtten = 1;

      let rawDr: number;
      let rawDg: number;
      let rawDb: number;
      if (cellLuma) {
        const c00 = r0Cell + x0;
        const c10 = r0Cell + x1;
        const c01 = r1Cell + x0;
        const c11 = r1Cell + x1;
        const d00 = luma - cellLuma[c00];
        const t00 = d00 * d00 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        const w00 = (invFx * invFy) / (1 + t00 * (1 + t00));
        const d10 = luma - cellLuma[c10];
        const t10 = d10 * d10 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        const w10 = (fx * invFy) / (1 + t10 * (1 + t10));
        const d01 = luma - cellLuma[c01];
        const t01 = d01 * d01 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        const w01 = (invFx * fy) / (1 + t01 * (1 + t01));
        const d11 = luma - cellLuma[c11];
        const t11 = d11 * d11 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        const w11 = (fx * fy) / (1 + t11 * (1 + t11));
        const wSum = w00 + w10 + w01 + w11;
        const invW = wSum > 1e-8 ? 1 / wSum : 0;
        const i00 = c00 * 3;
        const i10 = c10 * 3;
        const i01 = c01 * 3;
        const i11 = c11 * 3;
        rawDr =
          (deltas[i00] * w00 +
            deltas[i10] * w10 +
            deltas[i01] * w01 +
            deltas[i11] * w11) *
          invW;
        rawDg =
          (deltas[i00 + 1] * w00 +
            deltas[i10 + 1] * w10 +
            deltas[i01 + 1] * w01 +
            deltas[i11 + 1] * w11) *
          invW;
        rawDb =
          (deltas[i00 + 2] * w00 +
            deltas[i10 + 2] * w10 +
            deltas[i01 + 2] * w01 +
            deltas[i11 + 2] * w11) *
          invW;
      } else {
        const o0 = x0 * 3;
        const o1 = x1 * 3;
        rawDr = rowDeltas![o0] * invFx + rowDeltas![o1] * fx;
        rawDg = rowDeltas![o0 + 1] * invFx + rowDeltas![o1 + 1] * fx;
        rawDb = rowDeltas![o0 + 2] * invFx + rowDeltas![o1 + 2] * fx;
      }

      let dr = rawDr * darkAtten;
      let dg = rawDg * darkAtten;
      let db = rawDb * darkAtten;

      const meanD = (dr + dg + db) * (1 / 3);
      const lumaChroma = luma * SPATIAL_CHROMA_LUMA_SCALE;
      const maxChroma =
        lumaChroma > SPATIAL_CHROMA_MIN_LIMIT ? lumaChroma : SPATIAL_CHROMA_MIN_LIMIT;
      let cr = dr - meanD;
      let cg = dg - meanD;
      let cb = db - meanD;
      if (cr > maxChroma) cr = maxChroma;
      else if (cr < -maxChroma) cr = -maxChroma;
      if (cg > maxChroma) cg = maxChroma;
      else if (cg < -maxChroma) cg = -maxChroma;
      if (cb > maxChroma) cb = maxChroma;
      else if (cb < -maxChroma) cb = -maxChroma;
      dr = meanD + cr;
      dg = meanD + cg;
      db = meanD + cb;

      let mr = gr + dr;
      let mg = gg + dg;
      let mb = gb + db;
      mr = mr < 0 ? 0 : mr > 255 ? 255 : mr;
      mg = mg < 0 ? 0 : mg > 255 ? 255 : mg;
      mb = mb < 0 ? 0 : mb > 255 ? 255 : mb;

      if (inverseMatrix) {
        const ar = mr;
        const ag = mg;
        const ab = mb;
        const xr = im00 * ar + im01 * ag + im02 * ab + imo0;
        const xg = im10 * ar + im11 * ag + im12 * ab + imo1;
        const xb = im20 * ar + im21 * ag + im22 * ab + imo2;
        mr = xr < 0 ? 0 : xr > 255 ? 255 : xr;
        mg = xg < 0 ? 0 : xg > 255 ? 255 : xg;
        mb = xb < 0 ? 0 : xb > 255 ? 255 : xb;
      }

      const loR = mr | 0;
      const ir =
        loR >= 255
          ? invLut0[255]
          : invLut0[loR] + (invLut0[loR + 1] - invLut0[loR]) * (mr - loR);
      const loG = mg | 0;
      const ig =
        loG >= 255
          ? invLut1[255]
          : invLut1[loG] + (invLut1[loG + 1] - invLut1[loG]) * (mg - loG);
      const loB = mb | 0;
      const ib =
        loB >= 255
          ? invLut2[255]
          : invLut2[loB] + (invLut2[loB + 1] - invLut2[loB]) * (mb - loB);

      let stepR = ir - r;
      if (stepR < -MAX_PRECOMP_STEP) stepR = -MAX_PRECOMP_STEP;
      else if (stepR > MAX_PRECOMP_STEP) stepR = MAX_PRECOMP_STEP;
      let stepG = ig - g;
      if (stepG < -MAX_PRECOMP_STEP) stepG = -MAX_PRECOMP_STEP;
      else if (stepG > MAX_PRECOMP_STEP) stepG = MAX_PRECOMP_STEP;
      let stepB = ib - b;
      if (stepB < -MAX_PRECOMP_STEP) stepB = -MAX_PRECOMP_STEP;
      else if (stepB > MAX_PRECOMP_STEP) stepB = MAX_PRECOMP_STEP;

      const outR = r + stepR;
      const outG = g + stepG;
      const outB = b + stepB;
      pixels[off] = outR <= 0 ? 0 : outR >= 255 ? 255 : Math.round(outR);
      pixels[off + 1] = outG <= 0 ? 0 : outG >= 255 ? 255 : Math.round(outG);
      pixels[off + 2] = outB <= 0 ? 0 : outB >= 255 ? 255 : Math.round(outB);
    }
  }
}
