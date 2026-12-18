import { action, app, fs } from "../host";
import { assertBatchPlaySucceeded } from "../batch-play/result";

type PsDoc = NonNullable<typeof app.activeDocument>;
type PsLayer = PsDoc["layers"][number];

export interface FullCanvasPlacementBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PlaceFileAsSmartObjectOptions {
  target: PsDoc;
  file: Parameters<typeof fs.createSessionToken>[0];
  /** Target rectangle in document pixels for the placed file's FULL canvas (preserving transparent margins). */
  bounds: FullCanvasPlacementBounds;
  expectedNativeSize?: { width: number; height: number };
  expectedNativeSizeErrorMessage?: string;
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

/**
 * Inspect `smartObjectMore` on an existing Smart Object layer and transform it
 * so its full embedded canvas (including any transparent margins) maps 1:1
 * onto `bounds`. Caller must be inside `executeAsModal` with `target` active.
 */
export async function alignSmartObjectToFullBounds(
  target: PsDoc,
  layerId: number,
  bounds: FullCanvasPlacementBounds,
  options?: {
    expectedNativeSize?: { width: number; height: number };
    expectedNativeSizeErrorMessage?: string;
  },
): Promise<AlignSmartObjectMetrics> {
  const infoRes = await action.batchPlay(
    [
      {
        _obj: "get",
        _target: [
          { _property: "smartObjectMore" },
          { _ref: "layer", _id: layerId },
          { _ref: "document", _id: target.id },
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
  const quad = parseTransformQuad(smartObj?.transform);

  if (
    nativeWidth === null ||
    nativeHeight === null ||
    nativeWidth <= 0 ||
    nativeHeight <= 0 ||
    !quad
  ) {
    throw new Error("smartObjectMore metrics unavailable after placeEvent");
  }

  if (
    options?.expectedNativeSize &&
    (nativeWidth !== options.expectedNativeSize.width ||
      nativeHeight !== options.expectedNativeSize.height)
  ) {
    throw new PlacedLayerValidationError(
      options.expectedNativeSizeErrorMessage ||
        `Placed image size ${nativeWidth}x${nativeHeight} does not match expected ${options.expectedNativeSize.width}x${options.expectedNativeSize.height}`,
    );
  }

  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const curLeft = Math.min(...xs);
  const curRight = Math.max(...xs);
  const curTop = Math.min(...ys);
  const curBottom = Math.max(...ys);
  const curW = curRight - curLeft;
  const curH = curBottom - curTop;
  if (curW <= 0 || curH <= 0) {
    throw new Error("Invalid placed smart object transform bounds");
  }

  const scaleX = (bounds.width / curW) * 100;
  const scaleY = (bounds.height / curH) * 100;
  const dx = bounds.left + bounds.width / 2 - (curLeft + curRight) / 2;
  const dy = bounds.top + bounds.height / 2 - (curTop + curBottom) / 2;

  if (
    Math.abs(scaleX - 100) > 0.01 ||
    Math.abs(scaleY - 100) > 0.01 ||
    Math.abs(dx) > 0.01 ||
    Math.abs(dy) > 0.01
  ) {
    const transformRes = await action.batchPlay(
      [
        {
          _obj: "transform",
          _target: [{ _ref: "layer", _id: layerId }],
          freeTransformCenterState: {
            _enum: "quadCenterState",
            _value: "QCSAverage",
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
  }

  return { nativeWidth, nativeHeight };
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
    expectedNativeSize,
    expectedNativeSizeErrorMessage,
  } = options;

  const token = await fs.createSessionToken(file);
  const placeRes = await action.batchPlay(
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
  assertBatchPlaySucceeded(placeRes, {
    expectedCount: 1,
    fallbackMessage: "Photoshop failed to place image layer",
  });

  const placedLayer = target.activeLayers?.[0];
  if (!placedLayer || typeof placedLayer.id !== "number") {
    throw new Error("Placed smart object layer not found in target document");
  }

  let deletePlacedOnError = true;
  try {
    const { nativeWidth, nativeHeight } = await alignSmartObjectToFullBounds(
      target,
      placedLayer.id,
      bounds,
      { expectedNativeSize, expectedNativeSizeErrorMessage },
    );

    deletePlacedOnError = false;
    return {
      layer: placedLayer,
      nativeWidth,
      nativeHeight,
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
