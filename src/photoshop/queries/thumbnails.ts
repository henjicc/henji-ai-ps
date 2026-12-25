import { photoshop } from "../../globals";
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
  isStrictlyDownscaling,
  MAX_UNSCALED_FALLBACK_PIXELS,
  normalizePixelBufferToUint8,
  readCompositePixelsResilient,
  restorePixelsToTransparentCanvas,
  restoreRgbToWhiteCanvas,
  type NormalizedImagingPixelRead,
} from "./imaging-capture";
import {
  drawSelectionHighlightBox,
  isPartialSelectionBounds,
} from "../../core/media/full-canvas-reference";
import { encodeJpeg } from "../../shared/utils/jpeg-encoder";
import {
  base64ToUint8Array,
  encodePng,
  uint8ArrayToDataUrl,
} from "../../infrastructure/comfyui/png-encoder";
import type {
  DesktopExportArtboardDataUrlRequest,
  DesktopExportDataUrlResponse,
  DesktopLayerThumbnailsRequest,
  DesktopLayerThumbnailsResponse,
} from "../../companion/types";
import { arrayBufferToBase64 } from "../../shared/utils";

export interface ActiveCanvasPreview {
  documentId: number;
  hasSelection: boolean;
  isPartialSelection?: boolean;
  selectionBounds?: {
    left: number;
    top: number;
    right: number;
    bottom: number;
  } | null;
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

async function readLayerThumbnailPixelsResilient(
  documentId: number,
  layerId: number,
  docSize: { width: number; height: number },
  targetSize: { width: number; height: number },
): Promise<Omit<NormalizedImagingPixelRead, "strategy"> | null> {
  if (typeof imaging?.getPixels !== "function") return null;

  const downscale = isStrictlyDownscaling(docSize, targetSize);
  const canReadUnscaled =
    docSize.width * docSize.height <= MAX_UNSCALED_FALLBACK_PIXELS;

  const attempts: Array<{
    useTargetSize: boolean;
    componentSize?: 8;
  }> = [{ useTargetSize: downscale, componentSize: 8 }];

  if (downscale && canReadUnscaled) {
    attempts.push({ useTargetSize: false, componentSize: 8 });
  }
  attempts.push({
    useTargetSize: canReadUnscaled ? false : downscale,
    componentSize: undefined,
  });

  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      const result = await imaging.getPixels({
        documentID: documentId,
        layerID: layerId,
        ...(attempt.useTargetSize ? { targetSize } : {}),
        colorSpace: "RGB",
        colorProfile: STANDARD_SRGB_PROFILE,
        ...(attempt.componentSize !== undefined
          ? { componentSize: attempt.componentSize }
          : {}),
        applyAlpha: false,
      });
      const imageData = result?.imageData;
      if (!imageData) return null;
      try {
        if (imageData.width <= 0 || imageData.height <= 0) return null;
        const raw = await imageData.getData({
          chunky: true,
          fullRange: true,
        });
        const normalized = normalizePixelBufferToUint8(raw);
        if (!normalized) return null;
        return {
          width: imageData.width,
          height: imageData.height,
          components: imageData.components,
          data: normalized.data,
          sourceType: normalized.sourceType,
          sourceBounds: result.sourceBounds ?? {
            left: 0,
            top: 0,
            right: imageData.width,
            bottom: imageData.height,
          },
          level: result.level ?? 0,
        };
      } finally {
        try {
          await imageData.dispose?.();
        } catch {
          // Ignore dispose errors on thumbnail cleanup.
        }
      }
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError;
}

/**
 * Capture a fast, in-memory thumbnail of the active Photoshop selection (or
 * the full merged canvas when no selection is active). Never writes temp files
 * or mutates document history.
 */
export async function captureActiveCanvasThumbnail(
  maxEdge = 160,
  options?: { includeFullCanvasPreview?: boolean; fullCanvasOnly?: boolean },
): Promise<ActiveCanvasPreview | null> {
  const doc = app.activeDocument;
  if (!doc || typeof imaging?.getPixels !== "function") return null;

  let preview: ActiveCanvasPreview | null = null;
  await runInModal("Capture Canvas Thumbnail", async () => {
    const activeDoc = app.activeDocument;
    if (!activeDoc) return;

    const docW = Math.max(1, Math.round(Number(activeDoc.width) || 1));
    const docH = Math.max(1, Math.round(Number(activeDoc.height) || 1));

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
      const pixelRead = await readCompositePixelsResilient(
        activeDoc.id,
        bounds,
        targetSize,
        {
          applyAlpha: false,
          diagnosticTarget: "canvas-thumbnail",
        },
      );
      // Even when Photoshop returns an empty buffer for a fully transparent canvas
      // (`pixelRead === null` without error), encode a valid transparent PNG so
      // Slot 1 does not degrade to a placeholder crop icon.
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
      const pixelRead = await readCompositePixelsResilient(
        activeDoc.id,
        fullBounds,
        fullTarget,
        {
          applyAlpha: true,
          diagnosticTarget: "canvas-full-thumbnail",
        },
      );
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

    if (thumbnailSrc || fullCanvasThumbnailSrc) {
      preview = {
        documentId: activeDoc.id,
        hasSelection,
        isPartialSelection,
        selectionBounds:
          hasSelection && sel
            ? {
                left: Math.round(sel.left),
                top: Math.round(sel.top),
                right: Math.round(sel.right),
                bottom: Math.round(sel.bottom),
              }
            : null,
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

function cropAndResizeCompositeThumbnail(
  composite: NormalizedImagingPixelRead,
  region: { left: number; top: number; right: number; bottom: number },
  targetW: number,
  targetH: number,
): string | null {
  const srcBounds = composite.sourceBounds;
  const srcBoundsW = Math.max(1, srcBounds.right - srcBounds.left);
  const srcBoundsH = Math.max(1, srcBounds.bottom - srcBounds.top);
  const ch = composite.components;
  if ((ch !== 3 && ch !== 4) || composite.width <= 0 || composite.height <= 0) {
    return null;
  }
  const scaleX = composite.width / srcBoundsW;
  const scaleY = composite.height / srcBoundsH;
  const rx0 = Math.max(0, Math.min(composite.width - 1, (region.left - srcBounds.left) * scaleX));
  const ry0 = Math.max(0, Math.min(composite.height - 1, (region.top - srcBounds.top) * scaleY));
  const rx1 = Math.max(rx0 + 1, Math.min(composite.width, (region.right - srcBounds.left) * scaleX));
  const ry1 = Math.max(ry0 + 1, Math.min(composite.height, (region.bottom - srcBounds.top) * scaleY));
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;

  const out = new Uint8Array(targetW * targetH * ch);
  const src = composite.data;
  const sw = composite.width;
  const sh = composite.height;

  for (let y = 0; y < targetH; y += 1) {
    const fy = ry0 + ((y + 0.5) * rh) / targetH - 0.5;
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(fy)));
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = Math.max(0, Math.min(1, fy - y0));
    const wy0 = 1 - wy;
    for (let x = 0; x < targetW; x += 1) {
      const fx = rx0 + ((x + 0.5) * rw) / targetW - 0.5;
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(fx)));
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = Math.max(0, Math.min(1, fx - x0));
      const wx0 = 1 - wx;
      const i00 = (y0 * sw + x0) * ch;
      const i10 = (y0 * sw + x1) * ch;
      const i01 = (y1 * sw + x0) * ch;
      const i11 = (y1 * sw + x1) * ch;
      const dst = (y * targetW + x) * ch;
      for (let c = 0; c < ch; c += 1) {
        const topVal = src[i00 + c] * wx0 + src[i10 + c] * wx;
        const botVal = src[i01 + c] * wx0 + src[i11 + c] * wx;
        out[dst + c] = Math.round(topVal * wy0 + botVal * wy);
      }
    }
  }
  return encodeImageDataToDataUrl(out, targetW, targetH, ch);
}

const LAYER_THUMB_CACHE_TTL_MS = 30_000;
const MAX_CACHED_THUMB_DOCS = 4;

// Per-document thumbnail memory so fast metadata listings and re-opened `@`
// menus immediately display previously captured layer thumbnails while fresh
// thumbnails hydrate in the background.
const layerThumbMemoryByDoc = new Map<number, Map<number, string>>();

let lastLayerThumbListCache: {
  sig: string;
  fetchedAt: number;
  items: DocumentLayerWithThumbnail[];
} | null = null;

export function resetDocumentLayerThumbnailsCache(): void {
  layerThumbMemoryByDoc.clear();
  lastLayerThumbListCache = null;
}

function rememberDocumentLayerThumbs(
  docId: number,
  thumbById: Map<number, string>,
): void {
  if (thumbById.size === 0) return;
  let existing = layerThumbMemoryByDoc.get(docId);
  if (!existing) {
    existing = new Map<number, string>();
    layerThumbMemoryByDoc.set(docId, existing);
    if (layerThumbMemoryByDoc.size > MAX_CACHED_THUMB_DOCS) {
      const oldestKey = layerThumbMemoryByDoc.keys().next().value;
      if (oldestKey !== undefined) {
        layerThumbMemoryByDoc.delete(oldestKey);
      }
    }
  }
  for (const [layerId, url] of thumbById) {
    existing.set(layerId, url);
  }
}

function buildDocumentLayerListSignature(
  doc: NonNullable<typeof app.activeDocument>,
  layers: readonly DocumentLayerSummary[],
  artboards: ReadonlyArray<{
    id: number;
    name: string;
    isActive: boolean;
    bounds: { left: number; top: number; right: number; bottom: number };
  }>,
  maxEdge: number,
  maxThumbnails: number,
  hasNativeBatch: boolean,
): string {
  const docAny = doc as unknown as {
    width?: number;
    height?: number;
    historyStates?: ArrayLike<unknown>;
    activeHistoryState?: { index?: number } | null;
  };
  const historyLen = docAny.historyStates?.length ?? 0;
  const activeHist = docAny.activeHistoryState?.index ?? -1;
  const layerSig = layers
    .map((l) => `${l.id}:${l.name}:${l.visible ? 1 : 0}:${l.isGroup ? 1 : 0}:${l.depth}`)
    .join(";");
  const abSig = artboards
    .map(
      (ab) =>
        `${ab.id}:${ab.name}:${ab.isActive ? 1 : 0}:${ab.bounds.left},${ab.bounds.top},${ab.bounds.right},${ab.bounds.bottom}`,
    )
    .join(";");
  return `${doc.id}|${Math.round(Number(docAny.width) || 0)}x${Math.round(Number(docAny.height) || 0)}|h:${historyLen}:${activeHist}|${maxEdge}:${maxThumbnails}:${hasNativeBatch ? 1 : 0}|ab:${abSig}|l:${layerSig}`;
}

function attachArtboardMetadata(
  layers: readonly DocumentLayerSummary[],
  artboardById: Map<
    number,
    {
      id: number;
      name: string;
      isActive: boolean;
      bounds: { width: number; height: number };
    }
  >,
  ownerMap: Map<number, { artboardId: number; artboardName: string }>,
  thumbById?: Map<number, string>,
): DocumentLayerWithThumbnail[] {
  return layers.map((layer) => {
    const ab = artboardById.get(layer.id);
    const owner = ownerMap.get(layer.id);
    const thumb = thumbById?.get(layer.id);
    return {
      ...layer,
      ...(thumb ? { thumbnailSrc: thumb } : {}),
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
 * Instant, zero-pixel-read listing of artboards and layers for `@` mention popups.
 * Reuses any previously captured thumbnails cached in memory for the same document
 * so the popup can open immediately while fresh thumbnails hydrate in the background.
 */
export async function listDocumentLayersFast(): Promise<
  DocumentLayerWithThumbnail[]
> {
  const doc = app.activeDocument;
  if (!doc) return [];

  const [layers, artboardCtx] = await Promise.all([
    listDocumentLayers(doc.id),
    queryArtboardContext(doc.id),
  ]);
  const ownerMap = buildLayerArtboardOwnershipMap(doc, artboardCtx.artboards);
  const artboardById = new Map(artboardCtx.artboards.map((ab) => [ab.id, ab]));
  const cachedThumbs = layerThumbMemoryByDoc.get(doc.id);
  return attachArtboardMetadata(layers, artboardById, ownerMap, cachedThumbs);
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
    return attachArtboardMetadata(layers, artboardById, ownerMap);
  }

  const docW = Math.max(1, Math.round(Number(doc.width) || 1));
  const docH = Math.max(1, Math.round(Number(doc.height) || 1));
  const targetSize = computeTargetSize(docW, docH, maxEdge);
  const thumbById = new Map<number, string>();
  const isDesktopCompanion =
    typeof (photoshop as { __henjiPlaceCompound?: unknown })
      ?.__henjiPlaceCompound === "function";
  const captureLayerThumbnailsFn = (
    photoshop as {
      __henjiCaptureLayerThumbnails?: (
        req: DesktopLayerThumbnailsRequest,
      ) => Promise<DesktopLayerThumbnailsResponse>;
    }
  )?.__henjiCaptureLayerThumbnails;

  const cacheSig = buildDocumentLayerListSignature(
    doc,
    layers,
    artboardCtx.artboards,
    maxEdge,
    maxThumbnails,
    typeof captureLayerThumbnailsFn === "function",
  );
  if (
    lastLayerThumbListCache &&
    lastLayerThumbListCache.sig === cacheSig &&
    Date.now() - lastLayerThumbListCache.fetchedAt < LAYER_THUMB_CACHE_TTL_MS
  ) {
    return lastLayerThumbListCache.items;
  }

  const contentLayers = layers.filter(
    (layer) => !layer.isGroup && !artboardById.has(layer.id),
  );
  const visibleContentLayers = contentLayers.filter((layer) => layer.visible);
  const needCompanionBatchCapture =
    isDesktopCompanion &&
    (artboardCtx.artboards.length > 0 ||
      (typeof captureLayerThumbnailsFn === "function"
        ? contentLayers.length > 0
        : visibleContentLayers.length === 1));

  const candidates = isDesktopCompanion
    ? []
    : contentLayers.slice(0, maxThumbnails);

  if (
    needCompanionBatchCapture ||
    artboardCtx.artboards.length > 0 ||
    candidates.length > 0
  ) {
    await runInModal("Capture Layer Thumbnails", async () => {
      const activeDoc = app.activeDocument;
      if (!activeDoc || activeDoc.id !== doc.id) return;

      if (isDesktopCompanion) {
        const layersByArtboard = new Map<number, DocumentLayerSummary[]>();
        for (const layer of visibleContentLayers) {
          const owner = ownerMap.get(layer.id);
          if (owner) {
            const list = layersByArtboard.get(owner.artboardId) ?? [];
            list.push(layer);
            layersByArtboard.set(owner.artboardId, list);
          }
        }

        const applyCompositeArtboardThumbs = (
          composite: NormalizedImagingPixelRead,
          fallbackBatchBounds: {
            left: number;
            top: number;
            right: number;
            bottom: number;
          },
        ) => {
          const capSrc = composite.sourceBounds;
          const overlapsComposite = (r: {
            left: number;
            top: number;
            right: number;
            bottom: number;
          }) =>
            r.right > capSrc.left &&
            r.left < capSrc.right &&
            r.bottom > capSrc.top &&
            r.top < capSrc.bottom;

          for (const ab of artboardCtx.artboards.slice(0, maxThumbnails)) {
            const clampedAb = clampBoundsToDocumentPixels(ab.bounds, docW, docH);
            if (!clampedAb || !overlapsComposite(clampedAb)) continue;
            const abTarget = computeTargetSize(
              clampedAb.width,
              clampedAb.height,
              maxEdge,
            );
            const dataUrl = cropAndResizeCompositeThumbnail(
              composite,
              clampedAb,
              abTarget.width,
              abTarget.height,
            );
            if (dataUrl) {
              thumbById.set(ab.id, dataUrl);
              const abLayers = layersByArtboard.get(ab.id);
              if (abLayers && abLayers.length === 1 && !thumbById.has(abLayers[0].id)) {
                thumbById.set(abLayers[0].id, dataUrl);
              }
            }
          }

          if (
            artboardCtx.artboards.length === 0 &&
            visibleContentLayers.length === 1 &&
            !thumbById.has(visibleContentLayers[0].id) &&
            overlapsComposite(fallbackBatchBounds)
          ) {
            const sole = visibleContentLayers[0];
            const soleTarget = computeTargetSize(docW, docH, maxEdge);
            const dataUrl = cropAndResizeCompositeThumbnail(
              composite,
              fallbackBatchBounds,
              soleTarget.width,
              soleTarget.height,
            );
            if (dataUrl) thumbById.set(sole.id, dataUrl);
          }
        };

        // Preferred path (bridge v0.4.0+): ONE single zero-flash in-memory Export call
        // returns both a downscaled composite (for Artboards) and individual thumbnails
        // for EVERY readable layer (including hidden layers & multi-layer artboards).
        if (typeof captureLayerThumbnailsFn === "function") {
          try {
            const compEdge =
              artboardCtx.artboards.length > 0
                ? Math.min(
                    384,
                    Math.max(
                      maxEdge * 4,
                      maxEdge * Math.max(1, artboardCtx.artboards.length),
                    ),
                  )
                : 0;
            const pack = await captureLayerThumbnailsFn({
              documentId: activeDoc.id,
              maxEdge,
              maxCount: Math.min(
                Math.max(maxThumbnails, 32),
                Math.max(1, contentLayers.length),
              ),
              compEdge,
            });
            if (pack?.supported) {
              for (const item of pack.layers ?? []) {
                if (item.layerId > 0 && item.dataUrl) {
                  thumbById.set(item.layerId, item.dataUrl);
                }
              }
              if (
                artboardCtx.artboards.length > 0 &&
                pack.composite?.dataBase64 &&
                pack.composite.width > 0 &&
                pack.composite.height > 0
              ) {
                const rawComp = base64ToUint8Array(pack.composite.dataBase64);
                const compCh = pack.composite.components || 4;
                if (
                  rawComp.byteLength ===
                  pack.composite.width * pack.composite.height * compCh
                ) {
                  applyCompositeArtboardThumbs(
                    {
                      width: pack.composite.width,
                      height: pack.composite.height,
                      components: compCh,
                      data: rawComp,
                      sourceType: "Uint8Array",
                      sourceBounds: pack.composite.bounds,
                      level: 0,
                      strategy: "direct",
                    },
                    pack.composite.bounds,
                  );
                }
              }
              return;
            }
          } catch {
            // Fall back to composite-only capture below.
          }
        }

        // Fallback for older bridge (< v0.4.0) or non-RGB/Grayscale documents:
        // single zero-flash composite capture for Artboards + single-layer artboards/docs.
        if (
          artboardCtx.artboards.length === 0 &&
          visibleContentLayers.length !== 1
        ) {
          return;
        }
        try {
          let unionLeft = 0;
          let unionTop = 0;
          let unionRight = docW;
          let unionBottom = docH;
          if (artboardCtx.artboards.length > 0) {
            unionLeft = Infinity;
            unionTop = Infinity;
            unionRight = -Infinity;
            unionBottom = -Infinity;
            for (const ab of artboardCtx.artboards) {
              if (ab.bounds.left < unionLeft) unionLeft = ab.bounds.left;
              if (ab.bounds.top < unionTop) unionTop = ab.bounds.top;
              if (ab.bounds.right > unionRight) unionRight = ab.bounds.right;
              if (ab.bounds.bottom > unionBottom) unionBottom = ab.bounds.bottom;
            }
            unionLeft = Math.max(0, Math.floor(unionLeft));
            unionTop = Math.max(0, Math.floor(unionTop));
            unionRight = Math.max(unionLeft + 1, Math.min(docW, Math.ceil(unionRight)));
            unionBottom = Math.max(unionTop + 1, Math.min(docH, Math.ceil(unionBottom)));
          }
          const batchBounds = {
            left: unionLeft,
            top: unionTop,
            right: unionRight,
            bottom: unionBottom,
            width: unionRight - unionLeft,
            height: unionBottom - unionTop,
          };
          const batchEdge = Math.min(
            512,
            Math.max(
              maxEdge * 4,
              maxEdge * Math.max(1, artboardCtx.artboards.length),
            ),
          );
          const batchTarget = computeTargetSize(
            batchBounds.width,
            batchBounds.height,
            batchEdge,
          );
          const composite = await readCompositePixelsResilient(
            activeDoc.id,
            batchBounds,
            batchTarget,
            {
              applyAlpha: false,
              skipFallbackExport: true,
              diagnosticTarget: "artboard-thumbnails-batch",
            },
          );
          if (composite) {
            applyCompositeArtboardThumbs(composite, batchBounds);
          }
        } catch {
          // Graceful fallback to icons.
        }
        return;
      }

      for (const ab of artboardCtx.artboards.slice(0, maxThumbnails)) {
        try {
          const clampedAb = clampBoundsToDocumentPixels(ab.bounds, docW, docH);
          if (!clampedAb) continue;
          const abTarget = computeTargetSize(
            clampedAb.width,
            clampedAb.height,
            maxEdge,
          );
          const pixelRead = await readCompositePixelsResilient(
            activeDoc.id,
            clampedAb,
            abTarget,
            {
              applyAlpha: false,
              diagnosticTarget: "artboard-thumbnail",
            },
          );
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
        } catch {
          // Graceful fallback to icon.
        }
      }

      for (const layer of candidates) {
        try {
          const layerRead = await readLayerThumbnailPixelsResilient(
            activeDoc.id,
            layer.id,
            { width: docW, height: docH },
            targetSize,
          );
          if (!layerRead) continue;
          const layerThumbSize = computeTargetSize(
            layerRead.width,
            layerRead.height,
            maxEdge,
          );
          const layerFrameBounds = {
            left: 0,
            top: 0,
            right: layerRead.width,
            bottom: layerRead.height,
            width: layerRead.width,
            height: layerRead.height,
          };
          const restored = restorePixelsToTransparentCanvas(
            {
              ...layerRead,
              sourceBounds: layerFrameBounds,
              level: 0,
            },
            layerFrameBounds,
            layerThumbSize.width,
            layerThumbSize.height,
          );
          const dataUrl = encodeImageDataToDataUrl(
            restored.data,
            layerThumbSize.width,
            layerThumbSize.height,
            restored.channels,
          );
          if (dataUrl) {
            thumbById.set(layer.id, dataUrl);
          }
        } catch {
          // Adjustment / empty / unsupported layers gracefully fall back to icon.
        }
      }
    });
  }

  rememberDocumentLayerThumbs(doc.id, thumbById);
  const result = attachArtboardMetadata(
    layers,
    artboardById,
    ownerMap,
    thumbById,
  );
  lastLayerThumbListCache = {
    sig: cacheSig,
    fetchedAt: Date.now(),
    items: result,
  };
  return result;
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
  const exportArtboardFn = (
    photoshop as {
      __henjiExportArtboardDataUrl?: (
        req: DesktopExportArtboardDataUrlRequest,
      ) => Promise<DesktopExportDataUrlResponse>;
    }
  )?.__henjiExportArtboardDataUrl;

  if (typeof exportArtboardFn === "function") {
    let directUrl: string | null = null;
    try {
      await runInModal("Export Artboard Reference", async () => {
        const activeDoc = app.documents.find((candidate) => candidate.id === doc.id);
        if (!activeDoc) return;
        const res = await exportArtboardFn({
          documentId: activeDoc.id,
          bounds: {
            left: clampedAb.left,
            top: clampedAb.top,
            right: clampedAb.right,
            bottom: clampedAb.bottom,
          },
          targetWidth: targetSize.width,
          targetHeight: targetSize.height,
        });
        if (res?.dataUrl) {
          directUrl = res.dataUrl;
        }
      });
    } catch {
      directUrl = null;
    }
    if (directUrl) {
      return {
        url: directUrl,
        artboardId: ab.id,
        name: ab.name,
      };
    }
  }
  let pixelRead: NormalizedImagingPixelRead | null = null;
  let captured = false;

  await runInModal("Export Artboard Reference", async () => {
    const activeDoc = app.documents.find((candidate) => candidate.id === doc.id);
    if (!activeDoc) return;
    pixelRead = await readCompositePixelsResilient(
      activeDoc.id,
      clampedAb,
      targetSize,
      {
        applyAlpha: true,
        diagnosticTarget: "artboard-reference",
      },
    );
    captured = true;
  });

  if (!captured) return null;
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
