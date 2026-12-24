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
  /** Downsample frames whose longest edge exceeds this bound before mask
   * analysis, then bilinearly upsample the mask back to input dimensions.
   * Set to 0 or Infinity to analyze at full input resolution. */
  analysisMaxEdge?: number;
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
  analysisMaxEdge: 512,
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
  const isIdentity =
    transform.a === 1 &&
    transform.b === 0 &&
    c === 0 &&
    d === 1 &&
    transform.tx === 0 &&
    transform.ty === 0;
  if (isIdentity) {
    if (!moving.validMask && !reference.validMask) {
      movingMask.set(referenceMask);
    } else {
      const movMask = moving.validMask;
      const maskData = changeMask.data;
      for (let index = 0; index < movingMask.length; index++) {
        if ((!movMask || movMask[index] !== 0) && maskData[index] <= revealThreshold) {
          movingMask[index] = 255;
        }
      }
    }
  } else {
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
  const integralLen = (width + 1) * (height + 1);
  // Int32 holds exact sums up to ~8.4M 8-bit pixels at half the memory bandwidth.
  const integral =
    width * height <= 4_000_000
      ? new Int32Array(integralLen)
      : new Float64Array(integralLen);
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    const srcRow = y * width;
    const prevIntRow = y * integralWidth;
    const currIntRow = prevIntRow + integralWidth;
    for (let x = 0; x < width; x++) {
      rowSum += source[srcRow + x];
      integral[currIntRow + x + 1] = integral[prevIntRow + x + 1] + rowSum;
    }
  }
  const output = new Uint8Array(source.length);
  for (let y = 0; y < height; y++) {
    const top = Math.max(0, y - radius);
    const bottom = Math.min(height - 1, y + radius);
    const topIntRow = top * integralWidth;
    const botIntRow = (bottom + 1) * integralWidth;
    const hSpan = bottom - top + 1;
    const outRow = y * width;
    for (let x = 0; x < width; x++) {
      const left = Math.max(0, x - radius);
      const right = Math.min(width - 1, x + radius);
      const sum =
        integral[botIntRow + right + 1] -
        integral[topIntRow + right + 1] -
        integral[botIntRow + left] +
        integral[topIntRow + left];
      output[outRow + x] = Math.round(sum / ((right - left + 1) * hSpan));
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
      const y = (index / width) | 0;
      const x = index - y * width;
      for (let oy = -1; oy <= 1; oy++) {
        const nextY = y + oy;
        if (nextY < 0 || nextY >= height) continue;
        const nextRow = nextY * width;
        for (let ox = -1; ox <= 1; ox++) {
          if (ox === 0 && oy === 0) continue;
          const nextX = x + ox;
          if (nextX < 0 || nextX >= width) continue;
          const next = nextRow + nextX;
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
      const y = (index / width) | 0;
      const x = index - y * width;
      if (x <= 1 || y <= 1 || x >= width - 2 || y >= height - 2) {
        borderPixels++;
      }
    }
  }
  return { data: output, kept, removed, largest, borderPixels, keptPixels };
}

interface RegionComponent {
  pixels: Int32Array;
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
      const diff = residualMap[index] - threshold;
      if (diff > 0) energy += diff;
      const y = (index / width) | 0;
      const x = index - y * width;
      if (x <= 1 || y <= 1 || x >= width - 2 || y >= height - 2) {
        borderPixels++;
      }
      for (let oy = -1; oy <= 1; oy++) {
        const nextY = y + oy;
        if (nextY < 0 || nextY >= height) continue;
        const nextRow = nextY * width;
        for (let ox = -1; ox <= 1; ox++) {
          if (ox === 0 && oy === 0) continue;
          const nextX = x + ox;
          if (nextX < 0 || nextX >= width) continue;
          const next = nextRow + nextX;
          if (source[next] && !visited[next]) {
            visited[next] = 1;
            queue[tail++] = next;
          }
        }
      }
    }
    if (tail >= minArea && energy > 0) {
      components.push({
        pixels: queue.slice(0, tail),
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
    const pixels = component.pixels;
    for (let i = 0; i < pixels.length; i++) data[pixels[i]] = 255;
  }
  return { data, candidates: components.length, selected };
}

/** Fill background islands that are enclosed by selected change regions. */
function fillHoles(
  source: Uint8Array,
  width: number,
  height: number,
): { data: Uint8Array; filledPixels: number } {
  const len = source.length;
  const exterior = new Uint8Array(len);
  const queue = new Int32Array(len);
  let head = 0;
  let tail = 0;
  const lastRow = (height - 1) * width;
  for (let x = 0; x < width; x++) {
    if (!source[x] && !exterior[x]) {
      exterior[x] = 1;
      queue[tail++] = x;
    }
    const bot = lastRow + x;
    if (!source[bot] && !exterior[bot]) {
      exterior[bot] = 1;
      queue[tail++] = bot;
    }
  }
  for (let y = 0; y < height; y++) {
    const left = y * width;
    if (!source[left] && !exterior[left]) {
      exterior[left] = 1;
      queue[tail++] = left;
    }
    const right = left + width - 1;
    if (!source[right] && !exterior[right]) {
      exterior[right] = 1;
      queue[tail++] = right;
    }
  }
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  while (head < tail) {
    const index = queue[head++];
    const y = (index / width) | 0;
    const x = index - y * width;
    if (x > 0) {
      const n = index - 1;
      if (!source[n] && !exterior[n]) {
        exterior[n] = 1;
        queue[tail++] = n;
      }
    }
    if (x < wMinus1) {
      const n = index + 1;
      if (!source[n] && !exterior[n]) {
        exterior[n] = 1;
        queue[tail++] = n;
      }
    }
    if (y > 0) {
      const n = index - width;
      if (!source[n] && !exterior[n]) {
        exterior[n] = 1;
        queue[tail++] = n;
      }
    }
    if (y < hMinus1) {
      const n = index + width;
      if (!source[n] && !exterior[n]) {
        exterior[n] = 1;
        queue[tail++] = n;
      }
    }
  }
  const data = new Uint8Array(source);
  let filledPixels = 0;
  for (let index = 0; index < len; index++) {
    if (!data[index] && !exterior[index]) {
      data[index] = 255;
      filledPixels++;
    }
  }
  return { data, filledPixels };
}

/** Fast 2x box-average or precomputed-table bilinear frame downsampler for
 * region-level change detection. */
function downsampleFrame(
  source: RegistrationFrame,
  targetW: number,
  targetH: number,
): RegistrationFrame {
  const { width: srcW, height: srcH, components: comp, data: srcData, validMask: srcMask } = source;
  const outData = new Uint8Array(targetW * targetH * comp);
  const outMask = srcMask ? new Uint8Array(targetW * targetH) : undefined;

  if (srcW === targetW * 2 && srcH === targetH * 2) {
    if (!srcMask && comp === 3) {
      const rowStride = srcW * 3;
      let dstOff = 0;
      for (let y = 0; y < targetH; y++) {
        let o0 = y * 2 * rowStride;
        let o1 = o0 + rowStride;
        for (let x = 0; x < targetW; x++) {
          outData[dstOff] =
            (srcData[o0] + srcData[o0 + 3] + srcData[o1] + srcData[o1 + 3] + 2) >> 2;
          outData[dstOff + 1] =
            (srcData[o0 + 1] + srcData[o0 + 4] + srcData[o1 + 1] + srcData[o1 + 4] + 2) >> 2;
          outData[dstOff + 2] =
            (srcData[o0 + 2] + srcData[o0 + 5] + srcData[o1 + 2] + srcData[o1 + 5] + 2) >> 2;
          dstOff += 3;
          o0 += 6;
          o1 += 6;
        }
      }
      return { width: targetW, height: targetH, components: comp, data: outData };
    }
    for (let y = 0; y < targetH; y++) {
      const sy = y * 2;
      const row0 = sy * srcW;
      const row1 = row0 + srcW;
      const dstRow = y * targetW;
      for (let x = 0; x < targetW; x++) {
        const sx = x * 2;
        const i00 = row0 + sx;
        const i10 = i00 + 1;
        const i01 = row1 + sx;
        const i11 = i01 + 1;
        const v00 = !srcMask || srcMask[i00] !== 0;
        const v10 = !srcMask || srcMask[i10] !== 0;
        const v01 = !srcMask || srcMask[i01] !== 0;
        const v11 = !srcMask || srcMask[i11] !== 0;
        const cnt = (v00 ? 1 : 0) + (v10 ? 1 : 0) + (v01 ? 1 : 0) + (v11 ? 1 : 0);
        const dstIdx = dstRow + x;
        if (cnt === 0) continue;
        const dstOff = dstIdx * comp;
        const o00 = i00 * comp;
        const o10 = i10 * comp;
        const o01 = i01 * comp;
        const o11 = i11 * comp;
        if (cnt === 4) {
          for (let c = 0; c < comp; c++) {
            outData[dstOff + c] =
              (srcData[o00 + c] + srcData[o10 + c] + srcData[o01 + c] + srcData[o11 + c] + 2) >> 2;
          }
          if (outMask) outMask[dstIdx] = 255;
        } else {
          for (let c = 0; c < comp; c++) {
            const sum =
              (v00 ? srcData[o00 + c] : 0) +
              (v10 ? srcData[o10 + c] : 0) +
              (v01 ? srcData[o01 + c] : 0) +
              (v11 ? srcData[o11 + c] : 0);
            outData[dstOff + c] = Math.round(sum / cnt);
          }
          if (outMask && cnt >= 3) outMask[dstIdx] = 255;
        }
      }
    }
    return {
      width: targetW,
      height: targetH,
      components: comp,
      data: outData,
      ...(outMask ? { validMask: outMask } : {}),
    };
  }

  const invScaleX = srcW / targetW;
  const invScaleY = srcH / targetH;
  const maxSrcX = srcW - 1;
  const maxSrcY = srcH - 1;
  const x0Arr = new Int32Array(targetW);
  const x1Arr = new Int32Array(targetW);
  const fxArr = new Float32Array(targetW);
  const maskXArr = outMask ? new Int32Array(targetW) : undefined;
  for (let x = 0; x < targetW; x++) {
    const sx = clamp((x + 0.5) * invScaleX - 0.5, 0, maxSrcX);
    const x0 = Math.floor(sx);
    x0Arr[x] = x0;
    x1Arr[x] = x0 < maxSrcX ? x0 + 1 : maxSrcX;
    fxArr[x] = sx - x0;
    if (maskXArr) maskXArr[x] = Math.round(sx);
  }
  for (let y = 0; y < targetH; y++) {
    const sy = clamp((y + 0.5) * invScaleY - 0.5, 0, maxSrcY);
    const y0 = Math.floor(sy);
    const y1 = y0 < maxSrcY ? y0 + 1 : maxSrcY;
    const fy = sy - y0;
    const invFy = 1 - fy;
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const dstRow = y * targetW;
    const maskRow = outMask ? Math.round(sy) * srcW : 0;
    for (let x = 0; x < targetW; x++) {
      const x0 = x0Arr[x];
      const x1 = x1Arr[x];
      const fx = fxArr[x];
      const invFx = 1 - fx;
      const w00 = invFx * invFy;
      const w10 = fx * invFy;
      const w01 = invFx * fy;
      const w11 = fx * fy;
      const o00 = (row0 + x0) * comp;
      const o10 = (row0 + x1) * comp;
      const o01 = (row1 + x0) * comp;
      const o11 = (row1 + x1) * comp;
      const dstIdx = dstRow + x;
      const dstOff = dstIdx * comp;
      if (comp === 3) {
        outData[dstOff] =
          (srcData[o00] * w00 +
            srcData[o10] * w10 +
            srcData[o01] * w01 +
            srcData[o11] * w11 +
            0.5) |
          0;
        outData[dstOff + 1] =
          (srcData[o00 + 1] * w00 +
            srcData[o10 + 1] * w10 +
            srcData[o01 + 1] * w01 +
            srcData[o11 + 1] * w11 +
            0.5) |
          0;
        outData[dstOff + 2] =
          (srcData[o00 + 2] * w00 +
            srcData[o10 + 2] * w10 +
            srcData[o01 + 2] * w01 +
            srcData[o11 + 2] * w11 +
            0.5) |
          0;
      } else if (comp === 4) {
        outData[dstOff] =
          (srcData[o00] * w00 +
            srcData[o10] * w10 +
            srcData[o01] * w01 +
            srcData[o11] * w11 +
            0.5) |
          0;
        outData[dstOff + 1] =
          (srcData[o00 + 1] * w00 +
            srcData[o10 + 1] * w10 +
            srcData[o01 + 1] * w01 +
            srcData[o11 + 1] * w11 +
            0.5) |
          0;
        outData[dstOff + 2] =
          (srcData[o00 + 2] * w00 +
            srcData[o10 + 2] * w10 +
            srcData[o01 + 2] * w01 +
            srcData[o11 + 2] * w11 +
            0.5) |
          0;
        outData[dstOff + 3] =
          (srcData[o00 + 3] * w00 +
            srcData[o10 + 3] * w10 +
            srcData[o01 + 3] * w01 +
            srcData[o11 + 3] * w11 +
            0.5) |
          0;
      } else {
        for (let c = 0; c < comp; c++) {
          outData[dstOff + c] =
            (srcData[o00 + c] * w00 +
              srcData[o10 + c] * w10 +
              srcData[o01 + c] * w01 +
              srcData[o11 + c] * w11 +
              0.5) |
            0;
        }
      }
      if (outMask && srcMask && maskXArr) {
        outMask[dstIdx] = srcMask[maskRow + maskXArr[x]];
      }
    }
  }
  return {
    width: targetW,
    height: targetH,
    components: comp,
    data: outData,
    ...(outMask ? { validMask: outMask } : {}),
  };
}

/** Exact pixel-center coordinate conversion for possibly slightly non-uniform
 * integer-rounded downsampling factors (scaleX, scaleY). */
function scaleTransformToSpace(
  transform: SimilarityTransform,
  scaleX: number,
  scaleY: number,
): SimilarityTransform {
  const a = transform.a;
  const b = transform.b;
  const c = transform.c ?? -b;
  const d = transform.d ?? a;
  if (
    a === 1 &&
    b === 0 &&
    c === 0 &&
    d === 1 &&
    transform.tx === 0 &&
    transform.ty === 0
  ) {
    return { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
  }
  return {
    a,
    b: b * (scaleY / scaleX),
    c: c * (scaleX / scaleY),
    d,
    tx:
      scaleX * transform.tx +
      0.5 * ((scaleX - 1) * (1 - a) - c * scaleX * (1 - 1 / scaleY)),
    ty:
      scaleY * transform.ty +
      0.5 * ((scaleY - 1) * (1 - d) - b * scaleY * (1 - 1 / scaleX)),
  };
}

function upsampleMask(
  source: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  const output = new Uint8Array(dstW * dstH);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  const maxSrcX = srcW - 1;
  const maxSrcY = srcH - 1;
  const x0Arr = new Int32Array(dstW);
  const x1Arr = new Int32Array(dstW);
  const fxArr = new Float32Array(dstW);
  for (let x = 0; x < dstW; x++) {
    const sx = clamp((x + 0.5) * scaleX - 0.5, 0, maxSrcX);
    const x0 = Math.floor(sx);
    x0Arr[x] = x0;
    x1Arr[x] = x0 < maxSrcX ? x0 + 1 : maxSrcX;
    fxArr[x] = sx - x0;
  }
  for (let y = 0; y < dstH; y++) {
    const sy = clamp((y + 0.5) * scaleY - 0.5, 0, maxSrcY);
    const y0 = Math.floor(sy);
    const y1 = y0 < maxSrcY ? y0 + 1 : maxSrcY;
    const fy = sy - y0;
    const invFy = 1 - fy;
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const dstRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const x0 = x0Arr[x];
      const x1 = x1Arr[x];
      const fx = fxArr[x];
      const invFx = 1 - fx;
      const top = source[row0 + x0] * invFx + source[row0 + x1] * fx;
      const bottom = source[row1 + x0] * invFx + source[row1 + x1] * fx;
      const val = (top * invFy + bottom * fy + 0.5) | 0;
      output[dstRow + x] = val > 255 ? 255 : val;
    }
  }
  return output;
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
  const maxEdge = Math.max(width, height);
  const analysisMaxEdge = options.analysisMaxEdge;
  if (
    analysisMaxEdge !== undefined &&
    Number.isFinite(analysisMaxEdge) &&
    analysisMaxEdge > 0 &&
    maxEdge > analysisMaxEdge
  ) {
    const scale = analysisMaxEdge / maxEdge;
    const smallW = Math.max(32, Math.round(width * scale));
    const smallH = Math.max(32, Math.round(height * scale));
    const scaleX = smallW / width;
    const scaleY = smallH / height;
    const avgScale = (scaleX + scaleY) * 0.5;
    const areaScale = scaleX * scaleY;
    const invAreaScale = (width * height) / (smallW * smallH);

    const smallRef = downsampleFrame(reference, smallW, smallH);
    const smallMov = downsampleFrame(moving, smallW, smallH);
    const scaledTransform = scaleTransformToSpace(transform, scaleX, scaleY);
    const scaledOptions: ChangeMaskOptions = {
      ...options,
      expandRadius:
        options.expandRadius > 0
          ? Math.max(1, Math.round(options.expandRadius * avgScale))
          : 0,
      featherRadius:
        options.featherRadius > 0
          ? Math.max(1, Math.round(options.featherRadius * avgScale))
          : 0,
      minComponentPixels: Math.max(
        1,
        Math.round(options.minComponentPixels * areaScale),
      ),
      groupRadius:
        options.groupRadius !== undefined && Number.isFinite(options.groupRadius)
          ? Math.max(1, Math.round(options.groupRadius * avgScale))
          : undefined,
      analysisMaxEdge: undefined,
    };
    const smallResult = detectChangeMaskCore(
      smallRef,
      smallMov,
      scaledTransform,
      scaledOptions,
      Math.max(64, Math.round(256 * areaScale)),
    );
    const smallDiag = smallResult.diagnostics;
    const data =
      smallDiag.maskPixels === 0
        ? new Uint8Array(width * height)
        : upsampleMask(smallResult.data, smallW, smallH, width, height);
    return {
      width,
      height,
      data,
      diagnostics: {
        ...smallDiag,
        width,
        height,
        validPixels: Math.round(smallDiag.validPixels * invAreaScale),
        groupRadius: Math.max(1, Math.round(smallDiag.groupRadius / avgScale)),
        rawChangedPixels: Math.round(smallDiag.rawChangedPixels * invAreaScale),
        maskPixels: Math.round(smallDiag.maskPixels * invAreaScale),
        strongSeedPixels: Math.round(smallDiag.strongSeedPixels * invAreaScale),
        regionAreas: smallDiag.regionAreas.map((area) =>
          Math.round(area * invAreaScale),
        ),
        filledHolePixels: Math.round(smallDiag.filledHolePixels * invAreaScale),
        largestComponent: Math.round(smallDiag.largestComponent * invAreaScale),
      },
    };
  }
  return detectChangeMaskCore(reference, moving, transform, options, 256);
}

function detectChangeMaskCore(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  transform: SimilarityTransform,
  options: ChangeMaskOptions,
  minValidPixels: number,
): ChangeMaskResult {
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
        if (ib === 0 && ic === 0 && ia > 0 && refComp >= 3 && movComp >= 3) {
          const x0Arr = new Int32Array(width);
          const fxArr = new Float32Array(width);
          const baseSx = -ia * ttx;
          for (let x = 0; x < width; x++) {
            const sx = ia * x + baseSx;
            const x0 = Math.floor(sx);
            if (x0 >= 0 && x0 < maxMovX) {
              x0Arr[x] = x0;
              fxArr[x] = sx - x0;
            } else {
              x0Arr[x] = -1;
            }
          }
          for (let y = 0; y < height; y++) {
            const sy = id * (y - tty);
            const y0 = Math.floor(sy);
            if (y0 < 0 || y0 >= maxMovY) continue;
            const fy = sy - y0;
            const invFy = 1 - fy;
            const row = y * width;
            const movRow0 = y0 * width;
            for (let x = 0; x < width; x++) {
              const x0 = x0Arr[x];
              if (x0 < 0) continue;
              const idx = row + x;
              if (refMask && !refMask[idx]) continue;
              const i00 = movRow0 + x0;
              const i10 = i00 + 1;
              const i01 = i00 + width;
              const i11 = i01 + 1;
              if (
                movMask &&
                (!movMask[i00] || !movMask[i10] || !movMask[i01] || !movMask[i11])
              ) {
                continue;
              }
              const fx = fxArr[x];
              const invFx = 1 - fx;
              const w00 = invFx * invFy;
              const w10 = fx * invFy;
              const w01 = invFx * fy;
              const w11 = fx * fy;
              const o00 = i00 * movComp;
              const o10 = i10 * movComp;
              const o01 = i01 * movComp;
              const o11 = i11 * movComp;
              const m0 =
                movData[o00] * w00 +
                movData[o10] * w10 +
                movData[o01] * w01 +
                movData[o11] * w11;
              const m1 =
                movData[o00 + 1] * w00 +
                movData[o10 + 1] * w10 +
                movData[o01 + 1] * w01 +
                movData[o11 + 1] * w11;
              const m2 =
                movData[o00 + 2] * w00 +
                movData[o10 + 2] * w10 +
                movData[o01 + 2] * w01 +
                movData[o11 + 2] * w11;
              const rOff = idx * refComp;
              const d0 = refData[rOff] - (g0 * m0 + b0);
              const d1 = refData[rOff + 1] - (g1 * m1 + b1);
              const d2 = refData[rOff + 2] - (g2 * m2 + b2);
              const res = Math.sqrt((d0 * d0 + d1 * d1 + d2 * d2) * inv3);
              residualMap[idx] = res;
              validResiduals[validPixels++] = res;
            }
          }
        } else {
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
  else if (validPixels < minValidPixels) fallbackReason = "insufficient-valid-pixels";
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
