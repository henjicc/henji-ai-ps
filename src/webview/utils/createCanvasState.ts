import type { ActiveCanvasPreviewResult } from "../../webview-bridge/protocol";

/**
 * Stable signature for the active Photoshop selection bounds.
 * Ordinary layer painting or visibility changes do not change this key,
 * preventing a user-detached selection from snapping back to attached.
 */
export function buildSelectionKey(
  preview: Pick<
    NonNullable<ActiveCanvasPreviewResult>,
    "documentId" | "hasSelection" | "selectionBounds"
  > | null | undefined,
): string | null {
  if (!preview?.hasSelection || !preview.selectionBounds) return null;
  const { left, top, right, bottom } = preview.selectionBounds;
  return `${preview.documentId}:${left},${top},${right},${bottom}`;
}

/**
 * Derive whether the active canvas/selection is attached as Slot 1 (@Image 1):
 * - Pure generation model (`!editEnabled`): always `false`.
 * - Pure edit model (`!generateEnabled`): always `true` (locked, non-removable).
 * - Dual-mode model: active selection auto-attaches unless its signature was
 *   explicitly detached; without a selection, honors manual attachment.
 */
export function deriveCanvasAttached(params: {
  editEnabled: boolean;
  generateEnabled: boolean;
  selectionKey: string | null;
  detachedSelectionKey: string | null;
  manualCanvasAttached: boolean;
}): boolean {
  if (!params.editEnabled) return false;
  if (!params.generateEnabled) return true;
  return params.selectionKey !== null
    ? params.detachedSelectionKey !== params.selectionKey
    : params.manualCanvasAttached;
}

/**
 * Reconcile `detachedSelectionKey` when `selectionKey` updates:
 * - Clearing the selection (`null`) clears the detached marker so any future
 *   selection auto-attaches cleanly.
 * - Drawing a new selection (different signature) clears the old marker so the
 *   new selection auto-attaches.
 * - Keeping the same selection preserves the detached marker (no bounce-back).
 */
export function reconcileDetachedSelectionKey(
  detachedSelectionKey: string | null,
  nextSelectionKey: string | null,
): string | null {
  if (nextSelectionKey === null) return null;
  return detachedSelectionKey !== null &&
    detachedSelectionKey !== nextSelectionKey
    ? null
    : detachedSelectionKey;
}
