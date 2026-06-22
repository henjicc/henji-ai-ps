// Pure geometry for the image-erase tool: turns the painted-mask bounding box
// into a larger crop region that gives the erase model enough surrounding
// context, clamped to the document and snapped to 8px.

import { expandToRatio } from "../../shared/utils/size";

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface DocSize {
  width: number;
  height: number;
}

export interface ExpandOptions {
  /** Margin added per side, relative to max(bbox.width, bbox.height). */
  marginRatio?: number;
  /** Minimum margin in pixels, regardless of bbox size. */
  minMargin?: number;
}

const DEFAULT_MARGIN_RATIO = 0.5;
const DEFAULT_MIN_MARGIN = 64;

function snap8(n: number): number {
  return Math.round(n / 8) * 8;
}

/**
 * Expand the painted bounding box outward (uniformly on all sides), then
 * stretch the smaller dimension to match the document's aspect ratio so the
 * crop isn't a sliver, and finally clamp into the document bounds (shifting
 * before shrinking) and snap to multiples of 8.
 */
export function computeExpandedRegion(
  bbox: Rect,
  docSize: DocSize,
  options: ExpandOptions = {},
): Rect {
  const marginRatio = options.marginRatio ?? DEFAULT_MARGIN_RATIO;
  const minMargin = options.minMargin ?? DEFAULT_MIN_MARGIN;

  const margin = Math.max(
    minMargin,
    Math.round(marginRatio * Math.max(bbox.width, bbox.height)),
  );

  let left = bbox.left - margin;
  let top = bbox.top - margin;
  let width = bbox.width + margin * 2;
  let height = bbox.height + margin * 2;

  // Stretch to the document's aspect ratio (grows the smaller side only),
  // keeping the region centered on the original expanded box.
  const docRatio = docSize.width / docSize.height;
  if (Number.isFinite(docRatio) && docRatio > 0 && width > 0 && height > 0) {
    const centerX = left + width / 2;
    const centerY = top + height / 2;
    const expanded = expandToRatio(width, height, docRatio);
    left = centerX - expanded.width / 2;
    top = centerY - expanded.height / 2;
    width = expanded.width;
    height = expanded.height;
  }

  // Clamp into the document: shift first, then shrink only if the region is
  // larger than the document itself.
  if (width > docSize.width) {
    width = docSize.width;
    left = 0;
  } else {
    if (left < 0) left = 0;
    else if (left + width > docSize.width) left = docSize.width - width;
  }
  if (height > docSize.height) {
    height = docSize.height;
    top = 0;
  } else {
    if (top < 0) top = 0;
    else if (top + height > docSize.height) top = docSize.height - height;
  }

  left = Math.max(0, snap8(left));
  top = Math.max(0, snap8(top));
  let right = Math.min(docSize.width, snap8(left + width));
  let bottom = Math.min(docSize.height, snap8(top + height));
  if (right <= left) right = Math.min(docSize.width, left + 8);
  if (bottom <= top) bottom = Math.min(docSize.height, top + 8);

  return { left, top, width: right - left, height: bottom - top };
}

/** Merge multiple disjoint painted rects into a single bounding box. */
export function mergeRects(rects: Rect[]): Rect {
  if (rects.length === 0) return { left: 0, top: 0, width: 0, height: 0 };
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const r of rects) {
    left = Math.min(left, r.left);
    top = Math.min(top, r.top);
    right = Math.max(right, r.left + r.width);
    bottom = Math.max(bottom, r.top + r.height);
  }
  return { left, top, width: right - left, height: bottom - top };
}
