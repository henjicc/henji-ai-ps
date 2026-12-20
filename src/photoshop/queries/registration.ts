import { app, imaging } from "../host";
import {
  REGISTRATION_FRAME_MAX_EDGE,
  restoreTrimmedFrame,
  type RegistrationFrame,
  type TrimmedPixelFrame,
} from "../../core/registration";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import {
  readCompositePixelsResilient,
  readLayerPixelsResilient,
  type NormalizedImagingPixelRead,
} from "./imaging-capture";
import type { SelectionBounds } from "./selection";
import { runInModal } from "../modal";

const PLACED_FRAME_SETTLE_MS = 120;
const PLACED_FRAME_MAX_BACKOFF_MS = 480;
const PLACED_FRAME_MAX_ATTEMPTS = 6;
const PLACED_FRAME_MAX_ERROR_ATTEMPTS = 2;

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

function toTrimmedPixelFrame(read: NormalizedImagingPixelRead): TrimmedPixelFrame {
  return {
    frame: {
      width: read.width,
      height: read.height,
      data: read.data,
      components: read.components,
    },
    sourceBounds: read.sourceBounds,
    level: read.level,
  };
}

/** Capture the pre-generation composite inside the final selection bounds. */
export async function captureRegistrationReference(
  documentId: number,
  bounds: SelectionBounds,
  maxEdge = REGISTRATION_FRAME_MAX_EDGE,
): Promise<RegistrationFrame | null> {
  try {
    if (!supportsRegistrationPixels()) return null;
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
      readCompositePixelsResilient(documentId, clamped, size, {
        applyAlpha: false,
        diagnosticTarget: "reference",
      }),
    );
    return read
      ? restoreTrimmedFrame(
          toTrimmedPixelFrame(read),
          clamped,
          size.width,
          size.height,
        )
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

type LayerFrameCaptureOutcome =
  | { status: "ok"; frame: RegistrationFrame }
  | { status: "empty" }
  | { status: "error"; error: unknown };

async function captureLayerFrameInBoundsDetailed(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  width: number,
  height: number,
): Promise<LayerFrameCaptureOutcome> {
  try {
    if (!supportsRegistrationPixels()) return { status: "empty" };
    const clamped = clampBoundsToDocument(documentId, bounds);
    if (!clamped) {
      recordDiagnostic("capture", "bounds_out_of_doc", {
        target: "layer",
        bounds: `${bounds.left},${bounds.top},${bounds.width}x${bounds.height}`,
      });
      return { status: "empty" };
    }
    const read = await runInModal(
      "Capture Registration Layer",
      (executionContext) =>
        readLayerPixelsResilient(
          documentId,
          layerId,
          clamped,
          { width, height },
          { applyAlpha: false, executionContext },
        ),
    );
    if (!read) return { status: "empty" };
    return {
      status: "ok",
      frame: restoreTrimmedFrame(
        toTrimmedPixelFrame(read),
        clamped,
        width,
        height,
      ),
    };
  } catch (error) {
    recordDiagnostic("capture", "read_pixels_error", {
      target: "layer",
      error,
    });
    console.warn("[Registration] Placed layer capture unavailable:", error);
    return { status: "error", error };
  }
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
  let errorCount = 0;
  let consecutiveErrors = 0;
  let attemptsRun = 0;
  let fastStopped = false;

  for (let attempt = 1; attempt <= PLACED_FRAME_MAX_ATTEMPTS; attempt++) {
    attemptsRun = attempt;
    const delayMs =
      attempt === 1
        ? PLACED_FRAME_SETTLE_MS
        : Math.min(
            PLACED_FRAME_MAX_BACKOFF_MS,
            PLACED_FRAME_SETTLE_MS * (attempt - 1),
          );
    await wait(delayMs);
    const outcome = await captureLayerFrameInBoundsDetailed(
      documentId,
      layerId,
      bounds,
      width,
      height,
    );
    if (outcome.status === "error") {
      errorCount += 1;
      consecutiveErrors += 1;
      nullCount += 1;
      // Stop quickly when every fallback tier rejects with a deterministic API
      // error instead of burning all 6 backoff attempts (~1.8s).
      if (consecutiveErrors >= PLACED_FRAME_MAX_ERROR_ATTEMPTS) {
        fastStopped = true;
        break;
      }
      continue;
    }
    consecutiveErrors = 0;
    if (outcome.status === "empty") {
      nullCount += 1;
      continue;
    }
    const current = outcome.frame;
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
        ...(errorCount > 0 ? { errorCount } : {}),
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
      attempts: attemptsRun,
      stable: false,
      returnedSize: null,
      nullCount,
      ...(errorCount > 0 ? { errorCount } : {}),
      ...(fastStopped ? { fastStopped: true } : {}),
      ms: Date.now() - startedAt,
    });
    return null;
  }

  recordDiagnostic("capture", "placed_frame", {
    attempts: attemptsRun,
    stable: false,
    diff: Number.isFinite(difference) ? Number(difference.toFixed(3)) : null,
    returnedSize: `${previous.width}x${previous.height}`,
    ...(nullCount > 0 ? { nullCount } : {}),
    ...(errorCount > 0 ? { errorCount } : {}),
    ...(fastStopped ? { fastStopped: true } : {}),
    ms: Date.now() - startedAt,
  });
  return {
    frame: previous,
    attempts: attemptsRun,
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
  const outcome = await captureLayerFrameInBoundsDetailed(
    documentId,
    layerId,
    bounds,
    width,
    height,
  );
  return outcome.status === "ok" ? outcome.frame : null;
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
