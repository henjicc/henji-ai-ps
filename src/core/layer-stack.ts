import type { DocumentSnapshot, StackLayer } from "./types/layer-stack";

export function layerPlacement(
  layer: StackLayer,
  source: Pick<
    DocumentSnapshot,
    "width" | "height" | "inputWidth" | "inputHeight"
  >,
) {
  if (layer.role === "base")
    return { left: 0, top: 0, width: source.width, height: source.height };
  const absolute = layer.boundingBox?.absolute;
  const box = absolute ?? layer.boundingBox?.normalized;
  if (
    !box ||
    box.some((value) => !Number.isFinite(value)) ||
    box[2] <= box[0] ||
    box[3] <= box[1]
  ) {
    throw new Error("Layer result has no valid placement coordinates");
  }
  // Absolute boxes are in the submitted image's coordinates, not the output raster's size.
  // Prefer absolute pixels to avoid the rounding inherent in 0..1000 coordinates.
  const scaleX = source.width / (absolute ? source.inputWidth : 1000);
  const scaleY = source.height / (absolute ? source.inputHeight : 1000);
  const left = Math.round(box[0] * scaleX);
  const top = Math.round(box[1] * scaleY);
  return {
    left,
    top,
    width: Math.max(1, Math.round(box[2] * scaleX) - left),
    height: Math.max(1, Math.round(box[3] * scaleY) - top),
  };
}
