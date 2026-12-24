import type { DocumentSnapshot, StackLayer } from "./types/layer-stack";

function normalizedMismatch(
  absolute: readonly [number, number, number, number],
  normalized: readonly [number, number, number, number],
  refW: number,
  refH: number,
): number {
  return Math.max(
    Math.abs(absolute[0] / refW - normalized[0] / 1000),
    Math.abs(absolute[1] / refH - normalized[1] / 1000),
    Math.abs(absolute[2] / refW - normalized[2] / 1000),
    Math.abs(absolute[3] / refH - normalized[3] / 1000),
  );
}

export function layerPlacement(
  layer: StackLayer,
  source: Pick<
    DocumentSnapshot,
    "width" | "height" | "inputWidth" | "inputHeight"
  >,
  baseSize?: { width: number; height: number } | null,
) {
  if (layer.role === "base")
    return { left: 0, top: 0, width: source.width, height: source.height };
  const absolute = layer.boundingBox?.absolute;
  const normalized = layer.boundingBox?.normalized;
  const box = absolute ?? normalized;
  if (
    !box ||
    box.some((value) => !Number.isFinite(value)) ||
    box[2] <= box[0] ||
    box[3] <= box[1]
  ) {
    throw new Error("Layer result has no valid placement coordinates");
  }

  let activeBox: readonly [number, number, number, number] = box;
  let refW = 1000;
  let refH = 1000;

  if (absolute) {
    const hasBase = Boolean(
      baseSize &&
        Number.isFinite(baseSize.width) &&
        Number.isFinite(baseSize.height) &&
        baseSize.width > 0 &&
        baseSize.height > 0,
    );
    // Providers vary on whether `boundingBox.absolute` uses the submitted image size
    // or the upscaled output base canvas size (e.g. Seedream 5.5 2K returns 1918x2187
    // coordinates for a 1280x1460 input). Disambiguate against `normalized` when present.
    if (normalized) {
      const inputErr = normalizedMismatch(
        absolute,
        normalized,
        source.inputWidth,
        source.inputHeight,
      );
      const baseErr = hasBase
        ? normalizedMismatch(absolute, normalized, baseSize!.width, baseSize!.height)
        : Infinity;
      const bestErr = Math.min(inputErr, baseErr);
      if (bestErr <= 0.02) {
        if (baseErr < inputErr && hasBase) {
          refW = baseSize!.width;
          refH = baseSize!.height;
        } else {
          refW = source.inputWidth;
          refH = source.inputHeight;
        }
      } else {
        activeBox = normalized;
        refW = 1000;
        refH = 1000;
      }
    } else if (
      hasBase &&
      (absolute[2] > source.inputWidth || absolute[3] > source.inputHeight) &&
      absolute[2] <= baseSize!.width + 2 &&
      absolute[3] <= baseSize!.height + 2
    ) {
      refW = baseSize!.width;
      refH = baseSize!.height;
    } else {
      refW = source.inputWidth;
      refH = source.inputHeight;
    }
  }

  const scaleX = source.width / refW;
  const scaleY = source.height / refH;
  const left = Math.round(activeBox[0] * scaleX);
  const top = Math.round(activeBox[1] * scaleY);
  return {
    left,
    top,
    width: Math.max(1, Math.round(activeBox[2] * scaleX) - left),
    height: Math.max(1, Math.round(activeBox[3] * scaleY) - top),
  };
}
