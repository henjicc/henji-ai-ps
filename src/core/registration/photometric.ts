import type { RegistrationFrame, SimilarityTransform } from "./types";
import { inverseTransformPoint } from "./transform";
import {
  PHOTOMETRIC_CURVE_KNOTS,
  buildAffineCurvePoints,
  buildCurveLut,
  determinant3x3,
  oklabDistance,
  rgbToOklab,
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

interface PreparedFrame {
  width: number;
  height: number;
  rgb: Float32Array;
  gradient: Float32Array;
  unclippedMask: Uint8Array;
  validMask?: Uint8Array;
}

interface EvaluationMetrics {
  rmse: number;
  oklabRmse: number;
  seamRmse: number;
  count: number;
  clipping: number;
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

const MAX_SAMPLES = 60_000;
const MIN_VALIDATION_SAMPLES = 96;
const MAX_EXCLUDED_FRACTION = 0.68;
const LUMINANCE_WEIGHTS = [0.299, 0.587, 0.114] as const;
const CURVE_MAX_DEVIATION = 52;
const CURVE_MIN_SLOPE = 0.42;
const CURVE_MAX_SLOPE = 1.78;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Separable [1, 2, 1] Gaussian pre-smoothing + local gradient magnitude.
 * Removes high-frequency resampling/VAE micro-texture noise that otherwise
 * causes OLS regression dilution and false outlier inflation. */
export function prepareSmoothedFrame(frame: RegistrationFrame): PreparedFrame {
  const { width, height, validMask } = frame;
  const count = width * height;
  const src = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const srcOff = i * frame.components;
    const dstOff = i * 3;
    if (frame.components >= 3) {
      src[dstOff] = frame.data[srcOff];
      src[dstOff + 1] = frame.data[srcOff + 1];
      src[dstOff + 2] = frame.data[srcOff + 2];
    } else {
      const v = frame.data[srcOff];
      src[dstOff] = v;
      src[dstOff + 1] = v;
      src[dstOff + 2] = v;
    }
  }

  let rgb = src;
  // Track saturated/clipped pixels (<=1 or >=254) so 3x3 smoothing never blends
  // clipped highlights/blacks into valid neighboring tones.
  const unclippedMask = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (validMask && !validMask[i]) continue;
    const o = i * 3;
    if (
      src[o] > 1 &&
      src[o] < 254 &&
      src[o + 1] > 1 &&
      src[o + 1] < 254 &&
      src[o + 2] > 1 &&
      src[o + 2] < 254
    ) {
      unclippedMask[i] = 1;
    }
  }

  if (width >= 8 && height >= 8) {
    const horiz = new Float32Array(count * 3);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const idx = row + x;
        if (validMask && !validMask[idx]) continue;
        const left = x > 0 ? idx - 1 : idx;
        const right = x + 1 < width ? idx + 1 : idx;
        const wL = unclippedMask[left] ? 1 : 0;
        const wR = unclippedMask[right] ? 1 : 0;
        const wC = unclippedMask[idx] ? 2 : 0;
        const wSum = wL + wC + wR;
        const oL = left * 3;
        const oC = idx * 3;
        const oR = right * 3;
        if (wSum <= 0) {
          horiz[oC] = src[oC];
          horiz[oC + 1] = src[oC + 1];
          horiz[oC + 2] = src[oC + 2];
        } else {
          horiz[oC] = (src[oL] * wL + src[oC] * wC + src[oR] * wR) / wSum;
          horiz[oC + 1] =
            (src[oL + 1] * wL + src[oC + 1] * wC + src[oR + 1] * wR) / wSum;
          horiz[oC + 2] =
            (src[oL + 2] * wL + src[oC + 2] * wC + src[oR + 2] * wR) / wSum;
        }
      }
    }

    const vert = new Float32Array(count * 3);
    for (let y = 0; y < height; y++) {
      const yUp = y > 0 ? y - 1 : y;
      const yDn = y + 1 < height ? y + 1 : y;
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (validMask && !validMask[idx]) continue;
        const up = yUp * width + x;
        const dn = yDn * width + x;
        const wU = unclippedMask[up] ? 1 : 0;
        const wD = unclippedMask[dn] ? 1 : 0;
        const wC = unclippedMask[idx] ? 2 : 0;
        const wSum = wU + wC + wD;
        const oU = up * 3;
        const oC = idx * 3;
        const oD = dn * 3;
        if (wSum <= 0) {
          vert[oC] = horiz[oC];
          vert[oC + 1] = horiz[oC + 1];
          vert[oC + 2] = horiz[oC + 2];
        } else {
          vert[oC] = (horiz[oU] * wU + horiz[oC] * wC + horiz[oD] * wD) / wSum;
          vert[oC + 1] =
            (horiz[oU + 1] * wU + horiz[oC + 1] * wC + horiz[oD + 1] * wD) /
            wSum;
          vert[oC + 2] =
            (horiz[oU + 2] * wU + horiz[oC + 2] * wC + horiz[oD + 2] * wD) /
            wSum;
        }
      }
    }
    rgb = vert;
  }

  const gradient = new Float32Array(count);
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      if (validMask && !validMask[idx]) continue;
      const l = (idx - 1) * 3;
      const r = (idx + 1) * 3;
      const u = (idx - width) * 3;
      const d = (idx + width) * 3;
      let gSum = 0;
      for (let c = 0; c < 3; c++) {
        const dx = Math.abs(rgb[r + c] - rgb[l + c]) * 0.5;
        const dy = Math.abs(rgb[d + c] - rgb[u + c]) * 0.5;
        gSum += Math.hypot(dx, dy);
      }
      gradient[idx] = gSum / 3;
    }
  }

  return { width, height, rgb, gradient, unclippedMask, validMask };
}

function preparedPixelRgb(
  frame: PreparedFrame,
  x: number,
  y: number,
): [number, number, number] | null {
  if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) return null;
  const pixel = y * frame.width + x;
  if (frame.validMask && !frame.validMask[pixel]) return null;
  const offset = pixel * 3;
  return [frame.rgb[offset], frame.rgb[offset + 1], frame.rgb[offset + 2]];
}

function preparedBilinearRgb(
  frame: PreparedFrame,
  x: number,
  y: number,
): { rgb: [number, number, number]; gradient: number } | null {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const p00 = preparedPixelRgb(frame, x0, y0);
  const p10 = preparedPixelRgb(frame, x0 + 1, y0);
  const p01 = preparedPixelRgb(frame, x0, y0 + 1);
  const p11 = preparedPixelRgb(frame, x0 + 1, y0 + 1);
  if (!p00 || !p10 || !p01 || !p11) return null;
  const fx = x - x0;
  const fy = y - y0;
  const rgb: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const top = p00[c] * (1 - fx) + p10[c] * fx;
    const bottom = p01[c] * (1 - fx) + p11[c] * fx;
    rgb[c] = top * (1 - fy) + bottom * fy;
  }
  const g00 = frame.gradient[y0 * frame.width + x0];
  const g10 = frame.gradient[y0 * frame.width + x0 + 1];
  const g01 = frame.gradient[(y0 + 1) * frame.width + x0];
  const g11 = frame.gradient[(y0 + 1) * frame.width + x0 + 1];
  const gradient =
    (g00 * (1 - fx) + g10 * fx) * (1 - fy) +
    (g01 * (1 - fx) + g11 * fx) * fy;
  return { rgb, gradient };
}

function quantile(sorted: readonly number[], q: number): number {
  if (!sorted.length) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor((sorted.length - 1) * q)),
  );
  return sorted[index];
}

function residual(
  sample: ColorSample,
  gains: readonly number[],
  biases: readonly number[],
): number {
  let squared = 0;
  for (let channel = 0; channel < 3; channel++) {
    const predicted = gains[channel] * sample.moving[channel] + biases[channel];
    const error = sample.reference[channel] - predicted;
    squared += error * error;
  }
  return Math.sqrt(squared / 3);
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

function solveAffine(
  samples: ColorSample[],
  channel: number | null,
): { gain: number; bias: number } {
  let sw = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (const sample of samples) {
    if (sample.validation || sample.excluded || sample.weight <= 0) continue;
    const weight = sample.weight * sample.priorWeight;
    if (weight <= 0) continue;
    const channels = channel === null ? [0, 1, 2] : [channel];
    for (const current of channels) {
      const x = sample.moving[current];
      const y = sample.reference[current];
      sw += weight;
      sx += weight * x;
      sy += weight * y;
      sxx += weight * x * x;
      sxy += weight * x * y;
    }
  }
  const denominator = sw * sxx - sx * sx;
  if (sw <= 0 || Math.abs(denominator) < 1e-6) return { gain: 1, bias: 0 };
  return {
    gain: clamp((sw * sxy - sx * sy) / denominator, 0.65, 1.5),
    bias: clamp((sy * sxx - sx * sxy) / denominator, -48, 48),
  };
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

  const updateWeights = () => {
    const residuals = active.map((sample) => residual(sample, gains, biases));
    const sorted = [...residuals].sort((a, b) => a - b);
    const cutoff = Math.max(10, quantile(sorted, 0.25) * 3.5);
    let positiveCount = 0;
    for (let index = 0; index < active.length; index++) {
      const error = residuals[index];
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
      const fallbackDelta = Math.max(3, quantile(sorted, 0.5) * 1.5);
      for (let index = 0; index < active.length; index++) {
        const error = residuals[index];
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
    if (kind === "luminance") {
      const fit = solveAffine(samples, null);
      gains = [fit.gain, fit.gain, fit.gain];
      biases = [fit.bias, fit.bias, fit.bias];
    } else {
      const fits = [0, 1, 2].map((channel) => solveAffine(samples, channel));
      gains = fits.map((fit) => fit.gain) as [number, number, number];
      biases = fits.map((fit) => fit.bias) as [number, number, number];
    }
    updateWeights();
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

/** Fit a smooth 9-knot monotone non-linear tone curve per R/G/B channel using
 * tone-stratified, low-gradient & seam-weighted Tikhonov-regularized least squares. */
function fitMonotoneCurveCandidate(
  samples: ColorSample[],
  affinePrior: AffineCandidate,
): [CurvePoint[], CurvePoint[], CurvePoint[]] | null {
  const active = samples.filter(
    (sample) => !sample.validation && !sample.excluded && sample.weight > 0,
  );
  if (active.length < 48) return null;

  const knots = PHOTOMETRIC_CURVE_KNOTS;
  const kCount = knots.length;
  const binCount = 8;
  const binTotals = new Float64Array(binCount);
  let totalPriorWeight = 0;
  for (const sample of active) {
    const lum =
      sample.moving[0] * LUMINANCE_WEIGHTS[0] +
      sample.moving[1] * LUMINANCE_WEIGHTS[1] +
      sample.moving[2] * LUMINANCE_WEIGHTS[2];
    const bin = Math.min(binCount - 1, Math.max(0, Math.floor((lum / 256) * binCount)));
    const w = sample.weight * sample.priorWeight;
    binTotals[bin] += w;
    totalPriorWeight += w;
  }
  if (totalPriorWeight <= 1e-6) return null;
  const meanBin = totalPriorWeight / binCount;
  const binScales = new Float64Array(binCount);
  for (let b = 0; b < binCount; b++) {
    binScales[b] =
      binTotals[b] > 1e-6
        ? clamp(meanBin / binTotals[b], 0.5, 2.5)
        : 1;
  }

  const curves: CurvePoint[][] = [];
  for (let channel = 0; channel < 3; channel++) {
    const mat = new Float64Array(kCount * kCount);
    const rhs = new Float64Array(kCount);
    let weightSum = 0;

    for (const sample of active) {
      const lum =
        sample.moving[0] * LUMINANCE_WEIGHTS[0] +
        sample.moving[1] * LUMINANCE_WEIGHTS[1] +
        sample.moving[2] * LUMINANCE_WEIGHTS[2];
      const bin = Math.min(binCount - 1, Math.max(0, Math.floor((lum / 256) * binCount)));
      const w = sample.weight * sample.priorWeight * binScales[bin];
      if (w <= 0) continue;
      weightSum += w;

      const x = clamp(sample.moving[channel], 0, 255);
      const y = sample.reference[channel];
      let seg = 0;
      while (seg < kCount - 2 && x > knots[seg + 1]) seg++;
      const span = knots[seg + 1] - knots[seg];
      const t = clamp((x - knots[seg]) / span, 0, 1);
      const phi0 = 1 - t;
      const phi1 = t;

      mat[seg * kCount + seg] += w * phi0 * phi0;
      mat[seg * kCount + (seg + 1)] += w * phi0 * phi1;
      mat[(seg + 1) * kCount + seg] += w * phi1 * phi0;
      mat[(seg + 1) * kCount + (seg + 1)] += w * phi1 * phi1;
      rhs[seg] += w * phi0 * y;
      rhs[seg + 1] += w * phi1 * y;
    }
    if (weightSum <= 1e-6) return null;

    // Second-difference smoothness penalty: prevents oscillation or banding.
    const lambdaSmooth = weightSum * 0.014;
    for (let j = 1; j < kCount - 1; j++) {
      const coeffs: [number, number][] = [
        [j - 1, 1],
        [j, -2],
        [j + 1, 1],
      ];
      for (const [rIdx, rVal] of coeffs) {
        for (const [cIdx, cVal] of coeffs) {
          mat[rIdx * kCount + cIdx] += lambdaSmooth * rVal * cVal;
        }
      }
    }

    // Gentle anchor toward the robust affine prior for unobserved shadow/highlight tails.
    const lambdaAnchor = weightSum * 0.0022;
    const gain = affinePrior.gains[channel];
    const bias = affinePrior.biases[channel];
    for (let j = 0; j < kCount; j++) {
      const priorVal = clamp(gain * knots[j] + bias, 0, 255);
      mat[j * kCount + j] += lambdaAnchor;
      rhs[j] += lambdaAnchor * priorVal;
    }

    const solved = solveLinearSystem(mat, rhs, kCount);
    if (!solved) return null;
    curves.push(projectMonotoneCurve(solved, knots));
  }

  return curves as [CurvePoint[], CurvePoint[], CurvePoint[]];
}

/** Fit a ridge-regularized 3x3 + offset color matrix on curve-corrected samples
 * to capture saturation loss and cross-channel hue shifts (Channel Mixer Smart Filter). */
function fitColorMatrixCandidate(
  samples: ColorSample[],
  stage1Luts: [Float32Array, Float32Array, Float32Array],
): PhotometricColorMatrix | null {
  const active = samples.filter(
    (sample) => !sample.validation && !sample.excluded && sample.weight > 0,
  );
  if (active.length < 64) return null;

  const baseMat = new Float64Array(16);
  const rhsList = [new Float64Array(4), new Float64Array(4), new Float64Array(4)];
  let totalWeight = 0;

  for (const sample of active) {
    const w = sample.weight * sample.priorWeight;
    if (w <= 0) continue;
    totalWeight += w;
    const u0 = sampleLut(stage1Luts[0], sample.moving[0]) / 255;
    const u1 = sampleLut(stage1Luts[1], sample.moving[1]) / 255;
    const u2 = sampleLut(stage1Luts[2], sample.moving[2]) / 255;
    const feat = [u0, u1, u2, 1];
    for (let r = 0; r < 4; r++) {
      const wr = w * feat[r];
      for (let c = 0; c < 4; c++) {
        baseMat[r * 4 + c] += wr * feat[c];
      }
      rhsList[0][r] += wr * (sample.reference[0] / 255);
      rhsList[1][r] += wr * (sample.reference[1] / 255);
      rhsList[2][r] += wr * (sample.reference[2] / 255);
    }
  }
  if (totalWeight <= 1e-6) return null;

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

function collectSamples(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  transform: SimilarityTransform,
): { samples: ColorSample[]; step: number } | null {
  const refPrepared = prepareSmoothedFrame(reference);
  const movPrepared = prepareSmoothedFrame(moving);
  const step = Math.max(
    2,
    Math.ceil(Math.sqrt((reference.width * reference.height) / MAX_SAMPLES)),
  );
  const samples: ColorSample[] = [];
  const start = Math.max(1, Math.floor(step / 2));
  for (let y = start; y < reference.height - 1; y += step) {
    for (let x = start; x < reference.width - 1; x += step) {
      const idx = y * reference.width + x;
      if (!refPrepared.unclippedMask[idx]) continue;
      const referenceColor = preparedPixelRgb(refPrepared, x, y);
      if (!referenceColor) continue;
      const source = inverseTransformPoint(transform, x, y);
      if (!source) return null;
      const sx = Math.round(source.x);
      const sy = Math.round(source.y);
      if (
        sx >= 0 &&
        sy >= 0 &&
        sx < moving.width &&
        sy < moving.height &&
        !movPrepared.unclippedMask[sy * moving.width + sx]
      ) {
        continue;
      }
      const movingSample = preparedBilinearRgb(movPrepared, source.x, source.y);
      if (!movingSample) continue;
      const movingColor = movingSample.rgb;
      // Fully clipped values carry little information about exposure and can
      // be a genuine edit (for example black hair changed to white).
      if (
        referenceColor.some((value) => value <= 1 || value >= 254) ||
        movingColor.some((value) => value <= 1 || value >= 254)
      ) {
        continue;
      }
      const refGrad = refPrepared.gradient[idx];
      const grad = Math.max(refGrad, movingSample.gradient);
      const flatWeight = 1 / (1 + (grad / 32) * (grad / 32));
      const normEdgeDist = Math.min(
        x / reference.width,
        (reference.width - 1 - x) / reference.width,
        y / reference.height,
        (reference.height - 1 - y) / reference.height,
      );
      const isSeam = normEdgeDist < 0.2;
      const seamBoost = 1 + 0.45 * Math.exp(-normEdgeDist / 0.14);

      const gridX = Math.floor(x / step);
      const gridY = Math.floor(y / step);
      const hash = (gridX * 73856093) ^ (gridY * 19349663);
      samples.push({
        x,
        y,
        reference: referenceColor,
        moving: movingColor,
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
  const errors = samples.map(residualFn).sort((a, b) => a - b);
  const q10 = quantile(errors, 0.1);
  const q20 = quantile(errors, 0.2);
  const q28 = quantile(errors, 0.28);
  const coreSpread = Math.max(0, q28 - q10);
  const threshold = Math.max(8, q20 + Math.max(4, coreSpread * 6));
  const gridWidth = Math.ceil(width / step);
  const gridHeight = Math.ceil(height / step);
  const changed = new Uint8Array(gridWidth * gridHeight);
  for (const sample of samples) {
    if (residualFn(sample) < threshold) continue;
    const gridX = Math.floor(sample.x / step);
    const gridY = Math.floor(sample.y / step);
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
  refOklabCache: readonly [number, number, number][],
  validationSamples: readonly ColorSample[],
): EvaluationMetrics {
  let squared = 0;
  let oklabSq = 0;
  let seamSq = 0;
  let seamCount = 0;
  let clipped = 0;
  const count = validationSamples.length;

  for (let idx = 0; idx < count; idx++) {
    const sample = validationSamples[idx];
    let p0 = sampleLut(luts[0], sample.moving[0]);
    let p1 = sampleLut(luts[1], sample.moving[1]);
    let p2 = sampleLut(luts[2], sample.moving[2]);
    let raw0 = p0;
    let raw1 = p1;
    let raw2 = p2;
    if (matrix) {
      const { rows, offsets } = matrix;
      raw0 = rows[0][0] * p0 + rows[0][1] * p1 + rows[0][2] * p2 + offsets[0];
      raw1 = rows[1][0] * p0 + rows[1][1] * p1 + rows[1][2] * p2 + offsets[1];
      raw2 = rows[2][0] * p0 + rows[2][1] * p1 + rows[2][2] * p2 + offsets[2];
      p0 = clamp(raw0, 0, 255);
      p1 = clamp(raw1, 0, 255);
      p2 = clamp(raw2, 0, 255);
    }

    const e0 = sample.reference[0] - p0;
    const e1 = sample.reference[1] - p1;
    const e2 = sample.reference[2] - p2;
    const errSq = (e0 * e0 + e1 * e1 + e2 * e2) / 3;
    squared += errSq;
    if (sample.isSeam) {
      seamSq += errSq;
      seamCount++;
    }

    const predLab = rgbToOklab(p0, p1, p2);
    const labErr = oklabDistance(refOklabCache[idx], predLab);
    oklabSq += labErr * labErr;

    const raws = [raw0, raw1, raw2];
    for (let c = 0; c < 3; c++) {
      const src = sample.moving[c];
      if (src > 2 && src < 253 && (raws[c] <= 0.5 || raws[c] >= 254.5)) {
        clipped++;
      }
    }
  }
  void samples;
  return {
    rmse: Math.sqrt(squared / Math.max(1, count)),
    oklabRmse: Math.sqrt(oklabSq / Math.max(1, count)),
    seamRmse: Math.sqrt(seamSq / Math.max(1, seamCount)),
    count,
    clipping: clipped / Math.max(1, count * 3),
  };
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
): PhotometricModel | null {
  const collected = collectSamples(reference, moving, transform);
  if (!collected || collected.samples.length < 100) return null;
  const { samples, step } = collected;

  // The first robust color fit exists only to discover edited pixels. Those
  // pixels are then hard-excluded; they never participate in the final fit.
  // On pass 2, evaluate against a smooth non-linear curve when available so
  // genuine gamma/S-curve tone shifts in shadows/highlights aren't misread as edits.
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
      const prelimCurves = fitMonotoneCurveCandidate(samples, initial);
      if (prelimCurves) {
        const prelimLuts: [Float32Array, Float32Array, Float32Array] = [
          buildCurveLut(prelimCurves[0]),
          buildCurveLut(prelimCurves[1]),
          buildCurveLut(prelimCurves[2]),
        ];
        residualFn = (sample: ColorSample) => {
          const e0 =
            sample.reference[0] - sampleLut(prelimLuts[0], sample.moving[0]);
          const e1 =
            sample.reference[1] - sampleLut(prelimLuts[1], sample.moving[1]);
          const e2 =
            sample.reference[2] - sampleLut(prelimLuts[2], sample.moving[2]);
          return Math.sqrt((e0 * e0 + e1 * e1 + e2 * e2) / 3);
        };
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
  const refOklabCache = validationSamples.map((sample) =>
    rgbToOklab(sample.reference[0], sample.reference[1], sample.reference[2]),
  );

  const idLuts = identityLuts();
  const lumLuts = lutsFromAffine(luminance);
  const rgbLuts = lutsFromAffine(color);

  const identityEvaluation = evaluateMapping(
    samples,
    idLuts,
    null,
    refOklabCache,
    validationSamples,
  );
  const luminanceEvaluation = evaluateMapping(
    samples,
    lumLuts,
    null,
    refOklabCache,
    validationSamples,
  );
  const colorEvaluation = evaluateMapping(
    samples,
    rgbLuts,
    null,
    refOklabCache,
    validationSamples,
  );

  let selectedKind: PhotometricModelKind = "luminance";
  let selectedAffine: AffineCandidate = luminance;
  let selectedLuts = lumLuts;
  let selectedEvaluation = luminanceEvaluation;
  let selectedCurves: [CurvePoint[], CurvePoint[], CurvePoint[]] | undefined;

  if (scope === "color") {
    selectedKind = "rgb";
    selectedAffine = color;
    selectedLuts = rgbLuts;
    selectedEvaluation = colorEvaluation;
  } else if (scope === "auto") {
    const colorMustGain = Math.max(0.35, identityEvaluation.rmse * 0.03);
    if (colorEvaluation.rmse + colorMustGain < luminanceEvaluation.rmse) {
      selectedKind = "rgb";
      selectedAffine = color;
      selectedLuts = rgbLuts;
      selectedEvaluation = colorEvaluation;
    }
  }

  // Stage 1B: Non-linear monotone 9-knot curve upgrade (beats linear on gamma/S-curve/split-tone).
  if (scope !== "luminance" && excludedFraction <= MAX_EXCLUDED_FRACTION) {
    const curveCandidate = fitMonotoneCurveCandidate(samples, color);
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
      );
      const curveMustGain = Math.max(0.25, identityEvaluation.rmse * 0.025);
      if (
        curveEvaluation.clipping <= 0.03 &&
        curveEvaluation.rmse + curveMustGain < selectedEvaluation.rmse &&
        curveEvaluation.oklabRmse <= selectedEvaluation.oklabRmse + 0.05
      ) {
        selectedKind = "curve";
        selectedAffine = color;
        selectedLuts = curveLuts;
        selectedEvaluation = curveEvaluation;
        selectedCurves = curveCandidate;
      }
    }
  }

  // Stage 2: Optional 3x3 cross-channel matrix (Channel Mixer Smart Filter) for
  // saturation attenuation and hue cross-talk that 1D curves cannot fix.
  let selectedMatrix: PhotometricColorMatrix | undefined;
  const stage1Improved = selectedEvaluation.rmse < identityEvaluation.rmse - 0.2;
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
        (strongRmseGain || strongPerceptualGain)
      ) {
        selectedMatrix = matrixCandidate;
        if (!stage1Improved) {
          selectedKind = "identity";
          selectedCurves = undefined;
        }
        selectedEvaluation = matrixEvaluation;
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
