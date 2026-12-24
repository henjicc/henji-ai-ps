import {
  REGISTRATION_ROTATION_ENABLED,
  RegistrationFrame,
  RegistrationRefinementSchedule,
  SimilarityTransform,
} from "./types";
import { PRECISE_REFINEMENT } from "./quality-profiles";
import { normalizedLuminance } from "./normalized-luminance";
import { transformComponents, transformScales } from "./transform";

interface GradientDerivatives {
  dGxdx: Float32Array;
  dGxdy: Float32Array;
  dGydx: Float32Array;
  dGydy: Float32Array;
  valid?: Uint8Array;
}

interface GradientField {
  width: number;
  height: number;
  gx: Float32Array;
  gy: Float32Array;
  mag: Float32Array;
  seamX: Float32Array;
  seamY: Float32Array;
  validMask?: Uint8Array;
  derivatives?: GradientDerivatives;
}

export interface PrecomputedRefinementGray {
  refGray: Float32Array;
  movGray: Float32Array;
}

interface RefinementPyramid {
  width: number;
  height: number;
  refGray: Float32Array;
  movGray: Float32Array;
  refValidMask?: Uint8Array;
  movValidMask?: Uint8Array;
  fineRef: GradientField;
  fineMov: GradientField;
  coarseRef?: GradientField;
  coarseMov?: GradientField;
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

const INV_MASK_WEIGHT_SMOOTH = new Float32Array([0, 1, 0.5, 1 / 3, 0.25]);

function smoothGray(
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
      INV_MASK_WEIGHT_SMOOTH[wl + 2 + wr];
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
          INV_MASK_WEIGHT_SMOOTH[wl + 2 + wr];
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
        INV_MASK_WEIGHT_SMOOTH[wu + 2 + wd];
    }
    const tmp = prevH;
    prevH = currH;
    currH = nextH;
    nextH = tmp;
  }
  return out;
}

function buildSeamTable(size: number): Float32Array {
  const table = new Float32Array(size);
  const inv = 1 / Math.max(1, size);
  const invScale = -1 / 0.14;
  for (let i = 0; i < size; i++) {
    const dist = Math.min(i * inv, (size - 1 - i) * inv);
    table[i] = 1 + 0.35 * Math.exp(dist * invScale);
  }
  return table;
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
  if (!validMask) {
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        const dx = (smoothed[idx + 1] - smoothed[idx - 1]) * 0.5;
        const dy = (smoothed[idx + width] - smoothed[idx - width]) * 0.5;
        const mSq = dx * dx + dy * dy;
        const m = Math.sqrt(mSq);
        gx[idx] = dx;
        gy[idx] = dy;
        mag[idx] = m;
        sqSum += mSq;
      }
    }
    validCount = Math.max(0, (width - 2) * (height - 2));
  } else {
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        if (!validMask[idx]) continue;
        const dx = (smoothed[idx + 1] - smoothed[idx - 1]) * 0.5;
        const dy = (smoothed[idx + width] - smoothed[idx - width]) * 0.5;
        const mSq = dx * dx + dy * dy;
        const m = Math.sqrt(mSq);
        gx[idx] = dx;
        gy[idx] = dy;
        mag[idx] = m;
        sqSum += mSq;
        validCount++;
      }
    }
  }
  const rms = Math.sqrt(sqSum / Math.max(1, validCount));
  // Normalize so typical strong edges sit near ~0.35..0.85, clamped at 1.5
  // to stay immune to isolated high-contrast noise spikes.
  const norm = Math.max(1e-3, rms * 3.0);
  const invNorm = 1 / norm;
  const clipThreshold = norm * 1.5;
  for (let i = 0; i < count; i++) {
    const m = mag[i];
    if (m <= 0) continue;
    if (m > clipThreshold) {
      const scale = 1.5 / m;
      gx[i] *= scale;
      gy[i] *= scale;
      mag[i] = 1.5;
    } else {
      gx[i] *= invNorm;
      gy[i] *= invNorm;
      mag[i] = m * invNorm;
    }
  }
  return {
    width,
    height,
    gx,
    gy,
    mag,
    seamX: buildSeamTable(width),
    seamY: buildSeamTable(height),
    validMask,
  };
}

/** Precompute central-difference spatial derivatives of (Gx, Gy) once per
 * moving pyramid layer so Gauss-Newton only needs 1 bilinear lookup per pixel
 * instead of 5 finite-difference lookups. */
function ensureDerivatives(field: GradientField): GradientDerivatives {
  if (field.derivatives) return field.derivatives;
  const { width, height, gx, gy, validMask } = field;
  const count = width * height;
  const dGxdx = new Float32Array(count);
  const dGxdy = new Float32Array(count);
  const dGydx = new Float32Array(count);
  const dGydy = new Float32Array(count);
  const valid = validMask ? new Uint8Array(count) : undefined;
  if (!validMask) {
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        dGxdx[idx] = (gx[idx + 1] - gx[idx - 1]) * 0.5;
        dGxdy[idx] = (gx[idx + width] - gx[idx - width]) * 0.5;
        dGydx[idx] = (gy[idx + 1] - gy[idx - 1]) * 0.5;
        dGydy[idx] = (gy[idx + width] - gy[idx - width]) * 0.5;
      }
    }
  } else {
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        if (
          !validMask[idx] ||
          !validMask[idx - 1] ||
          !validMask[idx + 1] ||
          !validMask[idx - width] ||
          !validMask[idx + width]
        ) {
          continue;
        }
        valid![idx] = 1;
        dGxdx[idx] = (gx[idx + 1] - gx[idx - 1]) * 0.5;
        dGxdy[idx] = (gx[idx + width] - gx[idx - width]) * 0.5;
        dGydx[idx] = (gy[idx + 1] - gy[idx - 1]) * 0.5;
        dGydy[idx] = (gy[idx + width] - gy[idx - width]) * 0.5;
      }
    }
  }
  const derivatives: GradientDerivatives = {
    dGxdx,
    dGxdy,
    dGydx,
    dGydy,
    valid,
  };
  field.derivatives = derivatives;
  return derivatives;
}

function buildRefinementPyramid(
  referenceFrame: RegistrationFrame,
  movingFrame: RegistrationFrame,
  precomputedGray?: PrecomputedRefinementGray,
): RefinementPyramid {
  const width = referenceFrame.width;
  const height = referenceFrame.height;
  const expectedCount = width * height;
  const refGray =
    precomputedGray && precomputedGray.refGray.length === expectedCount
      ? precomputedGray.refGray
      : normalizedLuminance(referenceFrame);
  const movGray =
    precomputedGray && precomputedGray.movGray.length === expectedCount
      ? precomputedGray.movGray
      : normalizedLuminance(movingFrame);
  const fineRef = buildGradientField(
    refGray,
    width,
    height,
    referenceFrame.validMask,
  );
  const fineMov = buildGradientField(
    movGray,
    width,
    height,
    movingFrame.validMask,
  );
  return {
    width,
    height,
    refGray,
    movGray,
    refValidMask: referenceFrame.validMask,
    movValidMask: movingFrame.validMask,
    fineRef,
    fineMov,
  };
}

function ensureCoarsePyramid(
  pyramid: RefinementPyramid,
): { coarseRef: GradientField; coarseMov: GradientField } | null {
  if (pyramid.width < 160 || pyramid.height < 160) return null;
  if (pyramid.coarseRef && pyramid.coarseMov) {
    return { coarseRef: pyramid.coarseRef, coarseMov: pyramid.coarseMov };
  }
  const coarseRefGray = downsampleGray(
    pyramid.refGray,
    pyramid.width,
    pyramid.height,
    pyramid.refValidMask,
  );
  const coarseMovGray = downsampleGray(
    pyramid.movGray,
    pyramid.width,
    pyramid.height,
    pyramid.movValidMask,
  );
  pyramid.coarseRef = buildGradientField(
    coarseRefGray.gray,
    coarseRefGray.width,
    coarseRefGray.height,
    coarseRefGray.validMask,
  );
  pyramid.coarseMov = buildGradientField(
    coarseMovGray.gray,
    coarseMovGray.width,
    coarseMovGray.height,
    coarseMovGray.validMask,
  );
  return { coarseRef: pyramid.coarseRef, coarseMov: pyramid.coarseMov };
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

function structuralScore(
  reference: GradientField,
  moving: GradientField,
  transform: SimilarityTransform,
  stride = 2,
): number {
  const ta = transform.a;
  const tb = transform.b;
  const tc = transform.c ?? -tb;
  const td = transform.d ?? ta;
  const det = ta * td - tb * tc;
  if (Math.abs(det) < 1e-8) return -Infinity;
  const invDet = 1 / det;
  const ia = td * invDet;
  const ic = -tc * invDet;
  const ib = -tb * invDet;
  const id = ta * invDet;
  const ttx = transform.tx;
  const tty = transform.ty;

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
  const seamX = reference.seamX;
  const seamY = reference.seamY;
  const movGx = moving.gx;
  const movGy = moving.gy;
  const movMag = moving.mag;
  const movMask = moving.validMask;

  let weightedError = 0;
  let weightSum = 0;
  let samples = 0;
  const huberThreshSq = 0.0256; // 0.16 * 0.16

  if (ib === 0 && ic === 0 && ia > 0) {
    // Axis-aligned fast path (standard rotation-disabled mode): y-mapping is constant per row.
    const baseMx = -ia * ttx;
    let xStart = 3;
    const minXReal = -baseMx / ia;
    if (minXReal > xStart) {
      const steps = Math.ceil((minXReal - 3) / stride);
      xStart = 3 + Math.max(0, steps) * stride;
    }
    const maxXLimit = Math.min(refW - 3, Math.ceil((maxMovX - baseMx) / ia));
    // Precompute 1D column lookup once instead of recomputing Math.floor(mx) per pixel.
    const maxCols = Math.max(0, Math.ceil((maxXLimit - xStart) / stride));
    const colX = new Int32Array(maxCols);
    const colX0 = new Int32Array(maxCols);
    const colFx = new Float32Array(maxCols);
    const colSeam = new Float32Array(maxCols);
    let colCount = 0;
    for (let x = xStart; x < maxXLimit; x += stride) {
      const mx = ia * x + baseMx;
      const x0 = Math.floor(mx);
      if (x0 < 0 || x0 >= maxMovX) continue;
      colX[colCount] = x;
      colX0[colCount] = x0;
      colFx[colCount] = mx - x0;
      colSeam[colCount] = seamX[x];
      colCount++;
    }
    for (let y = 3; y < refH - 3; y += stride) {
      const my = id * (y - tty);
      const y0 = Math.floor(my);
      if (y0 < 0 || y0 >= maxMovY) continue;
      const fy = my - y0;
      const invFy = 1 - fy;
      const movRow0 = y0 * movW;
      const movRow1 = movRow0 + movW;
      const refRow = y * refW;
      const syWeight = seamY[y];
      if (!refMask && !movMask) {
        for (let ci = 0; ci < colCount; ci++) {
          const x = colX[ci];
          const x0 = colX0[ci];
          const refIdx = refRow + x;
          const i00 = movRow0 + x0;
          const i10 = i00 + 1;
          const i01 = movRow1 + x0;
          const i11 = i01 + 1;
          const fx = colFx[ci];
          const invFx = 1 - fx;
          const w00 = invFx * invFy;
          const w10 = fx * invFy;
          const w01 = invFx * fy;
          const w11 = fx * fy;

          const mgx =
            movGx[i00] * w00 +
            movGx[i10] * w10 +
            movGx[i01] * w01 +
            movGx[i11] * w11;
          const mgy =
            movGy[i00] * w00 +
            movGy[i10] * w10 +
            movGy[i01] * w01 +
            movGy[i11] * w11;
          const mmag =
            movMag[i00] * w00 +
            movMag[i10] * w10 +
            movMag[i01] * w01 +
            movMag[i11] * w11;

          const ex = refGx[refIdx] - mgx;
          const ey = refGy[refIdx] - mgy;
          const resSq = ex * ex + ey * ey;
          const robustWeight =
            resSq <= huberThreshSq ? 1 : 0.16 / Math.sqrt(resSq);
          const rMag = refMag[refIdx];
          const structureWeight = 0.05 + (rMag > mmag ? rMag : mmag);
          const sxWeight = colSeam[ci];
          const seamWeight = sxWeight > syWeight ? sxWeight : syWeight;
          const weight = robustWeight * structureWeight * seamWeight;
          weightedError += weight * resSq;
          weightSum += weight;
          samples++;
        }
      } else {
        for (let ci = 0; ci < colCount; ci++) {
          const x = colX[ci];
          const refIdx = refRow + x;
          if (refMask && !refMask[refIdx]) continue;
          const x0 = colX0[ci];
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
          const fx = colFx[ci];
          const invFx = 1 - fx;
          const w00 = invFx * invFy;
          const w10 = fx * invFy;
          const w01 = invFx * fy;
          const w11 = fx * fy;

          const mgx =
            movGx[i00] * w00 +
            movGx[i10] * w10 +
            movGx[i01] * w01 +
            movGx[i11] * w11;
          const mgy =
            movGy[i00] * w00 +
            movGy[i10] * w10 +
            movGy[i01] * w01 +
            movGy[i11] * w11;
          const mmag =
            movMag[i00] * w00 +
            movMag[i10] * w10 +
            movMag[i01] * w01 +
            movMag[i11] * w11;

          const ex = refGx[refIdx] - mgx;
          const ey = refGy[refIdx] - mgy;
          const resSq = ex * ex + ey * ey;
          const robustWeight =
            resSq <= huberThreshSq ? 1 : 0.16 / Math.sqrt(resSq);
          const rMag = refMag[refIdx];
          const structureWeight = 0.05 + (rMag > mmag ? rMag : mmag);
          const sxWeight = colSeam[ci];
          const seamWeight = sxWeight > syWeight ? sxWeight : syWeight;
          const weight = robustWeight * structureWeight * seamWeight;
          weightedError += weight * resSq;
          weightSum += weight;
          samples++;
        }
      }
    }
  } else {
    for (let y = 3; y < refH - 3; y += stride) {
      const refRow = y * refW;
      const syWeight = seamY[y];
      const dyT = y - tty;
      const baseMx = ic * dyT - ia * ttx;
      const baseMy = id * dyT - ib * ttx;
      for (let x = 3; x < refW - 3; x += stride) {
        const refIdx = refRow + x;
        if (refMask && !refMask[refIdx]) continue;
        const mx = ia * x + baseMx;
        const my = ib * x + baseMy;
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
        const fx = mx - x0;
        const fy = my - y0;
        const invFx = 1 - fx;
        const invFy = 1 - fy;
        const w00 = invFx * invFy;
        const w10 = fx * invFy;
        const w01 = invFx * fy;
        const w11 = fx * fy;

        const mgx =
          movGx[i00] * w00 +
          movGx[i10] * w10 +
          movGx[i01] * w01 +
          movGx[i11] * w11;
        const mgy =
          movGy[i00] * w00 +
          movGy[i10] * w10 +
          movGy[i01] * w01 +
          movGy[i11] * w11;
        const mmag =
          movMag[i00] * w00 +
          movMag[i10] * w10 +
          movMag[i01] * w01 +
          movMag[i11] * w11;

        const ex = refGx[refIdx] - mgx;
        const ey = refGy[refIdx] - mgy;
        const resSq = ex * ex + ey * ey;
        // Huber/Tukey-like robust weight suppresses edited objects cleanly.
        const robustWeight =
          resSq <= huberThreshSq ? 1 : 0.16 / Math.sqrt(resSq);
        const rMag = refMag[refIdx];
        const structureWeight = 0.05 + (rMag > mmag ? rMag : mmag);
        const sxWeight = seamX[x];
        const seamWeight = sxWeight > syWeight ? sxWeight : syWeight;
        const weight = robustWeight * structureWeight * seamWeight;
        weightedError += weight * resSq;
        weightSum += weight;
        samples++;
      }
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
  convergenceThreshold = 0.015,
  initialScore?: number,
): {
  parameters: CenteredParameters;
  score: number;
  iterations: number;
  converged: boolean;
  lastMoveNorm: number;
} {
  const width = reference.width;
  const height = reference.height;
  const centerX = width / 2;
  const centerY = height / 2;

  const refGx = reference.gx;
  const refGy = reference.gy;
  const refMag = reference.mag;
  const refMask = reference.validMask;
  const seamX = reference.seamX;
  const seamY = reference.seamY;

  const movW = moving.width;
  const movH = moving.height;
  const maxMovDerivX = movW - 2;
  const maxMovDerivY = movH - 2;
  const movGx = moving.gx;
  const movGy = moving.gy;
  const movMag = moving.mag;
  const derivs = ensureDerivatives(moving);
  const dGxdxArr = derivs.dGxdx;
  const dGxdyArr = derivs.dGxdy;
  const dGydxArr = derivs.dGydx;
  const dGydyArr = derivs.dGydy;
  const derivValid = derivs.valid;

  const paramDim =
    mode === "translation" ? 2 : mode === "similarity" ? 3 : 4;

  let params = { ...current };
  let transform = fromCentered(params, width, height);
  let bestScore =
    initialScore !== undefined
      ? initialScore
      : structuralScore(reference, moving, transform, stride);
  let damping = 1e-2;
  let iterations = 0;
  let converged = false;
  let lastMoveNorm = 0;

  const cutoff = 0.45;
  const cutoffSq = cutoff * cutoff;
  const invCutoffSq = 1 / cutoffSq;
  const H = new Float64Array(paramDim * paramDim);
  const g = new Float64Array(paramDim);

  for (let iter = 0; iter < maxIterations; iter++) {
    const invSx = Math.exp(-params.logScaleX);
    const invSy = Math.exp(-params.logScaleY);

    const ta = transform.a;
    const tb = transform.b;
    const tc = transform.c ?? -tb;
    const td = transform.d ?? ta;
    const det = ta * td - tb * tc;
    if (Math.abs(det) < 1e-8) break;
    const invDet = 1 / det;
    const ia = td * invDet;
    const ic = -tc * invDet;
    const ib = -tb * invDet;
    const id = ta * invDet;
    const ttx = transform.tx;
    const tty = transform.ty;

    // Scalar accumulators keep the small 2x2..4x4 normal equations in registers.
    let g0 = 0;
    let g1 = 0;
    let g2 = 0;
    let g3 = 0;
    let h00 = 0;
    let h01 = 0;
    let h02 = 0;
    let h03 = 0;
    let h11 = 0;
    let h12 = 0;
    let h13 = 0;
    let h22 = 0;
    let h23 = 0;
    let h33 = 0;
    const dMxdDx = -invSx;
    const dMydDy = -invSy;
    let sampleCount = 0;

    const axisAligned = ib === 0 && ic === 0 && ia > 0;
    const axisBaseMx = -ia * ttx;

    if (axisAligned) {
      let axisXStart = 3;
      const minXReal = (1 - axisBaseMx) / ia;
      if (minXReal > axisXStart) {
        const steps = Math.ceil((minXReal - 3) / stride);
        axisXStart = 3 + Math.max(0, steps) * stride;
      }
      const axisXEnd = Math.min(
        width - 3,
        Math.ceil((maxMovDerivX - axisBaseMx) / ia),
      );
      const maxCols = Math.max(0, Math.ceil((axisXEnd - axisXStart) / stride));
      const colX = new Int32Array(maxCols);
      const colX0 = new Int32Array(maxCols);
      const colFx = new Float32Array(maxCols);
      const colRx = new Float32Array(maxCols);
      const colSeam = new Float32Array(maxCols);
      let colCount = 0;
      for (let x = axisXStart; x < axisXEnd; x += stride) {
        const mx = ia * x + axisBaseMx;
        const x0 = Math.floor(mx);
        if (x0 < 1 || x0 >= maxMovDerivX) continue;
        colX[colCount] = x;
        colX0[colCount] = x0;
        colFx[colCount] = mx - x0;
        colRx[colCount] = mx - centerX;
        colSeam[colCount] = seamX[x];
        colCount++;
      }

      const unmasked = !refMask && !derivValid;
      for (let y = 3; y < height - 3; y += stride) {
        const baseMy = id * (y - tty);
        const rowY0 = Math.floor(baseMy);
        if (rowY0 < 1 || rowY0 >= maxMovDerivY) continue;
        const rowFy = baseMy - rowY0;
        const rowInvFy = 1 - rowFy;
        const rowMov0 = rowY0 * movW;
        const rowMov1 = rowMov0 + movW;
        const rowRy = baseMy - centerY;
        const refRow = y * width;
        const syWeight = seamY[y];

        for (let ci = 0; ci < colCount; ci++) {
          const refIdx = refRow + colX[ci];
          if (!unmasked && refMask && !refMask[refIdx]) continue;
          const x0 = colX0[ci];
          const i00 = rowMov0 + x0;
          const i10 = i00 + 1;
          const i01 = rowMov1 + x0;
          const i11 = i01 + 1;
          if (
            !unmasked &&
            derivValid &&
            (!derivValid[i00] ||
              !derivValid[i10] ||
              !derivValid[i01] ||
              !derivValid[i11])
          ) {
            continue;
          }

          const fx = colFx[ci];
          const invFx = 1 - fx;
          const w00 = invFx * rowInvFy;
          const w10 = fx * rowInvFy;
          const w01 = invFx * rowFy;
          const w11 = fx * rowFy;

          const mgx =
            movGx[i00] * w00 +
            movGx[i10] * w10 +
            movGx[i01] * w01 +
            movGx[i11] * w11;
          const mgy =
            movGy[i00] * w00 +
            movGy[i10] * w10 +
            movGy[i01] * w01 +
            movGy[i11] * w11;

          const ex = mgx - refGx[refIdx];
          const ey = mgy - refGy[refIdx];
          const resSq = ex * ex + ey * ey;
          if (resSq >= cutoffSq) continue;
          const oneMinusR2 = 1 - resSq * invCutoffSq;
          const tukey = oneMinusR2 * oneMinusR2;

          const mmag =
            movMag[i00] * w00 +
            movMag[i10] * w10 +
            movMag[i01] * w01 +
            movMag[i11] * w11;
          const rMag = refMag[refIdx];
          const structW = 0.05 + (rMag > mmag ? rMag : mmag);
          const sxWeight = colSeam[ci];
          const seamW = sxWeight > syWeight ? sxWeight : syWeight;
          const w = tukey * structW * seamW;
          if (w <= 1e-6) continue;

          const dGxdMx =
            dGxdxArr[i00] * w00 +
            dGxdxArr[i10] * w10 +
            dGxdxArr[i01] * w01 +
            dGxdxArr[i11] * w11;
          const dGxdMy =
            dGxdyArr[i00] * w00 +
            dGxdyArr[i10] * w10 +
            dGxdyArr[i01] * w01 +
            dGxdyArr[i11] * w11;
          const dGydMx =
            dGydxArr[i00] * w00 +
            dGydxArr[i10] * w10 +
            dGydxArr[i01] * w01 +
            dGydxArr[i11] * w11;
          const dGydMy =
            dGydyArr[i00] * w00 +
            dGydyArr[i10] * w10 +
            dGydyArr[i01] * w01 +
            dGydyArr[i11] * w11;

          const jx0 = dGxdMx * dMxdDx;
          const jy0 = dGydMx * dMxdDx;
          const jx1 = dGxdMy * dMydDy;
          const jy1 = dGydMy * dMydDy;
          const w0x = w * jx0;
          const w0y = w * jy0;
          const w1x = w * jx1;
          const w1y = w * jy1;

          g0 -= w0x * ex + w0y * ey;
          g1 -= w1x * ex + w1y * ey;
          h00 += w0x * jx0 + w0y * jy0;
          h01 += w0x * jx1 + w0y * jy1;
          h11 += w1x * jx1 + w1y * jy1;

          if (paramDim === 3) {
            const rx = colRx[ci];
            const jx2 = -(dGxdMx * rx + dGxdMy * rowRy);
            const jy2 = -(dGydMx * rx + dGydMy * rowRy);
            const w2x = w * jx2;
            const w2y = w * jy2;
            g2 -= w2x * ex + w2y * ey;
            h02 += w0x * jx2 + w0y * jy2;
            h12 += w1x * jx2 + w1y * jy2;
            h22 += w2x * jx2 + w2y * jy2;
          } else if (paramDim === 4) {
            const rx = colRx[ci];
            const jx2 = -dGxdMx * rx;
            const jy2 = -dGydMx * rx;
            const jx3 = -dGxdMy * rowRy;
            const jy3 = -dGydMy * rowRy;
            const w2x = w * jx2;
            const w2y = w * jy2;
            const w3x = w * jx3;
            const w3y = w * jy3;
            g2 -= w2x * ex + w2y * ey;
            g3 -= w3x * ex + w3y * ey;
            h02 += w0x * jx2 + w0y * jy2;
            h03 += w0x * jx3 + w0y * jy3;
            h12 += w1x * jx2 + w1y * jy2;
            h13 += w1x * jx3 + w1y * jy3;
            h22 += w2x * jx2 + w2y * jy2;
            h23 += w2x * jx3 + w2y * jy3;
            h33 += w3x * jx3 + w3y * jy3;
          }
          sampleCount++;
        }
      }
    } else {
      for (let y = 3; y < height - 3; y += stride) {
        const refRow = y * width;
        const syWeight = seamY[y];
        const dyT = y - tty;
        const baseMx = ic * dyT - ia * ttx;
        const baseMy = id * dyT - ib * ttx;
        for (let x = 3; x < width - 3; x += stride) {
          const refIdx = refRow + x;
          if (refMask && !refMask[refIdx]) continue;
          const mx = ia * x + baseMx;
          const my = ib * x + baseMy;
          const x0 = Math.floor(mx);
          const y0 = Math.floor(my);
          if (x0 < 1 || y0 < 1 || x0 >= maxMovDerivX || y0 >= maxMovDerivY) {
            continue;
          }
          const i00 = y0 * movW + x0;
          const i10 = i00 + 1;
          const i01 = i00 + movW;
          const i11 = i01 + 1;
          if (
            derivValid &&
            (!derivValid[i00] ||
              !derivValid[i10] ||
              !derivValid[i01] ||
              !derivValid[i11])
          ) {
            continue;
          }

          const fx = mx - x0;
          const fy = my - y0;
          const invFx = 1 - fx;
          const invFy = 1 - fy;
          const w00 = invFx * invFy;
          const w10 = fx * invFy;
          const w01 = invFx * fy;
          const w11 = fx * fy;

          const mgx =
            movGx[i00] * w00 +
            movGx[i10] * w10 +
            movGx[i01] * w01 +
            movGx[i11] * w11;
          const mgy =
            movGy[i00] * w00 +
            movGy[i10] * w10 +
            movGy[i01] * w01 +
            movGy[i11] * w11;

          const ex = mgx - refGx[refIdx];
          const ey = mgy - refGy[refIdx];
          const resSq = ex * ex + ey * ey;
          if (resSq >= cutoffSq) continue;
          const oneMinusR2 = 1 - resSq * invCutoffSq;
          const tukey = oneMinusR2 * oneMinusR2;

          const mmag =
            movMag[i00] * w00 +
            movMag[i10] * w10 +
            movMag[i01] * w01 +
            movMag[i11] * w11;
          const rMag = refMag[refIdx];
          const structW = 0.05 + (rMag > mmag ? rMag : mmag);
          const sxWeight = seamX[x];
          const seamW = sxWeight > syWeight ? sxWeight : syWeight;
          const w = tukey * structW * seamW;
          if (w <= 1e-6) continue;

          const dGxdMx =
            dGxdxArr[i00] * w00 +
            dGxdxArr[i10] * w10 +
            dGxdxArr[i01] * w01 +
            dGxdxArr[i11] * w11;
          const dGxdMy =
            dGxdyArr[i00] * w00 +
            dGxdyArr[i10] * w10 +
            dGxdyArr[i01] * w01 +
            dGxdyArr[i11] * w11;
          const dGydMx =
            dGydxArr[i00] * w00 +
            dGydxArr[i10] * w10 +
            dGydxArr[i01] * w01 +
            dGydxArr[i11] * w11;
          const dGydMy =
            dGydyArr[i00] * w00 +
            dGydyArr[i10] * w10 +
            dGydyArr[i01] * w01 +
            dGydyArr[i11] * w11;

          const jx0 = dGxdMx * dMxdDx;
          const jy0 = dGydMx * dMxdDx;
          const jx1 = dGxdMy * dMydDy;
          const jy1 = dGydMy * dMydDy;
          const w0x = w * jx0;
          const w0y = w * jy0;
          const w1x = w * jx1;
          const w1y = w * jy1;

          g0 -= w0x * ex + w0y * ey;
          g1 -= w1x * ex + w1y * ey;
          h00 += w0x * jx0 + w0y * jy0;
          h01 += w0x * jx1 + w0y * jy1;
          h11 += w1x * jx1 + w1y * jy1;

          if (paramDim === 3) {
            const rx = mx - centerX;
            const ry = my - centerY;
            const jx2 = -(dGxdMx * rx + dGxdMy * ry);
            const jy2 = -(dGydMx * rx + dGydMy * ry);
            const w2x = w * jx2;
            const w2y = w * jy2;
            g2 -= w2x * ex + w2y * ey;
            h02 += w0x * jx2 + w0y * jy2;
            h12 += w1x * jx2 + w1y * jy2;
            h22 += w2x * jx2 + w2y * jy2;
          } else if (paramDim === 4) {
            const rx = mx - centerX;
            const ry = my - centerY;
            const jx2 = -dGxdMx * rx;
            const jy2 = -dGydMx * rx;
            const jx3 = -dGxdMy * ry;
            const jy3 = -dGydMy * ry;
            const w2x = w * jx2;
            const w2y = w * jy2;
            const w3x = w * jx3;
            const w3y = w * jy3;
            g2 -= w2x * ex + w2y * ey;
            g3 -= w3x * ex + w3y * ey;
            h02 += w0x * jx2 + w0y * jy2;
            h03 += w0x * jx3 + w0y * jy3;
            h12 += w1x * jx2 + w1y * jy2;
            h13 += w1x * jx3 + w1y * jy3;
            h22 += w2x * jx2 + w2y * jy2;
            h23 += w2x * jx3 + w2y * jy3;
            h33 += w3x * jx3 + w3y * jy3;
          }
          sampleCount++;
        }
      }
    }

    if (sampleCount < 80) break;
    g[0] = g0;
    g[1] = g1;
    if (paramDim === 2) {
      H[0] = h00;
      H[1] = h01;
      H[2] = h01;
      H[3] = h11;
    } else if (paramDim === 3) {
      g[2] = g2;
      H[0] = h00;
      H[1] = h01;
      H[2] = h02;
      H[3] = h01;
      H[4] = h11;
      H[5] = h12;
      H[6] = h02;
      H[7] = h12;
      H[8] = h22;
    } else {
      g[2] = g2;
      g[3] = g3;
      H[0] = h00;
      H[1] = h01;
      H[2] = h02;
      H[3] = h03;
      H[4] = h01;
      H[5] = h11;
      H[6] = h12;
      H[7] = h13;
      H[8] = h02;
      H[9] = h12;
      H[10] = h22;
      H[11] = h23;
      H[12] = h03;
      H[13] = h13;
      H[14] = h23;
      H[15] = h33;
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
      const moveNorm = Math.hypot(
        candidate.dx - params.dx,
        candidate.dy - params.dy,
        (candidate.logScaleX - params.logScaleX) * width * 0.5,
        (candidate.logScaleY - params.logScaleY) * height * 0.5,
      );
      // Higher damping only shrinks the step further; bail out on sub-0.0001px moves.
      if (moveNorm < 1e-4 || (trial > 0 && moveNorm < 5e-4)) {
        converged = true;
        break;
      }
      const candTransform = fromCentered(candidate, width, height);
      const candScore = structuralScore(reference, moving, candTransform, stride);
      if (candScore > bestScore + 1e-6) {
        params = candidate;
        transform = candTransform;
        bestScore = candScore;
        lastMoveNorm = moveNorm;
        damping = Math.max(1e-4, damping * 0.35);
        acceptedStep = true;
        if (moveNorm < convergenceThreshold) {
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

  return {
    parameters: params,
    score: bestScore,
    iterations,
    converged,
    lastMoveNorm,
  };
}

interface RefinementBudget {
  coarseMaxIterations?: number;
  fineMaxIterations?: number;
  skipPolish?: boolean;
  initialScore?: number;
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
  sharedPyramid?: RefinementPyramid,
  budget?: RefinementBudget,
): SimilarityRefinementResult {
  const translationOnly = schedule.translationOnlyFromLevel === 0;
  const pyramid =
    sharedPyramid ?? buildRefinementPyramid(referenceFrame, movingFrame);
  const { width, height, fineRef, fineMov } = pyramid;

  const initialParams = toCentered(initial, width, height);
  const scoreBefore =
    budget?.initialScore !== undefined
      ? budget.initialScore
      : structuralScore(fineRef, fineMov, initial, 2);
  let params = { ...initialParams };
  let currentScoreAtStride2 = scoreBefore;
  let totalIterations = 0;

  const mode: "translation" | "similarity" | "anisotropic" = translationOnly
    ? "translation"
    : allowAnisotropic
      ? "anisotropic"
      : "similarity";
  const maxTranslation = translationOnly ? 3 : 4;
  const maxLogScale = translationOnly ? 0 : 0.016;
  const coarseMaxIterations = budget?.coarseMaxIterations ?? 10;
  const fineMaxIterations = budget?.fineMaxIterations ?? 14;

  // Coarse 0.5x pyramid level widens capture basin when frame is large enough
  // and the initial transform is not already near pixel-locked.
  if (!translationOnly && coarseMaxIterations > 0 && scoreBefore < 0.96) {
    const coarse = ensureCoarsePyramid(pyramid);
    if (coarse) {
      const { coarseRef, coarseMov } = coarse;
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
        coarseMaxIterations,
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
        currentScoreAtStride2 = liftedScore;
      }
    }
  }

  // Fine full-resolution joint Gauss-Newton pass.
  const fineStride = Math.max(
    1,
    Math.min(2, schedule.scoreStrides[schedule.scoreStrides.length - 1] ?? 2),
  );
  let converged: boolean;
  let finalScoreAtFineStride: number | undefined;
  if (translationOnly && fineStride === 1) {
    // Run fast stride=2 convergence (< 0.05px) first, then cap stride=1
    // full-resolution polish to at most 2 iterations for identical sub-pixel precision.
    const fastRes = runGaussNewtonLevel(
      fineRef,
      fineMov,
      initialParams,
      params,
      "translation",
      2,
      12,
      maxTranslation,
      0,
      0.05,
      currentScoreAtStride2,
    );
    totalIterations += fastRes.iterations;
    params = fastRes.parameters;

    const polishRes = runGaussNewtonLevel(
      fineRef,
      fineMov,
      initialParams,
      params,
      "translation",
      1,
      2,
      maxTranslation,
      0,
      0.015,
    );
    totalIterations += polishRes.iterations;
    params = polishRes.parameters;
    converged = fastRes.converged || polishRes.converged;
  } else {
    const fineRes = runGaussNewtonLevel(
      fineRef,
      fineMov,
      initialParams,
      params,
      mode,
      fineStride,
      fineMaxIterations,
      maxTranslation,
      maxLogScale,
      0.015,
      fineStride === 2 ? currentScoreAtStride2 : undefined,
    );
    totalIterations += fineRes.iterations;
    params = fineRes.parameters;
    finalScoreAtFineStride = fineRes.score;

    // Skip final translation polish when the joint pass already converged cleanly
    // below sub-pixel tolerance with low residual.
    converged = fineRes.converged;
    const alreadySettled =
      fineRes.converged &&
      fineRes.lastMoveNorm < 0.015 &&
      fineRes.score >= 0.65;
    if (
      !translationOnly &&
      !budget?.skipPolish &&
      !alreadySettled &&
      schedule.translationSteps.length >= 6
    ) {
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
        0.015,
        fineRes.score,
      );
      totalIterations += polishRes.iterations;
      if (polishRes.score > fineRes.score) {
        params = polishRes.parameters;
        finalScoreAtFineStride = polishRes.score;
      }
      converged = converged || polishRes.converged;
    }
  }

  const finalTransform = fromCentered(params, width, height);
  const finalScore =
    fineStride === 2 && finalScoreAtFineStride !== undefined
      ? finalScoreAtFineStride
      : structuralScore(fineRef, fineMov, finalTransform, 2);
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
 * exact same frames, sharing one precomputed gradient pyramid across both candidates. */
export function refineTransformCandidates(
  referenceFrame: RegistrationFrame,
  movingFrame: RegistrationFrame,
  initial: SimilarityTransform,
  anisotropicInitial: SimilarityTransform | null,
  enableAnisotropic: boolean,
  schedule: RegistrationRefinementSchedule = PRECISE_REFINEMENT,
  precomputedGray?: PrecomputedRefinementGray,
): TransformRefinementCandidates {
  const sharedPyramid = buildRefinementPyramid(
    referenceFrame,
    movingFrame,
    precomputedGray,
  );
  const similarity = refineStructuralTransform(
    referenceFrame,
    movingFrame,
    initial,
    false,
    schedule,
    sharedPyramid,
  );
  if (!enableAnisotropic) return { similarity };

  // When similarity is already pixel-locked without a feature anisotropic seed,
  // avoid running redundant 4-DoF pyramid iterations.
  if (!anisotropicInitial && similarity.converged && similarity.scoreAfter >= 0.985) {
    return {
      similarity,
      anisotropic: {
        transform: similarity.transform,
        scoreBefore: similarity.scoreAfter,
        scoreAfter: similarity.scoreAfter,
        iterations: 0,
        converged: true,
      },
    };
  }

  const tightAnisotropicBudget: RefinementBudget | undefined =
    !anisotropicInitial && similarity.converged && similarity.scoreAfter >= 0.96
      ? {
          coarseMaxIterations: 0,
          fineMaxIterations: 6,
          skipPolish: true,
          initialScore: similarity.scoreAfter,
        }
      : !anisotropicInitial && similarity.converged
        ? {
            coarseMaxIterations: 0,
            fineMaxIterations: 8,
            skipPolish: true,
            initialScore: similarity.scoreAfter,
          }
        : !anisotropicInitial
          ? { initialScore: similarity.scoreAfter }
          : undefined;

  return {
    similarity,
    anisotropic: refineStructuralTransform(
      referenceFrame,
      movingFrame,
      anisotropicInitial ?? similarity.transform,
      true,
      schedule,
      sharedPyramid,
      tightAnisotropicBudget,
    ),
  };
}
