import { action, app, core } from "../host";

function activateTargetDocument(documentId?: number): void {
  if (!documentId) return;
  const document = app.documents.find((candidate) => candidate.id === documentId);
  if (!document) throw new Error("Target document is not open");
  if (app.activeDocument?.id !== document.id) app.activeDocument = document;
}

/** Set a rectangular selection (pixels). */
export async function setSelection(
  top: number,
  left: number,
  bottom: number,
  right: number,
  documentId?: number,
): Promise<void> {
  await core.executeAsModal(
    async () => {
      activateTargetDocument(documentId);
      await action.batchPlay(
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
    },
    { commandName: "Set Selection" },
  );
}

/** Select the entire document (Ctrl+A). */
export async function selectAll(documentId?: number): Promise<void> {
  await core.executeAsModal(
    async () => {
      activateTargetDocument(documentId);
      await action.batchPlay(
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
    },
    { commandName: "Select All" },
  );
}

/** Clear the current selection (Ctrl+D). */
export async function clearSelection(documentId?: number): Promise<void> {
  await core.executeAsModal(
    async () => {
      activateTargetDocument(documentId);
      await action.batchPlay(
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
    },
    { commandName: "Clear Selection" },
  );
}

/** Create a centered selection of the given ratio (e.g. "16:9"), sized to fill the document. */
export async function createRatioSelection(ratioStr: string): Promise<void> {
  const doc = app.activeDocument;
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

  await setSelection(top, left, bottom, right);
}
