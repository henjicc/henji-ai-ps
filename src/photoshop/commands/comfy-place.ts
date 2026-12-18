import { action, app, constants, imaging } from "../host";
import { runInModal } from "../modal";
import { assertBatchPlaySucceeded } from "../batch-play/result";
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
} from "./layer";
import {
  importCompositeLayerStack,
  resolvePhotoshopBlendMode,
  type CompositeLayerSpec,
} from "./layer-stack";
import {
  canPlaceFileDirectly,
  placeFileAsSmartObjectLayer,
} from "./place-file-layer";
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
  bounds?: SelectionBounds;
  zIndex?: number;
  targetLayerId?: number;
  replaceLayerId?: number;
  featherRadius?: number;
  maskMode?: MaskMode;
}

export interface ComfyEditFinalizeContext {
  documentId: number;
  output: ComfyPlaceOutputItem;
  cropPlan: CropStitchPlan | null;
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
  if (/^data:image\/jpe?g/i.test(url)) return "jpg";
  if (/^data:image\/webp/i.test(url)) return "webp";
  if (/^data:image\/png/i.test(url)) return "png";
  try {
    const pathname = new URL(url).pathname.toLowerCase();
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
    if (app.activeDocument?.id !== doc.id) {
      app.activeDocument = doc;
    }

    let history: HistoryControl | null = null;
    let suspensionID: number | null = null;
    let historyClosed = false;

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

    try {
      await writeLayerMaskInsideModal({
        documentId: doc.id,
        layerId,
        pixels: maskPixels,
        targetBounds,
        featherRadius: effectiveFeather,
        recreateHideAllIfPresent: true,
        commandName: "Apply Crop & Stitch Reveal Mask",
      });

      if (history && suspensionID !== null) {
        await history.resumeHistory(suspensionID, true);
        historyClosed = true;
      }
    } catch (error) {
      if (history && suspensionID !== null && !historyClosed) {
        await history.resumeHistory(suspensionID, false);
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
 * is present.
 */
export async function applyCropStitchRevealMask(
  layerId: number,
  cropPlan: CropStitchPlan,
  documentId?: number,
): Promise<void> {
  await applyCropStitchRevealMaskImpl(layerId, cropPlan, documentId, {
    manageHistory: true,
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

async function placeFileLayerInsideModal(options: {
  target: PsDoc;
  file: Awaited<ReturnType<typeof downloadLayerFile>>;
  bounds: { left: number; top: number; width: number; height: number };
  layerName: string;
  blendMode?: ComfyBlendMode;
  opacity?: number;
  visible?: boolean;
}): Promise<number> {
  const { target, file, bounds, layerName, blendMode, opacity, visible } =
    options;
  const targetWidth = Math.max(1, Math.round(bounds.width));
  const targetHeight = Math.max(1, Math.round(bounds.height));

  if (canPlaceFileDirectly()) {
    try {
      app.activeDocument = target;
      const topLayerBeforePlace = target.layers[0];
      const placed = await placeFileAsSmartObjectLayer({
        target,
        file,
        bounds: {
          left: bounds.left,
          top: bounds.top,
          width: targetWidth,
          height: targetHeight,
        },
      });
      const imported = placed.layer;
      if (topLayerBeforePlace && topLayerBeforePlace.id !== imported.id) {
        await imported.move(
          topLayerBeforePlace,
          constants.ElementPlacement.PLACEBEFORE,
        );
      }
      imported.name = layerName.slice(0, 200);
      imported.blendMode = resolvePhotoshopBlendMode(blendMode);
      imported.opacity =
        opacity !== undefined ? Math.max(0, Math.min(100, opacity)) : 100;
      imported.visible = visible ?? true;
      return imported.id;
    } catch (placeErr) {
      console.warn(
        "[comfy-place] placeEvent unavailable, falling back to app.open:",
        placeErr,
      );
    }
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
    const topLayer = target.layers[0];
    if (topLayer && topLayer.id !== imported.id) {
      await imported.move(topLayer, constants.ElementPlacement.PLACEBEFORE);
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
    await image.closeWithoutSaving();
  }
}

/**
 * Generalized multi-semantic ComfyUI output placement engine handling all 6
 * `ComfyOutputRole` semantics (`edit_result`, `generated_layer`, `rgba_cutout`,
 * `ps_mask`, `ps_selection`, `layer_stack`) including multi-output batches.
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
    isCancelled = () => false,
  } = options;

  const checkCancelled = () => {
    if (isCancelled()) throw new Error("Cancelled");
  };

  if (!outputs.length) {
    throw new Error("No ComfyUI outputs provided for placement");
  }
  checkCancelled();

  const initialResolved = findDocument(documentId);
  const snapshot: DocumentTargetSnapshot | undefined =
    documentId != null
      ? { documentId, ...expectedSize }
      : expectedSize && initialResolved
        ? { documentId: initialResolved.id, ...expectedSize }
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

  interface IndexedOutput {
    index: number;
    item: ComfyPlaceOutputItem;
  }

  const editItems: IndexedOutput[] = [];
  const stackItems: IndexedOutput[] = [];
  const modalLayerItems: IndexedOutput[] = [];
  const modalMaskItems: IndexedOutput[] = [];
  const modalSelectionItems: IndexedOutput[] = [];

  for (let index = 0; index < outputs.length; index++) {
    const item = outputs[index];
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

  // Pre-download all direct-modal layer files strictly OUTSIDE executeAsModal.
  const downloadedFiles = new Map<
    number,
    Awaited<ReturnType<typeof downloadLayerFile>>
  >();

  try {
    for (const entry of modalLayerItems) {
      checkCancelled();
      const url = entry.item.imageUrl!;
      const file = await downloadLayerFile(
        url,
        inferImageExtension(url),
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
        (isValidEraseRevealMask(cropPlan.revealMask) ||
          isSubRegionOf(cropPlan.selectionBounds, cropPlan.cropBounds));
      const effectiveFeather = item.featherRadius ?? cropPlan?.featherRadius ?? 0;
      const maskMode: MaskMode =
        item.maskMode ??
        (shouldApplyCropReveal ? "none" : cropPlan ? "selection" : "none");

      const needsFinalizer = Boolean(
        finalizeEditResult ||
          shouldApplyCropReveal ||
          item.blendMode !== undefined ||
          item.opacity !== undefined ||
          item.visible !== undefined,
      );

      const finalizeBeforeCommit: PlacedLayerFinalizer | undefined =
        needsFinalizer
          ? async (placedLayerId: number) => {
              if (finalizeEditResult) {
                await finalizeEditResult(placedLayerId, {
                  documentId: docId,
                  output: item,
                  cropPlan,
                });
              }
              if (shouldApplyCropReveal && cropPlan) {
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

      const placedLayerId =
        item.replaceLayerId != null
          ? await replaceLayerContent(
              item.replaceLayerId,
              item.imageUrl!,
              region,
              item.layerName,
              effectiveFeather,
              docId,
              maskMode,
              deferRegionPlacement,
              finalizeBeforeCommit,
            )
          : await placeImageToSelection(
              item.imageUrl!,
              region,
              item.layerName,
              effectiveFeather,
              docId,
              maskMode,
              null,
              deferRegionPlacement,
              finalizeBeforeCommit,
            );

      if (placedLayerId == null) {
        throw new Error("Failed to place ComfyUI edit_result layer");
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

          // 3a. Create pixel/cutout layers first so paired `ps_mask` can attach cleanly.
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
            const defaultName =
              item.role === "rgba_cutout"
                ? "ComfyUI Cutout"
                : "ComfyUI Generated";
            const layerId = await placeFileLayerInsideModal({
              target: doc,
              file,
              bounds: targetBounds,
              layerName: item.layerName || defaultName,
              blendMode: item.blendMode,
              opacity: item.opacity,
              visible: item.visible,
            });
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

          checkCancelled();
          await history.resumeHistory(suspensionID, true);
          historyClosed = true;
        } catch (error) {
          if (!historyClosed) {
            await history.resumeHistory(suspensionID, false);
            historyClosed = true;
          }
          throw error;
        } finally {
          restoreActiveDocument(previous, doc.id);
        }
      });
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
  } finally {
    for (const file of downloadedFiles.values()) {
      await removeImageTempFile(file);
    }
  }
}
