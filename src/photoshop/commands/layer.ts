import { app, action, fs, formats, imaging } from "../host";
import { photoshop } from "../../globals";
import { runInModal } from "../modal";
import { uint8ArrayToBase64 } from "../../infrastructure/comfyui/png-encoder";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import {
  alignSmartObjectToFullBounds,
  SmartObjectMetricsUnavailableError,
  type SmartObjectFitMode,
} from "./place-file-layer";
import { queryArtboardContext } from "../queries/artboards";
import { selectLayerByIdDescriptor } from "../batch-play/artboard";
import { nestLayerInArtboardOrTop } from "./artboard";
import { readImageBytes } from "../../infrastructure/network/read-image";
import { isAllowedLayerImageUrl } from "../../infrastructure/filesystem/layer-stack-files";
import { getComfyAllowedHttpOrigins } from "../../infrastructure/comfyui";
import { base64ToArrayBuffer } from "../../shared/utils";
import {
  chooseFitModeForMedia,
  detectCorruptOrNonImagePayload,
  parseAnyDataUrl,
  prepareMediaBytesForPlacement,
  type InspectedImageMedia,
} from "../../core/media/image-inspection";
import { convertSrgbPngForTargetProfile } from "../../core/media/srgb-tagging";
import { getLayerColor } from "../../infrastructure/storage";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import { registrationPlacement } from "../../core/registration";
import { t } from "../../i18n";
import {
  computeEraseExpandPixels,
  isValidEraseRevealMask,
  resampleGrayscaleMask,
  type EraseRevealMask,
} from "../../tools/erase/geometry";
import type { SelectionBounds } from "../queries/selection";

type PsDoc = NonNullable<typeof app.activeDocument>;
type LayerBoundsLike = {
  bounds: { left: number; right: number; top: number; bottom: number };
};
type LayerNodeLike = {
  id: number;
  name: string;
  visible?: boolean;
  bounds?: {
    left: number;
    right: number;
    top: number;
    bottom: number;
    width?: number;
    height?: number;
  };
  layers?: readonly LayerNodeLike[];
  move?: (relative: unknown, placement: unknown) => Promise<void> | void;
  delete?: () => Promise<void> | void;
};
interface HistoryControl {
  suspendHistory(options: { documentID: number; name: string }): Promise<number>;
  resumeHistory(suspensionID: number, commit: boolean): Promise<void>;
}
type Region = Pick<SelectionBounds, "left" | "top" | "width" | "height">;
export type MaskMode = "auto" | "selection" | "hidden" | "none";
export type PlacedLayerFinalizer = (layerId: number) => Promise<void>;
export type PlacedMediaInfo = InspectedImageMedia;
export interface PreparedPlacementMedia {
  bytes: Uint8Array;
  media: PlacedMediaInfo;
  documentMode?: unknown;
  documentBounds?: { width: number; height: number } | null;
}
export interface PreparedPlacementOverride {
  overrideBytes?: Uint8Array;
  overrideExtension?: string;
}
export interface PlacedLayerModalContext {
  executionContext: unknown;
  markSelectionCleared: () => void;
}
export interface EraseRevealOptions {
  revealMask?: EraseRevealMask | null;
  requireRevealMask?: boolean;
  onMediaInspected?: (media: PlacedMediaInfo) => void;
  /** Runs outside `executeAsModal` after image bytes are downloaded and inspected.
   * May optionally return pre-baked replacement bytes/extension to place directly. */
  prepareBeforeModal?: (
    payload: PreparedPlacementMedia,
  ) =>
    | Promise<PreparedPlacementOverride | void>
    | PreparedPlacementOverride
    | void;
  /** Runs inside `executeAsModal` right before `finalizeBeforeCommit`. */
  onModalEntered?: (context: PlacedLayerModalContext) => void;
  /** Override automatic fit mode (e.g. `"contain"` for explicit cross-ratio outputs on current canvas). */
  fitMode?: SmartObjectFitMode;
  /** Explicit owning artboard ID so placement stays inside that artboard even with superset overhangs. */
  targetArtboardId?: number | null;
  isCancelled?: () => boolean;
}

let activeModalDepth = 0;

async function runInModalOrCurrent<T>(
  commandName: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (activeModalDepth > 0) {
    return operation();
  }
  return runInModal(commandName, () => operation());
}

function readTargetDocumentPreview(documentId?: number): {
  documentMode?: unknown;
  colorProfileName?: string;
  documentBounds: { width: number; height: number } | null;
} {
  try {
    const doc = getDocumentById(documentId);
    if (!doc) return { documentBounds: null };
    let documentMode: unknown;
    try {
      documentMode = (doc as { mode?: unknown }).mode;
    } catch {
      documentMode = undefined;
    }
    let colorProfileName: string | undefined;
    try {
      const rawProfile = (doc as { colorProfileName?: unknown })
        .colorProfileName;
      if (typeof rawProfile === "string" && rawProfile.trim()) {
        colorProfileName = rawProfile;
      }
    } catch {
      colorProfileName = undefined;
    }
    const width =
      typeof doc.width === "number" && Number.isFinite(doc.width) && doc.width > 0
        ? doc.width
        : 0;
    const height =
      typeof doc.height === "number" &&
      Number.isFinite(doc.height) &&
      doc.height > 0
        ? doc.height
        : 0;
    return {
      documentMode,
      colorProfileName,
      documentBounds: width > 0 && height > 0 ? { width, height } : null,
    };
  } catch {
    return { documentBounds: null };
  }
}

function getDocumentById(documentId?: number): PsDoc | null {
  if (!documentId) return app.activeDocument || null;
  return app.documents.find((doc) => doc.id === documentId) || null;
}

function collectLayerIds(
  layers: readonly LayerNodeLike[] | undefined,
  ids = new Set<number>(),
): Set<number> {
  if (!layers) return ids;
  for (const layer of layers) {
    if (typeof layer?.id === "number") {
      ids.add(layer.id);
    }
    if (Array.isArray(layer?.layers) && layer.layers.length > 0) {
      collectLayerIds(layer.layers, ids);
    }
  }
  return ids;
}

function findLayerById(
  layers: readonly LayerNodeLike[] | undefined,
  layerId: number,
): LayerNodeLike | null {
  if (!layers) return null;
  for (const layer of layers) {
    if (layer?.id === layerId) return layer;
    if (Array.isArray(layer?.layers) && layer.layers.length > 0) {
      const nested = findLayerById(layer.layers, layerId);
      if (nested) return nested;
    }
  }
  return null;
}

function getHistoryControl(executionContext: unknown): HistoryControl {
  const hostControl = (
    executionContext as { hostControl?: Partial<HistoryControl> } | undefined
  )?.hostControl;
  if (
    !hostControl ||
    typeof hostControl.suspendHistory !== "function" ||
    typeof hostControl.resumeHistory !== "function"
  ) {
    throw new Error("Photoshop history control is unavailable");
  }
  return hostControl as HistoryControl;
}

type BatchPlayCommand = { _obj: string; [k: string]: unknown };

/** "Make reveal-selection mask" + optional feather, assuming the desired
 *  selection is already active. Shared tail for `applySelectionMask`
 *  (selection contracted first, softening a clean rectangle) and the erase
 *  reveal mask (selection expanded first instead, see below). */
function buildMaskAndFeatherCommands(
  featherRadius?: number,
): BatchPlayCommand[] {
  const commands: BatchPlayCommand[] = [
    {
      _obj: "make",
      new: { _class: "channel" },
      at: { _ref: "channel", _enum: "channel", _value: "mask" },
      using: { _enum: "userMaskEnabled", _value: "revealSelection" },
      _isCommand: true,
    },
  ];

  if (featherRadius && featherRadius > 0) {
    commands.push({
      _obj: "set",
      _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
      to: {
        _obj: "layer",
        userMaskFeather: { _unit: "pixelsUnit", _value: featherRadius },
      },
      _isCommand: true,
    });
  }

  return commands;
}

async function applySelectionMask(featherRadius?: number): Promise<void> {
  const commands: BatchPlayCommand[] = [
    {
      _obj: "set",
      _target: [{ _ref: "channel", _property: "selection" }],
      to: { _ref: "channel", _enum: "channel", _value: "transparencyEnum" },
      _isCommand: true,
    },
  ];

  if (featherRadius && featherRadius > 0) {
    commands.push({
      _obj: "contract",
      by: { _unit: "pixelsUnit", _value: featherRadius * 2 },
      selectionModifyEffectAtCanvasBounds: false,
      _isCommand: true,
    });
  }

  commands.push(...buildMaskAndFeatherCommands(featherRadius), {
    _obj: "set",
    _target: [{ _ref: "channel", _property: "selection" }],
    to: { _enum: "ordinal", _value: "none" },
    _isCommand: true,
  });

  const results = await action.batchPlay(commands, {
    synchronousExecution: true,
  });
  assertBatchPlaySucceeded(results, {
    expectedCount: commands.length,
    fallbackMessage: "Failed to apply selection mask",
  });
}

/** Reveal-selection mask sourced from a *different* layer's painted shape
 *  (the erase stencil), instead of the placed layer itself.
 *  Expands the selection outward a little before feathering — unlike
 *  `applySelectionMask`'s contract — so the erase result fully covers what
 *  the user painted instead of leaving a sliver of unprocessed pixels right
 *  at the brush edge; the feather then softens the outer boundary. Deletes
 *  the source layer afterward — its only purpose is supplying this mask. */
async function applyRevealMaskFromLayer(
  doc: PsDoc,
  sourceLayer: LayerNodeLike,
  featherRadius?: number,
): Promise<void> {
  await doc.selection.load(
    sourceLayer as unknown as Parameters<typeof doc.selection.load>[0],
  );

  const bounds = sourceLayer.bounds;
  const boundsWidth = bounds
    ? (bounds.width ?? bounds.right - bounds.left)
    : 0;
  const boundsHeight = bounds
    ? (bounds.height ?? bounds.bottom - bounds.top)
    : 0;
  const expandPixels = computeEraseExpandPixels(boundsWidth, boundsHeight);
  await doc.selection.expand(expandPixels, false);

  const maskCommands = buildMaskAndFeatherCommands(featherRadius);
  const results = await action.batchPlay(maskCommands, {
    synchronousExecution: true,
  });
  assertBatchPlaySucceeded(results, {
    expectedCount: maskCommands.length,
    fallbackMessage: "Failed to apply erase reveal mask",
  });
  await doc.selection.deselect?.();
  if (typeof sourceLayer.delete === "function") {
    await sourceLayer.delete();
  }
}

/**
 * Reconstruct the exact erase reveal mask from a persisted 8-bit grayscale
 * `EraseRevealMask` using Photoshop 25.0.0+ native Imaging + Selection APIs.
 * Fails closed when document dimensions or mask bytes do not match.
 */
async function applyRevealMaskFromData(
  doc: PsDoc,
  mask: EraseRevealMask,
  featherRadius?: number,
): Promise<void> {
  if (!isValidEraseRevealMask(mask)) {
    throw new Error("Erase reveal mask is missing or corrupted");
  }
  if (doc.width !== mask.documentWidth || doc.height !== mask.documentHeight) {
    throw new Error(
      `Target document dimensions (${doc.width}x${doc.height}) do not match erase mask (${mask.documentWidth}x${mask.documentHeight})`,
    );
  }
  if (
    typeof imaging?.createImageDataFromBuffer !== "function" ||
    typeof imaging?.putSelection !== "function"
  ) {
    throw new Error("Photoshop Imaging API putSelection is unavailable");
  }

  const targetLeft = Math.round(mask.bounds.left);
  const targetTop = Math.round(mask.bounds.top);
  const targetWidth = Math.max(1, Math.round(mask.bounds.width));
  const targetHeight = Math.max(1, Math.round(mask.bounds.height));
  if (
    targetLeft < 0 ||
    targetTop < 0 ||
    targetLeft + targetWidth > doc.width ||
    targetTop + targetHeight > doc.height
  ) {
    throw new Error("Erase reveal mask bounds exceed target document");
  }

  const pixels = resampleGrayscaleMask(
    mask.data,
    mask.width,
    mask.height,
    targetWidth,
    targetHeight,
  );
  const imageData = await imaging.createImageDataFromBuffer(pixels, {
    width: targetWidth,
    height: targetHeight,
    components: 1,
    chunky: false,
    colorSpace: "Grayscale",
    colorProfile: "Gray Gamma 2.2",
  });
  try {
    await imaging.putSelection({
      documentID: doc.id,
      imageData,
      replace: true,
      targetBounds: {
        left: targetLeft,
        top: targetTop,
        width: targetWidth,
        height: targetHeight,
      },
      commandName: "Restore Erase Selection",
    });
    if (mask.expandPixels > 0) {
      await doc.selection.expand(mask.expandPixels, false);
    }
    const maskCommands = buildMaskAndFeatherCommands(featherRadius);
    const results = await action.batchPlay(maskCommands, {
      synchronousExecution: true,
    });
    assertBatchPlaySucceeded(results, {
      expectedCount: maskCommands.length,
      fallbackMessage: "Failed to apply restored erase reveal mask",
    });
    await doc.selection.deselect?.();
  } finally {
    await imageData.dispose();
  }
}

async function activateBrushWithWhiteForeground(): Promise<void> {
  try {
    await action.batchPlay(
      [
        {
          _obj: "set",
          _target: [{ _ref: "application", _property: "foregroundColor" }],
          to: { _obj: "RGBColor", red: 255, grain: 255, blue: 255 },
          _isCommand: true,
        },
        {
          _obj: "select",
          _target: [{ _ref: "paintbrushTool" }],
          _isCommand: true,
        },
      ],
      { synchronousExecution: true },
    );
  } catch (e) {
    console.warn("[Layer] Failed to activate brush tool after hidden mask:", e);
  }
}

async function deselectSelectionInModal(): Promise<void> {
  try {
    await action.batchPlay(
      [
        {
          _obj: "set",
          _target: [{ _ref: "channel", _property: "selection" }],
          to: { _enum: "ordinal", _value: "none" },
          _isCommand: true,
        },
      ],
      { synchronousExecution: true },
    );
  } catch {
    // Best-effort marching-ants cleanup; never fail a completed placement.
  }
}

async function applyHiddenMask(): Promise<void> {
  const results = await action.batchPlay(
    [
      {
        _obj: "make",
        new: { _class: "channel" },
        at: { _ref: "channel", _enum: "channel", _value: "mask" },
        using: { _enum: "userMaskEnabled", _value: "hideAll" },
        _isCommand: true,
      },
    ],
    { synchronousExecution: true },
  );
  assertBatchPlaySucceeded(results, {
    expectedCount: 1,
    fallbackMessage: "Failed to apply hidden mask",
  });

  await deselectSelectionInModal();
  await activateBrushWithWhiteForeground();
}

/** Center a layer within a region using its (post-scale) bounds. */
async function centerLayerToRegion(
  layer: LayerBoundsLike,
  region: Region,
): Promise<void> {
  const layerBounds = layer.bounds;
  const layerWidth = layerBounds.right - layerBounds.left;
  const layerHeight = layerBounds.bottom - layerBounds.top;

  const regionCenterX = region.left + region.width / 2;
  const regionCenterY = region.top + region.height / 2;

  const layerCenterX = layerBounds.left + layerWidth / 2;
  const layerCenterY = layerBounds.top + layerHeight / 2;

  const offsetX = regionCenterX - layerCenterX;
  const offsetY = regionCenterY - layerCenterY;

  console.log(
    `[Layer] Centering: offset (${offsetX.toFixed(2)}, ${offsetY.toFixed(2)})`,
  );

  const results = await action.batchPlay(
    [
      {
        _obj: "move",
        _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
        to: {
          _obj: "offset",
          horizontal: { _unit: "pixelsUnit", _value: offsetX },
          vertical: { _unit: "pixelsUnit", _value: offsetY },
        },
        _isCommand: true,
      },
    ],
    { synchronousExecution: true },
  );
  assertBatchPlaySucceeded(results, {
    expectedCount: 1,
    fallbackMessage: "Failed to center placed layer",
  });
}

/** Scale a layer to fit/cover a region, then center it. Prefers Smart Object
 * full embedded canvas bounds (`smartObjectMore`) so transparent padding and
 * vector artboards are preserved instead of stretched by trimmed `layer.bounds`. */
async function resizeLayerToRegion(
  doc: PsDoc,
  layer: LayerNodeLike,
  region: Region,
  fitMode: SmartObjectFitMode = "cover",
): Promise<void> {
  if (typeof layer.id === "number") {
    try {
      await alignSmartObjectToFullBounds(doc, layer.id, region, { fitMode });
      return;
    } catch (error) {
      if (!(error instanceof SmartObjectMetricsUnavailableError)) {
        throw error;
      }
      // Fall back to layer.bounds only when smartObjectMore metrics are unavailable.
    }
  }

  const layerBounds = layer.bounds;
  if (!layerBounds) return;
  const layerWidth = layerBounds.right - layerBounds.left;
  const layerHeight = layerBounds.bottom - layerBounds.top;
  if (layerWidth <= 0 || layerHeight <= 0) {
    // Fully transparent layer has zero trimmed bounds; avoid NaN/Infinity transforms.
    return;
  }

  console.log(
    `[Layer] Region: ${region.width}x${region.height}, Layer: ${layerWidth}x${layerHeight}`,
  );

  const scaleX = (region.width / layerWidth) * 100;
  const scaleY = (region.height / layerHeight) * 100;
  const uniformScale =
    fitMode === "contain"
      ? Math.min(scaleX, scaleY)
      : Math.max(scaleX, scaleY);
  const widthPct = fitMode === "exact" ? scaleX : uniformScale;
  const heightPct = fitMode === "exact" ? scaleY : uniformScale;

  console.log(`[Layer] Scaling by: ${widthPct.toFixed(2)}%x${heightPct.toFixed(2)}%`);

  const results = await action.batchPlay(
    [
      {
        _obj: "transform",
        _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
        freeTransformCenterState: {
          _enum: "quadCenterState",
          _value: "QCSAverage",
        },
        width: { _unit: "percentUnit", _value: widthPct },
        height: { _unit: "percentUnit", _value: heightPct },
        interfaceIconFrameDimmed: {
          _enum: "interpolationType",
          _value: "bicubicSmoother",
        },
        _isCommand: true,
      },
    ],
    { synchronousExecution: true },
  );
  assertBatchPlaySucceeded(results, {
    expectedCount: 1,
    fallbackMessage: "Failed to resize placed layer",
  });

  await centerLayerToRegion(layer as LayerBoundsLike, region);
}

interface PlacementTransactionOptions {
  imageUrl: string;
  selectionBounds: Region | null;
  layerName?: string;
  featherRadius?: number;
  targetDocumentId?: number;
  maskMode: MaskMode;
  revealFromLayerId?: number | null;
  revealMask?: EraseRevealMask | null;
  requireRevealMask?: boolean;
  deferRegionPlacement: boolean;
  finalizeBeforeCommit?: PlacedLayerFinalizer;
  onMediaInspected?: (media: PlacedMediaInfo) => void;
  prepareBeforeModal?: (
    payload: PreparedPlacementMedia,
  ) =>
    | Promise<PreparedPlacementOverride | void>
    | PreparedPlacementOverride
    | void;
  onModalEntered?: (context: PlacedLayerModalContext) => void;
  fitMode?: SmartObjectFitMode;
  targetArtboardId?: number | null;
  isCancelled?: () => boolean;
  replaceLayerId?: number;
}

async function executeImagePlacement(
  options: PlacementTransactionOptions,
): Promise<number> {
  const startedAt = Date.now();
  const {
    imageUrl,
    selectionBounds,
    layerName,
    featherRadius,
    targetDocumentId,
    maskMode,
    revealFromLayerId,
    revealMask,
    requireRevealMask,
    deferRegionPlacement,
    finalizeBeforeCommit,
    onMediaInspected,
    prepareBeforeModal,
    onModalEntered,
    fitMode,
    targetArtboardId: explicitTargetArtboardId,
    isCancelled,
    replaceLayerId,
  } = options;

  if (isCancelled?.()) {
    throw new Error("Cancelled");
  }
  if (!imageUrl) {
    throw new Error("placeImageToSelection received undefined imageUrl");
  }
  if (
    requireRevealMask &&
    revealFromLayerId == null &&
    !isValidEraseRevealMask(revealMask)
  ) {
    throw new Error("Erase reveal mask is missing or corrupted");
  }
  console.log(
    "placeImageToSelection called with:",
    typeof imageUrl,
    String(imageUrl).substring(0, 50) + "...",
  );

  let rawBytes: Uint8Array;
  let mimeHint: string | undefined;
  if (/^https?:\/\//i.test(imageUrl) || imageUrl.startsWith("blob:")) {
    const allowedOrigins = getComfyAllowedHttpOrigins();
    if (!isAllowedLayerImageUrl(imageUrl, allowedOrigins)) {
      throw new Error("Invalid image source URL");
    }
    const fetched = await readImageBytes(imageUrl, { isCancelled });
    if (
      fetched.finalUrl &&
      fetched.finalUrl !== imageUrl &&
      !isAllowedLayerImageUrl(fetched.finalUrl, allowedOrigins)
    ) {
      throw new Error("Invalid redirected image source URL");
    }
    rawBytes = new Uint8Array(fetched.data);
    mimeHint = fetched.mimeType;
  } else if (/^data:/i.test(imageUrl)) {
    const parsed = parseAnyDataUrl(imageUrl);
    if (!parsed) {
      throw new Error("Unsupported data URL image encoding");
    }
    rawBytes = parsed.bytes;
    mimeHint = parsed.mimeType;
  } else {
    rawBytes = new Uint8Array(base64ToArrayBuffer(imageUrl));
  }
  if (isCancelled?.()) {
    throw new Error("Cancelled");
  }
  if (!rawBytes.byteLength) {
    throw new Error("Image source is empty");
  }

  const { bytes: safeBytes, media } = prepareMediaBytesForPlacement(
    rawBytes,
    mimeHint,
  );
  const corruptReason = detectCorruptOrNonImagePayload(safeBytes, media);
  if (corruptReason) {
    throw new Error(corruptReason);
  }
  onMediaInspected?.(media);
  let bytesToWrite = safeBytes;
  let extensionToWrite: string = media.extension;
  if (prepareBeforeModal) {
    const preview = readTargetDocumentPreview(targetDocumentId);
    const preparedOverride = await prepareBeforeModal({
      bytes: safeBytes,
      media,
      documentMode: preview.documentMode,
      documentBounds: preview.documentBounds,
    });
    if (isCancelled?.()) {
      throw new Error("Cancelled");
    }
    if (
      preparedOverride &&
      preparedOverride.overrideBytes &&
      preparedOverride.overrideBytes.byteLength > 0
    ) {
      bytesToWrite = preparedOverride.overrideBytes;
      if (preparedOverride.overrideExtension) {
        const sanitizedExt = preparedOverride.overrideExtension
          .replace(/^\.+/, "")
          .replace(/[^a-zA-Z0-9]/g, "")
          .toLowerCase();
        if (sanitizedExt) {
          extensionToWrite = sanitizedExt;
        }
      }
    }
  }

  const desktopPlaceCompound = (
    photoshop as unknown as {
      __henjiPlaceCompound?: (req: {
        documentId: number;
        imageBase64?: string;
        imageBytes?: Uint8Array;
        extension: string;
        bounds: [number, number, number, number];
        fitMode: SmartObjectFitMode;
        layerName: string;
        layerColor?: string;
        historyName: string;
        maskMode: MaskMode;
        feather?: number;
        maskBase64?: string;
        maskBytes?: Uint8Array;
        maskWidth?: number;
        maskHeight?: number;
        maskBounds?: [number, number, number, number];
        expandPixels?: number;
        replaceLayerId?: number;
        artboardId?: number;
        clearSelection: boolean;
        restorePreviousDoc: boolean;
      }) => Promise<{ layerId: number }>;
    }
  )?.__henjiPlaceCompound;

  if (
    typeof desktopPlaceCompound === "function" &&
    !deferRegionPlacement &&
    !finalizeBeforeCommit &&
    revealFromLayerId == null
  ) {
    let fastLayerId: number | null = null;
    await runInModal(t("progress_placing_generated_image"), async () => {
      activeModalDepth += 1;
      try {
        const doc = getDocumentById(targetDocumentId);
        if (!doc) throw new Error("No active document");
        const previousActiveDoc = app.activeDocument;
        const targetBounds: Region = selectionBounds ?? {
          left: 0,
          top: 0,
          width: doc.width,
          height: doc.height,
        };
        let targetArtboardId: number | undefined =
          !replaceLayerId && explicitTargetArtboardId != null
            ? explicitTargetArtboardId
            : undefined;
        if (!replaceLayerId && targetArtboardId == null && selectionBounds) {
          const abCtx = await queryArtboardContext(doc.id).catch(() => null);
          if (abCtx?.isArtboardDocument && abCtx.artboards.length > 0) {
            const sRight = selectionBounds.left + selectionBounds.width;
            const sBottom = selectionBounds.top + selectionBounds.height;
            let bestAb = abCtx.activeArtboard;
            let bestArea = 0;
            for (const ab of abCtx.artboards) {
              const w =
                Math.min(ab.bounds.right, sRight) -
                Math.max(ab.bounds.left, selectionBounds.left);
              const h =
                Math.min(ab.bounds.bottom, sBottom) -
                Math.max(ab.bounds.top, selectionBounds.top);
              if (w > 0 && h > 0 && w * h > bestArea) {
                bestArea = w * h;
                bestAb = ab;
              }
            }
            if (bestAb) targetArtboardId = bestAb.id;
          }
        }
        const finalName = layerName
          ? layerName.substring(0, 600).trim()
          : `AI_Gen_${Date.now()}`;
        const layerColor = getLayerColor();
        const effectiveMaskMode: MaskMode =
          revealMask != null
            ? "none"
            : maskMode === "selection" &&
                (media.hasMeaningfulAlpha || media.isVector)
              ? "none"
              : maskMode;

        let maskBase64: string | undefined;
        let maskBytes: Uint8Array | undefined;
        let maskWidth: number | undefined;
        let maskHeight: number | undefined;
        let maskBounds: [number, number, number, number] | undefined;
        let expandPixels: number | undefined;
        const useNativeBinaryPlace =
          typeof (
            globalThis as { __HENJI_NATIVE_PS_PLACE__?: unknown }
          ).__HENJI_NATIVE_PS_PLACE__ === "function";
        if (revealMask != null) {
          if (!isValidEraseRevealMask(revealMask)) {
            throw new Error("Erase reveal mask is missing or corrupted");
          }
          const docW = Math.max(1, Math.round(doc.width));
          const docH = Math.max(1, Math.round(doc.height));
          const tLeft = Math.max(0, Math.min(docW - 1, Math.round(revealMask.bounds.left)));
          const tTop = Math.max(0, Math.min(docH - 1, Math.round(revealMask.bounds.top)));
          const tRight = Math.max(
            tLeft + 1,
            Math.min(docW, Math.round(revealMask.bounds.left + revealMask.bounds.width)),
          );
          const tBottom = Math.max(
            tTop + 1,
            Math.min(docH, Math.round(revealMask.bounds.top + revealMask.bounds.height)),
          );
          const tW = Math.max(1, tRight - tLeft);
          const tH = Math.max(1, tBottom - tTop);
          const resampled = resampleGrayscaleMask(
            revealMask.data,
            revealMask.width,
            revealMask.height,
            tW,
            tH,
          );
          if (useNativeBinaryPlace) {
            maskBytes = resampled;
          } else {
            maskBase64 = uint8ArrayToBase64(resampled);
          }
          maskWidth = tW;
          maskHeight = tH;
          maskBounds = [tLeft, tTop, tLeft + tW, tTop + tH];
          expandPixels = revealMask.expandPixels;
        }

        const res = await desktopPlaceCompound({
          documentId: doc.id,
          ...(useNativeBinaryPlace
            ? { imageBytes: bytesToWrite }
            : { imageBase64: uint8ArrayToBase64(bytesToWrite) }),
          extension: extensionToWrite,
          bounds: [
            targetBounds.left,
            targetBounds.top,
            targetBounds.left + targetBounds.width,
            targetBounds.top + targetBounds.height,
          ],
          fitMode:
            fitMode ??
            (selectionBounds
              ? chooseFitModeForMedia(media, selectionBounds)
              : "contain"),
          layerName: finalName,
          layerColor: layerColor && layerColor !== "none" ? layerColor : undefined,
          historyName: t("history_place_generated_image"),
          maskMode: effectiveMaskMode,
          feather: featherRadius,
          maskBase64,
          maskBytes,
          maskWidth,
          maskHeight,
          maskBounds,
          expandPixels,
          replaceLayerId,
          artboardId: targetArtboardId,
          clearSelection: true,
          restorePreviousDoc: Boolean(
            previousActiveDoc && previousActiveDoc.id !== doc.id,
          ),
        });
        fastLayerId = res.layerId;
      } finally {
        activeModalDepth = Math.max(0, activeModalDepth - 1);
      }
    });
    if (fastLayerId == null) {
      throw new Error("Failed to verify newly placed layer in target document");
    }
    recordDiagnostic("place", "image_placed", {
      format: media.format,
      size:
        media.width && media.height
          ? `${media.width}x${media.height}`
          : undefined,
      hasAlphaChannel: media.hasAlphaChannel,
      hasMeaningfulAlpha: media.hasMeaningfulAlpha,
      isVector: media.isVector,
      deferred: false,
      maskMode,
      replaced: Boolean(replaceLayerId),
      ms: Date.now() - startedAt,
    });
    return fastLayerId;
  }

  if (
    typeof desktopPlaceCompound !== "function" &&
    extensionToWrite === "png"
  ) {
    const targetProfileName =
      readTargetDocumentPreview(targetDocumentId).colorProfileName;
    if (targetProfileName) {
      bytesToWrite = convertSrgbPngForTargetProfile(
        bytesToWrite,
        targetProfileName,
      );
    }
  }

  const tempFolder = await fs.getTemporaryFolder();
  const tempFileName = `gen_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${extensionToWrite}`;
  const tempFile = await tempFolder.createFile(tempFileName, {
    overwrite: true,
  });
  let createdLayerId: number | null = null;

  try {
    const binaryBuffer =
      bytesToWrite.byteOffset === 0 &&
      bytesToWrite.byteLength === bytesToWrite.buffer.byteLength
        ? bytesToWrite.buffer
        : bytesToWrite.buffer.slice(
            bytesToWrite.byteOffset,
            bytesToWrite.byteOffset + bytesToWrite.byteLength,
          );
    await tempFile.write(binaryBuffer, { format: formats.binary });

    await runInModal(
      t("progress_placing_generated_image"),
      async (executionContext) => {
        activeModalDepth += 1;
        const doc = getDocumentById(targetDocumentId);
        if (!doc) {
          activeModalDepth = Math.max(0, activeModalDepth - 1);
          throw new Error("No active document");
        }
        const previousActiveDoc = app.activeDocument;

        let history: HistoryControl | null = null;
        let suspensionID: number | null = null;
        let historyClosed = false;
        try {
          if (app.activeDocument?.id !== doc.id) {
            app.activeDocument = doc;
          }
          if (app.activeDocument?.id !== doc.id) {
            throw new Error("Failed to activate target document");
          }

          history = getHistoryControl(executionContext);
          const docLayers = doc.layers as unknown as readonly LayerNodeLike[];
          const oldLayerToReplace =
            replaceLayerId != null
              ? findLayerById(docLayers, replaceLayerId)
              : null;
          if (replaceLayerId != null && !oldLayerToReplace) {
            console.warn(
              `[replaceLayerContent] Layer with ID ${replaceLayerId} not found, creating new layer`,
            );
          } else if (oldLayerToReplace) {
            console.log(
              `[replaceLayerContent] Replacing layer: ${oldLayerToReplace.name} (ID: ${replaceLayerId})`,
            );
          }

          const existingLayerIds = collectLayerIds(docLayers);
          const previousActiveLayerIds = new Set(
            (doc.activeLayers ?? [])
              .map((layer) => layer?.id)
              .filter((id): id is number => typeof id === "number"),
          );

          if (isCancelled?.()) throw new Error("Cancelled");
          suspensionID = await history.suspendHistory({
            documentID: doc.id,
            name: t("history_place_generated_image"),
          });

          // Select `oldLayerToReplace` before `placeEvent` so the newly placed layer lands
          // directly above the replaced layer (preserving exact Z-order and group/artboard
          // membership even if the user clicked another layer while waiting).
          if (oldLayerToReplace) {
            try {
              const selectRes = await action.batchPlay(
                [selectLayerByIdDescriptor(oldLayerToReplace.id)],
                { synchronousExecution: true },
              );
              const first = Array.isArray(selectRes)
                ? (selectRes[0] as { _obj?: string; message?: string } | undefined)
                : undefined;
              if (first?._obj === "error") {
                console.warn(
                  `[replaceLayerContent] Could not select layer ${oldLayerToReplace.id} before placement:`,
                  first.message,
                );
              }
            } catch (selectErr) {
              console.warn(
                `[replaceLayerContent] Failed to select layer ${oldLayerToReplace.id} before placement:`,
                selectErr,
              );
            }
          } else if (explicitTargetArtboardId != null) {
            // Explicitly select the requested owning artboard before `placeEvent` so layers
            // with outpaint superset overhang never land outside or in a sibling artboard.
            await action
              .batchPlay([selectLayerByIdDescriptor(explicitTargetArtboardId)], {
                synchronousExecution: true,
              })
              .catch(() => {});
          } else if (selectionBounds) {
            // On Artboard documents, select the owning artboard (matched by `selectionBounds`)
            // before `placeEvent` when not replacing an existing layer so background completions
            // never get clipped inside whichever artboard the user clicked while waiting.
            const abCtx = await queryArtboardContext(doc.id).catch(() => null);
            if (abCtx?.isArtboardDocument && abCtx.artboards.length > 0) {
              const sRight = selectionBounds.left + selectionBounds.width;
              const sBottom = selectionBounds.top + selectionBounds.height;
              let bestAb = abCtx.activeArtboard;
              let bestArea = 0;
              for (const ab of abCtx.artboards) {
                const w = Math.min(ab.bounds.right, sRight) - Math.max(ab.bounds.left, selectionBounds.left);
                const h = Math.min(ab.bounds.bottom, sBottom) - Math.max(ab.bounds.top, selectionBounds.top);
                if (w > 0 && h > 0 && w * h > bestArea) {
                  bestArea = w * h;
                  bestAb = ab;
                }
              }
              if (bestAb && bestAb.id !== abCtx.activeArtboard?.id) {
                await action.batchPlay([selectLayerByIdDescriptor(bestAb.id)], {
                  synchronousExecution: true,
                }).catch(() => {});
              }
            }
          }

          const fileToken = await fs.createSessionToken(tempFile);

          const placeResults = await action.batchPlay(
            [
              {
                _obj: "placeEvent",
                null: { _path: fileToken, _kind: "local" },
                freeTransformCenterState: {
                  _enum: "quadCenterState",
                  _value: "QCSAverage",
                },
                offset: {
                  _obj: "offset",
                  horizontal: { _unit: "pixelsUnit", _value: 0 },
                  vertical: { _unit: "pixelsUnit", _value: 0 },
                },
                _isCommand: true,
                _options: { dialogOptions: "dontDisplay" },
              },
            ],
            { synchronousExecution: true },
          );
          assertBatchPlaySucceeded(placeResults, {
            expectedCount: 1,
            fallbackMessage: "Photoshop failed to place generated image",
          });

          const currentDoc = getDocumentById(doc.id);
          if (!currentDoc || app.activeDocument?.id !== doc.id) {
            throw new Error("Target document changed during image placement");
          }

          const newLayer = currentDoc.activeLayers?.[0] as
            | LayerNodeLike
            | undefined;
          const postPlacementLayers =
            currentDoc.layers as unknown as readonly LayerNodeLike[];
          if (
            !newLayer ||
            typeof newLayer.id !== "number" ||
            existingLayerIds.has(newLayer.id) ||
            previousActiveLayerIds.has(newLayer.id) ||
            !findLayerById(postPlacementLayers, newLayer.id)
          ) {
            throw new Error(
              "Failed to verify newly placed layer in target document",
            );
          }

          const finalName = layerName
            ? layerName.substring(0, 600).trim()
            : `AI_Gen_${Date.now()}`;
          newLayer.name = finalName;
          console.log(`[Layer] Created layer: ${newLayer.name}`);
          createdLayerId = newLayer.id;

          const layerColor = getLayerColor();
          if (layerColor && layerColor !== "none") {
            const colorResults = await action.batchPlay(
              [
                {
                  _obj: "set",
                  _target: [
                    { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
                  ],
                  to: {
                    _obj: "layer",
                    color: { _enum: "color", _value: layerColor },
                  },
                  _isCommand: true,
                },
              ],
              { synchronousExecution: true },
            );
            assertBatchPlaySucceeded(colorResults, {
              expectedCount: 1,
              fallbackMessage: "Failed to set placed layer color",
            });
            console.log(`[Layer] Set color: ${layerColor}`);
          }

          if (selectionBounds && !deferRegionPlacement) {
            await resizeLayerToRegion(
              currentDoc,
              newLayer,
              selectionBounds,
              fitMode ?? chooseFitModeForMedia(media, selectionBounds),
            );
          }

          let selectionCleared = false;
          if (
            revealFromLayerId != null ||
            revealMask != null ||
            requireRevealMask
          ) {
            const sourceLayer =
              revealFromLayerId != null
                ? findLayerById(postPlacementLayers, revealFromLayerId)
                : null;
            if (sourceLayer) {
              await applyRevealMaskFromLayer(
                currentDoc,
                sourceLayer,
                featherRadius,
              );
              selectionCleared = true;
            } else if (revealMask != null) {
              await applyRevealMaskFromData(
                currentDoc,
                revealMask,
                featherRadius,
              );
              selectionCleared = true;
            } else {
              throw new Error("Erase reveal mask is missing or corrupted");
            }
          } else if (maskMode === "selection") {
            // Skip transparencyEnum selection mask on transparent cutouts and vector
            // Smart Objects so soft alpha edges are never double-multiplied or eroded.
            if (!media.hasMeaningfulAlpha && !media.isVector) {
              await applySelectionMask(featherRadius);
              selectionCleared = true;
            }
          } else if (maskMode === "hidden") {
            await applyHiddenMask();
            selectionCleared = true;
          }

          if (finalizeBeforeCommit) {
            onModalEntered?.({
              executionContext,
              markSelectionCleared: () => {
                selectionCleared = true;
              },
            });
            await finalizeBeforeCommit(createdLayerId);
          }

          // Clear marching ants consistently after current-canvas placement
          // whenever no mask operation (or finalizer) already cleared it.
          if (!selectionCleared) {
            await deselectSelectionInModal();
          }

          const layersBeforeDelete =
            currentDoc.layers as unknown as readonly LayerNodeLike[];
          const placedLayerBeforeCommit = findLayerById(
            layersBeforeDelete,
            createdLayerId,
          );
          if (!placedLayerBeforeCommit) {
            throw new Error("Newly placed layer disappeared before commit");
          }

          // Guard against Photoshop auto-ejecting a transformed layer (e.g. outpaint strip
          // with superset margins extending beyond the artboard edge) onto the pasteboard.
          if (explicitTargetArtboardId != null && !oldLayerToReplace) {
            const ownerArtboard = findLayerById(
              layersBeforeDelete,
              explicitTargetArtboardId,
            );
            const alreadyInsideOwner = Boolean(
              ownerArtboard &&
                findLayerById(ownerArtboard.layers, createdLayerId),
            );
            if (ownerArtboard && !alreadyInsideOwner) {
              await nestLayerInArtboardOrTop(
                currentDoc,
                placedLayerBeforeCommit,
                { preferredArtboardId: explicitTargetArtboardId },
              );
            }
          }

          if (oldLayerToReplace && replaceLayerId != null) {
            const layerToDelete = findLayerById(
              layersBeforeDelete,
              replaceLayerId,
            );
            if (!layerToDelete || layerToDelete.id === createdLayerId) {
              throw new Error(
                `Failed to verify previous layer ${replaceLayerId} before deletion`,
              );
            }
            if (typeof layerToDelete.delete !== "function") {
              throw new Error(
                `Previous layer ${replaceLayerId} cannot be deleted`,
              );
            }
            await layerToDelete.delete();
            console.log(
              `[replaceLayerContent] Deleted old layer ID: ${replaceLayerId}`,
            );
          }

          if (isCancelled?.()) throw new Error("Cancelled");
          await history.resumeHistory(suspensionID, true);
          historyClosed = true;
        } catch (innerError) {
          recordDiagnostic("place", "image_place_error", {
            format: media.format,
            size:
              media.width && media.height
                ? `${media.width}x${media.height}`
                : undefined,
            hasAlphaChannel: media.hasAlphaChannel,
            hasMeaningfulAlpha: media.hasMeaningfulAlpha,
            isVector: media.isVector,
            deferred: deferRegionPlacement,
            ms: Date.now() - startedAt,
            error: innerError,
          });
          createdLayerId = null;
          if (history && suspensionID !== null && !historyClosed) {
            try {
              await history.resumeHistory(suspensionID, false);
              historyClosed = true;
            } catch (rollbackError) {
              console.warn(
                "[Layer] Failed to roll back placement history:",
                rollbackError,
              );
            }
          }
          throw innerError;
        } finally {
          activeModalDepth = Math.max(0, activeModalDepth - 1);
          if (
            previousActiveDoc &&
            previousActiveDoc.id !== doc.id &&
            app.documents.find((d) => d.id === previousActiveDoc.id)
          ) {
            app.activeDocument = previousActiveDoc;
          }
        }
      },
    );
  } finally {
    try {
      await tempFile.delete();
    } catch (e) {
      console.warn("Could not delete temp file:", e);
    }
  }

  if (createdLayerId == null) {
    throw new Error("Failed to verify newly placed layer in target document");
  }

  recordDiagnostic("place", "image_placed", {
    format: media.format,
    size:
      media.width && media.height
        ? `${media.width}x${media.height}`
        : undefined,
    hasAlphaChannel: media.hasAlphaChannel,
    hasMeaningfulAlpha: media.hasMeaningfulAlpha,
    isVector: media.isVector,
    deferred: deferRegionPlacement,
    maskMode,
    replaced: Boolean(replaceLayerId),
    ms: Date.now() - startedAt,
  });

  return createdLayerId;
}

/**
 * Place a generated image as a new layer, scaled/centered into the selection.
 * Returns the created layer id.
 */
export async function placeImageToSelection(
  imageUrl: string,
  selectionBounds: Region | null,
  layerName?: string,
  featherRadius?: number,
  targetDocumentId?: number,
  maskMode: MaskMode = "selection",
  /** When set, overrides `maskMode`: reveal-mask sourced from this layer's
   *  painted shape (the erase stencil) instead of the placed layer itself. */
  revealFromLayerId?: number | null,
  /** Leave the placed smart object at its native size so registration can
   * sample it before the legacy cover/center transform is applied. */
  deferRegionPlacement = false,
  /** Finish native-size post-processing before the outer placement modal and
   * history state are committed. The layer remains visible throughout. */
  finalizeBeforeCommit?: PlacedLayerFinalizer,
  revealOptions?: EraseRevealOptions,
): Promise<number | null> {
  return executeImagePlacement({
    imageUrl,
    selectionBounds,
    layerName,
    featherRadius,
    targetDocumentId,
    maskMode,
    revealFromLayerId,
    revealMask: revealOptions?.revealMask,
    requireRevealMask: revealOptions?.requireRevealMask,
    onMediaInspected: revealOptions?.onMediaInspected,
    prepareBeforeModal: revealOptions?.prepareBeforeModal,
    onModalEntered: revealOptions?.onModalEntered,
    fitMode: revealOptions?.fitMode,
    targetArtboardId: revealOptions?.targetArtboardId,
    isCancelled: revealOptions?.isCancelled,
    deferRegionPlacement,
    finalizeBeforeCommit,
  });
}

/**
 * Replace an existing layer's content with a new image in a single history
 * transaction (creates new layer, verifies it, then deletes old layer).
 */
export async function replaceLayerContent(
  layerId: number,
  imageUrl: string,
  selectionBounds: Region | null,
  layerName?: string,
  featherRadius?: number,
  targetDocumentId?: number,
  maskMode: MaskMode = "selection",
  deferRegionPlacement = false,
  finalizeBeforeCommit?: PlacedLayerFinalizer,
  revealOptions?: EraseRevealOptions & { revealFromLayerId?: number | null },
): Promise<number | null> {
  return executeImagePlacement({
    imageUrl,
    selectionBounds,
    layerName,
    featherRadius,
    targetDocumentId,
    maskMode,
    revealFromLayerId: revealOptions?.revealFromLayerId,
    revealMask: revealOptions?.revealMask,
    requireRevealMask: revealOptions?.requireRevealMask,
    onMediaInspected: revealOptions?.onMediaInspected,
    prepareBeforeModal: revealOptions?.prepareBeforeModal,
    onModalEntered: revealOptions?.onModalEntered,
    fitMode: revealOptions?.fitMode,
    targetArtboardId: revealOptions?.targetArtboardId,
    isCancelled: revealOptions?.isCancelled,
    deferRegionPlacement,
    finalizeBeforeCommit,
    replaceLayerId: layerId,
  });
}

/** Whether a layer with the given id exists in the (target) document. */
export function layerExists(
  layerId: number,
  targetDocumentId?: number,
): boolean {
  const doc = getDocumentById(targetDocumentId);
  if (!doc || !layerId) return false;
  return (
    findLayerById(doc.layers as unknown as readonly LayerNodeLike[], layerId) !=
    null
  );
}

/** Whether a layer with the given id exists in the (target) document and is currently visible. */
export function isLayerVisible(
  layerId: number,
  targetDocumentId?: number,
): boolean {
  const doc = getDocumentById(targetDocumentId);
  if (!doc || !layerId) return false;
  const layer = findLayerById(
    doc.layers as unknown as readonly LayerNodeLike[],
    layerId,
  );
  return Boolean(layer && layer.visible !== false);
}

/** Apply cover/contain/exact placement after native-size registration
 * pixels have been captured. */
export async function fitLayerToRegion(
  layerId: number,
  region: Region,
  targetDocumentId?: number,
  fitMode: SmartObjectFitMode = "cover",
): Promise<void> {
  await runInModalOrCurrent("Fit Generated Image To Selection", async () => {
    const doc = getDocumentById(targetDocumentId);
    if (!doc) throw new Error("Target document is not open");
    const previous = app.activeDocument;
    try {
      if (app.activeDocument?.id !== doc.id) app.activeDocument = doc;
      if (app.activeDocument?.id !== doc.id) {
        throw new Error("Failed to activate target document");
      }
      await selectLayerById(layerId);
      const layer = findLayerById(
        doc.layers as unknown as readonly LayerNodeLike[],
        layerId,
      );
      if (!layer) throw new Error("Placed layer is not available");
      await resizeLayerToRegion(doc, layer, region, fitMode);
    } finally {
      if (
        previous &&
        previous.id !== doc.id &&
        app.documents.find((d) => d.id === previous.id)
      ) {
        app.activeDocument = previous;
      }
    }
  });
}

async function selectLayerById(layerId: number): Promise<void> {
  const results = await action.batchPlay(
    [
      {
        _obj: "select",
        _target: [{ _ref: "layer", _id: layerId }],
        makeVisible: false,
        _isCommand: true,
      },
    ],
    { synchronousExecution: true },
  );
  assertBatchPlaySucceeded(results, {
    expectedCount: 1,
    fallbackMessage: `Failed to select layer ${layerId}`,
  });
}

/** Apply a registration correction to an already placed layer. The transform
 * maps pixels sampled from the placed layer into the reference frame. */
export async function transformLayerByRegistration(
  layerId: number,
  transform: {
    a: number;
    b: number;
    c?: number;
    d?: number;
    tx: number;
    ty: number;
  },
  frame: { width: number; height: number },
  region: Region,
  targetDocumentId?: number,
): Promise<void> {
  const doc = getDocumentById(targetDocumentId);
  if (!doc) throw new Error("Target document is not open");
  const { scaleX, scaleY, angle, offsetX, offsetY } = registrationPlacement(
    transform,
    frame,
    region,
  );

  await runInModalOrCurrent("Auto Align Generated Image", async () => {
    const activeDoc = getDocumentById(targetDocumentId);
    if (!activeDoc) throw new Error("Target document is not open");
    const previous = app.activeDocument;
    try {
      if (app.activeDocument?.id !== activeDoc.id) {
        app.activeDocument = activeDoc;
      }
      if (app.activeDocument?.id !== activeDoc.id) {
        throw new Error("Failed to activate target document");
      }
      await selectLayerById(layerId);
      // Keep offset directly inside `_obj: "transform"` instead of issuing a
      // separate `_obj: "move"`: Photoshop's `move` snaps offsets to integer
      // pixels (±0.5px error wall), whereas Smart Object `transform` preserves
      // floating-point sub-pixel translation accurately.
      const pivotX = region.left + region.width / 2;
      const pivotY = region.top + region.height / 2;
      const results = await action.batchPlay(
        [
          {
            _obj: "transform",
            _target: [
              { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
            ],
            freeTransformCenterState: {
              _enum: "quadCenterState",
              _value: "QCSIndependent",
            },
            position: {
              _obj: "paint",
              horizontal: { _unit: "pixelsUnit", _value: pivotX },
              vertical: { _unit: "pixelsUnit", _value: pivotY },
            },
            offset: {
              _obj: "offset",
              horizontal: { _unit: "pixelsUnit", _value: offsetX },
              vertical: { _unit: "pixelsUnit", _value: offsetY },
            },
            width: { _unit: "percentUnit", _value: scaleX * 100 },
            height: { _unit: "percentUnit", _value: scaleY * 100 },
            angle: { _unit: "angleUnit", _value: angle },
            interfaceIconFrameDimmed: {
              _enum: "interpolationType",
              _value: "bicubicSmoother",
            },
            _isCommand: true,
          },
        ],
        { synchronousExecution: true },
      );
      assertBatchPlaySucceeded(results, {
        expectedCount: 1,
        fallbackMessage: "Failed to apply registration transform",
      });
    } finally {
      if (
        previous &&
        previous.id !== activeDoc.id &&
        app.documents.find((d) => d.id === previous.id)
      ) {
        app.activeDocument = previous;
      }
    }
  });
}

/** Add the requested result mask after registration. A reveal mask is built
 * from the original target rectangle so it stays fixed in document space. */
export async function applyPlacementMask(
  layerId: number,
  region: Region,
  featherRadius: number,
  maskMode: MaskMode,
  targetDocumentId?: number,
): Promise<void> {
  if (maskMode === "none" || maskMode === "auto") return;
  await runInModalOrCurrent("Apply Generated Image Mask", async () => {
    const doc = getDocumentById(targetDocumentId);
    if (!doc) throw new Error("Target document is not open");
    const previous = app.activeDocument;
    try {
      if (app.activeDocument?.id !== doc.id) app.activeDocument = doc;
      if (app.activeDocument?.id !== doc.id) {
        throw new Error("Failed to activate target document");
      }
      await selectLayerById(layerId);
      if (maskMode === "hidden") {
        await applyHiddenMask();
        return;
      }
      const safeContract =
        featherRadius > 0
          ? Math.min(
              featherRadius * 2,
              Math.floor(Math.min(region.width, region.height) * 0.45),
            )
          : 0;
      const commands: BatchPlayCommand[] = [
        {
          _obj: "set",
          _target: [{ _ref: "channel", _property: "selection" }],
          to: {
            _obj: "rectangle",
            top: { _unit: "pixelsUnit", _value: region.top },
            left: { _unit: "pixelsUnit", _value: region.left },
            bottom: {
              _unit: "pixelsUnit",
              _value: region.top + region.height,
            },
            right: {
              _unit: "pixelsUnit",
              _value: region.left + region.width,
            },
          },
          _isCommand: true,
        },
        ...(safeContract >= 1
          ? [
              {
                _obj: "contract",
                by: {
                  _unit: "pixelsUnit",
                  _value: safeContract,
                },
                selectionModifyEffectAtCanvasBounds: false,
                _isCommand: true,
              },
            ]
          : []),
        ...buildMaskAndFeatherCommands(featherRadius),
        {
          _obj: "set",
          _target: [{ _ref: "channel", _property: "selection" }],
          to: { _enum: "ordinal", _value: "none" },
          _isCommand: true,
        },
      ];
      const results = await action.batchPlay(commands, {
        synchronousExecution: true,
      });
      assertBatchPlaySucceeded(results, {
        expectedCount: commands.length,
        fallbackMessage: "Failed to apply generated image mask",
      });
    } finally {
      if (
        previous &&
        previous.id !== doc.id &&
        app.documents.find((d) => d.id === previous.id)
      ) {
        app.activeDocument = previous;
      }
    }
  });
}

/**
 * Temporarily show or hide a placed result layer (e.g. press-and-hold canvas
 * before/after comparison from Task Center) without modifying layer selection.
 */
export async function setLayerVisibility(
  layerId: number,
  visible: boolean,
  documentId?: number,
): Promise<boolean> {
  let updated = false;
  await runInModal(
    visible ? "Show Result Layer" : "Hide Result Layer",
    async () => {
      const doc = getDocumentById(documentId);
      if (!doc) return;
      const previous = app.activeDocument;
      try {
        if (app.activeDocument?.id !== doc.id) {
          app.activeDocument = doc;
        }
        if (app.activeDocument?.id !== doc.id) return;
        const target = findLayerById(
          doc.layers as unknown as readonly LayerNodeLike[] | undefined,
          layerId,
        );
        if (!target) return;
        target.visible = visible;
        updated = true;
      } finally {
        if (
          previous &&
          previous.id !== doc.id &&
          app.documents.find((d) => d.id === previous.id)
        ) {
          app.activeDocument = previous;
        }
      }
    },
  );
  return updated;
}
