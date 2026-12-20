import {
  type RegistrationFrame,
  type RegistrationOptions,
  type RegistrationResult,
  type SimilarityTransform,
  REGISTRATION_ROTATION_ENABLED,
} from "./types";
import { REGISTRATION_QUALITY_PROFILES } from "./quality-profiles";
import { refineTransformCandidates } from "./refine-similarity";
import { fitPhotometricModel } from "./photometric";
import { normalizedLuminance } from "./normalized-luminance";
import { quickselect } from "./quickselect";
import {
  inverseTransformPoint,
  scaleTransformCoordinates,
  transformPoint,
  transformScales,
} from "./transform";

interface GrayImage {
  width: number;
  height: number;
  data: Float32Array;
  validMask?: Uint8Array;
}

interface Keypoint {
  x: number;
  y: number;
  score: number;
  descriptor: Uint32Array;
}

export interface PointMatch {
  movingX: number;
  movingY: number;
  referenceX: number;
  referenceY: number;
  distance?: number;
}

const IDENTITY: SimilarityTransform = { a: 1, b: 0, tx: 0, ty: 0 };
const PYRAMID_SCALES = [1, 0.82, 0.67];
const DESCRIPTOR_WORDS = 4;
const DESCRIPTOR_BITS = DESCRIPTOR_WORDS * 32;
const PATCH_RADIUS = 11;

export const DEFAULT_REGISTRATION_OPTIONS: RegistrationOptions = {
  maxKeypoints: REGISTRATION_QUALITY_PROFILES.precise.maxKeypoints,
  gridColumns: 8,
  gridRows: 8,
  ratioThreshold: 0.88,
  ransacIterations: REGISTRATION_QUALITY_PROFILES.precise.ransacIterations,
  inlierThreshold: 3.5,
  minInliers: 14,
  minCoverage: 0.1,
  maxScaleChange: 0.4,
  maxAnisotropy: 0.08,
  enableAnisotropicRefinement:
    REGISTRATION_QUALITY_PROFILES.precise.enableAnisotropicRefinement,
  forceApplyResult: false,
  photometricScope: "auto",
  computePhotometric: true,
  useValidMaskCoverage: false,
  featureMaxEdge: REGISTRATION_QUALITY_PROFILES.precise.featureMaxEdge,
  refinementSchedule: REGISTRATION_QUALITY_PROFILES.precise.refinementSchedule,
  maxRotationDegrees: 25,
  minLocalAnchorInliers: 6,
};

function emptyResult(startedAt: number, reason: string): RegistrationResult {
  return {
    success: false,
    model: "identity",
    transform: { ...IDENTITY },
    confidence: 0,
    diagnostics: {
      referenceKeypoints: 0,
      movingKeypoints: 0,
      matches: 0,
      inliers: 0,
      inlierRatio: 0,
      coverage: 0,
      medianError: Infinity,
      structuralScore: 0,
      changedFraction: 1,
      scale: 1,
      scaleX: 1,
      scaleY: 1,
      anisotropy: 0,
      rotationDegrees: 0,
      translationX: 0,
      translationY: 0,
      elapsedMs: Date.now() - startedAt,
      reason,
    },
  };
}

function frameToGray(frame: RegistrationFrame): GrayImage {
  const count = frame.width * frame.height;
  if (frame.width < 8 || frame.height < 8 || frame.data.length < count) {
    throw new Error("Invalid registration frame");
  }
  const gray = normalizedLuminance(frame);
  return {
    width: frame.width,
    height: frame.height,
    data: gray,
    validMask: frame.validMask,
  };
}

function resizeGray(source: GrayImage, scale: number): GrayImage {
  if (scale === 1) return source;
  const srcW = source.width;
  const srcH = source.height;
  const srcData = source.data;
  const srcMask = source.validMask;
  const width = Math.max(16, Math.round(srcW * scale));
  const height = Math.max(16, Math.round(srcH * scale));
  const data = new Float32Array(width * height);
  const validMask = srcMask ? new Uint8Array(width * height) : undefined;

  const invScale = 1 / scale;
  const maxSrcX = srcW - 1;
  const maxSrcY = srcH - 1;
  const x0Arr = new Int32Array(width);
  const x1Arr = new Int32Array(width);
  const fxArr = new Float32Array(width);
  const maskXArr = validMask ? new Int32Array(width) : undefined;
  for (let x = 0; x < width; x++) {
    const sx = Math.min(maxSrcX, (x + 0.5) * invScale - 0.5);
    const x0 = sx <= 0 ? 0 : Math.floor(sx);
    x0Arr[x] = x0;
    x1Arr[x] = x0 < maxSrcX ? x0 + 1 : maxSrcX;
    fxArr[x] = sx - x0;
    if (maskXArr) {
      maskXArr[x] = Math.min(maxSrcX, Math.max(0, Math.round(sx)));
    }
  }

  for (let y = 0; y < height; y++) {
    const sy = Math.min(maxSrcY, (y + 0.5) * invScale - 0.5);
    const y0 = sy <= 0 ? 0 : Math.floor(sy);
    const y1 = y0 < maxSrcY ? y0 + 1 : maxSrcY;
    const fy = sy - y0;
    const invFy = 1 - fy;
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const outRow = y * width;
    if (!validMask || !srcMask || !maskXArr) {
      for (let x = 0; x < width; x++) {
        const x0 = x0Arr[x];
        const x1 = x1Arr[x];
        const fx = fxArr[x];
        const invFx = 1 - fx;
        const top = srcData[row0 + x0] * invFx + srcData[row0 + x1] * fx;
        const bottom = srcData[row1 + x0] * invFx + srcData[row1 + x1] * fx;
        data[outRow + x] = top * invFy + bottom * fy;
      }
    } else {
      const maskRow =
        Math.min(maxSrcY, Math.max(0, Math.round(sy))) * srcW;
      for (let x = 0; x < width; x++) {
        const x0 = x0Arr[x];
        const x1 = x1Arr[x];
        const fx = fxArr[x];
        const invFx = 1 - fx;
        const top = srcData[row0 + x0] * invFx + srcData[row0 + x1] * fx;
        const bottom = srcData[row1 + x0] * invFx + srcData[row1 + x1] * fx;
        data[outRow + x] = top * invFy + bottom * fy;
        validMask[outRow + x] = srcMask[maskRow + maskXArr[x]];
      }
    }
  }
  return { width, height, data, validMask };
}

function sample(image: GrayImage, x: number, y: number): number {
  const ix = Math.max(0, Math.min(image.width - 1, Math.round(x)));
  const iy = Math.max(0, Math.min(image.height - 1, Math.round(y)));
  return image.data[iy * image.width + ix];
}

function bilinearSample(image: GrayImage, x: number, y: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(image.width - 1, x0 + 1);
  const y1 = Math.min(image.height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const top =
    image.data[y0 * image.width + x0] * (1 - fx) +
    image.data[y0 * image.width + x1] * fx;
  const bottom =
    image.data[y1 * image.width + x0] * (1 - fx) +
    image.data[y1 * image.width + x1] * fx;
  return top * (1 - fy) + bottom * fy;
}

function descriptorPairs(): Int8Array {
  const pairs = new Int8Array(DESCRIPTOR_BITS * 4);
  let state = 0x6d2b79f5;
  const random = () => {
    state = (Math.imul(state ^ (state >>> 15), state | 1) + 0x9e3779b9) | 0;
    state ^= state + Math.imul(state ^ (state >>> 7), state | 61);
    return ((state ^ (state >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i < DESCRIPTOR_BITS; i++) {
    for (let p = 0; p < 2; p++) {
      const angle = random() * Math.PI * 2;
      const radius = Math.sqrt(random()) * PATCH_RADIUS;
      pairs[i * 4 + p * 2] = Math.round(Math.cos(angle) * radius);
      pairs[i * 4 + p * 2 + 1] = Math.round(Math.sin(angle) * radius);
    }
  }
  return pairs;
}

const BRIEF_PAIRS = descriptorPairs();

function smoothGrayImage(image: GrayImage): GrayImage {
  const { width, height, data, validMask } = image;
  if (width < 6 || height < 6) return image;
  const horiz = new Float32Array(width * height);
  const out = new Float32Array(width * height);
  if (!validMask) {
    for (let y = 0; y < height; y++) {
      const row = y * width;
      horiz[row] = (data[row] * 3 + data[row + 1]) * 0.25;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        horiz[idx] = (data[idx - 1] + data[idx] * 2 + data[idx + 1]) * 0.25;
      }
      const last = row + width - 1;
      horiz[last] = (data[last - 1] + data[last] * 3) * 0.25;
    }
    for (let y = 0; y < height; y++) {
      const row = y * width;
      const uRow = (y > 0 ? y - 1 : 0) * width;
      const dRow = (y + 1 < height ? y + 1 : y) * width;
      for (let x = 0; x < width; x++) {
        out[row + x] =
          (horiz[uRow + x] + horiz[row + x] * 2 + horiz[dRow + x]) * 0.25;
      }
    }
    return { width, height, data: out, validMask };
  }
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (!validMask[idx]) continue;
      const l = x > 0 ? idx - 1 : idx;
      const r = x + 1 < width ? idx + 1 : idx;
      const wl = validMask[l] ? 1 : 0;
      const wr = validMask[r] ? 1 : 0;
      horiz[idx] = (data[l] * wl + data[idx] * 2 + data[r] * wr) / (wl + 2 + wr);
    }
  }
  for (let y = 0; y < height; y++) {
    const yUp = y > 0 ? y - 1 : y;
    const yDn = y + 1 < height ? y + 1 : y;
    const row = y * width;
    const uRow = yUp * width;
    const dRow = yDn * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (!validMask[idx]) continue;
      const u = uRow + x;
      const d = dRow + x;
      const wu = validMask[u] ? 1 : 0;
      const wd = validMask[d] ? 1 : 0;
      out[idx] = (horiz[u] * wu + horiz[idx] * 2 + horiz[d] * wd) / (wu + 2 + wd);
    }
  }
  return { width, height, data: out, validMask };
}

function describe(image: GrayImage, x: number, y: number): Uint32Array {
  // Intensity-centroid orientation on the smoothed image stays stable under
  // contrast shifts while rejecting 180-degree flipped or symmetric false matches.
  let mx = 0;
  let my = 0;
  for (let oy = -6; oy <= 6; oy += 2) {
    for (let ox = -6; ox <= 6; ox += 2) {
      const value = sample(image, x + ox, y + oy) + 3;
      mx += ox * value;
      my += oy * value;
    }
  }
  const angle = Math.atan2(my, mx);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const out = new Uint32Array(DESCRIPTOR_WORDS);
  for (let bit = 0; bit < DESCRIPTOR_BITS; bit++) {
    const offset = bit * 4;
    const x1 = BRIEF_PAIRS[offset];
    const y1 = BRIEF_PAIRS[offset + 1];
    const x2 = BRIEF_PAIRS[offset + 2];
    const y2 = BRIEF_PAIRS[offset + 3];
    const p1 = bilinearSample(
      image,
      Math.max(0, Math.min(image.width - 1.001, x + x1 * cos - y1 * sin)),
      Math.max(0, Math.min(image.height - 1.001, y + x1 * sin + y1 * cos)),
    );
    const p2 = bilinearSample(
      image,
      Math.max(0, Math.min(image.width - 1.001, x + x2 * cos - y2 * sin)),
      Math.max(0, Math.min(image.height - 1.001, y + x2 * sin + y2 * cos)),
    );
    if (p1 < p2) out[bit >>> 5] |= 1 << (bit & 31);
  }
  return out;
}

interface GridBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

function detectLevel(
  rawImage: GrayImage,
  originalScale: number,
  options: RegistrationOptions,
  limit: number,
  preSmoothed?: GrayImage,
  gridBounds?: GridBounds,
): Keypoint[] {
  const image = preSmoothed ?? smoothGrayImage(rawImage);
  const margin = PATCH_RADIUS + 3;
  const w = image.width;
  const h = image.height;
  if (w <= margin * 2 || h <= margin * 2) return [];

  const candidates: Array<{ x: number; y: number; score: number }> = [];
  const data = image.data;
  const mask = image.validMask;
  const response = new Float32Array(w * h);
  let maxResponse = 0;

  // Separable 3x3 structure-tensor box sum in a 3-row ring buffer: computes
  // each pixel's (gx, gy) once instead of 9x while keeping float64 sums exact.
  const xEnd = w - margin;
  const yEnd = h - margin;
  let prevXX = new Float64Array(w);
  let currXX = new Float64Array(w);
  let nextXX = new Float64Array(w);
  let prevYY = new Float64Array(w);
  let currYY = new Float64Array(w);
  let nextYY = new Float64Array(w);
  let prevXY = new Float64Array(w);
  let currXY = new Float64Array(w);
  let nextXY = new Float64Array(w);

  const fillHorizontalRow = (
    rowY: number,
    hXX: Float64Array,
    hYY: Float64Array,
    hXY: Float64Array,
  ) => {
    const row = rowY * w;
    let idx = row + margin - 1;
    let gx = data[idx + 1] - data[idx - 1];
    let gy = data[idx + w] - data[idx - w];
    let xx0 = gx * gx;
    let yy0 = gy * gy;
    let xy0 = gx * gy;

    idx = row + margin;
    gx = data[idx + 1] - data[idx - 1];
    gy = data[idx + w] - data[idx - w];
    let xx1 = gx * gx;
    let yy1 = gy * gy;
    let xy1 = gx * gy;

    for (let x = margin; x < xEnd; x++) {
      const nextIdx = row + x + 1;
      gx = data[nextIdx + 1] - data[nextIdx - 1];
      gy = data[nextIdx + w] - data[nextIdx - w];
      const xx2 = gx * gx;
      const yy2 = gy * gy;
      const xy2 = gx * gy;
      hXX[x] = xx0 + xx1 + xx2;
      hYY[x] = yy0 + yy1 + yy2;
      hXY[x] = xy0 + xy1 + xy2;
      xx0 = xx1;
      yy0 = yy1;
      xy0 = xy1;
      xx1 = xx2;
      yy1 = yy2;
      xy1 = xy2;
    }
  };

  fillHorizontalRow(margin - 1, prevXX, prevYY, prevXY);
  fillHorizontalRow(margin, currXX, currYY, currXY);

  const validRadius = PATCH_RADIUS + 1;
  for (let y = margin; y < yEnd; y++) {
    fillHorizontalRow(y + 1, nextXX, nextYY, nextXY);
    const yRow = y * w;
    if (!mask) {
      for (let x = margin; x < xEnd; x++) {
        const sxx = prevXX[x] + currXX[x] + nextXX[x];
        const syy = prevYY[x] + currYY[x] + nextYY[x];
        const sxy = prevXY[x] + currXY[x] + nextXY[x];
        const trace = sxx + syy;
        const score = sxx * syy - sxy * sxy - 0.045 * trace * trace;
        response[yRow + x] = score;
        if (score > maxResponse) maxResponse = score;
      }
    } else {
      const topRow = (y - validRadius) * w;
      const botRow = (y + validRadius) * w;
      for (let x = margin; x < xEnd; x++) {
        if (
          !mask[yRow + x] ||
          !mask[topRow + x - validRadius] ||
          !mask[topRow + x + validRadius] ||
          !mask[botRow + x - validRadius] ||
          !mask[botRow + x + validRadius]
        ) {
          continue;
        }
        const sxx = prevXX[x] + currXX[x] + nextXX[x];
        const syy = prevYY[x] + currYY[x] + nextYY[x];
        const sxy = prevXY[x] + currXY[x] + nextXY[x];
        const trace = sxx + syy;
        const score = sxx * syy - sxy * sxy - 0.045 * trace * trace;
        response[yRow + x] = score;
        if (score > maxResponse) maxResponse = score;
      }
    }
    const tmpXX = prevXX;
    prevXX = currXX;
    currXX = nextXX;
    nextXX = tmpXX;
    const tmpYY = prevYY;
    prevYY = currYY;
    currYY = nextYY;
    nextYY = tmpYY;
    const tmpXY = prevXY;
    prevXY = currXY;
    currXY = nextXY;
    nextXY = tmpXY;
  }
  const threshold = maxResponse * 0.012;
  for (let y = margin; y < image.height - margin; y += 2) {
    for (let x = margin; x < image.width - margin; x += 2) {
      const score = response[y * image.width + x];
      if (score <= threshold) continue;
      let localMax = true;
      for (let oy = -2; oy <= 2 && localMax; oy++) {
        for (let ox = -2; ox <= 2; ox++) {
          if (response[(y + oy) * image.width + x + ox] > score) {
            localMax = false;
            break;
          }
        }
      }
      if (localMax) {
        // Quadratic sub-pixel Harris peak refinement within [-0.5, +0.5].
        const left = response[y * image.width + x - 1];
        const right = response[y * image.width + x + 1];
        const up = response[(y - 1) * image.width + x];
        const down = response[(y + 1) * image.width + x];
        const denomX = left - 2 * score + right;
        const denomY = up - 2 * score + down;
        const subX =
          denomX < -1e-9
            ? Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / denomX))
            : 0;
        const subY =
          denomY < -1e-9
            ? Math.max(-0.5, Math.min(0.5, (0.5 * (up - down)) / denomY))
            : 0;
        candidates.push({ x: x + subX, y: y + subY, score });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const perCell = Math.max(
    1,
    Math.ceil(limit / (options.gridColumns * options.gridRows)),
  );
  const counts = new Uint16Array(options.gridColumns * options.gridRows);
  const selected: Keypoint[] = [];
  const gMinX = gridBounds ? gridBounds.minX : 0;
  const gMinY = gridBounds ? gridBounds.minY : 0;
  const gMaxX = gridBounds ? gridBounds.maxX : image.width;
  const gMaxY = gridBounds ? gridBounds.maxY : image.height;
  const gWidth = Math.max(1, gridBounds ? gridBounds.width : image.width);
  const gHeight = Math.max(1, gridBounds ? gridBounds.height : image.height);
  for (const candidate of candidates) {
    if (
      gridBounds &&
      (candidate.x < gMinX ||
        candidate.x > gMaxX ||
        candidate.y < gMinY ||
        candidate.y > gMaxY)
    ) {
      continue;
    }
    const column = Math.max(
      0,
      Math.min(
        options.gridColumns - 1,
        Math.floor(((candidate.x - gMinX) / gWidth) * options.gridColumns),
      ),
    );
    const row = Math.max(
      0,
      Math.min(
        options.gridRows - 1,
        Math.floor(((candidate.y - gMinY) / gHeight) * options.gridRows),
      ),
    );
    const cell = row * options.gridColumns + column;
    if (counts[cell] >= perCell) continue;
    counts[cell]++;
    selected.push({
      x: candidate.x / originalScale,
      y: candidate.y / originalScale,
      score: candidate.score,
      descriptor: describe(image, candidate.x, candidate.y),
    });
    if (selected.length >= limit) break;
  }
  return selected;
}

function scaleGridBounds(bounds: GridBounds, scale: number): GridBounds {
  const minX = bounds.minX * scale;
  const minY = bounds.minY * scale;
  const maxX = bounds.maxX * scale;
  const maxY = bounds.maxY * scale;
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

function detectKeypoints(
  image: GrayImage,
  options: RegistrationOptions,
  gridBounds?: GridBounds,
): { points: Keypoint[]; baseSmoothed: GrayImage } {
  const perLevel = Math.ceil(options.maxKeypoints / PYRAMID_SCALES.length);
  const baseSmoothed = smoothGrayImage(image);
  const points: Keypoint[] = [];
  for (const scale of PYRAMID_SCALES) {
    points.push(
      ...detectLevel(
        resizeGray(image, scale),
        scale,
        options,
        perLevel,
        scale === 1 ? baseSmoothed : undefined,
        gridBounds ? scaleGridBounds(gridBounds, scale) : undefined,
      ),
    );
  }
  return { points, baseSmoothed };
}

function nearest(
  source: Keypoint[],
  target: Keypoint[],
  ratio: number,
): Array<{ index: number; distance: number } | null> {
  const targetLen = target.length;
  const packed = new Uint32Array(targetLen * 4);
  for (let i = 0; i < targetLen; i++) {
    const desc = target[i].descriptor;
    const off = i * 4;
    packed[off] = desc[0];
    packed[off + 1] = desc[1];
    packed[off + 2] = desc[2];
    packed[off + 3] = desc[3];
  }
  const results = new Array<{ index: number; distance: number } | null>(
    source.length,
  );
  for (let s = 0; s < source.length; s++) {
    const desc = source[s].descriptor;
    const a0 = desc[0];
    const a1 = desc[1];
    const a2 = desc[2];
    const a3 = desc[3];
    let best = -1;
    let bestDistance = 129;
    let secondDistance = 129;
    for (let i = 0, off = 0; i < targetLen; i++, off += 4) {
      let v0 = a0 ^ packed[off];
      v0 -= (v0 >>> 1) & 0x55555555;
      v0 = (v0 & 0x33333333) + ((v0 >>> 2) & 0x33333333);
      let distance =
        Math.imul((v0 + (v0 >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;

      let v1 = a1 ^ packed[off + 1];
      v1 -= (v1 >>> 1) & 0x55555555;
      v1 = (v1 & 0x33333333) + ((v1 >>> 2) & 0x33333333);
      distance +=
        Math.imul((v1 + (v1 >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;

      let v2 = a2 ^ packed[off + 2];
      v2 -= (v2 >>> 1) & 0x55555555;
      v2 = (v2 & 0x33333333) + ((v2 >>> 2) & 0x33333333);
      distance +=
        Math.imul((v2 + (v2 >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;

      let v3 = a3 ^ packed[off + 3];
      v3 -= (v3 >>> 1) & 0x55555555;
      v3 = (v3 & 0x33333333) + ((v3 >>> 2) & 0x33333333);
      distance +=
        Math.imul((v3 + (v3 >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;

      if (distance < bestDistance) {
        secondDistance = bestDistance;
        bestDistance = distance;
        best = i;
      } else if (distance < secondDistance) {
        secondDistance = distance;
      }
    }
    if (
      best < 0 ||
      bestDistance > 58 ||
      bestDistance >= secondDistance * ratio
    ) {
      results[s] = null;
    } else {
      results[s] = { index: best, distance: bestDistance };
    }
  }
  return results;
}

function matchKeypoints(
  reference: Keypoint[],
  moving: Keypoint[],
  ratio: number,
): PointMatch[] {
  const forward = nearest(moving, reference, ratio);
  const candidates: Array<{
    movingIndex: number;
    referenceIndex: number;
    distance: number;
  }> = [];
  forward.forEach((candidate, movingIndex) => {
    if (candidate) {
      candidates.push({
        movingIndex,
        referenceIndex: candidate.index,
        distance: candidate.distance,
      });
    }
  });
  candidates.sort((a, b) => a.distance - b.distance);
  const usedReference = new Set<number>();
  const matches: PointMatch[] = [];
  for (const candidate of candidates) {
    if (usedReference.has(candidate.referenceIndex)) continue;
    usedReference.add(candidate.referenceIndex);
    const from = moving[candidate.movingIndex];
    const to = reference[candidate.referenceIndex];
    matches.push({
      movingX: from.x,
      movingY: from.y,
      referenceX: to.x,
      referenceY: to.y,
      distance: candidate.distance,
    });
  }
  return matches;
}

function errorFor(transform: SimilarityTransform, match: PointMatch): number {
  const point = transformPoint(transform, match.movingX, match.movingY);
  return Math.hypot(point.x - match.referenceX, point.y - match.referenceY);
}

function linearFit(
  inputs: number[],
  outputs: number[],
): { slope: number; intercept: number; standardDeviation: number } | null {
  if (inputs.length < 3 || inputs.length !== outputs.length) return null;
  const inputMean =
    inputs.reduce((sum, value) => sum + value, 0) / inputs.length;
  const outputMean =
    outputs.reduce((sum, value) => sum + value, 0) / outputs.length;
  let variance = 0;
  let covariance = 0;
  for (let index = 0; index < inputs.length; index++) {
    const centered = inputs[index] - inputMean;
    variance += centered * centered;
    covariance += centered * (outputs[index] - outputMean);
  }
  if (variance < 1) return null;
  const slope = covariance / variance;
  return {
    slope,
    intercept: outputMean - slope * inputMean,
    standardDeviation: Math.sqrt(variance / inputs.length),
  };
}

/** Fit independent X/Y scales from an already robust consensus. */
export function refitAnisotropic(
  matches: PointMatch[],
  initial: SimilarityTransform,
  width: number,
  height: number,
  inputOptions: Partial<RegistrationOptions> = {},
): SimilarityTransform | null {
  if (matches.length < 6) return null;
  const options = { ...DEFAULT_REGISTRATION_OPTIONS, ...inputOptions };
  const angle = REGISTRATION_ROTATION_ENABLED
    ? Math.atan2(initial.b, initial.a)
    : 0;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const xInputs: number[] = [];
  const yInputs: number[] = [];
  const rotatedReferenceX: number[] = [];
  const rotatedReferenceY: number[] = [];
  for (const match of matches) {
    xInputs.push(match.movingX);
    yInputs.push(match.movingY);
    rotatedReferenceX.push(cos * match.referenceX + sin * match.referenceY);
    rotatedReferenceY.push(-sin * match.referenceX + cos * match.referenceY);
  }
  const xFit = linearFit(xInputs, rotatedReferenceX);
  const yFit = linearFit(yInputs, rotatedReferenceY);
  if (
    !xFit ||
    !yFit ||
    xFit.standardDeviation < width * 0.12 ||
    yFit.standardDeviation < height * 0.12
  ) {
    return null;
  }
  const scaleX = xFit.slope;
  const scaleY = yFit.slope;
  const anisotropy = Math.abs(scaleX / scaleY - 1);
  if (
    !Number.isFinite(scaleX) ||
    !Number.isFinite(scaleY) ||
    scaleX <= 0 ||
    scaleY <= 0 ||
    Math.abs(scaleX - 1) > options.maxScaleChange ||
    Math.abs(scaleY - 1) > options.maxScaleChange ||
    anisotropy > options.maxAnisotropy
  ) {
    return null;
  }
  return {
    a: cos * scaleX,
    b: REGISTRATION_ROTATION_ENABLED ? sin * scaleX : 0,
    c: REGISTRATION_ROTATION_ENABLED ? -sin * scaleY : 0,
    d: cos * scaleY,
    tx: cos * xFit.intercept - sin * yFit.intercept,
    ty: sin * xFit.intercept + cos * yFit.intercept,
  };
}

function refit(matches: PointMatch[]): SimilarityTransform | null {
  if (matches.length < 2) return null;
  let pmx = 0;
  let pmy = 0;
  let qmx = 0;
  let qmy = 0;
  for (const match of matches) {
    pmx += match.movingX;
    pmy += match.movingY;
    qmx += match.referenceX;
    qmy += match.referenceY;
  }
  pmx /= matches.length;
  pmy /= matches.length;
  qmx /= matches.length;
  qmy /= matches.length;
  let denominator = 0;
  let numeratorA = 0;
  let numeratorB = 0;
  for (const match of matches) {
    const px = match.movingX - pmx;
    const py = match.movingY - pmy;
    const qx = match.referenceX - qmx;
    const qy = match.referenceY - qmy;
    denominator += px * px + py * py;
    numeratorA += qx * px + qy * py;
    numeratorB += qy * px - qx * py;
  }
  if (denominator < 1) return null;
  const a = numeratorA / denominator;
  const b = REGISTRATION_ROTATION_ENABLED ? numeratorB / denominator : 0;
  return {
    a,
    b,
    tx: qmx - a * pmx + b * pmy,
    ty: qmy - b * pmx - a * pmy,
  };
}

function isPlausible(
  transform: SimilarityTransform,
  options: RegistrationOptions,
) {
  const scale = Math.hypot(transform.a, transform.b);
  const rotation = Math.abs(
    (Math.atan2(transform.b, transform.a) * 180) / Math.PI,
  );
  return (
    Number.isFinite(scale) &&
    Math.abs(scale - 1) <= options.maxScaleChange &&
    rotation <=
      (REGISTRATION_ROTATION_ENABLED ? options.maxRotationDegrees : 1e-9)
  );
}

function median(values: number[]): number {
  if (!values.length) return Infinity;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function convexHullArea(matches: PointMatch[]): number {
  const points = matches
    .map((m) => ({ x: m.referenceX, y: m.referenceY }))
    .sort((a, b) => a.x - b.x || a.y - b.y);
  if (points.length < 3) return 0;
  const cross = (
    o: (typeof points)[number],
    a: (typeof points)[number],
    b: (typeof points)[number],
  ) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: typeof points = [];
  for (const point of points) {
    while (
      lower.length >= 2 &&
      cross(lower[lower.length - 2], lower[lower.length - 1], point) <= 0
    ) {
      lower.pop();
    }
    lower.push(point);
  }
  const upper: typeof points = [];
  for (let i = points.length - 1; i >= 0; i--) {
    const point = points[i];
    while (
      upper.length >= 2 &&
      cross(upper[upper.length - 2], upper[upper.length - 1], point) <= 0
    ) {
      upper.pop();
    }
    upper.push(point);
  }
  const hull = lower.slice(0, -1).concat(upper.slice(0, -1));
  let area = 0;
  for (let i = 0; i < hull.length; i++) {
    const next = hull[(i + 1) % hull.length];
    area += hull[i].x * next.y - next.x * hull[i].y;
  }
  return Math.abs(area) / 2;
}

interface ValidMaskStats {
  area: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  bboxWidth: number;
  bboxHeight: number;
}

function computeValidMaskStats(image: GrayImage): ValidMaskStats | null {
  const mask = image.validMask;
  if (!mask || mask.length < image.width * image.height) return null;
  let count = 0;
  let minX = image.width;
  let maxX = -1;
  let minY = image.height;
  let maxY = -1;
  for (let y = 0; y < image.height; y++) {
    const row = y * image.width;
    for (let x = 0; x < image.width; x++) {
      if (mask[row + x]) {
        count++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (count <= 0 || maxX < minX || maxY < minY) return null;
  return {
    area: count,
    minX,
    minY,
    maxX,
    maxY,
    bboxWidth: maxX - minX + 1,
    bboxHeight: maxY - minY + 1,
  };
}

export function estimateSimilarityRansac(
  matches: PointMatch[],
  width: number,
  height: number,
  inputOptions: Partial<RegistrationOptions> = {},
  coverageArea?: number,
): {
  transform: SimilarityTransform;
  inliers: PointMatch[];
  medianError: number;
  coverage: number;
} | null {
  const options = { ...DEFAULT_REGISTRATION_OPTIONS, ...inputOptions };
  if (matches.length < 2) return null;
  const n = matches.length;
  const movX = new Float64Array(n);
  const movY = new Float64Array(n);
  const refX = new Float64Array(n);
  const refY = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    movX[i] = matches[i].movingX;
    movY[i] = matches[i].movingY;
    refX[i] = matches[i].referenceX;
    refY[i] = matches[i].referenceY;
  }
  const errorBuf = new Float64Array(n);
  const thresholdSq = options.inlierThreshold * options.inlierThreshold;

  let state = (n * 2654435761) >>> 0;
  const randomIndex = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % n;
  };
  let bestTransform: SimilarityTransform | null = null;
  let bestInlierCount = 0;
  let bestMedian = Infinity;
  const maxRotDeg = REGISTRATION_ROTATION_ENABLED
    ? options.maxRotationDegrees
    : 1e-9;
  for (let iteration = 0; iteration < options.ransacIterations; iteration++) {
    const firstIndex = randomIndex();
    let secondIndex = randomIndex();
    if (secondIndex === firstIndex)
      secondIndex = (secondIndex + 1) % n;
    const fmx = movX[firstIndex];
    const fmy = movY[firstIndex];
    const frx = refX[firstIndex];
    const fry = refY[firstIndex];
    const smx = movX[secondIndex];
    const smy = movY[secondIndex];
    const srx = refX[secondIndex];
    const sry = refY[secondIndex];
    const px = smx - fmx;
    const py = smy - fmy;
    const denominator = px * px + py * py;
    if (denominator < 16) continue;
    const qx = srx - frx;
    const qy = sry - fry;
    const a = (qx * px + qy * py) / denominator;
    const b = REGISTRATION_ROTATION_ENABLED
      ? (qy * px - qx * py) / denominator
      : 0;
    const scale = REGISTRATION_ROTATION_ENABLED ? Math.hypot(a, b) : Math.abs(a);
    const rotation = REGISTRATION_ROTATION_ENABLED
      ? Math.abs((Math.atan2(b, a) * 180) / Math.PI)
      : a >= 0
        ? 0
        : 180;
    if (
      !Number.isFinite(scale) ||
      Math.abs(scale - 1) > options.maxScaleChange ||
      rotation > maxRotDeg
    ) {
      continue;
    }
    const tx = (frx - a * fmx + b * fmy + srx - a * smx + b * smy) * 0.5;
    const ty = (fry - b * fmx - a * fmy + sry - b * smx - a * smy) * 0.5;
    let count = 0;
    for (let i = 0; i < n; i++) {
      const mx = movX[i];
      const my = movY[i];
      const ex = a * mx - b * my + tx - refX[i];
      const ey = b * mx + a * my + ty - refY[i];
      const errSq = ex * ex + ey * ey;
      if (errSq <= thresholdSq) {
        errorBuf[count++] = errSq;
      }
    }
    if (count < bestInlierCount) continue;
    let candidateMedian: number;
    if (count === 0) {
      candidateMedian = Infinity;
    } else {
      const mid = count >> 1;
      const hiSq = quickselect(errorBuf, mid, 0, count - 1);
      if (count & 1) {
        candidateMedian = Math.sqrt(hiSq);
      } else {
        const loSq = quickselect(errorBuf, mid - 1, 0, mid - 1);
        candidateMedian = (Math.sqrt(loSq) + Math.sqrt(hiSq)) * 0.5;
      }
    }
    if (count > bestInlierCount || candidateMedian < bestMedian) {
      bestTransform = { a, b, tx, ty };
      bestInlierCount = count;
      bestMedian = candidateMedian;
    }
  }
  if (!bestTransform || bestInlierCount < 2) return null;
  const bestInliers = matches.filter(
    (match) => errorFor(bestTransform!, match) <= options.inlierThreshold,
  );
  if (bestInliers.length < 2) return null;
  const fitted = refit(bestInliers);
  if (!fitted || !isPlausible(fitted, options)) return null;
  const inliers = matches.filter(
    (match) => errorFor(fitted, match) <= options.inlierThreshold,
  );
  const denominatorArea =
    typeof coverageArea === "number" &&
    Number.isFinite(coverageArea) &&
    coverageArea > 0
      ? coverageArea
      : Math.max(1, width * height);
  return {
    transform: fitted,
    inliers,
    medianError: median(inliers.map((match) => errorFor(fitted, match))),
    coverage: Math.min(1, convexHullArea(inliers) / denominatorArea),
  };
}

interface SignedGradientField {
  gx: Float32Array;
  gy: Float32Array;
}

function signedGradients(image: GrayImage): SignedGradientField {
  const w = image.width;
  const h = image.height;
  const data = image.data;
  const count = w * h;
  const gx = new Float32Array(count);
  const gy = new Float32Array(count);
  let maxSq = 0;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const index = row + x;
      const dx = data[index + 1] - data[index - 1];
      const dy = data[index + w] - data[index - w];
      gx[index] = dx;
      gy[index] = dy;
      const magSq = dx * dx + dy * dy;
      if (magSq > maxSq) maxSq = magSq;
    }
  }
  if (maxSq > 0) {
    const inv = 1 / Math.sqrt(maxSq);
    for (let i = 0; i < count; i++) {
      gx[i] *= inv;
      gy[i] *= inv;
    }
  }
  return { gx, gy };
}

function robustStructuralScore(
  reference: GrayImage,
  moving: GrayImage,
  transform: SimilarityTransform,
  precomputedRefGrad?: SignedGradientField,
  precomputedMovGrad?: SignedGradientField,
): { score: number; changedFraction: number } {
  const ta = transform.a;
  const tb = transform.b;
  const tc = transform.c ?? -tb;
  const td = transform.d ?? ta;
  const det = ta * td - tb * tc;
  if (Math.abs(det) < 1e-8) return { score: 0, changedFraction: 1 };
  const invDet = 1 / det;
  const ia = td * invDet;
  const ic = -tc * invDet;
  const ib = -tb * invDet;
  const id = ta * invDet;
  const ttx = transform.tx;
  const tty = transform.ty;

  const refGrad = precomputedRefGrad ?? signedGradients(reference);
  const movingGrad = precomputedMovGrad ?? signedGradients(moving);
  const refW = reference.width;
  const refH = reference.height;
  const movW = moving.width;
  const movH = moving.height;
  const refMask = reference.validMask;
  const movMask = moving.validMask;
  const refGx = refGrad.gx;
  const refGy = refGrad.gy;
  const movGx = movingGrad.gx;
  const movGy = movingGrad.gy;

  const maxSamples =
    Math.max(0, Math.ceil((refH - 8) / 3)) *
    Math.max(0, Math.ceil((refW - 8) / 3));
  const residuals = new Float32Array(maxSamples);
  let count = 0;
  let changedCount = 0;

  for (let y = 4; y < refH - 4; y += 3) {
    const refRow = y * refW;
    const dyT = y - tty;
    const baseSx = ic * dyT - ia * ttx;
    const baseSy = id * dyT - ib * ttx;
    for (let x = 4; x < refW - 4; x += 3) {
      const sx = ia * x + baseSx;
      const sy = ib * x + baseSy;
      if (sx < 1 || sy < 1 || sx >= movW - 1 || sy >= movH - 1) continue;
      const refIdx = refRow + x;
      if (refMask && !refMask[refIdx]) continue;
      const movingX = Math.round(sx);
      const movingY = Math.round(sy);
      const movIdx = movingY * movW + movingX;
      if (movMask && !movMask[movIdx]) continue;
      const ex = refGx[refIdx] - movGx[movIdx];
      const ey = refGy[refIdx] - movGy[movIdx];
      const res = Math.sqrt(ex * ex + ey * ey);
      residuals[count++] = res;
      if (res > 0.24) changedCount++;
    }
  }
  if (count < 50) return { score: 0, changedFraction: 1 };
  const reliableCount = Math.max(1, Math.floor(count * 0.7));
  quickselect(residuals, reliableCount - 1, 0, count - 1);
  let sum = 0;
  for (let i = 0; i < reliableCount; i++) sum += residuals[i];
  const robustResidual = sum / reliableCount;
  const changed = changedCount / count;
  return {
    score: Math.max(0, Math.min(1, 1 - robustResidual / 0.26)),
    changedFraction: changed,
  };
}

/** Score a known transform on a caller-supplied validity mask. This is used
 * to compare ordinary and change-aware registration candidates against the
 * exact same unchanged pixels. */
export function evaluateRegistrationStructuralScore(
  referenceFrame: RegistrationFrame,
  movingFrame: RegistrationFrame,
  transform: SimilarityTransform,
): { score: number; changedFraction: number } {
  if (
    referenceFrame.width !== movingFrame.width ||
    referenceFrame.height !== movingFrame.height
  ) {
    return { score: 0, changedFraction: 1 };
  }
  return robustStructuralScore(
    frameToGray(referenceFrame),
    frameToGray(movingFrame),
    transform,
  );
}

interface LocalAnchorEvidence {
  cells: number;
  spread: number;
  structuralScore: number;
}

/** Verify feature consensus only around unchanged anchor neighborhoods. This
 * lets a small but well-distributed part of the image support one global
 * transform without allowing the edited area itself to drive alignment. */
function evaluateLocalAnchors(
  reference: GrayImage,
  moving: GrayImage,
  transform: SimilarityTransform,
  inliers: PointMatch[],
  options: RegistrationOptions,
  validBox?: { width: number; height: number } | null,
): LocalAnchorEvidence {
  const cells = new Set<number>();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const patchScores: number[] = [];
  for (const match of inliers) {
    const column = Math.min(
      options.gridColumns - 1,
      Math.max(
        0,
        Math.floor((match.referenceX / reference.width) * options.gridColumns),
      ),
    );
    const row = Math.min(
      options.gridRows - 1,
      Math.max(
        0,
        Math.floor((match.referenceY / reference.height) * options.gridRows),
      ),
    );
    cells.add(row * options.gridColumns + column);
    minX = Math.min(minX, match.referenceX);
    minY = Math.min(minY, match.referenceY);
    maxX = Math.max(maxX, match.referenceX);
    maxY = Math.max(maxY, match.referenceY);

    let count = 0;
    let refSum = 0;
    let movingSum = 0;
    let refSquared = 0;
    let movingSquared = 0;
    let product = 0;
    for (let oy = -8; oy <= 8; oy += 2) {
      for (let ox = -8; ox <= 8; ox += 2) {
        const rx = match.referenceX + ox;
        const ry = match.referenceY + oy;
        const source = inverseTransformPoint(transform, rx, ry);
        if (!source) continue;
        const mx = source.x;
        const my = source.y;
        if (
          rx < 0 ||
          ry < 0 ||
          rx >= reference.width ||
          ry >= reference.height ||
          mx < 0 ||
          my < 0 ||
          mx >= moving.width - 1 ||
          my >= moving.height - 1
        ) {
          continue;
        }
        const refX = Math.round(rx);
        const refY = Math.round(ry);
        const movingX = Math.round(mx);
        const movingY = Math.round(my);
        if (
          (reference.validMask &&
            !reference.validMask[refY * reference.width + refX]) ||
          (moving.validMask &&
            !moving.validMask[movingY * moving.width + movingX])
        ) {
          continue;
        }
        const refValue = bilinearSample(reference, rx, ry);
        const movingValue = bilinearSample(moving, mx, my);
        count++;
        refSum += refValue;
        movingSum += movingValue;
        refSquared += refValue * refValue;
        movingSquared += movingValue * movingValue;
        product += refValue * movingValue;
      }
    }
    if (count < 30) continue;
    const covariance = product - (refSum * movingSum) / count;
    const refVariance = refSquared - (refSum * refSum) / count;
    const movingVariance = movingSquared - (movingSum * movingSum) / count;
    const denominatorNcc = Math.sqrt(
      Math.max(0, refVariance) * Math.max(0, movingVariance),
    );
    if (denominatorNcc > 1e-6) {
      patchScores.push(Math.max(-1, Math.min(1, covariance / denominatorNcc)));
    }
  }

  patchScores.sort((a, b) => a - b);
  const structuralScore = patchScores.length
    ? patchScores[Math.floor(patchScores.length / 2)]
    : 0;
  const spreadW = validBox ? validBox.width : reference.width;
  const spreadH = validBox ? validBox.height : reference.height;
  const spread = Number.isFinite(minX)
    ? Math.min(
        1,
        Math.hypot(maxX - minX, maxY - minY) /
          Math.max(1, Math.hypot(spreadW, spreadH)),
      )
    : 0;
  return { cells: cells.size, spread, structuralScore };
}

/** Grid ZNCC patch matcher that supplements sparse BRIEF keypoints across
 * smooth/low-corner regions (portraits, foliage, large edits) with well-spread
 * brightness-invariant sub-pixel anchors. */
function collectGridZnccMatches(
  reference: GrayImage,
  moving: GrayImage,
  seed: SimilarityTransform | null,
  preSmoothedRef?: GrayImage,
  preSmoothedMov?: GrayImage,
  gridBounds?: GridBounds,
): PointMatch[] {
  const radius = 10;
  const searchRadius = seed ? 7 : 10;
  const cols = 8;
  const rows = 6;
  const margin = radius + searchRadius + 3;
  const startX = gridBounds
    ? Math.max(margin, Math.ceil(gridBounds.minX + radius + 1))
    : margin;
  const endX = gridBounds
    ? Math.min(
        reference.width - 1 - margin,
        Math.floor(gridBounds.maxX - radius - 1),
      )
    : reference.width - 1 - margin;
  const startY = gridBounds
    ? Math.max(margin, Math.ceil(gridBounds.minY + radius + 1))
    : margin;
  const endY = gridBounds
    ? Math.min(
        reference.height - 1 - margin,
        Math.floor(gridBounds.maxY - radius - 1),
      )
    : reference.height - 1 - margin;
  if (endX <= startX + 8 || endY <= startY + 8) {
    return [];
  }

  const refSmooth = preSmoothedRef ?? smoothGrayImage(reference);
  const movSmooth = preSmoothedMov ?? smoothGrayImage(moving);
  const matches: PointMatch[] = [];

  const evalZncc = (
    rx: number,
    ry: number,
    mx: number,
    my: number,
  ): number => {
    let sumR = 0;
    let sumM = 0;
    let sumRR = 0;
    let sumMM = 0;
    let sumRM = 0;
    let count = 0;
    for (let oy = -radius; oy <= radius; oy += 2) {
      const pry = Math.round(ry + oy);
      const pmy = Math.round(my + oy);
      if (
        pry < 0 ||
        pry >= refSmooth.height ||
        pmy < 0 ||
        pmy >= movSmooth.height
      ) {
        return -1;
      }
      for (let ox = -radius; ox <= radius; ox += 2) {
        const prx = Math.round(rx + ox);
        const pmx = Math.round(mx + ox);
        if (
          prx < 0 ||
          prx >= refSmooth.width ||
          pmx < 0 ||
          pmx >= movSmooth.width
        ) {
          return -1;
        }
        const rIdx = pry * refSmooth.width + prx;
        const mIdx = pmy * movSmooth.width + pmx;
        if (
          (refSmooth.validMask && !refSmooth.validMask[rIdx]) ||
          (movSmooth.validMask && !movSmooth.validMask[mIdx])
        ) {
          return -1;
        }
        const rv = refSmooth.data[rIdx];
        const mv = movSmooth.data[mIdx];
        sumR += rv;
        sumM += mv;
        sumRR += rv * rv;
        sumMM += mv * mv;
        sumRM += rv * mv;
        count++;
      }
    }
    if (count < 40) return -1;
    const varR = sumRR - (sumR * sumR) / count;
    const varM = sumMM - (sumM * sumM) / count;
    if (varR < count * 0.0025 || varM < count * 0.0025) return -1;
    const cov = sumRM - (sumR * sumM) / count;
    return cov / Math.sqrt(varR * varM);
  };

  for (let row = 0; row < rows; row++) {
    const ry = Math.round(startY + (row / (rows - 1)) * (endY - startY));
    for (let col = 0; col < cols; col++) {
      const rx = Math.round(startX + (col / (cols - 1)) * (endX - startX));
      const seedPt = seed
        ? inverseTransformPoint(seed, rx, ry)
        : { x: rx, y: ry };
      if (!seedPt) continue;
      const baseMx = Math.round(seedPt.x);
      const baseMy = Math.round(seedPt.y);
      if (
        baseMx < margin ||
        baseMy < margin ||
        baseMx >= moving.width - margin ||
        baseMy >= moving.height - margin
      ) {
        continue;
      }

      // Coarse 2px grid scan followed by 1px local refinement around best peak.
      let bestScore = -1;
      let bestDx = 0;
      let bestDy = 0;
      const coarseScores: Array<{ dx: number; dy: number; score: number }> = [];
      for (let dy = -searchRadius; dy <= searchRadius; dy += 2) {
        for (let dx = -searchRadius; dx <= searchRadius; dx += 2) {
          const s = evalZncc(rx, ry, baseMx + dx, baseMy + dy);
          if (s > -0.5) coarseScores.push({ dx, dy, score: s });
          if (s > bestScore) {
            bestScore = s;
            bestDx = dx;
            bestDy = dy;
          }
        }
      }
      if (bestScore < 0.72) continue;

      let fineScore = bestScore;
      let fineDx = bestDx;
      let fineDy = bestDy;
      for (let dy = bestDy - 1; dy <= bestDy + 1; dy++) {
        for (let dx = bestDx - 1; dx <= bestDx + 1; dx++) {
          if (Math.abs(dx) > searchRadius || Math.abs(dy) > searchRadius) continue;
          const s = evalZncc(rx, ry, baseMx + dx, baseMy + dy);
          if (s > fineScore) {
            fineScore = s;
            fineDx = dx;
            fineDy = dy;
          }
        }
      }
      if (fineScore < (seed ? 0.82 : 0.88)) continue;

      // Distinct peak test: reject flat/periodic stripes with high sidelobes.
      const minSidelobeGap = seed ? 0.08 : 0.14;
      let bestFar = -1;
      for (const item of coarseScores) {
        if (Math.hypot(item.dx - fineDx, item.dy - fineDy) >= 3) {
          if (item.score > bestFar) bestFar = item.score;
        }
      }
      if (bestFar > fineScore - minSidelobeGap) continue;

      // Signed 2D gradient polarity consistency check: brightness/contrast invariant
      // yet rejects 180-degree flipped, inverted, or periodic false matches.
      let gradDot = 0;
      let gradRefSq = 0;
      let gradMovSq = 0;
      for (let oy = -radius + 2; oy <= radius - 2; oy += 2) {
        const pry = Math.round(ry + oy);
        const pmy = Math.round(baseMy + fineDy + oy);
        if (
          pry < 1 ||
          pry >= refSmooth.height - 1 ||
          pmy < 1 ||
          pmy >= movSmooth.height - 1
        ) {
          continue;
        }
        for (let ox = -radius + 2; ox <= radius - 2; ox += 2) {
          const prx = Math.round(rx + ox);
          const pmx = Math.round(baseMx + fineDx + ox);
          if (
            prx < 1 ||
            prx >= refSmooth.width - 1 ||
            pmx < 1 ||
            pmx >= movSmooth.width - 1
          ) {
            continue;
          }
          const rIdx = pry * refSmooth.width + prx;
          const mIdx = pmy * movSmooth.width + pmx;
          const rgx = refSmooth.data[rIdx + 1] - refSmooth.data[rIdx - 1];
          const rgy =
            refSmooth.data[rIdx + refSmooth.width] -
            refSmooth.data[rIdx - refSmooth.width];
          const mgx = movSmooth.data[mIdx + 1] - movSmooth.data[mIdx - 1];
          const mgy =
            movSmooth.data[mIdx + movSmooth.width] -
            movSmooth.data[mIdx - movSmooth.width];
          gradDot += rgx * mgx + rgy * mgy;
          gradRefSq += rgx * rgx + rgy * rgy;
          gradMovSq += mgx * mgx + mgy * mgy;
        }
      }
      const gradDen = Math.sqrt(gradRefSq * gradMovSq);
      if (gradDen < 1e-5 || gradDot / gradDen < (seed ? 0.7 : 0.78)) {
        continue;
      }

      // Parabolic sub-pixel interpolation around the integer ZNCC peak.
      const sL = evalZncc(rx, ry, baseMx + fineDx - 1, baseMy + fineDy);
      const sR = evalZncc(rx, ry, baseMx + fineDx + 1, baseMy + fineDy);
      const sU = evalZncc(rx, ry, baseMx + fineDx, baseMy + fineDy - 1);
      const sD = evalZncc(rx, ry, baseMx + fineDx, baseMy + fineDy + 1);
      const denX = sL - 2 * fineScore + sR;
      const denY = sU - 2 * fineScore + sD;
      const subX =
        sL > 0 && sR > 0 && denX < -1e-6
          ? Math.max(-0.5, Math.min(0.5, (0.5 * (sL - sR)) / denX))
          : 0;
      const subY =
        sU > 0 && sD > 0 && denY < -1e-6
          ? Math.max(-0.5, Math.min(0.5, (0.5 * (sU - sD)) / denY))
          : 0;

      matches.push({
        movingX: baseMx + fineDx + subX,
        movingY: baseMy + fineDy + subY,
        referenceX: rx,
        referenceY: ry,
        distance: Math.round((1 - fineScore) * 100),
      });
    }
  }
  return matches;
}

export function registerImages(
  referenceFrame: RegistrationFrame,
  movingFrame: RegistrationFrame,
  inputOptions: Partial<RegistrationOptions> = {},
): RegistrationResult {
  const startedAt = Date.now();
  if (
    referenceFrame.width !== movingFrame.width ||
    referenceFrame.height !== movingFrame.height
  ) {
    return emptyResult(
      startedAt,
      "registration frames must have the same dimensions",
    );
  }
  const options = { ...DEFAULT_REGISTRATION_OPTIONS, ...inputOptions };
  let refinementReference: GrayImage;
  let refinementMoving: GrayImage;
  try {
    refinementReference = frameToGray(referenceFrame);
    refinementMoving = frameToGray(movingFrame);
  } catch (error) {
    return emptyResult(
      startedAt,
      error instanceof Error ? error.message : String(error),
    );
  }
  const featureScale = Math.min(
    1,
    options.featureMaxEdge /
      Math.max(refinementReference.width, refinementReference.height),
  );
  const reference = resizeGray(refinementReference, featureScale);
  const moving = resizeGray(refinementMoving, featureScale);
  const validMaskStats = options.useValidMaskCoverage
    ? computeValidMaskStats(reference)
    : null;
  const coverageArea = validMaskStats
    ? Math.max(1, validMaskStats.area)
    : Math.max(1, reference.width * reference.height);
  const anisoWidth = validMaskStats
    ? Math.max(1, validMaskStats.bboxWidth)
    : reference.width;
  const anisoHeight = validMaskStats
    ? Math.max(1, validMaskStats.bboxHeight)
    : reference.height;
  const useFocusedRoi =
    validMaskStats !== null &&
    validMaskStats.area < reference.width * reference.height * 0.85;
  const referenceGridBounds: GridBounds | undefined = useFocusedRoi
    ? {
        minX: validMaskStats.minX,
        minY: validMaskStats.minY,
        maxX: validMaskStats.maxX,
        maxY: validMaskStats.maxY,
        width: validMaskStats.bboxWidth,
        height: validMaskStats.bboxHeight,
      }
    : undefined;
  const movingGridBounds: GridBounds | undefined = useFocusedRoi
    ? (() => {
        const padX = Math.max(16, Math.round(validMaskStats.bboxWidth * 0.1));
        const padY = Math.max(16, Math.round(validMaskStats.bboxHeight * 0.1));
        const minX = Math.max(0, validMaskStats.minX - padX);
        const minY = Math.max(0, validMaskStats.minY - padY);
        const maxX = Math.min(moving.width - 1, validMaskStats.maxX + padX);
        const maxY = Math.min(moving.height - 1, validMaskStats.maxY + padY);
        return {
          minX,
          minY,
          maxX,
          maxY,
          width: Math.max(1, maxX - minX + 1),
          height: Math.max(1, maxY - minY + 1),
        };
      })()
    : undefined;
  const { points: referencePoints, baseSmoothed: referenceBaseSmoothed } =
    detectKeypoints(reference, options, referenceGridBounds);
  const { points: movingPoints, baseSmoothed: movingBaseSmoothed } =
    detectKeypoints(moving, options, movingGridBounds);
  const briefMatches = matchKeypoints(
    referencePoints,
    movingPoints,
    options.ratioThreshold,
  );
  let matches = briefMatches;
  let estimate =
    matches.length >= 2
      ? estimateSimilarityRansac(
          matches,
          reference.width,
          reference.height,
          options,
          coverageArea,
        )
      : null;

  let cachedRefGrad: SignedGradientField | undefined;
  let cachedMovGrad: SignedGradientField | undefined;
  const scoreFeatureStructure = (candidateTransform: SimilarityTransform) => {
    if (!cachedRefGrad) cachedRefGrad = signedGradients(reference);
    if (!cachedMovGrad) cachedMovGrad = signedGradients(moving);
    return robustStructuralScore(
      reference,
      moving,
      candidateTransform,
      cachedRefGrad,
      cachedMovGrad,
    );
  };

  // Supplement BRIEF only when keypoints are genuinely sparse or narrowly
  // concentrated (e.g., smooth portraits or extreme low-corner frames), while
  // requiring strong structural agreement if BRIEF found no seed at all.
  const briefNeedsZnccSupplement =
    !estimate ||
    estimate.inliers.length < options.minLocalAnchorInliers ||
    (estimate.inliers.length < options.minInliers &&
      (useFocusedRoi ||
        estimate.coverage < Math.min(0.18, options.minCoverage * 0.5)));
  if (briefNeedsZnccSupplement) {
    const znccMatches = collectGridZnccMatches(
      reference,
      moving,
      estimate?.transform ?? null,
      referenceBaseSmoothed,
      movingBaseSmoothed,
      referenceGridBounds,
    );
    if (znccMatches.length >= 6) {
      const merged = [...briefMatches, ...znccMatches];
      const mergedEstimate = estimateSimilarityRansac(
        merged,
        reference.width,
        reference.height,
        options,
        coverageArea,
      );
      if (mergedEstimate) {
        const seedlessVerified =
          estimate !== null ||
          scoreFeatureStructure(mergedEstimate.transform).score >= 0.5;
        if (
          seedlessVerified &&
          (!estimate ||
            mergedEstimate.inliers.length > estimate.inliers.length ||
            (mergedEstimate.inliers.length >= estimate.inliers.length &&
              mergedEstimate.coverage > estimate.coverage))
        ) {
          matches = merged;
          estimate = mergedEstimate;
        }
      }
    }
  }

  const base = emptyResult(startedAt, "insufficient reliable structure");
  base.diagnostics.referenceKeypoints = referencePoints.length;
  base.diagnostics.movingKeypoints = movingPoints.length;
  base.diagnostics.matches = matches.length;
  base.diagnostics.featureFrameWidth = reference.width;
  base.diagnostics.featureFrameHeight = reference.height;
  base.diagnostics.refinementFrameWidth = referenceFrame.width;
  base.diagnostics.refinementFrameHeight = referenceFrame.height;
  if (
    matches.length < Math.min(options.minInliers, options.minLocalAnchorInliers) ||
    !estimate
  )
    return base;
  const anisotropic = refitAnisotropic(
    estimate.inliers,
    estimate.transform,
    anisoWidth,
    anisoHeight,
    options,
  );
  const anisotropicInliers = anisotropic
    ? matches.filter(
        (match) => errorFor(anisotropic, match) <= options.inlierThreshold,
      )
    : [];
  const anisotropicMedian = median(
    anisotropicInliers.map((match) => errorFor(anisotropic!, match)),
  );
  const similarityStructure = scoreFeatureStructure(estimate.transform);
  const anisotropicStructure = anisotropic
    ? scoreFeatureStructure(anisotropic)
    : null;
  const useFeatureAnisotropicSeed =
    !!anisotropic &&
    anisotropicInliers.length >= estimate.inliers.length * 0.8 &&
    anisotropicMedian <=
      estimate.medianError - Math.max(0.03, estimate.medianError * 0.08) &&
    !!anisotropicStructure &&
    anisotropicStructure.score >= similarityStructure.score - 0.005;
  const refinementCoordinateScale = 1 / featureScale;
  const estimateRefinementTransform = scaleTransformCoordinates(
    estimate.transform,
    refinementCoordinateScale,
  );
  const anisotropicRefinementSeed = anisotropic
    ? scaleTransformCoordinates(anisotropic, refinementCoordinateScale)
    : null;
  const refinements = refineTransformCandidates(
    referenceFrame,
    movingFrame,
    estimateRefinementTransform,
    useFeatureAnisotropicSeed ? anisotropicRefinementSeed : null,
    options.enableAnisotropicRefinement,
    options.refinementSchedule,
    {
      refGray: refinementReference.data,
      movGray: refinementMoving.data,
    },
  );
  let similarityTransform = refinements.similarity.transform;
  let similarityFeatureTransform = scaleTransformCoordinates(
    similarityTransform,
    featureScale,
  );
  let similarityInliers = matches.filter(
    (match) =>
      errorFor(similarityFeatureTransform, match) <= options.inlierThreshold,
  );
  let similarityMedian = median(
    similarityInliers.map((match) =>
      errorFor(similarityFeatureTransform, match),
    ),
  );
  let similarityCoverage = Math.min(
    1,
    convexHullArea(similarityInliers) / coverageArea,
  );
  let refinementAccepted = true;
  // Direct refinement is deliberately subordinate to geometric evidence.
  // Reject it if it materially weakens the feature consensus.
  if (
    similarityInliers.length < estimate.inliers.length * 0.75 ||
    similarityMedian > estimate.medianError + 0.5
  ) {
    similarityTransform = estimateRefinementTransform;
    similarityFeatureTransform = estimate.transform;
    refinementAccepted = false;
    similarityInliers = estimate.inliers;
    similarityMedian = estimate.medianError;
    similarityCoverage = estimate.coverage;
  }
  const similarityFinalStructure = scoreFeatureStructure(
    similarityFeatureTransform,
  );
  const similarityFineScore = refinementAccepted
    ? refinements.similarity.scoreAfter
    : refinements.similarity.scoreBefore;

  let transform = similarityTransform;
  let inliers = similarityInliers;
  let medianError = similarityMedian;
  let coverage = similarityCoverage;
  let structural = similarityFinalStructure;
  let anisotropicAccepted = false;
  let anisotropicScoreGain: number | undefined;
  let anisotropicCandidateMedianError: number | undefined;
  let anisotropicCandidateInliers: number | undefined;
  let anisotropicRejectionReason: string | undefined =
    options.enableAnisotropicRefinement
      ? "insufficient anisotropic evidence"
      : "anisotropic refinement disabled";

  const anisotropicRefinement = refinements.anisotropic;
  if (anisotropicRefinement) {
    const candidate = anisotropicRefinement.transform;
    const candidateFeatureTransform = scaleTransformCoordinates(
      candidate,
      featureScale,
    );
    const candidateInliers = matches.filter(
      (match) =>
        errorFor(candidateFeatureTransform, match) <= options.inlierThreshold,
    );
    const candidateMedian = median(
      candidateInliers.map((match) =>
        errorFor(candidateFeatureTransform, match),
      ),
    );
    const candidateCoverage = Math.min(
      1,
      convexHullArea(candidateInliers) / coverageArea,
    );
    const candidateStructural = scoreFeatureStructure(
      candidateFeatureTransform,
    );
    const candidateScales = transformScales(candidate);
    const candidateAnisotropy = Math.abs(
      candidateScales.scaleX / candidateScales.scaleY - 1,
    );
    anisotropicScoreGain =
      anisotropicRefinement.scoreAfter - similarityFineScore;
    anisotropicCandidateMedianError = candidateMedian;
    anisotropicCandidateInliers = candidateInliers.length;

    const withinTransformLimits =
      Math.abs(candidateScales.scaleX - 1) <= options.maxScaleChange &&
      Math.abs(candidateScales.scaleY - 1) <= options.maxScaleChange &&
      candidateAnisotropy <= options.maxAnisotropy;
    const preservesFeatureConsensus =
      candidateInliers.length >=
        Math.max(
          options.minLocalAnchorInliers,
          similarityInliers.length * 0.8,
        ) &&
      candidateMedian <=
        similarityMedian + Math.max(0.15, similarityMedian * 0.12) &&
      candidateCoverage >= similarityCoverage * 0.75;
    const preservesGlobalStructure =
      candidateStructural.score >= similarityFinalStructure.score - 0.005;
    // A strongly supported feature fit may be fractionally flatter in the
    // pixel objective; otherwise the extra scale degree of freedom must earn
    // a measurable subpixel structural improvement.
    const earnsExtraDegreeOfFreedom = useFeatureAnisotropicSeed
      ? anisotropicScoreGain >= -0.0005
      : anisotropicScoreGain >= 0.0001;

    if (!withinTransformLimits) {
      anisotropicRejectionReason = "anisotropic transform exceeds limits";
    } else if (!preservesFeatureConsensus) {
      anisotropicRejectionReason = "anisotropic feature consensus weakened";
    } else if (!preservesGlobalStructure) {
      anisotropicRejectionReason = "anisotropic global structure weakened";
    } else if (!earnsExtraDegreeOfFreedom) {
      anisotropicRejectionReason = "anisotropic score gain too small";
    } else {
      transform = candidate;
      inliers = candidateInliers;
      medianError = candidateMedian;
      coverage = candidateCoverage;
      structural = candidateStructural;
      anisotropicAccepted = true;
      refinementAccepted = true;
      anisotropicRejectionReason = undefined;
    }
  }
  const { scaleX, scaleY } = transformScales(transform);
  const scale = Math.sqrt(scaleX * scaleY);
  const anisotropy = Math.abs(scaleX / scaleY - 1);
  const rotationDegrees =
    (Math.atan2(transform.b, transform.a) * 180) / Math.PI;
  const localAnchors = evaluateLocalAnchors(
    reference,
    moving,
    scaleTransformCoordinates(transform, featureScale),
    inliers,
    options,
    validMaskStats ? { width: anisoWidth, height: anisoHeight } : null,
  );
  const photometric =
    options.computePhotometric !== false
      ? fitPhotometricModel(
          referenceFrame,
          movingFrame,
          transform,
          options.photometricScope,
        )
      : null;
  const inlierRatio = inliers.length / matches.length;
  const confidence = Math.max(
    0,
    Math.min(
      1,
      0.28 * Math.min(1, inliers.length / 35) +
        0.22 * Math.min(1, inlierRatio / 0.55) +
        0.22 * Math.min(1, coverage / 0.3) +
        0.14 * Math.max(0, 1 - medianError / options.inlierThreshold) +
        0.14 * structural.score,
    ),
  );
  const globalSuccess =
    inliers.length >= options.minInliers &&
    coverage >= options.minCoverage &&
    medianError <= options.inlierThreshold &&
    structural.score >= 0.28 &&
    confidence >= 0.48;
  const localAnchorConfidence = Math.max(
    0,
    Math.min(
      1,
      0.28 *
        Math.min(
          1,
          inliers.length / Math.max(10, options.minLocalAnchorInliers),
        ) +
        0.12 * Math.min(1, inlierRatio / 0.45) +
        0.2 * Math.min(1, localAnchors.cells / 5) +
        0.2 * Math.min(1, localAnchors.spread / 0.35) +
        0.2 * Math.max(0, localAnchors.structuralScore),
    ),
  );
  const localAnchorSuccess =
    !globalSuccess &&
    inliers.length >= options.minLocalAnchorInliers &&
    inlierRatio >= 0.1 &&
    localAnchors.cells >= 3 &&
    localAnchors.spread >= 0.18 &&
    medianError <= Math.min(2.5, options.inlierThreshold) &&
    localAnchors.structuralScore >= 0.7 &&
    localAnchorConfidence >= 0.55;
  const qualityAccepted = globalSuccess || localAnchorSuccess;
  const forcedSuccess = options.forceApplyResult && !qualityAccepted;
  const success = qualityAccepted || forcedSuccess;
  const finalConfidence = globalSuccess
    ? confidence
    : localAnchorSuccess
      ? localAnchorConfidence
      : Math.max(confidence, localAnchorConfidence);
  const nearIdentity =
    Math.abs(scale - 1) < 0.008 && Math.abs(rotationDegrees) < 0.35;
  return {
    success,
    model: success
      ? anisotropicAccepted
        ? "anisotropic"
        : nearIdentity
          ? "translation"
          : "similarity"
      : "identity",
    transform: success ? transform : { ...IDENTITY },
    confidence: success ? finalConfidence : 0,
    photometric,
    diagnostics: {
      referenceKeypoints: referencePoints.length,
      movingKeypoints: movingPoints.length,
      matches: matches.length,
      inliers: inliers.length,
      inlierRatio,
      coverage,
      medianError,
      structuralScore: structural.score,
      changedFraction: structural.changedFraction,
      scale,
      scaleX,
      scaleY,
      anisotropy,
      anisotropicAccepted,
      anisotropicScoreGain,
      anisotropicCandidateMedianError,
      anisotropicCandidateInliers,
      anisotropicRejectionReason,
      rotationDegrees,
      translationX: transform.tx,
      translationY: transform.ty,
      elapsedMs: Date.now() - startedAt,
      refinementScoreBefore: anisotropicAccepted
        ? anisotropicRefinement?.scoreBefore
        : refinements.similarity.scoreBefore,
      refinementScoreAfter: anisotropicAccepted
        ? anisotropicRefinement?.scoreAfter
        : similarityFineScore,
      refinementIterations: anisotropicAccepted
        ? anisotropicRefinement?.iterations
        : refinements.similarity.iterations,
      refinementAccepted,
      refinementConverged: anisotropicAccepted
        ? anisotropicRefinement?.converged
        : refinements.similarity.converged,
      featureFrameWidth: reference.width,
      featureFrameHeight: reference.height,
      refinementFrameWidth: referenceFrame.width,
      refinementFrameHeight: referenceFrame.height,
      colorGains: photometric?.gains,
      colorBiases: photometric?.biases,
      brightnessGain: photometric?.brightnessGain,
      brightnessBias: photometric?.brightnessBias,
      saturationScale: photometric?.saturationScale,
      colorRmse: photometric?.rmse,
      photometricOutlierFraction: photometric?.outlierFraction,
      photometricKind: photometric?.kind,
      photometricAccepted: photometric?.accepted,
      photometricRejectionReason: photometric?.rejectionReason,
      photometricBaselineRmse: photometric?.baselineRmse,
      photometricImprovement: photometric?.validationImprovement,
      photometricExcludedFraction: photometric?.excludedFraction,
      photometricValidationSamples: photometric?.validationSamples,
      acceptanceMode: globalSuccess
        ? "global"
        : localAnchorSuccess
          ? "local-anchors"
          : forcedSuccess
            ? "forced"
            : undefined,
      forced: forcedSuccess,
      anchorCells: localAnchors.cells,
      anchorSpread: localAnchors.spread,
      anchorStructuralScore: localAnchors.structuralScore,
      reason: forcedSuccess
        ? "forced despite quality thresholds"
        : success
          ? undefined
          : "quality thresholds not met",
    },
  };
}
