import { action, app, core } from "../host";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import { assertDocumentMatchesSnapshot } from "../queries/document-identity";
import { resolveActiveScopeBounds } from "../queries/artboards";
import { fitRatioSelectionBounds } from "../../shared/utils/size";

function activateTargetDocument(
  documentId?: number,
  expectedSize?: { width: number; height: number },
): void {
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
