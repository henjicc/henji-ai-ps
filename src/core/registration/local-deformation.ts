import { normalizedLuminance } from "./normalized-luminance";
import type { RegistrationFrame } from "./types";

export interface LocalDeformationPoint {
  u: number;
  v: number;
  dx: number;
  dy: number;
  score: number;
  zeroScore: number;
  texture: number;
  validFraction: number;
  accepted: boolean;
}

export interface BezierControlOffset {
  dx: number;
  dy: number;
}

export interface LocalDeformationResult {
  success: boolean;
  columns: number;
  rows: number;
  points: LocalDeformationPoint[];
  /** 16 row-major Bicubic Bezier control-point offsets (uOrder=4, vOrder=4)
   * matching Photoshop's customEnvelopeWarp basis exactly. */
  bezierControls?: BezierControlOffset[];
  acceptedPoints: number;
  coverage: number;
  scoreBefore: number;
  scoreAfter: number;
  scoreGain: number;
  maxDisplacement: number;
  roughness: number;
  removedTranslationX: number;
  removedTranslationY: number;
  removedScaleX: number;
  removedScaleY: number;
  reason?: string;
}

export interface StructuralImage {
  width: number;
  height: number;
  gx: Float32Array;
  gy: Float32Array;
  mag: Float32Array;
  validMask?: Uint8Array;
}

export interface LocalDeformationStructuralOptions {
  referenceStructural?: StructuralImage;
  movingStructural?: StructuralImage;
}

const GRID_COLUMNS = 4;
const GRID_ROWS = 4;
const MIN_ACCEPTED_POINTS = 6;
const MIN_LOCAL_SCORE = 0.8;
const MIN_LOCAL_GAIN = 0.0005;
const MIN_TEXTURE = 0.018;
const MIN_GLOBAL_GAIN = 0.00075;
const MIN_VALID_PATCH_FRACTION = 0.5;
const LOCAL_DEFORMATION_ANALYSIS_MAX_EDGE = 512;
const EARLY_EXIT_MEDIAN_DISPLACEMENT = 0.2;
const EARLY_EXIT_MAX_DISPLACEMENT = 0.45;

/** Cubic Bernstein basis polynomials for Photoshop's 4x4 customEnvelopeWarp. */
export function bernstein3(t: number): [number, number, number, number] {
  const s = 1 - t;
  return [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t];
}

/** Exact inverse of the 4x4 cubic Bernstein evaluation matrix at t = [0, 1/3, 2/3, 1].
 * Maps 4x4 surface sample values back to exact Bezier control points. */
export const BERNSTEIN3_INVERSE: readonly (readonly [
  number,
  number,
  number,
  number,
])[] = [
  [1, 0, 0, 0],
  [-5 / 6, 3, -3 / 2, 1 / 3],
  [1 / 3, -3 / 2, 3, -5 / 6],
  [0, 0, 0, 1],
];

/** Convert 4x4 surface displacement samples at u,v in {0, 1/3, 2/3, 1} into
 * exact 4x4 Bicubic Bezier control point offsets via separable B^-1 * D * (B^-1)^T. */
export function surfaceGridToBezierControls(
  surfaceSamples: readonly BezierControlOffset[],
): BezierControlOffset[] {
  if (surfaceSamples.length !== 16) {
    return surfaceSamples.map((p) => ({ dx: p.dx, dy: p.dy }));
  }
  const tmpX = new Float64Array(16);
  const tmpY = new Float64Array(16);
  // Step 1: apply B^-1 along rows (u direction).
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      let sx = 0;
      let sy = 0;
      for (let k = 0; k < 4; k++) {
        const w = BERNSTEIN3_INVERSE[col][k];
        const pt = surfaceSamples[row * 4 + k];
        sx += w * pt.dx;
        sy += w * pt.dy;
      }
      tmpX[row * 4 + col] = sx;
      tmpY[row * 4 + col] = sy;
    }
  }
  // Step 2: apply B^-1 along columns (v direction).
  const controls: BezierControlOffset[] = new Array(16);
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      let sx = 0;
      let sy = 0;
      for (let k = 0; k < 4; k++) {
        const w = BERNSTEIN3_INVERSE[row][k];
        sx += w * tmpX[k * 4 + col];
        sy += w * tmpY[k * 4 + col];
      }
      controls[row * 4 + col] = { dx: sx, dy: sy };
    }
  }
  return controls;
}

/** Evaluate a 4x4 Bicubic Bezier displacement field at normalized (u, v) in [0, 1]^2. */
export function evaluateBezierDisplacement(
  controls: readonly BezierControlOffset[],
  u: number,
  v: number,
): { dx: number; dy: number } {
  const cu = Math.max(0, Math.min(1, u));
  const cv = Math.max(0, Math.min(1, v));
  const bu = bernstein3(cu);
  const bv = bernstein3(cv);
  let dx = 0;
  let dy = 0;
  for (let row = 0; row < 4; row++) {
    const wv = bv[row];
    for (let col = 0; col < 4; col++) {
      const w = wv * bu[col];
      const ctrl = controls[row * 4 + col];
      dx += w * ctrl.dx;
      dy += w * ctrl.dy;
    }
  }
  return { dx, dy };
}

function solveLinear16(mat: Float64Array, rhs: Float64Array): Float64Array | null {
  const n = 16;
  const a = new Float64Array(mat);
  const b = new Float64Array(rhs);
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(a[col * n + col]);
    for (let row = col + 1; row < n; row++) {
      const v = Math.abs(a[row * n + col]);
      if (v > pivotAbs) {
        pivotAbs = v;
        pivotRow = row;
      }
    }
    if (pivotAbs < 1e-11) return null;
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
      const f = a[row * n + col] / diag;
      if (f === 0) continue;
      for (let k = col + 1; k < n; k++) {
        a[row * n + k] -= f * a[col * n + k];
      }
      b[row] -= f * b[col];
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

/** Fit 16 Bicubic Bezier control-point offsets directly from measured patch
 * displacements at their TRUE normalized (u, v) image coordinates, with
 * thin-plate bending smoothness + mild damping so edges extrapolate cleanly. */
function fitBezierControls(
  points: readonly LocalDeformationPoint[],
): BezierControlOffset[] | null {
  const accepted = points.filter((point) => point.accepted);
  if (accepted.length < MIN_ACCEPTED_POINTS) return null;

  const mat = new Float64Array(16 * 16);
  const rhsX = new Float64Array(16);
  const rhsY = new Float64Array(16);
  const basis = new Float64Array(16);
  let totalW = 0;

  for (const pt of accepted) {
    const bu = bernstein3(Math.max(0, Math.min(1, pt.u)));
    const bv = bernstein3(Math.max(0, Math.min(1, pt.v)));
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        basis[r * 4 + c] = bv[r] * bu[c];
      }
    }
    const w = Math.max(
      0.05,
      Math.max(0.001, pt.score - pt.zeroScore) *
        Math.max(0.05, pt.texture) *
        pt.validFraction,
    );
    totalW += w;
    for (let i = 0; i < 16; i++) {
      const wi = w * basis[i];
      rhsX[i] += wi * pt.dx;
      rhsY[i] += wi * pt.dy;
      for (let j = i; j < 16; j++) {
        mat[i * 16 + j] += wi * basis[j];
      }
    }
  }
  if (totalW <= 1e-9) return null;
  for (let i = 0; i < 16; i++) {
    for (let j = 0; j < i; j++) {
      mat[i * 16 + j] = mat[j * 16 + i];
    }
  }

  // First-order + second-order thin-plate smoothness penalty on control lattice.
  const addStencil = (entries: Array<[number, number]>, lambda: number) => {
    for (const [r, vr] of entries) {
      for (const [c, vc] of entries) {
        mat[r * 16 + c] += lambda * vr * vc;
      }
    }
  };

  const lambdaBend = totalW * 0.045;
  const lambdaSlope = totalW * 0.008;
  const lambdaDamp = totalW * 0.002;

  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      const idx = r * 4 + c;
      mat[idx * 16 + idx] += lambdaDamp;
      if (c + 1 < 4) addStencil([[idx, 1], [idx + 1, -1]], lambdaSlope);
      if (r + 1 < 4) addStencil([[idx, 1], [idx + 4, -1]], lambdaSlope);
      if (c >= 1 && c <= 2) {
        addStencil([[idx - 1, 1], [idx, -2], [idx + 1, 1]], lambdaBend);
      }
      if (r >= 1 && r <= 2) {
        addStencil([[idx - 4, 1], [idx, -2], [idx + 4, 1]], lambdaBend);
      }
      if (r + 1 < 4 && c + 1 < 4) {
        addStencil(
          [
            [idx, 1],
            [idx + 1, -1],
            [idx + 4, -1],
            [idx + 5, 1],
          ],
          lambdaBend * 0.6,
        );
      }
    }
  }

  const solvedX = solveLinear16(mat, rhsX);
  const solvedY = solveLinear16(mat, rhsY);
  if (!solvedX || !solvedY) return null;

  const controls: BezierControlOffset[] = new Array(16);
  for (let i = 0; i < 16; i++) {
    controls[i] = { dx: solvedX[i], dy: solvedY[i] };
  }
  return controls;
}

const INV_MASK_WEIGHT_3X3 = new Float32Array([0, 1, 0.5, 1 / 3, 0.25]);

function smoothGray3x3(
  gray: Float32Array,
  width: number,
  height: number,
  validMask?: Uint8Array,
): Float32Array {
  if (width < 6 || height < 6) return gray;
  const out = new Float32Array(width * height);
  let prevH = new Float32Array(width);
  let currH = new Float32Array(width);
  let nextH = new Float32Array(width);
  const lastX = width - 1;

  if (!validMask) {
    currH[0] = (gray[0] * 3 + gray[1]) * 0.25;
    for (let x = 1; x < lastX; x++) {
      currH[x] = (gray[x - 1] + gray[x] * 2 + gray[x + 1]) * 0.25;
    }
    currH[lastX] = (gray[lastX - 1] + gray[lastX] * 3) * 0.25;
    prevH.set(currH);

    for (let y = 0; y < height; y++) {
      if (y + 1 < height) {
        const nextRow = (y + 1) * width;
        nextH[0] = (gray[nextRow] * 3 + gray[nextRow + 1]) * 0.25;
        for (let x = 1; x < lastX; x++) {
          const idx = nextRow + x;
          nextH[x] = (gray[idx - 1] + gray[idx] * 2 + gray[idx + 1]) * 0.25;
        }
        const last = nextRow + lastX;
        nextH[lastX] = (gray[last - 1] + gray[last] * 3) * 0.25;
      } else {
        nextH = currH;
      }
      const row = y * width;
      for (let x = 0; x < width; x++) {
        out[row + x] = (prevH[x] + currH[x] * 2 + nextH[x]) * 0.25;
      }
      const tmp = prevH;
      prevH = currH;
      currH = nextH;
      nextH = tmp;
    }
    return out;
  }

  for (let x = 0; x < width; x++) {
    if (!validMask[x]) continue;
    const l = x > 0 ? x - 1 : x;
    const r = x < lastX ? x + 1 : x;
    const wl = validMask[l] ? 1 : 0;
    const wr = validMask[r] ? 1 : 0;
    currH[x] =
      (gray[l] * wl + gray[x] * 2 + gray[r] * wr) *
      INV_MASK_WEIGHT_3X3[wl + 2 + wr];
  }
  prevH.set(currH);

  for (let y = 0; y < height; y++) {
    const yUp = y > 0 ? y - 1 : 0;
    const yDn = y + 1 < height ? y + 1 : y;
    if (y + 1 < height) {
      const nextRow = (y + 1) * width;
      for (let x = 0; x < width; x++) {
        const idx = nextRow + x;
        if (!validMask[idx]) {
          nextH[x] = 0;
          continue;
        }
        const l = x > 0 ? idx - 1 : idx;
        const r = x < lastX ? idx + 1 : idx;
        const wl = validMask[l] ? 1 : 0;
        const wr = validMask[r] ? 1 : 0;
        nextH[x] =
          (gray[l] * wl + gray[idx] * 2 + gray[r] * wr) *
          INV_MASK_WEIGHT_3X3[wl + 2 + wr];
      }
    } else {
      nextH = currH;
    }
    const row = y * width;
    const uRow = yUp * width;
    const dRow = yDn * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (!validMask[idx]) continue;
      const wu = validMask[uRow + x] ? 1 : 0;
      const wd = validMask[dRow + x] ? 1 : 0;
      out[idx] =
        (prevH[x] * wu + currH[x] * 2 + nextH[x] * wd) *
        INV_MASK_WEIGHT_3X3[wu + 2 + wd];
    }
    const tmp = prevH;
    prevH = currH;
    currH = nextH;
    nextH = tmp;
  }
  return out;
}

/** Build a normalized signed 2D gradient representation that can be reused
 * across repeated structural score evaluations and local deformation fits. */
export function buildStructuralImage(frame: RegistrationFrame): StructuralImage {
  const { width, height, validMask } = frame;
  const gray = smoothGray3x3(
    normalizedLuminance(frame),
    width,
    height,
    validMask,
  );
  const count = width * height;
  const gx = new Float32Array(count);
  const gy = new Float32Array(count);
  const mag = new Float32Array(count);
  let sqSum = 0;
  let validCount = 0;
  if (!validMask) {
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const index = row + x;
        const dx = (gray[index + 1] - gray[index - 1]) * 0.5;
        const dy = (gray[index + width] - gray[index - width]) * 0.5;
        const mSq = dx * dx + dy * dy;
        gx[index] = dx;
        gy[index] = dy;
        mag[index] = Math.sqrt(mSq);
        sqSum += mSq;
      }
    }
    validCount = Math.max(0, (width - 2) * (height - 2));
  } else {
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const index = row + x;
        if (!validMask[index]) continue;
        const dx = (gray[index + 1] - gray[index - 1]) * 0.5;
        const dy = (gray[index + width] - gray[index - width]) * 0.5;
        const mSq = dx * dx + dy * dy;
        gx[index] = dx;
        gy[index] = dy;
        mag[index] = Math.sqrt(mSq);
        sqSum += mSq;
        validCount++;
      }
    }
  }
  const rms = Math.sqrt(sqSum / Math.max(1, validCount));
  // 6-sigma robust RMS normalizer keeps signed gradient vectors on the same [0, 1]
  // scale as legacy max-normalized gradients while staying immune to edit-edge spikes.
  const normalizer = Math.max(0.25, rms * 6.0);
  const invNormalizer = 1 / normalizer;
  for (let index = 0; index < count; index++) {
    const m = mag[index];
    if (m <= 0) continue;
    if (m > normalizer) {
      const scale = 1 / m;
      gx[index] *= scale;
      gy[index] *= scale;
      mag[index] = 1;
    } else {
      gx[index] *= invNormalizer;
      gy[index] *= invNormalizer;
      mag[index] = m * invNormalizer;
    }
  }
  return {
    width,
    height,
    gx,
    gy,
    mag,
    validMask,
  };
}

function patchScore(
  reference: StructuralImage,
  moving: StructuralImage,
  centerX: number,
  centerY: number,
  radius: number,
  dx: number,
  dy: number,
  stride: number,
): { score: number; texture: number; samples: number; validFraction: number } {
  const refW = reference.width;
  const refH = reference.height;
  const movW = moving.width;
  const movH = moving.height;
  const maxMovX = movW - 1;
  const maxMovY = movH - 1;
  const refGx = reference.gx;
  const refGy = reference.gy;
  const refMag = reference.mag;
  const refMask = reference.validMask;
  const movGx = moving.gx;
  const movGy = moving.gy;
  const movMag = moving.mag;
  const movMask = moving.validMask;

  // Constant shift across all integer (x, y) inside the patch lets us hoist
  // the bilinear weights outside the pixel loop and fast-path integer shifts.
  const shiftX = Math.floor(-dx);
  const shiftY = Math.floor(-dy);
  const fx = -dx - shiftX;
  const fy = -dy - shiftY;
  const isIntegerShift = fx === 0 && fy === 0;
  const invFx = 1 - fx;
  const invFy = 1 - fy;
  const w00 = invFx * invFy;
  const w10 = fx * invFy;
  const w01 = invFx * fy;
  const w11 = fx * fy;

  const yEnd = centerY + radius;
  const xEnd = centerX + radius;
  const xBegin = centerX - radius;
  const yBegin = centerY - radius;

  let weightedError = 0;
  let weightSum = 0;
  let textureSum = 0;
  let samples = 0;
  let possibleSamples = 0;
  const huberThreshSq = 0.0256; // 0.16 * 0.16

  if (isIntegerShift && !refMask && !movMask) {
    for (let y = yBegin; y <= yEnd; y += stride) {
      if (y < 1 || y >= refH - 1) continue;
      const y0 = y + shiftY;
      const yInBounds = y0 >= 0 && y0 < maxMovY;
      const refRow = y * refW;
      const movRow0 = y0 * movW;
      for (let x = xBegin; x <= xEnd; x += stride) {
        if (x < 1 || x >= refW - 1) continue;
        possibleSamples++;
        if (!yInBounds) continue;
        const x0 = x + shiftX;
        if (x0 < 0 || x0 >= maxMovX) continue;
        const index = refRow + x;
        const i00 = movRow0 + x0;
        const ex = refGx[index] - movGx[i00];
        const ey = refGy[index] - movGy[i00];
        const resSq = ex * ex + ey * ey;
        const robustWeight =
          resSq <= huberThreshSq ? 1 : 0.16 / Math.sqrt(resSq);
        const rMag = refMag[index];
        const mmag = movMag[i00];
        const structureWeight = 0.04 + (rMag > mmag ? rMag : mmag);
        const weight = robustWeight * structureWeight;
        weightedError += weight * resSq;
        weightSum += weight;
        textureSum += rMag;
        samples++;
      }
    }
  } else {
    for (let y = yBegin; y <= yEnd; y += stride) {
      if (y < 1 || y >= refH - 1) continue;
      const refRow = y * refW;
      const y0 = y + shiftY;
      const yInBounds = y0 >= 0 && y0 < maxMovY;
      const movRow0 = y0 * movW;
      const movRow1 = movRow0 + movW;
      for (let x = xBegin; x <= xEnd; x += stride) {
        if (x < 1 || x >= refW - 1) continue;
        possibleSamples++;
        if (!yInBounds) continue;
        const index = refRow + x;
        if (refMask && !refMask[index]) continue;
        const x0 = x + shiftX;
        if (x0 < 0 || x0 >= maxMovX) continue;
        const i00 = movRow0 + x0;
        const i10 = i00 + 1;
        const i01 = movRow1 + x0;
        const i11 = i01 + 1;
        if (
          movMask &&
          (!movMask[i00] || !movMask[i10] || !movMask[i01] || !movMask[i11])
        ) {
          continue;
        }

        let mgx: number;
        let mgy: number;
        let mmag: number;
        if (isIntegerShift) {
          mgx = movGx[i00];
          mgy = movGy[i00];
          mmag = movMag[i00];
        } else {
          mgx =
            movGx[i00] * w00 +
            movGx[i10] * w10 +
            movGx[i01] * w01 +
            movGx[i11] * w11;
          mgy =
            movGy[i00] * w00 +
            movGy[i10] * w10 +
            movGy[i01] * w01 +
            movGy[i11] * w11;
          mmag =
            movMag[i00] * w00 +
            movMag[i10] * w10 +
            movMag[i01] * w01 +
            movMag[i11] * w11;
        }

        const ex = refGx[index] - mgx;
        const ey = refGy[index] - mgy;
        const resSq = ex * ex + ey * ey;
        const robustWeight =
          resSq <= huberThreshSq ? 1 : 0.16 / Math.sqrt(resSq);
        const rMag = refMag[index];
        const structureWeight = 0.04 + (rMag > mmag ? rMag : mmag);
        const weight = robustWeight * structureWeight;
        weightedError += weight * resSq;
        weightSum += weight;
        textureSum += rMag;
        samples++;
      }
    }
  }
  if (samples < 64 || weightSum <= 0) {
    return {
      score: -Infinity,
      texture: 0,
      samples,
      validFraction: samples / Math.max(1, possibleSamples),
    };
  }
  return {
    score: 1 - Math.sqrt(weightedError / weightSum),
    texture: textureSum / samples,
    samples,
    validFraction: samples / Math.max(1, possibleSamples),
  };
}

function searchLocalTranslation(
  reference: StructuralImage,
  moving: StructuralImage,
  centerX: number,
  centerY: number,
  radius: number,
  searchRadius: number,
): Omit<LocalDeformationPoint, "u" | "v"> {
  const baseStride = radius >= 24 ? 2 : 1;
  const zero = patchScore(
    reference,
    moving,
    centerX,
    centerY,
    radius,
    0,
    0,
    baseStride,
  );
  if (
    !Number.isFinite(zero.score) ||
    zero.texture < MIN_TEXTURE ||
    zero.validFraction < MIN_VALID_PATCH_FRACTION
  ) {
    return {
      dx: 0,
      dy: 0,
      score: zero.score,
      zeroScore: zero.score,
      texture: zero.texture,
      validFraction: zero.validFraction,
      accepted: false,
    };
  }

  // Stage 1: Coarse 2px step scan with larger pixel stride (3-4 for larger patches).
  const coarseStride = radius >= 36 ? 4 : radius >= 24 ? 3 : 2;
  const evenRadius = searchRadius % 2 === 0 ? searchRadius : searchRadius - 1;
  let coarseDx = 0;
  let coarseDy = 0;
  let coarseBestScore = -Infinity;
  for (let dy = -evenRadius; dy <= evenRadius; dy += 2) {
    for (let dx = -evenRadius; dx <= evenRadius; dx += 2) {
      const s = patchScore(
        reference,
        moving,
        centerX,
        centerY,
        radius,
        dx,
        dy,
        coarseStride,
      ).score;
      if (s > coarseBestScore) {
        coarseBestScore = s;
        coarseDx = dx;
        coarseDy = dy;
      }
    }
  }

  // Stage 2: Fine integer search at baseStride around the coarse peak with a
  // cache so neighbors are never evaluated twice and are reused for parabolic fit.
  const span = searchRadius * 2 + 1;
  const intScores = new Float64Array(span * span);
  intScores.fill(Number.NaN);
  const intIdx = (dx: number, dy: number) =>
    (dy + searchRadius) * span + (dx + searchRadius);
  intScores[intIdx(0, 0)] = zero.score;

  const evalInt = (dx: number, dy: number): number => {
    if (Math.abs(dx) > searchRadius || Math.abs(dy) > searchRadius) {
      return -Infinity;
    }
    const idx = intIdx(dx, dy);
    const cached = intScores[idx];
    if (!Number.isNaN(cached)) return cached;
    const score = patchScore(
      reference,
      moving,
      centerX,
      centerY,
      radius,
      dx,
      dy,
      baseStride,
    ).score;
    intScores[idx] = score;
    return score;
  };

  let bestDx = 0;
  let bestDy = 0;
  let bestScore = zero.score;
  let searchCx = coarseDx;
  let searchCy = coarseDy;
  for (let pass = 0; pass < 3; pass++) {
    let moved = false;
    for (let dy = searchCy - 1; dy <= searchCy + 1; dy++) {
      for (let dx = searchCx - 1; dx <= searchCx + 1; dx++) {
        const s = evalInt(dx, dy);
        if (s > bestScore) {
          bestScore = s;
          bestDx = dx;
          bestDy = dy;
          moved = true;
        }
      }
    }
    if (!moved || (bestDx === searchCx && bestDy === searchCy)) break;
    searchCx = bestDx;
    searchCy = bestDy;
  }

  // Stage 3: Parabolic sub-pixel jump from integer peak + 3-level shrinking
  // compass refinement (0.25 -> 0.125 -> 0.0625) + final parabolic polish.
  const clampShift = (v: number) =>
    Math.max(-searchRadius, Math.min(searchRadius, v));
  const evalSub = (dx: number, dy: number): number => {
    if (Math.abs(dx) > searchRadius || Math.abs(dy) > searchRadius) {
      return -Infinity;
    }
    return patchScore(
      reference,
      moving,
      centerX,
      centerY,
      radius,
      dx,
      dy,
      baseStride,
    ).score;
  };

  const intPeakX = bestDx;
  const intPeakY = bestDy;
  const sL = evalInt(intPeakX - 1, intPeakY);
  const sR = evalInt(intPeakX + 1, intPeakY);
  const sU = evalInt(intPeakX, intPeakY - 1);
  const sD = evalInt(intPeakX, intPeakY + 1);
  let pDx = 0;
  let pDy = 0;
  if (Number.isFinite(sL) && Number.isFinite(sR)) {
    const denX = sL - 2 * bestScore + sR;
    if (denX < -1e-7) {
      pDx = Math.max(-0.5, Math.min(0.5, (0.5 * (sL - sR)) / denX));
    }
  }
  if (Number.isFinite(sU) && Number.isFinite(sD)) {
    const denY = sU - 2 * bestScore + sD;
    if (denY < -1e-7) {
      pDy = Math.max(-0.5, Math.min(0.5, (0.5 * (sU - sD)) / denY));
    }
  }
  if (pDx !== 0 || pDy !== 0) {
    const candX = clampShift(intPeakX + pDx);
    const candY = clampShift(intPeakY + pDy);
    const sParab = evalSub(candX, candY);
    if (sParab > bestScore) {
      bestScore = sParab;
      bestDx = candX;
      bestDy = candY;
    }
  }

  const steps = [0.25, 0.125, 0.0625];
  for (let si = 0; si < steps.length; si++) {
    const step = steps[si];
    const originX = bestDx;
    const originY = bestDy;
    const sXm = evalSub(originX - step, originY);
    const sXp = evalSub(originX + step, originY);
    const sYm = evalSub(originX, originY - step);
    const sYp = evalSub(originX, originY + step);

    let nextX = originX;
    let nextY = originY;
    let nextScore = bestScore;
    let stepX = 0;
    let stepY = 0;

    if (sXm > nextScore) {
      nextScore = sXm;
      nextX = originX - step;
      nextY = originY;
    }
    if (sXp > nextScore) {
      nextScore = sXp;
      nextX = originX + step;
      nextY = originY;
    }
    if (sXm > bestScore || sXp > bestScore) {
      stepX = sXp >= sXm ? step : -step;
    }

    if (sYm > nextScore) {
      nextScore = sYm;
      nextX = originX;
      nextY = originY - step;
    }
    if (sYp > nextScore) {
      nextScore = sYp;
      nextX = originX;
      nextY = originY + step;
    }
    if (sYm > bestScore || sYp > bestScore) {
      stepY = sYp >= sYm ? step : -step;
    }

    if (stepX !== 0 && stepY !== 0) {
      const diagX = originX + stepX;
      const diagY = originY + stepY;
      const sDiag = evalSub(diagX, diagY);
      if (sDiag > nextScore) {
        nextScore = sDiag;
        nextX = diagX;
        nextY = diagY;
      }
    }

    if (nextScore > bestScore) {
      bestScore = nextScore;
      bestDx = nextX;
      bestDy = nextY;
    } else if (si === steps.length - 1) {
      // Peak sits strictly inside [-step, +step]; fit final 1D parabola for <0.01px polish.
      let fineDx = 0;
      let fineDy = 0;
      if (Number.isFinite(sXm) && Number.isFinite(sXp)) {
        const denX = sXm - 2 * bestScore + sXp;
        if (denX < -1e-8) {
          fineDx =
            Math.max(-0.5, Math.min(0.5, (0.5 * (sXm - sXp)) / denX)) * step;
        }
      }
      if (Number.isFinite(sYm) && Number.isFinite(sYp)) {
        const denY = sYm - 2 * bestScore + sYp;
        if (denY < -1e-8) {
          fineDy =
            Math.max(-0.5, Math.min(0.5, (0.5 * (sYm - sYp)) / denY)) * step;
        }
      }
      if (fineDx !== 0 || fineDy !== 0) {
        const candX = clampShift(originX + fineDx);
        const candY = clampShift(originY + fineDy);
        const sPolish = evalSub(candX, candY);
        if (sPolish > bestScore) {
          bestScore = sPolish;
          bestDx = candX;
          bestDy = candY;
        }
      }
    }
  }

  const gain = bestScore - zero.score;
  return {
    dx: bestDx,
    dy: bestDy,
    score: bestScore,
    zeroScore: zero.score,
    texture: zero.texture,
    validFraction: zero.validFraction,
    accepted:
      Number.isFinite(bestScore) &&
      bestScore >= MIN_LOCAL_SCORE &&
      gain >= MIN_LOCAL_GAIN &&
      zero.texture >= MIN_TEXTURE &&
      zero.validFraction >= MIN_VALID_PATCH_FRACTION,
  };
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

interface RemovedGlobalComponent {
  translationX: number;
  translationY: number;
  scaleX: number;
  scaleY: number;
}

function weightedLine(
  points: LocalDeformationPoint[],
  coordinate: (point: LocalDeformationPoint) => number,
  value: (point: LocalDeformationPoint) => number,
): { intercept: number; slope: number } {
  let weightSum = 0;
  let xSum = 0;
  let ySum = 0;
  let xxSum = 0;
  let xySum = 0;
  for (const point of points) {
    const x = coordinate(point);
    const y = value(point);
    const weight = Math.max(
      0.01,
      (point.score - point.zeroScore) * Math.max(point.texture, 0.01),
    );
    weightSum += weight;
    xSum += weight * x;
    ySum += weight * y;
    xxSum += weight * x * x;
    xySum += weight * x * y;
  }
  if (weightSum <= 0) return { intercept: 0, slope: 0 };
  const denominator = weightSum * xxSum - xSum * xSum;
  const slope =
    Math.abs(denominator) > 1e-9
      ? (weightSum * xySum - xSum * ySum) / denominator
      : 0;
  return { intercept: (ySum - slope * xSum) / weightSum, slope };
}

/** Global registration owns pure translation and independent X/Y scale.
 * Remove those components before fitting the 4x4 Bezier mesh so local Warp
 * focuses purely on micro-rotation, shear, perspective tilt, and smooth distortion. */
function removeGlobalComponent(
  points: LocalDeformationPoint[],
): RemovedGlobalComponent {
  const accepted = points.filter((point) => point.accepted);
  if (accepted.length < 4) {
    return { translationX: 0, translationY: 0, scaleX: 0, scaleY: 0 };
  }
  const horizontal = weightedLine(
    accepted,
    (point) => point.u - 0.5,
    (point) => point.dx,
  );
  const vertical = weightedLine(
    accepted,
    (point) => point.v - 0.5,
    (point) => point.dy,
  );
  for (const point of points) {
    point.dx -= horizontal.intercept + horizontal.slope * (point.u - 0.5);
    point.dy -= vertical.intercept + vertical.slope * (point.v - 0.5);
  }
  return {
    translationX: horizontal.intercept,
    translationY: vertical.intercept,
    scaleX: horizontal.slope,
    scaleY: vertical.slope,
  };
}

/** Sample the local deformation displacement at normalized (u, v) in [0, 1]^2.
 * Uses the exact Bicubic Bezier surface when bezierControls are available
 * (matching Photoshop's customEnvelopeWarp), falling back to bilinear grid
 * interpolation for legacy callers/mocks. */
export function sampleLocalDeformation(
  deformation: Pick<
    LocalDeformationResult,
    "columns" | "rows" | "points" | "bezierControls"
  >,
  u: number,
  v: number,
): { dx: number; dy: number } {
  if (deformation.bezierControls?.length === 16) {
    return evaluateBezierDisplacement(deformation.bezierControls, u, v);
  }
  const x = Math.max(
    0,
    Math.min(deformation.columns - 1, u * (deformation.columns - 1)),
  );
  const y = Math.max(
    0,
    Math.min(deformation.rows - 1, v * (deformation.rows - 1)),
  );
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(deformation.columns - 1, x0 + 1);
  const y1 = Math.min(deformation.rows - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const point = (column: number, row: number) =>
    deformation.points[row * deformation.columns + column];
  const p00 = point(x0, y0);
  const p10 = point(x1, y0);
  const p01 = point(x0, y1);
  const p11 = point(x1, y1);
  const interpolate = (key: "dx" | "dy") => {
    const top = p00[key] * (1 - fx) + p10[key] * fx;
    const bottom = p01[key] * (1 - fx) + p11[key] * fx;
    return top * (1 - fy) + bottom * fy;
  };
  return { dx: interpolate("dx"), dy: interpolate("dy") };
}

function globalScore(
  reference: StructuralImage,
  moving: StructuralImage,
  deformation?: Pick<
    LocalDeformationResult,
    "columns" | "rows" | "points" | "bezierControls"
  >,
): number {
  const refW = reference.width;
  const refH = reference.height;
  const movW = moving.width;
  const movH = moving.height;
  const maxMovX = movW - 1;
  const maxMovY = movH - 1;
  const refGx = reference.gx;
  const refGy = reference.gy;
  const refMag = reference.mag;
  const refMask = reference.validMask;
  const movGx = moving.gx;
  const movGy = moving.gy;
  const movMag = moving.mag;
  const movMask = moving.validMask;

  const stride = Math.max(2, Math.floor(Math.max(refW, refH) / 600));
  const invSpanX = refW > 1 ? 1 / (refW - 1) : 0;
  const invSpanY = refH > 1 ? 1 / (refH - 1) : 0;
  const controls =
    deformation?.bezierControls?.length === 16
      ? deformation.bezierControls
      : null;

  let weightedError = 0;
  let weightSum = 0;
  let samples = 0;

  for (let y = 2; y < refH - 2; y += stride) {
    const refRow = y * refW;
    let cx0 = 0;
    let cx1 = 0;
    let cx2 = 0;
    let cx3 = 0;
    let cy0 = 0;
    let cy1 = 0;
    let cy2 = 0;
    let cy3 = 0;
    const v = y * invSpanY;
    if (controls) {
      const sv = 1 - v;
      const bv0 = sv * sv * sv;
      const bv1 = 3 * sv * sv * v;
      const bv2 = 3 * sv * v * v;
      const bv3 = v * v * v;
      cx0 =
        bv0 * controls[0].dx +
        bv1 * controls[4].dx +
        bv2 * controls[8].dx +
        bv3 * controls[12].dx;
      cx1 =
        bv0 * controls[1].dx +
        bv1 * controls[5].dx +
        bv2 * controls[9].dx +
        bv3 * controls[13].dx;
      cx2 =
        bv0 * controls[2].dx +
        bv1 * controls[6].dx +
        bv2 * controls[10].dx +
        bv3 * controls[14].dx;
      cx3 =
        bv0 * controls[3].dx +
        bv1 * controls[7].dx +
        bv2 * controls[11].dx +
        bv3 * controls[15].dx;
      cy0 =
        bv0 * controls[0].dy +
        bv1 * controls[4].dy +
        bv2 * controls[8].dy +
        bv3 * controls[12].dy;
      cy1 =
        bv0 * controls[1].dy +
        bv1 * controls[5].dy +
        bv2 * controls[9].dy +
        bv3 * controls[13].dy;
      cy2 =
        bv0 * controls[2].dy +
        bv1 * controls[6].dy +
        bv2 * controls[10].dy +
        bv3 * controls[14].dy;
      cy3 =
        bv0 * controls[3].dy +
        bv1 * controls[7].dy +
        bv2 * controls[11].dy +
        bv3 * controls[15].dy;
    }

    for (let x = 2; x < refW - 2; x += stride) {
      const index = refRow + x;
      if (refMask && !refMask[index]) continue;
      let mx: number;
      let my: number;
      if (controls) {
        const u = x * invSpanX;
        const su = 1 - u;
        const bu0 = su * su * su;
        const bu1 = 3 * su * su * u;
        const bu2 = 3 * su * u * u;
        const bu3 = u * u * u;
        mx = x - (cx0 * bu0 + cx1 * bu1 + cx2 * bu2 + cx3 * bu3);
        my = y - (cy0 * bu0 + cy1 * bu1 + cy2 * bu2 + cy3 * bu3);
      } else if (deformation) {
        const disp = sampleLocalDeformation(deformation, x * invSpanX, v);
        mx = x - disp.dx;
        my = y - disp.dy;
      } else {
        mx = x;
        my = y;
      }

      const x0 = Math.floor(mx);
      const y0 = Math.floor(my);
      if (x0 < 0 || y0 < 0 || x0 >= maxMovX || y0 >= maxMovY) continue;
      const i00 = y0 * movW + x0;
      const i10 = i00 + 1;
      const i01 = i00 + movW;
      const i11 = i01 + 1;
      if (
        movMask &&
        (!movMask[i00] || !movMask[i10] || !movMask[i01] || !movMask[i11])
      ) {
        continue;
      }

      let mgx: number;
      let mgy: number;
      let mmag: number;
      if (!deformation) {
        mgx = movGx[i00];
        mgy = movGy[i00];
        mmag = movMag[i00];
      } else {
        const fx = mx - x0;
        const fy = my - y0;
        const invFx = 1 - fx;
        const invFy = 1 - fy;
        const w00 = invFx * invFy;
        const w10 = fx * invFy;
        const w01 = invFx * fy;
        const w11 = fx * fy;
        mgx =
          movGx[i00] * w00 +
          movGx[i10] * w10 +
          movGx[i01] * w01 +
          movGx[i11] * w11;
        mgy =
          movGy[i00] * w00 +
          movGy[i10] * w10 +
          movGy[i01] * w01 +
          movGy[i11] * w11;
        mmag =
          movMag[i00] * w00 +
          movMag[i10] * w10 +
          movMag[i01] * w01 +
          movMag[i11] * w11;
      }

      const ex = refGx[index] - mgx;
      const ey = refGy[index] - mgy;
      const resSq = ex * ex + ey * ey;
      const robustWeight = resSq <= 0.0256 ? 1 : 0.16 / Math.sqrt(resSq);
      const rMag = refMag[index];
      const structureWeight = 0.04 + (rMag > mmag ? rMag : mmag);
      const weight = robustWeight * structureWeight;
      weightedError += weight * resSq;
      weightSum += weight;
      samples++;
    }
  }
  if (samples < 100 || weightSum <= 0) return -Infinity;
  return 1 - Math.sqrt(weightedError / weightSum);
}

function resolveStructuralImage(
  frame: RegistrationFrame,
  candidate?: StructuralImage,
): StructuralImage {
  if (
    candidate &&
    candidate.width === frame.width &&
    candidate.height === frame.height
  ) {
    return candidate;
  }
  return buildStructuralImage(frame);
}

export function localDeformationStructuralScore(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  precomputed?: LocalDeformationStructuralOptions,
): number {
  if (reference.width !== moving.width || reference.height !== moving.height) {
    return -Infinity;
  }
  try {
    return globalScore(
      resolveStructuralImage(reference, precomputed?.referenceStructural),
      resolveStructuralImage(moving, precomputed?.movingStructural),
    );
  } catch {
    return -Infinity;
  }
}

/** Warp an RGB/RGBA/gray RegistrationFrame in memory using the exact 4x4 Cubic
 * Bernstein Bezier displacement field (scaled by `scale`) and bilinear resampling.
 * Matches Photoshop's customEnvelopeWarp direction: output(x, y) samples
 * input(x - dx * scale, y - dy * scale). */
export function warpFrameByLocalDeformation(
  frame: RegistrationFrame,
  deformation: Pick<
    LocalDeformationResult,
    "columns" | "rows" | "points" | "bezierControls"
  >,
  scale = 1,
): RegistrationFrame {
  const { width, height, components, data, validMask } = frame;
  const controls =
    deformation.bezierControls?.length === 16
      ? deformation.bezierControls
      : null;
  if (
    width <= 0 ||
    height <= 0 ||
    scale === 0 ||
    (!controls && deformation.points.length === 0)
  ) {
    return {
      width,
      height,
      components,
      data: new Uint8Array(data),
      ...(validMask ? { validMask: new Uint8Array(validMask) } : {}),
    };
  }

  const out = new Uint8Array(data.length);
  const outMask = validMask ? new Uint8Array(validMask.length) : undefined;
  const maxX = width - 1;
  const maxY = height - 1;
  const invSpanX = maxX > 0 ? 1 / maxX : 0;
  const invSpanY = maxY > 0 ? 1 / maxY : 0;

  let bu0: Float32Array | null = null;
  let bu1: Float32Array | null = null;
  let bu2: Float32Array | null = null;
  let bu3: Float32Array | null = null;
  if (controls) {
    bu0 = new Float32Array(width);
    bu1 = new Float32Array(width);
    bu2 = new Float32Array(width);
    bu3 = new Float32Array(width);
    for (let x = 0; x < width; x++) {
      const u = x * invSpanX;
      const su = 1 - u;
      bu0[x] = su * su * su;
      bu1[x] = 3 * su * su * u;
      bu2[x] = 3 * su * u * u;
      bu3[x] = u * u * u;
    }
  }

  for (let y = 0; y < height; y++) {
    const v = y * invSpanY;
    let cx0 = 0;
    let cx1 = 0;
    let cx2 = 0;
    let cx3 = 0;
    let cy0 = 0;
    let cy1 = 0;
    let cy2 = 0;
    let cy3 = 0;
    if (controls) {
      const sv = 1 - v;
      const bv0 = sv * sv * sv * scale;
      const bv1 = 3 * sv * sv * v * scale;
      const bv2 = 3 * sv * v * v * scale;
      const bv3 = v * v * v * scale;
      cx0 =
        bv0 * controls[0].dx +
        bv1 * controls[4].dx +
        bv2 * controls[8].dx +
        bv3 * controls[12].dx;
      cx1 =
        bv0 * controls[1].dx +
        bv1 * controls[5].dx +
        bv2 * controls[9].dx +
        bv3 * controls[13].dx;
      cx2 =
        bv0 * controls[2].dx +
        bv1 * controls[6].dx +
        bv2 * controls[10].dx +
        bv3 * controls[14].dx;
      cx3 =
        bv0 * controls[3].dx +
        bv1 * controls[7].dx +
        bv2 * controls[11].dx +
        bv3 * controls[15].dx;
      cy0 =
        bv0 * controls[0].dy +
        bv1 * controls[4].dy +
        bv2 * controls[8].dy +
        bv3 * controls[12].dy;
      cy1 =
        bv0 * controls[1].dy +
        bv1 * controls[5].dy +
        bv2 * controls[9].dy +
        bv3 * controls[13].dy;
      cy2 =
        bv0 * controls[2].dy +
        bv1 * controls[6].dy +
        bv2 * controls[10].dy +
        bv3 * controls[14].dy;
      cy3 =
        bv0 * controls[3].dy +
        bv1 * controls[7].dy +
        bv2 * controls[11].dy +
        bv3 * controls[15].dy;
    }

    const rowIdx = y * width;
    for (let x = 0; x < width; x++) {
      let dx: number;
      let dy: number;
      if (bu0 && bu1 && bu2 && bu3) {
        const b0 = bu0[x];
        const b1 = bu1[x];
        const b2 = bu2[x];
        const b3 = bu3[x];
        dx = cx0 * b0 + cx1 * b1 + cx2 * b2 + cx3 * b3;
        dy = cy0 * b0 + cy1 * b1 + cy2 * b2 + cy3 * b3;
      } else {
        const disp = sampleLocalDeformation(deformation, x * invSpanX, v);
        dx = disp.dx * scale;
        dy = disp.dy * scale;
      }

      const rawSx = x - dx;
      const rawSy = y - dy;
      const inBounds =
        rawSx >= 0 && rawSy >= 0 && rawSx <= maxX && rawSy <= maxY;
      const sx = rawSx < 0 ? 0 : rawSx > maxX ? maxX : rawSx;
      const sy = rawSy < 0 ? 0 : rawSy > maxY ? maxY : rawSy;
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

      if (components === 3) {
        out[dstOff] =
          (data[o00] * w00 +
            data[o10] * w10 +
            data[o01] * w01 +
            data[o11] * w11 +
            0.5) |
          0;
        out[dstOff + 1] =
          (data[o00 + 1] * w00 +
            data[o10 + 1] * w10 +
            data[o01 + 1] * w01 +
            data[o11 + 1] * w11 +
            0.5) |
          0;
        out[dstOff + 2] =
          (data[o00 + 2] * w00 +
            data[o10 + 2] * w10 +
            data[o01 + 2] * w01 +
            data[o11 + 2] * w11 +
            0.5) |
          0;
      } else if (components === 4) {
        out[dstOff] =
          (data[o00] * w00 +
            data[o10] * w10 +
            data[o01] * w01 +
            data[o11] * w11 +
            0.5) |
          0;
        out[dstOff + 1] =
          (data[o00 + 1] * w00 +
            data[o10 + 1] * w10 +
            data[o01 + 1] * w01 +
            data[o11 + 1] * w11 +
            0.5) |
          0;
        out[dstOff + 2] =
          (data[o00 + 2] * w00 +
            data[o10 + 2] * w10 +
            data[o01 + 2] * w01 +
            data[o11 + 2] * w11 +
            0.5) |
          0;
        out[dstOff + 3] =
          (data[o00 + 3] * w00 +
            data[o10 + 3] * w10 +
            data[o01 + 3] * w01 +
            data[o11 + 3] * w11 +
            0.5) |
          0;
      } else {
        for (let c = 0; c < components; c++) {
          out[dstOff + c] =
            (data[o00 + c] * w00 +
              data[o10 + c] * w10 +
              data[o01 + c] * w01 +
              data[o11 + c] * w11 +
              0.5) |
            0;
        }
      }

      if (outMask && validMask) {
        outMask[idx] =
          inBounds &&
          validMask[p00] &&
          validMask[p10] &&
          validMask[p01] &&
          validMask[p11]
            ? 255
            : 0;
      }
    }
  }

  return {
    width,
    height,
    components,
    data: out,
    ...(outMask ? { validMask: outMask } : {}),
  };
}

export function scaleLocalDeformation(
  deformation: LocalDeformationResult,
  scale: number,
): LocalDeformationResult {
  const points = deformation.points.map((point) => ({
    ...point,
    dx: point.dx * scale,
    dy: point.dy * scale,
  }));
  const bezierControls = deformation.bezierControls?.map((ctrl) => ({
    dx: ctrl.dx * scale,
    dy: ctrl.dy * scale,
  }));
  const surfaceMagnitudes = bezierControls
    ? Array.from({ length: 16 }, (_, idx) => {
        const d = evaluateBezierDisplacement(
          bezierControls,
          (idx % 4) / 3,
          Math.floor(idx / 4) / 3,
        );
        return Math.hypot(d.dx, d.dy);
      })
    : points.map((point) => Math.hypot(point.dx, point.dy));
  return {
    ...deformation,
    points,
    ...(bezierControls ? { bezierControls } : {}),
    maxDisplacement: Math.max(0, ...surfaceMagnitudes),
  };
}

function downsampleFrameForLocalDeformation(
  source: RegistrationFrame,
  targetW: number,
  targetH: number,
): RegistrationFrame {
  const {
    width: srcW,
    height: srcH,
    components: comp,
    data: srcData,
    validMask: srcMask,
  } = source;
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
      const row0 = y * 2 * srcW;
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
    const sx = Math.max(0, Math.min(maxSrcX, (x + 0.5) * invScaleX - 0.5));
    const x0 = Math.floor(sx);
    x0Arr[x] = x0;
    x1Arr[x] = x0 < maxSrcX ? x0 + 1 : maxSrcX;
    fxArr[x] = sx - x0;
    if (maskXArr) maskXArr[x] = Math.round(sx);
  }
  for (let y = 0; y < targetH; y++) {
    const sy = Math.max(0, Math.min(maxSrcY, (y + 0.5) * invScaleY - 0.5));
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

export function estimateLocalDeformation(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  precomputed?: LocalDeformationStructuralOptions,
): LocalDeformationResult {
  if (reference.width !== moving.width || reference.height !== moving.height) {
    throw new Error("local deformation frames must have the same dimensions");
  }
  const origW = reference.width;
  const origH = reference.height;
  const maxEdge = Math.max(origW, origH);
  const needsDownsample = maxEdge > LOCAL_DEFORMATION_ANALYSIS_MAX_EDGE;

  const origMinEdge = Math.min(origW, origH);
  const origPatchRadius = Math.max(
    16,
    Math.min(54, Math.round(origMinEdge / 12)),
  );
  const origSearchRadius = Math.max(
    2,
    Math.min(6, Math.round(origMinEdge / 180)),
  );

  let workRefImage: StructuralImage;
  let workMovImage: StructuralImage;
  let workW = origW;
  let workH = origH;
  let invScaleX = 1;
  let invScaleY = 1;
  let patchRadius = origPatchRadius;
  let searchRadius = origSearchRadius;

  try {
    if (needsDownsample) {
      const scale = LOCAL_DEFORMATION_ANALYSIS_MAX_EDGE / maxEdge;
      workW = Math.max(32, Math.round(origW * scale));
      workH = Math.max(32, Math.round(origH * scale));
      const scaleX = workW / origW;
      const scaleY = workH / origH;
      invScaleX = origW / workW;
      invScaleY = origH / workH;
      const avgScale = (scaleX + scaleY) * 0.5;
      patchRadius = Math.max(
        16,
        Math.min(54, Math.round(origPatchRadius * avgScale)),
      );
      searchRadius = Math.max(
        2,
        Math.min(6, Math.ceil(origSearchRadius * avgScale)),
      );
      const workRef = downsampleFrameForLocalDeformation(
        reference,
        workW,
        workH,
      );
      const workMov = downsampleFrameForLocalDeformation(moving, workW, workH);
      workRefImage = buildStructuralImage(workRef);
      workMovImage = buildStructuralImage(workMov);
    } else {
      workRefImage = resolveStructuralImage(
        reference,
        precomputed?.referenceStructural,
      );
      workMovImage = resolveStructuralImage(
        moving,
        precomputed?.movingStructural,
      );
    }
  } catch {
    return {
      success: false,
      columns: GRID_COLUMNS,
      rows: GRID_ROWS,
      points: [],
      acceptedPoints: 0,
      coverage: 0,
      scoreBefore: 0,
      scoreAfter: 0,
      scoreGain: 0,
      maxDisplacement: 0,
      roughness: 0,
      removedTranslationX: 0,
      removedTranslationY: 0,
      removedScaleX: 1,
      removedScaleY: 1,
      reason: "insufficient valid registration pixels",
    };
  }

  // Keep border patches close to the selection seams while leaving room for search.
  const marginX = Math.min(patchRadius + searchRadius + 2, workW * 0.14);
  const marginY = Math.min(patchRadius + searchRadius + 2, workH * 0.14);
  const points: LocalDeformationPoint[] = [];
  for (let row = 0; row < GRID_ROWS; row++) {
    const vRatio = row / (GRID_ROWS - 1);
    const centerY = Math.round(marginY + vRatio * (workH - 1 - marginY * 2));
    const origCenterY = (centerY + 0.5) * invScaleY - 0.5;
    const trueV = Math.max(0, Math.min(1, origCenterY / Math.max(1, origH - 1)));
    for (let column = 0; column < GRID_COLUMNS; column++) {
      const uRatio = column / (GRID_COLUMNS - 1);
      const centerX = Math.round(marginX + uRatio * (workW - 1 - marginX * 2));
      const origCenterX = (centerX + 0.5) * invScaleX - 0.5;
      const trueU = Math.max(
        0,
        Math.min(1, origCenterX / Math.max(1, origW - 1)),
      );
      const local = searchLocalTranslation(
        workRefImage,
        workMovImage,
        centerX,
        centerY,
        patchRadius,
        searchRadius,
      );
      points.push({
        ...local,
        u: trueU,
        v: trueV,
        dx: local.dx * invScaleX,
        dy: local.dy * invScaleY,
      });
    }
  }

  // Reject outlier vectors likely caused by a locally edited object.
  const initiallyAccepted = points.filter((point) => point.accepted);
  const medianDx = median(initiallyAccepted.map((point) => point.dx));
  const medianDy = median(initiallyAccepted.map((point) => point.dy));
  const distances = initiallyAccepted.map((point) =>
    Math.hypot(point.dx - medianDx, point.dy - medianDy),
  );
  const distanceLimit = Math.max(1.5, median(distances) * 3.5);
  for (const point of points) {
    if (
      point.accepted &&
      Math.hypot(point.dx - medianDx, point.dy - medianDy) > distanceLimit
    ) {
      point.accepted = false;
    }
  }

  const validAnchors = points.filter((point) => point.accepted);
  const acceptedPoints = validAnchors.length;
  const acceptedRows = new Set<number>();
  const acceptedColumns = new Set<number>();
  points.forEach((point, index) => {
    if (!point.accepted) return;
    acceptedRows.add(Math.floor(index / GRID_COLUMNS));
    acceptedColumns.add(index % GRID_COLUMNS);
  });
  const coverage =
    (acceptedRows.size / GRID_ROWS) * (acceptedColumns.size / GRID_COLUMNS);

  // Use full-res precomputed structural images for global scoring when available
  // so scoreBefore matches outer warp-trial scores evaluated at full resolution.
  const hasFullResPrecomputed =
    needsDownsample &&
    precomputed?.referenceStructural?.width === origW &&
    precomputed?.referenceStructural?.height === origH &&
    precomputed?.movingStructural?.width === origW &&
    precomputed?.movingStructural?.height === origH;
  const evalRefImage = hasFullResPrecomputed
    ? precomputed.referenceStructural!
    : workRefImage;
  const evalMovImage = hasFullResPrecomputed
    ? precomputed.movingStructural!
    : workMovImage;

  const anchorMagnitudes = validAnchors.map((point) =>
    Math.hypot(point.dx, point.dy),
  );
  const medianAnchorDisp = median(anchorMagnitudes);
  const maxAnchorDisp = anchorMagnitudes.length
    ? Math.max(...anchorMagnitudes)
    : 0;

  let earlyReason: string | undefined;
  if (acceptedPoints < MIN_ACCEPTED_POINTS) {
    earlyReason = "insufficient reliable local anchors";
  } else if (coverage < 0.5) {
    earlyReason = "local anchors do not cover enough of the frame";
  } else if (
    medianAnchorDisp < EARLY_EXIT_MEDIAN_DISPLACEMENT &&
    maxAnchorDisp < EARLY_EXIT_MAX_DISPLACEMENT
  ) {
    earlyReason = "local deformation is negligible";
  }
  if (earlyReason) {
    const scoreBefore = globalScore(evalRefImage, evalMovImage);
    return {
      success: false,
      columns: GRID_COLUMNS,
      rows: GRID_ROWS,
      points,
      acceptedPoints,
      coverage,
      scoreBefore,
      scoreAfter: scoreBefore,
      scoreGain: 0,
      maxDisplacement: maxAnchorDisp,
      roughness: 0,
      removedTranslationX: 0,
      removedTranslationY: 0,
      removedScaleX: 0,
      removedScaleY: 0,
      reason: earlyReason,
    };
  }

  const removedGlobal = removeGlobalComponent(points);

  // Skip 16x16 Bezier solve and warp scoring when only negligible local residual
  // remains after stripping global translation and scale.
  const postMagnitudes = validAnchors.map((point) =>
    Math.hypot(point.dx, point.dy),
  );
  const medianPostDisp = median(postMagnitudes);
  const maxPostDisp = postMagnitudes.length ? Math.max(...postMagnitudes) : 0;
  if (medianPostDisp < 0.12 && maxPostDisp < 0.25) {
    const scoreBefore = globalScore(evalRefImage, evalMovImage);
    return {
      success: false,
      columns: GRID_COLUMNS,
      rows: GRID_ROWS,
      points,
      acceptedPoints,
      coverage,
      scoreBefore,
      scoreAfter: scoreBefore,
      scoreGain: 0,
      maxDisplacement: maxPostDisp,
      roughness: 0,
      removedTranslationX: removedGlobal.translationX,
      removedTranslationY: removedGlobal.translationY,
      removedScaleX: removedGlobal.scaleX,
      removedScaleY: removedGlobal.scaleY,
      reason: "local deformation is negligible",
    };
  }

  const bezierControls = fitBezierControls(points);
  const evaluatedPoints = bezierControls
    ? points.map((pt) => {
        const evaluated = evaluateBezierDisplacement(
          bezierControls,
          pt.u,
          pt.v,
        );
        return { ...pt, dx: evaluated.dx, dy: evaluated.dy };
      })
    : points;

  const scoreBefore = globalScore(evalRefImage, evalMovImage);
  const evalBezierControls =
    bezierControls && needsDownsample && !hasFullResPrecomputed
      ? bezierControls.map((ctrl) => ({
          dx: ctrl.dx / invScaleX,
          dy: ctrl.dy / invScaleY,
        }))
      : bezierControls;
  const provisional = {
    columns: GRID_COLUMNS,
    rows: GRID_ROWS,
    points: evaluatedPoints,
    ...(evalBezierControls ? { bezierControls: evalBezierControls } : {}),
  };
  const scoreAfter = bezierControls
    ? globalScore(evalRefImage, evalMovImage, provisional)
    : scoreBefore;
  const scoreGain = scoreAfter - scoreBefore;

  const surfaceSamples = bezierControls
    ? Array.from({ length: 16 }, (_, idx) =>
        evaluateBezierDisplacement(
          bezierControls,
          (idx % 4) / 3,
          Math.floor(idx / 4) / 3,
        ),
      )
    : evaluatedPoints;
  const maxDisplacement = Math.max(
    0,
    ...surfaceSamples.map((point) => Math.hypot(point.dx, point.dy)),
  );
  const neighborDifferences: number[] = [];
  surfaceSamples.forEach((point, index) => {
    const row = Math.floor(index / GRID_COLUMNS);
    const column = index % GRID_COLUMNS;
    if (column + 1 < GRID_COLUMNS) {
      const next = surfaceSamples[index + 1];
      neighborDifferences.push(
        Math.hypot(point.dx - next.dx, point.dy - next.dy),
      );
    }
    if (row + 1 < GRID_ROWS) {
      const next = surfaceSamples[index + GRID_COLUMNS];
      neighborDifferences.push(
        Math.hypot(point.dx - next.dx, point.dy - next.dy),
      );
    }
  });
  const roughness = median(neighborDifferences);

  let reason: string | undefined;
  if (!bezierControls) reason = "failed to fit Bezier warp surface";
  else if (maxDisplacement < 0.08) reason = "local deformation is negligible";
  else if (roughness > origSearchRadius * 0.75)
    reason = "local residual field is not smooth";
  else if (scoreGain < MIN_GLOBAL_GAIN)
    reason = "predicted local warp improvement is too small";

  return {
    success: !reason,
    columns: GRID_COLUMNS,
    rows: GRID_ROWS,
    points: evaluatedPoints,
    ...(bezierControls ? { bezierControls } : {}),
    acceptedPoints,
    coverage,
    scoreBefore,
    scoreAfter,
    scoreGain,
    maxDisplacement,
    roughness,
    removedTranslationX: removedGlobal.translationX,
    removedTranslationY: removedGlobal.translationY,
    removedScaleX: removedGlobal.scaleX,
    removedScaleY: removedGlobal.scaleY,
    reason,
  };
}
