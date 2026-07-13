import { fitPhotometricModel, type PhotometricModel } from "./photometric";
import { inverseTransformPoint } from "./transform";
import type { RegistrationFrame, SimilarityTransform } from "./types";

export interface ChangeMaskOptions {
  /** 0 is conservative, 100 detects subtler changes. */
  sensitivity: number;
  /** Expansion in analysis-frame pixels before feathering. */
  expandRadius: number;
  /** Box-feather radius in analysis-frame pixels. */
  featherRadius: number;
  /** Reject isolated connected components smaller than this. */
  minComponentPixels: number;
  /** Optional analysis-pixel override used by the development lab. */
  groupRadius?: number;
  /** Short-edge fraction used when no explicit pixel radius is supplied. */
  groupRadiusRatio: number;
  /** Keep at most this many independently significant regions. */
  maxRegions: number;
  /** Secondary regions must carry this fraction of the strongest region's evidence. */
  minRelativeRegionEnergy: number;
  minChangedFraction: number;
  maxChangedFraction: number;
}

export interface ChangeMaskDiagnostics {
  width: number;
  height: number;
  validPixels: number;
  medianResidual: number;
  residualMad: number;
  residualP95: number;
  residualP99: number;
  threshold: number;
  highThreshold: number;
  groupRadius: number;
  rawChangedPixels: number;
  rawChangedFraction: number;
  maskPixels: number;
  maskFraction: number;
  keptComponents: number;
  removedComponents: number;
  strongSeedPixels: number;
  candidateRegions: number;
  selectedRegions: number;
  regionAreas: number[];
  regionEnergies: number[];
  filledHolePixels: number;
  largestComponent: number;
  borderFraction: number;
  confidence: number;
  reliable: boolean;
  fallbackReason?: string;
  photometric: PhotometricModel | null;
}

export interface ChangeMaskResult {
  width: number;
  height: number;
  /** 8-bit grayscale: white reveals the edited layer. */
  data: Uint8Array;
  diagnostics: ChangeMaskDiagnostics;
}

export interface UnchangedRegistrationFrames {
  reference: RegistrationFrame;
  moving: RegistrationFrame;
  retainedFraction: number;
}

export const DEFAULT_CHANGE_MASK_OPTIONS: ChangeMaskOptions = {
  sensitivity: 55,
  expandRadius: 2,
  featherRadius: 3,
  minComponentPixels: 4,
  groupRadiusRatio: 3 / 480,
  maxRegions: 4,
  minRelativeRegionEnergy: 0.12,
  minChangedFraction: 0.0002,
  maxChangedFraction: 0.65,
};

/** Convert a reference-space change mask into validity masks for both image
 * frames. The registration transform maps moving coordinates into reference
 * coordinates, so the same edited content is excluded on both sides. */
export function createUnchangedRegistrationFrames(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  transform: SimilarityTransform,
  changeMask: ChangeMaskResult,
  revealThreshold = 32,
): UnchangedRegistrationFrames {
  if (
    reference.width !== moving.width ||
    reference.height !== moving.height ||
    changeMask.width !== reference.width ||
    changeMask.height !== reference.height
  ) {
    throw new Error(
      "change mask and registration frames must have the same dimensions",
    );
  }
  const referenceMask = new Uint8Array(reference.width * reference.height);
  let retained = 0;
  for (let index = 0; index < referenceMask.length; index++) {
    const originallyValid =
      !reference.validMask || reference.validMask[index] !== 0;
    if (originallyValid && changeMask.data[index] <= revealThreshold) {
      referenceMask[index] = 255;
      retained++;
    }
  }
  const movingMask = new Uint8Array(moving.width * moving.height);
  const c = transform.c ?? -transform.b;
  const d = transform.d ?? transform.a;
  for (let y = 0; y < moving.height; y++) {
    for (let x = 0; x < moving.width; x++) {
      const index = y * moving.width + x;
      if (moving.validMask && !moving.validMask[index]) continue;
      const referenceX = Math.round(transform.a * x + c * y + transform.tx);
      const referenceY = Math.round(transform.b * x + d * y + transform.ty);
      if (
        referenceX < 0 ||
        referenceY < 0 ||
        referenceX >= reference.width ||
        referenceY >= reference.height
      ) {
        continue;
      }
      if (
        changeMask.data[referenceY * reference.width + referenceX] <=
        revealThreshold
      ) {
        movingMask[index] = 255;
      }
    }
  }
  return {
    reference: { ...reference, validMask: referenceMask },
    moving: { ...moving, validMask: movingMask },
    retainedFraction: retained / Math.max(1, referenceMask.length),
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Resolve spatial grouping against the normalized analysis frame. The
 * validated 480×640 baseline remains exactly 3 pixels. */
export function resolveChangeMaskGroupRadius(
  width: number,
  height: number,
  options: Pick<ChangeMaskOptions, "groupRadius" | "groupRadiusRatio">,
): number {
  const explicit = options.groupRadius;
  if (explicit !== undefined && Number.isFinite(explicit)) {
    return Math.max(1, Math.round(explicit));
  }
  return Math.max(
    1,
    Math.round(Math.min(width, height) * options.groupRadiusRatio),
  );
}

function percentile(sorted: number[], fraction: number): number {
  if (!sorted.length) return 0;
  return sorted[
    Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))
  ];
}

function frameRgb(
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
  const p00 = frameRgb(frame, x0, y0);
  const p10 = frameRgb(frame, x0 + 1, y0);
  const p01 = frameRgb(frame, x0, y0 + 1);
  const p11 = frameRgb(frame, x0 + 1, y0 + 1);
  if (!p00 || !p10 || !p01 || !p11) return null;
  const fx = x - x0;
  const fy = y - y0;
  return [0, 1, 2].map((channel) => {
    const top = p00[channel] * (1 - fx) + p10[channel] * fx;
    const bottom = p01[channel] * (1 - fx) + p11[channel] * fx;
    return top * (1 - fy) + bottom * fy;
  }) as [number, number, number];
}

function dilate(
  source: Uint8Array,
  width: number,
  height: number,
  radius: number,
): Uint8Array {
  if (radius <= 0) return new Uint8Array(source);
  const output = new Uint8Array(source.length);
  const squaredRadius = radius * radius;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!source[y * width + x]) continue;
      for (let oy = -radius; oy <= radius; oy++) {
        const targetY = y + oy;
        if (targetY < 0 || targetY >= height) continue;
        for (let ox = -radius; ox <= radius; ox++) {
          if (ox * ox + oy * oy > squaredRadius) continue;
          const targetX = x + ox;
          if (targetX < 0 || targetX >= width) continue;
          output[targetY * width + targetX] = 255;
        }
      }
    }
  }
  return output;
}

function boxBlur(
  source: Uint8Array,
  width: number,
  height: number,
  radius: number,
): Uint8Array {
  if (radius <= 0) return new Uint8Array(source);
  const integralWidth = width + 1;
  const integral = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    for (let x = 0; x < width; x++) {
      rowSum += source[y * width + x];
      integral[(y + 1) * integralWidth + x + 1] =
        integral[y * integralWidth + x + 1] + rowSum;
    }
  }
  const output = new Uint8Array(source.length);
  for (let y = 0; y < height; y++) {
    const top = Math.max(0, y - radius);
    const bottom = Math.min(height - 1, y + radius);
    for (let x = 0; x < width; x++) {
      const left = Math.max(0, x - radius);
      const right = Math.min(width - 1, x + radius);
      const sum =
        integral[(bottom + 1) * integralWidth + right + 1] -
        integral[top * integralWidth + right + 1] -
        integral[(bottom + 1) * integralWidth + left] +
        integral[top * integralWidth + left];
      output[y * width + x] = Math.round(
        sum / ((right - left + 1) * (bottom - top + 1)),
      );
    }
  }
  return output;
}

function filterComponents(
  source: Uint8Array,
  width: number,
  height: number,
  minPixels: number,
): {
  data: Uint8Array;
  kept: number;
  removed: number;
  largest: number;
  borderPixels: number;
  keptPixels: number;
} {
  const visited = new Uint8Array(source.length);
  const output = new Uint8Array(source.length);
  const queue = new Int32Array(source.length);
  let kept = 0;
  let removed = 0;
  let largest = 0;
  let borderPixels = 0;
  let keptPixels = 0;
  for (let start = 0; start < source.length; start++) {
    if (!source[start] || visited[start]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;
    while (head < tail) {
      const index = queue[head++];
      const x = index % width;
      const y = Math.floor(index / width);
      for (let oy = -1; oy <= 1; oy++) {
        const nextY = y + oy;
        if (nextY < 0 || nextY >= height) continue;
        for (let ox = -1; ox <= 1; ox++) {
          if (ox === 0 && oy === 0) continue;
          const nextX = x + ox;
          if (nextX < 0 || nextX >= width) continue;
          const next = nextY * width + nextX;
          if (source[next] && !visited[next]) {
            visited[next] = 1;
            queue[tail++] = next;
          }
        }
      }
    }
    if (tail < minPixels) {
      removed++;
      continue;
    }
    kept++;
    largest = Math.max(largest, tail);
    keptPixels += tail;
    for (let i = 0; i < tail; i++) {
      const index = queue[i];
      output[index] = 255;
      const x = index % width;
      const y = Math.floor(index / width);
      if (x <= 1 || y <= 1 || x >= width - 2 || y >= height - 2) {
        borderPixels++;
      }
    }
  }
  return { data: output, kept, removed, largest, borderPixels, keptPixels };
}

interface RegionComponent {
  pixels: number[];
  area: number;
  energy: number;
  borderPixels: number;
}

function selectSignificantRegions(
  source: Uint8Array,
  residualMap: Float32Array,
  width: number,
  height: number,
  threshold: number,
  minArea: number,
  maxRegions: number,
  minRelativeEnergy: number,
): {
  data: Uint8Array;
  candidates: number;
  selected: RegionComponent[];
} {
  const visited = new Uint8Array(source.length);
  const queue = new Int32Array(source.length);
  const components: RegionComponent[] = [];
  for (let start = 0; start < source.length; start++) {
    if (!source[start] || visited[start]) continue;
    let head = 0;
    let tail = 0;
    let energy = 0;
    let borderPixels = 0;
    queue[tail++] = start;
    visited[start] = 1;
    while (head < tail) {
      const index = queue[head++];
      energy += Math.max(0, residualMap[index] - threshold);
      const x = index % width;
      const y = Math.floor(index / width);
      if (x <= 1 || y <= 1 || x >= width - 2 || y >= height - 2) {
        borderPixels++;
      }
      for (let oy = -1; oy <= 1; oy++) {
        const nextY = y + oy;
        if (nextY < 0 || nextY >= height) continue;
        for (let ox = -1; ox <= 1; ox++) {
          if (ox === 0 && oy === 0) continue;
          const nextX = x + ox;
          if (nextX < 0 || nextX >= width) continue;
          const next = nextY * width + nextX;
          if (source[next] && !visited[next]) {
            visited[next] = 1;
            queue[tail++] = next;
          }
        }
      }
    }
    if (tail >= minArea && energy > 0) {
      components.push({
        pixels: Array.from(queue.subarray(0, tail)),
        area: tail,
        energy,
        borderPixels,
      });
    }
  }
  components.sort((first, second) => second.energy - first.energy);
  const strongestEnergy = components[0]?.energy ?? 0;
  const selected = components
    .filter(
      (component, index) =>
        index === 0 ||
        component.energy >= strongestEnergy * clamp(minRelativeEnergy, 0, 1),
    )
    .slice(0, Math.max(1, Math.round(maxRegions)));
  const data = new Uint8Array(source.length);
  for (const component of selected) {
    for (const index of component.pixels) data[index] = 255;
  }
  return { data, candidates: components.length, selected };
}

/** Fill background islands that are enclosed by selected change regions. */
function fillHoles(
  source: Uint8Array,
  width: number,
  height: number,
): { data: Uint8Array; filledPixels: number } {
  const exterior = new Uint8Array(source.length);
  const queue = new Int32Array(source.length);
  let head = 0;
  let tail = 0;
  const enqueue = (index: number) => {
    if (source[index] || exterior[index]) return;
    exterior[index] = 1;
    queue[tail++] = index;
  };
  for (let x = 0; x < width; x++) {
    enqueue(x);
    enqueue((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    enqueue(y * width);
    enqueue(y * width + width - 1);
  }
  while (head < tail) {
    const index = queue[head++];
    const x = index % width;
    const y = Math.floor(index / width);
    if (x > 0) enqueue(index - 1);
    if (x + 1 < width) enqueue(index + 1);
    if (y > 0) enqueue(index - width);
    if (y + 1 < height) enqueue(index + width);
  }
  const data = new Uint8Array(source);
  let filledPixels = 0;
  for (let index = 0; index < data.length; index++) {
    if (!data[index] && !exterior[index]) {
      data[index] = 255;
      filledPixels++;
    }
  }
  return { data, filledPixels };
}

export function detectChangeMask(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  transform: SimilarityTransform,
  inputOptions: Partial<ChangeMaskOptions> = {},
): ChangeMaskResult {
  if (reference.width !== moving.width || reference.height !== moving.height) {
    throw new Error("change-mask frames must have the same dimensions");
  }
  const options = { ...DEFAULT_CHANGE_MASK_OPTIONS, ...inputOptions };
  const width = reference.width;
  const height = reference.height;
  const photometric = fitPhotometricModel(reference, moving, transform);
  const residualMap = new Float32Array(width * height);
  residualMap.fill(-1);
  const residuals: number[] = [];
  if (photometric) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const referenceColor = frameRgb(reference, x, y);
        if (!referenceColor) continue;
        const source = inverseTransformPoint(transform, x, y);
        if (!source) continue;
        const movingColor = bilinearRgb(moving, source.x, source.y);
        if (!movingColor) continue;
        let squared = 0;
        for (let channel = 0; channel < 3; channel++) {
          const corrected =
            photometric.gains[channel] * movingColor[channel] +
            photometric.biases[channel];
          const difference = referenceColor[channel] - corrected;
          squared += difference * difference;
        }
        const residual = Math.sqrt(squared / 3);
        residualMap[y * width + x] = residual;
        residuals.push(residual);
      }
    }
  }

  residuals.sort((a, b) => a - b);
  const medianResidual = percentile(residuals, 0.5);
  const deviations = residuals
    .map((value) => Math.abs(value - medianResidual))
    .sort((a, b) => a - b);
  const residualMad = percentile(deviations, 0.5);
  const sensitivity = clamp(options.sensitivity, 0, 100);
  const minimumThreshold = 6 + (100 - sensitivity) * 0.22;
  const robustSigma = residualMad * 1.4826;
  const sigmaMultiplier = 5 - sensitivity * 0.035;
  const threshold = Math.max(
    minimumThreshold,
    medianResidual + robustSigma * sigmaMultiplier,
    (photometric?.rmse ?? 0) * 2,
  );
  const raw = new Uint8Array(width * height);
  let rawChangedPixels = 0;
  for (let index = 0; index < residualMap.length; index++) {
    if (residualMap[index] >= threshold) {
      raw[index] = 255;
      rawChangedPixels++;
    }
  }
  const components = filterComponents(
    raw,
    width,
    height,
    Math.max(1, Math.round(options.minComponentPixels)),
  );
  const highThreshold = Math.max(threshold * 1.65, percentile(residuals, 0.95));
  const groupRadius = resolveChangeMaskGroupRadius(width, height, options);
  const localDensity = boxBlur(components.data, width, height, groupRadius);
  const strongSeeds = new Uint8Array(width * height);
  let strongSeedPixels = 0;
  for (let index = 0; index < residualMap.length; index++) {
    if (
      components.data[index] &&
      residualMap[index] >= highThreshold &&
      localDensity[index] >= 13
    ) {
      strongSeeds[index] = 255;
      strongSeedPixels++;
    }
  }
  const groupedCandidates = dilate(strongSeeds, width, height, groupRadius);
  const regions = selectSignificantRegions(
    groupedCandidates,
    residualMap,
    width,
    height,
    threshold,
    Math.max(options.minComponentPixels, groupRadius * groupRadius),
    options.maxRegions,
    options.minRelativeRegionEnergy,
  );
  const filled = fillHoles(regions.data, width, height);
  const expanded = dilate(
    filled.data,
    width,
    height,
    Math.max(0, Math.round(options.expandRadius)),
  );
  const data = boxBlur(
    expanded,
    width,
    height,
    Math.max(0, Math.round(options.featherRadius)),
  );
  let maskPixels = 0;
  for (const value of expanded) if (value) maskPixels++;
  const validPixels = residuals.length;
  const rawChangedFraction = rawChangedPixels / Math.max(1, validPixels);
  const maskFraction = maskPixels / Math.max(1, validPixels);
  const selectedArea = regions.selected.reduce(
    (sum, component) => sum + component.area,
    0,
  );
  const selectedBorderPixels = regions.selected.reduce(
    (sum, component) => sum + component.borderPixels,
    0,
  );
  const borderFraction = selectedBorderPixels / Math.max(1, selectedArea);
  const residualP95 = percentile(residuals, 0.95);
  const residualP99 = percentile(residuals, 0.99);
  let fallbackReason: string | undefined;
  if (!photometric) fallbackReason = "photometric-model-unavailable";
  else if (validPixels < 256) fallbackReason = "insufficient-valid-pixels";
  else if (regions.selected.length === 0)
    fallbackReason = "no-coherent-change-region";
  else if (rawChangedFraction < options.minChangedFraction)
    fallbackReason = "changed-area-too-small";
  else if (maskFraction > options.maxChangedFraction)
    fallbackReason = "changed-area-too-large";
  else if (borderFraction > 0.8 && maskFraction > 0.05)
    fallbackReason = "changes-dominated-by-frame-edges";
  const separation = clamp(
    (residualP99 - threshold) / Math.max(1, threshold),
    0,
    1,
  );
  const strongestRegion = regions.selected[0];
  const coherence = clamp(
    (strongestRegion?.energy ?? 0) /
      Math.max(1, rawChangedPixels * Math.max(1, threshold) * 0.25),
    0,
    1,
  );
  const confidence = fallbackReason
    ? 0
    : clamp(0.45 + 0.3 * separation + 0.25 * coherence, 0, 1);
  return {
    width,
    height,
    data,
    diagnostics: {
      width,
      height,
      validPixels,
      medianResidual,
      residualMad,
      residualP95,
      residualP99,
      threshold,
      highThreshold,
      groupRadius,
      rawChangedPixels,
      rawChangedFraction,
      maskPixels,
      maskFraction,
      keptComponents: components.kept,
      removedComponents: components.removed,
      strongSeedPixels,
      candidateRegions: regions.candidates,
      selectedRegions: regions.selected.length,
      regionAreas: regions.selected.map((component) => component.area),
      regionEnergies: regions.selected.map((component) => component.energy),
      filledHolePixels: filled.filledPixels,
      largestComponent: strongestRegion?.area ?? 0,
      borderFraction,
      confidence,
      reliable: !fallbackReason,
      fallbackReason,
      photometric,
    },
  };
}
