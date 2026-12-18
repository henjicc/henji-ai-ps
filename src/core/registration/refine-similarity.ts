import {
  REGISTRATION_ROTATION_ENABLED,
  RegistrationFrame,
  RegistrationRefinementSchedule,
  SimilarityTransform,
} from "./types";
import { PRECISE_REFINEMENT } from "./quality-profiles";
import { normalizedLuminance } from "./normalized-luminance";
import {
  inverseTransformPoint,
  transformComponents,
  transformScales,
} from "./transform";

interface GradientField {
  width: number;
  height: number;
  gx: Float32Array;
  gy: Float32Array;
  mag: Float32Array;
  validMask?: Uint8Array;
}

export interface SimilarityRefinementResult {
  transform: SimilarityTransform;
  scoreBefore: number;
  scoreAfter: number;
  iterations: number;
  converged: boolean;
}

export interface TransformRefinementCandidates {
  similarity: SimilarityRefinementResult;
  anisotropic?: SimilarityRefinementResult;
}

interface CenteredParameters {
  logScaleX: number;
  logScaleY: number;
  angle: number;
  dx: number;
  dy: number;
}

const POST_APPLY_TRANSLATION_REFINEMENT: RegistrationRefinementSchedule = {
  translationSteps: [0.5, 0.25, 0.125, 0.0625, 0.03125],
  angleStepsDegrees: [0, 0, 0, 0, 0],
  scaleSteps: [0, 0, 0, 0, 0],
  scoreStrides: [2, 2, 1, 1, 1],
  maxPassesPerLevel: 3,
  translationOnlyFromLevel: 0,
};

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

/** Build a signed 2D gradient field (Gx, Gy) normalized by robust RMS rather
 * than a fragile single-pixel max, preserving edge polarity and direction. */
function buildGradientField(
  gray: Float32Array,
  width: number,
  height: number,
  validMask?: Uint8Array,
): GradientField {
  const smoothed = smoothGray(gray, width, height, validMask);
  const count = width * height;
  const gx = new Float32Array(count);
  const gy = new Float32Array(count);
  const mag = new Float32Array(count);

  let sqSum = 0;
  let validCount = 0;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      if (validMask && !validMask[idx]) continue;
      const dx = (smoothed[idx + 1] - smoothed[idx - 1]) * 0.5;
      const dy = (smoothed[idx + width] - smoothed[idx - width]) * 0.5;
      const m = Math.hypot(dx, dy);
      gx[idx] = dx;
      gy[idx] = dy;
      mag[idx] = m;
      sqSum += m * m;
      validCount++;
    }
  }
  const rms = Math.sqrt(sqSum / Math.max(1, validCount));
  // Normalize so typical strong edges sit near ~0.35..0.85, clamped at 1.5
  // to stay immune to isolated high-contrast noise spikes.
  const norm = Math.max(1e-3, rms * 3.0);
  for (let i = 0; i < count; i++) {
    const m = mag[i];
    if (m <= 0) continue;
    const scale = m > norm * 1.5 ? (1.5 / m) : (1 / norm);
    gx[i] *= scale;
    gy[i] *= scale;
    mag[i] = Math.min(1.5, m / norm);
  }
  return { width, height, gx, gy, mag, validMask };
}

function downsampleGray(
  gray: Float32Array,
  width: number,
  height: number,
  validMask?: Uint8Array,
): { gray: Float32Array; width: number; height: number; validMask?: Uint8Array } {
  const nw = Math.max(8, Math.floor(width / 2));
  const nh = Math.max(8, Math.floor(height / 2));
  const out = new Float32Array(nw * nh);
  const outMask = validMask ? new Uint8Array(nw * nh) : undefined;
  for (let y = 0; y < nh; y++) {
    const sy = Math.min(height - 2, y * 2);
    for (let x = 0; x < nw; x++) {
      const sx = Math.min(width - 2, x * 2);
      const i00 = sy * width + sx;
      const i10 = i00 + 1;
      const i01 = i00 + width;
      const i11 = i01 + 1;
      let sum = 0;
      let cnt = 0;
      if (!validMask || validMask[i00]) {
        sum += gray[i00];
        cnt++;
      }
      if (!validMask || validMask[i10]) {
        sum += gray[i10];
        cnt++;
      }
      if (!validMask || validMask[i01]) {
        sum += gray[i01];
        cnt++;
      }
      if (!validMask || validMask[i11]) {
        sum += gray[i11];
        cnt++;
      }
      if (cnt > 0) {
        out[y * nw + x] = sum / cnt;
        if (outMask && cnt >= 3) outMask[y * nw + x] = 255;
      }
    }
  }
  return { gray: out, width: nw, height: nh, validMask: outMask };
}

function toCentered(
  transform: SimilarityTransform,
  width: number,
  height: number,
): CenteredParameters {
  const centerX = width / 2;
  const centerY = height / 2;
  const { scaleX, scaleY } = transformScales(transform);
  const { a, b, c, d } = transformComponents(transform);
  return {
    logScaleX: Math.log(Math.max(1e-6, scaleX)),
    logScaleY: Math.log(Math.max(1e-6, scaleY)),
    angle: REGISTRATION_ROTATION_ENABLED
      ? Math.atan2(transform.b, transform.a)
      : 0,
    dx: a * centerX + c * centerY + transform.tx - centerX,
    dy: b * centerX + d * centerY + transform.ty - centerY,
  };
}

function fromCentered(
  parameters: CenteredParameters,
  width: number,
  height: number,
): SimilarityTransform {
  const scaleX = Math.exp(parameters.logScaleX);
  const scaleY = Math.exp(parameters.logScaleY);
  const angle = REGISTRATION_ROTATION_ENABLED ? parameters.angle : 0;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const a = scaleX * cos;
  const b = REGISTRATION_ROTATION_ENABLED ? scaleX * sin : 0;
  const c = REGISTRATION_ROTATION_ENABLED ? -scaleY * sin : 0;
  const d = scaleY * cos;
  const centerX = width / 2;
  const centerY = height / 2;
  return {
    a,
    b,
    c,
    d,
    tx: centerX + parameters.dx - a * centerX - c * centerY,
    ty: centerY + parameters.dy - b * centerX - d * centerY,
  };
}

function sampleField(
  field: GradientField,
  x: number,
  y: number,
): { gx: number; gy: number; mag: number } | null {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  if (x0 < 0 || y0 < 0 || x0 + 1 >= field.width || y0 + 1 >= field.height) {
    return null;
  }
  const i00 = y0 * field.width + x0;
  const i10 = i00 + 1;
  const i01 = i00 + field.width;
  const i11 = i01 + 1;
  if (
    field.validMask &&
    (!field.validMask[i00] ||
      !field.validMask[i10] ||
      !field.validMask[i01] ||
      !field.validMask[i11])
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
      field.gx[i00] * w00 +
      field.gx[i10] * w10 +
      field.gx[i01] * w01 +
      field.gx[i11] * w11,
    gy:
      field.gy[i00] * w00 +
      field.gy[i10] * w10 +
      field.gy[i01] * w01 +
      field.gy[i11] * w11,
    mag:
      field.mag[i00] * w00 +
      field.mag[i10] * w10 +
      field.mag[i01] * w01 +
      field.mag[i11] * w11,
  };
}

function structuralScore(
  reference: GradientField,
  moving: GradientField,
  transform: SimilarityTransform,
  stride = 2,
): number {
  let weightedError = 0;
  let weightSum = 0;
  let samples = 0;
  const invW = 1 / Math.max(1, reference.width);
  const invH = 1 / Math.max(1, reference.height);
  for (let y = 3; y < reference.height - 3; y += stride) {
    const ny = Math.min(y * invH, (reference.height - 1 - y) * invH);
    for (let x = 3; x < reference.width - 3; x += stride) {
      const refIdx = y * reference.width + x;
      if (reference.validMask && !reference.validMask[refIdx]) continue;
      const source = inverseTransformPoint(transform, x, y);
      if (!source) return -Infinity;
      const mov = sampleField(moving, source.x, source.y);
      if (!mov) continue;
      const rgx = reference.gx[refIdx];
      const rgy = reference.gy[refIdx];
      const ex = rgx - mov.gx;
      const ey = rgy - mov.gy;
      const residual = Math.hypot(ex, ey);
      // Huber/Tukey-like robust weight suppresses edited objects cleanly.
      const robustWeight = residual <= 0.16 ? 1 : 0.16 / residual;
      const structureWeight = 0.05 + Math.max(reference.mag[refIdx], mov.mag);
      const edgeDist = Math.min(x * invW, (reference.width - 1 - x) * invW, ny);
      const seamWeight = 1 + 0.35 * Math.exp(-edgeDist / 0.14);
      const weight = robustWeight * structureWeight * seamWeight;
      weightedError += weight * residual * residual;
      weightSum += weight;
      samples++;
    }
  }
  if (samples < 100 || weightSum <= 0) return -Infinity;
  return 1 - Math.sqrt(weightedError / weightSum);
}

function solveSmallLinear(
  mat: Float64Array,
  rhs: Float64Array,
  n: number,
): Float64Array | null {
  const a = new Float64Array(mat);
  const b = new Float64Array(rhs);
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(a[col * n + col]);
    for (let row = col + 1; row < n; row++) {
      const cand = Math.abs(a[row * n + col]);
      if (cand > pivotAbs) {
        pivotAbs = cand;
        pivotRow = row;
      }
    }
    if (pivotAbs < 1e-12) return null;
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

function clampCandidateParameters(
  candidate: CenteredParameters,
  initial: CenteredParameters,
  maxTranslation: number,
  maxLogScale: number,
): CenteredParameters {
  const maxAngle = (0.5 * Math.PI) / 180;
  return {
    dx: Math.max(
      initial.dx - maxTranslation,
      Math.min(initial.dx + maxTranslation, candidate.dx),
    ),
    dy: Math.max(
      initial.dy - maxTranslation,
      Math.min(initial.dy + maxTranslation, candidate.dy),
    ),
    logScaleX: Math.max(
      initial.logScaleX - maxLogScale,
      Math.min(initial.logScaleX + maxLogScale, candidate.logScaleX),
    ),
    logScaleY: Math.max(
      initial.logScaleY - maxLogScale,
      Math.min(initial.logScaleY + maxLogScale, candidate.logScaleY),
    ),
    angle: REGISTRATION_ROTATION_ENABLED
      ? Math.max(
          initial.angle - maxAngle,
          Math.min(initial.angle + maxAngle, candidate.angle),
        )
      : 0,
  };
}

/** Joint Levenberg-Marquardt / Gauss-Newton solver on signed 2D gradients (Gx, Gy).
 * Solves coupled translation + isotropic/anisotropic scale simultaneously in
 * ~10-20 iterations instead of zig-zagging one axis at a time. */
function runGaussNewtonLevel(
  reference: GradientField,
  moving: GradientField,
  initial: CenteredParameters,
  current: CenteredParameters,
  mode: "translation" | "similarity" | "anisotropic",
  stride: number,
  maxIterations: number,
  maxTranslation: number,
  maxLogScale: number,
): { parameters: CenteredParameters; score: number; iterations: number; converged: boolean } {
  const width = reference.width;
  const height = reference.height;
  const centerX = width / 2;
  const centerY = height / 2;
  const invW = 1 / Math.max(1, width);
  const invH = 1 / Math.max(1, height);

  const paramDim =
    mode === "translation" ? 2 : mode === "similarity" ? 3 : 4;

  let params = { ...current };
  let transform = fromCentered(params, width, height);
  let bestScore = structuralScore(reference, moving, transform, stride);
  let damping = 1e-2;
  let iterations = 0;
  let converged = false;

  // Finite-difference step in moving coordinates for gradient-of-gradient Jacobian.
  const eps = 0.75;
  const H = new Float64Array(paramDim * paramDim);
  const g = new Float64Array(paramDim);
  const jx = new Float64Array(paramDim);
  const jy = new Float64Array(paramDim);

  for (let iter = 0; iter < maxIterations; iter++) {
    H.fill(0);
    g.fill(0);
    const invSx = Math.exp(-params.logScaleX);
    const invSy = Math.exp(-params.logScaleY);
    let sampleCount = 0;

    for (let y = 3; y < height - 3; y += stride) {
      const ny = Math.min(y * invH, (height - 1 - y) * invH);
      for (let x = 3; x < width - 3; x += stride) {
        const refIdx = y * width + x;
        if (reference.validMask && !reference.validMask[refIdx]) continue;
        const src = inverseTransformPoint(transform, x, y);
        if (!src) continue;
        const mx = src.x;
        const my = src.y;
        const mov = sampleField(moving, mx, my);
        if (!mov) continue;
        const mL = sampleField(moving, mx - eps, my);
        const mR = sampleField(moving, mx + eps, my);
        const mU = sampleField(moving, mx, my - eps);
        const mD = sampleField(moving, mx, my + eps);
        if (!mL || !mR || !mU || !mD) continue;

        const ex = mov.gx - reference.gx[refIdx];
        const ey = mov.gy - reference.gy[refIdx];
        const res = Math.hypot(ex, ey);
        // Tukey-style IRLS weight: strongly suppresses edited regions.
        const cutoff = 0.45;
        if (res >= cutoff) continue;
        const ratio = res / cutoff;
        const tukey = (1 - ratio * ratio) * (1 - ratio * ratio);
        const structW = 0.05 + Math.max(reference.mag[refIdx], mov.mag);
        const edgeDist = Math.min(x * invW, (width - 1 - x) * invW, ny);
        const seamW = 1 + 0.35 * Math.exp(-edgeDist / 0.14);
        const w = tukey * structW * seamW;
        if (w <= 1e-6) continue;

        // Spatial derivatives of moving (Gx, Gy) w.r.t. (mx, my).
        const dGxdMx = (mR.gx - mL.gx) / (2 * eps);
        const dGxdMy = (mD.gx - mU.gx) / (2 * eps);
        const dGydMx = (mR.gy - mL.gy) / (2 * eps);
        const dGydMy = (mD.gy - mU.gy) / (2 * eps);

        // Inverse warp (rotation=0): mx = centerX + invSx * (x - centerX - dx)
        // => d(mx)/d(dx) = -invSx, d(mx)/d(logScaleX) = -(mx - centerX)
        const dMxdDx = -invSx;
        const dMydDy = -invSy;
        jx[0] = dGxdMx * dMxdDx;
        jy[0] = dGydMx * dMxdDx;
        jx[1] = dGxdMy * dMydDy;
        jy[1] = dGydMy * dMydDy;

        if (mode === "similarity") {
          const rx = mx - centerX;
          const ry = my - centerY;
          jx[2] = -(dGxdMx * rx + dGxdMy * ry);
          jy[2] = -(dGydMx * rx + dGydMy * ry);
        } else if (mode === "anisotropic") {
          const rx = mx - centerX;
          const ry = my - centerY;
          jx[2] = -dGxdMx * rx;
          jy[2] = -dGydMx * rx;
          jx[3] = -dGxdMy * ry;
          jy[3] = -dGydMy * ry;
        }

        for (let r = 0; r < paramDim; r++) {
          const wrx = w * jx[r];
          const wry = w * jy[r];
          g[r] -= wrx * ex + wry * ey;
          for (let c = r; c < paramDim; c++) {
            H[r * paramDim + c] += wrx * jx[c] + wry * jy[c];
          }
        }
        sampleCount++;
      }
    }

    if (sampleCount < 80) break;
    for (let r = 0; r < paramDim; r++) {
      for (let c = 0; c < r; c++) {
        H[r * paramDim + c] = H[c * paramDim + r];
      }
    }

    let acceptedStep = false;
    for (let trial = 0; trial < 4; trial++) {
      const dampedH = new Float64Array(H);
      for (let r = 0; r < paramDim; r++) {
        const diag = dampedH[r * paramDim + r];
        dampedH[r * paramDim + r] = diag + Math.max(1e-6, diag) * damping + 1e-6;
      }
      const delta = solveSmallLinear(dampedH, g, paramDim);
      iterations++;
      if (!delta) {
        damping *= 10;
        continue;
      }

      // Cap single-step motion to stay inside linearization basin.
      const stepDx = Math.max(-1.5, Math.min(1.5, delta[0]));
      const stepDy = Math.max(-1.5, Math.min(1.5, delta[1]));
      const stepSx =
        paramDim >= 3 ? Math.max(-0.004, Math.min(0.004, delta[2])) : 0;
      const stepSy =
        mode === "similarity"
          ? stepSx
          : paramDim >= 4
            ? Math.max(-0.004, Math.min(0.004, delta[3]))
            : 0;

      const candidate = clampCandidateParameters(
        {
          ...params,
          dx: params.dx + stepDx,
          dy: params.dy + stepDy,
          logScaleX: params.logScaleX + stepSx,
          logScaleY: params.logScaleY + stepSy,
        },
        initial,
        maxTranslation,
        maxLogScale,
      );
      const candTransform = fromCentered(candidate, width, height);
      const candScore = structuralScore(reference, moving, candTransform, stride);
      if (candScore > bestScore + 1e-6) {
        const moveNorm = Math.hypot(
          candidate.dx - params.dx,
          candidate.dy - params.dy,
          (candidate.logScaleX - params.logScaleX) * width * 0.5,
          (candidate.logScaleY - params.logScaleY) * height * 0.5,
        );
        params = candidate;
        transform = candTransform;
        bestScore = candScore;
        damping = Math.max(1e-4, damping * 0.35);
        acceptedStep = true;
        if (moveNorm < 0.015) {
          converged = true;
        }
        break;
      }
      damping = Math.min(1e3, damping * 5);
    }

    if (converged || !acceptedStep) {
      converged = true;
      break;
    }
  }

  return { parameters: params, score: bestScore, iterations, converged };
}

/** Multi-scale joint Gauss-Newton refinement within a deliberately safe basin.
 * Replaces slow single-axis coordinate descent so coupled translation + scale
 * converge accurately to <0.02px in a fraction of the time. */
function refineStructuralTransform(
  referenceFrame: RegistrationFrame,
  movingFrame: RegistrationFrame,
  initial: SimilarityTransform,
  allowAnisotropic = false,
  schedule: RegistrationRefinementSchedule = PRECISE_REFINEMENT,
): SimilarityRefinementResult {
  const width = referenceFrame.width;
  const height = referenceFrame.height;
  const refGray = normalizedLuminance(referenceFrame);
  const movGray = normalizedLuminance(movingFrame);

  const fineRef = buildGradientField(refGray, width, height, referenceFrame.validMask);
  const fineMov = buildGradientField(movGray, width, height, movingFrame.validMask);

  const initialParams = toCentered(initial, width, height);
  const scoreBefore = structuralScore(fineRef, fineMov, initial, 2);
  let params = { ...initialParams };
  let totalIterations = 0;

  const translationOnly = schedule.translationOnlyFromLevel === 0;
  const mode: "translation" | "similarity" | "anisotropic" = translationOnly
    ? "translation"
    : allowAnisotropic
      ? "anisotropic"
      : "similarity";
  const maxTranslation = translationOnly ? 3 : 4;
  const maxLogScale = translationOnly ? 0 : 0.016;

  // Coarse 0.5x pyramid level widens capture basin when frame is large enough.
  if (!translationOnly && width >= 160 && height >= 160) {
    const coarseRefGray = downsampleGray(
      refGray,
      width,
      height,
      referenceFrame.validMask,
    );
    const coarseMovGray = downsampleGray(
      movGray,
      width,
      height,
      movingFrame.validMask,
    );
    const coarseRef = buildGradientField(
      coarseRefGray.gray,
      coarseRefGray.width,
      coarseRefGray.height,
      coarseRefGray.validMask,
    );
    const coarseMov = buildGradientField(
      coarseMovGray.gray,
      coarseMovGray.width,
      coarseMovGray.height,
      coarseMovGray.validMask,
    );
    const scaleX = coarseRef.width / width;
    const scaleY = coarseRef.height / height;
    const coarseInit: CenteredParameters = {
      ...initialParams,
      dx: initialParams.dx * scaleX,
      dy: initialParams.dy * scaleY,
    };
    const coarseRes = runGaussNewtonLevel(
      coarseRef,
      coarseMov,
      coarseInit,
      coarseInit,
      mode,
      2,
      10,
      maxTranslation * Math.max(scaleX, scaleY),
      maxLogScale,
    );
    totalIterations += coarseRes.iterations;
    const lifted: CenteredParameters = {
      ...coarseRes.parameters,
      dx: coarseRes.parameters.dx / scaleX,
      dy: coarseRes.parameters.dy / scaleY,
    };
    const liftedScore = structuralScore(
      fineRef,
      fineMov,
      fromCentered(lifted, width, height),
      2,
    );
    if (liftedScore > scoreBefore) {
      params = lifted;
    }
  }

  // Fine full-resolution joint Gauss-Newton pass.
  const fineStride = Math.max(1, Math.min(2, schedule.scoreStrides[schedule.scoreStrides.length - 1] ?? 2));
  const fineRes = runGaussNewtonLevel(
    fineRef,
    fineMov,
    initialParams,
    params,
    mode,
    fineStride,
    14,
    maxTranslation,
    maxLogScale,
  );
  totalIterations += fineRes.iterations;
  params = fineRes.parameters;

  // Final translation polish when requested on high-precision schedules.
  let converged = fineRes.converged;
  if (!translationOnly && schedule.translationSteps.length >= 6) {
    const polishRes = runGaussNewtonLevel(
      fineRef,
      fineMov,
      initialParams,
      params,
      "translation",
      fineStride,
      6,
      maxTranslation,
      maxLogScale,
    );
    totalIterations += polishRes.iterations;
    if (polishRes.score > fineRes.score) {
      params = polishRes.parameters;
    }
    converged = converged || polishRes.converged;
  }

  const finalTransform = fromCentered(params, width, height);
  const finalScore = structuralScore(fineRef, fineMov, finalTransform, 2);
  return {
    transform: finalScore > scoreBefore ? finalTransform : initial,
    scoreBefore,
    scoreAfter: Math.max(scoreBefore, finalScore),
    iterations: totalIterations,
    converged,
  };
}

export function refineSimilarityTransform(
  referenceFrame: RegistrationFrame,
  movingFrame: RegistrationFrame,
  initial: SimilarityTransform,
  allowAnisotropic = false,
  schedule: RegistrationRefinementSchedule = PRECISE_REFINEMENT,
): SimilarityRefinementResult {
  return refineStructuralTransform(
    referenceFrame,
    movingFrame,
    initial,
    allowAnisotropic,
    schedule,
  );
}

/** Measure only the residual X/Y translation after Photoshop has applied the
 * main transform. Scale and rotation are deliberately excluded. */
export function refineResidualTranslation(
  referenceFrame: RegistrationFrame,
  movingFrame: RegistrationFrame,
): SimilarityRefinementResult {
  return refineStructuralTransform(
    referenceFrame,
    movingFrame,
    { a: 1, b: 0, tx: 0, ty: 0 },
    false,
    POST_APPLY_TRANSLATION_REFINEMENT,
  );
}

/** Evaluate the constrained similarity and anisotropic refinements against the
 * exact same frames. Keeps production and lab on one implementation. */
export function refineTransformCandidates(
  referenceFrame: RegistrationFrame,
  movingFrame: RegistrationFrame,
  initial: SimilarityTransform,
  anisotropicInitial: SimilarityTransform | null,
  enableAnisotropic: boolean,
  schedule: RegistrationRefinementSchedule = PRECISE_REFINEMENT,
): TransformRefinementCandidates {
  const similarity = refineStructuralTransform(
    referenceFrame,
    movingFrame,
    initial,
    false,
    schedule,
  );
  if (!enableAnisotropic) return { similarity };
  return {
    similarity,
    anisotropic: refineStructuralTransform(
      referenceFrame,
      movingFrame,
      anisotropicInitial ?? similarity.transform,
      true,
      schedule,
    ),
  };
}
