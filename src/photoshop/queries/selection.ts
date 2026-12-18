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
  resizeRegistrationFrameToMaxEdge,
  type RegistrationFrame,
} from "../../core/registration";
import { encodeJpeg } from "../../shared/utils/jpeg-encoder";
import { uint8ArrayToDataUrl } from "../../infrastructure/comfyui/png-encoder";

const STANDARD_SRGB_PROFILE = "sRGB IEC61966-2.1";
const SELECTION_MAX_PIXELS = 36_000_000;
const SELECTION_JPEG_QUALITY = 92;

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

interface RawImagingSelectionRead {
  width: number;
  height: number;
  components: number;
  data: Uint8Array | Uint16Array | Float32Array;
  sourceBounds: { left: number; top: number; right: number; bottom: number };
  level: number;
}

class DocumentIdentityError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "DocumentIdentityError";
  }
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

function computeCaptureTargetSize(
  width: number,
  height: number,
  maxEdge?: number,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));

  if (maxEdge && Math.max(safeW, safeH) > maxEdge) {
    const scale = maxEdge / Math.max(safeW, safeH);
    return {
      width: Math.max(1, Math.floor(safeW * scale)),
      height: Math.max(1, Math.floor(safeH * scale)),
    };
  }
  if (safeW * safeH > SELECTION_MAX_PIXELS) {
    const scale = Math.sqrt(SELECTION_MAX_PIXELS / (safeW * safeH));
    return {
      width: Math.max(1, Math.floor(safeW * scale)),
      height: Math.max(1, Math.floor(safeH * scale)),
    };
  }
  return { width: safeW, height: safeH };
}

function toUint8Pixels(
  raw: Uint8Array | Uint16Array | Float32Array,
): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  const out = new Uint8Array(raw.length);
  if (raw instanceof Uint16Array) {
    for (let i = 0; i < raw.length; i += 1) {
      out[i] = Math.round((raw[i] * 255) / 65535);
    }
    return out;
  }
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = Math.max(0, Math.min(255, Math.round(raw[i] * 255)));
  }
  return out;
}

function normalizeToWhiteMattedRgb(
  raw: Uint8Array | Uint16Array | Float32Array,
  width: number,
  height: number,
  components: number,
): Uint8Array {
  const bytes = toUint8Pixels(raw);
  const pixelCount = width * height;
  if (components === 3 && bytes.byteLength >= pixelCount * 3) {
    return bytes.byteLength === pixelCount * 3
      ? bytes
      : bytes.subarray(0, pixelCount * 3);
  }

  const rgb = new Uint8Array(pixelCount * 3);
  if (components === 4 && bytes.byteLength >= pixelCount * 4) {
    for (let i = 0; i < pixelCount; i += 1) {
      const src = i * 4;
      const dst = i * 3;
      const alpha = bytes[src + 3];
      if (alpha === 255) {
        rgb[dst] = bytes[src];
        rgb[dst + 1] = bytes[src + 1];
        rgb[dst + 2] = bytes[src + 2];
      } else if (alpha === 0) {
        rgb[dst] = 255;
        rgb[dst + 1] = 255;
        rgb[dst + 2] = 255;
      } else {
        const inv = 255 - alpha;
        rgb[dst] = Math.round((bytes[src] * alpha + 255 * inv) / 255);
        rgb[dst + 1] = Math.round((bytes[src + 1] * alpha + 255 * inv) / 255);
        rgb[dst + 2] = Math.round((bytes[src + 2] * alpha + 255 * inv) / 255);
      }
    }
    return rgb;
  }

  if (components === 2 && bytes.byteLength >= pixelCount * 2) {
    for (let i = 0; i < pixelCount; i += 1) {
      const gray = bytes[i * 2];
      const alpha = bytes[i * 2 + 1];
      const v =
        alpha === 255
          ? gray
          : alpha === 0
            ? 255
            : Math.round((gray * alpha + 255 * (255 - alpha)) / 255);
      const dst = i * 3;
      rgb[dst] = v;
      rgb[dst + 1] = v;
      rgb[dst + 2] = v;
    }
    return rgb;
  }

  if (components === 1 && bytes.byteLength >= pixelCount) {
    for (let i = 0; i < pixelCount; i += 1) {
      const v = bytes[i];
      const dst = i * 3;
      rgb[dst] = v;
      rgb[dst + 1] = v;
      rgb[dst + 2] = v;
    }
    return rgb;
  }

  rgb.fill(255);
  return rgb;
}

function boundsMatchExactly(
  actual: { left: number; top: number; right: number; bottom: number },
  requested: SelectionBounds,
): boolean {
  return (
    Math.abs(actual.left - requested.left) < 1e-3 &&
    Math.abs(actual.top - requested.top) < 1e-3 &&
    Math.abs(actual.right - requested.right) < 1e-3 &&
    Math.abs(actual.bottom - requested.bottom) < 1e-3
  );
}

/**
 * Restore pixels returned by `imaging.getPixels` (which Photoshop trims around
 * transparent edges and may read from a pyramid level) into an exact
 * `targetWidth x targetHeight` white-matted sRGB buffer matching `requested`.
 */
function restoreSelectionRgbToWhiteCanvas(
  read: RawImagingSelectionRead | null,
  requested: SelectionBounds,
  targetWidth: number,
  targetHeight: number,
): Uint8Array {
  const outLen = targetWidth * targetHeight * 3;
  if (!read || read.width <= 0 || read.height <= 0) {
    const blank = new Uint8Array(outLen);
    blank.fill(255);
    return blank;
  }

  const srcRgb = normalizeToWhiteMattedRgb(
    read.data,
    read.width,
    read.height,
    read.components,
  );
  const level = Math.max(0, read.level || 0);
  if (
    level === 0 &&
    read.width === targetWidth &&
    read.height === targetHeight &&
    boundsMatchExactly(read.sourceBounds, requested)
  ) {
    return srcRgb;
  }

  const out = new Uint8Array(outLen);
  out.fill(255);

  const levelScale = 2 ** level;
  const actualLeft = read.sourceBounds.left * levelScale;
  const actualTop = read.sourceBounds.top * levelScale;
  const actualRight = read.sourceBounds.right * levelScale;
  const actualBottom = read.sourceBounds.bottom * levelScale;

  const dstLeft =
    ((actualLeft - requested.left) / requested.width) * targetWidth;
  const dstTop =
    ((actualTop - requested.top) / requested.height) * targetHeight;
  const dstWidth =
    ((actualRight - actualLeft) / requested.width) * targetWidth;
  const dstHeight =
    ((actualBottom - actualTop) / requested.height) * targetHeight;
  if (dstWidth <= 0 || dstHeight <= 0) return out;

  const xStart = Math.max(0, Math.floor(dstLeft));
  const yStart = Math.max(0, Math.floor(dstTop));
  const xEnd = Math.min(targetWidth, Math.ceil(dstLeft + dstWidth));
  const yEnd = Math.min(targetHeight, Math.ceil(dstTop + dstHeight));
  const maxSrcX = read.width - 1;
  const maxSrcY = read.height - 1;

  for (let y = yStart; y < yEnd; y += 1) {
    const v = Math.max(
      0,
      Math.min(
        maxSrcY,
        ((y + 0.5 - dstTop) / dstHeight) * read.height - 0.5,
      ),
    );
    const y0 = Math.floor(v);
    const y1 = Math.min(maxSrcY, y0 + 1);
    const fy = v - y0;
    const invFy = 1 - fy;

    for (let x = xStart; x < xEnd; x += 1) {
      const u = Math.max(
        0,
        Math.min(
          maxSrcX,
          ((x + 0.5 - dstLeft) / dstWidth) * read.width - 0.5,
        ),
      );
      const x0 = Math.floor(u);
      const x1 = Math.min(maxSrcX, x0 + 1);
      const fx = u - x0;
      const invFx = 1 - fx;

      const i00 = (y0 * read.width + x0) * 3;
      const i10 = (y0 * read.width + x1) * 3;
      const i01 = (y1 * read.width + x0) * 3;
      const i11 = (y1 * read.width + x1) * 3;
      const dst = (y * targetWidth + x) * 3;

      for (let c = 0; c < 3; c += 1) {
        const top = srcRgb[i00 + c] * invFx + srcRgb[i10 + c] * fx;
        const bot = srcRgb[i01 + c] * invFx + srcRgb[i11 + c] * fx;
        out[dst + c] = Math.round(top * invFy + bot * fy);
      }
    }
  }

  return out;
}

async function captureSelectionViaImaging(
  bounds: SelectionBounds,
  maxEdge: number | undefined,
  registrationMaxEdge: number,
  documentId?: number,
  expectedSize?: { width: number; height: number },
): Promise<SelectionCapture> {
  let clampedBounds: SelectionBounds | null = null;
  let targetSize = { width: 1, height: 1 };
  let pixelRead: RawImagingSelectionRead | null = null;

  await core.executeAsModal(
    async () => {
      const target: DocumentTargetSnapshot | undefined = documentId
        ? { documentId, ...expectedSize }
        : expectedSize && app.activeDocument
          ? { documentId: app.activeDocument.id, ...expectedSize }
          : undefined;
      let doc;
      try {
        doc = assertDocumentMatchesSnapshot(
          findDocument(target?.documentId),
          target,
        );
      } catch (identityErr) {
        throw new DocumentIdentityError(identityErr);
      }

      const left = Math.max(0, Math.min(doc.width, Math.floor(bounds.left)));
      const top = Math.max(0, Math.min(doc.height, Math.floor(bounds.top)));
      const right = Math.max(left, Math.min(doc.width, Math.ceil(bounds.right)));
      const bottom = Math.max(
        top,
        Math.min(doc.height, Math.ceil(bounds.bottom)),
      );
      if (right <= left || bottom <= top) return;

      clampedBounds = {
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
      };
      targetSize = computeCaptureTargetSize(
        clampedBounds.width,
        clampedBounds.height,
        maxEdge,
      );

      // Read composite pixels directly without mutating document bounds,
      // layer stack, active tab, or history (eliminates canvas flicker/zoom jump).
      const result = await imaging.getPixels({
        documentID: doc.id,
        sourceBounds: { left, top, right, bottom },
        targetSize,
        colorSpace: "RGB",
        colorProfile: STANDARD_SRGB_PROFILE,
        componentSize: 8,
        applyAlpha: true,
      });

      const imageData = result?.imageData;
      if (!imageData) return;
      try {
        if (imageData.width <= 0 || imageData.height <= 0) return;
        const raw = await imageData.getData({ chunky: true });
        const copied =
          raw instanceof Uint8Array
            ? new Uint8Array(raw)
            : raw instanceof Uint16Array
              ? new Uint16Array(raw)
              : new Float32Array(raw);
        pixelRead = {
          width: imageData.width,
          height: imageData.height,
          components: imageData.components,
          data: copied,
          sourceBounds: result.sourceBounds ?? { left, top, right, bottom },
          level: result.level ?? 0,
        };
      } finally {
        await imageData.dispose?.();
      }
    },
    { commandName: "Get Selection Image" },
  );

  if (!clampedBounds) {
    return { base64: null, registrationReference: null };
  }

  const rgb = restoreSelectionRgbToWhiteCanvas(
    pixelRead,
    clampedBounds,
    targetSize.width,
    targetSize.height,
  );
  const registrationReference = resizeRegistrationFrameToMaxEdge(
    {
      width: targetSize.width,
      height: targetSize.height,
      data: rgb,
      components: 3,
    },
    registrationMaxEdge,
  );
  const jpegBytes = encodeJpeg(
    rgb,
    targetSize.width,
    targetSize.height,
    SELECTION_JPEG_QUALITY,
    3,
  );
  const base64 = uint8ArrayToDataUrl(jpegBytes, "image/jpeg");
  return { base64, registrationReference };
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
    colorProfile: STANDARD_SRGB_PROFILE,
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
    if (
      !descriptor ||
      typeof descriptor !== "object" ||
      Array.isArray(descriptor)
    ) {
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

/**
 * Legacy fallback for exotic document modes where `imaging.getPixels` is
 * unavailable or rejected by Photoshop (e.g. unsupported color modes).
 */
async function captureSelectionViaLegacyCrop(
  bounds: SelectionBounds,
  maxEdge: number | undefined,
  registrationMaxEdge: number,
  documentId?: number,
  expectedSize?: { width: number; height: number },
): Promise<SelectionCapture> {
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

          await doc.crop({
            left: bounds.left,
            top: bounds.top,
            right: bounds.right,
            bottom: bounds.bottom,
          } as any);

          const targetSize = computeCaptureTargetSize(
            doc.width,
            doc.height,
            maxEdge,
          );
          if (targetSize.width !== doc.width || targetSize.height !== doc.height) {
            await doc.resizeImage(targetSize.width, targetSize.height);
          }

          const singleBackgroundOnly =
            Array.isArray((doc as any).layers) &&
            (doc as any).layers.length === 1 &&
            Boolean((doc as any).layers[0]?.isBackgroundLayer);
          if (!singleBackgroundOnly) {
            await doc.flatten();
          }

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

    if (tempFile) {
      const rawData = await tempFile.read({ format: formats.binary });
      const data = rawData.binary_data || rawData;
      base64 = uint8ArrayToDataUrl(new Uint8Array(data), "image/jpeg");
    }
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

/**
 * Capture the selection (or caller-supplied bounds) as a high-quality JPEG data URL.
 * Uses the non-destructive Photoshop Imaging API as primary path so the live
 * canvas never crops, flickers, or shifts viewport zoom/pan; falls back to
 * history-suspended crop only when `imaging.getPixels` is unavailable or unsupported.
 */
export async function getSelectionCapture(
  maxEdge?: number,
  registrationMaxEdge = REGISTRATION_FRAME_MAX_EDGE,
  documentId?: number,
  expectedSize?: { width: number; height: number },
  explicitBounds?: SelectionBounds,
): Promise<SelectionCapture> {
  const bounds =
    explicitBounds ?? (await getSelectionBounds(documentId, expectedSize));
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
    return { base64: null, registrationReference: null };
  }

  if (typeof imaging?.getPixels === "function") {
    try {
      return await captureSelectionViaImaging(
        bounds,
        maxEdge,
        registrationMaxEdge,
        documentId,
        expectedSize,
      );
    } catch (error) {
      if (error instanceof DocumentIdentityError) {
        throw new Error(error.message);
      }
      console.warn(
        "[selection] Imaging API capture unavailable, falling back to legacy crop:",
        error,
      );
    }
  }

  return captureSelectionViaLegacyCrop(
    bounds,
    maxEdge,
    registrationMaxEdge,
    documentId,
    expectedSize,
  );
}

/** Capture only the encoded selection for callers that do not need alignment. */
export async function getSelectionBase64(
  maxEdge?: number,
): Promise<string | null> {
  return (await getSelectionCapture(maxEdge)).base64;
}
