import { action, app, constants, imaging } from "../host";
import { runInModal } from "../modal";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import { selectLayerByIdDescriptor } from "../batch-play/artboard";
import {
  assertDocumentMatchesSnapshot,
  type DocumentTargetSnapshot,
} from "../queries/document-identity";
import type { SelectionBounds } from "../queries/selection";
import {
  placeImageToSelection,
  replaceLayerContent,
  type MaskMode,
  type PlacedLayerFinalizer,
  type PlacedMediaInfo,
} from "./layer";
import {
  importCompositeLayerStack,
  resolvePhotoshopBlendMode,
  type CompositeLayerSpec,
} from "./layer-stack";
import {
  canPlaceFileDirectly,
  placeFileAsSmartObjectLayer,
  type SmartObjectFitMode,
} from "./place-file-layer";
import { nestLayerInArtboardOrTop } from "./artboard";
import { queryArtboardContext } from "../queries/artboards";
import {
  downloadLayerFile,
  isAllowedLayerImageUrl,
  removeImageTempFile,
} from "../../infrastructure/filesystem/layer-stack-files";
import {
  isValidEraseRevealMask,
  resampleGrayscaleMask,
} from "../../tools/erase/geometry";
import type { CancelCheck } from "../../core/types";
import type {
  ComfyBlendMode,
  ComfyOutputRole,
  ComfyPostProcessMode,
  CropStitchPlan,
} from "../../core/types/comfyui";

type PsDoc = NonNullable<typeof app.activeDocument>;

interface HistoryControl {
  suspendHistory(options: {
    documentID: number;
    name: string;
  }): Promise<number>;
  resumeHistory(suspensionID: number, commit: boolean): Promise<void>;
}

interface LayerNodeLike {
  id: number;
  name: string;
  blendMode?: unknown;
  opacity?: number;
  visible?: boolean;
  bounds?: {
    left: number;
    top: number;
    right?: number;
    bottom?: number;
  };
  layers?: ArrayLike<LayerNodeLike> | null;
  move?: (relative: unknown, placement: unknown) => Promise<void> | void;
  delete?: () => Promise<void> | void;
}

export interface ComfyGrayscaleBuffer {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface ComfyPlaceOutputItem {
  role: ComfyOutputRole;
  imageUrl?: string;
  maskBuffer?: ComfyGrayscaleBuffer;
  layerName?: string;
  blendMode?: ComfyBlendMode;
  opacity?: number;
  visible?: boolean;
  postProcess?: ComfyPostProcessMode;
  hasAlpha?: boolean;
  format?: "png" | "svg";
  bounds?: SelectionBounds;
  zIndex?: number;
  targetLayerId?: number;
  replaceLayerId?: number | null;
  resultIndex?: number;
  featherRadius?: number;
  maskMode?: MaskMode;
  fitMode?: SmartObjectFitMode;
}

export interface ComfyEditFinalizeContext {
  documentId: number;
  output: ComfyPlaceOutputItem;
  cropPlan: CropStitchPlan | null;
  media?: PlacedMediaInfo | null;
  regionPlacementDeferred?: boolean;
}

export interface PlaceComfyOutputsOptions {
  documentId?: number;
  expectedSize?: { width: number; height: number };
  outputs: ComfyPlaceOutputItem[];
  cropPlan?: CropStitchPlan | null;
  groupName?: string;
  allowedHttpOrigins?: readonly string[];
  deferRegionPlacement?: boolean;
  finalizeEditResult?: (
    layerId: number,
    context: ComfyEditFinalizeContext,
  ) => Promise<void>;
  /** Automatically apply Crop & Stitch revealMask to `edit_result` layers (default `true`). */
  applyRevealMask?: boolean;
  /**
   * Optional layer ID to replace in-place (preserving Z-order) for a single-image
   * visual output (`edit_result`, `generated_layer`, `rgba_cutout`, `svg_vector`)
   * when the item does not specify its own `replaceLayerId`.
   */
  replaceLayerId?: number | null;
  /**
   * When set, narrows placement to the single visual output matching
   * `resultIndex === targetResultIndex` (falling back to array index when an
   * item omits `resultIndex`), instead of placing every batch variant at once.
   */
  targetResultIndex?: number;
  isCancelled?: CancelCheck;
}

export interface PlacedComfyOutputRecord {
  index: number;
  role: ComfyOutputRole;
  layerId?: number;
  groupId?: number;
  appliedToLayerId?: number;
}

export interface PlaceComfyOutputsResult {
  documentId: number;
  placed: PlacedComfyOutputRecord[];
  primaryLayerId: number | null;
}

function findDocument(documentId?: number): PsDoc | null {
  return documentId != null
    ? (app.documents.find((candidate) => candidate.id === documentId) ?? null)
    : (app.activeDocument ?? null);
}

function restoreActiveDocument(
  previous: PsDoc | null | undefined,
  currentId: number,
): void {
  if (
    previous &&
    previous.id !== currentId &&
    app.documents.find((candidate) => candidate.id === previous.id)
  ) {
    app.activeDocument = previous;
  }
}

function getOptionalHistoryControl(
  executionContext: unknown,
): HistoryControl | null {
  const hostControl = (
    executionContext as { hostControl?: Partial<HistoryControl> } | undefined
  )?.hostControl;
  if (
    !hostControl ||
    typeof hostControl.suspendHistory !== "function" ||
    typeof hostControl.resumeHistory !== "function"
  ) {
    return null;
  }
  return hostControl as HistoryControl;
}

function requireHistoryControl(executionContext: unknown): HistoryControl {
  const control = getOptionalHistoryControl(executionContext);
  if (!control) {
    throw new Error("Photoshop history control is unavailable");
  }
  return control;
}

function findLayerById(
  layers: ArrayLike<LayerNodeLike> | null | undefined,
  layerId: number,
): LayerNodeLike | null {
  if (!layers || typeof layers.length !== "number") return null;
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    if (!layer) continue;
    if (layer.id === layerId) return layer;
    if (layer.layers && typeof layer.layers.length === "number") {
      const nested = findLayerById(layer.layers, layerId);
      if (nested) return nested;
    }
  }
  return null;
}

function inferImageExtension(url: string): string {
  if (/^data:image\/svg\+xml/i.test(url)) return "svg";
  if (/^data:image\/jpe?g/i.test(url)) return "jpg";
  if (/^data:image\/webp/i.test(url)) return "webp";
  if (/^data:image\/png/i.test(url)) return "png";
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.toLowerCase();
    const filenameParam = (parsed.searchParams.get("filename") ?? "").toLowerCase();
    const formatParam = (parsed.searchParams.get("format") ?? "").toLowerCase();
    if (
      pathname.endsWith(".svg") ||
      filenameParam.endsWith(".svg") ||
      formatParam === "svg"
    ) {
      return "svg";
    }
    if (pathname.endsWith(".jpg") || pathname.endsWith(".jpeg")) return "jpg";
    if (pathname.endsWith(".webp")) return "webp";
  } catch {
    // Default to PNG so alpha channels stay intact.
  }
  return "png";
}

function validateGrayscaleBuffer(
  buffer: ComfyGrayscaleBuffer | undefined,
  roleName: string,
): ComfyGrayscaleBuffer {
  if (
    !buffer ||
    !Number.isInteger(buffer.width) ||
    !Number.isInteger(buffer.height) ||
    buffer.width <= 0 ||
    buffer.height <= 0 ||
    !(buffer.data instanceof Uint8Array) ||
    buffer.data.length !== buffer.width * buffer.height
  ) {
    throw new Error(`${roleName} output requires a valid 8-bit grayscale maskBuffer`);
  }
  return buffer;
}

function clampBoundsToDocument(
  bounds: SelectionBounds,
  docWidth: number,
  docHeight: number,
): { left: number; top: number; width: number; height: number } {
  const left = Math.max(0, Math.min(docWidth - 1, Math.round(bounds.left)));
  const top = Math.max(0, Math.min(docHeight - 1, Math.round(bounds.top)));
  const right = Math.max(
    left + 1,
    Math.min(docWidth, Math.round(bounds.left + bounds.width)),
  );
  const bottom = Math.max(
    top + 1,
    Math.min(docHeight, Math.round(bounds.top + bounds.height)),
  );
  return {
    left,
    top,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
  };
}

function isSubRegionOf(
  inner: SelectionBounds,
  outer: SelectionBounds,
): boolean {
  return (
    inner.left > outer.left ||
    inner.top > outer.top ||
    inner.right < outer.right ||
    inner.bottom < outer.bottom
  );
}

function dilateGrayscaleMaskInDocument(
  pixels: Uint8Array,
  srcLeft: number,
  srcTop: number,
  srcWidth: number,
  srcHeight: number,
  expandPixels: number,
  docWidth: number,
  docHeight: number,
): {
  pixels: Uint8Array;
  left: number;
  top: number;
  width: number;
  height: number;
} {
  const radius = Math.max(0, Math.round(expandPixels));
  if (radius === 0) {
    return {
      pixels,
      left: srcLeft,
      top: srcTop,
      width: srcWidth,
      height: srcHeight,
    };
  }

  const dstLeft = Math.max(0, srcLeft - radius);
  const dstTop = Math.max(0, srcTop - radius);
  const dstRight = Math.min(docWidth, srcLeft + srcWidth + radius);
  const dstBottom = Math.min(docHeight, srcTop + srcHeight + radius);
  const dstWidth = Math.max(1, dstRight - dstLeft);
  const dstHeight = Math.max(1, dstBottom - dstTop);

  const padded = new Uint8Array(dstWidth * dstHeight);
  const offsetX = srcLeft - dstLeft;
  const offsetY = srcTop - dstTop;
  for (let y = 0; y < srcHeight; y++) {
    const srcRow = y * srcWidth;
    const dstRow = (y + offsetY) * dstWidth + offsetX;
    padded.set(pixels.subarray(srcRow, srcRow + srcWidth), dstRow);
  }

  const horiz = new Uint8Array(dstWidth * dstHeight);
  for (let y = 0; y < dstHeight; y++) {
    const row = y * dstWidth;
    for (let x = 0; x < dstWidth; x++) {
      const start = Math.max(0, x - radius);
      const end = Math.min(dstWidth - 1, x + radius);
      let maxVal = 0;
      for (let kx = start; kx <= end; kx++) {
        const v = padded[row + kx];
        if (v > maxVal) maxVal = v;
      }
      horiz[row + x] = maxVal;
    }
  }

  const out = new Uint8Array(dstWidth * dstHeight);
  for (let y = 0; y < dstHeight; y++) {
    const start = Math.max(0, y - radius);
    const end = Math.min(dstHeight - 1, y + radius);
    const dstRow = y * dstWidth;
    for (let x = 0; x < dstWidth; x++) {
      let maxVal = 0;
      for (let ky = start; ky <= end; ky++) {
        const v = horiz[ky * dstWidth + x];
        if (v > maxVal) maxVal = v;
      }
      out[dstRow + x] = maxVal;
    }
  }

  return {
    pixels: out,
    left: dstLeft,
    top: dstTop,
    width: dstWidth,
    height: dstHeight,
  };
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

async function queryLayerHasUserMask(layerId: number): Promise<boolean> {
  const descriptor = await action.batchPlay(
    [
      {
        _obj: "get",
        _target: [{ _ref: "layer", _id: layerId }],
        _options: { dialogOptions: "dontDisplay" },
      },
    ],
    { synchronousExecution: true },
  );
  const first = Array.isArray(descriptor)
    ? (descriptor[0] as { hasUserMask?: unknown } | undefined)
    : undefined;
  return Boolean(first?.hasUserMask);
}

async function writeLayerMaskInsideModal(options: {
  documentId: number;
  layerId: number;
  pixels: Uint8Array;
  targetBounds: { left: number; top: number; width: number; height: number };
  featherRadius?: number;
  recreateHideAllIfPresent: boolean;
  commandName: string;
}): Promise<void> {
  if (
    typeof imaging?.createImageDataFromBuffer !== "function" ||
    typeof imaging?.putLayerMask !== "function"
  ) {
    throw new Error("Photoshop Imaging API putLayerMask is unavailable");
  }

  const {
    documentId,
    layerId,
    pixels,
    targetBounds,
    featherRadius = 0,
    recreateHideAllIfPresent,
    commandName,
  } = options;

  const imageData = await imaging.createImageDataFromBuffer(pixels, {
    width: targetBounds.width,
    height: targetBounds.height,
    components: 1,
    chunky: false,
    colorSpace: "Grayscale",
    colorProfile: "Gray Gamma 2.2",
  });

  try {
    await selectLayerById(layerId);
    const hasMask = await queryLayerHasUserMask(layerId);

    if (hasMask && recreateHideAllIfPresent) {
      const delRes = await action.batchPlay(
        [
          {
            _obj: "delete",
            _target: [{ _ref: "channel", _enum: "channel", _value: "mask" }],
            apply: false,
            _isCommand: true,
          },
        ],
        { synchronousExecution: true },
      );
      assertBatchPlaySucceeded(delRes, {
        expectedCount: 1,
        fallbackMessage: "Failed to clear previous user mask",
      });
    }

    const shouldCreateHideAll = !hasMask || recreateHideAllIfPresent;
    if (shouldCreateHideAll) {
      const makeRes = await action.batchPlay(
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
      assertBatchPlaySucceeded(makeRes, {
        expectedCount: 1,
        fallbackMessage: "Failed to create empty layer mask",
      });
    }

    await imaging.putLayerMask({
      documentID: documentId,
      layerID: layerId,
      kind: "user",
      imageData,
      replace: !shouldCreateHideAll,
      targetBounds: {
        left: targetBounds.left,
        top: targetBounds.top,
        width: targetBounds.width,
        height: targetBounds.height,
      },
      commandName,
    });

    if (featherRadius > 0) {
      const featherRes = await action.batchPlay(
        [
          {
            _obj: "set",
            _target: [
              { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
            ],
            to: {
              _obj: "layer",
              userMaskFeather: {
                _unit: "pixelsUnit",
                _value: featherRadius,
              },
            },
            _isCommand: true,
          },
        ],
        { synchronousExecution: true },
      );
      assertBatchPlaySucceeded(featherRes, {
        expectedCount: 1,
        fallbackMessage: "Failed to apply layer mask feather",
      });
    }
  } finally {
    await imageData.dispose();
  }
}

async function writeSelectionInsideModal(options: {
  documentId: number;
  buffer: ComfyGrayscaleBuffer;
  targetBounds: { left: number; top: number; width: number; height: number };
}): Promise<void> {
  if (
    typeof imaging?.createImageDataFromBuffer !== "function" ||
    typeof imaging?.putSelection !== "function"
  ) {
    throw new Error("Photoshop Imaging API putSelection is unavailable");
  }

  const { documentId, buffer, targetBounds } = options;
  const pixels = resampleGrayscaleMask(
    buffer.data,
    buffer.width,
    buffer.height,
    targetBounds.width,
    targetBounds.height,
  );

  const imageData = await imaging.createImageDataFromBuffer(pixels, {
    width: targetBounds.width,
    height: targetBounds.height,
    components: 1,
    chunky: false,
    colorSpace: "Grayscale",
    colorProfile: "Gray Gamma 2.2",
  });

  try {
    await imaging.putSelection({
      documentID: documentId,
      imageData,
      replace: true,
      targetBounds: {
        left: targetBounds.left,
        top: targetBounds.top,
        width: targetBounds.width,
        height: targetBounds.height,
      },
      commandName: "Apply ComfyUI Selection",
    });
  } finally {
    await imageData.dispose();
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

async function clearSelectionBestEffort(documentId: number): Promise<void> {
  try {
    await runInModal("Clear Selection After Placement", async () => {
      const doc = findDocument(documentId);
      if (!doc) return;
      const previous = app.activeDocument;
      try {
        if (app.activeDocument?.id !== doc.id) {
          app.activeDocument = doc;
        }
        if (app.activeDocument?.id !== doc.id) return;
        await deselectSelectionInModal();
      } finally {
        restoreActiveDocument(previous, doc.id);
      }
    });
  } catch {
    // Best-effort marching-ants cleanup; never fail a completed placement.
  }
}

async function applyCropStitchRevealMaskImpl(
  layerId: number,
  cropPlan: CropStitchPlan,
  documentId: number | undefined,
  options: { featherOverride?: number; manageHistory: boolean },
): Promise<void> {
  const effectiveFeather = Math.max(
    0,
    options.featherOverride ?? cropPlan.featherRadius ?? 0,
  );
  const hasValidRevealMask = isValidEraseRevealMask(cropPlan.revealMask);
  const hasContextPadding = isSubRegionOf(
    cropPlan.selectionBounds,
    cropPlan.cropBounds,
  );

  if (!hasValidRevealMask && !hasContextPadding && effectiveFeather <= 0) {
    return;
  }

  await runInModal("Apply Crop & Stitch Reveal Mask", async (context) => {
    const doc = assertDocumentMatchesSnapshot(
      findDocument(documentId),
      documentId != null
        ? {
            documentId,
            width: cropPlan.documentWidth,
            height: cropPlan.documentHeight,
          }
        : undefined,
      {
        closedMessage:
          documentId != null
            ? "Target document is not open"
            : "No active document",
      },
    );
    if (
      doc.width !== cropPlan.documentWidth ||
      doc.height !== cropPlan.documentHeight
    ) {
      throw new Error(
        `Target document dimensions (${doc.width}x${doc.height}) do not match crop plan (${cropPlan.documentWidth}x${cropPlan.documentHeight})`,
      );
    }

    let maskPixels: Uint8Array;
    let targetBounds: {
      left: number;
      top: number;
      width: number;
      height: number;
    };

    if (hasValidRevealMask && cropPlan.revealMask) {
      const rm = cropPlan.revealMask;
      const baseLeft = Math.round(rm.bounds.left);
      const baseTop = Math.round(rm.bounds.top);
      const baseWidth = Math.max(1, Math.round(rm.bounds.width));
      const baseHeight = Math.max(1, Math.round(rm.bounds.height));
      if (
        baseLeft < 0 ||
        baseTop < 0 ||
        baseLeft + baseWidth > doc.width ||
        baseTop + baseHeight > doc.height
      ) {
        throw new Error("Crop & Stitch reveal mask bounds exceed target document");
      }
      const resampled = resampleGrayscaleMask(
        rm.data,
        rm.width,
        rm.height,
        baseWidth,
        baseHeight,
      );
      const expand = Math.max(
        0,
        cropPlan.maskExpandPixels || rm.expandPixels || 0,
      );
      const expanded = dilateGrayscaleMaskInDocument(
        resampled,
        baseLeft,
        baseTop,
        baseWidth,
        baseHeight,
        expand,
        doc.width,
        doc.height,
      );
      maskPixels = expanded.pixels;
      targetBounds = {
        left: expanded.left,
        top: expanded.top,
        width: expanded.width,
        height: expanded.height,
      };
    } else {
      const clamped = clampBoundsToDocument(
        cropPlan.selectionBounds,
        doc.width,
        doc.height,
      );
      maskPixels = new Uint8Array(clamped.width * clamped.height).fill(255);
      targetBounds = clamped;
    }

    const previous = app.activeDocument;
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

      if (options.manageHistory) {
        history = getOptionalHistoryControl(context);
        if (history) {
          try {
            suspensionID = await history.suspendHistory({
              documentID: doc.id,
              name: "Apply Crop & Stitch Reveal Mask",
            });
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            if (/already suspended/i.test(message)) {
              suspensionID = null;
            } else {
              throw error;
            }
          }
        }
      }

      await writeLayerMaskInsideModal({
        documentId: doc.id,
        layerId,
        pixels: maskPixels,
        targetBounds,
        featherRadius: effectiveFeather,
        recreateHideAllIfPresent: true,
        commandName: "Apply Crop & Stitch Reveal Mask",
      });

      await deselectSelectionInModal();

      if (history && suspensionID !== null) {
        await history.resumeHistory(suspensionID, true);
        historyClosed = true;
      }
    } catch (error) {
      if (history && suspensionID !== null && !historyClosed) {
        try {
          await history.resumeHistory(suspensionID, false);
        } catch {
          // Preserve the original failure when rollback cannot run.
        }
        historyClosed = true;
      }
      throw error;
    } finally {
      restoreActiveDocument(previous, doc.id);
    }
  });
}

/**
 * Mask out Crop & Stitch context padding pixels on a placed layer using
 * `imaging.putLayerMask`, preserving feathered selection edges when `revealMask`
 * is present. Pass `manageHistory: false` when called inside an already-suspended
 * placement transaction (e.g. `finalizeEditResult`).
 */
export async function applyCropStitchRevealMask(
  layerId: number,
  cropPlan: CropStitchPlan,
  documentId?: number,
  options?: { manageHistory?: boolean },
): Promise<void> {
  await applyCropStitchRevealMaskImpl(layerId, cropPlan, documentId, {
    manageHistory: options?.manageHistory ?? true,
  });
}

async function applyLayerVisualProps(
  documentId: number,
  layerId: number,
  props: {
    blendMode?: ComfyBlendMode;
    opacity?: number;
    visible?: boolean;
  },
): Promise<void> {
  if (
    props.blendMode === undefined &&
    props.opacity === undefined &&
    props.visible === undefined
  ) {
    return;
  }
  const doc = findDocument(documentId);
  if (!doc) return;
  const layer = findLayerById(
    doc.layers as unknown as ArrayLike<LayerNodeLike>,
    layerId,
  );
  if (!layer) return;
  if (props.blendMode !== undefined) {
    layer.blendMode = resolvePhotoshopBlendMode(props.blendMode);
  }
  if (props.opacity !== undefined) {
    layer.opacity = Math.max(0, Math.min(100, props.opacity));
  }
  if (props.visible !== undefined) {
    layer.visible = props.visible;
  }
}

const SINGLE_IMAGE_VISUAL_ROLES = new Set<ComfyOutputRole>([
  "edit_result",
  "generated_layer",
  "rgba_cutout",
  "svg_vector",
]);

function normalizeReplaceLayerId(
  value: number | null | undefined,
): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

async function selectLayerBestEffort(layerId: number): Promise<boolean> {
  try {
    const res = await action.batchPlay([selectLayerByIdDescriptor(layerId)], {
      synchronousExecution: true,
    });
    const first = Array.isArray(res)
      ? (res[0] as { _obj?: string; message?: string } | undefined)
      : undefined;
    if (first?._obj === "error") {
      console.warn(
        `[comfy-place] Could not select layer ${layerId} before replacement:`,
        first.message,
      );
      return false;
    }
    return true;
  } catch (err) {
    console.warn(
      `[comfy-place] Failed to select layer ${layerId} before replacement:`,
      err,
    );
    return false;
  }
}

async function placeFileLayerInsideModal(options: {
  target: PsDoc;
  file: Awaited<ReturnType<typeof downloadLayerFile>>;
  bounds: { left: number; top: number; width: number; height: number };
  layerName: string;
  blendMode?: ComfyBlendMode;
  opacity?: number;
  visible?: boolean;
  isVector?: boolean;
  fitMode?: SmartObjectFitMode;
  replaceLayer?: LayerNodeLike | null;
}): Promise<number> {
  const {
    target,
    file,
    bounds,
    layerName,
    blendMode,
    opacity,
    visible,
    isVector = false,
    fitMode,
    replaceLayer = null,
  } = options;
  const targetWidth = Math.max(1, Math.round(bounds.width));
  const targetHeight = Math.max(1, Math.round(bounds.height));

  if (canPlaceFileDirectly()) {
    let topLayerBeforePlace: (typeof target.layers)[number] | undefined;
    let placedLayer:
      | Awaited<ReturnType<typeof placeFileAsSmartObjectLayer>>["layer"]
      | null = null;
    let selectedReplaceLayer = false;
    try {
      app.activeDocument = target;
      if (app.activeDocument?.id !== target.id) {
        throw new Error("Failed to activate target document");
      }
      topLayerBeforePlace = target.layers[0];
      if (replaceLayer) {
        selectedReplaceLayer = await selectLayerBestEffort(replaceLayer.id);
      }
      const placed = await placeFileAsSmartObjectLayer({
        target,
        file,
        bounds: {
          left: bounds.left,
          top: bounds.top,
          width: targetWidth,
          height: targetHeight,
        },
        fitMode: fitMode ?? (isVector ? "contain" : "exact"),
        allowBoundsFallback: isVector,
      });
      placedLayer = placed.layer;
    } catch (placeErr) {
      if (isVector) {
        throw placeErr;
      }
      console.warn(
        "[comfy-place] placeEvent unavailable, falling back to app.open:",
        placeErr,
      );
    }
    if (placedLayer) {
      if (replaceLayer) {
        // When replacing in-place, `placeEvent` already landed directly above
        // `replaceLayer`; only move if selecting `replaceLayer` failed.
        if (!selectedReplaceLayer) {
          try {
            await (placedLayer as unknown as LayerNodeLike).move?.(
              replaceLayer,
              constants.ElementPlacement.PLACEBEFORE,
            );
          } catch {
            // Best-effort Z-order placement when old layer could not be selected.
          }
        }
      } else {
        await nestLayerInArtboardOrTop(target, placedLayer as never, {
          referenceBounds: bounds,
          fallbackTopLayer: topLayerBeforePlace as never,
        });
      }
      placedLayer.name = layerName.slice(0, 200);
      placedLayer.blendMode = resolvePhotoshopBlendMode(blendMode);
      placedLayer.opacity =
        opacity !== undefined ? Math.max(0, Math.min(100, opacity)) : 100;
      placedLayer.visible = visible ?? true;
      return placedLayer.id;
    }
  }

  if (isVector) {
    throw new Error(
      "Photoshop placeEvent is required to place SVG vector layers without rasterization",
    );
  }

  if (replaceLayer) {
    app.activeDocument = target;
    await selectLayerBestEffort(replaceLayer.id);
  }

  const image = await app.open(file);
  try {
    if (image.width !== targetWidth || image.height !== targetHeight) {
      await image.resizeImage(targetWidth, targetHeight);
    }
    const original = image.layers[0];
    if (!original) {
      throw new Error("ComfyUI output image contains no importable layer");
    }
    const originalBounds = original.bounds;
    const imported = await original.duplicate(target);
    if (!imported) {
      throw new Error("Failed to duplicate ComfyUI output layer into document");
    }

    app.activeDocument = target;
    if (replaceLayer) {
      try {
        await (imported as unknown as LayerNodeLike).move?.(
          replaceLayer,
          constants.ElementPlacement.PLACEBEFORE,
        );
      } catch {
        // Best-effort Z-order placement directly above old layer.
      }
    } else {
      const topLayer = target.layers[0];
      await nestLayerInArtboardOrTop(target, imported as never, {
        referenceBounds: bounds,
        fallbackTopLayer: topLayer as never,
      });
    }

    imported.name = layerName.slice(0, 200);
    imported.blendMode = resolvePhotoshopBlendMode(blendMode);
    imported.opacity =
      opacity !== undefined ? Math.max(0, Math.min(100, opacity)) : 100;
    imported.visible = visible ?? true;

    const importedBounds = imported.bounds;
    const origHasBounds =
      originalBounds != null &&
      typeof originalBounds.left === "number" &&
      typeof originalBounds.top === "number" &&
      (typeof originalBounds.right !== "number" ||
        originalBounds.right > originalBounds.left) &&
      (typeof originalBounds.bottom !== "number" ||
        originalBounds.bottom > originalBounds.top);
    const importedHasBounds =
      importedBounds != null &&
      typeof importedBounds.left === "number" &&
      typeof importedBounds.top === "number" &&
      (typeof importedBounds.right !== "number" ||
        importedBounds.right > importedBounds.left) &&
      (typeof importedBounds.bottom !== "number" ||
        importedBounds.bottom > importedBounds.top);

    if (origHasBounds && importedHasBounds) {
      await imported.translate(
        bounds.left + originalBounds.left - importedBounds.left,
        bounds.top + originalBounds.top - importedBounds.top,
      );
    }

    return imported.id;
  } finally {
    try {
      await image.closeWithoutSaving();
    } catch {
      // Preserve original error if temporary image already closed.
    }
  }
}

/**
 * Generalized multi-semantic ComfyUI output placement engine handling all 7
 * `ComfyOutputRole` semantics (`edit_result`, `generated_layer`, `rgba_cutout`,
 * `ps_mask`, `ps_selection`, `layer_stack`, `svg_vector`) including multi-output batches.
 */
export async function placeComfyOutputs(
  options: PlaceComfyOutputsOptions,
): Promise<PlaceComfyOutputsResult> {
  const {
    documentId,
    expectedSize,
    outputs,
    cropPlan = null,
    groupName = "ComfyUI Layers",
    allowedHttpOrigins,
    deferRegionPlacement = false,
    finalizeEditResult,
    applyRevealMask = true,
    replaceLayerId = null,
    targetResultIndex,
    isCancelled = () => false,
  } = options;

  const checkCancelled = () => {
    if (isCancelled()) throw new Error("Cancelled");
  };

  if (!outputs.length) {
    throw new Error("No ComfyUI outputs provided for placement");
  }
  checkCancelled();

  interface IndexedOutput {
    index: number;
    item: ComfyPlaceOutputItem;
  }

  let selectedOutputs: IndexedOutput[];
  if (targetResultIndex !== undefined) {
    if (!Number.isInteger(targetResultIndex) || targetResultIndex < 0) {
      throw new Error(`Invalid targetResultIndex: ${String(targetResultIndex)}`);
    }
    const matched = outputs
      .map((item, index) => ({ index, item }))
      .find(
        ({ index, item }) =>
          SINGLE_IMAGE_VISUAL_ROLES.has(item.role) &&
          (item.resultIndex ?? index) === targetResultIndex,
      );
    if (!matched) {
      throw new Error(
        `No ComfyUI visual output found for targetResultIndex ${targetResultIndex}`,
      );
    }
    selectedOutputs = [matched];
  } else {
    selectedOutputs = outputs.map((item, index) => ({ index, item }));
  }

  const initialResolved = findDocument(documentId);
  const initialAbCtx = initialResolved
    ? await queryArtboardContext(initialResolved.id).catch(() => null)
    : null;
  const effectiveExpectedSize = initialAbCtx?.isArtboardDocument
    ? undefined
    : expectedSize;
  const snapshot: DocumentTargetSnapshot | undefined =
    documentId != null
      ? { documentId, ...effectiveExpectedSize }
      : effectiveExpectedSize && initialResolved
        ? { documentId: initialResolved.id, ...effectiveExpectedSize }
        : undefined;
  const initialDoc = assertDocumentMatchesSnapshot(initialResolved, snapshot, {
    closedMessage:
      documentId != null
        ? "Target document is not open"
        : "No active document",
  });

  const docId = initialDoc.id;
  const docWidth = initialDoc.width;
  const docHeight = initialDoc.height;
  const fullDocBounds: SelectionBounds = {
    left: 0,
    top: 0,
    right: docWidth,
    bottom: docHeight,
    width: docWidth,
    height: docHeight,
  };

  const editItems: IndexedOutput[] = [];
  const stackItems: IndexedOutput[] = [];
  const modalLayerItems: IndexedOutput[] = [];
  const modalMaskItems: IndexedOutput[] = [];
  const modalSelectionItems: IndexedOutput[] = [];

  for (const { index, item } of selectedOutputs) {
    switch (item.role) {
      case "edit_result":
        if (!item.imageUrl) {
          throw new Error("edit_result output requires imageUrl");
        }
        if (!isAllowedLayerImageUrl(item.imageUrl, allowedHttpOrigins)) {
          throw new Error("Invalid layer image URL");
        }
        editItems.push({ index, item });
        break;
      case "generated_layer":
      case "rgba_cutout":
      case "svg_vector":
        if (!item.imageUrl) {
          throw new Error(`${item.role} output requires imageUrl`);
        }
        if (!isAllowedLayerImageUrl(item.imageUrl, allowedHttpOrigins)) {
          throw new Error("Invalid layer image URL");
        }
        modalLayerItems.push({ index, item });
        break;
      case "layer_stack":
        if (!item.imageUrl) {
          throw new Error("layer_stack output requires imageUrl");
        }
        if (!isAllowedLayerImageUrl(item.imageUrl, allowedHttpOrigins)) {
          throw new Error("Invalid layer image URL");
        }
        stackItems.push({ index, item });
        break;
      case "ps_mask":
        validateGrayscaleBuffer(item.maskBuffer, "ps_mask");
        modalMaskItems.push({ index, item });
        break;
      case "ps_selection":
        validateGrayscaleBuffer(item.maskBuffer, "ps_selection");
        modalSelectionItems.push({ index, item });
        break;
      default: {
        const exhaustive: never = item.role;
        throw new Error(`Unsupported ComfyUI output role: ${String(exhaustive)}`);
      }
    }
  }

  const totalSingleVisualCount = editItems.length + modalLayerItems.length;
  const defaultReplaceLayerId =
    totalSingleVisualCount === 1
      ? normalizeReplaceLayerId(replaceLayerId)
      : null;
  const resolveItemReplaceLayerId = (
    item: ComfyPlaceOutputItem,
  ): number | null => {
    if (item.replaceLayerId !== undefined) {
      return normalizeReplaceLayerId(item.replaceLayerId);
    }
    return defaultReplaceLayerId;
  };

  // Pre-download all direct-modal layer files strictly OUTSIDE executeAsModal.
  const downloadedFiles = new Map<
    number,
    Awaited<ReturnType<typeof downloadLayerFile>>
  >();
  // Track top-level layers/groups committed by earlier stages so a failure in
  // a later stage can best-effort clean them up instead of leaving partial results.
  const createdStageLayerIds: number[] = [];

  try {
    for (const entry of modalLayerItems) {
      checkCancelled();
      const url = entry.item.imageUrl!;
      const ext =
        entry.item.role === "svg_vector" || entry.item.format === "svg"
          ? "svg"
          : inferImageExtension(url);
      const file = await downloadLayerFile(
        url,
        ext,
        isCancelled,
        { allowedHttpOrigins },
      );
      downloadedFiles.set(entry.index, file);
    }
    checkCancelled();

    const placed: PlacedComfyOutputRecord[] = [];
    let preferredMaskTargetLayerId: number | null = null;
    let fallbackMaskTargetLayerId: number | null = null;

    // 1. Place `edit_result` outputs via `placeImageToSelection` / `replaceLayerContent`.
    for (const { index, item } of editItems) {
      checkCancelled();
      const region = item.bounds ?? cropPlan?.cropBounds ?? fullDocBounds;
      const shouldApplyCropReveal =
        applyRevealMask &&
        cropPlan != null &&
        item.maskMode !== "hidden" &&
        item.postProcess !== "raw" &&
        item.hasAlpha !== true &&
        item.format !== "svg" &&
        (isValidEraseRevealMask(cropPlan.revealMask) ||
          isSubRegionOf(cropPlan.selectionBounds, cropPlan.cropBounds));
      const effectiveFeather = item.featherRadius ?? cropPlan?.featherRadius ?? 0;
      const maskMode: MaskMode =
        shouldApplyCropReveal && item.maskMode !== "hidden"
          ? "none"
          : (item.maskMode ?? (cropPlan ? "selection" : "none"));
      const deferItemPlacement =
        deferRegionPlacement &&
        item.postProcess !== "raw" &&
        item.postProcess !== "pixel_exact" &&
        item.hasAlpha !== true &&
        item.format !== "svg";

      const needsFinalizer = Boolean(
        finalizeEditResult ||
          shouldApplyCropReveal ||
          item.blendMode !== undefined ||
          item.opacity !== undefined ||
          item.visible !== undefined,
      );

      let inspectedMedia: PlacedMediaInfo | null = null;
      const finalizeBeforeCommit: PlacedLayerFinalizer | undefined =
        needsFinalizer
          ? async (placedLayerId: number) => {
              if (finalizeEditResult) {
                await finalizeEditResult(placedLayerId, {
                  documentId: docId,
                  output: item,
                  cropPlan,
                  media: inspectedMedia,
                  regionPlacementDeferred: deferItemPlacement,
                });
              }
              if (
                shouldApplyCropReveal &&
                cropPlan &&
                item.postProcess !== "raw" &&
                item.hasAlpha !== true &&
                item.format !== "svg" &&
                item.maskMode !== "hidden" &&
                !inspectedMedia?.isVector &&
                !inspectedMedia?.hasMeaningfulAlpha
              ) {
                await applyCropStitchRevealMaskImpl(
                  placedLayerId,
                  cropPlan,
                  docId,
                  {
                    featherOverride: item.featherRadius,
                    manageHistory: false,
                  },
                );
              }
              await applyLayerVisualProps(docId, placedLayerId, {
                blendMode: item.blendMode,
                opacity: item.opacity,
                visible: item.visible,
              });
            }
          : undefined;

      const mediaHook = {
        onMediaInspected: (media: PlacedMediaInfo) => {
          inspectedMedia = media;
        },
        ...(item.fitMode ? { fitMode: item.fitMode } : {}),
        isCancelled,
      };

      const effectiveReplaceLayerId = resolveItemReplaceLayerId(item);
      const placedLayerId =
        effectiveReplaceLayerId != null
          ? await replaceLayerContent(
              effectiveReplaceLayerId,
              item.imageUrl!,
              region,
              item.layerName,
              effectiveFeather,
              docId,
              maskMode,
              deferItemPlacement,
              finalizeBeforeCommit,
              mediaHook,
            )
          : await placeImageToSelection(
              item.imageUrl!,
              region,
              item.layerName,
              effectiveFeather,
              docId,
              maskMode,
              null,
              deferItemPlacement,
              finalizeBeforeCommit,
              mediaHook,
            );

      if (placedLayerId == null) {
        throw new Error("Failed to place ComfyUI edit_result layer");
      }
      if (effectiveReplaceLayerId == null) {
        createdStageLayerIds.push(placedLayerId);
      }
      preferredMaskTargetLayerId = placedLayerId;
      placed.push({
        index,
        role: item.role,
        layerId: placedLayerId,
      });
    }

    // 2. Place `layer_stack` outputs atomically via `importCompositeLayerStack`.
    if (stackItems.length > 0) {
      checkCancelled();
      const specs: CompositeLayerSpec[] = stackItems.map(
        ({ item }, stackIndex) => ({
          name: item.layerName || `Layer ${stackIndex + 1}`,
          url: item.imageUrl!,
          format: item.format,
          zIndex: item.zIndex ?? stackIndex,
          blendMode: item.blendMode,
          opacity: item.opacity,
          visible: item.visible,
          bounds: item.bounds ?? cropPlan?.cropBounds,
          maskData: item.maskBuffer,
        }),
      );
      const groupId = await importCompositeLayerStack({
        documentId: docId,
        groupName,
        sourceSize: { width: docWidth, height: docHeight },
        layers: specs,
        allowedHttpOrigins,
        isCancelled,
      });
      createdStageLayerIds.push(groupId);
      for (const { index, item } of stackItems) {
        placed.push({
          index,
          role: item.role,
          groupId,
        });
      }
    }

    // 3. Place direct-modal outputs (`rgba_cutout`, `generated_layer`, `ps_mask`, `ps_selection`)
    // in a single atomic `runInModal` + `suspendHistory` transaction.
    const hasDirectModalWork =
      modalLayerItems.length > 0 ||
      modalMaskItems.length > 0 ||
      modalSelectionItems.length > 0;

    if (hasDirectModalWork) {
      checkCancelled();
      await runInModal("Place ComfyUI Outputs", async (context) => {
        const doc = assertDocumentMatchesSnapshot(
          findDocument(docId),
          { documentId: docId, width: docWidth, height: docHeight },
          {
            closedMessage: "Target document is not open",
            resizedMessage: "Target document dimensions changed",
          },
        );
        const previous = app.activeDocument;
        const initialActiveLayerId = doc.activeLayers?.[0]?.id ?? null;
        const history = requireHistoryControl(context);

        const suspensionID = await history.suspendHistory({
          documentID: doc.id,
          name: groupName || "Place ComfyUI Outputs",
        });
        let historyClosed = false;

        try {
          if (app.activeDocument?.id !== doc.id) {
            app.activeDocument = doc;
          }
          if (app.activeDocument?.id !== doc.id) {
            throw new Error("Failed to activate target document");
          }

          // 3a. Create pixel/cutout/vector layers first so paired `ps_mask` can attach cleanly.
          const pendingReplacements: Array<{
            oldLayerId: number;
            newLayerId: number;
          }> = [];
          for (const { index, item } of modalLayerItems) {
            checkCancelled();
            const file = downloadedFiles.get(index);
            if (!file) {
              throw new Error("Missing downloaded ComfyUI output temp file");
            }
            const rawBounds = item.bounds ?? cropPlan?.cropBounds ?? fullDocBounds;
            const targetBounds = clampBoundsToDocument(
              rawBounds,
              doc.width,
              doc.height,
            );
            const fileIsSvg = Boolean(
              (file as { name?: string }).name?.toLowerCase().endsWith(".svg"),
            );
            const isVector =
              item.role === "svg_vector" ||
              item.format === "svg" ||
              fileIsSvg ||
              (item.imageUrl ? inferImageExtension(item.imageUrl) === "svg" : false);
            if (
              item.role === "svg_vector" &&
              (file as { name?: string }).name &&
              !fileIsSvg
            ) {
              throw new Error("SVG output did not contain valid SVG vector data");
            }
            const defaultName =
              item.role === "svg_vector"
                ? "ComfyUI Vector"
                : item.role === "rgba_cutout"
                  ? "ComfyUI Cutout"
                  : "ComfyUI Generated";
            const effectiveReplaceLayerId = resolveItemReplaceLayerId(item);
            const oldLayerToReplace =
              effectiveReplaceLayerId != null
                ? findLayerById(
                    doc.layers as unknown as ArrayLike<LayerNodeLike>,
                    effectiveReplaceLayerId,
                  )
                : null;
            if (effectiveReplaceLayerId != null && !oldLayerToReplace) {
              console.warn(
                `[comfy-place] Layer with ID ${effectiveReplaceLayerId} not found, creating new layer`,
              );
            }
            const layerId = await placeFileLayerInsideModal({
              target: doc,
              file,
              bounds: targetBounds,
              layerName: item.layerName || defaultName,
              blendMode: item.blendMode,
              opacity: item.opacity,
              visible: item.visible,
              isVector,
              fitMode: item.fitMode,
              replaceLayer: oldLayerToReplace,
            });
            if (oldLayerToReplace) {
              pendingReplacements.push({
                oldLayerId: oldLayerToReplace.id,
                newLayerId: layerId,
              });
            }
            if (item.role === "rgba_cutout") {
              preferredMaskTargetLayerId = layerId;
            } else {
              fallbackMaskTargetLayerId = layerId;
            }
            placed.push({
              index,
              role: item.role,
              layerId,
            });
          }

          // 3b. Apply `ps_mask` outputs to explicit target, newly placed cutout/edit layer, or active layer.
          for (const { index, item } of modalMaskItems) {
            checkCancelled();
            const maskBuffer = validateGrayscaleBuffer(
              item.maskBuffer,
              "ps_mask",
            );
            const targetLayerId =
              item.targetLayerId ??
              preferredMaskTargetLayerId ??
              fallbackMaskTargetLayerId ??
              initialActiveLayerId;
            if (targetLayerId == null) {
              throw new Error("No target layer available for ps_mask output");
            }
            const rawBounds = item.bounds ?? cropPlan?.cropBounds ?? fullDocBounds;
            const targetBounds = clampBoundsToDocument(
              rawBounds,
              doc.width,
              doc.height,
            );
            const pixels = resampleGrayscaleMask(
              maskBuffer.data,
              maskBuffer.width,
              maskBuffer.height,
              targetBounds.width,
              targetBounds.height,
            );

            await writeLayerMaskInsideModal({
              documentId: doc.id,
              layerId: targetLayerId,
              pixels,
              targetBounds,
              featherRadius: item.featherRadius ?? 0,
              recreateHideAllIfPresent: false,
              commandName: "Apply ComfyUI Layer Mask",
            });

            placed.push({
              index,
              role: item.role,
              appliedToLayerId: targetLayerId,
            });
          }

          // 3c. Apply `ps_selection` outputs via `imaging.putSelection`.
          for (const { index, item } of modalSelectionItems) {
            checkCancelled();
            const maskBuffer = validateGrayscaleBuffer(
              item.maskBuffer,
              "ps_selection",
            );
            const rawBounds = item.bounds ?? cropPlan?.cropBounds ?? fullDocBounds;
            const targetBounds = clampBoundsToDocument(
              rawBounds,
              doc.width,
              doc.height,
            );
            await writeSelectionInsideModal({
              documentId: doc.id,
              buffer: maskBuffer,
              targetBounds,
            });
            placed.push({
              index,
              role: item.role,
            });
          }

          // 3d. Delete replaced layers ONLY after all new layers and paired masks succeed.
          for (const { oldLayerId, newLayerId } of pendingReplacements) {
            const layerToDelete = findLayerById(
              doc.layers as unknown as ArrayLike<LayerNodeLike>,
              oldLayerId,
            );
            if (!layerToDelete || layerToDelete.id === newLayerId) {
              throw new Error(
                `Failed to verify previous layer ${oldLayerId} before deletion`,
              );
            }
            if (typeof layerToDelete.delete !== "function") {
              throw new Error(`Previous layer ${oldLayerId} cannot be deleted`);
            }
            await layerToDelete.delete();
          }

          checkCancelled();
          // Clear marching ants once current-canvas layer/mask outputs finish unless the workflow explicitly wrote a ps_selection.
          if (modalSelectionItems.length === 0) {
            await deselectSelectionInModal();
          }
          await history.resumeHistory(suspensionID, true);
          historyClosed = true;
        } catch (error) {
          if (!historyClosed) {
            try {
              await history.resumeHistory(suspensionID, false);
            } catch {
              // Preserve original error if rollback fails.
            }
            historyClosed = true;
          }
          throw error;
        } finally {
          restoreActiveDocument(previous, doc.id);
        }
      });
    }

    if (!hasDirectModalWork && stackItems.length > 0 && modalSelectionItems.length === 0) {
      await clearSelectionBestEffort(docId);
    }

    placed.sort((a, b) => a.index - b.index);
    const primaryLayerId =
      placed.find((r) => r.layerId != null)?.layerId ??
      placed.find((r) => r.groupId != null)?.groupId ??
      placed.find((r) => r.appliedToLayerId != null)?.appliedToLayerId ??
      null;

    return {
      documentId: docId,
      placed,
      primaryLayerId,
    };
  } catch (error) {
    if (createdStageLayerIds.length > 0) {
      try {
        await runInModal("Cleanup Partial ComfyUI Placement", async () => {
          const doc = findDocument(docId);
          if (!doc) return;
          const previous = app.activeDocument;
          try {
            if (app.activeDocument?.id !== doc.id) {
              app.activeDocument = doc;
            }
            if (app.activeDocument?.id !== doc.id) return;
            for (const id of createdStageLayerIds) {
              const target = findLayerById(
                doc.layers as unknown as ArrayLike<LayerNodeLike>,
                id,
              ) as (LayerNodeLike & { delete?: () => Promise<void> | void }) | null;
              if (target && typeof target.delete === "function") {
                try {
                  await target.delete();
                } catch {
                  // Best-effort cleanup; keep original error intact.
                }
              }
            }
          } finally {
            restoreActiveDocument(previous, doc.id);
          }
        });
      } catch {
        // Never mask the original placement error during best-effort cleanup.
      }
    }
    throw error;
  } finally {
    for (const file of downloadedFiles.values()) {
      await removeImageTempFile(file);
    }
  }
}
