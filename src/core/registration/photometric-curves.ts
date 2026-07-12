export interface CurvePoint {
  input: number;
  output: number;
}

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
