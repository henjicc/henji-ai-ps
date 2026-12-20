import { app, action, constants, imaging } from "../host";
import { runInModal } from "../modal";
import { readSelectionBounds, type SelectionBounds } from "./selection";
import {
  clampBoundsToDocumentPixels,
  resolveScopeBoundsForSelection,
} from "./artboards";
import {
  assertDocumentMatchesSnapshot,
  type DocumentTargetSnapshot,
} from "./document-identity";
import {
  REGISTRATION_FRAME_MAX_EDGE,
  resizeRegistrationFrameToMaxEdge,
  type RegistrationFrame,
} from "../../core/registration";
import {
  readCompositePixelsResilient,
  readLayerPixelsResilient,
  readSelectionPixelsResilient,
  restorePixelsToTransparentCanvas,
  STANDARD_SRGB_PROFILE,
  type NormalizedImagingPixelRead,
} from "./imaging-capture";
import {
  computeExpandedRegion,
  type EraseRevealMask,
  type Rect,
} from "../../tools/erase/geometry";
import { clampToMaxPixels } from "../../shared/utils/size";
import type {
  ComfyCropStitchConfig,
  ComfyRawBlobFormat,
  CropStitchPlan,
} from "../../core/types/comfyui";

export { STANDARD_SRGB_PROFILE };
const MAX_SELECTION_MASK_PIXELS = 4_194_304;
const DEFAULT_SIZE_MULTIPLE = 16;

export interface CapturedPixelBuffer {
  width: number;
  height: number;
  channels: 1 | 3 | 4;
  format: ComfyRawBlobFormat;
  data: Uint8Array;
}

export interface DocumentLayerSummary {
  id: number;
  name: string;
  kind: string;
  visible: boolean;
  isGroup: boolean;
  hasUserMask: boolean;
  depth: number;
}

export interface ComfySizeConstraint {
  multipleOf?: number;
  minSide?: number;
  maxSide?: number;
  minMegapixels?: number;
  megapixels?: number;
  /** When set (explicit K-tier), scales aspect-preserving up or down to target megapixels. */
  targetMegapixels?: number;
}

export interface CaptureComfyCanvasOptions {
  documentId?: number;
  expectedSize?: { width: number; height: number };
  cropStitch?: ComfyCropStitchConfig;
  sizeConstraint?: ComfySizeConstraint;
  captureMask?: boolean;
  captureRegistration?: boolean;
  registrationMaxEdge?: number;
  featherRadius?: number;
  /** Active artboard bounds when capturing on an artboard document without explicit selection. */
  scopeBounds?: SelectionBounds;
}

export interface ComfyCanvasCaptureResult {
  image: CapturedPixelBuffer;
  mask?: CapturedPixelBuffer;
  registrationReference: RegistrationFrame | null;
  cropPlan: CropStitchPlan;
}

export interface CaptureComfyLayerOptions {
  documentId?: number;
  layerId: number;
  cropBounds: SelectionBounds;
  targetSize: { width: number; height: number };
}

interface LayerNodeLike {
  id: number;
  name?: string;
  kind?: unknown;
  visible?: boolean;
  hasUserMask?: boolean;
  layers?: ArrayLike<LayerNodeLike> | null;
}

/**
 * Normalize Photoshop color profile names by stripping the 32-bit Linear suffix
 * (`(Linear RGB Profile)`) that Photoshop appends on 32bpc documents.
 */
export function normalizePhotoshopColorProfile(
  profile?: string | null,
): string {
  if (!profile) return STANDARD_SRGB_PROFILE;
  const cleaned = profile
    .replace(/\s*\(Linear RGB Profile\)\s*/gi, " ")
    .trim();
  return cleaned || STANDARD_SRGB_PROFILE;
}

function findDocument(documentId?: number) {
  return documentId != null
    ? (app.documents?.find((candidate) => candidate.id === documentId) ?? null)
    : (app.activeDocument ?? null);
}

function toLayerArray(
  collection: ArrayLike<LayerNodeLike> | null | undefined,
): LayerNodeLike[] {
  if (!collection || typeof collection.length !== "number") return [];
  const items: LayerNodeLike[] = [];
  for (let i = 0; i < collection.length; i++) {
    const item = collection[i];
    if (item) items.push(item);
  }
  return items;
}

function isGroupLayer(layer: LayerNodeLike): boolean {
  const groupKind = constants?.LayerKind?.GROUP ?? "group";
  if (String(layer.kind ?? "") === String(groupKind) || layer.kind === "group") {
    return true;
  }
  return layer.layers != null && typeof layer.layers.length === "number";
}

/**
 * Walk `doc.layers` recursively in top-to-bottom stack order without modal locking.
 * Returns an empty array when no target document is open.
 */
export async function listDocumentLayers(
  documentId?: number,
): Promise<DocumentLayerSummary[]> {
  const doc = findDocument(documentId);
  if (!doc) return [];

  const summaries: DocumentLayerSummary[] = [];
  const pendingMaskCheckIndices: number[] = [];

  const walk = (
    layers: ArrayLike<LayerNodeLike> | null | undefined,
    depth: number,
  ) => {
    for (const layer of toLayerArray(layers)) {
      if (typeof layer.id !== "number") continue;
      const group = isGroupLayer(layer);
      const hasKnownMask = typeof layer.hasUserMask === "boolean";
      const entryIndex = summaries.length;
      summaries.push({
        id: layer.id,
        name: typeof layer.name === "string" ? layer.name : "",
        kind: layer.kind != null ? String(layer.kind) : group ? "group" : "pixel",
        visible: Boolean(layer.visible),
        isGroup: group,
        hasUserMask: hasKnownMask ? Boolean(layer.hasUserMask) : false,
        depth,
      });
      if (!hasKnownMask) {
        pendingMaskCheckIndices.push(entryIndex);
      }
      if (group) {
        walk(layer.layers, depth + 1);
      }
    }
  };

  try {
    walk(doc.layers as unknown as ArrayLike<LayerNodeLike>, 0);
  } catch {
    return [];
  }

  if (
    pendingMaskCheckIndices.length > 0 &&
    typeof action?.batchPlay === "function"
  ) {
    try {
      const descriptors = pendingMaskCheckIndices.map((idx) => ({
        _obj: "get",
        _target: [
          { _property: "hasUserMask" },
          { _ref: "layer", _id: summaries[idx].id },
          { _ref: "document", _id: doc.id },
        ],
        _options: { dialogOptions: "dontDisplay" },
      }));
      const results = await action.batchPlay(descriptors, {
        synchronousExecution: true,
      });
      if (Array.isArray(results)) {
        for (let i = 0; i < pendingMaskCheckIndices.length; i++) {
          const desc = results[i] as { hasUserMask?: unknown } | undefined;
          if (desc && typeof desc.hasUserMask === "boolean") {
            summaries[pendingMaskCheckIndices[i]].hasUserMask =
              desc.hasUserMask;
          }
        }
      }
    } catch {
      // Read-only fallback: keep default `false` when descriptor query fails.
    }
  }

  return summaries;
}

/**
 * Pure sizing function for ComfyUI model inputs: enforces megapixels budget,
 * minSide/maxSide bounds, and `multipleOf` alignment (default 16, min >= multipleOf).
 */
export function computeComfyModelSize(
  region: { width: number; height: number },
  constraint?: ComfySizeConstraint,
): { width: number; height: number } {
  const multipleOf =
    constraint?.multipleOf &&
    Number.isFinite(constraint.multipleOf) &&
    constraint.multipleOf >= 1
      ? Math.round(constraint.multipleOf)
      : DEFAULT_SIZE_MULTIPLE;

  let w =
    Number.isFinite(region.width) && region.width > 0
      ? region.width
      : multipleOf;
  let h =
    Number.isFinite(region.height) && region.height > 0
      ? region.height
      : multipleOf;

  const minSide =
    constraint?.minSide &&
    Number.isFinite(constraint.minSide) &&
    constraint.minSide > 0
      ? constraint.minSide
      : undefined;
  const maxSide =
    constraint?.maxSide &&
    Number.isFinite(constraint.maxSide) &&
    constraint.maxSide > 0
      ? constraint.maxSide
      : undefined;
  const minPixels =
    constraint?.minMegapixels &&
    Number.isFinite(constraint.minMegapixels) &&
    constraint.minMegapixels > 0
      ? constraint.minMegapixels * 1_000_000
      : undefined;
  const maxPixels =
    constraint?.megapixels &&
    Number.isFinite(constraint.megapixels) &&
    constraint.megapixels > 0
      ? constraint.megapixels * 1_000_000
      : undefined;
  const targetPixels =
    constraint?.targetMegapixels &&
    Number.isFinite(constraint.targetMegapixels) &&
    constraint.targetMegapixels > 0
      ? constraint.targetMegapixels * 1_000_000
      : undefined;

  if (targetPixels !== undefined) {
    const scale = Math.sqrt(targetPixels / (w * h));
    w *= scale;
    h *= scale;
  } else if (minPixels !== undefined && w * h < minPixels) {
    const scale = Math.sqrt(minPixels / (w * h));
    w *= scale;
    h *= scale;
  }

  if (minSide !== undefined && Math.min(w, h) < minSide) {
    const scale = minSide / Math.min(w, h);
    w *= scale;
    h *= scale;
  }

  if (maxSide !== undefined && Math.max(w, h) > maxSide) {
    const scale = maxSide / Math.max(w, h);
    w *= scale;
    h *= scale;
  }

  if (maxPixels !== undefined && w * h > maxPixels) {
    const scale = Math.sqrt(maxPixels / (w * h));
    w *= scale;
    h *= scale;
  }

  const snap = (value: number) =>
    Math.max(multipleOf, Math.round(value / multipleOf) * multipleOf);

  let outW = snap(w);
  let outH = snap(h);

  if (maxSide !== undefined) {
    const maxAligned = Math.max(
      multipleOf,
      Math.floor(maxSide / multipleOf) * multipleOf,
    );
    if (outW > maxAligned) outW = maxAligned;
    if (outH > maxAligned) outH = maxAligned;
  }

  if (maxPixels !== undefined) {
    const maxSteps =
      Math.ceil(outW / multipleOf) + Math.ceil(outH / multipleOf);
    for (
      let step = 0;
      step < maxSteps &&
      outW * outH > maxPixels &&
      (outW > multipleOf || outH > multipleOf);
      step++
    ) {
      if (outW >= outH && outW > multipleOf) {
        outW -= multipleOf;
      } else if (outH > multipleOf) {
        outH -= multipleOf;
      }
    }
  }

  if (minSide !== undefined) {
    const minAligned = Math.ceil(minSide / multipleOf) * multipleOf;
    const fitsMaxSide = maxSide === undefined || minAligned <= maxSide;
    if (outW < minAligned && fitsMaxSide) {
      if (maxPixels === undefined || minAligned * outH <= maxPixels) {
        outW = minAligned;
      }
    }
    if (outH < minAligned && fitsMaxSide) {
      if (maxPixels === undefined || outW * minAligned <= maxPixels) {
        outH = minAligned;
      }
    }
  }

  return {
    width: Math.max(multipleOf, outW),
    height: Math.max(multipleOf, outH),
  };
}

function formatForChannels(channels: 1 | 3 | 4): ComfyRawBlobFormat {
  if (channels === 4) return "raw-rgba8";
  if (channels === 3) return "raw-rgb8";
  return "raw-gray8";
}

function toCapturedPixelBuffer(
  read: NormalizedImagingPixelRead | null,
  requestedBounds: SelectionBounds,
  targetSize: { width: number; height: number },
): CapturedPixelBuffer {
  const { data, channels } = restorePixelsToTransparentCanvas(
    read,
    requestedBounds,
    targetSize.width,
    targetSize.height,
  );
  return {
    width: targetSize.width,
    height: targetSize.height,
    channels,
    format: formatForChannels(channels),
    data,
  };
}

async function captureSelectionRevealMask(
  documentId: number,
  selectionBounds: SelectionBounds,
  docWidth: number,
  docHeight: number,
): Promise<EraseRevealMask> {
  if (typeof imaging?.getSelection !== "function") {
    throw new Error("Photoshop Imaging API getSelection is unavailable");
  }

  const target = clampToMaxPixels(
    selectionBounds.width,
    selectionBounds.height,
    MAX_SELECTION_MASK_PIXELS,
  );

  const read = await readSelectionPixelsResilient(
    documentId,
    {
      left: selectionBounds.left,
      top: selectionBounds.top,
      right: selectionBounds.right,
      bottom: selectionBounds.bottom,
    },
    target,
    {
      maxPixels: MAX_SELECTION_MASK_PIXELS,
      diagnosticTarget: "comfy-selection",
    },
  );
  if (!read) {
    throw new Error("Active selection returned empty pixel data");
  }

  const sb = read.sourceBounds;
  const sbLeft = Math.max(0, Math.floor(sb?.left ?? selectionBounds.left));
  const sbTop = Math.max(0, Math.floor(sb?.top ?? selectionBounds.top));
  const sbRight = Math.min(
    docWidth,
    Math.ceil(sb?.right ?? selectionBounds.right),
  );
  const sbBottom = Math.min(
    docHeight,
    Math.ceil(sb?.bottom ?? selectionBounds.bottom),
  );
  const bounds: Rect = {
    left: sbLeft,
    top: sbTop,
    width: Math.max(1, sbRight - sbLeft),
    height: Math.max(1, sbBottom - sbTop),
  };
  return {
    width: read.width,
    height: read.height,
    bounds,
    documentWidth: docWidth,
    documentHeight: docHeight,
    expandPixels: 0,
    data: read.data,
  };
}

/**
 * Project a document-space `EraseRevealMask` into `cropBounds` local coordinates
 * and bilinearly resample it to `targetSize` (`raw-gray8`: 255 = edit, 0 = context).
 */
export function projectRevealMaskToCrop(
  revealMask: EraseRevealMask,
  cropBounds: SelectionBounds,
  targetSize: { width: number; height: number },
): Uint8Array {
  const { width: targetWidth, height: targetHeight } = targetSize;
  const output = new Uint8Array(targetWidth * targetHeight);
  const rb = revealMask.bounds;
  if (
    targetWidth <= 0 ||
    targetHeight <= 0 ||
    cropBounds.width <= 0 ||
    cropBounds.height <= 0 ||
    rb.width <= 0 ||
    rb.height <= 0 ||
    revealMask.width <= 0 ||
    revealMask.height <= 0
  ) {
    return output;
  }

  const rbRight = rb.left + rb.width;
  const rbBottom = rb.top + rb.height;
  const maxMaskX = revealMask.width - 1;
  const maxMaskY = revealMask.height - 1;

  for (let ty = 0; ty < targetHeight; ty++) {
    const docY =
      cropBounds.top + ((ty + 0.5) / targetHeight) * cropBounds.height;
    if (docY < rb.top || docY >= rbBottom) continue;

    const v = Math.max(
      0,
      Math.min(
        maxMaskY,
        ((docY - rb.top) / rb.height) * revealMask.height - 0.5,
      ),
    );
    const y0 = Math.floor(v);
    const y1 = Math.min(maxMaskY, y0 + 1);
    const fy = v - y0;

    for (let tx = 0; tx < targetWidth; tx++) {
      const docX =
        cropBounds.left + ((tx + 0.5) / targetWidth) * cropBounds.width;
      if (docX < rb.left || docX >= rbRight) continue;

      const u = Math.max(
        0,
        Math.min(
          maxMaskX,
          ((docX - rb.left) / rb.width) * revealMask.width - 0.5,
        ),
      );
      const x0 = Math.floor(u);
      const x1 = Math.min(maxMaskX, x0 + 1);
      const fx = u - x0;

      const top =
        revealMask.data[y0 * revealMask.width + x0] * (1 - fx) +
        revealMask.data[y0 * revealMask.width + x1] * fx;
      const bottom =
        revealMask.data[y1 * revealMask.width + x0] * (1 - fx) +
        revealMask.data[y1 * revealMask.width + x1] * fx;
      output[ty * targetWidth + tx] = Math.round(top * (1 - fy) + bottom * fy);
    }
  }

  return output;
}

function buildRegistrationFrameFromCaptured(
  image: CapturedPixelBuffer,
  maxEdge: number,
): RegistrationFrame {
  const pixelCount = image.width * image.height;
  let rgb: Uint8Array;
  if (image.channels === 4) {
    rgb = new Uint8Array(pixelCount * 3);
    for (let i = 0; i < pixelCount; i++) {
      const src = i * 4;
      const dst = i * 3;
      const alpha = image.data[src + 3];
      if (alpha === 255) {
        rgb[dst] = image.data[src];
        rgb[dst + 1] = image.data[src + 1];
        rgb[dst + 2] = image.data[src + 2];
      } else if (alpha === 0) {
        rgb[dst] = 255;
        rgb[dst + 1] = 255;
        rgb[dst + 2] = 255;
      } else {
        const inv = 255 - alpha;
        rgb[dst] = Math.round((image.data[src] * alpha + 255 * inv) / 255);
        rgb[dst + 1] = Math.round(
          (image.data[src + 1] * alpha + 255 * inv) / 255,
        );
        rgb[dst + 2] = Math.round(
          (image.data[src + 2] * alpha + 255 * inv) / 255,
        );
      }
    }
  } else if (image.channels === 3) {
    rgb = new Uint8Array(image.data);
  } else {
    rgb = new Uint8Array(pixelCount * 3);
    for (let i = 0; i < pixelCount; i++) {
      const v = image.data[i];
      const dst = i * 3;
      rgb[dst] = v;
      rgb[dst + 1] = v;
      rgb[dst + 2] = v;
    }
  }

  const baseFrame: RegistrationFrame = {
    width: image.width,
    height: image.height,
    data: rgb,
    components: 3,
  };
  return resizeRegistrationFrameToMaxEdge(baseFrame, maxEdge);
}

/**
 * Capture the document composite (with optional Crop & Stitch context expansion),
 * feathered selection mask, and downsampled registration reference in a single
 * short modal using the Photoshop Imaging API.
 */
export async function captureComfyCanvasAndMask(
  options: CaptureComfyCanvasOptions = {},
): Promise<ComfyCanvasCaptureResult> {
  const {
    documentId,
    expectedSize,
    cropStitch,
    sizeConstraint,
    captureMask = false,
    captureRegistration = false,
    registrationMaxEdge = REGISTRATION_FRAME_MAX_EDGE,
    featherRadius = 0,
    scopeBounds,
  } = options;

  return runInModal("Capture ComfyUI Canvas", async () => {
    const resolvedDoc = findDocument(documentId);
    const snapshot: DocumentTargetSnapshot | undefined =
      documentId != null
        ? { documentId, ...expectedSize }
        : expectedSize && resolvedDoc
          ? { documentId: resolvedDoc.id, ...expectedSize }
          : undefined;
    const doc = assertDocumentMatchesSnapshot(resolvedDoc, snapshot, {
      closedMessage:
        documentId != null
          ? "Target document is not open"
          : "No active document",
    });

    const docId = doc.id;
    const docWidth = doc.width;
    const docHeight = doc.height;
    const fullDocBounds: SelectionBounds = {
      left: 0,
      top: 0,
      right: docWidth,
      bottom: docHeight,
      width: docWidth,
      height: docHeight,
    };

    let activeScope: SelectionBounds = scopeBounds ?? fullDocBounds;
    const selectionRead = await readSelectionBounds(docId, expectedSize);
    if (selectionRead.status === "error") {
      throw new Error(selectionRead.message);
    }

    let hasSelection = false;
    let selectionBounds = activeScope;
    let revealMask: EraseRevealMask | undefined;

    if (selectionRead.status === "bounds") {
      const b = selectionRead.bounds;
      const clampedSel = clampBoundsToDocumentPixels(b, docWidth, docHeight);
      if (clampedSel) {
        selectionBounds = clampedSel;
        hasSelection = true;

        // If the marquee lies on a different artboard than `scopeBounds`, re-scope to its owning artboard.
        if (scopeBounds) {
          const owning = await resolveScopeBoundsForSelection(docId, selectionBounds).catch(
            () => null,
          );
          if (owning?.isArtboardDocument && owning.activeArtboard) {
            activeScope = owning.bounds;
          }
        }

        revealMask = await captureSelectionRevealMask(
          docId,
          selectionBounds,
          docWidth,
          docHeight,
        );
      }
    }

    const clampedScope = clampBoundsToDocumentPixels(
      activeScope,
      docWidth,
      docHeight,
    );
    if (clampedScope) {
      activeScope = clampedScope;
      if (!hasSelection) {
        selectionBounds = clampedScope;
      }
    }

    const isSubDocumentSelection =
      hasSelection &&
      (selectionBounds.left > activeScope.left ||
        selectionBounds.top > activeScope.top ||
        selectionBounds.right < activeScope.right ||
        selectionBounds.bottom < activeScope.bottom);

    let cropBounds = selectionBounds;
    if (cropStitch?.enabled && isSubDocumentSelection) {
      const expanded = computeExpandedRegion(
        {
          left: selectionBounds.left - activeScope.left,
          top: selectionBounds.top - activeScope.top,
          width: selectionBounds.width,
          height: selectionBounds.height,
        },
        { width: activeScope.width, height: activeScope.height },
        {
          marginRatio: cropStitch.contextPaddingRatio,
          minMargin: cropStitch.minPaddingPx,
        },
      );
      const absRect = clampBoundsToDocumentPixels(
        {
          left: activeScope.left + expanded.left,
          top: activeScope.top + expanded.top,
          right: activeScope.left + expanded.left + expanded.width,
          bottom: activeScope.top + expanded.top + expanded.height,
        },
        docWidth,
        docHeight,
      );
      if (absRect) {
        cropBounds = absRect;
      }
    }

    const modelInputSize = computeComfyModelSize(cropBounds, sizeConstraint);
    if (typeof imaging?.getPixels !== "function") {
      throw new Error("Photoshop Imaging API getPixels is unavailable");
    }
    const pixelRead = await readCompositePixelsResilient(
      docId,
      cropBounds,
      modelInputSize,
      { applyAlpha: false, diagnosticTarget: "comfy-canvas" },
    );
    const image = toCapturedPixelBuffer(pixelRead, cropBounds, modelInputSize);

    const registrationReference = captureRegistration
      ? buildRegistrationFrameFromCaptured(image, registrationMaxEdge)
      : null;

    let mask: CapturedPixelBuffer | undefined;
    if (captureMask) {
      const maskData = revealMask
        ? projectRevealMaskToCrop(revealMask, cropBounds, modelInputSize)
        : new Uint8Array(modelInputSize.width * modelInputSize.height).fill(
            255,
          );
      mask = {
        width: modelInputSize.width,
        height: modelInputSize.height,
        channels: 1,
        format: "raw-gray8",
        data: maskData,
      };
    }

    const cropPlan: CropStitchPlan = {
      documentWidth: docWidth,
      documentHeight: docHeight,
      selectionBounds,
      cropBounds,
      modelInputSize,
      featherRadius: Math.max(0, featherRadius),
      maskExpandPixels: revealMask?.expandPixels ?? 0,
      ...(revealMask ? { revealMask } : {}),
    };

    return {
      image,
      ...(mask ? { mask } : {}),
      registrationReference,
      cropPlan,
    };
  });
}

function findLayerById(
  layers: ArrayLike<LayerNodeLike> | null | undefined,
  targetId: number,
): LayerNodeLike | null {
  for (const layer of toLayerArray(layers)) {
    if (layer.id === targetId) return layer;
    if (isGroupLayer(layer)) {
      const found = findLayerById(layer.layers, targetId);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Capture a specific layer aligned to `cropBounds` at `targetSize`.
 * Delegates to the shared 4-tier `readLayerPixelsResilient` reader (direct,
 * unscaled, native 16/32-bit depth, and history-suspended visibility isolation).
 */
export async function captureComfyLayer(
  options: CaptureComfyLayerOptions,
): Promise<CapturedPixelBuffer | null> {
  const { documentId, layerId, cropBounds, targetSize } = options;

  return runInModal("Capture ComfyUI Layer", async (executionContext) => {
    const doc = findDocument(documentId);
    if (!doc) return null;

    if (
      !findLayerById(doc.layers as unknown as ArrayLike<LayerNodeLike>, layerId)
    ) {
      return null;
    }
    if (typeof imaging?.getPixels !== "function") {
      throw new Error("Photoshop Imaging API getPixels is unavailable");
    }

    const read = await readLayerPixelsResilient(
      doc.id,
      layerId,
      cropBounds,
      targetSize,
      { applyAlpha: false, executionContext },
    );
    return toCapturedPixelBuffer(read, cropBounds, targetSize);
  });
}
