import type { RegistrationFrame } from "./types";
import { prepareSmoothedFrame, type PhotometricModel } from "./photometric";
import {
  applyCompiledInversePhotometric,
  applyCompiledPhotometric,
  compilePhotometricTransform,
} from "./photometric-curves";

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

function quantile(sorted: readonly number[], q: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor((sorted.length - 1) * q)),
  );
  return sorted[idx];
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

    const res: number[] = [];
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].validation) continue;
      const s = samples[i];
      const u = s.nx - 0.5;
      const v = s.ny - 0.5;
      let sq = 0;
      for (let c = 0; c < 3; c++) {
        const pred = planes[c][0] * u + planes[c][1] * v + planes[c][2];
        const diff = s.delta[c] - pred;
        sq += diff * diff;
      }
      res.push(Math.sqrt(sq / 3));
    }
    res.sort((a, b) => a - b);
    const cutoff = Math.max(10, quantile(res, 0.35) * 3.5);
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].validation) continue;
      const s = samples[i];
      const u = s.nx - 0.5;
      const v = s.ny - 0.5;
      let sq = 0;
      for (let c = 0; c < 3; c++) {
        const pred = planes[c][0] * u + planes[c][1] * v + planes[c][2];
        const diff = s.delta[c] - pred;
        sq += diff * diff;
      }
      const err = Math.sqrt(sq / 3);
      if (err >= cutoff) {
        weights[i] = 0;
      } else {
        const ratio = err / cutoff;
        weights[i] = s.flatWeight * (1 - ratio * ratio) * (1 - ratio * ratio);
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
  const planeErrors = new Float32Array(samples.length);
  const sortedErrors: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const u = s.nx - 0.5;
    const v = s.ny - 0.5;
    let sq = 0;
    for (let c = 0; c < 3; c++) {
      const pred = planes[c][0] * u + planes[c][1] * v + planes[c][2];
      const diff = s.delta[c] - pred;
      sq += diff * diff;
    }
    const err = Math.sqrt(sq / 3);
    planeErrors[i] = err;
    sortedErrors.push(err);
  }
  sortedErrors.sort((a, b) => a - b);
  const q10 = quantile(sortedErrors, 0.1);
  const q20 = quantile(sortedErrors, 0.2);
  const q28 = quantile(sortedErrors, 0.28);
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
  const refPrepared = prepareSmoothedFrame(reference);
  const movPrepared = prepareSmoothedFrame(moving);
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

  for (let y = 0; y < height; y++) {
    const ny = (y + 0.5) / height;
    const rowOff = y * width * channels;
    for (let x = 0; x < width; x++) {
      const off = rowOff + x * channels;
      if (channels === 4 && pixels[off + 3] === 0) continue;
      const nx = (x + 0.5) / width;
      const [dr, dg, db] = sampleSpatialDelta(field, nx, ny);
      const r = pixels[off];
      const g = pixels[off + 1];
      const b = pixels[off + 2];

      if (compiled) {
        const [gr, gg, gb] = applyCompiledPhotometric(compiled, r, g, b);
        const [ir, ig, ib] = applyCompiledInversePhotometric(
          compiled,
          clamp(gr + dr, 0, 255),
          clamp(gg + dg, 0, 255),
          clamp(gb + db, 0, 255),
        );
        pixels[off] = Math.round(
          clamp(r + clamp(ir - r, -MAX_PRECOMP_STEP, MAX_PRECOMP_STEP), 0, 255),
        );
        pixels[off + 1] = Math.round(
          clamp(g + clamp(ig - g, -MAX_PRECOMP_STEP, MAX_PRECOMP_STEP), 0, 255),
        );
        pixels[off + 2] = Math.round(
          clamp(b + clamp(ib - b, -MAX_PRECOMP_STEP, MAX_PRECOMP_STEP), 0, 255),
        );
      } else {
        pixels[off] = Math.round(clamp(r + dr, 0, 255));
        pixels[off + 1] = Math.round(clamp(g + dg, 0, 255));
        pixels[off + 2] = Math.round(clamp(b + db, 0, 255));
      }
    }
  }
}
