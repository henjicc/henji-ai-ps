import { photoshop } from "../../globals";
import { action, app, formats, fs } from "../host";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import {
  convertSrgbPngForTargetProfile,
  resolveWideGamutTargetProfile,
} from "../../core/media/srgb-tagging";

type PsDoc = NonNullable<typeof app.activeDocument>;
type PsLayer = PsDoc["layers"][number];

interface LayerTreeNode {
  id: number;
  layers?: ArrayLike<LayerTreeNode> | null;
}

export interface FullCanvasPlacementBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type SmartObjectFitMode = "exact" | "contain" | "cover";

export interface PlaceFileAsSmartObjectOptions {
  target: PsDoc;
  file: Parameters<typeof fs.createSessionToken>[0];
  /** Target rectangle in document pixels for the placed file's FULL canvas (preserving transparent margins). */
  bounds: FullCanvasPlacementBounds;
  fitMode?: SmartObjectFitMode;
  expectedNativeSize?: { width: number; height: number };
  expectedNativeSizeErrorMessage?: string;
  /**
   * When true (used for SVG Vector Smart Objects), fall back to `layer.bounds`
   * scaling if `smartObjectMore` metrics are unavailable instead of deleting
   * the newly placed Vector Smart Object.
   */
  allowBoundsFallback?: boolean;
}

export interface PlacedSmartObjectResult {
  layer: PsLayer;
  nativeWidth: number;
  nativeHeight: number;
}

/**
 * Thrown when a placed file fails explicit semantic validation (e.g. dimension mismatch).
 * Callers must rethrow and roll back history instead of falling back to `app.open`.
 */
export class PlacedLayerValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlacedLayerValidationError";
  }
}

/**
 * Thrown strictly when Photoshop does not expose `smartObjectMore` geometry
 * metrics on a layer (as opposed to an actual transform execution failure).
 */
export class SmartObjectMetricsUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SmartObjectMetricsUnavailableError";
  }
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

function collectLayerIds(
  layers: ArrayLike<LayerTreeNode> | null | undefined,
  ids: Set<number> = new Set(),
): Set<number> {
  if (!layers) return ids;
  for (let i = 0; i < layers.length; i += 1) {
    const layer = layers[i];
    if (!layer || typeof layer.id !== "number") continue;
    ids.add(layer.id);
    if (layer.layers?.length) {
      collectLayerIds(layer.layers, ids);
    }
  }
  return ids;
}

function hasLayerId(
  layers: ArrayLike<LayerTreeNode> | null | undefined,
  layerId: number,
): boolean {
  if (!layers) return false;
  for (let i = 0; i < layers.length; i += 1) {
    const layer = layers[i];
    if (!layer) continue;
    if (layer.id === layerId) return true;
    if (layer.layers?.length && hasLayerId(layer.layers, layerId)) {
      return true;
    }
  }
  return false;
}

export function canPlaceFileDirectly(): boolean {
  return (
    typeof fs?.createSessionToken === "function" &&
    typeof action?.batchPlay === "function"
  );
}

export interface AlignSmartObjectMetrics {
  nativeWidth: number;
  nativeHeight: number;
}

async function querySmartObjectQuadAndSize(
  documentId: number,
  layerId: number,
): Promise<{
  nativeWidth: number | null;
  nativeHeight: number | null;
  curLeft: number;
  curRight: number;
  curTop: number;
  curBottom: number;
  curW: number;
  curH: number;
} | null> {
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
  const sizeObj = smartObj?.size as
    | { width?: unknown; height?: unknown }
    | undefined;
  const nativeWidth = readNumeric(sizeObj?.width);
  const nativeHeight = readNumeric(sizeObj?.height);
  const quad =
    parseTransformQuad(smartObj?.transform) ??
    parseTransformQuad(smartObj?.nonAffineTransform);
  if (!quad) return null;

  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const curLeft = Math.min(...xs);
  const curRight = Math.max(...xs);
  const curTop = Math.min(...ys);
  const curBottom = Math.max(...ys);
  const curW = curRight - curLeft;
  const curH = curBottom - curTop;
  if (!Number.isFinite(curW) || !Number.isFinite(curH) || curW <= 0 || curH <= 0) {
    return null;
  }

  return {
    nativeWidth,
    nativeHeight,
    curLeft,
    curRight,
    curTop,
    curBottom,
    curW,
    curH,
  };
}

async function ensureLayerSelected(
  target: PsDoc,
  layerId: number,
): Promise<void> {
  if (target.activeLayers?.length === 1 && target.activeLayers[0]?.id === layerId) {
    return;
  }
  const res = await action.batchPlay(
    [
      {
        _obj: "select",
        _target: [{ _ref: "layer", _id: layerId }],
        makeVisible: false,
        _isCommand: true,
        _options: { dialogOptions: "dontDisplay" },
      },
    ],
    { synchronousExecution: true },
  );
  assertBatchPlaySucceeded(res, {
    expectedCount: 1,
    fallbackMessage: "Photoshop failed to select placed smart object",
  });
}

async function alignLayerByVisibleBoundsFallback(
  target: PsDoc,
  layer: PsLayer,
  bounds: FullCanvasPlacementBounds,
  fitMode: SmartObjectFitMode,
): Promise<{ nativeWidth: number; nativeHeight: number }> {
  const b = layer.bounds as
    | { left: number; top: number; right: number; bottom: number }
    | undefined;
  if (
    !b ||
    !Number.isFinite(b.left) ||
    !Number.isFinite(b.top) ||
    !Number.isFinite(b.right) ||
    !Number.isFinite(b.bottom)
  ) {
    return { nativeWidth: bounds.width, nativeHeight: bounds.height };
  }
  const curW = b.right - b.left;
  const curH = b.bottom - b.top;
  if (curW <= 0 || curH <= 0) {
    return { nativeWidth: bounds.width, nativeHeight: bounds.height };
  }

  let scaleX: number;
  let scaleY: number;
  if (fitMode === "contain") {
    const uniform = Math.min(bounds.width / curW, bounds.height / curH) * 100;
    scaleX = uniform;
    scaleY = uniform;
  } else if (fitMode === "cover") {
    const uniform = Math.max(bounds.width / curW, bounds.height / curH) * 100;
    scaleX = uniform;
    scaleY = uniform;
  } else {
    scaleX = (bounds.width / curW) * 100;
    scaleY = (bounds.height / curH) * 100;
  }
  const pivotX = (b.left + b.right) / 2;
  const pivotY = (b.top + b.bottom) / 2;
  const dx = bounds.left + bounds.width / 2 - pivotX;
  const dy = bounds.top + bounds.height / 2 - pivotY;

  if (
    Math.abs(scaleX - 100) > 0.01 ||
    Math.abs(scaleY - 100) > 0.01 ||
    Math.abs(dx) > 0.01 ||
    Math.abs(dy) > 0.01
  ) {
    await ensureLayerSelected(target, layer.id);
    const transformRes = await action.batchPlay(
      [
        {
          _obj: "transform",
          _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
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
            horizontal: { _unit: "pixelsUnit", _value: dx },
            vertical: { _unit: "pixelsUnit", _value: dy },
          },
          width: { _unit: "percentUnit", _value: scaleX },
          height: { _unit: "percentUnit", _value: scaleY },
          interfaceIconFrameDimmed: {
            _enum: "interpolationType",
            _value: "bicubicAutomatic",
          },
          _isCommand: true,
          _options: { dialogOptions: "dontDisplay" },
        },
      ],
      { synchronousExecution: true },
    );
    assertBatchPlaySucceeded(transformRes, {
      expectedCount: 1,
      fallbackMessage: "Photoshop failed to align placed vector layer",
    });
  }
  return { nativeWidth: curW, nativeHeight: curH };
}

/**
 * Inspect `smartObjectMore` on an existing Smart Object layer and transform it
 * so its full embedded canvas (including any transparent margins) maps onto
 * `bounds`. Uses an explicit `QCSIndependent` pivot at the full embedded canvas
 * center (never `QCSAverage`, which pivots on opaque pixels and shifts layers
 * with asymmetric transparent margins).
 *
 * Caller must be inside `executeAsModal` with `target` active.
 */
export async function alignSmartObjectToFullBounds(
  target: PsDoc,
  layerId: number,
  bounds: FullCanvasPlacementBounds,
  options?: {
    fitMode?: SmartObjectFitMode;
    expectedNativeSize?: { width: number; height: number };
    expectedNativeSizeErrorMessage?: string;
  },
): Promise<AlignSmartObjectMetrics> {
  if (
    !Number.isFinite(bounds.width) ||
    !Number.isFinite(bounds.height) ||
    bounds.width <= 0 ||
    bounds.height <= 0
  ) {
    throw new Error("Target placement bounds must have positive dimensions");
  }

  const metrics = await querySmartObjectQuadAndSize(target.id, layerId);
  if (!metrics) {
    throw new SmartObjectMetricsUnavailableError(
      "smartObjectMore metrics unavailable after placeEvent",
    );
  }

  const resolvedNativeWidth =
    metrics.nativeWidth !== null && metrics.nativeWidth > 0
      ? metrics.nativeWidth
      : null;
  const resolvedNativeHeight =
    metrics.nativeHeight !== null && metrics.nativeHeight > 0
      ? metrics.nativeHeight
      : null;

  if (options?.expectedNativeSize) {
    if (resolvedNativeWidth === null || resolvedNativeHeight === null) {
      throw new SmartObjectMetricsUnavailableError(
        "smartObjectMore size unavailable after placeEvent",
      );
    }
    if (
      resolvedNativeWidth !== options.expectedNativeSize.width ||
      resolvedNativeHeight !== options.expectedNativeSize.height
    ) {
      throw new PlacedLayerValidationError(
        options.expectedNativeSizeErrorMessage ||
          `Placed image size ${resolvedNativeWidth}x${resolvedNativeHeight} does not match expected ${options.expectedNativeSize.width}x${options.expectedNativeSize.height}`,
      );
    }
  }

  const { curLeft, curRight, curTop, curBottom, curW, curH } = metrics;
  const fitMode = options?.fitMode ?? "exact";
  let scaleX: number;
  let scaleY: number;
  if (fitMode === "contain") {
    const uniform = Math.min(bounds.width / curW, bounds.height / curH) * 100;
    scaleX = uniform;
    scaleY = uniform;
  } else if (fitMode === "cover") {
    const uniform = Math.max(bounds.width / curW, bounds.height / curH) * 100;
    scaleX = uniform;
    scaleY = uniform;
  } else {
    scaleX = (bounds.width / curW) * 100;
    scaleY = (bounds.height / curH) * 100;
  }
  const targetCenterX = bounds.left + bounds.width / 2;
  const targetCenterY = bounds.top + bounds.height / 2;
  const canvasCenterX = (curLeft + curRight) / 2;
  const canvasCenterY = (curTop + curBottom) / 2;
  const dx = targetCenterX - canvasCenterX;
  const dy = targetCenterY - canvasCenterY;

  if (
    Math.abs(scaleX - 100) > 0.01 ||
    Math.abs(scaleY - 100) > 0.01 ||
    Math.abs(dx) > 0.01 ||
    Math.abs(dy) > 0.01
  ) {
    await ensureLayerSelected(target, layerId);
    const transformRes = await action.batchPlay(
      [
        {
          _obj: "transform",
          _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
          freeTransformCenterState: {
            _enum: "quadCenterState",
            _value: "QCSIndependent",
          },
          position: {
            _obj: "paint",
            horizontal: { _unit: "pixelsUnit", _value: canvasCenterX },
            vertical: { _unit: "pixelsUnit", _value: canvasCenterY },
          },
          offset: {
            _obj: "offset",
            horizontal: { _unit: "pixelsUnit", _value: dx },
            vertical: { _unit: "pixelsUnit", _value: dy },
          },
          width: { _unit: "percentUnit", _value: scaleX },
          height: { _unit: "percentUnit", _value: scaleY },
          interfaceIconFrameDimmed: {
            _enum: "interpolationType",
            _value: "bicubicAutomatic",
          },
          _isCommand: true,
          _options: { dialogOptions: "dontDisplay" },
        },
      ],
      { synchronousExecution: true },
    );
    assertBatchPlaySucceeded(transformRes, {
      expectedCount: 1,
      fallbackMessage: "Photoshop failed to align placed smart object",
    });

    // Verify full-canvas alignment after scaling and close any residual pivot drift with a pure translation.
    const afterMetrics = await querySmartObjectQuadAndSize(target.id, layerId);
    if (afterMetrics) {
      const afterCenterX = (afterMetrics.curLeft + afterMetrics.curRight) / 2;
      const afterCenterY = (afterMetrics.curTop + afterMetrics.curBottom) / 2;
      const residualDx = targetCenterX - afterCenterX;
      const residualDy = targetCenterY - afterCenterY;
      // Only run correction when post-transform query actually reflected a new quad (ignores static test stubs).
      const quadMoved =
        Math.abs(afterMetrics.curLeft - curLeft) > 0.001 ||
        Math.abs(afterMetrics.curRight - curRight) > 0.001 ||
        Math.abs(afterMetrics.curTop - curTop) > 0.001 ||
        Math.abs(afterMetrics.curBottom - curBottom) > 0.001;
      if (
        quadMoved &&
        (Math.abs(residualDx) > 0.01 || Math.abs(residualDy) > 0.01)
      ) {
        const nudgeRes = await action.batchPlay(
          [
            {
              _obj: "transform",
              _target: [
                { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
              ],
              freeTransformCenterState: {
                _enum: "quadCenterState",
                _value: "QCSAverage",
              },
              offset: {
                _obj: "offset",
                horizontal: { _unit: "pixelsUnit", _value: residualDx },
                vertical: { _unit: "pixelsUnit", _value: residualDy },
              },
              _isCommand: true,
              _options: { dialogOptions: "dontDisplay" },
            },
          ],
          { synchronousExecution: true },
        );
        assertBatchPlaySucceeded(nudgeRes, {
          expectedCount: 1,
          fallbackMessage: "Photoshop failed to close residual smart object drift",
        });
      }
    }
  }

  return {
    nativeWidth: resolvedNativeWidth ?? curW,
    nativeHeight: resolvedNativeHeight ?? curH,
  };
}

/**
 * Place a local image file directly into `target` as a Smart Object via
 * `placeEvent` (without flashing a temporary document tab via `app.open()`),
 * then inspect `smartObjectMore` to align its **full embedded canvas**
 * (including transparent PNG padding) onto `bounds`.
 *
 * Caller must already be inside `executeAsModal` with `app.activeDocument = target`.
 */
export async function placeFileAsSmartObjectLayer(
  options: PlaceFileAsSmartObjectOptions,
): Promise<PlacedSmartObjectResult> {
  const {
    target,
    file,
    bounds,
    fitMode,
    expectedNativeSize,
    expectedNativeSizeErrorMessage,
    allowBoundsFallback = false,
  } = options;

  // Snapshot existing layer IDs BEFORE placeEvent so a malformed/no-op placeEvent
  // can never be misidentified as a user's existing layer and deleted on error!
  const existingLayerIds = collectLayerIds(
    target.layers as unknown as ArrayLike<LayerTreeNode>,
  );
  const previousActiveLayerIds = new Set(
    (target.activeLayers ?? [])
      .map((l) => l?.id)
      .filter((id): id is number => typeof id === "number"),
  );

  // On UXP wide-gamut documents (Adobe RGB / Display P3 / ProPhoto RGB), Photoshop's
  // `placeEvent` ignores PNG `sRGB` chunks. Pre-convert sRGB PNGs to match the target
  // document profile before placing (Companion handles exact binary ICC in Go instead).
  let fileToPlace = file;
  let colorTempFile: { delete?: () => Promise<void> } | null = null;
  const hasDesktopBridge =
    typeof (photoshop as unknown as { __henjiPlaceCompound?: unknown })
      ?.__henjiPlaceCompound === "function";
  if (!hasDesktopBridge) {
    let targetProfileName: string | undefined;
    try {
      const rawProfile = (target as unknown as { colorProfileName?: unknown })
        ?.colorProfileName;
      if (typeof rawProfile === "string") {
        targetProfileName = rawProfile;
      }
    } catch {
      targetProfileName = undefined;
    }
    const readableFile = file as unknown as {
      name?: string;
      read?: (opts: { format: unknown }) => Promise<ArrayBuffer | Uint8Array>;
    };
    if (
      resolveWideGamutTargetProfile(targetProfileName) &&
      typeof readableFile?.read === "function" &&
      typeof fs?.getTemporaryFolder === "function" &&
      formats?.binary !== undefined &&
      (!readableFile.name || /\.png$/i.test(readableFile.name))
    ) {
      try {
        const raw = await readableFile.read({ format: formats.binary });
        const rawBytes =
          raw instanceof Uint8Array
            ? raw
            : raw instanceof ArrayBuffer
              ? new Uint8Array(raw)
              : null;
        if (rawBytes && rawBytes.byteLength > 0) {
          const converted = convertSrgbPngForTargetProfile(
            rawBytes,
            targetProfileName,
          );
          if (converted !== rawBytes) {
            const tempFolder = await fs.getTemporaryFolder();
            const tmp = await tempFolder.createFile(
              `place_icc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.png`,
              { overwrite: true },
            );
            const buf =
              converted.byteOffset === 0 &&
              converted.byteLength === converted.buffer.byteLength
                ? converted.buffer
                : converted.buffer.slice(
                    converted.byteOffset,
                    converted.byteOffset + converted.byteLength,
                  );
            await tmp.write(buf, { format: formats.binary });
            colorTempFile = tmp;
            fileToPlace = tmp as unknown as typeof file;
          }
        }
      } catch {
        // Fall back to the original file if color pre-conversion cannot read/write temp storage.
      }
    }
  }

  let token: string;
  let placeRes: unknown[];
  try {
    token = await fs.createSessionToken(fileToPlace);
    placeRes = await action.batchPlay(
      [
        {
          _obj: "placeEvent",
          null: { _path: token, _kind: "local" },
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
  } finally {
    if (colorTempFile) {
      try {
        await colorTempFile.delete?.();
      } catch {
        // Best-effort temp file cleanup.
      }
    }
  }
  assertBatchPlaySucceeded(placeRes, {
    expectedCount: 1,
    fallbackMessage: "Photoshop failed to place image layer",
  });

  const placedLayer = target.activeLayers?.[0];
  if (
    !placedLayer ||
    typeof placedLayer.id !== "number" ||
    existingLayerIds.has(placedLayer.id) ||
    previousActiveLayerIds.has(placedLayer.id) ||
    !hasLayerId(
      target.layers as unknown as ArrayLike<LayerTreeNode>,
      placedLayer.id,
    )
  ) {
    throw new Error("Placed smart object layer not found in target document");
  }

  let deletePlacedOnError = true;
  try {
    let metrics: AlignSmartObjectMetrics;
    try {
      metrics = await alignSmartObjectToFullBounds(
        target,
        placedLayer.id,
        bounds,
        { fitMode, expectedNativeSize, expectedNativeSizeErrorMessage },
      );
    } catch (alignErr) {
      if (
        allowBoundsFallback &&
        alignErr instanceof SmartObjectMetricsUnavailableError
      ) {
        metrics = await alignLayerByVisibleBoundsFallback(
          target,
          placedLayer,
          bounds,
          fitMode ?? "contain",
        );
      } else {
        throw alignErr;
      }
    }

    deletePlacedOnError = false;
    return {
      layer: placedLayer,
      nativeWidth: metrics.nativeWidth,
      nativeHeight: metrics.nativeHeight,
    };
  } finally {
    if (deletePlacedOnError) {
      try {
        await placedLayer.delete?.();
      } catch {
        // Best-effort cleanup so a fallback path never leaves an orphan layer.
      }
    }
  }
}
