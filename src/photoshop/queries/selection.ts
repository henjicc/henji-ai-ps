import { app, core, action, constants, fs, formats, imaging } from "../host";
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
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import {
  DocumentIdentityError,
  readCompositePixelsResilient,
  restoreRgbToWhiteCanvas,
  STANDARD_SRGB_PROFILE,
  type RawImagingPixelRead,
} from "./imaging-capture";

const SELECTION_MAX_PIXELS = 36_000_000;
const SELECTION_MASK_MAX_PIXELS = 4_194_304;
const SELECTION_JPEG_QUALITY = 92;

export interface SelectionBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface SelectionMask {
  width: number;
  height: number;
  bounds: SelectionBounds;
  data: Uint8Array;
}

export interface SelectionSnapshot {
  hadUserSelection: boolean;
  isPartialSelection?: boolean;
  originalSelectionBounds: SelectionBounds | null;
  selectionMask: SelectionMask | null;
}

export type SelectionReadResult =
  | { status: "bounds"; bounds: SelectionBounds }
  | { status: "none" }
  | { status: "error"; message: string };

export function isValidSelectionMask(mask: unknown): mask is SelectionMask {
  if (!mask || typeof mask !== "object") return false;
  const candidate = mask as Partial<SelectionMask>;
  if (
    !Number.isInteger(candidate.width) ||
    !Number.isInteger(candidate.height) ||
    (candidate.width ?? 0) <= 0 ||
    (candidate.height ?? 0) <= 0
  ) {
    return false;
  }
  const bounds = candidate.bounds;
  if (
    !bounds ||
    typeof bounds !== "object" ||
    !Number.isFinite(bounds.left) ||
    !Number.isFinite(bounds.top) ||
    !Number.isFinite(bounds.right) ||
    !Number.isFinite(bounds.bottom) ||
    !Number.isFinite(bounds.width) ||
    !Number.isFinite(bounds.height) ||
    bounds.width <= 0 ||
    bounds.height <= 0 ||
    bounds.right <= bounds.left ||
    bounds.bottom <= bounds.top
  ) {
    return false;
  }
  if (
    !(candidate.data instanceof Uint8Array) ||
    candidate.data.length !== candidate.width! * candidate.height!
  ) {
    return false;
  }
  for (let i = 0; i < candidate.data.length; i++) {
    if (candidate.data[i] > 0) return true;
  }
  return false;
}

function extractSelectionGrayscaleChannel(
  raw: Uint8Array | Uint16Array | Float32Array,
  pixelCount: number,
  components: number,
): Uint8Array {
  const step = Math.max(1, components);
  const out = new Uint8Array(pixelCount);
  if (raw instanceof Uint8Array) {
    if (step === 1 && raw.length >= pixelCount) {
      out.set(raw.subarray(0, pixelCount));
      return out;
    }
    for (let i = 0; i < pixelCount; i++) {
      out[i] = raw[i * step] ?? 0;
    }
    return out;
  }
  if (raw instanceof Uint16Array) {
    for (let i = 0; i < pixelCount; i++) {
      out[i] = Math.round(((raw[i * step] ?? 0) * 255) / 65535);
    }
    return out;
  }
  for (let i = 0; i < pixelCount; i++) {
    const v = raw[i * step] ?? 0;
    out[i] = Math.max(0, Math.min(255, Math.round(v * 255)));
  }
  return out;
}

/**
 * Convert a captured 8-bit grayscale mask into an independent `SelectionMask`,
 * returning `null` when it represents a pure opaque rectangle covering
 * `requestedBounds` (so callers avoid storing redundant mask bytes).
 */
export function selectionMaskFromGrayscaleMask(
  source: {
    width: number;
    height: number;
    bounds: { left: number; top: number; width: number; height: number };
    data: Uint8Array;
  },
  requestedBounds?: SelectionBounds,
): SelectionMask | null {
  if (
    !Number.isInteger(source.width) ||
    !Number.isInteger(source.height) ||
    source.width <= 0 ||
    source.height <= 0 ||
    !(source.data instanceof Uint8Array) ||
    source.data.length !== source.width * source.height
  ) {
    return null;
  }

  let allOpaque = true;
  let hasNonZero = false;
  for (let i = 0; i < source.data.length; i++) {
    const v = source.data[i];
    if (v !== 255) allOpaque = false;
    if (v > 0) hasNonZero = true;
    if (!allOpaque && hasNonZero) break;
  }
  if (!hasNonZero) return null;

  const left = source.bounds.left;
  const top = source.bounds.top;
  const width = source.bounds.width;
  const height = source.bounds.height;
  const right = left + width;
  const bottom = top + height;
  if (width <= 0 || height <= 0) return null;

  const coversRequested =
    !requestedBounds ||
    (left <= requestedBounds.left &&
      top <= requestedBounds.top &&
      right >= requestedBounds.right &&
      bottom >= requestedBounds.bottom);
  if (allOpaque && coversRequested) {
    return null;
  }

  return {
    width: source.width,
    height: source.height,
    bounds: { left, top, right, bottom, width, height },
    data: new Uint8Array(source.data),
  };
}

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

async function captureSelectionViaImaging(
  bounds: SelectionBounds,
  maxEdge: number | undefined,
  registrationMaxEdge: number,
  documentId?: number,
  expectedSize?: { width: number; height: number },
): Promise<SelectionCapture> {
  let clampedBounds: SelectionBounds | null = null;
  let targetSize = { width: 1, height: 1 };
  let pixelRead: RawImagingPixelRead | null = null;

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
      pixelRead = await readCompositePixelsResilient(
        doc.id,
        clampedBounds,
        targetSize,
        { applyAlpha: true, diagnosticTarget: "selection" },
      );
    },
    { commandName: "Get Selection Image" },
  );

  if (!clampedBounds) {
    return { base64: null, registrationReference: null };
  }

  const rgb = restoreRgbToWhiteCanvas(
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
  const fullBounds: SelectionBounds = {
    left: 0,
    top: 0,
    right: doc.width,
    bottom: doc.height,
    width: doc.width,
    height: doc.height,
  };
  const scale = Math.min(1, maxEdge / Math.max(doc.width, doc.height));
  const targetSize = {
    width: Math.max(32, Math.round(doc.width * scale)),
    height: Math.max(32, Math.round(doc.height * scale)),
  };
  const read = await readCompositePixelsResilient(
    doc.id,
    fullBounds,
    targetSize,
    { applyAlpha: true },
  );
  if (!read) return null;
  return resizeRegistrationFrameToMaxEdge(
    {
      width: read.width,
      height: read.height,
      data: read.data,
      components: read.components,
    },
    maxEdge,
  );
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

          // Standardize legacy fallback export to 8-bit sRGB (rolled back by suspendHistory)
          // so wide-gamut / CMYK documents match the Imaging API primary path.
          try {
            if (typeof (doc as any).changeMode === "function" && constants?.ChangeMode?.RGB !== undefined) {
              await (doc as any).changeMode(constants.ChangeMode.RGB);
            }
            if (constants?.BitsPerChannelType?.EIGHT !== undefined && "bitsPerChannel" in (doc as any)) {
              (doc as any).bitsPerChannel = constants.BitsPerChannelType.EIGHT;
            }
            if (
              typeof (doc as any).convertProfile === "function" &&
              constants?.Intent?.RELATIVECOLORIMETRIC !== undefined
            ) {
              await (doc as any).convertProfile(
                STANDARD_SRGB_PROFILE,
                constants.Intent.RELATIVECOLORIMETRIC,
                true,
                true,
              );
            }
          } catch (profileErr) {
            console.warn(
              "[selection] Legacy sRGB conversion skipped:",
              profileErr,
            );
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
      recordDiagnostic("capture", "selection_imaging_fallback", { error });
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

/**
 * Capture an 8-bit grayscale snapshot of the active selection BEFORE any
 * ratio-snapping modifies it. Pure rectangular selections (all pixels === 255
 * across the requested bounds) return `null` so no redundant mask bytes are kept.
 */
export async function captureSelectionMaskSnapshot(
  bounds: SelectionBounds,
  documentId?: number,
  expectedSize?: { width: number; height: number },
): Promise<SelectionMask | null> {
  if (typeof imaging?.getSelection !== "function") return null;

  let captured: SelectionMask | null = null;
  await core.executeAsModal(
    async () => {
      const target: DocumentTargetSnapshot | undefined = documentId
        ? { documentId, ...expectedSize }
        : expectedSize && app.activeDocument
          ? { documentId: app.activeDocument.id, ...expectedSize }
          : undefined;
      const doc = assertDocumentMatchesSnapshot(
        findDocument(target?.documentId),
        target,
      );

      const left = Math.max(0, Math.min(doc.width, Math.floor(bounds.left)));
      const top = Math.max(0, Math.min(doc.height, Math.floor(bounds.top)));
      const right = Math.max(left, Math.min(doc.width, Math.ceil(bounds.right)));
      const bottom = Math.max(
        top,
        Math.min(doc.height, Math.ceil(bounds.bottom)),
      );
      if (right <= left || bottom <= top) return;

      const clampedBounds: SelectionBounds = {
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
      };
      const pixelArea = clampedBounds.width * clampedBounds.height;
      const targetSize =
        pixelArea > SELECTION_MASK_MAX_PIXELS
          ? (() => {
              const scale = Math.sqrt(SELECTION_MASK_MAX_PIXELS / pixelArea);
              return {
                width: Math.max(1, Math.floor(clampedBounds.width * scale)),
                height: Math.max(1, Math.floor(clampedBounds.height * scale)),
              };
            })()
          : undefined;

      const selectionResult = await imaging.getSelection({
        documentID: doc.id,
        sourceBounds: { left, top, right, bottom },
        ...(targetSize ? { targetSize } : {}),
      });

      try {
        const imageData = selectionResult?.imageData;
        if (!imageData || imageData.width <= 0 || imageData.height <= 0) {
          return;
        }
        const raw = await imageData.getData({ chunky: true, fullRange: true });
        const pixelCount = imageData.width * imageData.height;
        const data = extractSelectionGrayscaleChannel(
          raw,
          pixelCount,
          imageData.components ?? 1,
        );
        const sb = selectionResult.sourceBounds;
        const sbLeft = Math.max(0, Math.floor(sb?.left ?? left));
        const sbTop = Math.max(0, Math.floor(sb?.top ?? top));
        const sbRight = Math.min(doc.width, Math.ceil(sb?.right ?? right));
        const sbBottom = Math.min(doc.height, Math.ceil(sb?.bottom ?? bottom));
        if (sbRight <= sbLeft || sbBottom <= sbTop) return;

        captured = selectionMaskFromGrayscaleMask(
          {
            width: imageData.width,
            height: imageData.height,
            bounds: {
              left: sbLeft,
              top: sbTop,
              width: sbRight - sbLeft,
              height: sbBottom - sbTop,
            },
            data,
          },
          clampedBounds,
        );
      } finally {
        await selectionResult?.imageData?.dispose?.();
      }
    },
    { commandName: "Capture Selection Mask" },
  );

  return captured;
}

/** Capture only the encoded selection for callers that do not need alignment. */
export async function getSelectionBase64(
  maxEdge?: number,
): Promise<string | null> {
  return (await getSelectionCapture(maxEdge)).base64;
}
