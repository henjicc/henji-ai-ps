import { app, core, action, fs, formats, imaging } from "../host";
import {
  assertBatchPlaySucceeded,
  getBatchPlayDescriptorError,
} from "../batch-play/result";
import {
  assertDocumentMatchesSnapshot,
  type DocumentTargetSnapshot,
} from "./document-identity";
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

export type SelectionReadResult =
  | { status: "bounds"; bounds: SelectionBounds }
  | { status: "none" }
  | { status: "error"; message: string };

export interface SelectionCapture {
  base64: string | null;
  /** Pixels from the same cropped/resized composite that is sent to the API. */
  registrationReference: RegistrationFrame | null;
}

function findDocument(documentId?: number) {
  return documentId
    ? app.documents.find((candidate) => candidate.id === documentId) ?? null
    : app.activeDocument ?? null;
}

function readNumericField(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (
    value &&
    typeof value === "object" &&
    "_value" in value &&
    typeof (value as { _value?: unknown })._value === "number" &&
    Number.isFinite((value as { _value: number })._value)
  ) {
    return (value as { _value: number })._value;
  }
  return null;
}

async function captureCroppedRegistrationFrame(
  maxEdge = REGISTRATION_FRAME_MAX_EDGE,
  documentId?: number,
): Promise<RegistrationFrame | null> {
  if (typeof imaging?.getPixels !== "function") return null;
  const doc = findDocument(documentId);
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
  const doc = findDocument(documentId);
  if (!doc) return null;
  return { width: doc.width, height: doc.height };
}

/**
 * Read selection bounds with explicit tri-state semantics:
 * - `{ status: "bounds", bounds }`: valid non-empty selection
 * - `{ status: "none" }`: confirmed no active selection on an open target document (PS 25.0+ returns `[{}]`)
 * - `{ status: "error", message }`: closed/resized doc, error descriptor, host exception, empty/unrecognized response, or invalid bounds
 */
export async function readSelectionBounds(
  documentId?: number,
  expectedSize?: { width: number; height: number },
): Promise<SelectionReadResult> {
  const doc = findDocument(documentId);
  if (!doc) {
    return {
      status: "error",
      message: documentId ? "Target document is not open" : "No active document",
    };
  }
  if (
    expectedSize &&
    (doc.width !== expectedSize.width || doc.height !== expectedSize.height)
  ) {
    return {
      status: "error",
      message: "Target document dimensions changed",
    };
  }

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

    if (!Array.isArray(result) || result.length === 0) {
      return {
        status: "error",
        message: "Empty selection descriptor response",
      };
    }

    const descriptor = result[0] as Record<string, unknown> | null | undefined;
    if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) {
      return {
        status: "error",
        message: "Unrecognized selection descriptor response",
      };
    }

    const descriptorError = getBatchPlayDescriptorError(
      descriptor,
      "Failed to read selection bounds",
    );
    if (descriptorError) {
      return { status: "error", message: descriptorError };
    }

    if ("_obj" in descriptor && descriptor._obj !== undefined) {
      return {
        status: "error",
        message: `Unrecognized selection descriptor: ${String(descriptor._obj)}`,
      };
    }

    const selection = descriptor.selection as
      | Record<string, unknown>
      | null
      | undefined;
    if (selection === undefined || selection === null) {
      const unknownKeys = Object.keys(descriptor).filter(
        (key) => key !== "selection",
      );
      if (unknownKeys.length > 0) {
        return {
          status: "error",
          message: `Unrecognized selection descriptor keys: ${unknownKeys.join(", ")}`,
        };
      }
      return { status: "none" };
    }

    if (typeof selection !== "object" || Array.isArray(selection)) {
      return { status: "error", message: "Invalid selection bounds" };
    }

    const left = readNumericField(selection.left);
    const top = readNumericField(selection.top);
    const right = readNumericField(selection.right);
    const bottom = readNumericField(selection.bottom);

    if (
      left === null ||
      top === null ||
      right === null ||
      bottom === null ||
      right <= left ||
      bottom <= top
    ) {
      return { status: "error", message: "Invalid selection bounds" };
    }

    return {
      status: "bounds",
      bounds: {
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
      },
    };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Read the current selection bounds:
 * - returns `SelectionBounds` when a valid selection exists
 * - returns `null` ONLY when the document is confirmed to have no selection
 * - throws on read failures, error descriptors, invalid bounds, or closed document
 */
export async function getSelectionBounds(
  documentId?: number,
  expectedSize?: { width: number; height: number },
): Promise<SelectionBounds | null> {
  const read = await readSelectionBounds(documentId, expectedSize);
  if (read.status === "error") {
    throw new Error(read.message);
  }
  return read.status === "bounds" ? read.bounds : null;
}

/** Capture the current selection as a JPEG base64 data URL (history-suspended).
 *  @param maxEdge If provided, downscale the API input to this edge.
 *  @param registrationMaxEdge Independently controls the saved alignment frame. */
export async function getSelectionCapture(
  maxEdge?: number,
  registrationMaxEdge = REGISTRATION_FRAME_MAX_EDGE,
  documentId?: number,
  expectedSize?: { width: number; height: number },
): Promise<SelectionCapture> {
  console.log("getSelectionBase64 called");
  const bounds = await getSelectionBounds(documentId, expectedSize);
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
        const target: DocumentTargetSnapshot | undefined = documentId
          ? { documentId, ...expectedSize }
          : expectedSize && app.activeDocument
            ? { documentId: app.activeDocument.id, ...expectedSize }
            : undefined;
        const doc = assertDocumentMatchesSnapshot(
          findDocument(target?.documentId),
          target,
        );
        const previous = app.activeDocument;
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
          // 1. Best-effort Merge Visible (duplicate) when multiple layers exist.
          // Photoshop disables `mergeVisible` on single-layer / locked Background
          // documents (returning a localized "not currently available" error
          // descriptor), which is harmless because crop + flatten below already
          // builds the exact composite inside the suspended history scope.
          const layerCount = Array.isArray((doc as any).layers)
            ? (doc as any).layers.length
            : 2;
          if (layerCount > 1) {
            try {
              await action.batchPlay(
                [{ _obj: "mergeVisible", duplicate: true, _isCommand: true }],
                { synchronousExecution: true },
              );
            } catch (mergeErr) {
              console.warn(
                "[selection] mergeVisible skipped (flatten will composite):",
                mergeErr,
              );
            }
          }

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

          // 3. Flatten (handles transparency and composites remaining layers)
          const singleBackgroundOnly =
            Array.isArray((doc as any).layers) &&
            (doc as any).layers.length === 1 &&
            Boolean((doc as any).layers[0]?.isBackgroundLayer);
          if (!singleBackgroundOnly) {
            await doc.flatten();
          }

          // Capture registration pixels while the document is still the exact
          // cropped/resized composite that will be encoded and sent to the API.
          try {
            registrationReference = await captureCroppedRegistrationFrame(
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

          const saveRes = await action.batchPlay(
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
          if (Array.isArray(saveRes) && saveRes.length > 0) {
            assertBatchPlaySucceeded(saveRes, {
              fallbackMessage: "Failed to save selection capture",
            });
          }
        } finally {
          if (suspensionID !== null && hostControl) {
            await hostControl.resumeHistory(suspensionID, false);
          }
          if (
            previous &&
            previous.id !== doc.id &&
            app.documents.find((candidate) => candidate.id === previous.id)
          ) {
            app.activeDocument = previous;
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
