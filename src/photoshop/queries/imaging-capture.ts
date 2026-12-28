/**
 * Shared non-destructive pixel normalization, resilient Imaging API pixel reads,
 * and trimmed-bounds restoration helpers for Photoshop (`imaging.getPixels`).
 */

import * as host from "../host";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import { clampToMaxPixels } from "../../shared/utils/size";

export const STANDARD_SRGB_PROFILE = "sRGB IEC61966-2.1";
export const MAX_UNSCALED_FALLBACK_PIXELS = 25_000_000;
const MAX_LAYER_STRATEGY_CACHE_SIZE = 64;

export interface CaptureBoundsRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface RawImagingPixelRead {
  width: number;
  height: number;
  components: number;
  data: Uint8Array | Uint16Array | Float32Array;
  sourceBounds: { left: number; top: number; right: number; bottom: number };
  level: number;
}

export type CompositePixelReadStrategy =
  | "direct"
  | "direct_target_native_depth"
  | "direct_no_target_size"
  | "direct_native_depth";

export interface NormalizedSelectionPixelRead {
  width: number;
  height: number;
  data: Uint8Array;
  sourceBounds: { left: number; top: number; right: number; bottom: number };
}

export interface ResilientSelectionReadOptions {
  maxPixels?: number;
  maxUnscaledPixels?: number;
  diagnosticTarget?: string;
}

export type LayerPixelReadStrategy =
  | CompositePixelReadStrategy
  | "isolated_composite";

export interface NormalizedImagingPixelRead extends RawImagingPixelRead {
  data: Uint8Array;
  sourceType: string;
  strategy: LayerPixelReadStrategy;
}

export interface ResilientCompositeReadOptions {
  applyAlpha?: boolean;
  maxUnscaledPixels?: number;
  diagnosticTarget?: string;
  /** Companion-only hint: skip flashing `doc.duplicate()` fallback if memory capture does not cover bounds. */
  skipFallbackExport?: boolean;
}

export interface ResilientLayerReadOptions {
  applyAlpha?: boolean;
  executionContext?: unknown;
  maxUnscaledPixels?: number;
}

interface LayerNodeLike {
  id: number;
  kind?: unknown;
  visible?: boolean;
  layers?: ArrayLike<LayerNodeLike> | null;
}

interface HostHistoryControlLike {
  suspendHistory(options: {
    documentID: number;
    name: string;
  }): Promise<unknown>;
  resumeHistory(suspensionID: unknown, commit: boolean): Promise<void>;
}

const LAYER_STRATEGY_ORDER: readonly LayerPixelReadStrategy[] = [
  "direct",
  "direct_target_native_depth",
  "direct_no_target_size",
  "direct_native_depth",
  "isolated_composite",
];

// Lightweight LRU cache keyed by `${documentId}:${layerId}` so repeated reads of
// a 16-bit Smart Object skip failing front tiers after the first fallback.
const layerStrategyCache = new Map<string, LayerPixelReadStrategy>();

function getRememberedLayerStrategy(
  key: string,
): LayerPixelReadStrategy | undefined {
  const existing = layerStrategyCache.get(key);
  if (!existing) return undefined;
  layerStrategyCache.delete(key);
  layerStrategyCache.set(key, existing);
  return existing;
}

function rememberLayerStrategy(
  key: string,
  strategy: LayerPixelReadStrategy,
): void {
  if (layerStrategyCache.has(key)) {
    layerStrategyCache.delete(key);
  } else if (layerStrategyCache.size >= MAX_LAYER_STRATEGY_CACHE_SIZE) {
    const oldestKey = layerStrategyCache.keys().next().value;
    if (oldestKey !== undefined) {
      layerStrategyCache.delete(oldestKey);
    }
  }
  layerStrategyCache.set(key, strategy);
}

/** Clear cached per-layer Imaging API fallback strategies (primarily for tests). */
export function clearLayerPixelStrategyCache(): void {
  layerStrategyCache.clear();
}

/**
 * Only pass `targetSize` to `imaging.getPixels` when strictly downscaling
 * without upscaling either axis (avoids Photoshop -32005 on 1:1 or upscaled requests).
 */
export function isStrictlyDownscaling(
  bounds: { width: number; height: number },
  targetSize?: { width: number; height: number } | null,
): targetSize is { width: number; height: number } {
  if (!targetSize) return false;
  return (
    targetSize.width > 0 &&
    targetSize.height > 0 &&
    targetSize.width <= bounds.width &&
    targetSize.height <= bounds.height &&
    (targetSize.width < bounds.width || targetSize.height < bounds.height)
  );
}

/**
 * Thrown when target document verification fails (closed or resized).
 * Callers must fail closed and never treat this as an Imaging API fallback trigger.
 */
export class DocumentIdentityError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "DocumentIdentityError";
  }
}

function bufferObjectTag(value: unknown): string {
  return Object.prototype.toString.call(value);
}

/**
 * Normalize any Photoshop Imaging API `getData()` buffer (8/16/32-bit typed array,
 * cross-realm ArrayBufferView, or raw ArrayBuffer) into an independent 8-bit Uint8Array.
 */
export function normalizePixelBufferToUint8(
  raw: unknown,
): { data: Uint8Array; sourceType: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const tag = bufferObjectTag(raw);

  if (
    raw instanceof Uint8Array ||
    raw instanceof Uint8ClampedArray ||
    tag === "[object Uint8Array]" ||
    tag === "[object Uint8ClampedArray]"
  ) {
    const data = ArrayBuffer.isView(raw)
      ? new Uint8Array(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
      : Uint8Array.from(raw as ArrayLike<number>);
    const sourceType =
      raw instanceof Uint8Array
        ? "Uint8Array"
        : tag === "[object Uint8Array]"
          ? "cross-realm-Uint8Array"
          : tag.slice(8, -1);
    return { data, sourceType };
  }

  if (raw instanceof Uint16Array || tag === "[object Uint16Array]") {
    const src = ArrayBuffer.isView(raw)
      ? new Uint16Array(
          raw.buffer,
          raw.byteOffset,
          Math.floor(raw.byteLength / 2),
        )
      : (raw as ArrayLike<number>);
    const out = new Uint8Array(src.length);
    for (let i = 0; i < src.length; i += 1) {
      out[i] = Math.round((src[i] * 255) / 65535);
    }
    return { data: out, sourceType: "Uint16Array" };
  }

  if (raw instanceof Float32Array || tag === "[object Float32Array]") {
    const src = ArrayBuffer.isView(raw)
      ? new Float32Array(
          raw.buffer,
          raw.byteOffset,
          Math.floor(raw.byteLength / 4),
        )
      : (raw as ArrayLike<number>);
    const out = new Uint8Array(src.length);
    for (let i = 0; i < src.length; i += 1) {
      out[i] = Math.max(0, Math.min(255, Math.round(src[i] * 255)));
    }
    return { data: out, sourceType: "Float32Array" };
  }

  if (ArrayBuffer.isView(raw)) {
    return {
      data: new Uint8Array(
        new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      ),
      sourceType: tag.startsWith("[object ") ? tag.slice(8, -1) : "ArrayBufferView",
    };
  }

  if (
    raw instanceof ArrayBuffer ||
    tag === "[object ArrayBuffer]" ||
    tag === "[object SharedArrayBuffer]"
  ) {
    return {
      data: new Uint8Array(new Uint8Array(raw as ArrayBuffer)),
      sourceType: tag.startsWith("[object ") ? tag.slice(8, -1) : "ArrayBuffer",
    };
  }

  return null;
}

export function copyTypedPixelData(
  raw: Uint8Array | Uint16Array | Float32Array | ArrayBufferView | ArrayBuffer,
): Uint8Array | Uint16Array | Float32Array {
  const tag = bufferObjectTag(raw);
  if (
    raw instanceof Uint8Array ||
    raw instanceof Uint8ClampedArray ||
    tag === "[object Uint8Array]" ||
    tag === "[object Uint8ClampedArray]"
  ) {
    return ArrayBuffer.isView(raw)
      ? new Uint8Array(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
      : Uint8Array.from(raw as unknown as ArrayLike<number>);
  }
  if (raw instanceof Uint16Array || tag === "[object Uint16Array]") {
    return ArrayBuffer.isView(raw)
      ? new Uint16Array(
          new Uint16Array(
            raw.buffer,
            raw.byteOffset,
            Math.floor(raw.byteLength / 2),
          ),
        )
      : Uint16Array.from(raw as unknown as ArrayLike<number>);
  }
  if (raw instanceof Float32Array || tag === "[object Float32Array]") {
    return ArrayBuffer.isView(raw)
      ? new Float32Array(
          new Float32Array(
            raw.buffer,
            raw.byteOffset,
            Math.floor(raw.byteLength / 4),
          ),
        )
      : Float32Array.from(raw as unknown as ArrayLike<number>);
  }
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(
      new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    );
  }
  return new Uint8Array(new Uint8Array(raw as ArrayBuffer));
}

export function toUint8Pixels(
  raw: Uint8Array | Uint16Array | Float32Array,
): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  const out = new Uint8Array(raw.length);
  if (raw instanceof Uint16Array) {
    for (let i = 0; i < raw.length; i += 1) {
      out[i] = Math.round((raw[i] * 255) / 65535);
    }
    return out;
  }
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = Math.max(0, Math.min(255, Math.round(raw[i] * 255)));
  }
  return out;
}

export function boundsMatchExactly(
  actual: { left: number; top: number; right: number; bottom: number },
  requested: CaptureBoundsRect,
): boolean {
  return (
    Math.abs(actual.left - requested.left) < 1e-3 &&
    Math.abs(actual.top - requested.top) < 1e-3 &&
    Math.abs(actual.right - requested.right) < 1e-3 &&
    Math.abs(actual.bottom - requested.bottom) < 1e-3
  );
}

/**
 * Convert 1/2/3/4-component 8/16/32-bit pixels into chunky 8-bit 3-channel RGB
 * matted onto pure white (matching `doc.flatten()` JPEG semantics).
 */
export function normalizeToWhiteMattedRgb(
  raw: Uint8Array | Uint16Array | Float32Array,
  width: number,
  height: number,
  components: number,
): Uint8Array {
  const bytes = toUint8Pixels(raw);
  const pixelCount = width * height;
  if (components === 3 && bytes.byteLength >= pixelCount * 3) {
    return bytes.byteLength === pixelCount * 3
      ? bytes
      : bytes.subarray(0, pixelCount * 3);
  }

  const rgb = new Uint8Array(pixelCount * 3);
  if (components === 4 && bytes.byteLength >= pixelCount * 4) {
    for (let i = 0; i < pixelCount; i += 1) {
      const src = i * 4;
      const dst = i * 3;
      const alpha = bytes[src + 3];
      if (alpha === 255) {
        rgb[dst] = bytes[src];
        rgb[dst + 1] = bytes[src + 1];
        rgb[dst + 2] = bytes[src + 2];
      } else if (alpha === 0) {
        rgb[dst] = 255;
        rgb[dst + 1] = 255;
        rgb[dst + 2] = 255;
      } else {
        const inv = 255 - alpha;
        rgb[dst] = Math.round((bytes[src] * alpha + 255 * inv) / 255);
        rgb[dst + 1] = Math.round((bytes[src + 1] * alpha + 255 * inv) / 255);
        rgb[dst + 2] = Math.round((bytes[src + 2] * alpha + 255 * inv) / 255);
      }
    }
    return rgb;
  }

  if (components === 2 && bytes.byteLength >= pixelCount * 2) {
    for (let i = 0; i < pixelCount; i += 1) {
      const gray = bytes[i * 2];
      const alpha = bytes[i * 2 + 1];
      const v =
        alpha === 255
          ? gray
          : alpha === 0
            ? 255
            : Math.round((gray * alpha + 255 * (255 - alpha)) / 255);
      const dst = i * 3;
      rgb[dst] = v;
      rgb[dst + 1] = v;
      rgb[dst + 2] = v;
    }
    return rgb;
  }

  if (components === 1 && bytes.byteLength >= pixelCount) {
    for (let i = 0; i < pixelCount; i += 1) {
      const v = bytes[i];
      const dst = i * 3;
      rgb[dst] = v;
      rgb[dst + 1] = v;
      rgb[dst + 2] = v;
    }
    return rgb;
  }

  rgb.fill(255);
  return rgb;
}

/**
 * Convert 1/2/3/4-component pixels into chunky 8-bit RGB (opaque) or RGBA
 * (alpha-preserving) suitable for PNG encoding.
 */
export function normalizeToAlphaPreservingPixels(
  raw: Uint8Array | Uint16Array | Float32Array,
  width: number,
  height: number,
  components: number,
): { data: Uint8Array; channels: 3 | 4 } {
  const bytes = toUint8Pixels(raw);
  const pixelCount = width * height;
  if (components === 4 && bytes.byteLength >= pixelCount * 4) {
    return {
      data:
        bytes.byteLength === pixelCount * 4
          ? bytes
          : bytes.subarray(0, pixelCount * 4),
      channels: 4,
    };
  }
  if (components === 3 && bytes.byteLength >= pixelCount * 3) {
    return {
      data:
        bytes.byteLength === pixelCount * 3
          ? bytes
          : bytes.subarray(0, pixelCount * 3),
      channels: 3,
    };
  }
  if (components === 2 && bytes.byteLength >= pixelCount * 2) {
    const rgba = new Uint8Array(pixelCount * 4);
    for (let i = 0; i < pixelCount; i += 1) {
      const gray = bytes[i * 2];
      const alpha = bytes[i * 2 + 1];
      const dst = i * 4;
      rgba[dst] = gray;
      rgba[dst + 1] = gray;
      rgba[dst + 2] = gray;
      rgba[dst + 3] = alpha;
    }
    return { data: rgba, channels: 4 };
  }
  if (components === 1 && bytes.byteLength >= pixelCount) {
    const rgb = new Uint8Array(pixelCount * 3);
    for (let i = 0; i < pixelCount; i += 1) {
      const gray = bytes[i];
      const dst = i * 3;
      rgb[dst] = gray;
      rgb[dst + 1] = gray;
      rgb[dst + 2] = gray;
    }
    return { data: rgb, channels: 3 };
  }
  return { data: new Uint8Array(pixelCount * 4), channels: 4 };
}

function bilinearPlaceIntoCanvas(
  src: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  srcChannels: 3 | 4,
  out: Uint8Array,
  outChannels: 3 | 4,
  targetWidth: number,
  targetHeight: number,
  sourceBounds: { left: number; top: number; right: number; bottom: number },
  level: number,
  requested: CaptureBoundsRect,
): void {
  const levelScale = 2 ** Math.max(0, level || 0);
  const actualLeft = sourceBounds.left * levelScale;
  const actualTop = sourceBounds.top * levelScale;
  const actualRight = sourceBounds.right * levelScale;
  const actualBottom = sourceBounds.bottom * levelScale;

  const dstLeft =
    ((actualLeft - requested.left) / requested.width) * targetWidth;
  const dstTop =
    ((actualTop - requested.top) / requested.height) * targetHeight;
  const dstWidth =
    ((actualRight - actualLeft) / requested.width) * targetWidth;
  const dstHeight =
    ((actualBottom - actualTop) / requested.height) * targetHeight;
  if (dstWidth <= 0 || dstHeight <= 0) return;

  const dstRight = dstLeft + dstWidth;
  const dstBottom = dstTop + dstHeight;
  let xStart = Math.max(0, Math.floor(dstLeft + 0.5));
  let yStart = Math.max(0, Math.floor(dstTop + 0.5));
  let xEnd = Math.min(targetWidth, Math.ceil(dstRight - 0.5));
  let yEnd = Math.min(targetHeight, Math.ceil(dstBottom - 0.5));
  if (xStart >= xEnd) {
    xStart = Math.max(0, Math.min(targetWidth - 1, Math.floor(dstLeft)));
    xEnd = Math.min(targetWidth, xStart + 1);
  }
  if (yStart >= yEnd) {
    yStart = Math.max(0, Math.min(targetHeight - 1, Math.floor(dstTop)));
    yEnd = Math.min(targetHeight, yStart + 1);
  }
  const maxSrcX = srcWidth - 1;
  const maxSrcY = srcHeight - 1;

  for (let y = yStart; y < yEnd; y += 1) {
    const v = Math.max(
      0,
      Math.min(maxSrcY, ((y + 0.5 - dstTop) / dstHeight) * srcHeight - 0.5),
    );
    const y0 = Math.floor(v);
    const y1 = Math.min(maxSrcY, y0 + 1);
    const fy = v - y0;
    const invFy = 1 - fy;

    for (let x = xStart; x < xEnd; x += 1) {
      const u = Math.max(
        0,
        Math.min(maxSrcX, ((x + 0.5 - dstLeft) / dstWidth) * srcWidth - 0.5),
      );
      const x0 = Math.floor(u);
      const x1 = Math.min(maxSrcX, x0 + 1);
      const fx = u - x0;
      const invFx = 1 - fx;

      const i00 = (y0 * srcWidth + x0) * srcChannels;
      const i10 = (y0 * srcWidth + x1) * srcChannels;
      const i01 = (y1 * srcWidth + x0) * srcChannels;
      const i11 = (y1 * srcWidth + x1) * srcChannels;
      const dst = (y * targetWidth + x) * outChannels;

      if (srcChannels === 4) {
        // Interpolate RGBA in premultiplied-alpha space so transparent RGB=(0,0,0)
        // never bleeds dark halos into anti-aliased edges.
        const w00 = invFx * invFy;
        const w10 = fx * invFy;
        const w01 = invFx * fy;
        const w11 = fx * fy;
        const a00 = src[i00 + 3];
        const a10 = src[i10 + 3];
        const a01 = src[i01 + 3];
        const a11 = src[i11 + 3];
        const alpha = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
        if (alpha >= 0.5) {
          const invAlpha = 1 / alpha;
          for (let c = 0; c < 3; c += 1) {
            const premult =
              src[i00 + c] * a00 * w00 +
              src[i10 + c] * a10 * w10 +
              src[i01 + c] * a01 * w01 +
              src[i11 + c] * a11 * w11;
            out[dst + c] = Math.max(
              0,
              Math.min(255, Math.round(premult * invAlpha)),
            );
          }
          if (outChannels === 4) {
            out[dst + 3] = Math.max(0, Math.min(255, Math.round(alpha)));
          }
        } else {
          out[dst] = 0;
          out[dst + 1] = 0;
          out[dst + 2] = 0;
          if (outChannels === 4) {
            out[dst + 3] = 0;
          }
        }
      } else {
        for (let c = 0; c < srcChannels; c += 1) {
          const top = src[i00 + c] * invFx + src[i10 + c] * fx;
          const bot = src[i01 + c] * invFx + src[i11 + c] * fx;
          out[dst + c] = Math.round(top * invFy + bot * fy);
        }
        if (outChannels === 4 && srcChannels === 3) {
          out[dst + 3] = 255;
        }
      }
    }
  }
}

function tryRestoreCanvasNative(
  read: RawImagingPixelRead,
  requested: CaptureBoundsRect,
  targetWidth: number,
  targetHeight: number,
  whiteMat: boolean,
): { data: Uint8Array; channels: 3 | 4 } | null {
  const nativeFn = (
    globalThis as {
      __NATIVE__?: {
        restoreCanvasPixels?: (
          raw: ArrayBufferView,
          metaJson: string,
        ) => Uint8Array | null;
      };
    }
  ).__NATIVE__?.restoreCanvasPixels;
  if (typeof nativeFn !== "function") return null;
  const bitKind =
    read.data instanceof Uint16Array
      ? 1
      : read.data instanceof Float32Array
        ? 2
        : 0;
  const packed = nativeFn(
    read.data,
    JSON.stringify({
      srcW: read.width,
      srcH: read.height,
      components: read.components,
      bitKind,
      srcBounds: [
        read.sourceBounds.left,
        read.sourceBounds.top,
        read.sourceBounds.right,
        read.sourceBounds.bottom,
      ],
      level: Math.max(0, read.level || 0),
      reqBounds: [
        requested.left,
        requested.top,
        requested.right,
        requested.bottom,
      ],
      dstW: targetWidth,
      dstH: targetHeight,
      whiteMat,
    }),
  );
  if (!packed || packed.byteLength <= 1) return null;
  const ch = packed[0];
  if (ch !== 3 && ch !== 4) return null;
  const expected = targetWidth * targetHeight * ch;
  if (packed.byteLength !== 1 + expected) return null;
  return { data: packed.subarray(1), channels: ch };
}

/**
 * Restore pixels returned by `imaging.getPixels` (which Photoshop trims around
 * transparent edges and may read from a pyramid level) into an exact
 * `targetWidth x targetHeight` white-matted sRGB buffer matching `requested`.
 */
export function restoreRgbToWhiteCanvas(
  read: RawImagingPixelRead | null,
  requested: CaptureBoundsRect,
  targetWidth: number,
  targetHeight: number,
): Uint8Array {
  const outLen = targetWidth * targetHeight * 3;
  if (!read || read.width <= 0 || read.height <= 0) {
    const blank = new Uint8Array(outLen);
    blank.fill(255);
    return blank;
  }

  const level = Math.max(0, read.level || 0);
  if (
    read.components === 3 &&
    read.data instanceof Uint8Array &&
    level === 0 &&
    read.width === targetWidth &&
    read.height === targetHeight &&
    read.data.byteLength >= outLen &&
    boundsMatchExactly(read.sourceBounds, requested)
  ) {
    return read.data.byteLength === outLen
      ? read.data
      : read.data.subarray(0, outLen);
  }

  const fast = tryRestoreCanvasNative(
    read,
    requested,
    targetWidth,
    targetHeight,
    true,
  );
  if (fast && fast.channels === 3) {
    return fast.data;
  }

  const srcRgb = normalizeToWhiteMattedRgb(
    read.data,
    read.width,
    read.height,
    read.components,
  );
  if (
    level === 0 &&
    read.width === targetWidth &&
    read.height === targetHeight &&
    boundsMatchExactly(read.sourceBounds, requested)
  ) {
    return srcRgb;
  }

  const out = new Uint8Array(outLen);
  out.fill(255);
  bilinearPlaceIntoCanvas(
    srcRgb,
    read.width,
    read.height,
    3,
    out,
    3,
    targetWidth,
    targetHeight,
    read.sourceBounds,
    level,
    requested,
  );
  return out;
}

/**
 * Restore pixels returned by `imaging.getPixels({ applyAlpha: false })` into
 * an exact `targetWidth x targetHeight` buffer preserving full transparency.
 * Empty/trimmed margins become transparent RGBA `(0,0,0,0)`; opaque untrimmed
 * documents remain compact 3-channel RGB.
 */
export function restorePixelsToTransparentCanvas(
  read: RawImagingPixelRead | null,
  requested: CaptureBoundsRect,
  targetWidth: number,
  targetHeight: number,
): { data: Uint8Array; channels: 3 | 4 } {
  if (!read || read.width <= 0 || read.height <= 0) {
    return {
      data: new Uint8Array(targetWidth * targetHeight * 4),
      channels: 4,
    };
  }

  const level = Math.max(0, read.level || 0);
  const exactBounds =
    level === 0 &&
    read.width === targetWidth &&
    read.height === targetHeight &&
    boundsMatchExactly(read.sourceBounds, requested);
  if (
    exactBounds &&
    read.data instanceof Uint8Array &&
    (read.components === 3 || read.components === 4) &&
    read.data.byteLength >= targetWidth * targetHeight * read.components
  ) {
    const ch = read.components as 3 | 4;
    const expected = targetWidth * targetHeight * ch;
    return {
      data:
        read.data.byteLength === expected
          ? read.data
          : read.data.subarray(0, expected),
      channels: ch,
    };
  }

  const fast = tryRestoreCanvasNative(
    read,
    requested,
    targetWidth,
    targetHeight,
    false,
  );
  if (fast) {
    return fast;
  }

  const normalized = normalizeToAlphaPreservingPixels(
    read.data,
    read.width,
    read.height,
    read.components,
  );
  if (exactBounds) {
    return normalized;
  }

  // If Photoshop trimmed empty margins, output MUST be RGBA so empty borders stay transparent.
  const trimmed =
    level > 0 || !boundsMatchExactly(read.sourceBounds, requested);
  const outChannels: 3 | 4 =
    normalized.channels === 4 || trimmed ? 4 : 3;
  const out = new Uint8Array(targetWidth * targetHeight * outChannels);
  bilinearPlaceIntoCanvas(
    normalized.data,
    read.width,
    read.height,
    normalized.channels,
    out,
    outChannels,
    targetWidth,
    targetHeight,
    read.sourceBounds,
    level,
    requested,
  );
  return { data: out, channels: outChannels };
}

function toLayerArray(
  collection: ArrayLike<LayerNodeLike> | null | undefined,
): LayerNodeLike[] {
  if (!collection || typeof collection.length !== "number") return [];
  const items: LayerNodeLike[] = [];
  for (let i = 0; i < collection.length; i += 1) {
    const item = collection[i];
    if (item) items.push(item);
  }
  return items;
}

function isGroupLayer(layer: LayerNodeLike): boolean {
  if (String(layer.kind ?? "").toLowerCase() === "group") return true;
  return layer.layers != null && typeof layer.layers.length === "number";
}

function findLayerWithAncestors(
  layers: ArrayLike<LayerNodeLike> | null | undefined,
  targetId: number,
  ancestors: number[] = [],
): { layer: LayerNodeLike; ancestorIds: Set<number> } | null {
  for (const layer of toLayerArray(layers)) {
    if (layer.id === targetId) {
      return { layer, ancestorIds: new Set(ancestors) };
    }
    if (isGroupLayer(layer)) {
      const found = findLayerWithAncestors(layer.layers, targetId, [
        ...ancestors,
        layer.id,
      ]);
      if (found) return found;
    }
  }
  return null;
}

function isolateLayerVisibilityTracked(
  layers: ArrayLike<LayerNodeLike> | null | undefined,
  targetId: number,
  ancestorIds: Set<number>,
  appliedChanges: Array<{ layer: LayerNodeLike; prevVisible: boolean }>,
): void {
  for (const layer of toLayerArray(layers)) {
    if (layer.id === targetId) {
      const prevVisible = Boolean(layer.visible);
      if (!prevVisible) {
        layer.visible = true;
        appliedChanges.push({ layer, prevVisible });
      }
      // Keep child visibilities inside a target group untouched.
      continue;
    }
    if (ancestorIds.has(layer.id)) {
      const prevVisible = Boolean(layer.visible);
      if (!prevVisible) {
        layer.visible = true;
        appliedChanges.push({ layer, prevVisible });
      }
      isolateLayerVisibilityTracked(
        layer.layers,
        targetId,
        ancestorIds,
        appliedChanges,
      );
      continue;
    }
    const prevVisible = Boolean(layer.visible);
    if (prevVisible) {
      layer.visible = false;
      appliedChanges.push({ layer, prevVisible });
    }
  }
}

function extractHostControl(
  executionContext: unknown,
): HostHistoryControlLike | null {
  const hostControl = (
    executionContext as
      | { hostControl?: Partial<HostHistoryControlLike> }
      | undefined
  )?.hostControl;
  if (
    !hostControl ||
    typeof hostControl.suspendHistory !== "function" ||
    typeof hostControl.resumeHistory !== "function"
  ) {
    return null;
  }
  return hostControl as HostHistoryControlLike;
}

function findTargetDocument(documentId: number) {
  const docs = host.app?.documents;
  if (Array.isArray(docs)) {
    const found = docs.find((candidate) => candidate.id === documentId);
    if (found) return found;
  }
  return host.app?.activeDocument?.id === documentId
    ? host.app.activeDocument
    : null;
}

async function readSingleImagingPixels(
  options: Parameters<typeof host.imaging.getPixels>[0],
  fallbackSourceBounds: {
    left: number;
    top: number;
    right: number;
    bottom: number;
  },
): Promise<Omit<NormalizedImagingPixelRead, "strategy"> | null> {
  if (typeof host.imaging?.getPixels !== "function") return null;
  const result = await host.imaging.getPixels(options);
  try {
    const imageData = result?.imageData;
    if (!imageData || imageData.width <= 0 || imageData.height <= 0) {
      recordDiagnostic("capture", "read_pixels_empty", {
        width: imageData?.width ?? 0,
        height: imageData?.height ?? 0,
      });
      return null;
    }
    // Always request fullRange: true so 16-bit documents return [0..65535]
    // instead of Photoshop's legacy [0..32768] half-range.
    const raw = await imageData.getData({ chunky: true, fullRange: true });
    const normalized = normalizePixelBufferToUint8(raw);
    if (!normalized) {
      recordDiagnostic("capture", "read_pixels_unsupported_buffer", {
        rawType: Object.prototype.toString.call(raw),
      });
      return null;
    }
    if (normalized.sourceType !== "Uint8Array") {
      recordDiagnostic("capture", "read_pixels_normalized", {
        sourceType: normalized.sourceType,
        components: imageData.components,
        size: `${imageData.width}x${imageData.height}`,
      });
    }
    return {
      width: imageData.width,
      height: imageData.height,
      components: imageData.components,
      data: normalized.data,
      sourceType: normalized.sourceType,
      sourceBounds: result.sourceBounds ?? fallbackSourceBounds,
      level: result.level ?? 0,
    };
  } finally {
    await result?.imageData?.dispose?.();
  }
}

/**
 * Bilinearly resample a single-channel 8-bit grayscale mask buffer.
 */
export function resampleGrayscaleBilinear(
  src: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
): Uint8Array {
  if (srcWidth === dstWidth && srcHeight === dstHeight) {
    return src;
  }
  const out = new Uint8Array(dstWidth * dstHeight);
  if (srcWidth <= 0 || srcHeight <= 0 || dstWidth <= 0 || dstHeight <= 0) {
    return out;
  }
  const maxSrcX = srcWidth - 1;
  const maxSrcY = srcHeight - 1;
  for (let y = 0; y < dstHeight; y += 1) {
    const v = Math.max(
      0,
      Math.min(maxSrcY, ((y + 0.5) / dstHeight) * srcHeight - 0.5),
    );
    const y0 = Math.floor(v);
    const y1 = Math.min(maxSrcY, y0 + 1);
    const fy = v - y0;
    const invFy = 1 - fy;
    const row0 = y0 * srcWidth;
    const row1 = y1 * srcWidth;
    const dstRow = y * dstWidth;
    for (let x = 0; x < dstWidth; x += 1) {
      const u = Math.max(
        0,
        Math.min(maxSrcX, ((x + 0.5) / dstWidth) * srcWidth - 0.5),
      );
      const x0 = Math.floor(u);
      const x1 = Math.min(maxSrcX, x0 + 1);
      const fx = u - x0;
      const top = src[row0 + x0] * (1 - fx) + src[row0 + x1] * fx;
      const bot = src[row1 + x0] * (1 - fx) + src[row1 + x1] * fx;
      out[dstRow + x] = Math.round(top * invFy + bot * fy);
    }
  }
  return out;
}

function extractFirstGrayscaleChannel(
  data: Uint8Array,
  pixelCount: number,
  components: number,
): Uint8Array {
  const step = Math.max(1, components);
  if (step === 1 && data.length >= pixelCount) {
    return data.length === pixelCount ? data : data.subarray(0, pixelCount);
  }
  const out = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i += 1) {
    out[i] = data[i * step] ?? 0;
  }
  return out;
}

/**
 * Read active selection pixels via `imaging.getSelection`, automatically
 * retrying without `targetSize` (when selection area <= 25MP) and downsampling
 * in JS if Photoshop rejects `targetSize` (e.g. -32005 on 16-bit documents).
 */
export async function readSelectionPixelsResilient(
  documentId: number,
  sourceBounds: { left: number; top: number; right: number; bottom: number },
  targetSize?: { width: number; height: number } | null,
  options: ResilientSelectionReadOptions = {},
): Promise<NormalizedSelectionPixelRead | null> {
  if (typeof host.imaging?.getSelection !== "function") return null;
  const boundsWidth = Math.max(0, sourceBounds.right - sourceBounds.left);
  const boundsHeight = Math.max(0, sourceBounds.bottom - sourceBounds.top);
  const maxUnscaledPixels =
    options.maxUnscaledPixels ?? MAX_UNSCALED_FALLBACK_PIXELS;
  const downscale = isStrictlyDownscaling(
    { width: boundsWidth, height: boundsHeight },
    targetSize,
  );
  const canFallbackUnscaled =
    downscale && boundsWidth * boundsHeight <= maxUnscaledPixels;

  const readOnce = async (
    useTargetSize: boolean,
  ): Promise<NormalizedSelectionPixelRead | null> => {
    const selectionResult = await host.imaging.getSelection({
      documentID: documentId,
      sourceBounds,
      ...(useTargetSize && targetSize ? { targetSize } : {}),
    });
    try {
      const imageData = selectionResult?.imageData;
      if (!imageData || imageData.width <= 0 || imageData.height <= 0) {
        return null;
      }
      const raw = await imageData.getData({ chunky: true, fullRange: true });
      const normalized = normalizePixelBufferToUint8(raw);
      if (!normalized) return null;
      const pixelCount = imageData.width * imageData.height;
      const data = extractFirstGrayscaleChannel(
        normalized.data,
        pixelCount,
        imageData.components ?? 1,
      );
      return {
        width: imageData.width,
        height: imageData.height,
        data,
        sourceBounds: selectionResult.sourceBounds ?? sourceBounds,
      };
    } finally {
      await selectionResult?.imageData?.dispose?.();
    }
  };

  try {
    return await readOnce(downscale);
  } catch (primaryError) {
    if (!canFallbackUnscaled) {
      throw primaryError;
    }
    const fallback = await readOnce(false);
    if (options.diagnosticTarget) {
      recordDiagnostic("capture", "read_selection_fallback", {
        target: options.diagnosticTarget,
        strategy: "direct_no_target_size",
        primaryError,
      });
    }
    if (!fallback) return null;
    if (
      options.maxPixels &&
      fallback.width * fallback.height > options.maxPixels
    ) {
      const clamped = clampToMaxPixels(
        fallback.width,
        fallback.height,
        options.maxPixels,
      );
      if (clamped.width !== fallback.width || clamped.height !== fallback.height) {
        return {
          ...fallback,
          width: clamped.width,
          height: clamped.height,
          data: resampleGrayscaleBilinear(
            fallback.data,
            fallback.width,
            fallback.height,
            clamped.width,
            clamped.height,
          ),
        };
      }
    }
    return fallback;
  }
}

/**
 * Read composite document pixels (no `layerID`) with progressive fallback:
 * 1. Direct sRGB 8-bit (`targetSize` only when strictly downscaling)
 * 2. When downscaling: keep `targetSize`, omit `componentSize` (native 16/32-bit
 *    downscaled read normalized via `fullRange: true` — fast & low memory on 24–61MP RAW)
 * 3. When downscaling and bounds <= 25MP: omit `targetSize` (8-bit)
 * 4. Omit both `targetSize` & `componentSize` (native depth; skipped when downscaling > 25MP)
 */
export async function readCompositePixelsResilient(
  documentId: number,
  clampedBounds: CaptureBoundsRect,
  targetSize?: { width: number; height: number } | null,
  options: ResilientCompositeReadOptions = {},
): Promise<NormalizedImagingPixelRead | null> {
  if (typeof host.imaging?.getPixels !== "function") return null;
  const applyAlpha = options.applyAlpha ?? false;
  const maxUnscaledPixels =
    options.maxUnscaledPixels ?? MAX_UNSCALED_FALLBACK_PIXELS;
  const sourceBounds = {
    left: clampedBounds.left,
    top: clampedBounds.top,
    right: clampedBounds.right,
    bottom: clampedBounds.bottom,
  };
  const downscale = isStrictlyDownscaling(clampedBounds, targetSize);
  const canReadUnscaled =
    clampedBounds.width * clampedBounds.height <= maxUnscaledPixels;

  const attempts: Array<{
    strategy: CompositePixelReadStrategy;
    useTargetSize: boolean;
    componentSize?: 8;
  }> = [
    {
      strategy: "direct",
      useTargetSize: downscale,
      componentSize: 8,
    },
  ];
  if (downscale) {
    attempts.push({
      strategy: "direct_target_native_depth",
      useTargetSize: true,
      componentSize: undefined,
    });
    if (canReadUnscaled) {
      attempts.push({
        strategy: "direct_no_target_size",
        useTargetSize: false,
        componentSize: 8,
      });
      attempts.push({
        strategy: "direct_native_depth",
        useTargetSize: false,
        componentSize: undefined,
      });
    }
  } else {
    attempts.push({
      strategy: "direct_native_depth",
      useTargetSize: false,
      componentSize: undefined,
    });
  }

  let primaryError: unknown;
  let lastError: unknown;

  for (const attempt of attempts) {
    try {
      const read = await readSingleImagingPixels(
        {
          documentID: documentId,
          sourceBounds,
          ...(attempt.useTargetSize && targetSize ? { targetSize } : {}),
          colorSpace: "RGB",
          colorProfile: STANDARD_SRGB_PROFILE,
          ...(attempt.componentSize !== undefined
            ? { componentSize: attempt.componentSize }
            : {}),
          applyAlpha,
          ...(options.skipFallbackExport ? { skipFallbackExport: true } : {}),
        } as Parameters<typeof host.imaging.getPixels>[0],
        sourceBounds,
      );
      if (
        attempt.strategy !== "direct" &&
        primaryError !== undefined &&
        options.diagnosticTarget
      ) {
        recordDiagnostic("capture", "read_pixels_fallback", {
          target: options.diagnosticTarget,
          strategy: attempt.strategy,
          primaryError,
        });
      }
      return read ? { ...read, strategy: attempt.strategy } : null;
    } catch (error) {
      if (primaryError === undefined) primaryError = error;
      lastError = error;
    }
  }

  throw lastError;
}

async function readIsolatedLayerComposite(
  documentId: number,
  layerId: number,
  clampedBounds: CaptureBoundsRect,
  targetSize: { width: number; height: number } | null | undefined,
  options: ResilientLayerReadOptions,
  priorError: unknown,
): Promise<NormalizedImagingPixelRead | null> {
  const doc = findTargetDocument(documentId);
  if (!doc) {
    throw priorError ?? new Error("Target document is not open");
  }
  const match = findLayerWithAncestors(
    doc.layers as unknown as ArrayLike<LayerNodeLike>,
    layerId,
  );
  if (!match) {
    throw (
      priorError ??
      new Error(`Layer ${layerId} not found in document ${documentId}`)
    );
  }

  const hostControl = extractHostControl(options.executionContext);
  let suspensionID: unknown = null;
  if (hostControl) {
    try {
      suspensionID = await hostControl.suspendHistory({
        documentID: doc.id,
        name: "Read Layer Pixels",
      });
    } catch {
      // Caller (e.g. executeImagePlacement) already holds an active history suspension.
      suspensionID = null;
    }
  }

  const previousActiveDoc = host.app?.activeDocument;
  let switchedActiveDoc = false;
  if (host.app && host.app.activeDocument?.id !== doc.id) {
    try {
      host.app.activeDocument = doc;
      switchedActiveDoc = true;
    } catch {
      // Proceed even if activeDocument cannot be switched.
    }
  }

  const appliedChanges: Array<{ layer: LayerNodeLike; prevVisible: boolean }> =
    [];
  try {
    isolateLayerVisibilityTracked(
      doc.layers as unknown as ArrayLike<LayerNodeLike>,
      layerId,
      match.ancestorIds,
      appliedChanges,
    );
    const read = await readCompositePixelsResilient(
      documentId,
      clampedBounds,
      targetSize,
      {
        applyAlpha: options.applyAlpha ?? false,
        maxUnscaledPixels: options.maxUnscaledPixels,
      },
    );
    return read ? { ...read, strategy: "isolated_composite" } : null;
  } finally {
    // Always restore modified layer visibilities in strict reverse order first.
    for (let i = appliedChanges.length - 1; i >= 0; i -= 1) {
      try {
        appliedChanges[i].layer.visible = appliedChanges[i].prevVisible;
      } catch {
        // Best-effort restore each layer even if one throws.
      }
    }
    if (suspensionID !== null && hostControl) {
      try {
        await hostControl.resumeHistory(suspensionID, false);
      } catch {
        // Ignore resume errors when outer scope owns history.
      }
    }
    if (
      switchedActiveDoc &&
      previousActiveDoc &&
      previousActiveDoc.id !== doc.id &&
      host.app?.documents?.find((candidate) => candidate.id === previousActiveDoc.id)
    ) {
      try {
        host.app.activeDocument = previousActiveDoc;
      } catch {
        // Best-effort active document restore.
      }
    }
  }
}

/**
 * 5-tier adaptive layer pixel reader for Photoshop 16/32-bit documents and Smart Objects:
 * - Tier 0 (`direct`): fast path, passing `targetSize` only when strictly downscaling
 * - Tier 1 (`direct_target_native_depth`): when downscaling, keep `targetSize` and omit `componentSize`
 *   (reads a downscaled 16/32-bit buffer and normalizes via `fullRange: true` — avoids 64MB full-res reads
 *   and visibility-toggling composite fallbacks on 16-bit selections)
 * - Tier 2 (`direct_no_target_size`): omit `targetSize` when bounds <= 25MP
 * - Tier 3 (`direct_native_depth`): omit `targetSize` & `componentSize`, normalize 16/32-bit via `fullRange: true`
 * - Tier 4 (`isolated_composite`): isolate target layer & ancestor visibility, read composite without `layerID`,
 *   and strictly restore visibility in reverse order (safe inside an already-suspended history transaction).
 *
 * Remembers the winning fallback tier per `(documentId, layerId)` to avoid repeating failing calls.
 */
export async function readLayerPixelsResilient(
  documentId: number,
  layerId: number,
  clampedBounds: CaptureBoundsRect,
  targetSize?: { width: number; height: number } | null,
  options: ResilientLayerReadOptions = {},
): Promise<NormalizedImagingPixelRead | null> {
  if (typeof host.imaging?.getPixels !== "function") return null;
  const applyAlpha = options.applyAlpha ?? false;
  const maxUnscaledPixels =
    options.maxUnscaledPixels ?? MAX_UNSCALED_FALLBACK_PIXELS;
  const sourceBounds = {
    left: clampedBounds.left,
    top: clampedBounds.top,
    right: clampedBounds.right,
    bottom: clampedBounds.bottom,
  };
  const downscale = isStrictlyDownscaling(clampedBounds, targetSize);
  const canReadUnscaled =
    clampedBounds.width * clampedBounds.height <= maxUnscaledPixels;

  const cacheKey = `${documentId}:${layerId}`;
  const remembered = getRememberedLayerStrategy(cacheKey);
  const startIndex = remembered ? LAYER_STRATEGY_ORDER.indexOf(remembered) : 0;

  let primaryError: unknown;
  let lastError: unknown;
  let triedUnscaled8Bit = false;
  let triedTargetNativeDepth = false;

  for (
    let tierIndex = Math.max(0, startIndex);
    tierIndex < LAYER_STRATEGY_ORDER.length;
    tierIndex += 1
  ) {
    const strategy = LAYER_STRATEGY_ORDER[tierIndex];

    if (strategy === "direct_target_native_depth") {
      if (!downscale || !targetSize) {
        continue;
      }
    }

    if (strategy === "direct_no_target_size") {
      if (!canReadUnscaled || triedUnscaled8Bit) {
        continue;
      }
    }

    if (strategy === "direct_native_depth") {
      if (!canReadUnscaled && downscale && triedTargetNativeDepth) {
        continue;
      }
    }

    try {
      let read: NormalizedImagingPixelRead | null = null;
      if (strategy === "direct") {
        if (!downscale) triedUnscaled8Bit = true;
        const raw = await readSingleImagingPixels(
          {
            documentID: documentId,
            layerID: layerId,
            sourceBounds,
            ...(downscale && targetSize ? { targetSize } : {}),
            colorSpace: "RGB",
            colorProfile: STANDARD_SRGB_PROFILE,
            componentSize: 8,
            applyAlpha,
          },
          sourceBounds,
        );
        read = raw ? { ...raw, strategy } : null;
      } else if (strategy === "direct_target_native_depth") {
        triedTargetNativeDepth = true;
        const raw = await readSingleImagingPixels(
          {
            documentID: documentId,
            layerID: layerId,
            sourceBounds,
            ...(targetSize ? { targetSize } : {}),
            colorSpace: "RGB",
            colorProfile: STANDARD_SRGB_PROFILE,
            applyAlpha,
          },
          sourceBounds,
        );
        read = raw ? { ...raw, strategy } : null;
      } else if (strategy === "direct_no_target_size") {
        triedUnscaled8Bit = true;
        const raw = await readSingleImagingPixels(
          {
            documentID: documentId,
            layerID: layerId,
            sourceBounds,
            colorSpace: "RGB",
            colorProfile: STANDARD_SRGB_PROFILE,
            componentSize: 8,
            applyAlpha,
          },
          sourceBounds,
        );
        read = raw ? { ...raw, strategy } : null;
      } else if (strategy === "direct_native_depth") {
        const useTargetSize = canReadUnscaled ? false : downscale;
        const raw = await readSingleImagingPixels(
          {
            documentID: documentId,
            layerID: layerId,
            sourceBounds,
            ...(useTargetSize && targetSize ? { targetSize } : {}),
            colorSpace: "RGB",
            colorProfile: STANDARD_SRGB_PROFILE,
            applyAlpha,
          },
          sourceBounds,
        );
        read = raw ? { ...raw, strategy } : null;
      } else {
        read = await readIsolatedLayerComposite(
          documentId,
          layerId,
          clampedBounds,
          targetSize,
          options,
          lastError,
        );
      }

      if (strategy !== "direct" && strategy !== remembered) {
        rememberLayerStrategy(cacheKey, strategy);
        recordDiagnostic("capture", "read_pixels_fallback", {
          target: "layer",
          strategy,
          primaryError,
        });
      }
      return read;
    } catch (error) {
      if (primaryError === undefined) primaryError = error;
      lastError = error;
    }
  }

  throw lastError;
}
