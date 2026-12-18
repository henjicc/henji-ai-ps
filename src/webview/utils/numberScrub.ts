/**
 * Pure horizontal number-scrub math (ported from Henji-AI) for Photoshop-style
 * scrubby numeric readouts: drag horizontally to adjust, Shift = 0.1x fine,
 * Alt = 10x coarse, < 3px movement resolves as a click to edit directly.
 */
export const SCRUB_START_THRESHOLD_PX = 3;
const SCRUB_PIXELS_PER_STEP = 2;
const SCRUB_FULL_RANGE_PX = 240;
const SCRUB_MAX_PIXELS_PER_STEP = 16;
const SCRUB_FINE_FACTOR = 0.1;
const SCRUB_COARSE_FACTOR = 10;

export function resolveScrubPixelsPerStep(range: {
  min?: number;
  max?: number;
  step: number;
}): number {
  const { min, max, step } = range;
  if (
    typeof min !== "number" ||
    typeof max !== "number" ||
    !(step > 0) ||
    max <= min
  ) {
    return SCRUB_PIXELS_PER_STEP;
  }
  const steps = (max - min) / step;
  return Math.min(
    SCRUB_MAX_PIXELS_PER_STEP,
    Math.max(SCRUB_PIXELS_PER_STEP, SCRUB_FULL_RANGE_PX / steps),
  );
}

export function resolveScrubFactor(modifiers: {
  shiftKey: boolean;
  altKey: boolean;
}): number {
  if (modifiers.shiftKey) return SCRUB_FINE_FACTOR;
  if (modifiers.altKey) return SCRUB_COARSE_FACTOR;
  return 1;
}
