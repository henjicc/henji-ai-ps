import type { MaskMode } from "../photoshop/commands/layer";
import type { SelectionBounds } from "../photoshop/queries/selection";

export type EffectiveMaskMode = "selection" | "hidden" | "none";

export const DEFAULT_MASK_MODE: MaskMode = "auto";

export interface ContainerRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Determine whether the user's active selection is strictly smaller than its
 * container (full document `[0, 0, docW, docH]` or active artboard bounds),
 * allowing `<= tolerancePx` (default 1px) rounding slack per edge.
 */
export function isStrictPartialSelection(
  hadUserSelection: boolean,
  selectionBounds:
    | Pick<SelectionBounds, "left" | "top" | "right" | "bottom">
    | null
    | undefined,
  container: ContainerRect | null | undefined,
  tolerancePx = 1,
): boolean {
  if (!hadUserSelection || !selectionBounds || !container) {
    return false;
  }
  if (
    !Number.isFinite(selectionBounds.left) ||
    !Number.isFinite(selectionBounds.top) ||
    !Number.isFinite(selectionBounds.right) ||
    !Number.isFinite(selectionBounds.bottom) ||
    selectionBounds.right <= selectionBounds.left ||
    selectionBounds.bottom <= selectionBounds.top
  ) {
    return false;
  }
  if (
    !Number.isFinite(container.left) ||
    !Number.isFinite(container.top) ||
    !Number.isFinite(container.right) ||
    !Number.isFinite(container.bottom) ||
    container.right <= container.left ||
    container.bottom <= container.top
  ) {
    return false;
  }

  const tol = Math.max(0, tolerancePx);
  const coversContainer =
    selectionBounds.left <= container.left + tol &&
    selectionBounds.top <= container.top + tol &&
    selectionBounds.right >= container.right - tol &&
    selectionBounds.bottom >= container.bottom - tol;
  return !coversContainer;
}

/**
 * Resolve concrete placement mask mode from the user's selection preference.
 * In `"auto"` mode: partial user selections receive a feathered selection mask,
 * while no selection or full-canvas/full-artboard selections skip masking.
 */
export function resolveEffectiveMaskMode(
  maskMode: MaskMode,
  isPartialSelection: boolean,
): EffectiveMaskMode {
  if (maskMode === "auto") {
    return isPartialSelection ? "selection" : "none";
  }
  return maskMode;
}
