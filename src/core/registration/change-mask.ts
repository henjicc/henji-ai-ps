import { fitFastAffinePhotometric, type PhotometricModel } from "./photometric";
import { quickselect } from "./quickselect";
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

/** Exact O(W * H) circular morphological dilation via separable squared
 * Euclidean Distance Transform (Felzenszwalb-Huttenlocher parabolic envelope). */
function dilate(
  source: Uint8Array,
  width: number,
  height: number,
  radius: number,
): Uint8Array {
  if (radius <= 0) return new Uint8Array(source);
  const count = width * height;
  const output = new Uint8Array(count);
  const infD = width + height;
  const colDist = new Int32Array(count);

  // Pass 1: exact vertical 1D L1 distance to nearest foreground pixel in each column.
  for (let x = 0; x < width; x++) {
    colDist[x] = source[x] ? 0 : infD;
  }
  for (let y = 1; y < height; y++) {
    const row = y * width;
    const prevRow = row - width;
    for (let x = 0; x < width; x++) {
      colDist[row + x] = source[row + x] ? 0 : colDist[prevRow + x] + 1;
    }
  }
  for (let y = height - 2; y >= 0; y--) {
    const row = y * width;
    const nextRow = row + width;
    for (let x = 0; x < width; x++) {
      const below = colDist[nextRow + x] + 1;
      if (below < colDist[row + x]) colDist[row + x] = below;
    }
  }

  // Pass 2: exact horizontal 1D parabolic lower envelope per row.
  const squaredRadius = radius * radius;
  const v = new Int32Array(width);
  const z = new Float64Array(width + 1);
  const f = new Int32Array(width);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    let k = -1;
    for (let q = 0; q < width; q++) {
      const d = colDist[row + q];
      if (d > radius) continue;
      const fq = d * d;
      f[q] = fq;
      if (k < 0) {
        k = 0;
        v[0] = q;
        z[0] = -Infinity;
        z[1] = Infinity;
        continue;
      }
      const qTerm = fq + q * q;
      while (k >= 0) {
        const vk = v[k];
        const s = (qTerm - (f[vk] + vk * vk)) / (2 * (q - vk));
        if (s <= z[k]) {
          k--;
        } else {
          k++;
          v[k] = q;
          z[k] = s;
          z[k + 1] = Infinity;
          break;
        }
      }
      if (k < 0) {
        k = 0;
        v[0] = q;
        z[0] = -Infinity;
        z[1] = Infinity;
      }
    }
    if (k < 0) continue;
    let cur = 0;
    for (let x = 0; x < width; x++) {
      while (z[cur + 1] < x) cur++;
      const vx = v[cur];
      const dx = x - vx;
      if (dx * dx + f[vx] <= squaredRadius) {
        output[row + x] = 255;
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
  const pixelCount = width * height;
  const photometric = fitFastAffinePhotometric(reference, moving, transform);
  const residualMap = new Float32Array(pixelCount);
  residualMap.fill(-1);
  const validResiduals = new Float32Array(pixelCount);
  let validPixels = 0;

  if (photometric) {
    const ta = transform.a;
    const tb = transform.b;
    const tc = transform.c ?? -tb;
    const td = transform.d ?? ta;
    const det = ta * td - tb * tc;
    if (Math.abs(det) >= 1e-8) {
      const g0 = photometric.gains[0];
      const g1 = photometric.gains[1];
      const g2 = photometric.gains[2];
      const b0 = photometric.biases[0];
      const b1 = photometric.biases[1];
      const b2 = photometric.biases[2];
      const inv3 = 1 / 3;
      const refData = reference.data;
      const refComp = reference.components;
      const refMask = reference.validMask;
      const movData = moving.data;
      const movComp = moving.components;
      const movMask = moving.validMask;
      const isIdentity =
        ta === 1 &&
        tb === 0 &&
        tc === 0 &&
        td === 1 &&
        transform.tx === 0 &&
        transform.ty === 0;

      if (isIdentity) {
        const limY = height - 1;
        const limX = width - 1;
        if (refComp >= 3 && movComp >= 3) {
          for (let y = 0; y < limY; y++) {
            const row = y * width;
            for (let x = 0; x < limX; x++) {
              const idx = row + x;
              if (refMask && !refMask[idx]) continue;
              if (
                movMask &&
                (!movMask[idx] ||
                  !movMask[idx + 1] ||
                  !movMask[idx + width] ||
                  !movMask[idx + width + 1])
              ) {
                continue;
              }
              const rOff = idx * refComp;
              const mOff = idx * movComp;
              const d0 = refData[rOff] - (g0 * movData[mOff] + b0);
              const d1 = refData[rOff + 1] - (g1 * movData[mOff + 1] + b1);
              const d2 = refData[rOff + 2] - (g2 * movData[mOff + 2] + b2);
              const res = Math.sqrt((d0 * d0 + d1 * d1 + d2 * d2) * inv3);
              residualMap[idx] = res;
              validResiduals[validPixels++] = res;
            }
          }
        } else {
          for (let y = 0; y < limY; y++) {
            const row = y * width;
            for (let x = 0; x < limX; x++) {
              const idx = row + x;
              if (refMask && !refMask[idx]) continue;
              if (
                movMask &&
                (!movMask[idx] ||
                  !movMask[idx + 1] ||
                  !movMask[idx + width] ||
                  !movMask[idx + width + 1])
              ) {
                continue;
              }
              const rOff = idx * refComp;
              const mOff = idx * movComp;
              const r0 = refData[rOff];
              const r1 = refComp >= 3 ? refData[rOff + 1] : r0;
              const r2 = refComp >= 3 ? refData[rOff + 2] : r0;
              const m0 = movData[mOff];
              const m1 = movComp >= 3 ? movData[mOff + 1] : m0;
              const m2 = movComp >= 3 ? movData[mOff + 2] : m0;
              const d0 = r0 - (g0 * m0 + b0);
              const d1 = r1 - (g1 * m1 + b1);
              const d2 = r2 - (g2 * m2 + b2);
              const res = Math.sqrt((d0 * d0 + d1 * d1 + d2 * d2) * inv3);
              residualMap[idx] = res;
              validResiduals[validPixels++] = res;
            }
          }
        }
      } else {
        const invDet = 1 / det;
        const ia = td * invDet;
        const ic = -tc * invDet;
        const ib = -tb * invDet;
        const id = ta * invDet;
        const ttx = transform.tx;
        const tty = transform.ty;
        const maxMovX = width - 1;
        const maxMovY = height - 1;
        for (let y = 0; y < height; y++) {
          const row = y * width;
          const dyT = y - tty;
          const baseSx = ic * dyT - ia * ttx;
          const baseSy = id * dyT - ib * ttx;
          for (let x = 0; x < width; x++) {
            const idx = row + x;
            if (refMask && !refMask[idx]) continue;
            const sx = ia * x + baseSx;
            const sy = ib * x + baseSy;
            const x0 = Math.floor(sx);
            const y0 = Math.floor(sy);
            if (x0 < 0 || y0 < 0 || x0 >= maxMovX || y0 >= maxMovY) continue;
            const i00 = y0 * width + x0;
            const i10 = i00 + 1;
            const i01 = i00 + width;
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
            const o00 = i00 * movComp;
            const o10 = i10 * movComp;
            const o01 = i01 * movComp;
            const o11 = i11 * movComp;
            let m0: number;
            let m1: number;
            let m2: number;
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
            } else {
              const mv =
                movData[o00] * w00 +
                movData[o10] * w10 +
                movData[o01] * w01 +
                movData[o11] * w11;
              m0 = mv;
              m1 = mv;
              m2 = mv;
            }
            const rOff = idx * refComp;
            const r0 = refData[rOff];
            const r1 = refComp >= 3 ? refData[rOff + 1] : r0;
            const r2 = refComp >= 3 ? refData[rOff + 2] : r0;
            const d0 = r0 - (g0 * m0 + b0);
            const d1 = r1 - (g1 * m1 + b1);
            const d2 = r2 - (g2 * m2 + b2);
            const res = Math.sqrt((d0 * d0 + d1 * d1 + d2 * d2) * inv3);
            residualMap[idx] = res;
            validResiduals[validPixels++] = res;
          }
        }
      }
    }
  }

  let medianResidual = 0;
  let residualP95 = 0;
  let residualP99 = 0;
  let residualMad = 0;
  if (validPixels > 0) {
    const last = validPixels - 1;
    const k50 = Math.floor(last * 0.5);
    const k95 = Math.floor(last * 0.95);
    const k99 = Math.floor(last * 0.99);
    medianResidual = quickselect(validResiduals, k50, 0, last);
    residualP95 = quickselect(validResiduals, k95, k50, last);
    residualP99 = quickselect(validResiduals, k99, k95, last);
    for (let i = 0; i < validPixels; i++) {
      validResiduals[i] = Math.abs(validResiduals[i] - medianResidual);
    }
    residualMad = quickselect(validResiduals, k50, 0, last);
  }
  const sensitivity = clamp(options.sensitivity, 0, 100);
  const minimumThreshold = 6 + (100 - sensitivity) * 0.22;
  const robustSigma = residualMad * 1.4826;
  const sigmaMultiplier = 5 - sensitivity * 0.035;
  const threshold = Math.max(
    minimumThreshold,
    medianResidual + robustSigma * sigmaMultiplier,
    (photometric?.rmse ?? 0) * 2,
  );
  const raw = new Uint8Array(pixelCount);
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
  const highThreshold = Math.max(threshold * 1.65, residualP95);
  const groupRadius = resolveChangeMaskGroupRadius(width, height, options);
  const localDensity = boxBlur(components.data, width, height, groupRadius);
  const strongSeeds = new Uint8Array(pixelCount);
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
