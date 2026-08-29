import { app, core, action, fs, formats, imaging } from "../host";
import {
  REGISTRATION_FRAME_MAX_EDGE,
  type RegistrationFrame,
} from "../../core/registration";

export interface SelectionBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface SelectionCapture {
  base64: string | null;
  /** Pixels from the same cropped/resized composite that is sent to the API. */
  registrationReference: RegistrationFrame | null;
}

async function captureCroppedRegistrationFrame(
  maxEdge = REGISTRATION_FRAME_MAX_EDGE,
  documentId?: number,
): Promise<RegistrationFrame | null> {
  if (typeof imaging?.getPixels !== "function") return null;
  const doc = documentId
    ? app.documents.find((candidate) => candidate.id === documentId)
    : app.activeDocument;
  if (!doc) return null;
  const scale = Math.min(1, maxEdge / Math.max(doc.width, doc.height));
  const targetSize = {
    width: Math.max(32, Math.round(doc.width * scale)),
    height: Math.max(32, Math.round(doc.height * scale)),
  };
  const result = await imaging.getPixels({
    documentID: doc.id,
    sourceBounds: {
      left: 0,
      top: 0,
      right: doc.width,
      bottom: doc.height,
    },
    targetSize,
    colorSpace: "RGB",
    colorProfile: "sRGB IEC61966-2.1",
    componentSize: 8,
    applyAlpha: true,
  });
  try {
    const raw = await result.imageData.getData({ chunky: true });
    if (!(raw instanceof Uint8Array)) return null;
    return {
      width: result.imageData.width,
      height: result.imageData.height,
      data: new Uint8Array(raw),
      components: result.imageData.components,
    };
  } finally {
    await result.imageData.dispose();
  }
}

/** Return active document pixel dimensions, or null when no document is open. */
export function getDocumentSize(
  documentId?: number,
): { width: number; height: number } | null {
  const doc = documentId
    ? app.documents.find((candidate) => candidate.id === documentId)
    : app.activeDocument;
  if (!doc) return null;
  return { width: doc.width, height: doc.height };
}

/** Read the current selection bounds, or null when there is no selection. */
export async function getSelectionBounds(
  documentId?: number,
): Promise<SelectionBounds | null> {
  const doc = documentId
    ? app.documents.find((candidate) => candidate.id === documentId)
    : app.activeDocument;
  if (!doc) return null;

  try {
    const result = await action.batchPlay(
      [
        {
          _obj: "get",
          _target: [
            { _property: "selection" },
            documentId
              ? { _ref: "document", _id: documentId }
              : {
                  _ref: "document",
                  _enum: "ordinal",
                  _value: "targetEnum",
                },
          ],
          _options: { dialogOptions: "dontDisplay" },
        },
      ],
      { synchronousExecution: true },
    );

    const selection = result[0].selection;
    if (!selection) return null;

    const left = selection.left._value;
    const top = selection.top._value;
    const right = selection.right._value;
    const bottom = selection.bottom._value;

    return {
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top,
    };
  } catch {
    return null;
  }
}

/** Capture the current selection as a JPEG base64 data URL (history-suspended).
 *  @param maxEdge If provided, downscale the API input to this edge.
 *  @param registrationMaxEdge Independently controls the saved alignment frame. */
export async function getSelectionCapture(
  maxEdge?: number,
  registrationMaxEdge = REGISTRATION_FRAME_MAX_EDGE,
  documentId?: number,
): Promise<SelectionCapture> {
  console.log("getSelectionBase64 called");
  const bounds = await getSelectionBounds(documentId);
  if (!bounds) {
    console.log("No selection bounds found.");
    return { base64: null, registrationReference: null };
  }
  console.log("Selection bounds:", bounds);

  let base64: string | null = null;
  let registrationReference: RegistrationFrame | null = null;
  /* eslint-disable @typescript-eslint/no-explicit-any */
  let tempFile: any = null;
  let suspensionID: any = null;

  try {
    await core.executeAsModal(
      async (executionContext) => {
        const doc = documentId
          ? app.documents.find((candidate) => candidate.id === documentId)
          : app.activeDocument;
        if (!doc) throw new Error("Target document is not open");
        if (app.activeDocument?.id !== doc.id) app.activeDocument = doc;
        // The runtime suspendHistory/resumeHistory API takes a numeric id and a
        // commit flag; the bundled types model it differently, so use a cast.
        const hostControl = executionContext?.hostControl as any;

        if (hostControl) {
          suspensionID = await hostControl.suspendHistory({
            documentID: doc.id,
            name: "Capture Selection",
          });
        }

        try {
          // 1. Merge Visible (duplicate, leaving original layers intact)
          await action.batchPlay(
            [{ _obj: "mergeVisible", duplicate: true, _isCommand: true }],
            { synchronousExecution: true },
          );

          // 2. Crop to selection (runtime accepts a plain bounds object)
          await doc.crop({
            left: bounds.left,
            top: bounds.top,
            right: bounds.right,
            bottom: bounds.bottom,
          } as any);

          // 2.5 Resize if exceeds maxEdge or the shared 36MP limit
          const currentWidth = doc.width;
          const currentHeight = doc.height;
          const maxPixels = 36000000;

          if (maxEdge && Math.max(currentWidth, currentHeight) > maxEdge) {
            const scale = maxEdge / Math.max(currentWidth, currentHeight);
            const newWidth = Math.floor(currentWidth * scale);
            const newHeight = Math.floor(currentHeight * scale);
            console.log(
              `[selection] maxEdge resize ${currentWidth}x${currentHeight} -> ${newWidth}x${newHeight}`,
            );
            await doc.resizeImage(newWidth, newHeight);
          } else if (currentWidth * currentHeight > maxPixels) {
            const scale = Math.sqrt(maxPixels / (currentWidth * currentHeight));
            const newWidth = Math.floor(currentWidth * scale);
            const newHeight = Math.floor(currentHeight * scale);
            console.log(
              `Image too large (${currentWidth}x${currentHeight}), resizing to ${newWidth}x${newHeight}`,
            );
            await doc.resizeImage(newWidth, newHeight);
          }

          // 3. Flatten (handles transparency)
          await doc.flatten();

          // Capture registration pixels while the document is still the exact
          // cropped/resized composite that will be encoded and sent to the API.
          // This avoids a second sample from large-document coordinates after
          // history restoration, which can differ from the actual API input.
          try {
            registrationReference =
              await captureCroppedRegistrationFrame(
                registrationMaxEdge,
                doc.id,
              );
          } catch (error) {
            console.warn(
              "[Registration] Exact input capture unavailable:",
              error,
            );
          }

          // 4. Save to temp file
          const tempFolder = await fs.getTemporaryFolder();
          tempFile = await tempFolder.createFile(`sel_temp_${Date.now()}.jpg`, {
            overwrite: true,
          });
          const fileToken = await fs.createSessionToken(tempFile);

          await action.batchPlay(
            [
              {
                _obj: "save",
                as: {
                  _obj: "JPEGFormat",
                  extendedQuality: 10,
                  matte: { _enum: "matteColor", _value: "none" },
                },
                in: { _path: fileToken, _kind: "local" },
                copy: true,
                _options: { dialogOptions: "dontDisplay" },
              },
            ],
            { synchronousExecution: true },
          );
        } finally {
          if (suspensionID !== null && hostControl) {
            await hostControl.resumeHistory(suspensionID, false);
          }
        }
      },
      { commandName: "Get Selection Image" },
    );

    // Read file outside modal scope to minimize locking time
    if (tempFile) {
      const rawData = await tempFile.read({ format: formats.binary });
      const data = rawData.binary_data || rawData;

      let binary = "";
      const bytes = new Uint8Array(data);
      const len = bytes.byteLength;
      for (let i = 0; i < len; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      base64 = "data:image/jpeg;base64," + btoa(binary);
      console.log("Selection image base64 ready, length:", base64.length);

    }
  } catch (e) {
    console.error("Failed to capture selection:", e);
    throw e;
  } finally {
    if (tempFile) {
      try {
        await tempFile.delete();
      } catch (error) {
        console.warn("Failed to delete selection temp file:", error);
      }
    }
  }

  return { base64, registrationReference };
}

/** Capture only the encoded selection for callers that do not need alignment. */
export async function getSelectionBase64(
  maxEdge?: number,
): Promise<string | null> {
  return (await getSelectionCapture(maxEdge)).base64;
}
