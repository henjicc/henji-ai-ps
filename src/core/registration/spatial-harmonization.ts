import type { RegistrationFrame } from "./types";
import {
  prepareSmoothedFrame,
  type PhotometricModel,
  type PreparedSmoothedFramePair,
} from "./photometric";
import {
  applyCompiledPhotometric,
  compilePhotometricTransform,
} from "./photometric-curves";
import { quickselect } from "./quickselect";

export interface SpatialColorField {
  gridWidth: number;
  gridHeight: number;
  /** Row-major [dr, dg, db] per grid cell in post-global RGB space (0..255). */
  deltas: Float32Array;
  accepted: boolean;
  rejectionReason?: string;
  baselineRmse: number;
  rmse: number;
  baselineSeamRmse: number;
  seamRmse: number;
  maxAbsDelta: number;
  anchoredFraction: number;
  anchoredSides: number;
  validationSamples: number;
}

interface SpatialSample {
  x: number;
  y: number;
  nx: number;
  ny: number;
  delta: [number, number, number];
  flatWeight: number;
  isSeam: boolean;
  validation: boolean;
  excluded: boolean;
}

const MAX_SPATIAL_SAMPLES = 48_000;
const MIN_SPATIAL_VALIDATION_SAMPLES = 96;
const MAX_SPATIAL_DELTA = 22;
const MAX_PRECOMP_STEP = 24;
const MIN_PEAK_DELTA = 1.5;
const MIN_ANCHORED_FRACTION = 0.25;
const MIN_ANCHORED_SIDES = 2;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function solve3x3(mat: Float64Array, rhs: Float64Array): [number, number, number] | null {
  const a = new Float64Array(mat);
  const b = new Float64Array(rhs);
  for (let col = 0; col < 3; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(a[col * 3 + col]);
    for (let row = col + 1; row < 3; row++) {
      const v = Math.abs(a[row * 3 + col]);
      if (v > pivotAbs) {
        pivotAbs = v;
        pivotRow = row;
      }
    }
    if (pivotAbs < 1e-10) return null;
    if (pivotRow !== col) {
      for (let k = col; k < 3; k++) {
        const tmp = a[col * 3 + k];
        a[col * 3 + k] = a[pivotRow * 3 + k];
        a[pivotRow * 3 + k] = tmp;
      }
      const tmpB = b[col];
      b[col] = b[pivotRow];
      b[pivotRow] = tmpB;
    }
    const diag = a[col * 3 + col];
    for (let row = col + 1; row < 3; row++) {
      const f = a[row * 3 + col] / diag;
      for (let k = col + 1; k < 3; k++) {
        a[row * 3 + k] -= f * a[col * 3 + k];
      }
      b[row] -= f * b[col];
    }
  }
  const x2 = b[2] / a[8];
  const x1 = (b[1] - a[5] * x2) / a[4];
  const x0 = (b[0] - a[1] * x1 - a[2] * x2) / a[0];
  if (!Number.isFinite(x0) || !Number.isFinite(x1) || !Number.isFinite(x2)) {
    return null;
  }
  return [x0, x1, x2];
}

/** Robust IRLS 2D linear illumination plane per channel so smooth spatial
 * lighting gradients are separated from true local edits during exclusion. */
function fitRobustResidualPlane(
  samples: readonly SpatialSample[],
): [[number, number, number], [number, number, number], [number, number, number]] {
  const planes: [
    [number, number, number],
    [number, number, number],
    [number, number, number],
  ] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const weights = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    weights[i] = samples[i].validation ? 0 : samples[i].flatWeight;
  }

  const resBuf = new Float32Array(samples.length);
  const resScratch = new Float32Array(samples.length);
  const inv3 = 1 / 3;

  for (let iter = 0; iter < 4; iter++) {
    const baseMat = new Float64Array(9);
    const rhsList = [new Float64Array(3), new Float64Array(3), new Float64Array(3)];
    let totalW = 0;
    for (let i = 0; i < samples.length; i++) {
      const w = weights[i];
      if (w <= 0) continue;
      totalW += w;
      const s = samples[i];
      const u = s.nx - 0.5;
      const v = s.ny - 0.5;
      baseMat[0] += w * u * u;
      baseMat[1] += w * u * v;
      baseMat[2] += w * u;
      baseMat[4] += w * v * v;
      baseMat[5] += w * v;
      baseMat[8] += w;
      for (let c = 0; c < 3; c++) {
        rhsList[c][0] += w * u * s.delta[c];
        rhsList[c][1] += w * v * s.delta[c];
        rhsList[c][2] += w * s.delta[c];
      }
    }
    baseMat[3] = baseMat[1];
    baseMat[6] = baseMat[2];
    baseMat[7] = baseMat[5];
    if (totalW <= 1e-6) break;
    const ridge = totalW * 0.01;
    baseMat[0] += ridge;
    baseMat[4] += ridge;
    baseMat[8] += ridge * 0.1;

    for (let c = 0; c < 3; c++) {
      const solved = solve3x3(baseMat, rhsList[c]);
      if (solved) {
        planes[c] = [
          clamp(solved[0], -48, 48),
          clamp(solved[1], -48, 48),
          clamp(solved[2], -24, 24),
        ];
      }
    }

    const p00 = planes[0][0];
    const p01 = planes[0][1];
    const p02 = planes[0][2];
    const p10 = planes[1][0];
    const p11 = planes[1][1];
    const p12 = planes[1][2];
    const p20 = planes[2][0];
    const p21 = planes[2][1];
    const p22 = planes[2][2];

    let trainCount = 0;
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].validation) continue;
      const s = samples[i];
      const u = s.nx - 0.5;
      const v = s.ny - 0.5;
      const d0 = s.delta[0] - (p00 * u + p01 * v + p02);
      const d1 = s.delta[1] - (p10 * u + p11 * v + p12);
      const d2 = s.delta[2] - (p20 * u + p21 * v + p22);
      const err = Math.sqrt((d0 * d0 + d1 * d1 + d2 * d2) * inv3);
      resBuf[i] = err;
      resScratch[trainCount++] = err;
    }
    const q35 =
      trainCount > 0
        ? quickselect(
            resScratch,
            Math.floor((trainCount - 1) * 0.35),
            0,
            trainCount - 1,
          )
        : 0;
    const cutoff = Math.max(10, q35 * 3.5);
    const invCutoff = 1 / cutoff;
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].validation) continue;
      const err = resBuf[i];
      if (err >= cutoff) {
        weights[i] = 0;
      } else {
        const ratio = err * invCutoff;
        const t = 1 - ratio * ratio;
        weights[i] = samples[i].flatWeight * t * t;
      }
    }
  }
  return planes;
}

/** Exclude genuine edited regions after subtracting the smooth linear lighting
 * plane so left-to-right or top-to-bottom lighting gradients are preserved while
 * edited objects never leak into the harmonic spatial field. */
function excludeEditedSpatialSamples(
  samples: SpatialSample[],
  width: number,
  height: number,
  step: number,
): void {
  const planes = fitRobustResidualPlane(samples);
  const n = samples.length;
  const planeErrors = new Float32Array(n);
  const scratchErrors = new Float32Array(n);
  const inv3 = 1 / 3;
  const p00 = planes[0][0];
  const p01 = planes[0][1];
  const p02 = planes[0][2];
  const p10 = planes[1][0];
  const p11 = planes[1][1];
  const p12 = planes[1][2];
  const p20 = planes[2][0];
  const p21 = planes[2][1];
  const p22 = planes[2][2];
  for (let i = 0; i < n; i++) {
    const s = samples[i];
    const u = s.nx - 0.5;
    const v = s.ny - 0.5;
    const d0 = s.delta[0] - (p00 * u + p01 * v + p02);
    const d1 = s.delta[1] - (p10 * u + p11 * v + p12);
    const d2 = s.delta[2] - (p20 * u + p21 * v + p22);
    const err = Math.sqrt((d0 * d0 + d1 * d1 + d2 * d2) * inv3);
    planeErrors[i] = err;
    scratchErrors[i] = err;
  }
  const k10 = Math.min(n - 1, Math.max(0, Math.floor((n - 1) * 0.1)));
  const k20 = Math.min(n - 1, Math.max(0, Math.floor((n - 1) * 0.2)));
  const k28 = Math.min(n - 1, Math.max(0, Math.floor((n - 1) * 0.28)));
  const q10 = n > 0 ? quickselect(scratchErrors, k10, 0, n - 1) : 0;
  const q20 = n > 0 ? quickselect(scratchErrors, k20, k10, n - 1) : 0;
  const q28 = n > 0 ? quickselect(scratchErrors, k28, k20, n - 1) : 0;
  const coreSpread = Math.max(0, q28 - q10);
  const threshold = Math.max(9, q20 + Math.max(5, coreSpread * 6));

  const gw = Math.ceil(width / step);
  const gh = Math.ceil(height / step);
  const changed = new Uint8Array(gw * gh);
  for (let i = 0; i < samples.length; i++) {
    if (planeErrors[i] < threshold) continue;
    const gx = Math.floor(samples[i].x / step);
    const gy = Math.floor(samples[i].y / step);
    changed[gy * gw + gx] = 1;
  }
  const expanded = new Uint8Array(changed.length);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const idx = y * gw + x;
      if (!changed[idx]) continue;
      let clusterCount = 0;
      for (let oy = -1; oy <= 1; oy++) {
        const ny = y + oy;
        if (ny < 0 || ny >= gh) continue;
        for (let ox = -1; ox <= 1; ox++) {
          const nx = x + ox;
          if (nx < 0 || nx >= gw) continue;
          if (changed[ny * gw + nx]) clusterCount++;
        }
      }
      if (clusterCount >= 3) {
        for (let oy = -1; oy <= 1; oy++) {
          const ty = y + oy;
          if (ty < 0 || ty >= gh) continue;
          for (let ox = -1; ox <= 1; ox++) {
            const tx = x + ox;
            if (tx < 0 || tx >= gw) continue;
            expanded[ty * gw + tx] = 1;
          }
        }
      } else {
        expanded[idx] = 1;
      }
    }
  }
  for (const s of samples) {
    const gx = Math.floor(s.x / step);
    const gy = Math.floor(s.y / step);
    s.excluded = expanded[gy * gw + gx] === 1;
  }
}

/** Bilinearly sample [dr, dg, db] from a solved coarse SpatialColorField at
 * normalized coordinates (nx, ny) in [0, 1]. */
export function sampleSpatialDelta(
  field: Pick<SpatialColorField, "gridWidth" | "gridHeight" | "deltas">,
  nx: number,
  ny: number,
): [number, number, number] {
  const gx = clamp(nx * field.gridWidth - 0.5, 0, field.gridWidth - 1);
  const gy = clamp(ny * field.gridHeight - 0.5, 0, field.gridHeight - 1);
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(field.gridWidth - 1, x0 + 1);
  const y1 = Math.min(field.gridHeight - 1, y0 + 1);
  const fx = gx - x0;
  const fy = gy - y0;
  const i00 = (y0 * field.gridWidth + x0) * 3;
  const i10 = (y0 * field.gridWidth + x1) * 3;
  const i01 = (y1 * field.gridWidth + x0) * 3;
  const i11 = (y1 * field.gridWidth + x1) * 3;
  const d = field.deltas;
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const top = d[i00 + c] * (1 - fx) + d[i10 + c] * fx;
    const bot = d[i01 + c] * (1 - fx) + d[i11 + c] * fx;
    out[c] = top * (1 - fy) + bot * fy;
  }
  return out;
}

/** Fit an ultra-low-frequency harmonic/Poisson spatial residual field on the
 * post-global-corrected aligned frame to eliminate spatially varying lighting
 * gradients and feathered selection-box seams. */
export function fitSpatialColorField(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  globalModel: PhotometricModel | null,
  prepared?: PreparedSmoothedFramePair,
): SpatialColorField | null {
  if (
    reference.width !== moving.width ||
    reference.height !== moving.height ||
    reference.width < 24 ||
    reference.height < 24
  ) {
    return null;
  }
  const { width, height } = reference;
  const refPrepared =
    prepared?.refPrepared &&
    prepared.refPrepared.width === width &&
    prepared.refPrepared.height === height
      ? prepared.refPrepared
      : prepareSmoothedFrame(reference);
  const movPrepared =
    prepared?.movPrepared &&
    prepared.movPrepared.width === width &&
    prepared.movPrepared.height === height
      ? prepared.movPrepared
      : prepareSmoothedFrame(moving);
  const compiled = globalModel?.accepted
    ? compilePhotometricTransform(globalModel)
    : null;

  const step = Math.max(
    2,
    Math.ceil(Math.sqrt((width * height) / MAX_SPATIAL_SAMPLES)),
  );
  const samples: SpatialSample[] = [];
  const start = Math.max(1, Math.floor(step / 2));
  for (let y = start; y < height - 1; y += step) {
    for (let x = start; x < width - 1; x += step) {
      const idx = y * width + x;
      if (refPrepared.validMask && !refPrepared.validMask[idx]) continue;
      if (movPrepared.validMask && !movPrepared.validMask[idx]) continue;
      const o = idx * 3;
      const r0 = refPrepared.rgb[o];
      const r1 = refPrepared.rgb[o + 1];
      const r2 = refPrepared.rgb[o + 2];
      const m0 = movPrepared.rgb[o];
      const m1 = movPrepared.rgb[o + 1];
      const m2 = movPrepared.rgb[o + 2];
      if (
        r0 <= 1 ||
        r0 >= 254 ||
        r1 <= 1 ||
        r1 >= 254 ||
        r2 <= 1 ||
        r2 >= 254 ||
        m0 <= 1 ||
        m0 >= 254 ||
        m1 <= 1 ||
        m1 >= 254 ||
        m2 <= 1 ||
        m2 >= 254
      ) {
        continue;
      }
      const gOut = compiled
        ? applyCompiledPhotometric(compiled, m0, m1, m2)
        : ([m0, m1, m2] as [number, number, number]);
      const grad = Math.max(refPrepared.gradient[idx], movPrepared.gradient[idx]);
      const flatWeight = 1 / (1 + (grad / 24) * (grad / 24));
      const nx = (x + 0.5) / width;
      const ny = (y + 0.5) / height;
      const normEdgeDist = Math.min(nx, 1 - nx, ny, 1 - ny);
      const gridX = Math.floor(x / step);
      const gridY = Math.floor(y / step);
      const hash = (gridX * 73856093) ^ (gridY * 19349663);
      samples.push({
        x,
        y,
        nx,
        ny,
        delta: [r0 - gOut[0], r1 - gOut[1], r2 - gOut[2]],
        flatWeight,
        isSeam: normEdgeDist < 0.2,
        validation: (hash & 3) === 0,
        excluded: false,
      });
    }
  }
  if (samples.length < 200) return null;

  excludeEditedSpatialSamples(samples, width, height, step);

  const aspect = width / height;
  const gridWidth = clamp(
    Math.round(width >= height ? 24 : 24 * aspect),
    10,
    24,
  );
  const gridHeight = clamp(
    Math.round(height >= width ? 24 : 24 / aspect),
    10,
    24,
  );
  const cellCount = gridWidth * gridHeight;
  const buckets: Array<Array<{ d: [number, number, number]; w: number }>> =
    Array.from({ length: cellCount }, () => []);

  for (const s of samples) {
    if (s.validation || s.excluded) continue;
    const cx = Math.min(gridWidth - 1, Math.floor(s.nx * gridWidth));
    const cy = Math.min(gridHeight - 1, Math.floor(s.ny * gridHeight));
    buckets[cy * gridWidth + cx].push({ d: s.delta, w: s.flatWeight });
  }

  const target = new Float32Array(cellCount * 3);
  const cellWeight = new Float32Array(cellCount);
  let anchoredCells = 0;

  for (let cy = 0; cy < gridHeight; cy++) {
    for (let cx = 0; cx < gridWidth; cx++) {
      const idx = cy * gridWidth + cx;
      const list = buckets[idx];
      if (list.length < 3) continue;
      anchoredCells++;
      const isBorderRing =
        cx < 2 || cx >= gridWidth - 2 || cy < 2 || cy >= gridHeight - 2;
      const borderScale = isBorderRing ? 2.0 : 1.0;
      const densityScale = Math.min(1, list.length / 8);
      cellWeight[idx] = borderScale * densityScale;

      for (let c = 0; c < 3; c++) {
        const sorted = list
          .map((item) => ({ v: item.d[c], w: item.w }))
          .sort((a, b) => a.v - b.v);
        const trim = sorted.length >= 7 ? Math.floor(sorted.length * 0.15) : 0;
        let wSum = 0;
        let vSum = 0;
        for (let k = trim; k < sorted.length - trim; k++) {
          wSum += sorted[k].w;
          vSum += sorted[k].v * sorted[k].w;
        }
        target[idx * 3 + c] = wSum > 1e-6 ? vSum / wSum : 0;
      }
    }
  }

  const anchoredFraction = anchoredCells / cellCount;
  const sideRatio = (
    coords: Array<[number, number]>,
  ): number => {
    let hit = 0;
    for (const [x, y] of coords) {
      if (cellWeight[y * gridWidth + x] > 0) hit++;
    }
    return coords.length ? hit / coords.length : 0;
  };
  const topCoords: Array<[number, number]> = [];
  const bottomCoords: Array<[number, number]> = [];
  const leftCoords: Array<[number, number]> = [];
  const rightCoords: Array<[number, number]> = [];
  for (let x = 0; x < gridWidth; x++) {
    topCoords.push([x, 0], [x, Math.min(1, gridHeight - 1)]);
    bottomCoords.push([x, gridHeight - 1], [x, Math.max(0, gridHeight - 2)]);
  }
  for (let y = 0; y < gridHeight; y++) {
    leftCoords.push([0, y], [Math.min(1, gridWidth - 1), y]);
    rightCoords.push([gridWidth - 1, y], [Math.max(0, gridWidth - 2), y]);
  }
  const anchoredSides = [topCoords, bottomCoords, leftCoords, rightCoords].filter(
    (side) => sideRatio(side) >= 0.25,
  ).length;

  // Solve screened harmonic PDE: min sum W_p (S_p - T_p)^2 + lap sum (S_p - S_q)^2 + zero sum S_p^2
  const deltas = new Float32Array(target);
  const lambdaLap = 1.8;
  const lambdaZero = 0.025;
  const omega = 1.5;

  for (let iter = 0; iter < 90; iter++) {
    for (let cy = 0; cy < gridHeight; cy++) {
      for (let cx = 0; cx < gridWidth; cx++) {
        const idx = cy * gridWidth + cx;
        const w = cellWeight[idx];
        let neighbors = 0;
        let sum0 = 0;
        let sum1 = 0;
        let sum2 = 0;
        if (cx > 0) {
          const n = (idx - 1) * 3;
          sum0 += deltas[n];
          sum1 += deltas[n + 1];
          sum2 += deltas[n + 2];
          neighbors++;
        }
        if (cx + 1 < gridWidth) {
          const n = (idx + 1) * 3;
          sum0 += deltas[n];
          sum1 += deltas[n + 1];
          sum2 += deltas[n + 2];
          neighbors++;
        }
        if (cy > 0) {
          const n = (idx - gridWidth) * 3;
          sum0 += deltas[n];
          sum1 += deltas[n + 1];
          sum2 += deltas[n + 2];
          neighbors++;
        }
        if (cy + 1 < gridHeight) {
          const n = (idx + gridWidth) * 3;
          sum0 += deltas[n];
          sum1 += deltas[n + 1];
          sum2 += deltas[n + 2];
          neighbors++;
        }
        const denom = w + lambdaLap * neighbors + lambdaZero;
        const o = idx * 3;
        const gs0 = (w * target[o] + lambdaLap * sum0) / denom;
        const gs1 = (w * target[o + 1] + lambdaLap * sum1) / denom;
        const gs2 = (w * target[o + 2] + lambdaLap * sum2) / denom;
        deltas[o] = clamp(
          deltas[o] + omega * (gs0 - deltas[o]),
          -MAX_SPATIAL_DELTA,
          MAX_SPATIAL_DELTA,
        );
        deltas[o + 1] = clamp(
          deltas[o + 1] + omega * (gs1 - deltas[o + 1]),
          -MAX_SPATIAL_DELTA,
          MAX_SPATIAL_DELTA,
        );
        deltas[o + 2] = clamp(
          deltas[o + 2] + omega * (gs2 - deltas[o + 2]),
          -MAX_SPATIAL_DELTA,
          MAX_SPATIAL_DELTA,
        );
      }
    }
  }

  let maxAbsDelta = 0;
  for (let i = 0; i < deltas.length; i++) {
    const a = Math.abs(deltas[i]);
    if (a > maxAbsDelta) maxAbsDelta = a;
  }

  const fieldStub = { gridWidth, gridHeight, deltas };
  let baseSq = 0;
  let afterSq = 0;
  let baseSeamSq = 0;
  let afterSeamSq = 0;
  let valCount = 0;
  let seamCount = 0;

  for (const s of samples) {
    if (!s.validation || s.excluded) continue;
    const pred = sampleSpatialDelta(fieldStub, s.nx, s.ny);
    const bSq =
      (s.delta[0] * s.delta[0] +
        s.delta[1] * s.delta[1] +
        s.delta[2] * s.delta[2]) /
      3;
    const e0 = s.delta[0] - pred[0];
    const e1 = s.delta[1] - pred[1];
    const e2 = s.delta[2] - pred[2];
    const aSq = (e0 * e0 + e1 * e1 + e2 * e2) / 3;
    baseSq += bSq;
    afterSq += aSq;
    valCount++;
    if (s.isSeam) {
      baseSeamSq += bSq;
      afterSeamSq += aSq;
      seamCount++;
    }
  }

  const baselineRmse = Math.sqrt(baseSq / Math.max(1, valCount));
  const rmse = Math.sqrt(afterSq / Math.max(1, valCount));
  const baselineSeamRmse = Math.sqrt(baseSeamSq / Math.max(1, seamCount));
  const seamRmse = Math.sqrt(afterSeamSq / Math.max(1, seamCount));

  const overallGain = baselineRmse - rmse;
  const overallRel = overallGain / Math.max(1, baselineRmse);
  const seamGain = baselineSeamRmse - seamRmse;
  const seamRel = seamGain / Math.max(1, baselineSeamRmse);

  let rejectionReason: string | undefined;
  if (anchoredFraction < MIN_ANCHORED_FRACTION || anchoredSides < MIN_ANCHORED_SIDES) {
    rejectionReason = "insufficient spatial anchors";
  } else if (valCount < MIN_SPATIAL_VALIDATION_SAMPLES) {
    rejectionReason = "insufficient validation samples";
  } else if (maxAbsDelta < MIN_PEAK_DELTA) {
    rejectionReason = "spatial residual is negligible";
  } else if (rmse > baselineRmse - 0.1 || (seamCount >= 16 && seamRmse > baselineSeamRmse)) {
    rejectionReason = "spatial field did not improve validation error";
  } else if (
    !(overallGain >= 0.35 && overallRel >= 0.06) &&
    !(seamCount >= 16 && seamGain >= 0.55 && seamRel >= 0.1)
  ) {
    rejectionReason = "spatial improvement is too small";
  }

  return {
    gridWidth,
    gridHeight,
    deltas,
    accepted: !rejectionReason,
    rejectionReason,
    baselineRmse,
    rmse,
    baselineSeamRmse,
    seamRmse,
    maxAbsDelta,
    anchoredFraction,
    anchoredSides,
    validationSamples: valCount,
  };
}

/** Apply a validated SpatialColorField directly to RGB or RGBA pixels in-place.
 * When a global PhotometricModel will be applied afterwards via Photoshop Smart
 * Filters (Curves + Channel Mixer), pre-compensates via G^-1(G(I) + delta) so
 * the final rendered composite equals G(I) + delta without losing editable filters. */
export function applySpatialFieldToPixels(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4,
  field: SpatialColorField,
  globalModel: PhotometricModel | null,
): void {
  if (!field.accepted || width <= 0 || height <= 0) return;
  const compiled = globalModel?.accepted
    ? compilePhotometricTransform(globalModel)
    : null;

  const gridWidth = field.gridWidth;
  const gridHeight = field.gridHeight;
  const maxGx = gridWidth - 1;
  const maxGy = gridHeight - 1;
  const deltas = field.deltas;
  const invW = 1 / width;
  const invH = 1 / height;

  // Precompute 1D X grid indices and blend weights once across image width.
  const x0OffArr = new Int32Array(width);
  const x1OffArr = new Int32Array(width);
  const fxArr = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    let gx = ((x + 0.5) * invW) * gridWidth - 0.5;
    if (gx < 0) gx = 0;
    else if (gx > maxGx) gx = maxGx;
    const x0 = gx | 0;
    const x1 = x0 < maxGx ? x0 + 1 : maxGx;
    x0OffArr[x] = x0 * 3;
    x1OffArr[x] = x1 * 3;
    fxArr[x] = gx - x0;
  }

  // Row-contracted 1D delta strip (gridWidth * 3 floats, fits in L1 cache).
  const rowDeltas = new Float32Array(gridWidth * 3);
  const hasAlpha = channels === 4;

  if (!compiled) {
    for (let y = 0; y < height; y++) {
      let gy = ((y + 0.5) * invH) * gridHeight - 0.5;
      if (gy < 0) gy = 0;
      else if (gy > maxGy) gy = maxGy;
      const y0 = gy | 0;
      const y1 = y0 < maxGy ? y0 + 1 : maxGy;
      const fy = gy - y0;
      const invFy = 1 - fy;
      const r0Base = y0 * gridWidth * 3;
      const r1Base = y1 * gridWidth * 3;
      for (let i = 0; i < gridWidth * 3; i++) {
        rowDeltas[i] = deltas[r0Base + i] * invFy + deltas[r1Base + i] * fy;
      }

      const rowOff = y * width * channels;
      for (let x = 0; x < width; x++) {
        const off = rowOff + x * channels;
        if (hasAlpha && pixels[off + 3] === 0) continue;
        const o0 = x0OffArr[x];
        const o1 = x1OffArr[x];
        const fx = fxArr[x];
        const invFx = 1 - fx;
        const dr = rowDeltas[o0] * invFx + rowDeltas[o1] * fx;
        const dg = rowDeltas[o0 + 1] * invFx + rowDeltas[o1 + 1] * fx;
        const db = rowDeltas[o0 + 2] * invFx + rowDeltas[o1 + 2] * fx;
        const nr = pixels[off] + dr;
        const ng = pixels[off + 1] + dg;
        const nb = pixels[off + 2] + db;
        pixels[off] = nr <= 0 ? 0 : nr >= 255 ? 255 : Math.round(nr);
        pixels[off + 1] = ng <= 0 ? 0 : ng >= 255 ? 255 : Math.round(ng);
        pixels[off + 2] = nb <= 0 ? 0 : nb >= 255 ? 255 : Math.round(nb);
      }
    }
    return;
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
    let gy = ((y + 0.5) * invH) * gridHeight - 0.5;
    if (gy < 0) gy = 0;
    else if (gy > maxGy) gy = maxGy;
    const y0 = gy | 0;
    const y1 = y0 < maxGy ? y0 + 1 : maxGy;
    const fy = gy - y0;
    const invFy = 1 - fy;
    const r0Base = y0 * gridWidth * 3;
    const r1Base = y1 * gridWidth * 3;
    for (let i = 0; i < gridWidth * 3; i++) {
      rowDeltas[i] = deltas[r0Base + i] * invFy + deltas[r1Base + i] * fy;
    }

    const rowOff = y * width * channels;
    for (let x = 0; x < width; x++) {
      const off = rowOff + x * channels;
      if (hasAlpha && pixels[off + 3] === 0) continue;
      const o0 = x0OffArr[x];
      const o1 = x1OffArr[x];
      const fx = fxArr[x];
      const invFx = 1 - fx;
      const dr = rowDeltas[o0] * invFx + rowDeltas[o1] * fx;
      const dg = rowDeltas[o0 + 1] * invFx + rowDeltas[o1 + 1] * fx;
      const db = rowDeltas[o0 + 2] * invFx + rowDeltas[o1 + 2] * fx;

      const r = pixels[off];
      const g = pixels[off + 1];
      const b = pixels[off + 2];

      // O(1) direct indexing into forward 256-entry LUTs for 8-bit integer channels.
      let gr = lut0[r];
      let gg = lut1[g];
      let gb = lut2[b];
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
      if (stepR < -MAX_PRECOMP_STEP) stepR = -MAX_PRECOMP_STEP;
      else if (stepR > MAX_PRECOMP_STEP) stepR = MAX_PRECOMP_STEP;
      let stepG = ig - g;
      if (stepG < -MAX_PRECOMP_STEP) stepG = -MAX_PRECOMP_STEP;
      else if (stepG > MAX_PRECOMP_STEP) stepG = MAX_PRECOMP_STEP;
      let stepB = ib - b;
      if (stepB < -MAX_PRECOMP_STEP) stepB = -MAX_PRECOMP_STEP;
      else if (stepB > MAX_PRECOMP_STEP) stepB = MAX_PRECOMP_STEP;

      const outR = r + stepR;
      const outG = g + stepG;
      const outB = b + stepB;
      pixels[off] = outR <= 0 ? 0 : outR >= 255 ? 255 : Math.round(outR);
      pixels[off + 1] = outG <= 0 ? 0 : outG >= 255 ? 255 : Math.round(outG);
      pixels[off + 2] = outB <= 0 ? 0 : outB >= 255 ? 255 : Math.round(outB);
    }
  }
}
