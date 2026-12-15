import { action, app, core } from "../host";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import { assertDocumentMatchesSnapshot } from "../queries/document-identity";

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

/** Create a centered selection of the given ratio (e.g. "16:9"), sized to fill the document. */
export async function createRatioSelection(
  ratioStr: string,
  documentId?: number,
): Promise<void> {
  const doc = documentId
    ? app.documents.find((candidate) => candidate.id === documentId)
    : app.activeDocument;
  if (!doc) return;

  const parts = ratioStr.split(":");
  if (parts.length !== 2) return;
  const ratioW = parseInt(parts[0], 10);
  const ratioH = parseInt(parts[1], 10);
  if (isNaN(ratioW) || isNaN(ratioH) || ratioW <= 0 || ratioH <= 0) return;

  const docWidth = doc.width as number;
  const docHeight = doc.height as number;
  const targetRatio = ratioW / ratioH;
  const docRatio = docWidth / docHeight;

  let selWidth: number;
  let selHeight: number;
  if (targetRatio > docRatio) {
    selWidth = docWidth;
    selHeight = docWidth / targetRatio;
  } else {
    selHeight = docHeight;
    selWidth = docHeight * targetRatio;
  }

  const left = Math.round((docWidth - selWidth) / 2);
  const top = Math.round((docHeight - selHeight) / 2);
  const right = Math.round(left + selWidth);
  const bottom = Math.round(top + selHeight);

  await setSelection(top, left, bottom, right, doc.id);
}
