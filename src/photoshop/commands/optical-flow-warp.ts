import {
  applyOpticalFlowAndSpatialHarmonization,
  type DenseOpticalFlowField,
  type PhotometricModel,
  type SpatialColorField,
} from "../../core/registration";
import { photoshop } from "../../globals";
import {
  convertSrgbPngForTargetProfile,
  resolveWideGamutTargetProfile,
} from "../../core/media/srgb-tagging";
import { encodeCompressedPng } from "../../infrastructure/comfyui/png-encoder";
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

function readNumeric(value: unknown): number | null {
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

function parseTransformQuad(
  raw: unknown,
): [number, number, number, number, number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length < 8) return null;
  const nums: number[] = [];
  for (let i = 0; i < 8; i += 1) {
    const val = readNumeric(raw[i]);
    if (val === null) return null;
    nums.push(val);
  }
  return nums as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
}

async function querySmartObjectQuadAndSize(
  documentId: number,
  layerId: number,
): Promise<{
  nativeWidth: number | null;
  nativeHeight: number | null;
  curW: number | null;
  curH: number | null;
} | null> {
  if (typeof action?.batchPlay !== "function") return null;
  try {
    const infoRes = await action.batchPlay(
      [
        {
          _obj: "get",
          _target: [
            { _property: "smartObjectMore" },
            { _ref: "layer", _id: layerId },
            { _ref: "document", _id: documentId },
          ],
          _options: { dialogOptions: "dontDisplay" },
        },
      ],
      { synchronousExecution: true },
    );
    const smartObj = (
      infoRes?.[0] as { smartObjectMore?: Record<string, unknown> } | undefined
    )?.smartObjectMore;
    if (!smartObj) return null;
    const sizeObj = smartObj.size as
      | { width?: unknown; height?: unknown }
      | undefined;
    const nativeWidth = readNumeric(sizeObj?.width);
    const nativeHeight = readNumeric(sizeObj?.height);
    const quad =
      parseTransformQuad(smartObj.transform) ??
      parseTransformQuad(smartObj.nonAffineTransform);
    let curW: number | null = null;
    let curH: number | null = null;
    if (quad) {
      const xs = [quad[0], quad[2], quad[4], quad[6]];
      const ys = [quad[1], quad[3], quad[5], quad[7]];
      const w = Math.max(...xs) - Math.min(...xs);
      const h = Math.max(...ys) - Math.min(...ys);
      if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
        curW = w;
        curH = h;
      }
    }
    if (
      (nativeWidth === null || nativeWidth <= 0) &&
      (nativeHeight === null || nativeHeight <= 0)
    ) {
      return null;
    }
    return { nativeWidth, nativeHeight, curW, curH };
  } catch {
    return null;
  }
}

function stripOpaqueAlpha(
  pixels: Uint8Array,
  channels: 3 | 4,
): { data: Uint8Array; channels: 3 | 4 } {
  if (channels === 3) {
    return { data: pixels, channels: 3 };
  }
  for (let i = 3; i < pixels.byteLength; i += 4) {
    if (pixels[i] !== 255) {
      return { data: pixels, channels: 4 };
    }
  }
  const rgb = new Uint8Array((pixels.byteLength >>> 2) * 3);
  for (let src = 0, dst = 0; src < pixels.byteLength; src += 4, dst += 3) {
    rgb[dst] = pixels[src];
    rgb[dst + 1] = pixels[src + 1];
    rgb[dst + 2] = pixels[src + 2];
  }
  return { data: rgb, channels: 3 };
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
 * Single-pass Smart Object pixel update applying accepted Layer 4 dense optical
 * flow and/or Stage 3a spatial harmonization in one read (clamped to the Smart
 * Object's native visible resolution so upscaled layers never bloat PSD size),
 * one fused pixel operator, one fast level-1 lossless sRGB PNG encode (3-channel
 * RGB when fully opaque), and one `placedLayerReplaceContents` +
 * `placedLayerResetTransforms` + 1:1 realignment.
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
  if (width <= 0 || height <= 0) {
    return false;
  }

  // Clamp read resolution to the Smart Object's native pixel density within
  // clampedBounds so a 768x1024 generation scaled onto a 3000x4000 selection
  // stays ~1MB instead of inflating 15x into a 45MB embedded PNG.
  const soMetrics = await querySmartObjectQuadAndSize(doc.id, layerId);
  let readWidth = width;
  let readHeight = height;
  if (
    soMetrics &&
    soMetrics.nativeWidth !== null &&
    soMetrics.nativeWidth > 0 &&
    soMetrics.nativeHeight !== null &&
    soMetrics.nativeHeight > 0
  ) {
    const visibleRatioX =
      soMetrics.curW !== null && soMetrics.curW > 0
        ? width / soMetrics.curW
        : 1;
    const visibleRatioY =
      soMetrics.curH !== null && soMetrics.curH > 0
        ? height / soMetrics.curH
        : 1;
    readWidth = Math.max(
      1,
      Math.min(width, Math.ceil(soMetrics.nativeWidth * visibleRatioX)),
    );
    readHeight = Math.max(
      1,
      Math.min(height, Math.ceil(soMetrics.nativeHeight * visibleRatioY)),
    );
  }
  if (readWidth * readHeight > MAX_SMART_OBJECT_UPDATE_PIXELS) {
    return false;
  }

  const clampedBounds = { left, top, right, bottom, width, height };
  const readTargetSize =
    readWidth < width || readHeight < height
      ? { width: readWidth, height: readHeight }
      : undefined;
  const pixelRead = await readLayerPixelsResilient(
    doc.id,
    layerId,
    clampedBounds,
    readTargetSize,
    { applyAlpha: false, executionContext },
  );
  if (!pixelRead) return false;

  const restored = restorePixelsToTransparentCanvas(
    pixelRead,
    clampedBounds,
    readWidth,
    readHeight,
  );
  const compact = stripOpaqueAlpha(restored.data, restored.channels);
  const processed = applyOpticalFlowAndSpatialHarmonization(
    compact.data,
    readWidth,
    readHeight,
    compact.channels,
    hasFlow ? opticalFlow : null,
    hasSpatial ? spatialField : null,
    hasSpatial ? globalModel : null,
  );

  // Level-1 Sub-filtered lossless sRGB PNG compresses ~10-30x smaller than raw
  // stored DEFLATE in ~25-40ms, preventing multi-tens-of-MB Smart Object bloat.
  let pngBytes = encodeCompressedPng(
    processed,
    readWidth,
    readHeight,
    compact.channels,
    1,
  );
  // On UXP wide-gamut documents, placedLayerReplaceContents ignores PNG sRGB chunks;
  // pre-convert to the target profile so baked warp/harmonization never shifts hue.
  const hasDesktopBridge =
    typeof (photoshop as unknown as { __henjiPlaceCompound?: unknown })
      ?.__henjiPlaceCompound === "function";
  if (!hasDesktopBridge) {
    let targetProfileName: string | undefined;
    try {
      const rawProfile = (doc as unknown as { colorProfileName?: unknown })
        ?.colorProfileName;
      if (typeof rawProfile === "string") targetProfileName = rawProfile;
    } catch {
      targetProfileName = undefined;
    }
    if (resolveWideGamutTargetProfile(targetProfileName)) {
      pngBytes = convertSrgbPngForTargetProfile(pngBytes, targetProfileName);
    }
  }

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
