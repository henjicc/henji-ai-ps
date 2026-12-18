import type { RegistrationFrame, SimilarityTransform } from "./types";
import { inverseTransformPoint } from "./transform";

export type PhotometricCorrectionScope = "auto" | "luminance" | "color";
export type PhotometricModelKind = "identity" | "luminance" | "rgb";

interface ColorSample {
  x: number;
  y: number;
  reference: [number, number, number];
  moving: [number, number, number];
  validation: boolean;
  excluded: boolean;
  weight: number;
}

interface Candidate {
  kind: Exclude<PhotometricModelKind, "identity">;
  gains: [number, number, number];
  biases: [number, number, number];
}

export interface PhotometricModel {
  /** Apply reference ~= gain * moving + bias. */
  gains: [number, number, number];
  biases: [number, number, number];
  kind: PhotometricModelKind;
  accepted: boolean;
  rejectionReason?: string;
  brightnessGain: number;
  brightnessBias: number;
  saturationScale: number;
  /** Validation error after the selected mapping. */
  rmse: number;
  baselineRmse: number;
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

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function pixelRgb(
  frame: RegistrationFrame,
  x: number,
  y: number,
): [number, number, number] | null {
  if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) return null;
  const pixel = y * frame.width + x;
  if (frame.validMask && !frame.validMask[pixel]) return null;
  const offset = pixel * frame.components;
  if (frame.components >= 3) {
    return [frame.data[offset], frame.data[offset + 1], frame.data[offset + 2]];
  }
  const value = frame.data[offset];
  return [value, value, value];
}

function bilinearRgb(
  frame: RegistrationFrame,
  x: number,
  y: number,
): [number, number, number] | null {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const p00 = pixelRgb(frame, x0, y0);
  const p10 = pixelRgb(frame, x0 + 1, y0);
  const p01 = pixelRgb(frame, x0, y0 + 1);
  const p11 = pixelRgb(frame, x0 + 1, y0 + 1);
  if (!p00 || !p10 || !p01 || !p11) return null;
  const fx = x - x0;
  const fy = y - y0;
  return [0, 1, 2].map((channel) => {
    const top = p00[channel] * (1 - fx) + p10[channel] * fx;
    const bottom = p01[channel] * (1 - fx) + p11[channel] * fx;
    return top * (1 - fy) + bottom * fy;
  }) as [number, number, number];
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
    const channels = channel === null ? [0, 1, 2] : [channel];
    for (const current of channels) {
      const weight = sample.weight;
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
  kind: Candidate["kind"],
): Candidate {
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
  kind: Candidate["kind"],
): Candidate {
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
        0.5 * (a.reference[c] - gain * a.moving[c] + (b.reference[c] - gain * b.moving[c])),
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
  kind: Candidate["kind"],
  width: number,
  height: number,
): Candidate {
  const candidates: Candidate[] = [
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

function fitCandidate(
  samples: ColorSample[],
  kind: Candidate["kind"],
  width: number,
  height: number,
): Candidate {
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
          error <= fallbackDelta ? 1 : fallbackDelta / Math.max(fallbackDelta, error);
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

function collectSamples(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  transform: SimilarityTransform,
): { samples: ColorSample[]; step: number } | null {
  const step = Math.max(
    2,
    Math.ceil(Math.sqrt((reference.width * reference.height) / MAX_SAMPLES)),
  );
  const samples: ColorSample[] = [];
  const start = Math.max(1, Math.floor(step / 2));
  for (let y = start; y < reference.height - 1; y += step) {
    for (let x = start; x < reference.width - 1; x += step) {
      const referenceColor = pixelRgb(reference, x, y);
      if (!referenceColor) continue;
      const source = inverseTransformPoint(transform, x, y);
      if (!source) return null;
      const movingColor = bilinearRgb(moving, source.x, source.y);
      if (!movingColor) continue;
      // Fully clipped values carry little information about exposure and can
      // be a genuine edit (for example black hair changed to white).
      if (
        referenceColor.some((value) => value <= 1 || value >= 254) ||
        movingColor.some((value) => value <= 1 || value >= 254)
      ) {
        continue;
      }
      const gridX = Math.floor(x / step);
      const gridY = Math.floor(y / step);
      const hash = (gridX * 73856093) ^ (gridY * 19349663);
      samples.push({
        x,
        y,
        reference: referenceColor,
        moving: movingColor,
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
  candidate: Candidate,
  width: number,
  height: number,
  step: number,
): number {
  const errors = samples
    .map((sample) => residual(sample, candidate.gains, candidate.biases))
    .sort((a, b) => a - b);
  const q10 = quantile(errors, 0.1);
  const q20 = quantile(errors, 0.2);
  const q28 = quantile(errors, 0.28);
  const coreSpread = Math.max(0, q28 - q10);
  const threshold = Math.max(8, q20 + Math.max(4, coreSpread * 6));
  const gridWidth = Math.ceil(width / step);
  const gridHeight = Math.ceil(height / step);
  const changed = new Uint8Array(gridWidth * gridHeight);
  for (const sample of samples) {
    if (residual(sample, candidate.gains, candidate.biases) < threshold)
      continue;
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

function evaluate(
  samples: ColorSample[],
  gains: readonly number[],
  biases: readonly number[],
): { rmse: number; count: number; clipping: number } {
  let squared = 0;
  let count = 0;
  let clipped = 0;
  const validation = samples.filter(
    (sample) => sample.validation && !sample.excluded,
  );
  for (const sample of validation) {
    const error = residual(sample, gains, biases);
    squared += error * error;
    count++;
    for (let channel = 0; channel < 3; channel++) {
      const source = sample.moving[channel];
      const mapped = gains[channel] * source + biases[channel];
      if (source > 2 && source < 253 && (mapped < 0 || mapped > 255)) clipped++;
    }
  }
  return {
    rmse: Math.sqrt(squared / Math.max(1, count)),
    count,
    clipping: clipped / Math.max(1, count * 3),
  };
}

function saturation(rgb: [number, number, number]): number {
  const max = Math.max(...rgb);
  const min = Math.min(...rgb);
  return max <= 1 ? 0 : (max - min) / max;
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
  let iterations = 0;
  for (let iteration = 0; iteration < 2; iteration++) {
    iterations++;
    const initial = fitCandidate(samples, "rgb", reference.width, reference.height);
    if (
      excludeChangedRegion(
        samples,
        initial,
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
  const luminance = fitCandidate(
    samples,
    "luminance",
    reference.width,
    reference.height,
  );
  const color = fitCandidate(
    samples,
    "rgb",
    reference.width,
    reference.height,
  );
  const identityEvaluation = evaluate(samples, [1, 1, 1], [0, 0, 0]);
  const luminanceEvaluation = evaluate(
    samples,
    luminance.gains,
    luminance.biases,
  );
  const colorEvaluation = evaluate(samples, color.gains, color.biases);

  let selected = luminance;
  let selectedEvaluation = luminanceEvaluation;
  if (scope === "color") {
    selected = color;
    selectedEvaluation = colorEvaluation;
  } else if (scope === "auto") {
    const colorMustGain = Math.max(0.35, identityEvaluation.rmse * 0.03);
    if (colorEvaluation.rmse + colorMustGain < luminanceEvaluation.rmse) {
      selected = color;
      selectedEvaluation = colorEvaluation;
    }
  }

  const absoluteImprovement = identityEvaluation.rmse - selectedEvaluation.rmse;
  const relativeImprovement =
    absoluteImprovement / Math.max(1, identityEvaluation.rmse);
  const reachedSafetyLimit =
    selected.gains.some((gain) => gain <= 0.6501 || gain >= 1.4999) ||
    selected.biases.some((bias) => Math.abs(bias) >= 47.99);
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
  } else if (absoluteImprovement < 0.75 || relativeImprovement < 0.08) {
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
  const brightnessGain = selected.gains.reduce(
    (sum, value, index) => sum + value * LUMINANCE_WEIGHTS[index],
    0,
  );
  const brightnessBias = selected.biases.reduce(
    (sum, value, index) => sum + value * LUMINANCE_WEIGHTS[index],
    0,
  );

  return {
    gains: selected.gains,
    biases: selected.biases,
    kind: selected.kind,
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
    validationImprovement: relativeImprovement,
    outlierFraction: excludedFraction,
    excludedFraction,
    validationSamples: selectedEvaluation.count,
    iterations,
    samples: samples.length,
  };
}
