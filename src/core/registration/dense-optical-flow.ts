import { normalizedLuminance } from "./normalized-luminance";
import {
  buildStructuralImage,
  localDeformationStructuralScore,
} from "./local-deformation";
import type { PhotometricModel } from "./photometric";
import {
  compilePhotometricTransform,
  type CompiledPhotometricTransform,
} from "./photometric-curves";
import {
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
  const horiz = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (validMask && !validMask[idx]) continue;
      const l = x > 0 ? idx - 1 : idx;
      const r = x + 1 < width ? idx + 1 : idx;
      const wl = !validMask || validMask[l] ? 1 : 0;
      const wr = !validMask || validMask[r] ? 1 : 0;
      horiz[idx] = (gray[l] * wl + gray[idx] * 2 + gray[r] * wr) / (wl + 2 + wr);
    }
  }
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const yUp = y > 0 ? y - 1 : y;
    const yDn = y + 1 < height ? y + 1 : y;
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (validMask && !validMask[idx]) continue;
      const u = yUp * width + x;
      const d = yDn * width + x;
      const wu = !validMask || validMask[u] ? 1 : 0;
      const wd = !validMask || validMask[d] ? 1 : 0;
      out[idx] = (horiz[u] * wu + horiz[idx] * 2 + horiz[d] * wd) / (wu + 2 + wd);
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

/** Estimate a smooth, guaranteed-diffeomorphic dense harmonic optical-flow field
 * on unchanged regions after global alignment + 4x4 Bezier warp. Only activates
 * when genuine mid-frequency local distortion remains (>= 0.35px) and passes
 * held-out anchor + full-frame structural verification. */
export function estimateDenseOpticalFlow(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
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
    const stride = patchRadius >= 14 ? 2 : 1;
    for (let oy = -patchRadius; oy <= patchRadius; oy += stride) {
      const ry = cy + oy;
      const my = Math.round(ry - dy);
      if (ry < 0 || ry >= height || my < 0 || my >= height) continue;
      for (let ox = -patchRadius; ox <= patchRadius; ox += stride) {
        const rx = cx + ox;
        const mx = Math.round(rx - dx);
        if (rx < 0 || rx >= width || mx < 0 || mx >= width) continue;
        total++;
        const rIdx = ry * width + rx;
        const mIdx = my * width + mx;
        if (
          (reference.validMask && !reference.validMask[rIdx]) ||
          (moving.validMask && !moving.validMask[mIdx])
        ) {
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

      if (zero.validRatio >= 0.55) {
        // Coarse 2px scan -> fine 1px scan -> sub-pixel parabolic peak.
        for (let dy = -searchRadius; dy <= searchRadius; dy += 2) {
          for (let dx = -searchRadius; dx <= searchRadius; dx += 2) {
            if (dx === 0 && dy === 0) continue;
            const cand = evalPatchZncc(cx, cy, dx, dy);
            if (cand.zncc > bestScore) {
              bestScore = cand.zncc;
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
            const cand = evalPatchZncc(cx, cy, dx, dy);
            if (cand.zncc > bestScore) {
              bestScore = cand.zncc;
              bestDx = dx;
              bestDy = dy;
            }
          }
        }
      }

      let subDx = bestDx;
      let subDy = bestDy;
      if (bestScore >= 0.76) {
        const sL = evalPatchZncc(cx, cy, bestDx - 1, bestDy).zncc;
        const sR = evalPatchZncc(cx, cy, bestDx + 1, bestDy).zncc;
        const sU = evalPatchZncc(cx, cy, bestDx, bestDy - 1).zncc;
        const sD = evalPatchZncc(cx, cy, bestDx, bestDy + 1).zncc;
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

  let refStructural;
  try {
    refStructural = buildStructuralImage(reference);
  } catch {
    refStructural = undefined;
  }
  const scoreBefore = localDeformationStructuralScore(
    reference,
    moving,
    refStructural ? { referenceStructural: refStructural } : undefined,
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
  const sx0Off = hasSpatial ? new Int32Array(width) : null;
  const sx1Off = hasSpatial ? new Int32Array(width) : null;
  const sfxArr = hasSpatial ? new Float32Array(width) : null;
  const rowDeltas = hasSpatial ? new Float32Array(sgw * 3) : null;
  if (hasSpatial && sx0Off && sx1Off && sfxArr) {
    for (let x = 0; x < width; x++) {
      let gx = ((x + 0.5) * invW) * sgw - 0.5;
      if (gx < 0) gx = 0;
      else if (gx > sMaxGx) gx = sMaxGx;
      const gx0 = gx | 0;
      const gx1 = gx0 < sMaxGx ? gx0 + 1 : sMaxGx;
      sx0Off[x] = gx0 * 3;
      sx1Off[x] = gx1 * 3;
      sfxArr[x] = gx - gx0;
    }
  }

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

    if (hasSpatial && sx0Off && sx1Off && sfxArr && rowDeltas) {
      const so0 = sx0Off[x];
      const so1 = sx1Off[x];
      const sfx = sfxArr[x];
      const invSfx = 1 - sfx;
      const dr = rowDeltas[so0] * invSfx + rowDeltas[so1] * sfx;
      const dg = rowDeltas[so0 + 1] * invSfx + rowDeltas[so1 + 1] * sfx;
      const db = rowDeltas[so0 + 2] * invSfx + rowDeltas[so1 + 2] * sfx;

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

    if (hasSpatial && sDeltas && rowDeltas) {
      let sgy = ((y + 0.5) * invH) * sgh - 0.5;
      if (sgy < 0) sgy = 0;
      else if (sgy > sMaxGy) sgy = sMaxGy;
      const sgy0 = sgy | 0;
      const sgy1 = sgy0 < sMaxGy ? sgy0 + 1 : sMaxGy;
      const sfy = sgy - sgy0;
      const invSfy = 1 - sfy;
      const sRow0 = sgy0 * sgw * 3;
      const sRow1 = sgy1 * sgw * 3;
      for (let i = 0; i < sgw * 3; i++) {
        rowDeltas[i] = sDeltas[sRow0 + i] * invSfy + sDeltas[sRow1 + i] * sfy;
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
