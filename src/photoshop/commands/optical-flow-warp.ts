import {
  applyOpticalFlowAndSpatialHarmonization,
  type DenseOpticalFlowField,
  type PhotometricModel,
  type SpatialColorField,
} from "../../core/registration";
import { encodePng } from "../../infrastructure/comfyui/png-encoder";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import { action, app, formats, fs, imaging } from "../host";
import {
  readLayerPixelsResilient,
  restorePixelsToTransparentCanvas,
} from "../queries/imaging-capture";
import type { SelectionBounds } from "../queries/selection";
import { fitLayerToRegion } from "./layer";
import { alignSmartObjectToFullBounds } from "./place-file-layer";

const MAX_SMART_OBJECT_UPDATE_PIXELS = 16_000_000;

function documentById(documentId: number) {
  return app.documents.find((document) => document.id === documentId) ?? null;
}

export interface ApplyOpticalFlowAndSpatialOptions {
  documentId: number;
  layerId: number;
  bounds: SelectionBounds;
  opticalFlow?: DenseOpticalFlowField | null;
  spatialField?: SpatialColorField | null;
  globalModel?: PhotometricModel | null;
  executionContext?: unknown;
  tempFilePrefix?: string;
  replaceFallbackMessage?: string;
}

/**
 * Single-pass full-resolution Smart Object pixel update applying accepted
 * Layer 4 dense optical flow and/or Stage 3a spatial harmonization in one read,
 * one fused pixel operator, one uncompressed lossless sRGB PNG encode, and one
 * `placedLayerReplaceContents` + `placedLayerResetTransforms` + 1:1 realignment.
 */
export async function applyOpticalFlowAndSpatialHarmonizationToSmartObject(
  options: ApplyOpticalFlowAndSpatialOptions,
): Promise<boolean> {
  const {
    documentId,
    layerId,
    bounds,
    opticalFlow = null,
    spatialField = null,
    globalModel = null,
    executionContext,
    tempFilePrefix,
    replaceFallbackMessage,
  } = options;
  const hasFlow = Boolean(opticalFlow?.accepted);
  const hasSpatial = Boolean(spatialField?.accepted);
  if (!hasFlow && !hasSpatial) return false;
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
  if (
    width <= 0 ||
    height <= 0 ||
    width * height > MAX_SMART_OBJECT_UPDATE_PIXELS
  ) {
    return false;
  }

  const clampedBounds = { left, top, right, bottom, width, height };
  const pixelRead = await readLayerPixelsResilient(
    doc.id,
    layerId,
    clampedBounds,
    undefined,
    { applyAlpha: false, executionContext },
  );
  if (!pixelRead) return false;

  const restored = restorePixelsToTransparentCanvas(
    pixelRead,
    clampedBounds,
    width,
    height,
  );
  const processed = applyOpticalFlowAndSpatialHarmonization(
    restored.data,
    width,
    height,
    restored.channels,
    hasFlow ? opticalFlow : null,
    hasSpatial ? spatialField : null,
    hasSpatial ? globalModel : null,
  );

  // Uncompressed stored-DEFLATE PNG with sRGB chunk is bit-exact lossless and
  // avoids 0.4–1.5s of pure-JS zlib compression on a short-lived local temp file.
  const pngBytes = encodePng(processed, width, height, restored.channels);

  const prefix =
    tempFilePrefix ??
    (hasFlow && hasSpatial
      ? "fused_align_harm"
      : hasFlow
        ? "optical_flow"
        : "spatial_harm");
  const tempFolder = await fs.getTemporaryFolder();
  const tempFile = await tempFolder.createFile(`${prefix}_${Date.now()}.png`, {
    overwrite: true,
  });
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
        replaceFallbackMessage ??
        (hasFlow && hasSpatial
          ? "Failed to replace Smart Object contents for optical-flow and spatial harmonization"
          : hasFlow
            ? "Failed to replace Smart Object contents for optical-flow alignment"
            : "Failed to replace Smart Object contents for spatial harmonization"),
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
        `[Registration] Failed to delete ${prefix} temp file:`,
        cleanupErr,
      );
    }
  }
}

/**
 * Apply a validated diffeomorphic dense optical-flow warp to the aligned Smart
 * Object via Catmull-Rom bicubic resampling + lossless PNG `placedLayerReplaceContents`
 * + 1:1 `smartObjectMore` alignment (single clean Smart Object layer, zero temp tabs).
 */
export async function applyOpticalFlowWarpToSmartObject(options: {
  documentId: number;
  layerId: number;
  bounds: SelectionBounds;
  field: DenseOpticalFlowField;
  executionContext?: unknown;
}): Promise<boolean> {
  return applyOpticalFlowAndSpatialHarmonizationToSmartObject({
    documentId: options.documentId,
    layerId: options.layerId,
    bounds: options.bounds,
    opticalFlow: options.field,
    spatialField: null,
    globalModel: null,
    executionContext: options.executionContext,
    tempFilePrefix: "optical_flow",
    replaceFallbackMessage:
      "Failed to replace Smart Object contents for optical-flow alignment",
  });
}
