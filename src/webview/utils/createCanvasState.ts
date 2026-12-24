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
 * - Switching to a different document clears the old document's detached marker.
 * - Adjusting (moving/resizing/re-drawing) a selection while already detached on
 *   the same document preserves detachment so text-to-image placement boxes do
 *   not unexpectedly snap back into image-edit mode.
 */
export function reconcileDetachedSelectionKey(
  detachedSelectionKey: string | null,
  nextSelectionKey: string | null,
): string | null {
  if (detachedSelectionKey === null || nextSelectionKey === null) return null;
  const prevDocPrefix = detachedSelectionKey.split(":", 1)[0];
  const nextDocPrefix = nextSelectionKey.split(":", 1)[0];
  if (prevDocPrefix !== nextDocPrefix) return null;
  return nextSelectionKey;
}
