import { app, imaging } from "../host";
import { runInModal } from "../modal";
import { readSelectionBounds } from "./selection";
import {
  listDocumentLayers,
  STANDARD_SRGB_PROFILE,
  type DocumentLayerSummary,
} from "./comfy-capture";
import { encodePng } from "../../infrastructure/comfyui/png-encoder";
import { arrayBufferToBase64 } from "../../shared/utils";

export interface ActiveCanvasPreview {
  documentId: number;
  hasSelection: boolean;
  width: number;
  height: number;
  thumbnailSrc: string;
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
    if (!imageData) return;
    try {
      const raw = await imageData.getData({ chunky: true });
      const dataUrl = encodeImageDataToDataUrl(
        toUint8Array(raw),
        imageData.width,
        imageData.height,
        imageData.components,
      );
      if (dataUrl) {
        preview = {
          documentId: activeDoc.id,
          hasSelection,
          width: Math.round(bounds.width),
          height: Math.round(bounds.height),
          thumbnailSrc: dataUrl,
        };
      }
    } finally {
      imageData.dispose?.();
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
