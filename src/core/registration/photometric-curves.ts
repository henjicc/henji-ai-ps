export interface CurvePoint {
  input: number;
  output: number;
}

export interface PhotometricColorMatrix {
  /** 3x3 row-major matrix applied to curve-corrected RGB in 0..255. */
  rows: [
    [number, number, number],
    [number, number, number],
    [number, number, number],
  ];
  /** Constant offsets in 0..255 added after matrix multiplication. */
  offsets: [number, number, number];
}

export interface PhotometricCurveSource {
  kind: "identity" | "luminance" | "rgb" | "curve";
  gains: [number, number, number];
  biases: [number, number, number];
  brightnessGain: number;
  brightnessBias: number;
  channelCurves?: [CurvePoint[], CurvePoint[], CurvePoint[]];
  colorMatrix?: PhotometricColorMatrix;
}

/** 9 evenly spaced control knots (well under Photoshop's 16-point Curves cap). */
export const PHOTOMETRIC_CURVE_KNOTS = [
  0, 32, 64, 96, 128, 160, 192, 224, 255,
] as const;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Convert an affine 8-bit mapping into a clipped Photoshop curve. Extra
 * collinear points preserve the intended slope when either end clips. */
export function buildAffineCurvePoints(
  gain: number,
  bias: number,
): CurvePoint[] {
  const candidates = [0, 64, 128, 192, 255];
  if (gain > 1e-6) {
    candidates.push(-bias / gain, (255 - bias) / gain);
  }
  const inputs = [
    ...new Set(candidates.map((value) => Math.round(clamp(value, 0, 255)))),
  ].sort((a, b) => a - b);
  return inputs.map((input) => ({
    input,
    output: Math.round(clamp(gain * input + bias, 0, 255)),
  }));
}

/** Sanitize control points for Photoshop Curves (strictly increasing integer
 * horizontal coordinates in 0..255, clamped integer outputs, <= 16 points). */
export function sanitizeCurvePoints(
  points: readonly CurvePoint[],
): CurvePoint[] {
  if (!points.length) {
    return [
      { input: 0, output: 0 },
      { input: 255, output: 255 },
    ];
  }
  const sorted = [...points]
    .map((pt) => ({
      input: Math.round(clamp(pt.input, 0, 255)),
      output: Math.round(clamp(pt.output, 0, 255)),
    }))
    .sort((a, b) => a.input - b.input);
  const deduped: CurvePoint[] = [];
  for (const pt of sorted) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.input === pt.input) {
      prev.output = pt.output;
    } else {
      deduped.push({ ...pt });
    }
  }
  // Ensure non-decreasing output so Photoshop's spline never inverts tones.
  for (let i = 1; i < deduped.length; i++) {
    if (deduped[i].output < deduped[i - 1].output) {
      deduped[i].output = deduped[i - 1].output;
    }
  }
  return deduped.length >= 2
    ? deduped.slice(0, 16)
    : [
        { input: 0, output: deduped[0].output },
        { input: 255, output: deduped[0].output },
      ];
}

/** Return the Photoshop Curves points for one channel of a PhotometricModel. */
export function buildModelChannelCurvePoints(
  model: PhotometricCurveSource,
  channelIndex: 0 | 1 | 2,
): CurvePoint[] {
  if (model.kind === "curve" && model.channelCurves?.[channelIndex]?.length) {
    return sanitizeCurvePoints(model.channelCurves[channelIndex]);
  }
  if (model.kind === "luminance") {
    return buildAffineCurvePoints(model.brightnessGain, model.brightnessBias);
  }
  return buildAffineCurvePoints(
    model.gains[channelIndex],
    model.biases[channelIndex],
  );
}

/** Compute Fritsch-Carlson monotone cubic Hermite (PCHIP) tangents so our
 * spline evaluation mirrors Photoshop's smooth Curves without overshoot. */
function computePchipTangents(points: readonly CurvePoint[]): Float64Array {
  const n = points.length;
  const m = new Float64Array(n);
  if (n < 2) return m;

  const h = new Float64Array(n - 1);
  const delta = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    h[i] = Math.max(1e-6, points[i + 1].input - points[i].input);
    delta[i] = (points[i + 1].output - points[i].output) / h[i];
  }

  m[0] = delta[0];
  m[n - 1] = delta[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (delta[i - 1] * delta[i] <= 0) {
      m[i] = 0;
    } else {
      const w1 = 2 * h[i] + h[i - 1];
      const w2 = h[i] + 2 * h[i - 1];
      m[i] = (w1 + w2) / (w1 / delta[i - 1] + w2 / delta[i]);
    }
  }
  return m;
}

/** Build a 256-entry smooth monotone lookup table from curve control points. */
export function buildCurveLut(points: readonly CurvePoint[]): Float32Array {
  const clean = sanitizeCurvePoints(points);
  const tangents = computePchipTangents(clean);
  const lut = new Float32Array(256);
  const lastIdx = clean.length - 1;
  let seg = 0;
  for (let x = 0; x < 256; x++) {
    if (x <= clean[0].input) {
      lut[x] = clamp(clean[0].output, 0, 255);
      continue;
    }
    if (x >= clean[lastIdx].input) {
      lut[x] = clamp(clean[lastIdx].output, 0, 255);
      continue;
    }
    while (seg < lastIdx - 1 && x > clean[seg + 1].input) {
      seg++;
    }
    const p0 = clean[seg];
    const p1 = clean[seg + 1];
    const h = Math.max(1e-6, p1.input - p0.input);
    const t = (x - p0.input) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    const y =
      h00 * p0.output +
      h10 * h * tangents[seg] +
      h01 * p1.output +
      h11 * h * tangents[seg + 1];
    lut[x] = clamp(y, 0, 255);
  }
  return lut;
}

/** Evaluate a precomputed 256-entry LUT with linear sub-integer interpolation. */
export function sampleLut(lut: Float32Array, value: number): number {
  if (value <= 0) return lut[0];
  if (value >= 255) return lut[255];
  const lo = value | 0;
  const frac = value - lo;
  return lut[lo] + (lut[lo + 1] - lut[lo]) * frac;
}

/** Invert a monotone 256-entry curve LUT (for exact Stage 3a pre-compensation). */
export function invertCurveLut(lut: Float32Array): Float32Array {
  const inv = new Float32Array(256);
  for (let y = 0; y < 256; y++) {
    if (y <= lut[0]) {
      inv[y] = 0;
      continue;
    }
    if (y >= lut[255]) {
      inv[y] = 255;
      continue;
    }
    let lo = 0;
    let hi = 255;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (lut[mid] <= y) lo = mid;
      else hi = mid;
    }
    const span = lut[hi] - lut[lo];
    inv[y] = span > 1e-6 ? lo + (y - lut[lo]) / span : lo;
  }
  return inv;
}

export function determinant3x3(
  rows: PhotometricColorMatrix["rows"],
): number {
  const [a, b, c] = rows[0];
  const [d, e, f] = rows[1];
  const [g, h, i] = rows[2];
  return (
    a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
  );
}

/** Invert a 3x3 + offset color matrix; returns null if ill-conditioned. */
export function invertColorMatrix(
  matrix: PhotometricColorMatrix,
): PhotometricColorMatrix | null {
  const [a, b, c] = matrix.rows[0];
  const [d, e, f] = matrix.rows[1];
  const [g, h, i] = matrix.rows[2];
  const det = determinant3x3(matrix.rows);
  if (!Number.isFinite(det) || Math.abs(det) < 0.2) return null;
  const invDet = 1 / det;
  const r0: [number, number, number] = [
    (e * i - f * h) * invDet,
    (c * h - b * i) * invDet,
    (b * f - c * e) * invDet,
  ];
  const r1: [number, number, number] = [
    (f * g - d * i) * invDet,
    (a * i - c * g) * invDet,
    (c * d - a * f) * invDet,
  ];
  const r2: [number, number, number] = [
    (d * h - e * g) * invDet,
    (b * g - a * h) * invDet,
    (a * e - b * d) * invDet,
  ];
  const [o0, o1, o2] = matrix.offsets;
  return {
    rows: [r0, r1, r2],
    offsets: [
      -(r0[0] * o0 + r0[1] * o1 + r0[2] * o2),
      -(r1[0] * o0 + r1[1] * o1 + r1[2] * o2),
      -(r2[0] * o0 + r2[1] * o1 + r2[2] * o2),
    ],
  };
}

export interface CompiledPhotometricTransform {
  luts: [Float32Array, Float32Array, Float32Array];
  inverseLuts: [Float32Array, Float32Array, Float32Array];
  colorMatrix: PhotometricColorMatrix | null;
  inverseMatrix: PhotometricColorMatrix | null;
}

/** Compile a PhotometricModel into fast LUT + matrix evaluators (forward + inverse). */
export function compilePhotometricTransform(
  model: PhotometricCurveSource | null | undefined,
): CompiledPhotometricTransform | null {
  if (!model) return null;
  const hasCurve = model.kind !== "identity";
  const hasMatrix = Boolean(model.colorMatrix);
  if (!hasCurve && !hasMatrix) return null;

  const identityLut = new Float32Array(256);
  for (let i = 0; i < 256; i++) identityLut[i] = i;

  const luts: [Float32Array, Float32Array, Float32Array] = hasCurve
    ? [
        buildCurveLut(buildModelChannelCurvePoints(model, 0)),
        buildCurveLut(buildModelChannelCurvePoints(model, 1)),
        buildCurveLut(buildModelChannelCurvePoints(model, 2)),
      ]
    : [identityLut, identityLut, identityLut];

  const inverseLuts: [Float32Array, Float32Array, Float32Array] = hasCurve
    ? [invertCurveLut(luts[0]), invertCurveLut(luts[1]), invertCurveLut(luts[2])]
    : [identityLut, identityLut, identityLut];

  const colorMatrix = model.colorMatrix ?? null;
  const inverseMatrix = colorMatrix ? invertColorMatrix(colorMatrix) : null;
  return { luts, inverseLuts, colorMatrix, inverseMatrix };
}

/** Apply compiled forward global transform (Curves -> optional Channel Mixer). */
export function applyCompiledPhotometric(
  compiled: CompiledPhotometricTransform,
  r: number,
  g: number,
  b: number,
): [number, number, number] {
  const cr = sampleLut(compiled.luts[0], r);
  const cg = sampleLut(compiled.luts[1], g);
  const cb = sampleLut(compiled.luts[2], b);
  if (!compiled.colorMatrix) {
    return [cr, cg, cb];
  }
  const { rows, offsets } = compiled.colorMatrix;
  return [
    clamp(rows[0][0] * cr + rows[0][1] * cg + rows[0][2] * cb + offsets[0], 0, 255),
    clamp(rows[1][0] * cr + rows[1][1] * cg + rows[1][2] * cb + offsets[1], 0, 255),
    clamp(rows[2][0] * cr + rows[2][1] * cg + rows[2][2] * cb + offsets[2], 0, 255),
  ];
}

/** Apply inverse global transform (inverse Channel Mixer -> inverse Curves). */
export function applyCompiledInversePhotometric(
  compiled: CompiledPhotometricTransform,
  r: number,
  g: number,
  b: number,
): [number, number, number] {
  let mr = r;
  let mg = g;
  let mb = b;
  if (compiled.inverseMatrix) {
    const { rows, offsets } = compiled.inverseMatrix;
    mr = clamp(
      rows[0][0] * r + rows[0][1] * g + rows[0][2] * b + offsets[0],
      0,
      255,
    );
    mg = clamp(
      rows[1][0] * r + rows[1][1] * g + rows[1][2] * b + offsets[1],
      0,
      255,
    );
    mb = clamp(
      rows[2][0] * r + rows[2][1] * g + rows[2][2] * b + offsets[2],
      0,
      255,
    );
  }
  return [
    sampleLut(compiled.inverseLuts[0], mr),
    sampleLut(compiled.inverseLuts[1], mg),
    sampleLut(compiled.inverseLuts[2], mb),
  ];
}

// Precomputed sRGB [0..255] -> linear [0..1] table for fast perceptual OKLab.
const SRGB_TO_LINEAR = (() => {
  const table = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const s = i / 255;
    table[i] = s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }
  return table;
})();

// Two-tier piecewise-linear cube-root LUT over [0, 1] (< 2e-6 max error across
// shadows and highlights, ~0.0002 OKLab units) to avoid transcendental Math.cbrt
// inside hot validation loops.
const CBRT_LOW_CUTOFF = 0.01;
const CBRT_LOW_STEPS = 512;
const CBRT_LOW_SCALE = CBRT_LOW_STEPS / CBRT_LOW_CUTOFF;
const CBRT_LOW_LUT = (() => {
  const table = new Float32Array(CBRT_LOW_STEPS + 2);
  for (let i = 0; i <= CBRT_LOW_STEPS + 1; i++) {
    table[i] = Math.cbrt((i * CBRT_LOW_CUTOFF) / CBRT_LOW_STEPS);
  }
  return table;
})();

const CBRT_MAIN_STEPS = 4096;
const CBRT_MAIN_LUT = (() => {
  const table = new Float32Array(CBRT_MAIN_STEPS + 2);
  for (let i = 0; i <= CBRT_MAIN_STEPS + 1; i++) {
    table[i] = Math.cbrt(i / CBRT_MAIN_STEPS);
  }
  return table;
})();

function fastCbrtUnit(v: number): number {
  if (v <= 0) return 0;
  if (v < CBRT_LOW_CUTOFF) {
    const pos = v * CBRT_LOW_SCALE;
    const idx = pos | 0;
    return CBRT_LOW_LUT[idx] + (CBRT_LOW_LUT[idx + 1] - CBRT_LOW_LUT[idx]) * (pos - idx);
  }
  if (v >= 1) return v === 1 ? 1 : Math.cbrt(v);
  const pos = v * CBRT_MAIN_STEPS;
  const idx = pos | 0;
  return CBRT_MAIN_LUT[idx] + (CBRT_MAIN_LUT[idx + 1] - CBRT_MAIN_LUT[idx]) * (pos - idx);
}

function srgbChannelToLinear(value: number): number {
  if (value <= 0) return SRGB_TO_LINEAR[0];
  if (value >= 255) return SRGB_TO_LINEAR[255];
  const lo = value | 0;
  return SRGB_TO_LINEAR[lo] + (SRGB_TO_LINEAR[lo + 1] - SRGB_TO_LINEAR[lo]) * (value - lo);
}

/** Perceptual OKLab coordinates scaled by 100 (1.0 ≈ subtle perceptual JND). */
export function rgbToOklab(
  r: number,
  g: number,
  b: number,
): [number, number, number] {
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);

  const l = fastCbrtUnit(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = fastCbrtUnit(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = fastCbrtUnit(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  const L = (0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s) * 100;
  const a = (1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s) * 100;
  const bv = (0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s) * 100;
  return [L, a, bv];
}

/** Zero-allocation OKLab conversion writing [L, a, b] into a flat typed array. */
export function rgbToOklabInto(
  r: number,
  g: number,
  b: number,
  out: Float32Array | Float64Array,
  offset: number,
): void {
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);

  const l = fastCbrtUnit(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = fastCbrtUnit(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = fastCbrtUnit(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  out[offset] = (0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s) * 100;
  out[offset + 1] =
    (1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s) * 100;
  out[offset + 2] =
    (0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s) * 100;
}

/** Zero-allocation OKLab difference writing [dL, da, db] = pred - ref into
 * `out[0..2]` and returning squared OKLab distance dL^2 + da^2 + db^2. */
export function oklabDiffFromRgbInto(
  refL: number,
  refA: number,
  refB: number,
  r: number,
  g: number,
  b: number,
  out: Float32Array | Float64Array,
): number {
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);

  const l = fastCbrtUnit(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = fastCbrtUnit(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = fastCbrtUnit(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  const dL =
    (0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s) * 100 - refL;
  const da =
    (1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s) * 100 - refA;
  const db =
    (0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s) * 100 - refB;
  out[0] = dL;
  out[1] = da;
  out[2] = db;
  return dL * dL + da * da + db * db;
}

/** Zero-allocation squared OKLab distance between cached reference (L, a, b)
 * and a predicted sRGB triplet. */
export function oklabSquaredDistanceFromRgb(
  refL: number,
  refA: number,
  refB: number,
  r: number,
  g: number,
  b: number,
): number {
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);

  const l = fastCbrtUnit(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = fastCbrtUnit(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = fastCbrtUnit(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  const dL =
    refL - (0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s) * 100;
  const da =
    refA - (1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s) * 100;
  const db =
    refB - (0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s) * 100;
  return dL * dL + da * da + db * db;
}

export function oklabDistance(
  c1: readonly [number, number, number],
  c2: readonly [number, number, number],
): number {
  const dL = c1[0] - c2[0];
  const da = c1[1] - c2[1];
  const db = c1[2] - c2[2];
  return Math.sqrt(dL * dL + da * da + db * db);
}
