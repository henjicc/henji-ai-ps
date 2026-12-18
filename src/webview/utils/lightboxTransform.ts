export const LIGHTBOX_MIN_ZOOM = 0.5;
export const LIGHTBOX_MAX_ZOOM = 8;
export const LIGHTBOX_DOUBLE_CLICK_ZOOM = 2.5;
export const LIGHTBOX_PAN_OVERSCROLL_PX = 24;

export interface LightboxViewportState {
  zoom: number;
  tx: number;
  ty: number;
}

export interface Size2D {
  width: number;
  height: number;
}

export function clampLightboxZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.max(LIGHTBOX_MIN_ZOOM, Math.min(LIGHTBOX_MAX_ZOOM, zoom));
}

/**
 * Compute display dimensions so an image fills the available stage cleanly
 * while preserving aspect ratio (even for small temporary thumbnails).
 */
export function computeFitSize(
  naturalWidth: number,
  naturalHeight: number,
  stageWidth: number,
  stageHeight: number,
  padding = 12,
): Size2D {
  const availW = Math.max(1, stageWidth - padding * 2);
  const availH = Math.max(1, stageHeight - padding * 2);
  if (
    !Number.isFinite(naturalWidth) ||
    !Number.isFinite(naturalHeight) ||
    naturalWidth <= 0 ||
    naturalHeight <= 0
  ) {
    return { width: availW, height: availH };
  }
  const scale = Math.min(availW / naturalWidth, availH / naturalHeight);
  return {
    width: Math.max(1, Math.round(naturalWidth * scale)),
    height: Math.max(1, Math.round(naturalHeight * scale)),
  };
}

/**
 * Clamp pan translation so the image cannot be dragged off-screen, and snap
 * back to center whenever the scaled image fits within the stage.
 */
export function clampLightboxPan(
  tx: number,
  ty: number,
  fitWidth: number,
  fitHeight: number,
  stageWidth: number,
  stageHeight: number,
  zoom: number,
): { tx: number; ty: number } {
  const scaledW = fitWidth * zoom;
  const scaledH = fitHeight * zoom;

  const maxTx =
    scaledW <= stageWidth
      ? 0
      : (scaledW - stageWidth) / 2 + LIGHTBOX_PAN_OVERSCROLL_PX;
  const maxTy =
    scaledH <= stageHeight
      ? 0
      : (scaledH - stageHeight) / 2 + LIGHTBOX_PAN_OVERSCROLL_PX;

  return {
    tx: maxTx === 0 ? 0 : Math.max(-maxTx, Math.min(maxTx, tx)),
    ty: maxTy === 0 ? 0 : Math.max(-maxTy, Math.min(maxTy, ty)),
  };
}

/**
 * Zoom around a cursor point expressed relative to the stage center.
 */
export function zoomAroundPoint(
  current: LightboxViewportState,
  targetZoom: number,
  cursorRelX: number,
  cursorRelY: number,
  fitWidth: number,
  fitHeight: number,
  stageWidth: number,
  stageHeight: number,
): LightboxViewportState {
  const nextZoom = clampLightboxZoom(targetZoom);
  if (nextZoom === current.zoom) return current;

  const ratio = nextZoom / current.zoom;
  const rawTx = cursorRelX - (cursorRelX - current.tx) * ratio;
  const rawTy = cursorRelY - (cursorRelY - current.ty) * ratio;
  const clamped = clampLightboxPan(
    rawTx,
    rawTy,
    fitWidth,
    fitHeight,
    stageWidth,
    stageHeight,
    nextZoom,
  );
  return {
    zoom: nextZoom,
    tx: clamped.tx,
    ty: clamped.ty,
  };
}

/** Smooth exponential zoom multiplier for mouse wheel / trackpad deltas. */
export function resolveWheelZoom(currentZoom: number, deltaY: number): number {
  const clampedDelta = Math.max(-240, Math.min(240, deltaY));
  return clampLightboxZoom(currentZoom * Math.exp(-clampedDelta * 0.0022));
}
