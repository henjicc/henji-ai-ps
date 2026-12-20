/**
 * Shared non-destructive pixel normalization and trimmed-bounds restoration
 * helpers for Photoshop Imaging API (`imaging.getPixels`) captures.
 */

export const STANDARD_SRGB_PROFILE = "sRGB IEC61966-2.1";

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

  const srcRgb = normalizeToWhiteMattedRgb(
    read.data,
    read.width,
    read.height,
    read.components,
  );
  const level = Math.max(0, read.level || 0);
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

  const normalized = normalizeToAlphaPreservingPixels(
    read.data,
    read.width,
    read.height,
    read.components,
  );
  const level = Math.max(0, read.level || 0);
  const exactBounds =
    level === 0 &&
    read.width === targetWidth &&
    read.height === targetHeight &&
    boundsMatchExactly(read.sourceBounds, requested);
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
