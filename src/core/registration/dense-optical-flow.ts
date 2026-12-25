import { normalizedLuminance } from "./normalized-luminance";
import {
  buildStructuralImage,
  localDeformationStructuralScore,
  sampleLocalDeformation,
  type LocalDeformationResult,
  type StructuralImage,
} from "./local-deformation";
import type { PhotometricModel } from "./photometric";
import {
  compilePhotometricTransform,
  type CompiledPhotometricTransform,
} from "./photometric-curves";
import {
  SPATIAL_BILATERAL_INV_SIGMA_SQ,
  SPATIAL_CHROMA_LUMA_SCALE,
  SPATIAL_CHROMA_MIN_LIMIT,
  SPATIAL_DARK_ATTEN_INV_SPAN,
  SPATIAL_DARK_ATTEN_MIN,
  SPATIAL_DARK_ATTEN_OFFSET,
  applySpatialFieldToPixels,
  type SpatialColorField,
} from "./spatial-harmonization";
import type { RegistrationFrame } from "./types";

export interface DenseOpticalFlowField {
  gridWidth: number;
  gridHeight: number;
  /** Analysis-frame pixel dimensions that displacement values are measured in. */
  frameWidth: number;
  frameHeight: number;
  /** Row-major [dx, dy] displacement per grid cell in analysis-frame pixels.
   * To align moving -> reference, output(x, y) samples moving(x - dx, y - dy). */
  displacements: Float32Array;
  accepted: boolean;
  rejectionReason?: string;
  acceptedAnchors: number;
  anchoredFraction: number;
  anchoredSides: number;
  maxDisplacement: number;
  minJacobianDet: number;
  scoreBefore: number;
  scoreAfter: number;
  heldOutErrorBefore: number;
  heldOutErrorAfter: number;
}

interface FlowAnchor {
  gx: number;
  gy: number;
  nx: number;
  ny: number;
  dx: number;
  dy: number;
  score: number;
  weight: number;
  validation: boolean;
  accepted: boolean;
}

const MIN_ANCHORS = 12;
const MIN_ANCHORED_FRACTION = 0.2;
const MIN_ANCHORED_SIDES = 2;
const MIN_PEAK_DISPLACEMENT = 0.35;
const MAX_FRAME_DISPLACEMENT = 8;
const MIN_JACOBIAN_DET = 0.55;
const MIN_STRUCTURAL_GAIN = 0.002;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function smoothGray(
  gray: Float32Array,
  width: number,
  height: number,
  validMask?: Uint8Array,
): Float32Array {
  if (width < 6 || height < 6) return gray;
  const out = new Float32Array(width * height);
  // 3-row horizontal scratch ring buffer avoids allocating a second full-frame Float32Array.
  const ring = [
    new Float32Array(width),
    new Float32Array(width),
    new Float32Array(width),
  ];
  const fillHorizRow = (srcY: number, dst: Float32Array) => {
    const row = srcY * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (validMask && !validMask[idx]) {
        dst[x] = 0;
        continue;
      }
      const l = x > 0 ? idx - 1 : idx;
      const r = x + 1 < width ? idx + 1 : idx;
      const wl = !validMask || validMask[l] ? 1 : 0;
      const wr = !validMask || validMask[r] ? 1 : 0;
      dst[x] = (gray[l] * wl + gray[idx] * 2 + gray[r] * wr) / (wl + 2 + wr);
    }
  };

  fillHorizRow(0, ring[0]);
  fillHorizRow(Math.min(1, height - 1), ring[1]);
  for (let y = 0; y < height; y++) {
    const yUp = y > 0 ? y - 1 : 0;
    const yDn = y + 1 < height ? y + 1 : height - 1;
    if (y > 0 && y + 1 < height) {
      fillHorizRow(y + 1, ring[(y + 1) % 3]);
    }
    const upBuf = ring[yUp % 3];
    const midBuf = ring[y % 3];
    const dnBuf = ring[yDn % 3];
    const row = y * width;
    const rowUp = yUp * width;
    const rowDn = yDn * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (validMask && !validMask[idx]) continue;
      const wu = !validMask || validMask[rowUp + x] ? 1 : 0;
      const wd = !validMask || validMask[rowDn + x] ? 1 : 0;
      out[idx] = (upBuf[x] * wu + midBuf[x] * 2 + dnBuf[x] * wd) / (wu + 2 + wd);
    }
  }
  return out;
}

/** Bilinearly sample displacement [dx, dy] (in analysis-frame pixels) at
 * normalized coordinates (nx, ny) in [0, 1]^2. */
export function sampleOpticalFlowDisplacement(
  field: Pick<DenseOpticalFlowField, "gridWidth" | "gridHeight" | "displacements">,
  nx: number,
  ny: number,
): [number, number] {
  const gx = clamp(nx * (field.gridWidth - 1), 0, field.gridWidth - 1);
  const gy = clamp(ny * (field.gridHeight - 1), 0, field.gridHeight - 1);
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(field.gridWidth - 1, x0 + 1);
  const y1 = Math.min(field.gridHeight - 1, y0 + 1);
  const fx = gx - x0;
  const fy = gy - y0;
  const d = field.displacements;
  const i00 = (y0 * field.gridWidth + x0) * 2;
  const i10 = (y0 * field.gridWidth + x1) * 2;
  const i01 = (y1 * field.gridWidth + x0) * 2;
  const i11 = (y1 * field.gridWidth + x1) * 2;
  const dx =
    (d[i00] * (1 - fx) + d[i10] * fx) * (1 - fy) +
    (d[i01] * (1 - fx) + d[i11] * fx) * fy;
  const dy =
    (d[i00 + 1] * (1 - fx) + d[i10 + 1] * fx) * (1 - fy) +
    (d[i01 + 1] * (1 - fx) + d[i11 + 1] * fx) * fy;
  return [dx, dy];
}

/** Compute minimum discrete Jacobian determinant across the displacement grid
 * to mathematically guarantee no folding or tearing (diffeomorphism). */
function computeMinJacobianDet(
  displacements: Float32Array,
  gridWidth: number,
  gridHeight: number,
  frameWidth: number,
  frameHeight: number,
): number {
  const cellW = frameWidth / Math.max(1, gridWidth - 1);
  const cellH = frameHeight / Math.max(1, gridHeight - 1);
  let minDet = Infinity;
  for (let y = 0; y < gridHeight - 1; y++) {
    for (let x = 0; x < gridWidth - 1; x++) {
      const i00 = (y * gridWidth + x) * 2;
      const i10 = (y * gridWidth + x + 1) * 2;
      const i01 = ((y + 1) * gridWidth + x) * 2;
      const i11 = ((y + 1) * gridWidth + x + 1) * 2;
      // Warp samples moving(x - dx, y - dy), so Jacobian of inverse map is I - d(disp)/d(x,y).
      const duxDx =
        ((displacements[i10] - displacements[i00]) +
          (displacements[i11] - displacements[i01])) *
        (0.5 / cellW);
      const duxDy =
        ((displacements[i01] - displacements[i00]) +
          (displacements[i11] - displacements[i10])) *
        (0.5 / cellH);
      const duyDx =
        ((displacements[i10 + 1] - displacements[i00 + 1]) +
          (displacements[i11 + 1] - displacements[i01 + 1])) *
        (0.5 / cellW);
      const duyDy =
        ((displacements[i01 + 1] - displacements[i00 + 1]) +
          (displacements[i11 + 1] - displacements[i10 + 1])) *
        (0.5 / cellH);
      const det = (1 - duxDx) * (1 - duyDy) - duxDy * duyDx;
      if (det < minDet) minDet = det;
    }
  }
  return Number.isFinite(minDet) ? minDet : 1;
}

function warpFrameForValidation(
  moving: RegistrationFrame,
  field: Pick<
    DenseOpticalFlowField,
    "gridWidth" | "gridHeight" | "frameWidth" | "frameHeight" | "displacements"
  >,
): RegistrationFrame {
  const { width, height, components, data, validMask } = moving;
  const out = new Uint8Array(data.length);
  const outMask = validMask ? new Uint8Array(validMask.length) : undefined;
  const gw = field.gridWidth;
  const gh = field.gridHeight;
  const maxGx = gw - 1;
  const maxGy = gh - 1;
  const disp = field.displacements;
  const invW = 1 / width;
  const invH = 1 / height;
  const maxX = width - 1;
  const maxY = height - 1;
  const maxClampX = width - 1.001;
  const maxClampY = height - 1.001;

  const x0Off = new Int32Array(width);
  const x1Off = new Int32Array(width);
  const fxArr = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    let gx = ((x + 0.5) * invW) * maxGx;
    if (gx < 0) gx = 0;
    else if (gx > maxGx) gx = maxGx;
    const gx0 = gx | 0;
    const gx1 = gx0 < maxGx ? gx0 + 1 : maxGx;
    x0Off[x] = gx0 * 2;
    x1Off[x] = gx1 * 2;
    fxArr[x] = gx - gx0;
  }
  const rowDisp = new Float32Array(gw * 2);

  for (let y = 0; y < height; y++) {
    let gy = ((y + 0.5) * invH) * maxGy;
    if (gy < 0) gy = 0;
    else if (gy > maxGy) gy = maxGy;
    const gy0 = gy | 0;
    const gy1 = gy0 < maxGy ? gy0 + 1 : maxGy;
    const fyG = gy - gy0;
    const invFyG = 1 - fyG;
    const r0Base = gy0 * gw * 2;
    const r1Base = gy1 * gw * 2;
    for (let i = 0; i < gw * 2; i++) {
      rowDisp[i] = disp[r0Base + i] * invFyG + disp[r1Base + i] * fyG;
    }

    const rowIdx = y * width;
    for (let x = 0; x < width; x++) {
      const o0 = x0Off[x];
      const o1 = x1Off[x];
      const fxG = fxArr[x];
      const invFxG = 1 - fxG;
      const dx = rowDisp[o0] * invFxG + rowDisp[o1] * fxG;
      const dy = rowDisp[o0 + 1] * invFxG + rowDisp[o1 + 1] * fxG;

      let sx = x - dx;
      if (sx < 0) sx = 0;
      else if (sx > maxClampX) sx = maxClampX;
      let sy = y - dy;
      if (sy < 0) sy = 0;
      else if (sy > maxClampY) sy = maxClampY;

      const x0 = sx | 0;
      const y0 = sy | 0;
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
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
      const p00 = y0 * width + x0;
      const p10 = y0 * width + x1;
      const p01 = y1 * width + x0;
      const p11 = y1 * width + x1;
      const o00 = p00 * components;
      const o10 = p10 * components;
      const o01 = p01 * components;
      const o11 = p11 * components;
      for (let c = 0; c < components; c++) {
        out[dstOff + c] = Math.round(
          data[o00 + c] * w00 +
            data[o10 + c] * w10 +
            data[o01 + c] * w01 +
            data[o11 + c] * w11,
        );
      }
      if (outMask && validMask) {
        outMask[idx] =
          validMask[p00] && validMask[p10] && validMask[p01] && validMask[p11]
            ? 255
            : 0;
      }
    }
  }
  return { width, height, components, data: out, validMask: outMask };
}

export interface DenseOpticalFlowOptions {
  /** Precomputed structural image of the reference frame (avoids recomputing Sobel). */
  referenceStructural?: StructuralImage;
  /** Precomputed structural image of the moving frame (avoids recomputing Sobel). */
  movingStructural?: StructuralImage;
  /** Precomputed baseline structural score between reference and moving. */
  currentScore?: number;
}

/** Estimate a smooth, guaranteed-diffeomorphic dense harmonic optical-flow field
 * on unchanged regions after global alignment + 4x4 Bezier warp. Only activates
 * when genuine mid-frequency local distortion remains (>= 0.35px) and passes
 * held-out anchor + full-frame structural verification. */
export function estimateDenseOpticalFlow(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  options?: DenseOpticalFlowOptions,
): DenseOpticalFlowField | null {
  if (
    reference.width !== moving.width ||
    reference.height !== moving.height ||
    reference.width < 96 ||
    reference.height < 96
  ) {
    return null;
  }

  const { width, height } = reference;
  let refGray: Float32Array;
  let movGray: Float32Array;
  try {
    refGray = smoothGray(
      normalizedLuminance(reference),
      width,
      height,
      reference.validMask,
    );
    movGray = smoothGray(
      normalizedLuminance(moving),
      width,
      height,
      moving.validMask,
    );
  } catch {
    return null;
  }

  const aspect = width / height;
  const anchorCols = clamp(Math.round(width >= height ? 14 : 14 * aspect), 8, 14);
  const anchorRows = clamp(Math.round(height >= width ? 14 : 14 / aspect), 8, 14);
  const minEdge = Math.min(width, height);
  const patchRadius = clamp(Math.round(minEdge / 22), 9, 20);
  const searchRadius = clamp(Math.round(minEdge / 140), 3, 5);
  const marginX = Math.min(patchRadius + searchRadius + 2, width * 0.1);
  const marginY = Math.min(patchRadius + searchRadius + 2, height * 0.1);

  const stride = patchRadius >= 14 ? 2 : 1;
  const refMask = reference.validMask;
  const movMask = moving.validMask;
  const hasMasks = Boolean(refMask || movMask);
  const cacheSpan = searchRadius * 2 + 3; // accommodates parabolic +/-1 outside searchRadius
  const cacheOffset = searchRadius + 1;
  const znccCache = new Float64Array(cacheSpan * cacheSpan);

  const evalPatchZncc = (
    cx: number,
    cy: number,
    dx: number,
    dy: number,
  ): { zncc: number; validRatio: number } => {
    let sumR = 0;
    let sumM = 0;
    let sumRR = 0;
    let sumMM = 0;
    let sumRM = 0;
    let count = 0;
    let total = 0;
    if (!hasMasks) {
      for (let oy = -patchRadius; oy <= patchRadius; oy += stride) {
        const ry = cy + oy;
        const my = ry - dy;
        if (ry < 0 || ry >= height || my < 0 || my >= height) continue;
        const rRow = ry * width;
        const mRow = my * width;
        for (let ox = -patchRadius; ox <= patchRadius; ox += stride) {
          const rx = cx + ox;
          const mx = rx - dx;
          if (rx < 0 || rx >= width || mx < 0 || mx >= width) continue;
          const rv = refGray[rRow + rx];
          const mv = movGray[mRow + mx];
          sumR += rv;
          sumM += mv;
          sumRR += rv * rv;
          sumMM += mv * mv;
          sumRM += rv * mv;
          count++;
        }
      }
      total = count;
    } else {
      for (let oy = -patchRadius; oy <= patchRadius; oy += stride) {
        const ry = cy + oy;
        const my = ry - dy;
        if (ry < 0 || ry >= height || my < 0 || my >= height) continue;
        const rRow = ry * width;
        const mRow = my * width;
        for (let ox = -patchRadius; ox <= patchRadius; ox += stride) {
          const rx = cx + ox;
          const mx = rx - dx;
          if (rx < 0 || rx >= width || mx < 0 || mx >= width) continue;
          total++;
          const rIdx = rRow + rx;
          const mIdx = mRow + mx;
          if ((refMask && !refMask[rIdx]) || (movMask && !movMask[mIdx])) {
            continue;
          }
          const rv = refGray[rIdx];
          const mv = movGray[mIdx];
          sumR += rv;
          sumM += mv;
          sumRR += rv * rv;
          sumMM += mv * mv;
          sumRM += rv * mv;
          count++;
        }
      }
    }
    const validRatio = total > 0 ? count / total : 0;
    if (count < 36 || validRatio < 0.55) return { zncc: -1, validRatio };
    const varR = sumRR - (sumR * sumR) / count;
    const varM = sumMM - (sumM * sumM) / count;
    if (varR < count * 0.002 || varM < count * 0.002) {
      return { zncc: -1, validRatio };
    }
    const cov = sumRM - (sumR * sumM) / count;
    return { zncc: cov / Math.sqrt(varR * varM), validRatio };
  };

  const anchors: FlowAnchor[] = [];
  for (let row = 0; row < anchorRows; row++) {
    const cy = Math.round(
      marginY + (row / (anchorRows - 1)) * (height - 1 - marginY * 2),
    );
    const ny = (cy + 0.5) / height;
    for (let col = 0; col < anchorCols; col++) {
      const cx = Math.round(
        marginX + (col / (anchorCols - 1)) * (width - 1 - marginX * 2),
      );
      const nx = (cx + 0.5) / width;

      const zero = evalPatchZncc(cx, cy, 0, 0);
      let bestScore = zero.zncc;
      let bestDx = 0;
      let bestDy = 0;

      // For unmasked anchors where zero-shift patch itself has insufficient
      // reference texture variance, skip the entire search cleanly.
      let refHasTexture = true;
      if (!hasMasks && zero.zncc === -1 && zero.validRatio >= 0.55) {
        let sumR = 0;
        let sumRR = 0;
        let cnt = 0;
        for (let oy = -patchRadius; oy <= patchRadius; oy += stride) {
          const ry = cy + oy;
          if (ry < 0 || ry >= height) continue;
          const rRow = ry * width;
          for (let ox = -patchRadius; ox <= patchRadius; ox += stride) {
            const rx = cx + ox;
            if (rx < 0 || rx >= width) continue;
            const rv = refGray[rRow + rx];
            sumR += rv;
            sumRR += rv * rv;
            cnt++;
          }
        }
        if (cnt < 36 || sumRR - (sumR * sumR) / cnt < cnt * 0.002) {
          refHasTexture = false;
        }
      }

      znccCache.fill(Number.NaN);
      znccCache[cacheOffset * cacheSpan + cacheOffset] = zero.zncc;
      const evalCached = (dx: number, dy: number): number => {
        const ci = (dy + cacheOffset) * cacheSpan + (dx + cacheOffset);
        const hit = znccCache[ci];
        if (!Number.isNaN(hit)) return hit;
        const val = evalPatchZncc(cx, cy, dx, dy).zncc;
        znccCache[ci] = val;
        return val;
      };

      if (zero.validRatio >= 0.55 && refHasTexture) {
        // Coarse 2px scan -> fine 1px scan -> sub-pixel parabolic peak.
        for (let dy = -searchRadius; dy <= searchRadius; dy += 2) {
          for (let dx = -searchRadius; dx <= searchRadius; dx += 2) {
            if (dx === 0 && dy === 0) continue;
            const score = evalCached(dx, dy);
            if (score > bestScore) {
              bestScore = score;
              bestDx = dx;
              bestDy = dy;
            }
          }
        }
        const cDx = bestDx;
        const cDy = bestDy;
        for (let dy = cDy - 1; dy <= cDy + 1; dy++) {
          for (let dx = cDx - 1; dx <= cDx + 1; dx++) {
            if (Math.abs(dx) > searchRadius || Math.abs(dy) > searchRadius)
              continue;
            const score = evalCached(dx, dy);
            if (score > bestScore) {
              bestScore = score;
              bestDx = dx;
              bestDy = dy;
            }
          }
        }
      }

      let subDx = bestDx;
      let subDy = bestDy;
      if (bestScore >= 0.76) {
        const sL = evalCached(bestDx - 1, bestDy);
        const sR = evalCached(bestDx + 1, bestDy);
        const sU = evalCached(bestDx, bestDy - 1);
        const sD = evalCached(bestDx, bestDy + 1);
        const denX = sL - 2 * bestScore + sR;
        const denY = sU - 2 * bestScore + sD;
        if (sL > 0 && sR > 0 && denX < -1e-6) {
          subDx += clamp((0.5 * (sL - sR)) / denX, -0.5, 0.5);
        }
        if (sU > 0 && sD > 0 && denY < -1e-6) {
          subDy += clamp((0.5 * (sU - sD)) / denY, -0.5, 0.5);
        }
      }

      const isBorder =
        row <= 1 || row >= anchorRows - 2 || col <= 1 || col >= anchorCols - 2;
      const hash = ((col * 73856093) ^ (row * 19349663)) >>> 0;
      const accepted =
        bestScore >= 0.76 &&
        Math.hypot(subDx, subDy) <= searchRadius + 0.5 &&
        (bestScore >= zero.zncc + 0.002 || zero.zncc >= 0.86);

      anchors.push({
        gx: col,
        gy: row,
        nx,
        ny,
        dx: accepted ? subDx : 0,
        dy: accepted ? subDy : 0,
        score: bestScore,
        weight: isBorder ? 1.8 : 1.0,
        validation: (hash & 3) === 0,
        accepted,
      });
    }
  }

  // Local-neighborhood median outlier rejection so edited-object boundary slips vanish.
  for (const anchor of anchors) {
    if (!anchor.accepted) continue;
    const neighborDx: number[] = [];
    const neighborDy: number[] = [];
    for (const other of anchors) {
      if (!other.accepted || other === anchor) continue;
      if (Math.abs(other.gx - anchor.gx) <= 2 && Math.abs(other.gy - anchor.gy) <= 2) {
        neighborDx.push(other.dx);
        neighborDy.push(other.dy);
      }
    }
    if (neighborDx.length < 3) continue;
    const medX = median(neighborDx);
    const medY = median(neighborDy);
    const diffs = neighborDx.map((dx, i) => Math.hypot(dx - medX, neighborDy[i] - medY));
    const limit = Math.max(1.8, median(diffs) * 3.0);
    if (Math.hypot(anchor.dx - medX, anchor.dy - medY) > limit) {
      anchor.accepted = false;
    }
  }

  const acceptedList = anchors.filter((a) => a.accepted);
  const anchoredFraction = acceptedList.length / anchors.length;

  const sideCoverage = (predicate: (a: FlowAnchor) => boolean): number => {
    let total = 0;
    let hit = 0;
    for (const a of anchors) {
      if (!predicate(a)) continue;
      total++;
      if (a.accepted) hit++;
    }
    return total ? hit / total : 0;
  };
  const anchoredSides = [
    sideCoverage((a) => a.gy <= 1),
    sideCoverage((a) => a.gy >= anchorRows - 2),
    sideCoverage((a) => a.gx <= 1),
    sideCoverage((a) => a.gx >= anchorCols - 2),
  ].filter((ratio) => ratio >= 0.25).length;

  const gridWidth = clamp(Math.round(width >= height ? 20 : 20 * aspect), 10, 20);
  const gridHeight = clamp(Math.round(height >= width ? 20 : 20 / aspect), 10, 20);
  const cellCount = gridWidth * gridHeight;
  const target = new Float32Array(cellCount * 2);
  const cellWeight = new Float32Array(cellCount);

  for (const a of acceptedList) {
    if (a.validation) continue;
    const cx = clamp(Math.round(a.nx * (gridWidth - 1)), 0, gridWidth - 1);
    const cy = clamp(Math.round(a.ny * (gridHeight - 1)), 0, gridHeight - 1);
    const idx = cy * gridWidth + cx;
    target[idx * 2] += a.dx * a.weight;
    target[idx * 2 + 1] += a.dy * a.weight;
    cellWeight[idx] += a.weight;
  }
  for (let i = 0; i < cellCount; i++) {
    if (cellWeight[i] > 0) {
      target[i * 2] /= cellWeight[i];
      target[i * 2 + 1] /= cellWeight[i];
    }
  }

  // Solve screened harmonic PDE: smooth across edited holes (W = 0), locked on anchors.
  const displacements = new Float32Array(target);
  const lambdaLap = 2.2;
  const lambdaZero = 0.02;
  const omega = 1.5;

  for (let iter = 0; iter < 90; iter++) {
    for (let cy = 0; cy < gridHeight; cy++) {
      for (let cx = 0; cx < gridWidth; cx++) {
        const idx = cy * gridWidth + cx;
        const w = cellWeight[idx];
        let neighbors = 0;
        let sumX = 0;
        let sumY = 0;
        if (cx > 0) {
          const n = (idx - 1) * 2;
          sumX += displacements[n];
          sumY += displacements[n + 1];
          neighbors++;
        }
        if (cx + 1 < gridWidth) {
          const n = (idx + 1) * 2;
          sumX += displacements[n];
          sumY += displacements[n + 1];
          neighbors++;
        }
        if (cy > 0) {
          const n = (idx - gridWidth) * 2;
          sumX += displacements[n];
          sumY += displacements[n + 1];
          neighbors++;
        }
        if (cy + 1 < gridHeight) {
          const n = (idx + gridWidth) * 2;
          sumX += displacements[n];
          sumY += displacements[n + 1];
          neighbors++;
        }
        const denom = w + lambdaLap * neighbors + lambdaZero;
        const o = idx * 2;
        const gsX = (w * target[o] + lambdaLap * sumX) / denom;
        const gsY = (w * target[o + 1] + lambdaLap * sumY) / denom;
        displacements[o] = clamp(
          displacements[o] + omega * (gsX - displacements[o]),
          -MAX_FRAME_DISPLACEMENT,
          MAX_FRAME_DISPLACEMENT,
        );
        displacements[o + 1] = clamp(
          displacements[o + 1] + omega * (gsY - displacements[o + 1]),
          -MAX_FRAME_DISPLACEMENT,
          MAX_FRAME_DISPLACEMENT,
        );
      }
    }
  }

  // Guarantee strict diffeomorphism (no folding/tearing): damp uniformly if det(J) dips.
  let minJacobianDet = computeMinJacobianDet(
    displacements,
    gridWidth,
    gridHeight,
    width,
    height,
  );
  if (minJacobianDet < MIN_JACOBIAN_DET) {
    for (let dampStep = 0; dampStep < 6 && minJacobianDet < MIN_JACOBIAN_DET; dampStep++) {
      for (let i = 0; i < displacements.length; i++) displacements[i] *= 0.7;
      minJacobianDet = computeMinJacobianDet(
        displacements,
        gridWidth,
        gridHeight,
        width,
        height,
      );
    }
  }

  let maxDisplacement = 0;
  for (let i = 0; i < displacements.length; i += 2) {
    const mag = Math.hypot(displacements[i], displacements[i + 1]);
    if (mag > maxDisplacement) maxDisplacement = mag;
  }

  const fieldStub = {
    gridWidth,
    gridHeight,
    frameWidth: width,
    frameHeight: height,
    displacements,
  };

  // Held-out validation anchor error before vs after harmonic PDE.
  const heldOut = acceptedList.filter((a) => a.validation);
  let errBeforeSq = 0;
  let errAfterSq = 0;
  for (const a of heldOut) {
    errBeforeSq += a.dx * a.dx + a.dy * a.dy;
    const [px, py] = sampleOpticalFlowDisplacement(fieldStub, a.nx, a.ny);
    const ex = a.dx - px;
    const ey = a.dy - py;
    errAfterSq += ex * ex + ey * ey;
  }
  const heldOutErrorBefore = Math.sqrt(errBeforeSq / Math.max(1, heldOut.length));
  const heldOutErrorAfter = Math.sqrt(errAfterSq / Math.max(1, heldOut.length));

  let refStructural: StructuralImage | undefined =
    options?.referenceStructural &&
    options.referenceStructural.width === width &&
    options.referenceStructural.height === height
      ? options.referenceStructural
      : undefined;
  const movStructural: StructuralImage | undefined =
    options?.movingStructural &&
    options.movingStructural.width === width &&
    options.movingStructural.height === height
      ? options.movingStructural
      : undefined;
  const hasExternalScore =
    options?.currentScore !== undefined && Number.isFinite(options.currentScore);

  if (!refStructural) {
    try {
      refStructural = buildStructuralImage(reference);
    } catch {
      refStructural = undefined;
    }
  }
  const scoreBefore = hasExternalScore
    ? options!.currentScore!
    : localDeformationStructuralScore(
        reference,
        moving,
        refStructural || movStructural
          ? {
              ...(refStructural ? { referenceStructural: refStructural } : {}),
              ...(movStructural ? { movingStructural: movStructural } : {}),
            }
          : undefined,
      );
  let scoreAfter = scoreBefore;
  let rejectionReason: string | undefined;

  if (acceptedList.length < MIN_ANCHORS || anchoredFraction < MIN_ANCHORED_FRACTION) {
    rejectionReason = "insufficient optical-flow anchors";
  } else if (anchoredSides < MIN_ANCHORED_SIDES) {
    rejectionReason = "optical-flow anchors lack perimeter coverage";
  } else if (minJacobianDet < MIN_JACOBIAN_DET) {
    rejectionReason = "optical-flow field is not diffeomorphic";
  } else if (maxDisplacement < MIN_PEAK_DISPLACEMENT) {
    rejectionReason = "residual optical-flow drift is negligible";
  } else if (
    heldOut.length >= 4 &&
    heldOutErrorBefore >= 0.3 &&
    heldOutErrorAfter > heldOutErrorBefore * 0.82
  ) {
    rejectionReason = "held-out optical-flow validation did not improve enough";
  } else {
    const warped = warpFrameForValidation(moving, fieldStub);
    scoreAfter = localDeformationStructuralScore(
      reference,
      warped,
      refStructural ? { referenceStructural: refStructural } : undefined,
    );
    if (!Number.isFinite(scoreAfter) || scoreAfter - scoreBefore < MIN_STRUCTURAL_GAIN) {
      rejectionReason = "optical-flow structural gain is too small";
    }
  }

  return {
    ...fieldStub,
    accepted: !rejectionReason,
    rejectionReason,
    acceptedAnchors: acceptedList.length,
    anchoredFraction,
    anchoredSides,
    maxDisplacement,
    minJacobianDet,
    scoreBefore,
    scoreAfter,
    heldOutErrorBefore,
    heldOutErrorAfter,
  };
}

const MAX_SPATIAL_PRECOMP_STEP = 24;

function isAllAlpha255(src: Uint8Array): boolean {
  for (let i = 3; i < src.length; i += 4) {
    if (src[i] < 255) return false;
  }
  return true;
}

function sampleFloatLut(lut: Float32Array, value: number): number {
  if (value <= 0) return lut[0];
  if (value >= 255) return lut[255];
  const lo = value | 0;
  return lut[lo] + (lut[lo + 1] - lut[lo]) * (value - lo);
}

/** Shared single-pass Catmull-Rom optical-flow warp with optional fused
 * spatial harmonization G^-1(G(I) + delta) so callers avoid a second full-res
 * buffer allocation and intermediate 8-bit quantization. */
function runOpticalFlowPass(
  src: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4,
  field: DenseOpticalFlowField,
  spatialField: SpatialColorField | null,
  compiled: CompiledPhotometricTransform | null,
): Uint8Array {
  const out = new Uint8Array(src.length);
  const scaleX = width / Math.max(1, field.frameWidth);
  const scaleY = height / Math.max(1, field.frameHeight);
  const maxX = width - 1;
  const maxY = height - 1;
  const invW = 1 / width;
  const invH = 1 / height;
  const rowStride = width * channels;

  // Precompute 1D X grid tables for optical-flow displacement field.
  const fgw = field.gridWidth;
  const fgh = field.gridHeight;
  const fMaxGx = fgw - 1;
  const fMaxGy = fgh - 1;
  const disp = field.displacements;
  const fx0Off = new Int32Array(width);
  const fx1Off = new Int32Array(width);
  const ffxArr = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    let gx = ((x + 0.5) * invW) * fMaxGx;
    if (gx < 0) gx = 0;
    else if (gx > fMaxGx) gx = fMaxGx;
    const gx0 = gx | 0;
    const gx1 = gx0 < fMaxGx ? gx0 + 1 : fMaxGx;
    fx0Off[x] = gx0 * 2;
    fx1Off[x] = gx1 * 2;
    ffxArr[x] = gx - gx0;
  }
  const rowDisp = new Float32Array(fgw * 2);

  // Optional 1D X grid tables and row strip for fused spatial harmonization.
  const hasSpatial = Boolean(spatialField?.accepted);
  const sgw = spatialField ? spatialField.gridWidth : 0;
  const sgh = spatialField ? spatialField.gridHeight : 0;
  const sMaxGx = sgw - 1;
  const sMaxGy = sgh - 1;
  const sDeltas = spatialField ? spatialField.deltas : null;
  const sCellLuma = spatialField?.cellLuma ?? null;
  const sx0Idx = hasSpatial ? new Int32Array(width) : null;
  const sx1Idx = hasSpatial ? new Int32Array(width) : null;
  const sfxArr = hasSpatial ? new Float32Array(width) : null;
  const rowDeltas = hasSpatial && !sCellLuma ? new Float32Array(sgw * 3) : null;
  if (hasSpatial && sx0Idx && sx1Idx && sfxArr) {
    for (let x = 0; x < width; x++) {
      let gx = ((x + 0.5) * invW) * sgw - 0.5;
      if (gx < 0) gx = 0;
      else if (gx > sMaxGx) gx = sMaxGx;
      const gx0 = gx | 0;
      const gx1 = gx0 < sMaxGx ? gx0 + 1 : sMaxGx;
      sx0Idx[x] = gx0;
      sx1Idx[x] = gx1;
      sfxArr[x] = gx - gx0;
    }
  }
  let curSR0Cell = 0;
  let curSR1Cell = 0;
  let curSFy = 0;
  let curInvSFy = 1;

  const lut0 = compiled ? compiled.luts[0] : null;
  const lut1 = compiled ? compiled.luts[1] : null;
  const lut2 = compiled ? compiled.luts[2] : null;
  const invLut0 = compiled ? compiled.inverseLuts[0] : null;
  const invLut1 = compiled ? compiled.inverseLuts[1] : null;
  const invLut2 = compiled ? compiled.inverseLuts[2] : null;
  const colorMatrix = compiled ? compiled.colorMatrix : null;
  const inverseMatrix = compiled ? compiled.inverseMatrix : null;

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

  const opaqueFastPath = channels === 3 || isAllAlpha255(src);

  const writePixel = (
    dstOff: number,
    x: number,
    rIn: number,
    gIn: number,
    bIn: number,
    aOut: number,
  ) => {
    let r = rIn < 0 ? 0 : rIn > 255 ? 255 : rIn;
    let g = gIn < 0 ? 0 : gIn > 255 ? 255 : gIn;
    let b = bIn < 0 ? 0 : bIn > 255 ? 255 : bIn;

    if (hasSpatial && sx0Idx && sx1Idx && sfxArr && sDeltas) {
      const sx0 = sx0Idx[x];
      const sx1 = sx1Idx[x];
      const sfx = sfxArr[x];
      const invSfx = 1 - sfx;

      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      let darkAtten = (luma - SPATIAL_DARK_ATTEN_OFFSET) * SPATIAL_DARK_ATTEN_INV_SPAN;
      if (darkAtten < SPATIAL_DARK_ATTEN_MIN) darkAtten = SPATIAL_DARK_ATTEN_MIN;
      else if (darkAtten > 1) darkAtten = 1;

      let rawDr: number;
      let rawDg: number;
      let rawDb: number;
      if (sCellLuma) {
        const c00 = curSR0Cell + sx0;
        const c10 = curSR0Cell + sx1;
        const c01 = curSR1Cell + sx0;
        const c11 = curSR1Cell + sx1;
        const d00 = luma - sCellLuma[c00];
        const t00 = d00 * d00 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        const w00 = (invSfx * curInvSFy) / (1 + t00 * (1 + t00));
        const d10 = luma - sCellLuma[c10];
        const t10 = d10 * d10 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        const w10 = (sfx * curInvSFy) / (1 + t10 * (1 + t10));
        const d01 = luma - sCellLuma[c01];
        const t01 = d01 * d01 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        const w01 = (invSfx * curSFy) / (1 + t01 * (1 + t01));
        const d11 = luma - sCellLuma[c11];
        const t11 = d11 * d11 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        const w11 = (sfx * curSFy) / (1 + t11 * (1 + t11));
        const wSum = w00 + w10 + w01 + w11;
        const invW = wSum > 1e-8 ? 1 / wSum : 0;
        const i00 = c00 * 3;
        const i10 = c10 * 3;
        const i01 = c01 * 3;
        const i11 = c11 * 3;
        rawDr =
          (sDeltas[i00] * w00 +
            sDeltas[i10] * w10 +
            sDeltas[i01] * w01 +
            sDeltas[i11] * w11) *
          invW;
        rawDg =
          (sDeltas[i00 + 1] * w00 +
            sDeltas[i10 + 1] * w10 +
            sDeltas[i01 + 1] * w01 +
            sDeltas[i11 + 1] * w11) *
          invW;
        rawDb =
          (sDeltas[i00 + 2] * w00 +
            sDeltas[i10 + 2] * w10 +
            sDeltas[i01 + 2] * w01 +
            sDeltas[i11 + 2] * w11) *
          invW;
      } else {
        const so0 = sx0 * 3;
        const so1 = sx1 * 3;
        rawDr = rowDeltas![so0] * invSfx + rowDeltas![so1] * sfx;
        rawDg = rowDeltas![so0 + 1] * invSfx + rowDeltas![so1 + 1] * sfx;
        rawDb = rowDeltas![so0 + 2] * invSfx + rowDeltas![so1 + 2] * sfx;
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

      if (lut0 && lut1 && lut2 && invLut0 && invLut1 && invLut2) {
        let gr = sampleFloatLut(lut0, r);
        let gg = sampleFloatLut(lut1, g);
        let gb = sampleFloatLut(lut2, b);
        if (colorMatrix) {
          const cr = gr;
          const cg = gg;
          const cb = gb;
          const tr = m00 * cr + m01 * cg + m02 * cb + mo0;
          const tg = m10 * cr + m11 * cg + m12 * cb + mo1;
          const tb = m20 * cr + m21 * cg + m22 * cb + mo2;
          gr = tr < 0 ? 0 : tr > 255 ? 255 : tr;
          gg = tg < 0 ? 0 : tg > 255 ? 255 : tg;
          gb = tb < 0 ? 0 : tb > 255 ? 255 : tb;
        }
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
        const ir = sampleFloatLut(invLut0, mr);
        const ig = sampleFloatLut(invLut1, mg);
        const ib = sampleFloatLut(invLut2, mb);

        let stepR = ir - r;
        if (stepR < -MAX_SPATIAL_PRECOMP_STEP) stepR = -MAX_SPATIAL_PRECOMP_STEP;
        else if (stepR > MAX_SPATIAL_PRECOMP_STEP) stepR = MAX_SPATIAL_PRECOMP_STEP;
        let stepG = ig - g;
        if (stepG < -MAX_SPATIAL_PRECOMP_STEP) stepG = -MAX_SPATIAL_PRECOMP_STEP;
        else if (stepG > MAX_SPATIAL_PRECOMP_STEP) stepG = MAX_SPATIAL_PRECOMP_STEP;
        let stepB = ib - b;
        if (stepB < -MAX_SPATIAL_PRECOMP_STEP) stepB = -MAX_SPATIAL_PRECOMP_STEP;
        else if (stepB > MAX_SPATIAL_PRECOMP_STEP) stepB = MAX_SPATIAL_PRECOMP_STEP;

        r = r + stepR;
        g = g + stepG;
        b = b + stepB;
      } else {
        r += dr;
        g += dg;
        b += db;
      }
      if (r < 0) r = 0;
      else if (r > 255) r = 255;
      if (g < 0) g = 0;
      else if (g > 255) g = 255;
      if (b < 0) b = 0;
      else if (b > 255) b = 255;
    }

    out[dstOff] = Math.round(r);
    out[dstOff + 1] = Math.round(g);
    out[dstOff + 2] = Math.round(b);
    if (channels === 4) {
      out[dstOff + 3] = aOut;
    }
  };

  for (let y = 0; y < height; y++) {
    let fgy = ((y + 0.5) * invH) * fMaxGy;
    if (fgy < 0) fgy = 0;
    else if (fgy > fMaxGy) fgy = fMaxGy;
    const fgy0 = fgy | 0;
    const fgy1 = fgy0 < fMaxGy ? fgy0 + 1 : fMaxGy;
    const ffy = fgy - fgy0;
    const invFfy = 1 - ffy;
    const fRow0 = fgy0 * fgw * 2;
    const fRow1 = fgy1 * fgw * 2;
    for (let i = 0; i < fgw * 2; i++) {
      rowDisp[i] = disp[fRow0 + i] * invFfy + disp[fRow1 + i] * ffy;
    }

    if (hasSpatial && sDeltas) {
      let sgy = ((y + 0.5) * invH) * sgh - 0.5;
      if (sgy < 0) sgy = 0;
      else if (sgy > sMaxGy) sgy = sMaxGy;
      const sgy0 = sgy | 0;
      const sgy1 = sgy0 < sMaxGy ? sgy0 + 1 : sMaxGy;
      curSFy = sgy - sgy0;
      curInvSFy = 1 - curSFy;
      curSR0Cell = sgy0 * sgw;
      curSR1Cell = sgy1 * sgw;
      if (rowDeltas) {
        const sRow0 = curSR0Cell * 3;
        const sRow1 = curSR1Cell * 3;
        for (let i = 0; i < sgw * 3; i++) {
          rowDeltas[i] =
            sDeltas[sRow0 + i] * curInvSFy + sDeltas[sRow1 + i] * curSFy;
        }
      }
    }

    const dstRow = y * rowStride;
    for (let x = 0; x < width; x++) {
      const fo0 = fx0Off[x];
      const fo1 = fx1Off[x];
      const ffx = ffxArr[x];
      const invFfx = 1 - ffx;
      const fdx = rowDisp[fo0] * invFfx + rowDisp[fo1] * ffx;
      const fdy = rowDisp[fo0 + 1] * invFfx + rowDisp[fo1 + 1] * ffx;

      let sx = x - fdx * scaleX;
      if (sx < 0) sx = 0;
      else if (sx > maxX) sx = maxX;
      let sy = y - fdy * scaleY;
      if (sy < 0) sy = 0;
      else if (sy > maxY) sy = maxY;

      const ix = sx | 0;
      const iy = sy | 0;
      const tx = sx - ix;
      const ty = sy - iy;
      const tx2 = tx * tx;
      const tx3 = tx2 * tx;
      const wx0 = -0.5 * tx + tx2 - 0.5 * tx3;
      const wx1 = 1 - 2.5 * tx2 + 1.5 * tx3;
      const wx2 = 0.5 * tx + 2 * tx2 - 1.5 * tx3;
      const wx3 = -0.5 * tx2 + 0.5 * tx3;

      const ty2 = ty * ty;
      const ty3 = ty2 * ty;
      const wy0 = -0.5 * ty + ty2 - 0.5 * ty3;
      const wy1 = 1 - 2.5 * ty2 + 1.5 * ty3;
      const wy2 = 0.5 * ty + 2 * ty2 - 1.5 * ty3;
      const wy3 = -0.5 * ty2 + 0.5 * ty3;

      const c0 = (ix > 0 ? ix - 1 : 0) * channels;
      const c1 = ix * channels;
      const c2 = (ix < maxX ? ix + 1 : maxX) * channels;
      const c3 = (ix + 2 <= maxX ? ix + 2 : maxX) * channels;
      const r0 = (iy > 0 ? iy - 1 : 0) * rowStride;
      const r1 = iy * rowStride;
      const r2 = (iy < maxY ? iy + 1 : maxY) * rowStride;
      const r3 = (iy + 2 <= maxY ? iy + 2 : maxY) * rowStride;

      const dstOff = dstRow + x * channels;

      let useBicubic = opaqueFastPath;
      if (!useBicubic) {
        // Check 4x4 neighborhood alpha without allocating index arrays.
        useBicubic =
          src[r0 + c0 + 3] === 255 &&
          src[r0 + c1 + 3] === 255 &&
          src[r0 + c2 + 3] === 255 &&
          src[r0 + c3 + 3] === 255 &&
          src[r1 + c0 + 3] === 255 &&
          src[r1 + c1 + 3] === 255 &&
          src[r1 + c2 + 3] === 255 &&
          src[r1 + c3 + 3] === 255 &&
          src[r2 + c0 + 3] === 255 &&
          src[r2 + c1 + 3] === 255 &&
          src[r2 + c2 + 3] === 255 &&
          src[r2 + c3 + 3] === 255 &&
          src[r3 + c0 + 3] === 255 &&
          src[r3 + c1 + 3] === 255 &&
          src[r3 + c2 + 3] === 255 &&
          src[r3 + c3 + 3] === 255;
      }

      if (useBicubic) {
        const p00 = r0 + c0;
        const p01 = r0 + c1;
        const p02 = r0 + c2;
        const p03 = r0 + c3;
        const p10 = r1 + c0;
        const p11 = r1 + c1;
        const p12 = r1 + c2;
        const p13 = r1 + c3;
        const p20 = r2 + c0;
        const p21 = r2 + c1;
        const p22 = r2 + c2;
        const p23 = r2 + c3;
        const p30 = r3 + c0;
        const p31 = r3 + c1;
        const p32 = r3 + c2;
        const p33 = r3 + c3;

        const sumR =
          (src[p00] * wx0 + src[p01] * wx1 + src[p02] * wx2 + src[p03] * wx3) * wy0 +
          (src[p10] * wx0 + src[p11] * wx1 + src[p12] * wx2 + src[p13] * wx3) * wy1 +
          (src[p20] * wx0 + src[p21] * wx1 + src[p22] * wx2 + src[p23] * wx3) * wy2 +
          (src[p30] * wx0 + src[p31] * wx1 + src[p32] * wx2 + src[p33] * wx3) * wy3;
        const sumG =
          (src[p00 + 1] * wx0 + src[p01 + 1] * wx1 + src[p02 + 1] * wx2 + src[p03 + 1] * wx3) * wy0 +
          (src[p10 + 1] * wx0 + src[p11 + 1] * wx1 + src[p12 + 1] * wx2 + src[p13 + 1] * wx3) * wy1 +
          (src[p20 + 1] * wx0 + src[p21 + 1] * wx1 + src[p22 + 1] * wx2 + src[p23 + 1] * wx3) * wy2 +
          (src[p30 + 1] * wx0 + src[p31 + 1] * wx1 + src[p32 + 1] * wx2 + src[p33 + 1] * wx3) * wy3;
        const sumB =
          (src[p00 + 2] * wx0 + src[p01 + 2] * wx1 + src[p02 + 2] * wx2 + src[p03 + 2] * wx3) * wy0 +
          (src[p10 + 2] * wx0 + src[p11 + 2] * wx1 + src[p12 + 2] * wx2 + src[p13 + 2] * wx3) * wy1 +
          (src[p20 + 2] * wx0 + src[p21 + 2] * wx1 + src[p22 + 2] * wx2 + src[p23 + 2] * wx3) * wy2 +
          (src[p30 + 2] * wx0 + src[p31 + 2] * wx1 + src[p32 + 2] * wx2 + src[p33 + 2] * wx3) * wy3;

        writePixel(dstOff, x, sumR, sumG, sumB, 255);
      } else {
        const invTx = 1 - tx;
        const invTy = 1 - ty;
        const w00 = invTx * invTy;
        const w10 = tx * invTy;
        const w01 = invTx * ty;
        const w11 = tx * ty;
        const i00 = r1 + c1;
        const i10 = r1 + c2;
        const i01 = r2 + c1;
        const i11 = r2 + c2;
        const a00 = src[i00 + 3];
        const a10 = src[i10 + 3];
        const a01 = src[i01 + 3];
        const a11 = src[i11 + 3];
        const alphaSum = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
        if (alphaSum >= 0.5) {
          const invAlpha = 1 / alphaSum;
          const wa00 = a00 * w00;
          const wa10 = a10 * w10;
          const wa01 = a01 * w01;
          const wa11 = a11 * w11;
          const rVal =
            (src[i00] * wa00 +
              src[i10] * wa10 +
              src[i01] * wa01 +
              src[i11] * wa11) *
            invAlpha;
          const gVal =
            (src[i00 + 1] * wa00 +
              src[i10 + 1] * wa10 +
              src[i01 + 1] * wa01 +
              src[i11 + 1] * wa11) *
            invAlpha;
          const bVal =
            (src[i00 + 2] * wa00 +
              src[i10 + 2] * wa10 +
              src[i01 + 2] * wa01 +
              src[i11 + 2] * wa11) *
            invAlpha;
          const aOut =
            alphaSum >= 255 ? 255 : Math.round(alphaSum);
          writePixel(dstOff, x, rVal, gVal, bVal, aOut);
        } else {
          out[dstOff] = 0;
          out[dstOff + 1] = 0;
          out[dstOff + 2] = 0;
          out[dstOff + 3] = 0;
        }
      }
    }
  }
  return out;
}

/** Warp RGB or RGBA pixels by a validated DenseOpticalFlowField using crisp
 * Catmull-Rom bicubic interpolation to preserve full texture sharpness. */
export function warpPixelsByOpticalFlow(
  src: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4,
  field: DenseOpticalFlowField,
): Uint8Array {
  if (!field.accepted || width <= 0 || height <= 0) {
    return new Uint8Array(src);
  }
  return runOpticalFlowPass(src, width, height, channels, field, null, null);
}

/** Fused single-pass full-resolution operator that applies Catmull-Rom dense
 * optical-flow resampling followed directly by spatial harmonization
 * G^-1(G(I) + delta) without allocating an intermediate full-resolution pixel
 * buffer or incurring intermediate 8-bit quantization error. */
export function applyOpticalFlowAndSpatialHarmonization(
  src: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4,
  opticalFlow: DenseOpticalFlowField | null,
  spatialField: SpatialColorField | null,
  globalModel: PhotometricModel | null,
): Uint8Array {
  const hasFlow = Boolean(opticalFlow?.accepted);
  const hasSpatial = Boolean(spatialField?.accepted);
  if (width <= 0 || height <= 0 || (!hasFlow && !hasSpatial)) {
    return new Uint8Array(src);
  }
  if (hasFlow && !hasSpatial) {
    return warpPixelsByOpticalFlow(src, width, height, channels, opticalFlow!);
  }
  if (!hasFlow && hasSpatial) {
    const out = new Uint8Array(src);
    applySpatialFieldToPixels(
      out,
      width,
      height,
      channels,
      spatialField!,
      globalModel,
    );
    return out;
  }
  const compiled = globalModel?.accepted
    ? compilePhotometricTransform(globalModel)
    : null;
  return runOpticalFlowPass(
    src,
    width,
    height,
    channels,
    opticalFlow!,
    spatialField,
    compiled,
  );
}

/** Affine coordinate map between native-resolution source pixels and normalized
 * alignment-field coordinates (u, v) in [0, 1]^2. */
export interface SourceToFieldAffine {
  /** Forward map from source pixel center (sx + 0.5, sy + 0.5) to field u, v:
   *  u = uAx * (sx + 0.5) + uAy * (sy + 0.5) + uB
   *  v = vAx * (sx + 0.5) + vAy * (sy + 0.5) + vB */
  uAx: number;
  uAy: number;
  uB: number;
  vAx: number;
  vAy: number;
  vB: number;
  /** Inverse linear Jacobian mapping normalized field displacements
   *  (du = fdx / fieldW, dv = fdy / fieldH) back to source pixel offsets (dsx, dsy). */
  invSxDu: number;
  invSxDv: number;
  invSyDu: number;
  invSyDv: number;
}

/** Fast direct-mapped spatial harmonization pass (no Catmull-Rom resampling)
 * when only a SpatialColorField is active. Out-of-field pixels smoothly clamp
 * to the field border without hard seams. */
function applySpatialFieldMapped(
  src: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4,
  mapping: SourceToFieldAffine,
  spatialField: SpatialColorField,
  compiled: CompiledPhotometricTransform | null,
): Uint8Array {
  const out = new Uint8Array(src.length);
  const sgw = spatialField.gridWidth;
  const sgh = spatialField.gridHeight;
  const sMaxGx = sgw - 1;
  const sMaxGy = sgh - 1;
  const deltas = spatialField.deltas;
  const cellLuma = spatialField.cellLuma ?? null;
  const hasAlpha = channels === 4;
  const rowStride = width * channels;

  const uAx = mapping.uAx;
  const uAy = mapping.uAy;
  const uB = mapping.uB;
  const vAx = mapping.vAx;
  const vAy = mapping.vAy;
  const vB = mapping.vB;
  const gxStepX = uAx * sgw;
  const gyStepX = vAx * sgh;

  if (!compiled) {
    for (let y = 0; y < height; y++) {
      const cy = y + 0.5;
      const gxRow = (uAy * cy + uB + uAx * 0.5) * sgw - 0.5;
      const gyRow = (vAy * cy + vB + vAx * 0.5) * sgh - 0.5;
      const rowOff = y * rowStride;
      for (let x = 0; x < width; x++) {
        const off = rowOff + x * channels;
        if (hasAlpha) {
          const a = src[off + 3];
          out[off + 3] = a;
          if (a === 0) {
            out[off] = src[off];
            out[off + 1] = src[off + 1];
            out[off + 2] = src[off + 2];
            continue;
          }
        }
        let gx = gxRow + x * gxStepX;
        if (gx < 0) gx = 0;
        else if (gx > sMaxGx) gx = sMaxGx;
        let gy = gyRow + x * gyStepX;
        if (gy < 0) gy = 0;
        else if (gy > sMaxGy) gy = sMaxGy;

        const x0 = gx | 0;
        const y0 = gy | 0;
        const x1 = x0 < sMaxGx ? x0 + 1 : sMaxGx;
        const y1 = y0 < sMaxGy ? y0 + 1 : sMaxGy;
        const fx = gx - x0;
        const fy = gy - y0;
        const invFx = 1 - fx;
        const invFy = 1 - fy;
        let w00 = invFx * invFy;
        let w10 = fx * invFy;
        let w01 = invFx * fy;
        let w11 = fx * fy;
        const r0Cell = y0 * sgw;
        const r1Cell = y1 * sgw;
        const c00 = r0Cell + x0;
        const c10 = r0Cell + x1;
        const c01 = r1Cell + x0;
        const c11 = r1Cell + x1;
        const i00 = c00 * 3;
        const i10 = c10 * 3;
        const i01 = c01 * 3;
        const i11 = c11 * 3;

        const r = src[off];
        const g = src[off + 1];
        const b = src[off + 2];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        if (cellLuma) {
          const d00 = luma - cellLuma[c00];
          const t00 = d00 * d00 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
          w00 /= 1 + t00 * (1 + t00);
          const d10 = luma - cellLuma[c10];
          const t10 = d10 * d10 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
          w10 /= 1 + t10 * (1 + t10);
          const d01 = luma - cellLuma[c01];
          const t01 = d01 * d01 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
          w01 /= 1 + t01 * (1 + t01);
          const d11 = luma - cellLuma[c11];
          const t11 = d11 * d11 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
          w11 /= 1 + t11 * (1 + t11);
          const wSum = w00 + w10 + w01 + w11;
          if (wSum > 1e-8) {
            const invW = 1 / wSum;
            w00 *= invW;
            w10 *= invW;
            w01 *= invW;
            w11 *= invW;
          }
        }
        let darkAtten =
          (luma - SPATIAL_DARK_ATTEN_OFFSET) * SPATIAL_DARK_ATTEN_INV_SPAN;
        if (darkAtten < SPATIAL_DARK_ATTEN_MIN) darkAtten = SPATIAL_DARK_ATTEN_MIN;
        else if (darkAtten > 1) darkAtten = 1;

        let dr =
          (deltas[i00] * w00 +
            deltas[i10] * w10 +
            deltas[i01] * w01 +
            deltas[i11] * w11) *
          darkAtten;
        let dg =
          (deltas[i00 + 1] * w00 +
            deltas[i10 + 1] * w10 +
            deltas[i01 + 1] * w01 +
            deltas[i11 + 1] * w11) *
          darkAtten;
        let db =
          (deltas[i00 + 2] * w00 +
            deltas[i10 + 2] * w10 +
            deltas[i01 + 2] * w01 +
            deltas[i11 + 2] * w11) *
          darkAtten;

        const meanD = (dr + dg + db) * (1 / 3);
        const lumaChroma = luma * SPATIAL_CHROMA_LUMA_SCALE;
        const maxChroma =
          lumaChroma > SPATIAL_CHROMA_MIN_LIMIT
            ? lumaChroma
            : SPATIAL_CHROMA_MIN_LIMIT;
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
        out[off] = nr <= 0 ? 0 : nr >= 255 ? 255 : Math.round(nr);
        out[off + 1] = ng <= 0 ? 0 : ng >= 255 ? 255 : Math.round(ng);
        out[off + 2] = nb <= 0 ? 0 : nb >= 255 ? 255 : Math.round(nb);
      }
    }
    return out;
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
    const cy = y + 0.5;
    const gxRow = (uAy * cy + uB + uAx * 0.5) * sgw - 0.5;
    const gyRow = (vAy * cy + vB + vAx * 0.5) * sgh - 0.5;
    const rowOff = y * rowStride;
    for (let x = 0; x < width; x++) {
      const off = rowOff + x * channels;
      if (hasAlpha) {
        const a = src[off + 3];
        out[off + 3] = a;
        if (a === 0) {
          out[off] = src[off];
          out[off + 1] = src[off + 1];
          out[off + 2] = src[off + 2];
          continue;
        }
      }
      let gx = gxRow + x * gxStepX;
      if (gx < 0) gx = 0;
      else if (gx > sMaxGx) gx = sMaxGx;
      let gy = gyRow + x * gyStepX;
      if (gy < 0) gy = 0;
      else if (gy > sMaxGy) gy = sMaxGy;

      const x0 = gx | 0;
      const y0 = gy | 0;
      const x1 = x0 < sMaxGx ? x0 + 1 : sMaxGx;
      const y1 = y0 < sMaxGy ? y0 + 1 : sMaxGy;
      const fx = gx - x0;
      const fy = gy - y0;
      const invFx = 1 - fx;
      const invFy = 1 - fy;
      let w00 = invFx * invFy;
      let w10 = fx * invFy;
      let w01 = invFx * fy;
      let w11 = fx * fy;
      const r0Cell = y0 * sgw;
      const r1Cell = y1 * sgw;
      const c00 = r0Cell + x0;
      const c10 = r0Cell + x1;
      const c01 = r1Cell + x0;
      const c11 = r1Cell + x1;
      const i00 = c00 * 3;
      const i10 = c10 * 3;
      const i01 = c01 * 3;
      const i11 = c11 * 3;

      const r = src[off];
      const g = src[off + 1];
      const b = src[off + 2];
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      if (cellLuma) {
        const d00 = luma - cellLuma[c00];
        const t00 = d00 * d00 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        w00 /= 1 + t00 * (1 + t00);
        const d10 = luma - cellLuma[c10];
        const t10 = d10 * d10 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        w10 /= 1 + t10 * (1 + t10);
        const d01 = luma - cellLuma[c01];
        const t01 = d01 * d01 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        w01 /= 1 + t01 * (1 + t01);
        const d11 = luma - cellLuma[c11];
        const t11 = d11 * d11 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        w11 /= 1 + t11 * (1 + t11);
        const wSum = w00 + w10 + w01 + w11;
        if (wSum > 1e-8) {
          const invW = 1 / wSum;
          w00 *= invW;
          w10 *= invW;
          w01 *= invW;
          w11 *= invW;
        }
      }
      let darkAtten =
        (luma - SPATIAL_DARK_ATTEN_OFFSET) * SPATIAL_DARK_ATTEN_INV_SPAN;
      if (darkAtten < SPATIAL_DARK_ATTEN_MIN) darkAtten = SPATIAL_DARK_ATTEN_MIN;
      else if (darkAtten > 1) darkAtten = 1;

      let dr =
        (deltas[i00] * w00 +
          deltas[i10] * w10 +
          deltas[i01] * w01 +
          deltas[i11] * w11) *
        darkAtten;
      let dg =
        (deltas[i00 + 1] * w00 +
          deltas[i10 + 1] * w10 +
          deltas[i01 + 1] * w01 +
          deltas[i11 + 1] * w11) *
        darkAtten;
      let db =
        (deltas[i00 + 2] * w00 +
          deltas[i10 + 2] * w10 +
          deltas[i01 + 2] * w01 +
          deltas[i11 + 2] * w11) *
        darkAtten;

      const meanD = (dr + dg + db) * (1 / 3);
      const lumaChroma = luma * SPATIAL_CHROMA_LUMA_SCALE;
      const maxChroma =
        lumaChroma > SPATIAL_CHROMA_MIN_LIMIT
          ? lumaChroma
          : SPATIAL_CHROMA_MIN_LIMIT;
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

      let gr = lut0[r];
      let gg = lut1[g];
      let gb = lut2[b];
      if (colorMatrix) {
        const mcr = gr;
        const mcg = gg;
        const mcb = gb;
        const tr = m00 * mcr + m01 * mcg + m02 * mcb + mo0;
        const tg = m10 * mcr + m11 * mcg + m12 * mcb + mo1;
        const tb = m20 * mcr + m21 * mcg + m22 * mcb + mo2;
        gr = tr < 0 ? 0 : tr > 255 ? 255 : tr;
        gg = tg < 0 ? 0 : tg > 255 ? 255 : tg;
        gb = tb < 0 ? 0 : tb > 255 ? 255 : tb;
      }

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
      if (stepR < -MAX_SPATIAL_PRECOMP_STEP) stepR = -MAX_SPATIAL_PRECOMP_STEP;
      else if (stepR > MAX_SPATIAL_PRECOMP_STEP) stepR = MAX_SPATIAL_PRECOMP_STEP;
      let stepG = ig - g;
      if (stepG < -MAX_SPATIAL_PRECOMP_STEP) stepG = -MAX_SPATIAL_PRECOMP_STEP;
      else if (stepG > MAX_SPATIAL_PRECOMP_STEP) stepG = MAX_SPATIAL_PRECOMP_STEP;
      let stepB = ib - b;
      if (stepB < -MAX_SPATIAL_PRECOMP_STEP) stepB = -MAX_SPATIAL_PRECOMP_STEP;
      else if (stepB > MAX_SPATIAL_PRECOMP_STEP) stepB = MAX_SPATIAL_PRECOMP_STEP;

      const outR = r + stepR;
      const outG = g + stepG;
      const outB = b + stepB;
      out[off] = outR <= 0 ? 0 : outR >= 255 ? 255 : Math.round(outR);
      out[off + 1] = outG <= 0 ? 0 : outG >= 255 ? 255 : Math.round(outG);
      out[off + 2] = outB <= 0 ? 0 : outB >= 255 ? 255 : Math.round(outB);
    }
  }
  return out;
}

export interface MappedLocalDeformationInput {
  /** Scaled 4x4 local deformation result (with scale already applied). */
  deformation: LocalDeformationResult;
  /** Analysis-frame dimensions in which deformation displacements are expressed. */
  frameWidth: number;
  frameHeight: number;
}

/** Single-pass Catmull-Rom geometric warp (4x4 Bicubic Bezier local deformation
 * and/or dense optical flow) + optional spatial harmonization evaluated through
 * an arbitrary SourceToFieldAffine coordinate mapping. */
function runMappedOpticalFlowPass(
  src: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4,
  mapping: SourceToFieldAffine,
  field: DenseOpticalFlowField | null,
  spatialField: SpatialColorField | null,
  compiled: CompiledPhotometricTransform | null,
  localDeformationInput: MappedLocalDeformationInput | null = null,
): Uint8Array {
  const out = new Uint8Array(src.length);
  const maxX = width - 1;
  const maxY = height - 1;
  const rowStride = width * channels;

  const hasFlow = Boolean(field?.accepted);
  const fgw = field ? field.gridWidth : 0;
  const fgh = field ? field.gridHeight : 0;
  const fMaxGx = fgw - 1;
  const fMaxGy = fgh - 1;
  const fRowStride = fgw * 2;
  const disp = field ? field.displacements : null;

  const hasLocal = Boolean(localDeformationInput?.deformation?.success);
  const localDef = hasLocal ? localDeformationInput!.deformation : null;
  const rawControls =
    localDef?.bezierControls && localDef.bezierControls.length === 16
      ? localDef.bezierControls
      : null;
  let ctrlDx: Float32Array | null = null;
  let ctrlDy: Float32Array | null = null;
  if (rawControls) {
    ctrlDx = new Float32Array(16);
    ctrlDy = new Float32Array(16);
    for (let i = 0; i < 16; i++) {
      ctrlDx[i] = rawControls[i].dx;
      ctrlDy[i] = rawControls[i].dy;
    }
  }

  const uAx = mapping.uAx;
  const uAy = mapping.uAy;
  const uB = mapping.uB;
  const vAx = mapping.vAx;
  const vAy = mapping.vAy;
  const vB = mapping.vB;

  const fgxStepX = hasFlow ? uAx * fMaxGx : 0;
  const fgyStepX = hasFlow ? vAx * fMaxGy : 0;

  const flowInvFrameW = hasFlow ? 1 / Math.max(1, field!.frameWidth) : 0;
  const flowInvFrameH = hasFlow ? 1 / Math.max(1, field!.frameHeight) : 0;
  const localInvFrameW = hasLocal
    ? 1 / Math.max(1, localDeformationInput!.frameWidth)
    : 0;
  const localInvFrameH = hasLocal
    ? 1 / Math.max(1, localDeformationInput!.frameHeight)
    : 0;

  const invSxDu = mapping.invSxDu;
  const invSxDv = mapping.invSxDv;
  const invSyDu = mapping.invSyDu;
  const invSyDv = mapping.invSyDv;

  // Fast separable Bernstein lookup when local deformation runs without optical
  // flow on an axis-aligned (rotation=0) mapping.
  const separableBezierOnly = Boolean(
    ctrlDx && ctrlDy && !hasFlow && uAy === 0 && vAx === 0,
  );
  let bu0: Float32Array | null = null;
  let bu1: Float32Array | null = null;
  let bu2: Float32Array | null = null;
  let bu3: Float32Array | null = null;
  if (separableBezierOnly) {
    bu0 = new Float32Array(width);
    bu1 = new Float32Array(width);
    bu2 = new Float32Array(width);
    bu3 = new Float32Array(width);
    for (let x = 0; x < width; x++) {
      let u = uAx * (x + 0.5) + uB;
      if (u < 0) u = 0;
      else if (u > 1) u = 1;
      const su = 1 - u;
      bu0[x] = su * su * su;
      bu1[x] = 3 * su * su * u;
      bu2[x] = 3 * su * u * u;
      bu3[x] = u * u * u;
    }
  }

  const hasSpatial = Boolean(spatialField?.accepted);
  const sgw = spatialField ? spatialField.gridWidth : 0;
  const sgh = spatialField ? spatialField.gridHeight : 0;
  const sMaxGx = sgw - 1;
  const sMaxGy = sgh - 1;
  const sDeltas = spatialField ? spatialField.deltas : null;
  const sCellLuma = spatialField?.cellLuma ?? null;
  const sgxStepX = uAx * sgw;
  const sgyStepX = vAx * sgh;

  const lut0 = compiled ? compiled.luts[0] : null;
  const lut1 = compiled ? compiled.luts[1] : null;
  const lut2 = compiled ? compiled.luts[2] : null;
  const invLut0 = compiled ? compiled.inverseLuts[0] : null;
  const invLut1 = compiled ? compiled.inverseLuts[1] : null;
  const invLut2 = compiled ? compiled.inverseLuts[2] : null;
  const colorMatrix = compiled ? compiled.colorMatrix : null;
  const inverseMatrix = compiled ? compiled.inverseMatrix : null;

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

  const opaqueFastPath = channels === 3 || isAllAlpha255(src);

  // Precompute 1D spatial X cell indices & weights when rotation=0 (uAy=0, vAx=0).
  const spatialAxisAligned = hasSpatial && uAy === 0 && vAx === 0;
  let spSx0Arr: Int32Array | null = null;
  let spSx1Arr: Int32Array | null = null;
  let spSfxArr: Float32Array | null = null;
  if (spatialAxisAligned) {
    spSx0Arr = new Int32Array(width);
    spSx1Arr = new Int32Array(width);
    spSfxArr = new Float32Array(width);
    const sgxOrigin = (uB + uAx * 0.5) * sgw - 0.5;
    for (let x = 0; x < width; x++) {
      let sgx = sgxOrigin + x * sgxStepX;
      if (sgx < 0) sgx = 0;
      else if (sgx > sMaxGx) sgx = sMaxGx;
      const sx0 = sgx | 0;
      spSx0Arr[x] = sx0;
      spSx1Arr[x] = sx0 < sMaxGx ? sx0 + 1 : sMaxGx;
      spSfxArr[x] = sgx - sx0;
    }
  }

  // Precompute 1 / (1 + t*(1+t)) at 0.5-luma steps over |d| in [0, 255] to
  // eliminate 4 floating-point divisions per pixel during bilateral upsampling.
  const SPATIAL_BILATERAL_LUT = (() => {
    const table = new Float32Array(513);
    for (let i = 0; i <= 512; i++) {
      const d = i * 0.5;
      const t = d * d * SPATIAL_BILATERAL_INV_SIGMA_SQ;
      table[i] = 1 / (1 + t * (1 + t));
    }
    return table;
  })();

  // Dedicated zero-closure fast path for opaque sources with separable 4x4
  // local deformation (rotation=0, no optical flow) + optional spatial field.
  // Covers the dominant AI edit output path (~99% of calls) at 5-7x throughput.
  if (opaqueFastPath && separableBezierOnly && bu0 && bu1 && bu2 && bu3 && ctrlDx && ctrlDy) {
    const scaleXFactor = invSxDu * localInvFrameW;
    const scaleYFactor = invSyDv * localInvFrameH;
    const maxInteriorX = maxX - 2;
    const maxInteriorY = maxY - 2;
    const hasCompiledLuts = Boolean(
      lut0 && lut1 && lut2 && invLut0 && invLut1 && invLut2,
    );
    const hasMatrix = Boolean(colorMatrix);
    const hasInvMatrix = Boolean(inverseMatrix);
    const hasBilateral = Boolean(sCellLuma);
    const isRgb3 = channels === 3;

    for (let y = 0; y < height; y++) {
      const cy = y + 0.5;
      let rv = vAy * cy + vB;
      if (rv < 0) rv = 0;
      else if (rv > 1) rv = 1;
      const sv = 1 - rv;
      const bv0 = sv * sv * sv;
      const bv1 = 3 * sv * sv * rv;
      const bv2 = 3 * sv * rv * rv;
      const bv3 = rv * rv * rv;
      const rowCx0 =
        (bv0 * ctrlDx[0] + bv1 * ctrlDx[4] + bv2 * ctrlDx[8] + bv3 * ctrlDx[12]) *
        scaleXFactor;
      const rowCx1 =
        (bv0 * ctrlDx[1] + bv1 * ctrlDx[5] + bv2 * ctrlDx[9] + bv3 * ctrlDx[13]) *
        scaleXFactor;
      const rowCx2 =
        (bv0 * ctrlDx[2] + bv1 * ctrlDx[6] + bv2 * ctrlDx[10] + bv3 * ctrlDx[14]) *
        scaleXFactor;
      const rowCx3 =
        (bv0 * ctrlDx[3] + bv1 * ctrlDx[7] + bv2 * ctrlDx[11] + bv3 * ctrlDx[15]) *
        scaleXFactor;
      const rowCy0 =
        (bv0 * ctrlDy[0] + bv1 * ctrlDy[4] + bv2 * ctrlDy[8] + bv3 * ctrlDy[12]) *
        scaleYFactor;
      const rowCy1 =
        (bv0 * ctrlDy[1] + bv1 * ctrlDy[5] + bv2 * ctrlDy[9] + bv3 * ctrlDy[13]) *
        scaleYFactor;
      const rowCy2 =
        (bv0 * ctrlDy[2] + bv1 * ctrlDy[6] + bv2 * ctrlDy[10] + bv3 * ctrlDy[14]) *
        scaleYFactor;
      const rowCy3 =
        (bv0 * ctrlDy[3] + bv1 * ctrlDy[7] + bv2 * ctrlDy[11] + bv3 * ctrlDy[15]) *
        scaleYFactor;

      let sr0Cell = 0;
      let sr1Cell = 0;
      let sfy = 0;
      let invSfy = 1;
      if (hasSpatial) {
        let sgy = (vAy * cy + vB) * sgh - 0.5;
        if (sgy < 0) sgy = 0;
        else if (sgy > sMaxGy) sgy = sMaxGy;
        const sy0 = sgy | 0;
        const sy1 = sy0 < sMaxGy ? sy0 + 1 : sMaxGy;
        sfy = sgy - sy0;
        invSfy = 1 - sfy;
        sr0Cell = sy0 * sgw;
        sr1Cell = sy1 * sgw;
      }

      const dstRow = y * rowStride;
      for (let x = 0, dstOff = dstRow; x < width; x++, dstOff += channels) {
        const b0 = bu0[x];
        const b1 = bu1[x];
        const b2 = bu2[x];
        const b3 = bu3[x];
        const dsx = rowCx0 * b0 + rowCx1 * b1 + rowCx2 * b2 + rowCx3 * b3;
        const dsy = rowCy0 * b0 + rowCy1 * b1 + rowCy2 * b2 + rowCy3 * b3;

        let sx = x - dsx;
        if (sx < 0) sx = 0;
        else if (sx > maxX) sx = maxX;
        let sy = y - dsy;
        if (sy < 0) sy = 0;
        else if (sy > maxY) sy = maxY;

        const ix = sx | 0;
        const iy = sy | 0;
        const tx = sx - ix;
        const ty = sy - iy;
        const tx2 = tx * tx;
        const tx3 = tx2 * tx;
        const wx0 = -0.5 * tx + tx2 - 0.5 * tx3;
        const wx1 = 1 - 2.5 * tx2 + 1.5 * tx3;
        const wx2 = 0.5 * tx + 2 * tx2 - 1.5 * tx3;
        const wx3 = -0.5 * tx2 + 0.5 * tx3;

        const ty2 = ty * ty;
        const ty3 = ty2 * ty;
        const wy0 = -0.5 * ty + ty2 - 0.5 * ty3;
        const wy1 = 1 - 2.5 * ty2 + 1.5 * ty3;
        const wy2 = 0.5 * ty + 2 * ty2 - 1.5 * ty3;
        const wy3 = -0.5 * ty2 + 0.5 * ty3;

        let r: number;
        let g: number;
        let b: number;
        if (isRgb3 && ix >= 1 && ix <= maxInteriorX && iy >= 1 && iy <= maxInteriorY) {
          const p10 = iy * rowStride + ix * 3 - 3;
          const p00 = p10 - rowStride;
          const p20 = p10 + rowStride;
          const p30 = p20 + rowStride;
          r =
            (src[p00] * wx0 + src[p00 + 3] * wx1 + src[p00 + 6] * wx2 + src[p00 + 9] * wx3) * wy0 +
            (src[p10] * wx0 + src[p10 + 3] * wx1 + src[p10 + 6] * wx2 + src[p10 + 9] * wx3) * wy1 +
            (src[p20] * wx0 + src[p20 + 3] * wx1 + src[p20 + 6] * wx2 + src[p20 + 9] * wx3) * wy2 +
            (src[p30] * wx0 + src[p30 + 3] * wx1 + src[p30 + 6] * wx2 + src[p30 + 9] * wx3) * wy3;
          g =
            (src[p00 + 1] * wx0 + src[p00 + 4] * wx1 + src[p00 + 7] * wx2 + src[p00 + 10] * wx3) * wy0 +
            (src[p10 + 1] * wx0 + src[p10 + 4] * wx1 + src[p10 + 7] * wx2 + src[p10 + 10] * wx3) * wy1 +
            (src[p20 + 1] * wx0 + src[p20 + 4] * wx1 + src[p20 + 7] * wx2 + src[p20 + 10] * wx3) * wy2 +
            (src[p30 + 1] * wx0 + src[p30 + 4] * wx1 + src[p30 + 7] * wx2 + src[p30 + 10] * wx3) * wy3;
          b =
            (src[p00 + 2] * wx0 + src[p00 + 5] * wx1 + src[p00 + 8] * wx2 + src[p00 + 11] * wx3) * wy0 +
            (src[p10 + 2] * wx0 + src[p10 + 5] * wx1 + src[p10 + 8] * wx2 + src[p10 + 11] * wx3) * wy1 +
            (src[p20 + 2] * wx0 + src[p20 + 5] * wx1 + src[p20 + 8] * wx2 + src[p20 + 11] * wx3) * wy2 +
            (src[p30 + 2] * wx0 + src[p30 + 5] * wx1 + src[p30 + 8] * wx2 + src[p30 + 11] * wx3) * wy3;
        } else {
          const c0 = (ix > 0 ? ix - 1 : 0) * channels;
          const c1 = ix * channels;
          const c2 = (ix < maxX ? ix + 1 : maxX) * channels;
          const c3 = (ix + 2 <= maxX ? ix + 2 : maxX) * channels;
          const r0 = (iy > 0 ? iy - 1 : 0) * rowStride;
          const r1 = iy * rowStride;
          const r2 = (iy < maxY ? iy + 1 : maxY) * rowStride;
          const r3 = (iy + 2 <= maxY ? iy + 2 : maxY) * rowStride;

          const p00 = r0 + c0;
          const p01 = r0 + c1;
          const p02 = r0 + c2;
          const p03 = r0 + c3;
          const p10 = r1 + c0;
          const p11 = r1 + c1;
          const p12 = r1 + c2;
          const p13 = r1 + c3;
          const p20 = r2 + c0;
          const p21 = r2 + c1;
          const p22 = r2 + c2;
          const p23 = r2 + c3;
          const p30 = r3 + c0;
          const p31 = r3 + c1;
          const p32 = r3 + c2;
          const p33 = r3 + c3;

          r =
            (src[p00] * wx0 + src[p01] * wx1 + src[p02] * wx2 + src[p03] * wx3) * wy0 +
            (src[p10] * wx0 + src[p11] * wx1 + src[p12] * wx2 + src[p13] * wx3) * wy1 +
            (src[p20] * wx0 + src[p21] * wx1 + src[p22] * wx2 + src[p23] * wx3) * wy2 +
            (src[p30] * wx0 + src[p31] * wx1 + src[p32] * wx2 + src[p33] * wx3) * wy3;
          g =
            (src[p00 + 1] * wx0 + src[p01 + 1] * wx1 + src[p02 + 1] * wx2 + src[p03 + 1] * wx3) * wy0 +
            (src[p10 + 1] * wx0 + src[p11 + 1] * wx1 + src[p12 + 1] * wx2 + src[p13 + 1] * wx3) * wy1 +
            (src[p20 + 1] * wx0 + src[p21 + 1] * wx1 + src[p22 + 1] * wx2 + src[p23 + 1] * wx3) * wy2 +
            (src[p30 + 1] * wx0 + src[p31 + 1] * wx1 + src[p32 + 1] * wx2 + src[p33 + 1] * wx3) * wy3;
          b =
            (src[p00 + 2] * wx0 + src[p01 + 2] * wx1 + src[p02 + 2] * wx2 + src[p03 + 2] * wx3) * wy0 +
            (src[p10 + 2] * wx0 + src[p11 + 2] * wx1 + src[p12 + 2] * wx2 + src[p13 + 2] * wx3) * wy1 +
            (src[p20 + 2] * wx0 + src[p21 + 2] * wx1 + src[p22 + 2] * wx2 + src[p23 + 2] * wx3) * wy2 +
            (src[p30 + 2] * wx0 + src[p31 + 2] * wx1 + src[p32 + 2] * wx2 + src[p33 + 2] * wx3) * wy3;
        }

        if (r < 0) r = 0;
        else if (r > 255) r = 255;
        if (g < 0) g = 0;
        else if (g > 255) g = 255;
        if (b < 0) b = 0;
        else if (b > 255) b = 255;

        if (hasSpatial && sDeltas && spSx0Arr && spSx1Arr && spSfxArr) {
          const sx0 = spSx0Arr[x];
          const sx1 = spSx1Arr[x];
          const sfx = spSfxArr[x];
          const invSfx = 1 - sfx;
          let sw00 = invSfx * invSfy;
          let sw10 = sfx * invSfy;
          let sw01 = invSfx * sfy;
          let sw11 = sfx * sfy;
          const sc00 = sr0Cell + sx0;
          const sc10 = sr0Cell + sx1;
          const sc01 = sr1Cell + sx0;
          const sc11 = sr1Cell + sx1;
          const si00 = sc00 * 3;
          const si10 = sc10 * 3;
          const si01 = sc01 * 3;
          const si11 = sc11 * 3;

          const luma = 0.299 * r + 0.587 * g + 0.114 * b;
          if (hasBilateral && sCellLuma) {
            const d00 = luma - sCellLuma[sc00];
            sw00 *= SPATIAL_BILATERAL_LUT[((d00 < 0 ? -d00 : d00) * 2 + 0.5) | 0];
            const d10 = luma - sCellLuma[sc10];
            sw10 *= SPATIAL_BILATERAL_LUT[((d10 < 0 ? -d10 : d10) * 2 + 0.5) | 0];
            const d01 = luma - sCellLuma[sc01];
            sw01 *= SPATIAL_BILATERAL_LUT[((d01 < 0 ? -d01 : d01) * 2 + 0.5) | 0];
            const d11 = luma - sCellLuma[sc11];
            sw11 *= SPATIAL_BILATERAL_LUT[((d11 < 0 ? -d11 : d11) * 2 + 0.5) | 0];
            const swSum = sw00 + sw10 + sw01 + sw11;
            if (swSum > 1e-8) {
              const invSw = 1 / swSum;
              sw00 *= invSw;
              sw10 *= invSw;
              sw01 *= invSw;
              sw11 *= invSw;
            }
          }
          let darkAtten =
            (luma - SPATIAL_DARK_ATTEN_OFFSET) * SPATIAL_DARK_ATTEN_INV_SPAN;
          if (darkAtten < SPATIAL_DARK_ATTEN_MIN) darkAtten = SPATIAL_DARK_ATTEN_MIN;
          else if (darkAtten > 1) darkAtten = 1;

          let dr =
            (sDeltas[si00] * sw00 +
              sDeltas[si10] * sw10 +
              sDeltas[si01] * sw01 +
              sDeltas[si11] * sw11) *
            darkAtten;
          let dg =
            (sDeltas[si00 + 1] * sw00 +
              sDeltas[si10 + 1] * sw10 +
              sDeltas[si01 + 1] * sw01 +
              sDeltas[si11 + 1] * sw11) *
            darkAtten;
          let db =
            (sDeltas[si00 + 2] * sw00 +
              sDeltas[si10 + 2] * sw10 +
              sDeltas[si01 + 2] * sw01 +
              sDeltas[si11 + 2] * sw11) *
            darkAtten;

          const meanD = (dr + dg + db) * (1 / 3);
          const lumaChroma = luma * SPATIAL_CHROMA_LUMA_SCALE;
          const maxChroma =
            lumaChroma > SPATIAL_CHROMA_MIN_LIMIT
              ? lumaChroma
              : SPATIAL_CHROMA_MIN_LIMIT;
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

          if (hasCompiledLuts) {
            const ri = r | 0;
            let gr =
              ri >= 255
                ? lut0![255]
                : lut0![ri] + (lut0![ri + 1] - lut0![ri]) * (r - ri);
            const gi = g | 0;
            let gg =
              gi >= 255
                ? lut1![255]
                : lut1![gi] + (lut1![gi + 1] - lut1![gi]) * (g - gi);
            const bi = b | 0;
            let gb =
              bi >= 255
                ? lut2![255]
                : lut2![bi] + (lut2![bi + 1] - lut2![bi]) * (b - bi);

            if (hasMatrix) {
              const mcr = gr;
              const mcg = gg;
              const mcb = gb;
              const tr = m00 * mcr + m01 * mcg + m02 * mcb + mo0;
              const tg = m10 * mcr + m11 * mcg + m12 * mcb + mo1;
              const tb = m20 * mcr + m21 * mcg + m22 * mcb + mo2;
              gr = tr < 0 ? 0 : tr > 255 ? 255 : tr;
              gg = tg < 0 ? 0 : tg > 255 ? 255 : tg;
              gb = tb < 0 ? 0 : tb > 255 ? 255 : tb;
            }
            let mr = gr + dr;
            let mg = gg + dg;
            let mb = gb + db;
            mr = mr < 0 ? 0 : mr > 255 ? 255 : mr;
            mg = mg < 0 ? 0 : mg > 255 ? 255 : mg;
            mb = mb < 0 ? 0 : mb > 255 ? 255 : mb;
            if (hasInvMatrix) {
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
            const mri = mr | 0;
            const ir =
              mri >= 255
                ? invLut0![255]
                : invLut0![mri] + (invLut0![mri + 1] - invLut0![mri]) * (mr - mri);
            const mgi = mg | 0;
            const ig =
              mgi >= 255
                ? invLut1![255]
                : invLut1![mgi] + (invLut1![mgi + 1] - invLut1![mgi]) * (mg - mgi);
            const mbi = mb | 0;
            const ib =
              mbi >= 255
                ? invLut2![255]
                : invLut2![mbi] + (invLut2![mbi + 1] - invLut2![mbi]) * (mb - mbi);

            let stepR = ir - r;
            if (stepR < -MAX_SPATIAL_PRECOMP_STEP) stepR = -MAX_SPATIAL_PRECOMP_STEP;
            else if (stepR > MAX_SPATIAL_PRECOMP_STEP) stepR = MAX_SPATIAL_PRECOMP_STEP;
            let stepG = ig - g;
            if (stepG < -MAX_SPATIAL_PRECOMP_STEP) stepG = -MAX_SPATIAL_PRECOMP_STEP;
            else if (stepG > MAX_SPATIAL_PRECOMP_STEP) stepG = MAX_SPATIAL_PRECOMP_STEP;
            let stepB = ib - b;
            if (stepB < -MAX_SPATIAL_PRECOMP_STEP) stepB = -MAX_SPATIAL_PRECOMP_STEP;
            else if (stepB > MAX_SPATIAL_PRECOMP_STEP) stepB = MAX_SPATIAL_PRECOMP_STEP;

            r += stepR;
            g += stepG;
            b += stepB;
          } else {
            r += dr;
            g += dg;
            b += db;
          }
          if (r < 0) r = 0;
          else if (r > 255) r = 255;
          if (g < 0) g = 0;
          else if (g > 255) g = 255;
          if (b < 0) b = 0;
          else if (b > 255) b = 255;
        }

        out[dstOff] = (r + 0.5) | 0;
        out[dstOff + 1] = (g + 0.5) | 0;
        out[dstOff + 2] = (b + 0.5) | 0;
        if (!isRgb3) {
          out[dstOff + 3] = 255;
        }
      }
    }
    return out;
  }

  const writePixel = (
    dstOff: number,
    sgxIn: number,
    sgyIn: number,
    rIn: number,
    gIn: number,
    bIn: number,
    aOut: number,
  ) => {
    let r = rIn < 0 ? 0 : rIn > 255 ? 255 : rIn;
    let g = gIn < 0 ? 0 : gIn > 255 ? 255 : gIn;
    let b = bIn < 0 ? 0 : bIn > 255 ? 255 : bIn;

    if (hasSpatial && sDeltas) {
      let sgx = sgxIn;
      if (sgx < 0) sgx = 0;
      else if (sgx > sMaxGx) sgx = sMaxGx;
      let sgy = sgyIn;
      if (sgy < 0) sgy = 0;
      else if (sgy > sMaxGy) sgy = sMaxGy;

      const sx0 = sgx | 0;
      const sy0 = sgy | 0;
      const sx1 = sx0 < sMaxGx ? sx0 + 1 : sMaxGx;
      const sy1 = sy0 < sMaxGy ? sy0 + 1 : sMaxGy;
      const sfx = sgx - sx0;
      const sfy = sgy - sy0;
      const invSfx = 1 - sfx;
      const invSfy = 1 - sfy;
      let sw00 = invSfx * invSfy;
      let sw10 = sfx * invSfy;
      let sw01 = invSfx * sfy;
      let sw11 = sfx * sfy;
      const sr0Cell = sy0 * sgw;
      const sr1Cell = sy1 * sgw;
      const sc00 = sr0Cell + sx0;
      const sc10 = sr0Cell + sx1;
      const sc01 = sr1Cell + sx0;
      const sc11 = sr1Cell + sx1;
      const si00 = sc00 * 3;
      const si10 = sc10 * 3;
      const si01 = sc01 * 3;
      const si11 = sc11 * 3;

      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      if (sCellLuma) {
        const d00 = luma - sCellLuma[sc00];
        const t00 = d00 * d00 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        sw00 /= 1 + t00 * (1 + t00);
        const d10 = luma - sCellLuma[sc10];
        const t10 = d10 * d10 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        sw10 /= 1 + t10 * (1 + t10);
        const d01 = luma - sCellLuma[sc01];
        const t01 = d01 * d01 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        sw01 /= 1 + t01 * (1 + t01);
        const d11 = luma - sCellLuma[sc11];
        const t11 = d11 * d11 * SPATIAL_BILATERAL_INV_SIGMA_SQ;
        sw11 /= 1 + t11 * (1 + t11);
        const swSum = sw00 + sw10 + sw01 + sw11;
        if (swSum > 1e-8) {
          const invSw = 1 / swSum;
          sw00 *= invSw;
          sw10 *= invSw;
          sw01 *= invSw;
          sw11 *= invSw;
        }
      }
      let darkAtten =
        (luma - SPATIAL_DARK_ATTEN_OFFSET) * SPATIAL_DARK_ATTEN_INV_SPAN;
      if (darkAtten < SPATIAL_DARK_ATTEN_MIN) darkAtten = SPATIAL_DARK_ATTEN_MIN;
      else if (darkAtten > 1) darkAtten = 1;

      let dr =
        (sDeltas[si00] * sw00 +
          sDeltas[si10] * sw10 +
          sDeltas[si01] * sw01 +
          sDeltas[si11] * sw11) *
        darkAtten;
      let dg =
        (sDeltas[si00 + 1] * sw00 +
          sDeltas[si10 + 1] * sw10 +
          sDeltas[si01 + 1] * sw01 +
          sDeltas[si11 + 1] * sw11) *
        darkAtten;
      let db =
        (sDeltas[si00 + 2] * sw00 +
          sDeltas[si10 + 2] * sw10 +
          sDeltas[si01 + 2] * sw01 +
          sDeltas[si11 + 2] * sw11) *
        darkAtten;

      const meanD = (dr + dg + db) * (1 / 3);
      const lumaChroma = luma * SPATIAL_CHROMA_LUMA_SCALE;
      const maxChroma =
        lumaChroma > SPATIAL_CHROMA_MIN_LIMIT
          ? lumaChroma
          : SPATIAL_CHROMA_MIN_LIMIT;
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

      if (lut0 && lut1 && lut2 && invLut0 && invLut1 && invLut2) {
        const ri = r | 0;
        let gr =
          ri >= 255
            ? lut0[255]
            : lut0[ri] + (lut0[ri + 1] - lut0[ri]) * (r - ri);
        const gi = g | 0;
        let gg =
          gi >= 255
            ? lut1[255]
            : lut1[gi] + (lut1[gi + 1] - lut1[gi]) * (g - gi);
        const bi = b | 0;
        let gb =
          bi >= 255
            ? lut2[255]
            : lut2[bi] + (lut2[bi + 1] - lut2[bi]) * (b - bi);
        if (colorMatrix) {
          const mcr = gr;
          const mcg = gg;
          const mcb = gb;
          const tr = m00 * mcr + m01 * mcg + m02 * mcb + mo0;
          const tg = m10 * mcr + m11 * mcg + m12 * mcb + mo1;
          const tb = m20 * mcr + m21 * mcg + m22 * mcb + mo2;
          gr = tr < 0 ? 0 : tr > 255 ? 255 : tr;
          gg = tg < 0 ? 0 : tg > 255 ? 255 : tg;
          gb = tb < 0 ? 0 : tb > 255 ? 255 : tb;
        }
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
        const mri = mr | 0;
        const ir =
          mri >= 255
            ? invLut0[255]
            : invLut0[mri] + (invLut0[mri + 1] - invLut0[mri]) * (mr - mri);
        const mgi = mg | 0;
        const ig =
          mgi >= 255
            ? invLut1[255]
            : invLut1[mgi] + (invLut1[mgi + 1] - invLut1[mgi]) * (mg - mgi);
        const mbi = mb | 0;
        const ib =
          mbi >= 255
            ? invLut2[255]
            : invLut2[mbi] + (invLut2[mbi + 1] - invLut2[mbi]) * (mb - mbi);

        let stepR = ir - r;
        if (stepR < -MAX_SPATIAL_PRECOMP_STEP) stepR = -MAX_SPATIAL_PRECOMP_STEP;
        else if (stepR > MAX_SPATIAL_PRECOMP_STEP) stepR = MAX_SPATIAL_PRECOMP_STEP;
        let stepG = ig - g;
        if (stepG < -MAX_SPATIAL_PRECOMP_STEP) stepG = -MAX_SPATIAL_PRECOMP_STEP;
        else if (stepG > MAX_SPATIAL_PRECOMP_STEP) stepG = MAX_SPATIAL_PRECOMP_STEP;
        let stepB = ib - b;
        if (stepB < -MAX_SPATIAL_PRECOMP_STEP) stepB = -MAX_SPATIAL_PRECOMP_STEP;
        else if (stepB > MAX_SPATIAL_PRECOMP_STEP) stepB = MAX_SPATIAL_PRECOMP_STEP;

        r = r + stepR;
        g = g + stepG;
        b = b + stepB;
      } else {
        r += dr;
        g += dg;
        b += db;
      }
      if (r < 0) r = 0;
      else if (r > 255) r = 255;
      if (g < 0) g = 0;
      else if (g > 255) g = 255;
      if (b < 0) b = 0;
      else if (b > 255) b = 255;
    }

    out[dstOff] = (r + 0.5) | 0;
    out[dstOff + 1] = (g + 0.5) | 0;
    out[dstOff + 2] = (b + 0.5) | 0;
    if (channels === 4) {
      out[dstOff + 3] = aOut;
    }
  };

  for (let y = 0; y < height; y++) {
    const cy = y + 0.5;
    const baseU = uAy * cy + uB + uAx * 0.5;
    const baseV = vAy * cy + vB + vAx * 0.5;
    const fgxRow = hasFlow ? baseU * fMaxGx : 0;
    const fgyRow = hasFlow ? baseV * fMaxGy : 0;
    const sgxRow = hasSpatial ? baseU * sgw - 0.5 : 0;
    const sgyRow = hasSpatial ? baseV * sgh - 0.5 : 0;

    let rowCx0 = 0;
    let rowCx1 = 0;
    let rowCx2 = 0;
    let rowCx3 = 0;
    let rowCy0 = 0;
    let rowCy1 = 0;
    let rowCy2 = 0;
    let rowCy3 = 0;
    if (separableBezierOnly && ctrlDx && ctrlDy) {
      let rv = vAy * cy + vB;
      if (rv < 0) rv = 0;
      else if (rv > 1) rv = 1;
      const sv = 1 - rv;
      const bv0 = sv * sv * sv;
      const bv1 = 3 * sv * sv * rv;
      const bv2 = 3 * sv * rv * rv;
      const bv3 = rv * rv * rv;
      rowCx0 =
        bv0 * ctrlDx[0] + bv1 * ctrlDx[4] + bv2 * ctrlDx[8] + bv3 * ctrlDx[12];
      rowCx1 =
        bv0 * ctrlDx[1] + bv1 * ctrlDx[5] + bv2 * ctrlDx[9] + bv3 * ctrlDx[13];
      rowCx2 =
        bv0 * ctrlDx[2] + bv1 * ctrlDx[6] + bv2 * ctrlDx[10] + bv3 * ctrlDx[14];
      rowCx3 =
        bv0 * ctrlDx[3] + bv1 * ctrlDx[7] + bv2 * ctrlDx[11] + bv3 * ctrlDx[15];
      rowCy0 =
        bv0 * ctrlDy[0] + bv1 * ctrlDy[4] + bv2 * ctrlDy[8] + bv3 * ctrlDy[12];
      rowCy1 =
        bv0 * ctrlDy[1] + bv1 * ctrlDy[5] + bv2 * ctrlDy[9] + bv3 * ctrlDy[13];
      rowCy2 =
        bv0 * ctrlDy[2] + bv1 * ctrlDy[6] + bv2 * ctrlDy[10] + bv3 * ctrlDy[14];
      rowCy3 =
        bv0 * ctrlDy[3] + bv1 * ctrlDy[7] + bv2 * ctrlDy[11] + bv3 * ctrlDy[15];
    }

    const dstRow = y * rowStride;
    for (let x = 0; x < width; x++) {
      let totalDu = 0;
      let totalDv = 0;

      if (hasFlow && disp) {
        let fgx = fgxRow + x * fgxStepX;
        if (fgx < 0) fgx = 0;
        else if (fgx > fMaxGx) fgx = fMaxGx;
        let fgy = fgyRow + x * fgyStepX;
        if (fgy < 0) fgy = 0;
        else if (fgy > fMaxGy) fgy = fMaxGy;

        const fx0 = fgx | 0;
        const fy0 = fgy | 0;
        const fx1 = fx0 < fMaxGx ? fx0 + 1 : fMaxGx;
        const fy1 = fy0 < fMaxGy ? fy0 + 1 : fMaxGy;
        const ffx = fgx - fx0;
        const ffy = fgy - fy0;
        const invFfx = 1 - ffx;
        const invFfy = 1 - ffy;
        const fw00 = invFfx * invFfy;
        const fw10 = ffx * invFfy;
        const fw01 = invFfx * ffy;
        const fw11 = ffx * ffy;
        const fr0 = fy0 * fRowStride;
        const fr1 = fy1 * fRowStride;
        const fi00 = fr0 + fx0 * 2;
        const fi10 = fr0 + fx1 * 2;
        const fi01 = fr1 + fx0 * 2;
        const fi11 = fr1 + fx1 * 2;

        const fdx =
          disp[fi00] * fw00 +
          disp[fi10] * fw10 +
          disp[fi01] * fw01 +
          disp[fi11] * fw11;
        const fdy =
          disp[fi00 + 1] * fw00 +
          disp[fi10 + 1] * fw10 +
          disp[fi01 + 1] * fw01 +
          disp[fi11 + 1] * fw11;

        totalDu = fdx * flowInvFrameW;
        totalDv = fdy * flowInvFrameH;
      }

      if (hasLocal) {
        let bdx: number;
        let bdy: number;
        if (separableBezierOnly && bu0 && bu1 && bu2 && bu3) {
          const b0 = bu0[x];
          const b1 = bu1[x];
          const b2 = bu2[x];
          const b3 = bu3[x];
          bdx = rowCx0 * b0 + rowCx1 * b1 + rowCx2 * b2 + rowCx3 * b3;
          bdy = rowCy0 * b0 + rowCy1 * b1 + rowCy2 * b2 + rowCy3 * b3;
        } else {
          // Compose optical flow (outer) with Bezier local warp (inner): evaluate
          // Bezier displacement at the flow-displaced normalized coordinate (u1, v1).
          let u1 = baseU + x * uAx - totalDu;
          let v1 = baseV + x * vAx - totalDv;
          if (u1 < 0) u1 = 0;
          else if (u1 > 1) u1 = 1;
          if (v1 < 0) v1 = 0;
          else if (v1 > 1) v1 = 1;
          if (ctrlDx && ctrlDy) {
            const su = 1 - u1;
            const sv = 1 - v1;
            const b0 = su * su * su;
            const b1 = 3 * su * su * u1;
            const b2 = 3 * su * u1 * u1;
            const b3 = u1 * u1 * u1;
            const v0 = sv * sv * sv;
            const v1w = 3 * sv * sv * v1;
            const v2w = 3 * sv * v1 * v1;
            const v3w = v1 * v1 * v1;
            bdx =
              (v0 * ctrlDx[0] + v1w * ctrlDx[4] + v2w * ctrlDx[8] + v3w * ctrlDx[12]) * b0 +
              (v0 * ctrlDx[1] + v1w * ctrlDx[5] + v2w * ctrlDx[9] + v3w * ctrlDx[13]) * b1 +
              (v0 * ctrlDx[2] + v1w * ctrlDx[6] + v2w * ctrlDx[10] + v3w * ctrlDx[14]) * b2 +
              (v0 * ctrlDx[3] + v1w * ctrlDx[7] + v2w * ctrlDx[11] + v3w * ctrlDx[15]) * b3;
            bdy =
              (v0 * ctrlDy[0] + v1w * ctrlDy[4] + v2w * ctrlDy[8] + v3w * ctrlDy[12]) * b0 +
              (v0 * ctrlDy[1] + v1w * ctrlDy[5] + v2w * ctrlDy[9] + v3w * ctrlDy[13]) * b1 +
              (v0 * ctrlDy[2] + v1w * ctrlDy[6] + v2w * ctrlDy[10] + v3w * ctrlDy[14]) * b2 +
              (v0 * ctrlDy[3] + v1w * ctrlDy[7] + v2w * ctrlDy[11] + v3w * ctrlDy[15]) * b3;
          } else {
            const sampled = sampleLocalDeformation(localDef!, u1, v1);
            bdx = sampled.dx;
            bdy = sampled.dy;
          }
        }
        totalDu += bdx * localInvFrameW;
        totalDv += bdy * localInvFrameH;
      }

      const dsx = invSxDu * totalDu + invSxDv * totalDv;
      const dsy = invSyDu * totalDu + invSyDv * totalDv;

      let sx = x - dsx;
      if (sx < 0) sx = 0;
      else if (sx > maxX) sx = maxX;
      let sy = y - dsy;
      if (sy < 0) sy = 0;
      else if (sy > maxY) sy = maxY;

      const ix = sx | 0;
      const iy = sy | 0;
      const tx = sx - ix;
      const ty = sy - iy;
      const tx2 = tx * tx;
      const tx3 = tx2 * tx;
      const wx0 = -0.5 * tx + tx2 - 0.5 * tx3;
      const wx1 = 1 - 2.5 * tx2 + 1.5 * tx3;
      const wx2 = 0.5 * tx + 2 * tx2 - 1.5 * tx3;
      const wx3 = -0.5 * tx2 + 0.5 * tx3;

      const ty2 = ty * ty;
      const ty3 = ty2 * ty;
      const wy0 = -0.5 * ty + ty2 - 0.5 * ty3;
      const wy1 = 1 - 2.5 * ty2 + 1.5 * ty3;
      const wy2 = 0.5 * ty + 2 * ty2 - 1.5 * ty3;
      const wy3 = -0.5 * ty2 + 0.5 * ty3;

      const c0 = (ix > 0 ? ix - 1 : 0) * channels;
      const c1 = ix * channels;
      const c2 = (ix < maxX ? ix + 1 : maxX) * channels;
      const c3 = (ix + 2 <= maxX ? ix + 2 : maxX) * channels;
      const r0 = (iy > 0 ? iy - 1 : 0) * rowStride;
      const r1 = iy * rowStride;
      const r2 = (iy < maxY ? iy + 1 : maxY) * rowStride;
      const r3 = (iy + 2 <= maxY ? iy + 2 : maxY) * rowStride;

      const dstOff = dstRow + x * channels;
      const sgx = hasSpatial ? sgxRow + x * sgxStepX : 0;
      const sgy = hasSpatial ? sgyRow + x * sgyStepX : 0;

      let useBicubic = opaqueFastPath;
      if (!useBicubic) {
        useBicubic =
          src[r0 + c0 + 3] === 255 &&
          src[r0 + c1 + 3] === 255 &&
          src[r0 + c2 + 3] === 255 &&
          src[r0 + c3 + 3] === 255 &&
          src[r1 + c0 + 3] === 255 &&
          src[r1 + c1 + 3] === 255 &&
          src[r1 + c2 + 3] === 255 &&
          src[r1 + c3 + 3] === 255 &&
          src[r2 + c0 + 3] === 255 &&
          src[r2 + c1 + 3] === 255 &&
          src[r2 + c2 + 3] === 255 &&
          src[r2 + c3 + 3] === 255 &&
          src[r3 + c0 + 3] === 255 &&
          src[r3 + c1 + 3] === 255 &&
          src[r3 + c2 + 3] === 255 &&
          src[r3 + c3 + 3] === 255;
      }

      if (useBicubic) {
        const p00 = r0 + c0;
        const p01 = r0 + c1;
        const p02 = r0 + c2;
        const p03 = r0 + c3;
        const p10 = r1 + c0;
        const p11 = r1 + c1;
        const p12 = r1 + c2;
        const p13 = r1 + c3;
        const p20 = r2 + c0;
        const p21 = r2 + c1;
        const p22 = r2 + c2;
        const p23 = r2 + c3;
        const p30 = r3 + c0;
        const p31 = r3 + c1;
        const p32 = r3 + c2;
        const p33 = r3 + c3;

        const sumR =
          (src[p00] * wx0 + src[p01] * wx1 + src[p02] * wx2 + src[p03] * wx3) * wy0 +
          (src[p10] * wx0 + src[p11] * wx1 + src[p12] * wx2 + src[p13] * wx3) * wy1 +
          (src[p20] * wx0 + src[p21] * wx1 + src[p22] * wx2 + src[p23] * wx3) * wy2 +
          (src[p30] * wx0 + src[p31] * wx1 + src[p32] * wx2 + src[p33] * wx3) * wy3;
        const sumG =
          (src[p00 + 1] * wx0 + src[p01 + 1] * wx1 + src[p02 + 1] * wx2 + src[p03 + 1] * wx3) * wy0 +
          (src[p10 + 1] * wx0 + src[p11 + 1] * wx1 + src[p12 + 1] * wx2 + src[p13 + 1] * wx3) * wy1 +
          (src[p20 + 1] * wx0 + src[p21 + 1] * wx1 + src[p22 + 1] * wx2 + src[p23 + 1] * wx3) * wy2 +
          (src[p30 + 1] * wx0 + src[p31 + 1] * wx1 + src[p32 + 1] * wx2 + src[p33 + 1] * wx3) * wy3;
        const sumB =
          (src[p00 + 2] * wx0 + src[p01 + 2] * wx1 + src[p02 + 2] * wx2 + src[p03 + 2] * wx3) * wy0 +
          (src[p10 + 2] * wx0 + src[p11 + 2] * wx1 + src[p12 + 2] * wx2 + src[p13 + 2] * wx3) * wy1 +
          (src[p20 + 2] * wx0 + src[p21 + 2] * wx1 + src[p22 + 2] * wx2 + src[p23 + 2] * wx3) * wy2 +
          (src[p30 + 2] * wx0 + src[p31 + 2] * wx1 + src[p32 + 2] * wx2 + src[p33 + 2] * wx3) * wy3;

        writePixel(dstOff, sgx, sgy, sumR, sumG, sumB, 255);
      } else {
        const invTx = 1 - tx;
        const invTy = 1 - ty;
        const w00 = invTx * invTy;
        const w10 = tx * invTy;
        const w01 = invTx * ty;
        const w11 = tx * ty;
        const i00 = r1 + c1;
        const i10 = r1 + c2;
        const i01 = r2 + c1;
        const i11 = r2 + c2;
        const a00 = src[i00 + 3];
        const a10 = src[i10 + 3];
        const a01 = src[i01 + 3];
        const a11 = src[i11 + 3];
        const alphaSum = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
        if (alphaSum >= 0.5) {
          const invAlpha = 1 / alphaSum;
          const wa00 = a00 * w00;
          const wa10 = a10 * w10;
          const wa01 = a01 * w01;
          const wa11 = a11 * w11;
          const rVal =
            (src[i00] * wa00 +
              src[i10] * wa10 +
              src[i01] * wa01 +
              src[i11] * wa11) *
            invAlpha;
          const gVal =
            (src[i00 + 1] * wa00 +
              src[i10 + 1] * wa10 +
              src[i01 + 1] * wa01 +
              src[i11 + 1] * wa11) *
            invAlpha;
          const bVal =
            (src[i00 + 2] * wa00 +
              src[i10 + 2] * wa10 +
              src[i01 + 2] * wa01 +
              src[i11 + 2] * wa11) *
            invAlpha;
          const aOut = alphaSum >= 255 ? 255 : Math.round(alphaSum);
          writePixel(dstOff, sgx, sgy, rVal, gVal, bVal, aOut);
        } else {
          out[dstOff] = 0;
          out[dstOff + 1] = 0;
          out[dstOff + 2] = 0;
          out[dstOff + 3] = 0;
        }
      }
    }
  }
  return out;
}

/** Bake optional 4x4 local deformation, dense optical flow, and/or spatial
 * harmonization directly onto the native-resolution source buffer prior to
 * Photoshop `placeEvent`, mapping source pixel centers through
 * `SourceToFieldAffine` into the alignment field domain. Uses a fast
 * direct-mapped path when neither geometric warp is active. */
export function applyOpticalFlowAndSpatialHarmonizationMapped(
  src: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4,
  mapping: SourceToFieldAffine,
  opticalFlow: DenseOpticalFlowField | null,
  spatialField: SpatialColorField | null,
  globalModel: PhotometricModel | null,
  localDeformation: MappedLocalDeformationInput | null = null,
): Uint8Array {
  const hasFlow = Boolean(opticalFlow?.accepted);
  const hasSpatial = Boolean(spatialField?.accepted);
  const hasLocal = Boolean(localDeformation?.deformation?.success);
  if (width <= 0 || height <= 0 || (!hasFlow && !hasSpatial && !hasLocal)) {
    return new Uint8Array(src);
  }
  const compiled =
    hasSpatial && globalModel?.accepted
      ? compilePhotometricTransform(globalModel)
      : null;
  if (!hasFlow && !hasLocal && hasSpatial) {
    return applySpatialFieldMapped(
      src,
      width,
      height,
      channels,
      mapping,
      spatialField!,
      compiled,
    );
  }
  return runMappedOpticalFlowPass(
    src,
    width,
    height,
    channels,
    mapping,
    hasFlow ? opticalFlow : null,
    hasSpatial ? spatialField : null,
    compiled,
    hasLocal ? localDeformation : null,
  );
}
