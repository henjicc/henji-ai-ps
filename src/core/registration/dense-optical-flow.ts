import { normalizedLuminance } from "./normalized-luminance";
import { localDeformationStructuralScore } from "./local-deformation";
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
  for (let y = 0; y < height; y++) {
    const ny = (y + 0.5) / height;
    for (let x = 0; x < width; x++) {
      const nx = (x + 0.5) / width;
      const [dx, dy] = sampleOpticalFlowDisplacement(field, nx, ny);
      const sx = clamp(x - dx, 0, width - 1.001);
      const sy = clamp(y - dy, 0, height - 1.001);
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = Math.min(width - 1, x0 + 1);
      const y1 = Math.min(height - 1, y0 + 1);
      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const idx = y * width + x;
      const dstOff = idx * components;
      const o00 = (y0 * width + x0) * components;
      const o10 = (y0 * width + x1) * components;
      const o01 = (y1 * width + x0) * components;
      const o11 = (y1 * width + x1) * components;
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
          validMask[y0 * width + x0] &&
          validMask[y0 * width + x1] &&
          validMask[y1 * width + x0] &&
          validMask[y1 * width + x1]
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

  const scoreBefore = localDeformationStructuralScore(reference, moving);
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
    scoreAfter = localDeformationStructuralScore(reference, warped);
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

function catmullRomWeights(t: number): [number, number, number, number] {
  const t2 = t * t;
  const t3 = t2 * t;
  return [
    -0.5 * t + t2 - 0.5 * t3,
    1 - 2.5 * t2 + 1.5 * t3,
    0.5 * t + 2 * t2 - 1.5 * t3,
    -0.5 * t2 + 0.5 * t3,
  ];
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
  const out = new Uint8Array(src.length);
  if (!field.accepted || width <= 0 || height <= 0) {
    out.set(src);
    return out;
  }

  const scaleX = width / Math.max(1, field.frameWidth);
  const scaleY = height / Math.max(1, field.frameHeight);
  const maxX = width - 1;
  const maxY = height - 1;

  for (let y = 0; y < height; y++) {
    const ny = (y + 0.5) / height;
    const dstRow = y * width * channels;
    for (let x = 0; x < width; x++) {
      const nx = (x + 0.5) / width;
      const [fdx, fdy] = sampleOpticalFlowDisplacement(field, nx, ny);
      const sx = clamp(x - fdx * scaleX, 0, maxX);
      const sy = clamp(y - fdy * scaleY, 0, maxY);
      const ix = Math.floor(sx);
      const iy = Math.floor(sy);
      const wx = catmullRomWeights(sx - ix);
      const wy = catmullRomWeights(sy - iy);

      const x0 = Math.max(0, ix - 1);
      const x1 = clamp(ix, 0, maxX);
      const x2 = Math.min(maxX, ix + 1);
      const x3 = Math.min(maxX, ix + 2);
      const y0 = Math.max(0, iy - 1);
      const y1 = clamp(iy, 0, maxY);
      const y2 = Math.min(maxY, iy + 1);
      const y3 = Math.min(maxY, iy + 2);

      const ys = [y0, y1, y2, y3];
      const xs = [x0, x1, x2, x3];
      const dstOff = dstRow + x * channels;

      if (channels === 4) {
        // Check if the entire 4x4 neighborhood is opaque; only use negative-lobe
        // Catmull-Rom on opaque interiors, falling back to non-negative premultiplied
        // 2x2 bilinear near transparency so alpha edges never ring or spawn ghost pixels.
        let allOpaque = true;
        for (let r = 0; r < 4 && allOpaque; r++) {
          const rowBase = ys[r] * width * 4;
          for (let k = 0; k < 4; k++) {
            if (src[rowBase + xs[k] * 4 + 3] < 255) {
              allOpaque = false;
              break;
            }
          }
        }
        if (allOpaque) {
          for (let c = 0; c < 3; c++) {
            let sum = 0;
            for (let r = 0; r < 4; r++) {
              const rowBase = ys[r] * width * 4 + c;
              const rowVal =
                src[rowBase + xs[0] * 4] * wx[0] +
                src[rowBase + xs[1] * 4] * wx[1] +
                src[rowBase + xs[2] * 4] * wx[2] +
                src[rowBase + xs[3] * 4] * wx[3];
              sum += rowVal * wy[r];
            }
            out[dstOff + c] = Math.round(clamp(sum, 0, 255));
          }
          out[dstOff + 3] = 255;
        } else {
          const fx = clamp(sx - ix, 0, 1);
          const fy = clamp(sy - iy, 0, 1);
          const invFx = 1 - fx;
          const invFy = 1 - fy;
          const w00 = invFx * invFy;
          const w10 = fx * invFy;
          const w01 = invFx * fy;
          const w11 = fx * fy;
          const i00 = (y1 * width + x1) * 4;
          const i10 = (y1 * width + x2) * 4;
          const i01 = (y2 * width + x1) * 4;
          const i11 = (y2 * width + x2) * 4;
          const a00 = src[i00 + 3];
          const a10 = src[i10 + 3];
          const a01 = src[i01 + 3];
          const a11 = src[i11 + 3];
          const alphaSum = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
          if (alphaSum >= 0.5) {
            const invAlpha = 1 / alphaSum;
            for (let c = 0; c < 3; c++) {
              const premult =
                src[i00 + c] * a00 * w00 +
                src[i10 + c] * a10 * w10 +
                src[i01 + c] * a01 * w01 +
                src[i11 + c] * a11 * w11;
              out[dstOff + c] = Math.round(clamp(premult * invAlpha, 0, 255));
            }
            out[dstOff + 3] = Math.round(clamp(alphaSum, 0, 255));
          } else {
            out[dstOff] = 0;
            out[dstOff + 1] = 0;
            out[dstOff + 2] = 0;
            out[dstOff + 3] = 0;
          }
        }
      } else {
        for (let c = 0; c < channels; c++) {
          let sum = 0;
          for (let r = 0; r < 4; r++) {
            const rowBase = ys[r] * width * channels + c;
            const rowVal =
              src[rowBase + xs[0] * channels] * wx[0] +
              src[rowBase + xs[1] * channels] * wx[1] +
              src[rowBase + xs[2] * channels] * wx[2] +
              src[rowBase + xs[3] * channels] * wx[3];
            sum += rowVal * wy[r];
          }
          out[dstOff + c] = Math.round(clamp(sum, 0, 255));
        }
      }
    }
  }
  return out;
}
