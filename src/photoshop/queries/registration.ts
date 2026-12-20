import { app, imaging } from "../host";
import {
  REGISTRATION_FRAME_MAX_EDGE,
  restoreTrimmedFrame,
  type RegistrationFrame,
  type TrimmedPixelFrame,
} from "../../core/registration";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import {
  normalizePixelBufferToUint8,
  STANDARD_SRGB_PROFILE,
} from "./imaging-capture";
import type { SelectionBounds } from "./selection";
import { runInModal } from "../modal";

const PLACED_FRAME_SETTLE_MS = 120;
const PLACED_FRAME_MAX_BACKOFF_MS = 480;
const PLACED_FRAME_MAX_ATTEMPTS = 6;

export interface StableRegistrationFrame {
  frame: RegistrationFrame;
  attempts: number;
  stable: boolean;
  sampledDifference: number;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampBoundsToDocument(
  documentId: number,
  bounds: SelectionBounds,
): SelectionBounds | null {
  const doc =
    app?.documents?.find((candidate) => candidate.id === documentId) ??
    (app?.activeDocument?.id === documentId ? app.activeDocument : null);
  if (
    !doc ||
    typeof doc.width !== "number" ||
    typeof doc.height !== "number" ||
    doc.width <= 0 ||
    doc.height <= 0
  ) {
    return bounds;
  }
  const left = Math.max(0, Math.min(doc.width, Math.floor(bounds.left)));
  const top = Math.max(0, Math.min(doc.height, Math.floor(bounds.top)));
  const right = Math.max(left, Math.min(doc.width, Math.ceil(bounds.right)));
  const bottom = Math.max(top, Math.min(doc.height, Math.ceil(bounds.bottom)));
  if (right <= left || bottom <= top) return null;
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}

/** Mean absolute difference from a deterministic sparse sample. Comparing
 * consecutive reads detects Photoshop smart-object render/cache settling. */
function sampledFrameDifference(
  first: RegistrationFrame,
  second: RegistrationFrame,
): number {
  if (
    first.width !== second.width ||
    first.height !== second.height ||
    first.components !== second.components
  ) {
    return Infinity;
  }
  const samples = Math.min(4096, first.width * first.height);
  const pixelStep = Math.max(
    1,
    Math.floor((first.width * first.height) / samples),
  );
  let total = 0;
  let count = 0;
  for (let pixel = 0; pixel < first.width * first.height; pixel += pixelStep) {
    const firstValid = first.validMask?.[pixel] ?? 255;
    const secondValid = second.validMask?.[pixel] ?? 255;
    total += Math.abs(firstValid - secondValid);
    count++;
    if (!firstValid || !secondValid) continue;
    const offset = pixel * first.components;
    const components = Math.min(3, first.components);
    for (let component = 0; component < components; component++) {
      total += Math.abs(
        first.data[offset + component] - second.data[offset + component],
      );
      count++;
    }
  }
  return count ? total / count : Infinity;
}

export function supportsRegistrationPixels(): boolean {
  return typeof imaging?.getPixels === "function";
}

function targetSize(bounds: SelectionBounds, maxEdge: number) {
  const scale = Math.min(1, maxEdge / Math.max(bounds.width, bounds.height));
  return {
    width: Math.max(32, Math.round(bounds.width * scale)),
    height: Math.max(32, Math.round(bounds.height * scale)),
  };
}

type RegistrationPixelReadOptions = Omit<
  Parameters<typeof imaging.getPixels>[0],
  "sourceBounds"
> & {
  sourceBounds: { left: number; top: number; right: number; bottom: number };
};

async function readPixels(
  options: RegistrationPixelReadOptions,
): Promise<TrimmedPixelFrame | null> {
  if (!supportsRegistrationPixels()) return null;
  const result = await imaging.getPixels({
    ...options,
    colorSpace: "RGB",
    colorProfile: STANDARD_SRGB_PROFILE,
    componentSize: 8,
    applyAlpha: false,
  });
  try {
    if (
      !result?.imageData ||
      result.imageData.width <= 0 ||
      result.imageData.height <= 0
    ) {
      recordDiagnostic("capture", "read_pixels_empty", {
        width: result?.imageData?.width ?? 0,
        height: result?.imageData?.height ?? 0,
      });
      return null;
    }
    const raw = await result.imageData.getData({ chunky: true });
    const normalized = normalizePixelBufferToUint8(raw);
    if (!normalized) {
      recordDiagnostic("capture", "read_pixels_unsupported_buffer", {
        rawType: Object.prototype.toString.call(raw),
      });
      return null;
    }
    if (normalized.sourceType !== "Uint8Array") {
      recordDiagnostic("capture", "read_pixels_normalized", {
        sourceType: normalized.sourceType,
        components: result.imageData.components,
        size: `${result.imageData.width}x${result.imageData.height}`,
      });
    }
    return {
      frame: {
        width: result.imageData.width,
        height: result.imageData.height,
        data: normalized.data,
        components: result.imageData.components,
      },
      sourceBounds: result.sourceBounds ?? options.sourceBounds,
      level: result.level ?? 0,
    };
  } finally {
    await result?.imageData?.dispose?.();
  }
}

/** Capture the pre-generation composite inside the final selection bounds. */
export async function captureRegistrationReference(
  documentId: number,
  bounds: SelectionBounds,
  maxEdge = REGISTRATION_FRAME_MAX_EDGE,
): Promise<RegistrationFrame | null> {
  try {
    const clamped = clampBoundsToDocument(documentId, bounds);
    if (!clamped) {
      recordDiagnostic("capture", "bounds_out_of_doc", {
        target: "reference",
        bounds: `${bounds.left},${bounds.top},${bounds.width}x${bounds.height}`,
      });
      return null;
    }
    const size = targetSize(clamped, maxEdge);
    const read = await runInModal("Capture Registration Reference", () =>
      readPixels({
        documentID: documentId,
        sourceBounds: {
          left: clamped.left,
          top: clamped.top,
          right: clamped.right,
          bottom: clamped.bottom,
        },
        targetSize: size,
      }),
    );
    return read
      ? restoreTrimmedFrame(read, clamped, size.width, size.height)
      : null;
  } catch (error) {
    recordDiagnostic("capture", "read_pixels_error", {
      target: "reference",
      error,
    });
    console.warn("[Registration] Reference capture unavailable:", error);
    return null;
  }
}

export async function captureActiveRegistrationReference(
  bounds: SelectionBounds,
  maxEdge = REGISTRATION_FRAME_MAX_EDGE,
  targetDocumentId?: number,
): Promise<RegistrationFrame | null> {
  const documentId = targetDocumentId ?? app.activeDocument?.id;
  if (!documentId) return null;
  return captureRegistrationReference(documentId, bounds, maxEdge);
}

/** Read a placed layer over the same document-space rectangle and resolution. */
export async function capturePlacedLayerFrame(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  width: number,
  height: number,
): Promise<RegistrationFrame | null> {
  return captureLayerFrameInBounds(documentId, layerId, bounds, width, height);
}

/** Capture a freshly placed smart object only after consecutive Imaging API
 * reads agree. Place/transform batchPlay may finish before its render cache is
 * ready; the registration lab naturally avoids this race because it runs later. */
export async function captureStablePlacedLayerFrame(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  width: number,
  height: number,
): Promise<StableRegistrationFrame | null> {
  const startedAt = Date.now();
  let previous: RegistrationFrame | null = null;
  let difference = Infinity;
  let nullCount = 0;

  for (let attempt = 1; attempt <= PLACED_FRAME_MAX_ATTEMPTS; attempt++) {
    const delayMs =
      attempt === 1
        ? PLACED_FRAME_SETTLE_MS
        : Math.min(
            PLACED_FRAME_MAX_BACKOFF_MS,
            PLACED_FRAME_SETTLE_MS * (attempt - 1),
          );
    await wait(delayMs);
    const current = await capturePlacedLayerFrame(
      documentId,
      layerId,
      bounds,
      width,
      height,
    );
    if (!current) {
      nullCount += 1;
      continue;
    }
    if (!previous) {
      previous = current;
      continue;
    }
    difference = sampledFrameDifference(previous, current);
    if (difference <= 0.35) {
      recordDiagnostic("capture", "placed_frame", {
        attempts: attempt,
        stable: true,
        diff: Number(difference.toFixed(3)),
        returnedSize: `${current.width}x${current.height}`,
        ...(nullCount > 0 ? { nullCount } : {}),
        ms: Date.now() - startedAt,
      });
      return {
        frame: current,
        attempts: attempt,
        stable: true,
        sampledDifference: difference,
      };
    }
    previous = current;
  }

  if (!previous) {
    recordDiagnostic("capture", "placed_frame", {
      attempts: PLACED_FRAME_MAX_ATTEMPTS,
      stable: false,
      returnedSize: null,
      nullCount,
      ms: Date.now() - startedAt,
    });
    return null;
  }

  recordDiagnostic("capture", "placed_frame", {
    attempts: PLACED_FRAME_MAX_ATTEMPTS,
    stable: false,
    diff: Number.isFinite(difference) ? Number(difference.toFixed(3)) : null,
    returnedSize: `${previous.width}x${previous.height}`,
    ...(nullCount > 0 ? { nullCount } : {}),
    ms: Date.now() - startedAt,
  });
  return {
    frame: previous,
    attempts: PLACED_FRAME_MAX_ATTEMPTS,
    stable: false,
    sampledDifference: difference,
  };
}

/** Read any layer into a fixed document-space frame. Photoshop trims empty
 * pixels from Imaging API results; this restores their position with padding. */
export async function captureLayerFrameInBounds(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  width: number,
  height: number,
): Promise<RegistrationFrame | null> {
  try {
    const clamped = clampBoundsToDocument(documentId, bounds);
    if (!clamped) {
      recordDiagnostic("capture", "bounds_out_of_doc", {
        target: "layer",
        bounds: `${bounds.left},${bounds.top},${bounds.width}x${bounds.height}`,
      });
      return null;
    }
    const read = await runInModal("Capture Registration Layer", () =>
      readPixels({
        documentID: documentId,
        layerID: layerId,
        sourceBounds: {
          left: clamped.left,
          top: clamped.top,
          right: clamped.right,
          bottom: clamped.bottom,
        },
        targetSize: { width, height },
      }),
    );
    if (!read) return null;
    return restoreTrimmedFrame(read, clamped, width, height);
  } catch (error) {
    recordDiagnostic("capture", "read_pixels_error", {
      target: "layer",
      error,
    });
    console.warn("[Registration] Placed layer capture unavailable:", error);
    return null;
  }
}

export async function captureLayerFrameAtMaxEdge(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  maxEdge = REGISTRATION_FRAME_MAX_EDGE,
): Promise<RegistrationFrame | null> {
  const size = targetSize(bounds, maxEdge);
  return captureLayerFrameInBounds(
    documentId,
    layerId,
    bounds,
    size.width,
    size.height,
  );
}
