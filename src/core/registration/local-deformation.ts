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

interface StructuralImage {
  width: number;
  height: number;
  gx: Float32Array;
  gy: Float32Array;
  mag: Float32Array;
  validMask?: Uint8Array;
}

const GRID_COLUMNS = 4;
const GRID_ROWS = 4;
const MIN_ACCEPTED_POINTS = 6;
const MIN_LOCAL_SCORE = 0.8;
const MIN_LOCAL_GAIN = 0.0005;
const MIN_TEXTURE = 0.018;
const MIN_GLOBAL_GAIN = 0.00075;
const MIN_VALID_PATCH_FRACTION = 0.5;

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

function smoothGray3x3(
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

function toStructuralImage(frame: RegistrationFrame): StructuralImage {
  const gray = smoothGray3x3(
    normalizedLuminance(frame),
    frame.width,
    frame.height,
    frame.validMask,
  );
  const count = frame.width * frame.height;
  const gx = new Float32Array(count);
  const gy = new Float32Array(count);
  const mag = new Float32Array(count);
  let sqSum = 0;
  let validCount = 0;
  for (let y = 1; y < frame.height - 1; y++) {
    for (let x = 1; x < frame.width - 1; x++) {
      const index = y * frame.width + x;
      if (frame.validMask && !frame.validMask[index]) continue;
      const dx = (gray[index + 1] - gray[index - 1]) * 0.5;
      const dy = (gray[index + frame.width] - gray[index - frame.width]) * 0.5;
      const value = Math.hypot(dx, dy);
      gx[index] = dx;
      gy[index] = dy;
      mag[index] = value;
      sqSum += value * value;
      validCount++;
    }
  }
  const rms = Math.sqrt(sqSum / Math.max(1, validCount));
  // 6-sigma robust RMS normalizer keeps signed gradient vectors on the same [0, 1]
  // scale as legacy max-normalized gradients while staying immune to edit-edge spikes.
  const normalizer = Math.max(0.25, rms * 6.0);
  for (let index = 0; index < count; index++) {
    const m = mag[index];
    if (m <= 0) continue;
    const scale = m > normalizer ? 1 / m : 1 / normalizer;
    gx[index] *= scale;
    gy[index] *= scale;
    mag[index] = Math.min(1, m / normalizer);
  }
  return {
    width: frame.width,
    height: frame.height,
    gx,
    gy,
    mag,
    validMask: frame.validMask,
  };
}

function sampleStructural(
  image: StructuralImage,
  x: number,
  y: number,
): { gx: number; gy: number; mag: number } | null {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  if (x0 < 0 || y0 < 0 || x0 + 1 >= image.width || y0 + 1 >= image.height) {
    return null;
  }
  const i00 = y0 * image.width + x0;
  const i10 = i00 + 1;
  const i01 = i00 + image.width;
  const i11 = i01 + 1;
  if (
    image.validMask &&
    (!image.validMask[i00] ||
      !image.validMask[i10] ||
      !image.validMask[i01] ||
      !image.validMask[i11])
  ) {
    return null;
  }
  const fx = x - x0;
  const fy = y - y0;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  return {
    gx:
      image.gx[i00] * w00 +
      image.gx[i10] * w10 +
      image.gx[i01] * w01 +
      image.gx[i11] * w11,
    gy:
      image.gy[i00] * w00 +
      image.gy[i10] * w10 +
      image.gy[i01] * w01 +
      image.gy[i11] * w11,
    mag:
      image.mag[i00] * w00 +
      image.mag[i10] * w10 +
      image.mag[i01] * w01 +
      image.mag[i11] * w11,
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
  let weightedError = 0;
  let weightSum = 0;
  let textureSum = 0;
  let samples = 0;
  let possibleSamples = 0;
  for (let y = centerY - radius; y <= centerY + radius; y += stride) {
    for (let x = centerX - radius; x <= centerX + radius; x += stride) {
      const ix = Math.round(x);
      const iy = Math.round(y);
      if (
        ix < 1 ||
        iy < 1 ||
        ix >= reference.width - 1 ||
        iy >= reference.height - 1
      ) {
        continue;
      }
      possibleSamples++;
      const index = iy * reference.width + ix;
      if (reference.validMask && !reference.validMask[index]) continue;
      const mov = sampleStructural(moving, x - dx, y - dy);
      if (!mov) continue;
      const residual = Math.hypot(
        reference.gx[index] - mov.gx,
        reference.gy[index] - mov.gy,
      );
      const robustWeight = residual <= 0.16 ? 1 : 0.16 / residual;
      const structureWeight = 0.04 + Math.max(reference.mag[index], mov.mag);
      const weight = robustWeight * structureWeight;
      weightedError += weight * residual * residual;
      weightSum += weight;
      textureSum += reference.mag[index];
      samples++;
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
  const stride = radius >= 36 ? 2 : 1;
  const zero = patchScore(
    reference,
    moving,
    centerX,
    centerY,
    radius,
    0,
    0,
    stride,
  );
  let best = { dx: 0, dy: 0, score: zero.score };
  const search = (step: number, range: number) => {
    const originX = best.dx;
    const originY = best.dy;
    for (let dy = originY - range; dy <= originY + range + 1e-9; dy += step) {
      for (let dx = originX - range; dx <= originX + range + 1e-9; dx += step) {
        if (Math.abs(dx) > searchRadius || Math.abs(dy) > searchRadius)
          continue;
        const candidate = patchScore(
          reference,
          moving,
          centerX,
          centerY,
          radius,
          dx,
          dy,
          stride,
        );
        if (candidate.score > best.score)
          best = { dx, dy, score: candidate.score };
      }
    }
  };
  search(1, searchRadius);
  search(0.25, 0.75);
  search(0.0625, 0.1875);
  const gain = best.score - zero.score;
  return {
    ...best,
    zeroScore: zero.score,
    texture: zero.texture,
    validFraction: zero.validFraction,
    accepted:
      Number.isFinite(best.score) &&
      best.score >= MIN_LOCAL_SCORE &&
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
  const stride = Math.max(
    2,
    Math.floor(Math.max(reference.width, reference.height) / 600),
  );
  let weightedError = 0;
  let weightSum = 0;
  let samples = 0;
  for (let y = 2; y < reference.height - 2; y += stride) {
    for (let x = 2; x < reference.width - 2; x += stride) {
      const index = y * reference.width + x;
      if (reference.validMask && !reference.validMask[index]) continue;
      const displacement = deformation
        ? sampleLocalDeformation(
            deformation,
            x / (reference.width - 1),
            y / (reference.height - 1),
          )
        : { dx: 0, dy: 0 };
      const mov = sampleStructural(
        moving,
        x - displacement.dx,
        y - displacement.dy,
      );
      if (!mov) continue;
      const residual = Math.hypot(
        reference.gx[index] - mov.gx,
        reference.gy[index] - mov.gy,
      );
      const robustWeight = residual <= 0.16 ? 1 : 0.16 / residual;
      const structureWeight = 0.04 + Math.max(reference.mag[index], mov.mag);
      const weight = robustWeight * structureWeight;
      weightedError += weight * residual * residual;
      weightSum += weight;
      samples++;
    }
  }
  if (samples < 100 || weightSum <= 0) return -Infinity;
  return 1 - Math.sqrt(weightedError / weightSum);
}

export function localDeformationStructuralScore(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
): number {
  if (reference.width !== moving.width || reference.height !== moving.height) {
    return -Infinity;
  }
  try {
    return globalScore(toStructuralImage(reference), toStructuralImage(moving));
  } catch {
    return -Infinity;
  }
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

export function estimateLocalDeformation(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
): LocalDeformationResult {
  if (reference.width !== moving.width || reference.height !== moving.height) {
    throw new Error("local deformation frames must have the same dimensions");
  }
  let referenceImage: StructuralImage;
  let movingImage: StructuralImage;
  try {
    referenceImage = toStructuralImage(reference);
    movingImage = toStructuralImage(moving);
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
  const minimumEdge = Math.min(reference.width, reference.height);
  const patchRadius = Math.max(16, Math.min(54, Math.round(minimumEdge / 12)));
  const searchRadius = Math.max(2, Math.min(6, Math.round(minimumEdge / 180)));
  // Keep border patches close to the selection seams while leaving room for search.
  const marginX = Math.min(
    patchRadius + searchRadius + 2,
    reference.width * 0.14,
  );
  const marginY = Math.min(
    patchRadius + searchRadius + 2,
    reference.height * 0.14,
  );
  const points: LocalDeformationPoint[] = [];
  for (let row = 0; row < GRID_ROWS; row++) {
    const vRatio = row / (GRID_ROWS - 1);
    const centerY = Math.round(
      marginY + vRatio * (reference.height - 1 - marginY * 2),
    );
    const trueV = centerY / Math.max(1, reference.height - 1);
    for (let column = 0; column < GRID_COLUMNS; column++) {
      const uRatio = column / (GRID_COLUMNS - 1);
      const centerX = Math.round(
        marginX + uRatio * (reference.width - 1 - marginX * 2),
      );
      const trueU = centerX / Math.max(1, reference.width - 1);
      points.push({
        u: trueU,
        v: trueV,
        ...searchLocalTranslation(
          referenceImage,
          movingImage,
          centerX,
          centerY,
          patchRadius,
          searchRadius,
        ),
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

  const removedGlobal = removeGlobalComponent(points);

  const acceptedPoints = points.filter((point) => point.accepted).length;
  const acceptedRows = new Set<number>();
  const acceptedColumns = new Set<number>();
  points.forEach((point, index) => {
    if (!point.accepted) return;
    acceptedRows.add(Math.floor(index / GRID_COLUMNS));
    acceptedColumns.add(index % GRID_COLUMNS);
  });
  const coverage =
    (acceptedRows.size / GRID_ROWS) * (acceptedColumns.size / GRID_COLUMNS);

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

  const scoreBefore = globalScore(referenceImage, movingImage);
  const provisional = {
    columns: GRID_COLUMNS,
    rows: GRID_ROWS,
    points: evaluatedPoints,
    ...(bezierControls ? { bezierControls } : {}),
  };
  const scoreAfter = bezierControls
    ? globalScore(referenceImage, movingImage, provisional)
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
  if (acceptedPoints < MIN_ACCEPTED_POINTS)
    reason = "insufficient reliable local anchors";
  else if (coverage < 0.5)
    reason = "local anchors do not cover enough of the frame";
  else if (!bezierControls) reason = "failed to fit Bezier warp surface";
  else if (maxDisplacement < 0.08) reason = "local deformation is negligible";
  else if (roughness > searchRadius * 0.75)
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
