import { app, imaging } from "../host";
import { runInModal } from "../modal";
import { readSelectionBounds } from "./selection";
import {
  buildLayerArtboardOwnershipMap,
  clampBoundsToDocumentPixels,
  queryArtboardContext,
  resolveScopeBoundsForSelection,
} from "./artboards";
import {
  listDocumentLayers,
  STANDARD_SRGB_PROFILE,
  type DocumentLayerSummary,
} from "./comfy-capture";
import {
  copyTypedPixelData,
  normalizePixelBufferToUint8,
  restorePixelsToTransparentCanvas,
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
  isArtboardDocument?: boolean;
  activeArtboardId?: number;
  activeArtboardName?: string;
  artboardCount?: number;
  width: number;
  height: number;
  thumbnailSrc: string;
  fullCanvasThumbnailSrc?: string;
}

export interface DocumentLayerWithThumbnail extends DocumentLayerSummary {
  thumbnailSrc?: string;
  isArtboard?: boolean;
  isActiveArtboard?: boolean;
  artboardId?: number;
  artboardName?: string;
  artboardWidth?: number;
  artboardHeight?: number;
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
    const scope = await resolveScopeBoundsForSelection(
      activeDoc.id,
      hasSelection ? sel : null,
    );
    const rawScopeBounds = scope?.bounds ?? {
      left: 0,
      top: 0,
      right: docW,
      bottom: docH,
      width: docW,
      height: docH,
    };
    const scopeBounds =
      clampBoundsToDocumentPixels(rawScopeBounds, docW, docH) ?? {
        left: 0,
        top: 0,
        right: docW,
        bottom: docH,
        width: docW,
        height: docH,
      };
    const relativeSel =
      hasSelection && sel
        ? {
            left: sel.left - scopeBounds.left,
            top: sel.top - scopeBounds.top,
            right: sel.right - scopeBounds.left,
            bottom: sel.bottom - scopeBounds.top,
            width: sel.width,
            height: sel.height,
          }
        : null;
    const isPartialSelection = Boolean(
      relativeSel &&
        isPartialSelectionBounds(relativeSel, {
          width: scopeBounds.width,
          height: scopeBounds.height,
        }),
    );
    const bounds =
      hasSelection && sel
        ? (clampBoundsToDocumentPixels(sel, docW, docH) ?? scopeBounds)
        : scopeBounds;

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
          if (imageData.width > 0 && imageData.height > 0) {
            const raw = await imageData.getData({
              chunky: true,
              fullRange: true,
            });
            const pixelRead: RawImagingPixelRead = {
              width: imageData.width,
              height: imageData.height,
              components: imageData.components,
              data: copyTypedPixelData(raw),
              sourceBounds: result.sourceBounds ?? {
                left: bounds.left,
                top: bounds.top,
                right: bounds.right,
                bottom: bounds.bottom,
              },
              level: result.level ?? 0,
            };
            const restored = restorePixelsToTransparentCanvas(
              pixelRead,
              bounds,
              targetSize.width,
              targetSize.height,
            );
            const encoded = encodeImageDataToDataUrl(
              restored.data,
              targetSize.width,
              targetSize.height,
              restored.channels,
            );
            if (encoded) thumbnailSrc = encoded;
          }
        } finally {
          try {
            await imageData.dispose?.();
          } catch {
            // Preserve original capture outcome.
          }
        }
      }
    }

    let fullCanvasThumbnailSrc: string | undefined;
    if (
      (options?.includeFullCanvasPreview || options?.fullCanvasOnly) &&
      isPartialSelection &&
      relativeSel
    ) {
      const fullBounds = scopeBounds;
      const fullTarget = computeTargetSize(
        scopeBounds.width,
        scopeBounds.height,
        maxEdge,
      );
      const fullResult = await imaging.getPixels({
        documentID: activeDoc.id,
        sourceBounds: {
          left: scopeBounds.left,
          top: scopeBounds.top,
          right: scopeBounds.right,
          bottom: scopeBounds.bottom,
        },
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
            const raw = await fullImageData.getData({
              chunky: true,
              fullRange: true,
            });
            const pixelRead: RawImagingPixelRead = {
              width: fullImageData.width,
              height: fullImageData.height,
              components: fullImageData.components,
              data: copyTypedPixelData(raw),
              sourceBounds: fullResult.sourceBounds ?? {
                left: scopeBounds.left,
                top: scopeBounds.top,
                right: scopeBounds.right,
                bottom: scopeBounds.bottom,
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
              relativeSel,
              { width: scopeBounds.width, height: scopeBounds.height },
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
          try {
            await fullImageData.dispose?.();
          } catch {
            // Preserve original capture outcome.
          }
        }
      }
    }

    if (thumbnailSrc || fullCanvasThumbnailSrc) {
      preview = {
        documentId: activeDoc.id,
        hasSelection,
        isPartialSelection,
        documentWidth: scopeBounds.width,
        documentHeight: scopeBounds.height,
        isArtboardDocument: Boolean(scope?.isArtboardDocument),
        activeArtboardId: scope?.activeArtboard?.id,
        activeArtboardName: scope?.activeArtboard?.name,
        artboardCount: scope?.artboards.length ?? 0,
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
 * List artboards and layers of the active Photoshop document together with fast
 * in-memory PNG thumbnails for cross-artboard `@` mention menus.
 */
export async function listDocumentLayersWithThumbnails(
  maxEdge = 56,
  maxThumbnails = 16,
): Promise<DocumentLayerWithThumbnail[]> {
  const doc = app.activeDocument;
  if (!doc) return [];

  const [layers, artboardCtx] = await Promise.all([
    listDocumentLayers(doc.id),
    queryArtboardContext(doc.id),
  ]);
  const ownerMap = buildLayerArtboardOwnershipMap(doc, artboardCtx.artboards);
  const artboardById = new Map(artboardCtx.artboards.map((ab) => [ab.id, ab]));

  if (layers.length === 0 || typeof imaging?.getPixels !== "function") {
    return layers.map((layer) => {
      const ab = artboardById.get(layer.id);
      const owner = ownerMap.get(layer.id);
      return {
        ...layer,
        ...(ab
          ? {
              isArtboard: true,
              isActiveArtboard: ab.isActive,
              artboardId: ab.id,
              artboardName: ab.name,
              artboardWidth: ab.bounds.width,
              artboardHeight: ab.bounds.height,
            }
          : owner
            ? { artboardId: owner.artboardId, artboardName: owner.artboardName }
            : {}),
      };
    });
  }

  const docW = Math.max(1, Math.round(Number(doc.width) || 1));
  const docH = Math.max(1, Math.round(Number(doc.height) || 1));
  const targetSize = computeTargetSize(docW, docH, maxEdge);
  const thumbById = new Map<number, string>();

  const candidates = layers
    .filter((layer) => !layer.isGroup && !artboardById.has(layer.id))
    .slice(0, maxThumbnails);

  if (artboardCtx.artboards.length > 0 || candidates.length > 0) {
    await runInModal("Capture Layer Thumbnails", async () => {
      const activeDoc = app.activeDocument;
      if (!activeDoc || activeDoc.id !== doc.id) return;

      for (const ab of artboardCtx.artboards.slice(0, maxThumbnails)) {
        try {
          const clampedAb = clampBoundsToDocumentPixels(ab.bounds, docW, docH);
          if (!clampedAb) continue;
          const abTarget = computeTargetSize(
            clampedAb.width,
            clampedAb.height,
            maxEdge,
          );
          const result = await imaging.getPixels({
            documentID: activeDoc.id,
            sourceBounds: {
              left: clampedAb.left,
              top: clampedAb.top,
              right: clampedAb.right,
              bottom: clampedAb.bottom,
            },
            targetSize: abTarget,
            colorSpace: "RGB",
            colorProfile: STANDARD_SRGB_PROFILE,
            componentSize: 8,
            applyAlpha: false,
          });
          const imageData = result?.imageData;
          if (!imageData) continue;
          try {
            if (imageData.width > 0 && imageData.height > 0) {
              const raw = await imageData.getData({
                chunky: true,
                fullRange: true,
              });
              const pixelRead: RawImagingPixelRead = {
                width: imageData.width,
                height: imageData.height,
                components: imageData.components,
                data: copyTypedPixelData(raw),
                sourceBounds: result.sourceBounds ?? clampedAb,
                level: result.level ?? 0,
              };
              const restored = restorePixelsToTransparentCanvas(
                pixelRead,
                clampedAb,
                abTarget.width,
                abTarget.height,
              );
              const dataUrl = encodeImageDataToDataUrl(
                restored.data,
                abTarget.width,
                abTarget.height,
                restored.channels,
              );
              if (dataUrl) thumbById.set(ab.id, dataUrl);
            }
          } finally {
            try {
              await imageData.dispose?.();
            } catch {
              // Ignore dispose errors on thumbnail cleanup.
            }
          }
        } catch {
          // Graceful fallback to icon.
        }
      }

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
            const raw = await imageData.getData({
              chunky: true,
              fullRange: true,
            });
            const normalized = normalizePixelBufferToUint8(raw);
            const dataUrl = encodeImageDataToDataUrl(
              normalized ? normalized.data : toUint8Array(raw),
              imageData.width,
              imageData.height,
              imageData.components,
            );
            if (dataUrl) {
              thumbById.set(layer.id, dataUrl);
            }
          } finally {
            try {
              await imageData.dispose?.();
            } catch {
              // Ignore dispose errors on thumbnail cleanup.
            }
          }
        } catch {
          // Adjustment / empty / unsupported layers gracefully fall back to icon.
        }
      }
    });
  }

  return layers.map((layer) => {
    const ab = artboardById.get(layer.id);
    const owner = ownerMap.get(layer.id);
    return {
      ...layer,
      thumbnailSrc: thumbById.get(layer.id),
      ...(ab
        ? {
            isArtboard: true,
            isActiveArtboard: ab.isActive,
            artboardId: ab.id,
            artboardName: ab.name,
            artboardWidth: ab.bounds.width,
            artboardHeight: ab.bounds.height,
          }
        : owner
          ? { artboardId: owner.artboardId, artboardName: owner.artboardName }
          : {}),
    };
  });
}

/**
 * Capture a flattened composite of a specific Artboard in memory via
 * `imaging.getPixels` (sub-50ms, zero temp files, zero canvas flicker) for
 * cross-artboard `@` reference injection.
 */
export async function captureArtboardAsDataUrl(
  artboardId: number,
  maxEdge = 2048,
  documentId?: number,
): Promise<{ url: string; artboardId: number; name: string } | null> {
  const doc =
    documentId != null
      ? (app.documents.find((candidate) => candidate.id === documentId) ?? null)
      : (app.activeDocument ?? null);
  if (!doc || typeof imaging?.getPixels !== "function") return null;

  const ctx = await queryArtboardContext(doc.id);
  const ab = ctx.artboards.find((item) => item.id === artboardId);
  if (!ab) return null;

  const docW = Math.max(1, Math.round(Number(doc.width) || 1));
  const docH = Math.max(1, Math.round(Number(doc.height) || 1));
  const clampedAb = clampBoundsToDocumentPixels(ab.bounds, docW, docH);
  if (!clampedAb) return null;

  const targetSize = computeTargetSize(clampedAb.width, clampedAb.height, maxEdge);
  let pixelRead: RawImagingPixelRead | null = null;

  await runInModal("Export Artboard Reference", async () => {
    const activeDoc = app.documents.find((candidate) => candidate.id === doc.id);
    if (!activeDoc) return;
    const result = await imaging.getPixels({
      documentID: activeDoc.id,
      sourceBounds: {
        left: clampedAb.left,
        top: clampedAb.top,
        right: clampedAb.right,
        bottom: clampedAb.bottom,
      },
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
      const raw = await imageData.getData({ chunky: true, fullRange: true });
      pixelRead = {
        width: imageData.width,
        height: imageData.height,
        components: imageData.components,
        data: copyTypedPixelData(raw),
        sourceBounds: result.sourceBounds ?? clampedAb,
        level: result.level ?? 0,
      };
    } finally {
      try {
        await imageData.dispose?.();
      } catch {
        // Ignore dispose errors on artboard reference cleanup.
      }
    }
  });

  if (!pixelRead) return null;
  const rgb = restoreRgbToWhiteCanvas(
    pixelRead,
    clampedAb,
    targetSize.width,
    targetSize.height,
  );
  const jpeg = encodeJpeg(rgb, targetSize.width, targetSize.height, 92, 3);
  return {
    url: uint8ArrayToDataUrl(jpeg, "image/jpeg"),
    artboardId: ab.id,
    name: ab.name,
  };
}
