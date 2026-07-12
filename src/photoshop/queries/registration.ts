import { app, imaging } from "../host";
import {
  restoreTrimmedFrame,
  type RegistrationFrame,
  type TrimmedPixelFrame,
} from "../../core/registration";
import type { SelectionBounds } from "./selection";
import { runInModal } from "../modal";

const DEFAULT_MAX_EDGE = 640;
const PLACED_FRAME_SETTLE_MS = 120;
const PLACED_FRAME_MAX_ATTEMPTS = 4;

export interface StableRegistrationFrame {
  frame: RegistrationFrame;
  attempts: number;
  stable: boolean;
  sampledDifference: number;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function readPixels(
  options: Parameters<typeof imaging.getPixels>[0],
): Promise<TrimmedPixelFrame | null> {
  if (!supportsRegistrationPixels()) return null;
  console.log("[Registration] Pixel read request", {
    documentId: options.documentID,
    layerId: options.layerID ?? "composite",
    sourceBounds: options.sourceBounds,
    targetSize: options.targetSize,
  });
  const result = await imaging.getPixels({
    ...options,
    colorSpace: "RGB",
    colorProfile: "sRGB IEC61966-2.1",
    componentSize: 8,
    applyAlpha: true,
  });
  try {
    const raw = await result.imageData.getData({ chunky: true });
    if (!(raw instanceof Uint8Array)) return null;
    console.log("[Registration] Pixel read complete", {
      documentId: options.documentID,
      layerId: options.layerID ?? "composite",
      returnedSize: {
        width: result.imageData.width,
        height: result.imageData.height,
        components: result.imageData.components,
      },
      sourceBounds: result.sourceBounds,
      pyramidLevel: result.level,
    });
    return {
      frame: {
        width: result.imageData.width,
        height: result.imageData.height,
        data: new Uint8Array(raw),
        components: result.imageData.components,
      },
      sourceBounds: result.sourceBounds,
      level: result.level,
    };
  } finally {
    await result.imageData.dispose();
  }
}

/** Capture the pre-generation composite inside the final selection bounds. */
export async function captureRegistrationReference(
  documentId: number,
  bounds: SelectionBounds,
  maxEdge = DEFAULT_MAX_EDGE,
): Promise<RegistrationFrame | null> {
  try {
    const size = targetSize(bounds, maxEdge);
    const read = await runInModal("Capture Registration Reference", () =>
      readPixels({
        documentID: documentId,
        sourceBounds: {
          left: bounds.left,
          top: bounds.top,
          right: bounds.right,
          bottom: bounds.bottom,
        },
        targetSize: size,
      }),
    );
    return read
      ? restoreTrimmedFrame(read, bounds, size.width, size.height)
      : null;
  } catch (error) {
    console.warn("[Registration] Reference capture unavailable:", error);
    return null;
  }
}

export async function captureActiveRegistrationReference(
  bounds: SelectionBounds,
  maxEdge = DEFAULT_MAX_EDGE,
): Promise<RegistrationFrame | null> {
  const documentId = app.activeDocument?.id;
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
  await wait(PLACED_FRAME_SETTLE_MS);
  let previous = await capturePlacedLayerFrame(
    documentId,
    layerId,
    bounds,
    width,
    height,
  );
  if (!previous) return null;
  let difference = Infinity;
  for (let attempt = 2; attempt <= PLACED_FRAME_MAX_ATTEMPTS; attempt++) {
    await wait(PLACED_FRAME_SETTLE_MS * (attempt - 1));
    const current = await capturePlacedLayerFrame(
      documentId,
      layerId,
      bounds,
      width,
      height,
    );
    if (!current) continue;
    difference = sampledFrameDifference(previous, current);
    if (difference <= 0.35) {
      return {
        frame: current,
        attempts: attempt,
        stable: true,
        sampledDifference: difference,
      };
    }
    previous = current;
  }
  return {
    frame: previous,
    attempts: PLACED_FRAME_MAX_ATTEMPTS,
    stable: false,
    sampledDifference: difference,
  };
}

/** Read a newly placed layer in its native document bounds. Unlike the main
 * selection bounds, this avoids sampling a 1024px result after it has first
 * been enlarged to a multi-thousand-pixel selection. */
export async function captureStablePlacedLayerAtNativeSize(
  documentId: number,
  layerId: number,
  width: number,
  height: number,
): Promise<StableRegistrationFrame | null> {
  const doc = app.documents.find((candidate) => candidate.id === documentId);
  const layer = doc?.layers.find((candidate) => candidate.id === layerId);
  if (!layer) return null;
  const nativeBounds = layer.boundsNoEffects;
  const left = Number(nativeBounds.left);
  const top = Number(nativeBounds.top);
  const right = Number(nativeBounds.right);
  const bottom = Number(nativeBounds.bottom);
  if (
    ![left, top, right, bottom].every(Number.isFinite) ||
    right - left < 16 ||
    bottom - top < 16
  ) {
    return null;
  }
  return captureStablePlacedLayerFrame(
    documentId,
    layerId,
    {
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top,
    },
    width,
    height,
  );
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
    const read = await runInModal("Capture Registration Layer", () =>
      readPixels({
        documentID: documentId,
        layerID: layerId,
        sourceBounds: {
          left: bounds.left,
          top: bounds.top,
          right: bounds.right,
          bottom: bounds.bottom,
        },
        targetSize: { width, height },
      }),
    );
    if (!read) return null;
    return restoreTrimmedFrame(read, bounds, width, height);
  } catch (error) {
    console.warn("[Registration] Placed layer capture unavailable:", error);
    return null;
  }
}

export async function captureLayerFrameAtMaxEdge(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  maxEdge = DEFAULT_MAX_EDGE,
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
