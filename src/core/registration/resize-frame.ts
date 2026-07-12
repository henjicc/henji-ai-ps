import type { RegistrationFrame } from "./types";

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Downsample an immutable task reference to the currently requested
 * placement quality. It never upsamples, because invented pixels would make a
 * higher quality setting look available when the task did not capture it. */
export function resizeRegistrationFrameToMaxEdge(
  source: RegistrationFrame,
  maxEdge: number,
): RegistrationFrame {
  const scale = Math.min(1, maxEdge / Math.max(source.width, source.height));
  if (scale >= 1) return source;
  const width = Math.max(32, Math.round(source.width * scale));
  const height = Math.max(32, Math.round(source.height * scale));
  const data = new Uint8Array(width * height * source.components);
  const validMask = source.validMask
    ? new Uint8Array(width * height)
    : undefined;
  for (let y = 0; y < height; y++) {
    const sourceY = clamp((y + 0.5) / scale - 0.5, 0, source.height - 1);
    const y0 = Math.floor(sourceY);
    const y1 = Math.min(source.height - 1, y0 + 1);
    const fy = sourceY - y0;
    for (let x = 0; x < width; x++) {
      const sourceX = clamp((x + 0.5) / scale - 0.5, 0, source.width - 1);
      const x0 = Math.floor(sourceX);
      const x1 = Math.min(source.width - 1, x0 + 1);
      const fx = sourceX - x0;
      const targetPixel = y * width + x;
      for (let component = 0; component < source.components; component++) {
        const at = (px: number, py: number) =>
          source.data[(py * source.width + px) * source.components + component];
        const top = at(x0, y0) * (1 - fx) + at(x1, y0) * fx;
        const bottom = at(x0, y1) * (1 - fx) + at(x1, y1) * fx;
        data[targetPixel * source.components + component] = Math.round(
          top * (1 - fy) + bottom * fy,
        );
      }
      if (validMask && source.validMask) {
        const nearestX = Math.round(sourceX);
        const nearestY = Math.round(sourceY);
        validMask[targetPixel] =
          source.validMask[nearestY * source.width + nearestX];
      }
    }
  }
  return { width, height, data, components: source.components, validMask };
}
