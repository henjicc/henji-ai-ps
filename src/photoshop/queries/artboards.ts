import { action, app } from "../host";
import { getLayerArtboardMetaDescriptor } from "../batch-play/artboard";
import type {
  ArtboardBounds,
  ArtboardDocumentContext,
  ArtboardInfo,
} from "../../core/types/artboard";

type PsDoc = NonNullable<typeof app.activeDocument>;

interface LayerNodeLike {
  id: number;
  name?: string;
  isBackgroundLayer?: boolean;
  isArtboard?: boolean;
  artboardBounds?: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width?: number;
    height?: number;
  } | null;
  layers?: ArrayLike<LayerNodeLike> | null;
}

export interface ActiveScopeBoundsResult {
  documentId: number;
  documentWidth: number;
  documentHeight: number;
  isArtboardDocument: boolean;
  artboards: ArtboardInfo[];
  activeArtboard: ArtboardInfo | null;
  bounds: ArtboardBounds;
}

function findDocument(documentId?: number): PsDoc | null {
  return documentId != null
    ? (app.documents.find((candidate) => candidate.id === documentId) ?? null)
    : (app.activeDocument ?? null);
}

function toLayerArray(
  layers: ArrayLike<LayerNodeLike> | null | undefined,
): LayerNodeLike[] {
  if (!layers || typeof layers.length !== "number") return [];
  const out: LayerNodeLike[] = [];
  for (let i = 0; i < layers.length; i += 1) {
    const item = layers[i];
    if (item && typeof item.id === "number") out.push(item);
  }
  return out;
}

function readNum(value: unknown): number | null {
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

function parseArtboardRect(raw: unknown): ArtboardBounds | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const left = readNum(r.left);
  const top = readNum(r.top);
  const right = readNum(r.right);
  const bottom = readNum(r.bottom);
  if (left === null || top === null || right === null || bottom === null) {
    return null;
  }
  const roundedLeft = Math.round(left);
  const roundedTop = Math.round(top);
  const width = Math.round(right - left);
  const height = Math.round(bottom - top);
  if (width <= 0 || height <= 0) return null;
  return {
    left: roundedLeft,
    top: roundedTop,
    right: roundedLeft + width,
    bottom: roundedTop + height,
    width,
    height,
  };
}

function subtreeContainsLayerId(
  layer: LayerNodeLike,
  targetId: number,
): boolean {
  if (layer.id === targetId) return true;
  for (const child of toLayerArray(layer.layers)) {
    if (subtreeContainsLayerId(child, targetId)) return true;
  }
  return false;
}

/**
 * Inspect top-level layers of `documentId` (or active document) to determine
 * whether the document uses Photoshop Artboards, list every artboard with its
 * exact pixel bounds, and identify which artboard currently holds focus.
 */
export async function queryArtboardContext(
  documentId?: number,
): Promise<ArtboardDocumentContext> {
  const doc = findDocument(documentId);
  if (!doc || typeof action?.batchPlay !== "function") {
    return { isArtboardDocument: false, artboards: [], activeArtboard: null };
  }

  const topLayers = toLayerArray(
    doc.layers as unknown as ArrayLike<LayerNodeLike>,
  );
  // Only top-level group containers can be Photoshop Artboards; filtering skips
  // batchPlay entirely on flat documents with dozens of raster/vector layers.
  const candidateLayers = topLayers.filter(
    (layer) => !layer.isBackgroundLayer && layer.layers != null,
  );
  if (candidateLayers.length === 0) {
    return { isArtboardDocument: false, artboards: [], activeArtboard: null };
  }

  const activeLayerIds = new Set<number>(
    toLayerArray(doc.activeLayers as unknown as ArrayLike<LayerNodeLike>).map(
      (l) => l.id,
    ),
  );

  // Fast path: Desktop Companion layer proxies already carry `isArtboard` and
  // exact `artboardBounds` from `fullState`, eliminating a Photoshop batchPlay round-trip.
  const canResolveFromCachedMeta = candidateLayers.every(
    (layer) =>
      typeof layer.isArtboard === "boolean" &&
      (!layer.isArtboard || parseArtboardRect(layer.artboardBounds) !== null),
  );
  if (canResolveFromCachedMeta) {
    const artboards: ArtboardInfo[] = [];
    let activeArtboard: ArtboardInfo | null = null;
    for (const layer of candidateLayers) {
      if (!layer.isArtboard) continue;
      const bounds = parseArtboardRect(layer.artboardBounds);
      if (!bounds) continue;
      let containsActive = false;
      if (!activeArtboard) {
        for (const activeId of activeLayerIds) {
          if (subtreeContainsLayerId(layer, activeId)) {
            containsActive = true;
            break;
          }
        }
      }
      const info: ArtboardInfo = {
        id: layer.id,
        name: layer.name?.trim() || `Artboard ${artboards.length + 1}`,
        index: artboards.length,
        bounds,
        isActive: containsActive,
      };
      artboards.push(info);
      if (containsActive) {
        activeArtboard = info;
      }
    }
    if (artboards.length === 0) {
      return { isArtboardDocument: false, artboards: [], activeArtboard: null };
    }
    if (!activeArtboard) {
      activeArtboard = { ...artboards[0], isActive: true };
      artboards[0] = activeArtboard;
    }
    return {
      isArtboardDocument: true,
      artboards,
      activeArtboard,
    };
  }

  const descriptors = candidateLayers.map((layer) =>
    getLayerArtboardMetaDescriptor(layer.id, doc.id),
  );

  let results: Array<Record<string, unknown>> = [];
  try {
    const raw = await action.batchPlay(descriptors, {
      synchronousExecution: true,
    });
    if (Array.isArray(raw)) {
      results = raw as Array<Record<string, unknown>>;
    }
  } catch {
    return { isArtboardDocument: false, artboards: [], activeArtboard: null };
  }

  const artboards: ArtboardInfo[] = [];
  let activeArtboard: ArtboardInfo | null = null;

  for (let i = 0; i < candidateLayers.length; i += 1) {
    const layer = candidateLayers[i];
    const desc = results[i];
    if (!desc || desc.artboardEnabled !== true) continue;
    const artboardObj = desc.artboard as Record<string, unknown> | undefined;
    const bounds = parseArtboardRect(artboardObj?.artboardRect);
    if (!bounds) continue;

    let containsActive = false;
    if (!activeArtboard) {
      for (const activeId of activeLayerIds) {
        if (subtreeContainsLayerId(layer, activeId)) {
          containsActive = true;
          break;
        }
      }
    }

    const info: ArtboardInfo = {
      id: layer.id,
      name:
        typeof desc.name === "string" && desc.name.trim()
          ? desc.name.trim()
          : layer.name?.trim() || `Artboard ${artboards.length + 1}`,
      index: artboards.length,
      bounds,
      isActive: containsActive,
    };
    artboards.push(info);
    if (containsActive) {
      activeArtboard = info;
    }
  }

  if (artboards.length === 0) {
    return { isArtboardDocument: false, artboards: [], activeArtboard: null };
  }

  if (!activeArtboard) {
    activeArtboard = { ...artboards[0], isActive: true };
    artboards[0] = activeArtboard;
  }

  return {
    isArtboardDocument: true,
    artboards,
    activeArtboard,
  };
}

/**
 * Resolve the effective working bounds of `documentId`:
 * - On an Artboard document: the currently active artboard's bounds.
 * - On a standard single-canvas document: full document `{0, 0, width, height}`.
 */
export async function resolveActiveScopeBounds(
  documentId?: number,
): Promise<ActiveScopeBoundsResult | null> {
  const doc = findDocument(documentId);
  if (!doc) return null;
  const docW = Math.max(1, Math.round(Number(doc.width) || 1));
  const docH = Math.max(1, Math.round(Number(doc.height) || 1));

  const ctx = await queryArtboardContext(doc.id);
  const bounds: ArtboardBounds =
    ctx.isArtboardDocument && ctx.activeArtboard
      ? ctx.activeArtboard.bounds
      : {
          left: 0,
          top: 0,
          right: docW,
          bottom: docH,
          width: docW,
          height: docH,
        };

  return {
    documentId: doc.id,
    documentWidth: docW,
    documentHeight: docH,
    isArtboardDocument: ctx.isArtboardDocument,
    artboards: ctx.artboards,
    activeArtboard: ctx.activeArtboard,
    bounds,
  };
}

/**
 * Resolve the owning artboard scope for a given selection marquee.
 * If the user draws a marquee on a different artboard than the currently selected
 * layer's artboard, pick the artboard with the largest overlap area so Crop & Stitch
 * and full-canvas reference always align to the selection's actual artboard.
 */
export async function resolveScopeBoundsForSelection(
  documentId: number | undefined,
  selectionBounds?: { left: number; top: number; right: number; bottom: number } | null,
): Promise<ActiveScopeBoundsResult | null> {
  const scope = await resolveActiveScopeBounds(documentId);
  if (!scope || !scope.isArtboardDocument || !selectionBounds || scope.artboards.length === 0) {
    return scope;
  }
  let best: ArtboardInfo | null = null;
  let bestArea = 0;
  for (const ab of scope.artboards) {
    const ixLeft = Math.max(ab.bounds.left, selectionBounds.left);
    const ixTop = Math.max(ab.bounds.top, selectionBounds.top);
    const ixRight = Math.min(ab.bounds.right, selectionBounds.right);
    const ixBottom = Math.min(ab.bounds.bottom, selectionBounds.bottom);
    const w = ixRight - ixLeft;
    const h = ixBottom - ixTop;
    if (w > 0 && h > 0) {
      const area = w * h;
      if (area > bestArea) {
        bestArea = area;
        best = ab;
      }
    }
  }
  if (!best || best.id === scope.activeArtboard?.id) {
    return scope;
  }
  return {
    ...scope,
    activeArtboard: best,
    bounds: best.bounds,
  };
}

/**
 * Clamp arbitrary bounds cleanly into `[0..docWidth] × [0..docHeight]` so
 * `imaging.getPixels` never fails on negative-coordinate artboards or produces
 * inverted `right <= left` rectangles.
 */
export function clampBoundsToDocumentPixels(
  bounds: { left: number; top: number; right: number; bottom: number },
  docWidth: number,
  docHeight: number,
): ArtboardBounds | null {
  const maxW = Math.max(1, Math.round(docWidth));
  const maxH = Math.max(1, Math.round(docHeight));
  const left = Math.max(0, Math.min(maxW - 1, Math.round(bounds.left)));
  const top = Math.max(0, Math.min(maxH - 1, Math.round(bounds.top)));
  const right = Math.max(left, Math.min(maxW, Math.round(bounds.right)));
  const bottom = Math.max(top, Math.min(maxH, Math.round(bounds.bottom)));
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return null;
  return { left, top, right, bottom, width, height };
}

/**
 * Build a map from every nested layer ID to its owning Artboard `{ id, name }`
 * so `@` mention suggestions can show which artboard each layer belongs to.
 */
export function buildLayerArtboardOwnershipMap(
  doc: PsDoc,
  artboards: readonly ArtboardInfo[],
): Map<number, { artboardId: number; artboardName: string }> {
  const map = new Map<number, { artboardId: number; artboardName: string }>();
  if (artboards.length === 0) return map;

  const artboardById = new Map<number, ArtboardInfo>(
    artboards.map((ab) => [ab.id, ab]),
  );

  const assignSubtree = (
    layer: LayerNodeLike,
    owner: { artboardId: number; artboardName: string },
  ) => {
    map.set(layer.id, owner);
    for (const child of toLayerArray(layer.layers)) {
      assignSubtree(child, owner);
    }
  };

  for (const top of toLayerArray(
    doc.layers as unknown as ArrayLike<LayerNodeLike>,
  )) {
    const ab = artboardById.get(top.id);
    if (!ab) continue;
    assignSubtree(top, { artboardId: ab.id, artboardName: ab.name });
  }
  return map;
}
