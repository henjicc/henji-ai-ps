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

export interface LocalDeformationResult {
  success: boolean;
  columns: number;
  rows: number;
  points: LocalDeformationPoint[];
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
  gradient: Float32Array;
  validMask?: Uint8Array;
}

const GRID_COLUMNS = 4;
const GRID_ROWS = 4;
const MIN_ACCEPTED_POINTS = 6;
const MIN_LOCAL_SCORE = 0.82;
const MIN_LOCAL_GAIN = 0.0005;
const MIN_TEXTURE = 0.018;
const MIN_GLOBAL_GAIN = 0.00075;
const MIN_VALID_PATCH_FRACTION = 0.5;

function toStructuralImage(frame: RegistrationFrame): StructuralImage {
  const gray = normalizedLuminance(frame);
  const gradient = new Float32Array(frame.width * frame.height);
  let maxGradient = 0;
  for (let y = 1; y < frame.height - 1; y++) {
    for (let x = 1; x < frame.width - 1; x++) {
      const index = y * frame.width + x;
      if (frame.validMask && !frame.validMask[index]) continue;
      const gx = gray[index + 1] - gray[index - 1];
      const gy = gray[index + frame.width] - gray[index - frame.width];
      const value = Math.hypot(gx, gy);
      gradient[index] = value;
      if (value > maxGradient) maxGradient = value;
    }
  }
  const normalizer = Math.max(0.35, maxGradient);
  for (let index = 0; index < gradient.length; index++) {
    gradient[index] = Math.min(1, gradient[index] / normalizer);
  }
  return {
    width: frame.width,
    height: frame.height,
    gradient,
    validMask: frame.validMask,
  };
}

function bilinear(image: StructuralImage, x: number, y: number): number | null {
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
  const top = image.gradient[i00] * (1 - fx) + image.gradient[i10] * fx;
  const bottom = image.gradient[i01] * (1 - fx) + image.gradient[i11] * fx;
  return top * (1 - fy) + bottom * fy;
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
      const movingValue = bilinear(moving, x - dx, y - dy);
      if (movingValue == null) continue;
      const referenceValue = reference.gradient[index];
      const residual = Math.abs(referenceValue - movingValue);
      // Pixels that disagree strongly are likely generated content or an
      // occlusion. Their influence is capped so unchanged texture drives the
      // local translation instead of the requested edit.
      const robustWeight = residual <= 0.12 ? 1 : 0.12 / residual;
      const structureWeight = 0.04 + Math.max(referenceValue, movingValue);
      const weight = robustWeight * structureWeight;
      weightedError += weight * residual * residual;
      weightSum += weight;
      textureSum += referenceValue;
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

/** Global registration already owns translation and independent X/Y scale.
 * Remove those components before constructing a Smart Object mesh so local
 * Warp only receives the non-linear residual it can uniquely explain. */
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

function smoothAndFill(
  points: LocalDeformationPoint[],
): LocalDeformationPoint[] {
  const accepted = points.filter((point) => point.accepted);
  let current = points.map((point) => {
    if (point.accepted) return { ...point };
    let weightSum = 0;
    let dx = 0;
    let dy = 0;
    for (const anchor of accepted) {
      const distance = Math.hypot(point.u - anchor.u, point.v - anchor.v);
      const weight = 1 / Math.max(0.04, distance * distance);
      dx += anchor.dx * weight;
      dy += anchor.dy * weight;
      weightSum += weight;
    }
    return {
      ...point,
      dx: weightSum ? dx / weightSum : 0,
      dy: weightSum ? dy / weightSum : 0,
    };
  });
  for (let pass = 0; pass < 2; pass++) {
    current = current.map((point, index) => {
      const row = Math.floor(index / GRID_COLUMNS);
      const column = index % GRID_COLUMNS;
      const neighbors: LocalDeformationPoint[] = [];
      if (row > 0) neighbors.push(current[index - GRID_COLUMNS]);
      if (row + 1 < GRID_ROWS) neighbors.push(current[index + GRID_COLUMNS]);
      if (column > 0) neighbors.push(current[index - 1]);
      if (column + 1 < GRID_COLUMNS) neighbors.push(current[index + 1]);
      if (!neighbors.length) return point;
      const neighborDx =
        neighbors.reduce((sum, neighbor) => sum + neighbor.dx, 0) /
        neighbors.length;
      const neighborDy =
        neighbors.reduce((sum, neighbor) => sum + neighbor.dy, 0) /
        neighbors.length;
      const ownWeight = point.accepted ? 0.72 : 0.35;
      return {
        ...point,
        dx: point.dx * ownWeight + neighborDx * (1 - ownWeight),
        dy: point.dy * ownWeight + neighborDy * (1 - ownWeight),
      };
    });
  }
  return current;
}

export function sampleLocalDeformation(
  deformation: Pick<LocalDeformationResult, "columns" | "rows" | "points">,
  u: number,
  v: number,
): { dx: number; dy: number } {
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
  deformation?: Pick<LocalDeformationResult, "columns" | "rows" | "points">,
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
      const movingValue = bilinear(
        moving,
        x - displacement.dx,
        y - displacement.dy,
      );
      if (movingValue == null) continue;
      const referenceValue = reference.gradient[index];
      const residual = Math.abs(referenceValue - movingValue);
      const robustWeight = residual <= 0.12 ? 1 : 0.12 / residual;
      const structureWeight = 0.04 + Math.max(referenceValue, movingValue);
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
  return globalScore(toStructuralImage(reference), toStructuralImage(moving));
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
  return {
    ...deformation,
    points,
    maxDisplacement: Math.max(
      0,
      ...points.map((point) => Math.hypot(point.dx, point.dy)),
    ),
  };
}

export function estimateLocalDeformation(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
): LocalDeformationResult {
  if (reference.width !== moving.width || reference.height !== moving.height) {
    throw new Error("local deformation frames must have the same dimensions");
  }
  const referenceImage = toStructuralImage(reference);
  const movingImage = toStructuralImage(moving);
  const minimumEdge = Math.min(reference.width, reference.height);
  const patchRadius = Math.max(18, Math.min(58, Math.round(minimumEdge / 11)));
  const searchRadius = Math.max(2, Math.min(6, Math.round(minimumEdge / 180)));
  const marginX = Math.min(
    patchRadius + searchRadius + 2,
    reference.width * 0.2,
  );
  const marginY = Math.min(
    patchRadius + searchRadius + 2,
    reference.height * 0.2,
  );
  const points: LocalDeformationPoint[] = [];
  for (let row = 0; row < GRID_ROWS; row++) {
    const v = row / (GRID_ROWS - 1);
    const centerY = Math.round(
      marginY + v * (reference.height - 1 - marginY * 2),
    );
    for (let column = 0; column < GRID_COLUMNS; column++) {
      const u = column / (GRID_COLUMNS - 1);
      const centerX = Math.round(
        marginX + u * (reference.width - 1 - marginX * 2),
      );
      points.push({
        u,
        v,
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

  // A vector far from the robust field center is more likely to come from a
  // changed object than from the smooth camera/composition deformation we can
  // safely correct.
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
  const smoothed = acceptedPoints ? smoothAndFill(points) : points;
  const scoreBefore = globalScore(referenceImage, movingImage);
  const provisional = {
    columns: GRID_COLUMNS,
    rows: GRID_ROWS,
    points: smoothed,
  };
  const scoreAfter = globalScore(referenceImage, movingImage, provisional);
  const scoreGain = scoreAfter - scoreBefore;
  const maxDisplacement = Math.max(
    0,
    ...smoothed.map((point) => Math.hypot(point.dx, point.dy)),
  );
  const neighborDifferences: number[] = [];
  smoothed.forEach((point, index) => {
    const row = Math.floor(index / GRID_COLUMNS);
    const column = index % GRID_COLUMNS;
    if (column + 1 < GRID_COLUMNS) {
      const next = smoothed[index + 1];
      neighborDifferences.push(
        Math.hypot(point.dx - next.dx, point.dy - next.dy),
      );
    }
    if (row + 1 < GRID_ROWS) {
      const next = smoothed[index + GRID_COLUMNS];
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
  else if (maxDisplacement < 0.08) reason = "local deformation is negligible";
  else if (roughness > searchRadius * 0.75)
    reason = "local residual field is not smooth";
  else if (scoreGain < MIN_GLOBAL_GAIN)
    reason = "predicted local warp improvement is too small";

  return {
    success: !reason,
    columns: GRID_COLUMNS,
    rows: GRID_ROWS,
    points: smoothed,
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
