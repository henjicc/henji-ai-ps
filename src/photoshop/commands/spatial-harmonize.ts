import {
  applySpatialFieldToPixels,
  type PhotometricModel,
  type SpatialColorField,
} from "../../core/registration";
import { encodeCompressedPng } from "../../infrastructure/comfyui/png-encoder";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import { action, app, formats, fs, imaging } from "../host";
import {
  copyTypedPixelData,
  restorePixelsToTransparentCanvas,
  STANDARD_SRGB_PROFILE,
  type RawImagingPixelRead,
} from "../queries/imaging-capture";
import type { SelectionBounds } from "../queries/selection";
import { fitLayerToRegion } from "./layer";
import { alignSmartObjectToFullBounds } from "./place-file-layer";

const MAX_SPATIAL_HARMONIZE_PIXELS = 16_000_000;

function documentById(documentId: number) {
  return app.documents.find((document) => document.id === documentId) ?? null;
}

/**
 * Apply a validated ultra-low-frequency spatial illumination residual field
 * directly into the aligned Smart Object contents (Scheme 3a: single clean
 * Smart Object layer, zero extra helper layers, zero temporary document tabs).
 *
 * Must be called inside the placement modal / history suspension before global
 * Smart Filters (Curves + optional Channel Mixer) and layer masks are applied.
 */
export async function applySpatialHarmonizationToSmartObject(options: {
  documentId: number;
  layerId: number;
  bounds: SelectionBounds;
  field: SpatialColorField;
  globalModel: PhotometricModel | null;
}): Promise<boolean> {
  const { documentId, layerId, bounds, field, globalModel } = options;
  if (!field.accepted) return false;
  if (
    typeof imaging?.getPixels !== "function" ||
    typeof fs?.getTemporaryFolder !== "function" ||
    typeof fs?.createSessionToken !== "function"
  ) {
    return false;
  }

  const doc = documentById(documentId);
  if (!doc) throw new Error("Target document is not open");
  if (app.activeDocument?.id !== doc.id) app.activeDocument = doc;

  const left = Math.max(0, Math.min(doc.width, Math.floor(bounds.left)));
  const top = Math.max(0, Math.min(doc.height, Math.floor(bounds.top)));
  const right = Math.max(left, Math.min(doc.width, Math.ceil(bounds.right)));
  const bottom = Math.max(top, Math.min(doc.height, Math.ceil(bounds.bottom)));
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0 || width * height > MAX_SPATIAL_HARMONIZE_PIXELS) {
    return false;
  }

  const clampedBounds = { left, top, right, bottom, width, height };
  const result = await imaging.getPixels({
    documentID: doc.id,
    layerID: layerId,
    sourceBounds: { left, top, right, bottom },
    targetSize: { width, height },
    colorSpace: "RGB",
    colorProfile: STANDARD_SRGB_PROFILE,
    componentSize: 8,
    applyAlpha: false,
  });

  const imageData = result?.imageData;
  if (!imageData) return false;

  let pixelRead: RawImagingPixelRead | null = null;
  try {
    if (imageData.width <= 0 || imageData.height <= 0) return false;
    const raw = await imageData.getData({ chunky: true });
    pixelRead = {
      width: imageData.width,
      height: imageData.height,
      components: imageData.components,
      data: copyTypedPixelData(raw),
      sourceBounds: result.sourceBounds ?? { left, top, right, bottom },
      level: result.level ?? 0,
    };
  } finally {
    await imageData.dispose?.();
  }

  const restored = restorePixelsToTransparentCanvas(
    pixelRead,
    clampedBounds,
    width,
    height,
  );
  applySpatialFieldToPixels(
    restored.data,
    width,
    height,
    restored.channels,
    field,
    globalModel,
  );

  // Level-1 zlib PNG is lossless and fast (~5x faster than default level 6).
  const pngBytes = encodeCompressedPng(
    restored.data,
    width,
    height,
    restored.channels,
    1,
  );

  const tempFolder = await fs.getTemporaryFolder();
  const tempFile = await tempFolder.createFile(
    `spatial_harm_${Date.now()}.png`,
    { overwrite: true },
  );
  try {
    const binaryBuffer =
      pngBytes.byteOffset === 0 &&
      pngBytes.byteLength === pngBytes.buffer.byteLength
        ? pngBytes.buffer
        : pngBytes.buffer.slice(
            pngBytes.byteOffset,
            pngBytes.byteOffset + pngBytes.byteLength,
          );
    await tempFile.write(binaryBuffer, { format: formats.binary });
    const token = await fs.createSessionToken(tempFile);

    const replaceCommands = [
      {
        _obj: "select",
        _target: [{ _ref: "layer", _id: layerId }],
        makeVisible: false,
        _isCommand: true,
      },
      {
        _obj: "placedLayerReplaceContents",
        null: { _path: token, _kind: "local" },
        _isCommand: true,
        _options: { dialogOptions: "dontDisplay" },
      },
      {
        _obj: "placedLayerResetTransforms",
        _target: [{ _ref: "layer", _id: layerId }],
        _isCommand: true,
      },
    ];
    const replaceRes = await action.batchPlay(replaceCommands, {
      synchronousExecution: true,
    });
    assertBatchPlaySucceeded(replaceRes, {
      expectedCount: replaceCommands.length,
      fallbackMessage:
        "Failed to replace Smart Object contents for spatial harmonization",
    });

    try {
      await alignSmartObjectToFullBounds(doc, layerId, {
        left,
        top,
        width,
        height,
      });
    } catch {
      await fitLayerToRegion(layerId, clampedBounds, doc.id);
    }

    return true;
  } finally {
    try {
      await tempFile.delete();
    } catch (cleanupErr) {
      console.warn(
        "[Registration] Failed to delete spatial harmonization temp file:",
        cleanupErr,
      );
    }
  }
}
