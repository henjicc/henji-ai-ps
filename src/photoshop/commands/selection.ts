import { action, app, core, imaging } from "../host";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import { assertDocumentMatchesSnapshot } from "../queries/document-identity";
import { resolveActiveScopeBounds } from "../queries/artboards";
import {
  isValidSelectionMask,
  type SelectionBounds,
  type SelectionMask,
} from "../queries/selection";
import { fitRatioSelectionBounds } from "../../shared/utils/size";
import { resampleGrayscaleMask } from "../../tools/erase/geometry";

function activateTargetDocument(
  documentId?: number,
  expectedSize?: { width: number; height: number },
) {
  const doc = documentId
    ? app.documents.find((candidate) => candidate.id === documentId)
    : app.activeDocument;
  const verified = assertDocumentMatchesSnapshot(
    doc,
    documentId ? { documentId, ...expectedSize } : undefined,
    {
      closedMessage: documentId
        ? "Target document is not open"
        : "No active document",
    },
  );
  if (app.activeDocument?.id !== verified.id) {
    app.activeDocument = verified;
  }
  return verified;
}

/** Set a rectangular selection (pixels). */
export async function setSelection(
  top: number,
  left: number,
  bottom: number,
  right: number,
  documentId?: number,
  expectedSize?: { width: number; height: number },
): Promise<void> {
  await core.executeAsModal(
    async () => {
      activateTargetDocument(documentId, expectedSize);
      const results = await action.batchPlay(
        [
          {
            _obj: "set",
            _target: [{ _ref: "channel", _property: "selection" }],
            to: {
              _obj: "rectangle",
              top: { _unit: "pixelsUnit", _value: top },
              left: { _unit: "pixelsUnit", _value: left },
              bottom: { _unit: "pixelsUnit", _value: bottom },
              right: { _unit: "pixelsUnit", _value: right },
            },
          },
        ],
        {},
      );
      assertBatchPlaySucceeded(results, {
        expectedCount: 1,
        fallbackMessage: "Failed to set selection",
      });
    },
    { commandName: "Set Selection" },
  );
}

/** Select the entire document (Ctrl+A). */
export async function selectAll(
  documentId?: number,
  expectedSize?: { width: number; height: number },
): Promise<void> {
  await core.executeAsModal(
    async () => {
      activateTargetDocument(documentId, expectedSize);
      const results = await action.batchPlay(
        [
          {
            _obj: "set",
            _target: [{ _ref: "channel", _property: "selection" }],
            to: { _enum: "ordinal", _value: "allEnum" },
            _isCommand: false,
          },
        ],
        {},
      );
      assertBatchPlaySucceeded(results, {
        expectedCount: 1,
        fallbackMessage: "Failed to select entire document",
      });
    },
    { commandName: "Select All" },
  );
}

/** Clear the current selection (Ctrl+D). */
export async function clearSelection(documentId?: number): Promise<void> {
  await core.executeAsModal(
    async () => {
      activateTargetDocument(documentId);
      const results = await action.batchPlay(
        [
          {
            _obj: "set",
            _target: [{ _ref: "channel", _property: "selection" }],
            to: { _enum: "ordinal", _value: "none" },
            _isCommand: false,
          },
        ],
        {},
      );
      assertBatchPlaySucceeded(results, {
        expectedCount: 1,
        fallbackMessage: "Failed to clear selection",
      });
    },
    { commandName: "Clear Selection" },
  );
}

/**
 * Restore a previously captured selection onto the target document:
 * uses `imaging.putSelection` when an 8-bit grayscale `SelectionMask` is
 * present (preserving non-rectangular and feathered shapes), otherwise falls
 * back to rectangular `setSelection`.
 */
export async function restoreSelection(
  bounds: SelectionBounds,
  selectionMask?: SelectionMask | null,
  documentId?: number,
  expectedSize?: { width: number; height: number },
): Promise<void> {
  if (
    isValidSelectionMask(selectionMask) &&
    typeof imaging?.createImageDataFromBuffer === "function" &&
    typeof imaging?.putSelection === "function"
  ) {
    await core.executeAsModal(
      async () => {
        const doc = activateTargetDocument(documentId, expectedSize);
        const rawLeft = Math.round(selectionMask.bounds.left);
        const rawTop = Math.round(selectionMask.bounds.top);
        const rawRight = Math.round(selectionMask.bounds.right);
        const rawBottom = Math.round(selectionMask.bounds.bottom);
        if (
          rawLeft >= doc.width ||
          rawTop >= doc.height ||
          rawRight <= 0 ||
          rawBottom <= 0
        ) {
          throw new Error("Selection mask bounds exceed target document");
        }
        const left = Math.max(0, Math.min(doc.width - 1, rawLeft));
        const top = Math.max(0, Math.min(doc.height - 1, rawTop));
        const right = Math.max(left + 1, Math.min(doc.width, rawRight));
        const bottom = Math.max(top + 1, Math.min(doc.height, rawBottom));
        const targetWidth = Math.max(1, right - left);
        const targetHeight = Math.max(1, bottom - top);

        const pixels = resampleGrayscaleMask(
          selectionMask.data,
          selectionMask.width,
          selectionMask.height,
          targetWidth,
          targetHeight,
        );
        const imageData = await imaging.createImageDataFromBuffer(pixels, {
          width: targetWidth,
          height: targetHeight,
          components: 1,
          chunky: false,
          colorSpace: "Grayscale",
          colorProfile: "Gray Gamma 2.2",
        });
        try {
          await imaging.putSelection({
            documentID: doc.id,
            imageData,
            replace: true,
            targetBounds: {
              left,
              top,
              width: targetWidth,
              height: targetHeight,
            },
            commandName: "Restore Selection",
          });
        } finally {
          await imageData.dispose();
        }
      },
      { commandName: "Restore Selection" },
    );
    return;
  }

  await setSelection(
    bounds.top,
    bounds.left,
    bounds.bottom,
    bounds.right,
    documentId,
    expectedSize,
  );
}

/** Create a centered selection of the given ratio (e.g. "16:9" or "19.5:9"), scoped to the active artboard on artboard documents. */
export async function createRatioSelection(
  ratioStr: string,
  documentId?: number,
): Promise<void> {
  const doc = documentId
    ? app.documents.find((candidate) => candidate.id === documentId)
    : app.activeDocument;
  if (!doc) return;

  const scope = await resolveActiveScopeBounds(doc.id).catch(() => null);
  const scopeW = scope?.bounds.width ?? (doc.width as number);
  const scopeH = scope?.bounds.height ?? (doc.height as number);
  const offsetX = scope?.isArtboardDocument ? scope.bounds.left : 0;
  const offsetY = scope?.isArtboardDocument ? scope.bounds.top : 0;

  const fitted = fitRatioSelectionBounds(ratioStr, scopeW, scopeH);
  if (!fitted) return;

  await setSelection(
    fitted.top + offsetY,
    fitted.left + offsetX,
    fitted.bottom + offsetY,
    fitted.right + offsetX,
    doc.id,
  );
}
