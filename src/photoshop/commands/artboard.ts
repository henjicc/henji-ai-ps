import { action, app, constants, formats } from "../host";
import { runInModal } from "../modal";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import {
  editArtboardBoundsDescriptor,
  fitOnScreenDescriptor,
  makeArtboardFromSelectedLayersDescriptor,
  makeNewArtboardDescriptor,
  selectAllLayersDescriptor,
  selectLayerByIdDescriptor,
  unlockBackgroundLayerDescriptor,
  type ArtboardBackgroundKind,
} from "../batch-play/artboard";
import { queryArtboardContext } from "../queries/artboards";
import {
  alignSmartObjectToFullBounds,
  canPlaceFileDirectly,
  placeFileAsSmartObjectLayer,
} from "./place-file-layer";
import {
  downloadLayerFile,
  removeImageTempFile,
} from "../../infrastructure/filesystem/layer-stack-files";
import {
  computeNextArtboardPlacement,
  formatNextArtboardName,
  type ArtboardBounds,
} from "../../core/types/artboard";
import {
  inspectImageBytes,
  parseAnyDataUrl,
} from "../../core/media/image-inspection";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import type { CancelCheck } from "../../core/types";

type PsDoc = NonNullable<typeof app.activeDocument>;

interface LayerNodeLike {
  id: number;
  name?: string;
  isBackgroundLayer?: boolean;
  opacity?: number;
  blendMode?: unknown;
  visible?: boolean;
  layers?: ArrayLike<LayerNodeLike> | null;
  move?: (relative: unknown, placement: unknown) => Promise<void> | void;
  delete?: () => Promise<void> | void;
}

interface HistoryControl {
  suspendHistory(options: {
    documentID: number;
    name: string;
  }): Promise<number>;
  resumeHistory(suspensionID: number, commit: boolean): Promise<void>;
}

export interface PlaceImageToArtboardOptions {
  url: string;
  documentId?: number;
  layerName?: string;
  baseName?: string;
  ratioLabel?: string;
  /** When set and still present in the document, replaces the placed layer inside that artboard instead of spawning a duplicate. */
  reuseArtboardId?: number | null;
  replaceLayerId?: number | null;
  allowedHttpOrigins?: readonly string[];
  isCancelled?: CancelCheck;
}

export interface PlaceImageToArtboardResult {
  documentId: number;
  artboardId: number;
  artboardName: string;
  layerId: number;
  bounds: ArtboardBounds;
  nativeWidth: number;
  nativeHeight: number;
  exceedsPsdWarning: boolean;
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

export function findLayerById(
  layers: ArrayLike<LayerNodeLike> | null | undefined,
  id: number,
): LayerNodeLike | null {
  for (const layer of toLayerArray(layers)) {
    if (layer.id === id) return layer;
    if (layer.layers) {
      const nested = findLayerById(layer.layers, id);
      if (nested) return nested;
    }
  }
  return null;
}

function getOptionalHistoryControl(
  executionContext: unknown,
): HistoryControl | null {
  const hc = (executionContext as { hostControl?: Partial<HistoryControl> } | undefined)
    ?.hostControl;
  if (
    !hc ||
    typeof hc.suspendHistory !== "function" ||
    typeof hc.resumeHistory !== "function"
  ) {
    return null;
  }
  return hc as HistoryControl;
}

export function inferExtension(url: string): string {
  if (/^data:image\/svg\+xml/i.test(url)) return "svg";
  if (/^data:image\/jpe?g/i.test(url)) return "jpg";
  if (/^data:image\/webp/i.test(url)) return "webp";
  if (/^data:image\/png/i.test(url)) return "png";
  try {
    const u = new URL(url);
    const p = u.pathname.toLowerCase();
    const fn = (u.searchParams.get("filename") ?? "").toLowerCase();
    if (p.endsWith(".svg") || fn.endsWith(".svg")) return "svg";
    if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "jpg";
    if (p.endsWith(".webp")) return "webp";
  } catch {
    // default png
  }
  return "png";
}

export async function inspectLocalFileMedia(
  file: Awaited<ReturnType<typeof downloadLayerFile>>,
  urlHint: string,
): Promise<{
  width: number;
  height: number;
  hasAlpha: boolean;
  isVector: boolean;
}> {
  if (/^data:/i.test(urlHint)) {
    const parsed = parseAnyDataUrl(urlHint);
    if (parsed) {
      const info = inspectImageBytes(parsed.bytes, parsed.mimeType);
      return {
        width: info.width ?? 0,
        height: info.height ?? 0,
        hasAlpha: info.hasMeaningfulAlpha,
        isVector: info.isVector,
      };
    }
  }
  try {
    const raw = await (file as { read?: (opts: unknown) => Promise<unknown> }).read?.({
      format: formats.binary,
    });
    const buffer =
      raw instanceof Uint8Array
        ? raw
        : raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : raw &&
              typeof raw === "object" &&
              "binary_data" in raw &&
              (raw as { binary_data?: unknown }).binary_data instanceof ArrayBuffer
            ? new Uint8Array((raw as { binary_data: ArrayBuffer }).binary_data)
            : null;
    if (buffer && buffer.byteLength > 0) {
      const info = inspectImageBytes(buffer);
      return {
        width: info.width ?? 0,
        height: info.height ?? 0,
        hasAlpha: info.hasMeaningfulAlpha,
        isVector: info.isVector,
      };
    }
  } catch {
    // Fallback below if UXP temp file read isn't available in test/host.
  }
  return { width: 0, height: 0, hasAlpha: false, isVector: inferExtension(urlHint) === "svg" };
}

/**
 * Ensure `doc` is an Artboard document. If it is currently a standard flat
 * document, unlocks any locked Background layer and wraps all existing top-level
 * layers into `画板 1` (exact original document dimensions).
 *
 * Caller MUST invoke inside an active `suspendHistory` transaction so one
 * `Ctrl+Z` cleanly restores the original flat document.
 */
export async function ensureArtboardDocumentInModal(
  doc: PsDoc,
  firstArtboardName = "画板 1",
): Promise<ReturnType<typeof queryArtboardContext>> {
  const existing = await queryArtboardContext(doc.id);
  if (existing.isArtboardDocument) {
    return existing;
  }

  const docW = Math.max(1, Math.round(Number(doc.width) || 1));
  const docH = Math.max(1, Math.round(Number(doc.height) || 1));
  const topLayers = toLayerArray(
    doc.layers as unknown as ArrayLike<LayerNodeLike>,
  );
  const hadBackgroundLayer = topLayers.some((l) => l.isBackgroundLayer === true);

  // Unlock Background layer first so Photoshop allows converting all layers to an artboard.
  if (hadBackgroundLayer) {
    const unlockRes = await action.batchPlay(
      [unlockBackgroundLayerDescriptor()],
      { synchronousExecution: true },
    );
    assertBatchPlaySucceeded(unlockRes, {
      expectedCount: 1,
      fallbackMessage: "Photoshop failed to unlock background layer",
    });
  }

  const bounds: ArtboardBounds = {
    left: 0,
    top: 0,
    right: docW,
    bottom: docH,
    width: docW,
    height: docH,
  };

  if (topLayers.length > 0) {
    const selAllRes = await action.batchPlay([selectAllLayersDescriptor()], {
      synchronousExecution: true,
    });
    assertBatchPlaySucceeded(selAllRes, {
      expectedCount: 1,
      fallbackMessage: "Photoshop failed to select document layers for artboard conversion",
    });
    const wrapRes = await action.batchPlay(
      [makeArtboardFromSelectedLayersDescriptor(firstArtboardName, bounds)],
      { synchronousExecution: true },
    );
    assertBatchPlaySucceeded(wrapRes, {
      expectedCount: 1,
      fallbackMessage: "Photoshop failed to convert document into an artboard",
    });
    // Preserve transparent canvas appearance when the source flat doc had no opaque Background layer.
    if (!hadBackgroundLayer) {
      const bgRes = await action.batchPlay(
        [editArtboardBoundsDescriptor(bounds, "transparent", { resize: false })],
        { synchronousExecution: true },
      );
      assertBatchPlaySucceeded(bgRes, {
        expectedCount: 1,
        fallbackMessage: "Photoshop failed to preserve transparent artboard background",
      });
    }
  } else {
    const mkRes = await action.batchPlay(
      [makeNewArtboardDescriptor(firstArtboardName, bounds, "white")],
      { synchronousExecution: true },
    );
    assertBatchPlaySucceeded(mkRes, {
      expectedCount: 1,
      fallbackMessage: "Photoshop failed to initialize first artboard",
    });
  }

  const wrappedTop = targetFirstArtboardLayer(doc);
  if (wrappedTop && firstArtboardName) {
    wrappedTop.name = firstArtboardName;
  }

  return queryArtboardContext(doc.id);
}

/**
 * Place `layer` at the top of its owning Artboard when `target` is an Artboard
 * document (matching `preferredArtboardId`, then the artboard overlapping
 * `referenceBounds`, then `activeArtboard`), or before `target.layers[0]` on a
 * standard flat document so layers never pop outside all artboards.
 */
export async function nestLayerInArtboardOrTop(
  target: PsDoc,
  layer: LayerNodeLike,
  options?: {
    preferredArtboardId?: number | null;
    referenceBounds?: { left: number; top: number; width: number; height: number } | null;
    fallbackTopLayer?: LayerNodeLike | null;
  },
): Promise<void> {
  const ctx = await queryArtboardContext(target.id).catch(() => ({
    isArtboardDocument: false,
    artboards: [],
    activeArtboard: null,
  }));

  if (ctx.isArtboardDocument && ctx.artboards.length > 0) {
    let targetAb =
      options?.preferredArtboardId != null
        ? ctx.artboards.find((ab) => ab.id === options.preferredArtboardId) ?? null
        : null;
    if (!targetAb && options?.referenceBounds) {
      const rb = options.referenceBounds;
      const rRight = rb.left + rb.width;
      const rBottom = rb.top + rb.height;
      let bestArea = 0;
      for (const ab of ctx.artboards) {
        const w = Math.min(ab.bounds.right, rRight) - Math.max(ab.bounds.left, rb.left);
        const h = Math.min(ab.bounds.bottom, rBottom) - Math.max(ab.bounds.top, rb.top);
        if (w > 0 && h > 0 && w * h > bestArea) {
          bestArea = w * h;
          targetAb = ab;
        }
      }
    }
    if (!targetAb) {
      targetAb = ctx.activeArtboard ?? ctx.artboards[0];
    }
    const abNode = findLayerById(
      target.layers as unknown as ArrayLike<LayerNodeLike>,
      targetAb.id,
    );
    if (abNode && abNode.id !== layer.id) {
      const firstChild = toLayerArray(abNode.layers)[0];
      try {
        if (firstChild && firstChild.id !== layer.id) {
          await layer.move?.(firstChild, constants.ElementPlacement.PLACEBEFORE);
        } else {
          await layer.move?.(abNode, constants.ElementPlacement.PLACEINSIDE);
        }
      } catch {
        // Best-effort nesting if artboard group is locked.
      }
      return;
    }
  }

  const top =
    options?.fallbackTopLayer ??
    toLayerArray(target.layers as unknown as ArrayLike<LayerNodeLike>)[0];
  if (top && top.id !== layer.id) {
    await layer.move?.(top, constants.ElementPlacement.PLACEBEFORE);
  }
}

function targetFirstArtboardLayer(doc: PsDoc): LayerNodeLike | null {
  const active = doc.activeLayers?.[0] as unknown as LayerNodeLike | undefined;
  if (active && typeof active.id === "number") return active;
  return toLayerArray(doc.layers as unknown as ArrayLike<LayerNodeLike>)[0] ?? null;
}

interface PreparedArtboardItem {
  file: Awaited<ReturnType<typeof downloadLayerFile>>;
  mediaMeta: {
    width: number;
    height: number;
    hasAlpha: boolean;
    isVector: boolean;
  };
  layerName?: string;
  baseName?: string;
  ratioLabel?: string;
  reuseArtboardId?: number | null;
  replaceLayerId?: number | null;
}

async function placePreparedItemInModal(
  target: PsDoc,
  item: PreparedArtboardItem,
  initialCtx: Awaited<ReturnType<typeof queryArtboardContext>>,
): Promise<{
  result: PlaceImageToArtboardResult;
  nextCtx: Awaited<ReturnType<typeof queryArtboardContext>>;
  createdNew: boolean;
}> {
  const backgroundKind: ArtboardBackgroundKind =
    item.mediaMeta.hasAlpha || item.mediaMeta.isVector ? "transparent" : "white";

  const fallbackW = Math.max(
    1,
    Math.round(Number(initialCtx.activeArtboard?.bounds.width ?? target.width) || 1024),
  );
  const fallbackH = Math.max(
    1,
    Math.round(Number(initialCtx.activeArtboard?.bounds.height ?? target.height) || 1024),
  );
  const hadPreInspectedDims = item.mediaMeta.width > 0 && item.mediaMeta.height > 0;
  const initialW = hadPreInspectedDims ? item.mediaMeta.width : fallbackW;
  const initialH = hadPreInspectedDims ? item.mediaMeta.height : fallbackH;

  let artboardId: number;
  let artboardName: string;
  let artboardBounds: ArtboardBounds;
  let exceedsPsdWarning = false;

  const existingReuse =
    item.reuseArtboardId != null
      ? initialCtx.artboards.find((ab) => ab.id === item.reuseArtboardId) ?? null
      : null;

  if (existingReuse) {
    artboardId = existingReuse.id;
    artboardName = existingReuse.name;
    artboardBounds = {
      left: existingReuse.bounds.left,
      top: existingReuse.bounds.top,
      right: existingReuse.bounds.left + initialW,
      bottom: existingReuse.bounds.top + initialH,
      width: initialW,
      height: initialH,
    };
    const selRes = await action.batchPlay([selectLayerByIdDescriptor(artboardId)], {
      synchronousExecution: true,
    });
    assertBatchPlaySucceeded(selRes, {
      expectedCount: 1,
      fallbackMessage: "Photoshop failed to select target artboard",
    });
    const sizeChanged =
      existingReuse.bounds.width !== initialW ||
      existingReuse.bounds.height !== initialH;
    const editRes = await action.batchPlay(
      [editArtboardBoundsDescriptor(artboardBounds, backgroundKind, { resize: sizeChanged })],
      { synchronousExecution: true },
    );
    assertBatchPlaySucceeded(editRes, {
      expectedCount: 1,
      fallbackMessage: "Photoshop failed to update artboard bounds/background",
    });
  } else {
    const placement = computeNextArtboardPlacement(
      initialCtx.artboards.map((ab) => ab.bounds),
      initialW,
      initialH,
    );
    artboardBounds = placement.bounds;
    exceedsPsdWarning = placement.exceedsPsdWarning;
    artboardName = formatNextArtboardName({
      baseName: item.baseName || initialCtx.activeArtboard?.name,
      ratioLabel: item.ratioLabel,
      existingNames: initialCtx.artboards.map((ab) => ab.name),
      fallbackPrefix: "画板",
    });

    const existingTopIds = new Set(
      toLayerArray(target.layers as unknown as ArrayLike<LayerNodeLike>).map(
        (l) => l.id,
      ),
    );

    const createRes = await action.batchPlay(
      [makeNewArtboardDescriptor(artboardName, artboardBounds, backgroundKind)],
      { synchronousExecution: true },
    );
    assertBatchPlaySucceeded(createRes, {
      expectedCount: 1,
      fallbackMessage: "Photoshop failed to create new artboard",
    });

    const activeFirst = target.activeLayers?.[0] as unknown as LayerNodeLike | undefined;
    const createdLayer =
      (activeFirst &&
      typeof activeFirst.id === "number" &&
      !existingTopIds.has(activeFirst.id)
        ? activeFirst
        : undefined) ??
      toLayerArray(target.layers as unknown as ArrayLike<LayerNodeLike>).find(
        (l) => !existingTopIds.has(l.id),
      );
    if (!createdLayer || typeof createdLayer.id !== "number") {
      throw new Error("Created artboard layer not found");
    }
    createdLayer.name = artboardName;
    artboardId = createdLayer.id;

    // `make` on artboardSection often defaults to white background; explicitly apply transparent when needed.
    if (backgroundKind !== "white") {
      const selCreated = await action.batchPlay([selectLayerByIdDescriptor(artboardId)], {
        synchronousExecution: true,
      });
      assertBatchPlaySucceeded(selCreated, {
        expectedCount: 1,
        fallbackMessage: "Photoshop failed to select newly created artboard",
      });
      const bgRes = await action.batchPlay(
        [editArtboardBoundsDescriptor(artboardBounds, backgroundKind, { resize: false })],
        { synchronousExecution: true },
      );
      assertBatchPlaySucceeded(bgRes, {
        expectedCount: 1,
        fallbackMessage: "Photoshop failed to set artboard background",
      });
    }
  }

  // Select target artboard so placeEvent lands directly inside it.
  const selTargetRes = await action.batchPlay([selectLayerByIdDescriptor(artboardId)], {
    synchronousExecution: true,
  });
  assertBatchPlaySucceeded(selTargetRes, {
    expectedCount: 1,
    fallbackMessage: "Photoshop failed to select artboard before placement",
  });

  if (!canPlaceFileDirectly()) {
    throw new Error("Photoshop placeEvent is unavailable for artboard placement");
  }

  const fitMode = item.mediaMeta.isVector ? "contain" : "exact";
  const placed = await placeFileAsSmartObjectLayer({
    target,
    file: item.file,
    bounds: {
      left: artboardBounds.left,
      top: artboardBounds.top,
      width: artboardBounds.width,
      height: artboardBounds.height,
    },
    fitMode,
    allowBoundsFallback: item.mediaMeta.isVector,
  });
  const placedLayerId = placed.layer.id;
  const placedNativeW = Math.max(1, Math.round(placed.nativeWidth || initialW));
  const placedNativeH = Math.max(1, Math.round(placed.nativeHeight || initialH));

  // If pre-inspection couldn't determine exact raster dimensions, resize the artboard
  // to the Smart Object's actual native dimensions and re-align without distortion.
  if (
    !hadPreInspectedDims &&
    (placedNativeW !== artboardBounds.width || placedNativeH !== artboardBounds.height)
  ) {
    artboardBounds = {
      left: artboardBounds.left,
      top: artboardBounds.top,
      right: artboardBounds.left + placedNativeW,
      bottom: artboardBounds.top + placedNativeH,
      width: placedNativeW,
      height: placedNativeH,
    };
    const selResize = await action.batchPlay([selectLayerByIdDescriptor(artboardId)], {
      synchronousExecution: true,
    });
    assertBatchPlaySucceeded(selResize, {
      expectedCount: 1,
      fallbackMessage: "Photoshop failed to select artboard for native-size adjustment",
    });
    const resizeRes = await action.batchPlay(
      [editArtboardBoundsDescriptor(artboardBounds, backgroundKind, { resize: true })],
      { synchronousExecution: true },
    );
    assertBatchPlaySucceeded(resizeRes, {
      expectedCount: 1,
      fallbackMessage: "Photoshop failed to resize artboard to native media dimensions",
    });
    try {
      await alignSmartObjectToFullBounds(
        target,
        placedLayerId,
        {
          left: artboardBounds.left,
          top: artboardBounds.top,
          width: artboardBounds.width,
          height: artboardBounds.height,
        },
        { fitMode },
      );
    } catch {
      // Non-fatal if Smart Object metrics aren't exposed on vector/test hosts.
    }
  }

  if (item.layerName) {
    placed.layer.name = item.layerName.slice(0, 200);
  }
  placed.layer.opacity = 100;
  placed.layer.blendMode = constants.BlendMode.NORMAL;
  placed.layer.visible = true;

  // Ensure placed layer is nested cleanly inside the target artboard group.
  const artboardNode = findLayerById(
    target.layers as unknown as ArrayLike<LayerNodeLike>,
    artboardId,
  );
  const alreadyInside = artboardNode
    ? findLayerById(artboardNode.layers, placedLayerId) !== null
    : false;
  if (artboardNode && !alreadyInside) {
    try {
      await (placed.layer as unknown as LayerNodeLike).move?.(
        artboardNode,
        constants.ElementPlacement.PLACEINSIDE,
      );
    } catch {
      // Best-effort nesting; layer is already positioned at exact artboard coordinates.
    }
  }

  // Delete old replaced layer ONLY AFTER new layer is safely placed, and strictly
  // scoped within the reused artboard subtree so unrelated layers can never be deleted.
  if (existingReuse && item.replaceLayerId != null && item.replaceLayerId !== placedLayerId) {
    const oldLayer = artboardNode
      ? findLayerById(artboardNode.layers, item.replaceLayerId)
      : null;
    if (oldLayer) {
      try {
        await oldLayer.delete?.();
      } catch {
        // Keep going even if user already deleted or locked the old layer.
      }
    }
  }

  const nextArtboards = existingReuse
    ? initialCtx.artboards.map((ab) =>
        ab.id === artboardId ? { ...ab, bounds: artboardBounds } : ab,
      )
    : [
        ...initialCtx.artboards.map((ab) => ({ ...ab, isActive: false })),
        {
          id: artboardId,
          name: artboardName,
          index: initialCtx.artboards.length,
          bounds: artboardBounds,
          isActive: true,
        },
      ];
  const nextActive =
    nextArtboards.find((ab) => ab.id === artboardId) ?? initialCtx.activeArtboard;

  return {
    result: {
      documentId: target.id,
      artboardId,
      artboardName,
      layerId: placedLayerId,
      bounds: artboardBounds,
      nativeWidth: placedNativeW,
      nativeHeight: placedNativeH,
      exceedsPsdWarning,
    },
    nextCtx: {
      isArtboardDocument: true,
      artboards: nextArtboards,
      activeArtboard: nextActive,
    },
    createdNew: !existingReuse,
  };
}

/**
 * Place an AI result image directly into a new (or reused) Photoshop Artboard
 * at exact native pixel dimensions, skipping all in-place edit post-processing
 * (no mask, no feather, no auto-alignment, no color correction).
 */
export async function placeImageToNewArtboard(
  options: PlaceImageToArtboardOptions,
): Promise<PlaceImageToArtboardResult> {
  const checkCancelled = () => {
    if (options.isCancelled?.()) throw new Error("Cancelled");
  };
  checkCancelled();

  const ext = inferExtension(options.url);
  const file = await downloadLayerFile(
    options.url,
    ext,
    options.isCancelled ?? (() => false),
    { allowedHttpOrigins: options.allowedHttpOrigins },
  );

  try {
    checkCancelled();
    const mediaMeta = await inspectLocalFileMedia(file, options.url);

    return await runInModal("Place Result to New Artboard", async (context) => {
      checkCancelled();
      const previousDoc = app.activeDocument;
      const wasActiveDoc =
        options.documentId == null || previousDoc?.id === options.documentId;
      const target = findDocument(options.documentId);
      if (!target) {
        throw new Error("Target document is not open");
      }
      if (app.activeDocument?.id !== target.id) {
        app.activeDocument = target;
        if (app.activeDocument?.id !== target.id) {
          throw new Error("Failed to activate target document");
        }
      }

      const history = getOptionalHistoryControl(context);
      let suspensionId: number | undefined;
      let committed = false;

      try {
        if (history) {
          suspensionId = await history.suspendHistory({
            documentID: target.id,
            name: (options.layerName || "痕迹AI 新建画板").slice(0, 200),
          });
        }

        const ctx = await ensureArtboardDocumentInModal(target);
        const { result, createdNew } = await placePreparedItemInModal(
          target,
          {
            file,
            mediaMeta,
            layerName: options.layerName,
            baseName: options.baseName,
            ratioLabel: options.ratioLabel,
            reuseArtboardId: options.reuseArtboardId,
            replaceLayerId: options.replaceLayerId,
          },
          ctx,
        );

        if (wasActiveDoc && createdNew) {
          try {
            await action.batchPlay([fitOnScreenDescriptor()], {
              synchronousExecution: true,
            });
          } catch {
            // Non-fatal viewport convenience.
          }
        }

        checkCancelled();
        if (history && suspensionId !== undefined) {
          await history.resumeHistory(suspensionId, true);
          suspensionId = undefined;
        }
        committed = true;
        recordDiagnostic("place", "artboard_placed", {
          artboardId: result.artboardId,
          layerId: result.layerId,
          size: `${result.nativeWidth}x${result.nativeHeight}`,
          reused: !createdNew,
        });
        return result;
      } catch (err) {
        recordDiagnostic("place", "artboard_place_error", {
          message: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        if (!committed && history && suspensionId !== undefined) {
          try {
            await history.resumeHistory(suspensionId, false);
          } catch {
            // Preserve original error.
          }
        }
        if (
          !wasActiveDoc &&
          previousDoc &&
          app.documents.find((doc) => doc.id === previousDoc.id)
        ) {
          app.activeDocument = previousDoc;
        }
      }
    });
  } finally {
    await removeImageTempFile(file);
  }
}

/**
 * Spread multiple result images (e.g. a 2-4 image generation batch) onto
 * side-by-side Artboards in ONE atomic modal + history transaction so one
 * `Ctrl+Z` cleanly undoes the entire batch.
 */
export async function spreadImagesToArtboards(options: {
  urls: readonly string[];
  documentId?: number;
  baseName?: string;
  ratioLabel?: string;
  allowedHttpOrigins?: readonly string[];
  isCancelled?: CancelCheck;
}): Promise<{
  results: PlaceImageToArtboardResult[];
  exceedsPsdWarning: boolean;
}> {
  if (options.urls.length === 0) {
    return { results: [], exceedsPsdWarning: false };
  }
  const checkCancelled = () => {
    if (options.isCancelled?.()) throw new Error("Cancelled");
  };
  checkCancelled();

  const prepared: PreparedArtboardItem[] = [];
  try {
    for (let i = 0; i < options.urls.length; i += 1) {
      checkCancelled();
      const url = options.urls[i];
      const ext = inferExtension(url);
      const file = await downloadLayerFile(
        url,
        ext,
        options.isCancelled ?? (() => false),
        { allowedHttpOrigins: options.allowedHttpOrigins },
      );
      try {
        const mediaMeta = await inspectLocalFileMedia(file, url);
        prepared.push({
          file,
          mediaMeta,
          baseName: options.baseName,
          ratioLabel: options.ratioLabel,
          layerName: `${options.baseName || "AI"} ${i + 1}`,
        });
      } catch (err) {
        await removeImageTempFile(file);
        throw err;
      }
    }

    return await runInModal("Spread Results to Artboards", async (context) => {
      checkCancelled();
      const previousDoc = app.activeDocument;
      const wasActiveDoc =
        options.documentId == null || previousDoc?.id === options.documentId;
      const target = findDocument(options.documentId);
      if (!target) {
        throw new Error("Target document is not open");
      }
      if (app.activeDocument?.id !== target.id) {
        app.activeDocument = target;
        if (app.activeDocument?.id !== target.id) {
          throw new Error("Failed to activate target document");
        }
      }

      const history = getOptionalHistoryControl(context);
      let suspensionId: number | undefined;
      let committed = false;

      try {
        if (history) {
          suspensionId = await history.suspendHistory({
            documentID: target.id,
            name: `痕迹AI 铺开 ${prepared.length} 张画板`,
          });
        }

        let ctx = await ensureArtboardDocumentInModal(target);
        const results: PlaceImageToArtboardResult[] = [];
        let exceedsPsdWarning = false;

        for (const item of prepared) {
          checkCancelled();
          const step = await placePreparedItemInModal(target, item, ctx);
          results.push(step.result);
          ctx = step.nextCtx;
          if (step.result.exceedsPsdWarning) exceedsPsdWarning = true;
        }

        if (wasActiveDoc && results.length > 0) {
          try {
            await action.batchPlay([fitOnScreenDescriptor()], {
              synchronousExecution: true,
            });
          } catch {
            // Non-fatal viewport convenience.
          }
        }

        checkCancelled();
        if (history && suspensionId !== undefined) {
          await history.resumeHistory(suspensionId, true);
          suspensionId = undefined;
        }
        committed = true;
        return { results, exceedsPsdWarning };
      } finally {
        if (!committed && history && suspensionId !== undefined) {
          try {
            await history.resumeHistory(suspensionId, false);
          } catch {
            // Preserve original error.
          }
        }
        if (
          !wasActiveDoc &&
          previousDoc &&
          app.documents.find((doc) => doc.id === previousDoc.id)
        ) {
          app.activeDocument = previousDoc;
        }
      }
    });
  } finally {
    for (const item of prepared) {
      await removeImageTempFile(item.file);
    }
  }
}
