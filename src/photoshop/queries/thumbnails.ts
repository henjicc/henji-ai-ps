import { app, imaging } from "../host";
import { runInModal } from "../modal";
import { readSelectionBounds } from "./selection";
import {
  listDocumentLayers,
  STANDARD_SRGB_PROFILE,
  type DocumentLayerSummary,
} from "./comfy-capture";
import {
  copyTypedPixelData,
  restoreRgbToWhiteCanvas,
  type RawImagingPixelRead,
} from "./imaging-capture";
import {
  drawSelectionHighlightBox,
  isPartialSelectionBounds,
} from "../../core/media/full-canvas-reference";
import { encodeJpeg } from "../../shared/utils/jpeg-encoder";
import {
  encodePng,
  uint8ArrayToDataUrl,
} from "../../infrastructure/comfyui/png-encoder";
import { arrayBufferToBase64 } from "../../shared/utils";

export interface ActiveCanvasPreview {
  documentId: number;
  hasSelection: boolean;
  isPartialSelection?: boolean;
  documentWidth?: number;
  documentHeight?: number;
  width: number;
  height: number;
  thumbnailSrc: string;
  fullCanvasThumbnailSrc?: string;
}

export interface DocumentLayerWithThumbnail extends DocumentLayerSummary {
  thumbnailSrc?: string;
}

function toUint8Array(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return new Uint8Array(0);
}

function encodeImageDataToDataUrl(
  bytes: Uint8Array,
  width: number,
  height: number,
  components: number,
): string | null {
  if (width <= 0 || height <= 0) return null;
  const channels: 1 | 3 | 4 | null =
    components === 1 || components === 3 || components === 4
      ? components
      : null;
  if (!channels) return null;
  if (bytes.byteLength !== width * height * channels) return null;
  const png = encodePng(bytes, width, height, channels);
  const copy = new Uint8Array(png.byteLength);
  copy.set(png);
  return `data:image/png;base64,${arrayBufferToBase64(copy.buffer)}`;
}

function computeTargetSize(
  width: number,
  height: number,
  maxEdge: number,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const scale = Math.min(1, maxEdge / Math.max(safeW, safeH));
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

/**
 * Capture a fast, in-memory thumbnail of the active Photoshop selection (or
 * the full merged canvas when no selection is active). Never writes temp files
 * or mutates document history.
 */
export async function captureActiveCanvasThumbnail(
  maxEdge = 112,
  options?: { includeFullCanvasPreview?: boolean; fullCanvasOnly?: boolean },
): Promise<ActiveCanvasPreview | null> {
  const doc = app.activeDocument;
  if (!doc || typeof imaging?.getPixels !== "function") return null;

  const docW = Math.max(1, Math.round(Number(doc.width) || 1));
  const docH = Math.max(1, Math.round(Number(doc.height) || 1));

  let preview: ActiveCanvasPreview | null = null;
  await runInModal("Capture Canvas Thumbnail", async () => {
    const activeDoc = app.activeDocument;
    if (!activeDoc || activeDoc.id !== doc.id) return;

    const selResult = await readSelectionBounds(activeDoc.id);
    const sel = selResult.status === "bounds" ? selResult.bounds : null;
    const hasSelection = Boolean(sel && sel.width > 0 && sel.height > 0);
    const isPartialSelection = Boolean(
      hasSelection &&
        sel &&
        isPartialSelectionBounds(sel, { width: docW, height: docH }),
    );
    const bounds =
      hasSelection && sel
        ? sel
        : {
            left: 0,
            top: 0,
            right: docW,
            bottom: docH,
            width: docW,
            height: docH,
          };

    let thumbnailSrc = "";
    if (!options?.fullCanvasOnly) {
      const targetSize = computeTargetSize(bounds.width, bounds.height, maxEdge);
      const result = await imaging.getPixels({
        documentID: activeDoc.id,
        sourceBounds: {
          left: bounds.left,
          top: bounds.top,
          right: bounds.right,
          bottom: bounds.bottom,
        },
        targetSize,
        colorSpace: "RGB",
        colorProfile: STANDARD_SRGB_PROFILE,
        componentSize: 8,
        applyAlpha: false,
      });

      const imageData = result?.imageData;
      if (imageData) {
        try {
          const raw = await imageData.getData({ chunky: true });
          const encoded = encodeImageDataToDataUrl(
            toUint8Array(raw),
            imageData.width,
            imageData.height,
            imageData.components,
          );
          if (encoded) thumbnailSrc = encoded;
        } finally {
          imageData.dispose?.();
        }
      }
    }

    let fullCanvasThumbnailSrc: string | undefined;
    if (
      (options?.includeFullCanvasPreview || options?.fullCanvasOnly) &&
      isPartialSelection &&
      sel
    ) {
      const fullBounds = {
        left: 0,
        top: 0,
        right: docW,
        bottom: docH,
        width: docW,
        height: docH,
      };
      const fullTarget = computeTargetSize(docW, docH, maxEdge);
      const fullResult = await imaging.getPixels({
        documentID: activeDoc.id,
        sourceBounds: { left: 0, top: 0, right: docW, bottom: docH },
        targetSize: fullTarget,
        colorSpace: "RGB",
        colorProfile: STANDARD_SRGB_PROFILE,
        componentSize: 8,
        applyAlpha: true,
      });
      const fullImageData = fullResult?.imageData;
      if (fullImageData) {
        try {
          if (fullImageData.width > 0 && fullImageData.height > 0) {
            const raw = await fullImageData.getData({ chunky: true });
            const pixelRead: RawImagingPixelRead = {
              width: fullImageData.width,
              height: fullImageData.height,
              components: fullImageData.components,
              data: copyTypedPixelData(raw),
              sourceBounds: fullResult.sourceBounds ?? {
                left: 0,
                top: 0,
                right: docW,
                bottom: docH,
              },
              level: fullResult.level ?? 0,
            };
            const rgb = restoreRgbToWhiteCanvas(
              pixelRead,
              fullBounds,
              fullTarget.width,
              fullTarget.height,
            );
            const annotated = drawSelectionHighlightBox(
              rgb,
              fullTarget.width,
              fullTarget.height,
              3,
              sel,
              { width: docW, height: docH },
            );
            if (maxEdge > 256) {
              const jpeg = encodeJpeg(
                annotated,
                fullTarget.width,
                fullTarget.height,
                88,
                3,
              );
              fullCanvasThumbnailSrc = uint8ArrayToDataUrl(jpeg, "image/jpeg");
            } else {
              fullCanvasThumbnailSrc =
                encodeImageDataToDataUrl(
                  annotated,
                  fullTarget.width,
                  fullTarget.height,
                  3,
                ) ?? undefined;
            }
          }
        } finally {
          fullImageData.dispose?.();
        }
      }
    }

    if (thumbnailSrc || fullCanvasThumbnailSrc) {
      preview = {
        documentId: activeDoc.id,
        hasSelection,
        isPartialSelection,
        documentWidth: docW,
        documentHeight: docH,
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
        thumbnailSrc,
        ...(fullCanvasThumbnailSrc ? { fullCanvasThumbnailSrc } : {}),
      };
    }
  });

  return preview;
}

/**
 * List layers of the active Photoshop document together with fast in-memory
 * PNG thumbnails (via `imaging.getPixels({ layerID })`) for `@` mention menus.
 */
export async function listDocumentLayersWithThumbnails(
  maxEdge = 56,
  maxThumbnails = 16,
): Promise<DocumentLayerWithThumbnail[]> {
  const doc = app.activeDocument;
  if (!doc) return [];

  const layers = await listDocumentLayers(doc.id);
  if (layers.length === 0 || typeof imaging?.getPixels !== "function") {
    return layers;
  }

  const docW = Math.max(1, Math.round(Number(doc.width) || 1));
  const docH = Math.max(1, Math.round(Number(doc.height) || 1));
  const targetSize = computeTargetSize(docW, docH, maxEdge);
  const thumbById = new Map<number, string>();

  const candidates = layers
    .filter((layer) => !layer.isGroup)
    .slice(0, maxThumbnails);

  if (candidates.length > 0) {
    await runInModal("Capture Layer Thumbnails", async () => {
      const activeDoc = app.activeDocument;
      if (!activeDoc || activeDoc.id !== doc.id) return;

      for (const layer of candidates) {
        try {
          const result = await imaging.getPixels({
            documentID: activeDoc.id,
            layerID: layer.id,
            targetSize,
            colorSpace: "RGB",
            colorProfile: STANDARD_SRGB_PROFILE,
            componentSize: 8,
            applyAlpha: false,
          });
          const imageData = result?.imageData;
          if (!imageData) continue;
          try {
            const raw = await imageData.getData({ chunky: true });
            const dataUrl = encodeImageDataToDataUrl(
              toUint8Array(raw),
              imageData.width,
              imageData.height,
              imageData.components,
            );
            if (dataUrl) {
              thumbById.set(layer.id, dataUrl);
            }
          } finally {
            imageData.dispose?.();
          }
        } catch {
          // Adjustment / empty / unsupported layers gracefully fall back to icon.
        }
      }
    });
  }

  return layers.map((layer) => ({
    ...layer,
    thumbnailSrc: thumbById.get(layer.id),
  }));
}
