/**
 * In-memory image decoding facade and exact Photoshop `fitLayerToRegion`
 * geometric projection onto a `RegistrationFrame`-compatible RGBA buffer.
 *
 * Keeps `src/core/media` free of UXP/WebView host dependencies by accepting an
 * optional WebView `createImageBitmap` decoder registered by the host bridge.
 */

import { inspectImageBytes } from "./image-inspection";
import { decodePngToRgba, type DecodedRgbaImage } from "./png-decoder";

export type InMemoryFitMode = "cover" | "contain" | "exact";

export interface RectBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface RectBoundsWithSize extends RectBounds {
  width: number;
  height: number;
}

export interface DocumentDimensions {
  width: number;
  height: number;
}

export interface FrameSize {
  width: number;
  height: number;
}

export interface SourceRgbaImage {
  width: number;
  height: number;
  /** Chunky 8-bit RGBA (`width * height * 4` bytes). */
  rgba: Uint8Array;
  /**
   * Optional original pixel dimensions before any pre-decode `maxEdge` scaling.
   * When provided, `cover`/`contain` aspect math uses these dimensions to match
   * Photoshop's native Smart Object aspect ratio with sub-pixel precision.
   */
  sourceWidth?: number;
  sourceHeight?: number;
}

/**
 * `RegistrationFrame`-compatible 4-channel RGBA frame with explicit valid-pixel mask.
 */
export interface RgbaFrame {
  width: number;
  height: number;
  /** Chunky 8-bit RGBA (`width * height * 4` bytes). */
  data: Uint8Array;
  components: 4;
  /** 255 for opaque in-bounds pixels, 0 for transparent or out-of-image margins. */
  validMask: Uint8Array;
}

export interface WebViewImageDecoder {
  isReady: () => boolean;
  decode: (
    bytes: Uint8Array,
    mimeType: string,
    maxEdge?: number,
    timeoutMs?: number,
  ) => Promise<DecodedRgbaImage | null>;
}

export interface DecodeImageOptions {
  /**
   * Optional maximum edge length for analysis frames. Omit (or pass undefined)
   * for a single full-resolution decode.
   */
  maxEdge?: number;
  /** Timeout in milliseconds for WebView-assisted decoding (default 2500ms). */
  timeoutMs?: number;
}

const WEBVIEW_PNG_FAST_PATH_MAX_EDGE = 1024;
const VALID_ALPHA_THRESHOLD = 250;

let registeredWebViewDecoder: WebViewImageDecoder | null = null;

/** Register (or clear) the host-side WebView `createImageBitmap` decoder bridge. */
export function registerWebViewImageDecoder(
  decoder: WebViewImageDecoder | null,
): void {
  registeredWebViewDecoder = decoder;
}

/** Whether a WebView `createImageBitmap` decoder is currently attached and ready. */
export function isWebViewImageDecoderAvailable(): boolean {
  try {
    return Boolean(registeredWebViewDecoder?.isReady());
  } catch {
    return false;
  }
}

function isPngBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

/**
 * Unified host-side raster image decoder returning chunky 8-bit RGBA:
 * - For PNGs: prefers WebView C++ `createImageBitmap` when ready and only an
 *   analysis thumbnail (`maxEdge <= 1024`) is requested, falling back cleanly
 *   to the pure-TS `decodePngToRgba` decoder. Full-resolution PNGs decode
 *   directly on host via `decodePngToRgba` (falling back to WebView for
 *   interlaced PNGs).
 * - For JPEG / WebP / AVIF / GIF / BMP: delegates to the WebView C++ decoder
 *   and returns `null` when unavailable so callers fall back to PS `getPixels`.
 */
export async function decodeImageToRgba(
  bytes: Uint8Array,
  mimeType = "",
  options?: DecodeImageOptions,
): Promise<DecodedRgbaImage | null> {
  if (!bytes || bytes.byteLength === 0) return null;

  const maxEdge =
    typeof options?.maxEdge === "number" &&
    Number.isFinite(options.maxEdge) &&
    options.maxEdge > 0
      ? Math.round(options.maxEdge)
      : undefined;
  const timeoutMs = options?.timeoutMs;
  const canUseWebView = isWebViewImageDecoderAvailable();

  if (isPngBytes(bytes)) {
    if (
      canUseWebView &&
      maxEdge !== undefined &&
      maxEdge <= WEBVIEW_PNG_FAST_PATH_MAX_EDGE
    ) {
      try {
        const fast = await registeredWebViewDecoder!.decode(
          bytes,
          "image/png",
          maxEdge,
          timeoutMs,
        );
        if (fast) return fast;
      } catch {
        // Fall through to pure-TS PNG decoder below.
      }
    }

    const nativeDecoded = decodePngToRgba(
      bytes,
      maxEdge !== undefined ? { maxEdge } : undefined,
    );
    if (nativeDecoded) return nativeDecoded;

    // Interlaced or exotic PNG fallback via WebView if ready.
    if (canUseWebView) {
      try {
        return await registeredWebViewDecoder!.decode(
          bytes,
          "image/png",
          maxEdge,
          timeoutMs,
        );
      } catch {
        return null;
      }
    }
    return null;
  }

  const inspected = inspectImageBytes(bytes, mimeType || undefined);
  if (inspected.isVector || inspected.format === "unknown") {
    return null;
  }

  if (!canUseWebView) {
    return null;
  }

  try {
    return await registeredWebViewDecoder!.decode(
      bytes,
      inspected.mimeType || mimeType || "image/png",
      maxEdge,
      timeoutMs,
    );
  } catch {
    return null;
  }
}

/**
 * Clamp a document-space rectangle to `[0..docWidth, 0..docHeight]` matching
 * `src/photoshop/queries/registration.ts` (`clampBoundsToDocument`).
 */
export function clampRegionToDocument(
  targetRegion: RectBounds,
  documentBounds: DocumentDimensions,
): RectBoundsWithSize | null {
  if (
    !Number.isFinite(documentBounds.width) ||
    !Number.isFinite(documentBounds.height) ||
    documentBounds.width <= 0 ||
    documentBounds.height <= 0
  ) {
    return null;
  }
  const left = Math.max(
    0,
    Math.min(documentBounds.width, Math.floor(targetRegion.left)),
  );
  const top = Math.max(
    0,
    Math.min(documentBounds.height, Math.floor(targetRegion.top)),
  );
  const right = Math.max(
    left,
    Math.min(documentBounds.width, Math.ceil(targetRegion.right)),
  );
  const bottom = Math.max(
    top,
    Math.min(documentBounds.height, Math.ceil(targetRegion.bottom)),
  );
  if (right <= left || bottom <= top) return null;
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}

/**
 * Compute the exact document-space rectangle occupied by a placed layer after
 * Photoshop `fitLayerToRegion` / `alignSmartObjectToFullBounds` (centered
 * `cover`, `contain`, or `exact` transform inside `targetRegion`).
 */
export function computePlacedRect(
  sourceSize: { width: number; height: number },
  targetRegion: RectBounds,
  fitMode: InMemoryFitMode = "cover",
): RectBoundsWithSize {
  const regW = targetRegion.right - targetRegion.left;
  const regH = targetRegion.bottom - targetRegion.top;
  const centerX = targetRegion.left + regW / 2;
  const centerY = targetRegion.top + regH / 2;

  let placedW: number;
  let placedH: number;
  if (fitMode === "exact") {
    placedW = regW;
    placedH = regH;
  } else if (fitMode === "contain") {
    const scale = Math.min(regW / sourceSize.width, regH / sourceSize.height);
    placedW = sourceSize.width * scale;
    placedH = sourceSize.height * scale;
  } else {
    const scale = Math.max(regW / sourceSize.width, regH / sourceSize.height);
    placedW = sourceSize.width * scale;
    placedH = sourceSize.height * scale;
  }

  return {
    left: centerX - placedW / 2,
    top: centerY - placedH / 2,
    right: centerX + placedW / 2,
    bottom: centerY + placedH / 2,
    width: placedW,
    height: placedH,
  };
}

/**
 * Project decoded source RGBA pixels onto a `frameSize.width x frameSize.height`
 * `RgbaFrame` 1:1 aligned with `captureRegistrationReference` (`clampedBounds`),
 * replicating Photoshop's `fitLayerToRegion` centered `cover`/`contain`/`exact`
 * geometry and document-edge clipping.
 */
export function renderSourceToReferenceFrame(
  source: SourceRgbaImage,
  targetRegion: RectBounds,
  documentBounds: DocumentDimensions,
  frameSize: FrameSize,
  fitMode: InMemoryFitMode = "cover",
): RgbaFrame | null {
  const srcW = source.width;
  const srcH = source.height;
  const dstW = Math.round(frameSize.width);
  const dstH = Math.round(frameSize.height);
  const regW = targetRegion.right - targetRegion.left;
  const regH = targetRegion.bottom - targetRegion.top;

  if (
    srcW <= 0 ||
    srcH <= 0 ||
    dstW <= 0 ||
    dstH <= 0 ||
    regW <= 0 ||
    regH <= 0 ||
    source.rgba.byteLength < srcW * srcH * 4
  ) {
    return null;
  }

  const clamped = clampRegionToDocument(targetRegion, documentBounds);
  if (!clamped) return null;

  const geomW =
    source.sourceWidth && source.sourceWidth > 0 ? source.sourceWidth : srcW;
  const geomH =
    source.sourceHeight && source.sourceHeight > 0 ? source.sourceHeight : srcH;
  const placed = computePlacedRect(
    { width: geomW, height: geomH },
    targetRegion,
    fitMode,
  );
  if (placed.width <= 0 || placed.height <= 0) return null;

  const srcData = source.rgba;
  const data = new Uint8Array(dstW * dstH * 4);
  const validMask = new Uint8Array(dstW * dstH);

  // Continuous mapping from destination pixel [x, x+1] -> source pixel [u0, u1].
  const duPerPixel = (clamped.width / dstW) * (srcW / placed.width);
  const dvPerPixel = (clamped.height / dstH) * (srcH / placed.height);
  const uOrigin = ((clamped.left - placed.left) / placed.width) * srcW;
  const vOrigin = ((clamped.top - placed.top) / placed.height) * srcH;

  // Exact 1:1 integer-aligned copy fast path (zero rounding/blur drift).
  const uIntOffset = Math.round(uOrigin);
  const vIntOffset = Math.round(vOrigin);
  if (
    Math.abs(duPerPixel - 1) < 1e-6 &&
    Math.abs(dvPerPixel - 1) < 1e-6 &&
    Math.abs(uOrigin - uIntOffset) < 1e-6 &&
    Math.abs(vOrigin - vIntOffset) < 1e-6
  ) {
    const xStart = Math.max(0, -uIntOffset);
    const xEnd = Math.min(dstW, srcW - uIntOffset);
    const yStart = Math.max(0, -vIntOffset);
    const yEnd = Math.min(dstH, srcH - vIntOffset);
    for (let y = yStart; y < yEnd; y += 1) {
      const sy = y + vIntOffset;
      for (let x = xStart; x < xEnd; x += 1) {
        const sx = x + uIntOffset;
        const sOff = (sy * srcW + sx) * 4;
        const dPixel = y * dstW + x;
        const dOff = dPixel * 4;
        data[dOff] = srcData[sOff];
        data[dOff + 1] = srcData[sOff + 1];
        data[dOff + 2] = srcData[sOff + 2];
        const a = srcData[sOff + 3];
        data[dOff + 3] = a;
        validMask[dPixel] = a >= VALID_ALPHA_THRESHOLD ? 255 : 0;
      }
    }
    return { width: dstW, height: dstH, data, components: 4, validMask };
  }

  const useBoxFilter = duPerPixel > 1 + 1e-3 || dvPerPixel > 1 + 1e-3;
  if (useBoxFilter) {
    const cellArea = duPerPixel * dvPerPixel;
    for (let y = 0; y < dstH; y += 1) {
      const v0 = vOrigin + y * dvPerPixel;
      const v1 = v0 + dvPerPixel;
      const cv0 = Math.max(0, v0);
      const cv1 = Math.min(srcH, v1);
      if (cv1 <= cv0) continue;
      const iyStart = Math.floor(cv0);
      const iyEnd = Math.min(srcH - 1, Math.ceil(cv1) - 1);

      for (let x = 0; x < dstW; x += 1) {
        const u0 = uOrigin + x * duPerPixel;
        const u1 = u0 + duPerPixel;
        const cu0 = Math.max(0, u0);
        const cu1 = Math.min(srcW, u1);
        if (cu1 <= cu0) continue;
        const ixStart = Math.floor(cu0);
        const ixEnd = Math.min(srcW - 1, Math.ceil(cu1) - 1);

        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let aSum = 0;

        for (let iy = iyStart; iy <= iyEnd; iy += 1) {
          const wy = Math.min(iy + 1, cv1) - Math.max(iy, cv0);
          const rowOff = iy * srcW;
          for (let ix = ixStart; ix <= ixEnd; ix += 1) {
            const wx = Math.min(ix + 1, cu1) - Math.max(ix, cu0);
            const w = wx * wy;
            const sOff = (rowOff + ix) * 4;
            const a = srcData[sOff + 3];
            const wa = w * a;
            aSum += wa;
            if (a > 0) {
              rSum += wa * srcData[sOff];
              gSum += wa * srcData[sOff + 1];
              bSum += wa * srcData[sOff + 2];
            }
          }
        }

        const effectiveAlpha = aSum / cellArea;
        const dPixel = y * dstW + x;
        const dOff = dPixel * 4;
        if (aSum > 0) {
          const invAlpha = 1 / aSum;
          data[dOff] = Math.max(0, Math.min(255, Math.round(rSum * invAlpha)));
          data[dOff + 1] = Math.max(
            0,
            Math.min(255, Math.round(gSum * invAlpha)),
          );
          data[dOff + 2] = Math.max(
            0,
            Math.min(255, Math.round(bSum * invAlpha)),
          );
          data[dOff + 3] = Math.max(
            0,
            Math.min(255, Math.round(effectiveAlpha)),
          );
        }
        validMask[dPixel] = effectiveAlpha >= VALID_ALPHA_THRESHOLD ? 255 : 0;
      }
    }
    return { width: dstW, height: dstH, data, components: 4, validMask };
  }

  // Bilinear sampling in premultiplied-alpha space (1:1 fractional shift or upscaling).
  const maxSrcX = srcW - 1;
  const maxSrcY = srcH - 1;
  for (let y = 0; y < dstH; y += 1) {
    const v0 = vOrigin + y * dvPerPixel;
    const v1 = v0 + dvPerPixel;
    const cv0 = Math.max(0, v0);
    const cv1 = Math.min(srcH, v1);
    const covY = (cv1 - cv0) / dvPerPixel;
    if (covY <= 0) continue;

    const vCenter = (v0 + v1) * 0.5;
    const sy = Math.max(0, Math.min(maxSrcY, vCenter - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(maxSrcY, y0 + 1);
    const fy = sy - y0;
    const invFy = 1 - fy;

    for (let x = 0; x < dstW; x += 1) {
      const u0 = uOrigin + x * duPerPixel;
      const u1 = u0 + duPerPixel;
      const cu0 = Math.max(0, u0);
      const cu1 = Math.min(srcW, u1);
      const covX = (cu1 - cu0) / duPerPixel;
      if (covX <= 0) continue;

      const coverage = covX * covY;
      const uCenter = (u0 + u1) * 0.5;
      const sx = Math.max(0, Math.min(maxSrcX, uCenter - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(maxSrcX, x0 + 1);
      const fx = sx - x0;
      const invFx = 1 - fx;

      const w00 = invFx * invFy;
      const w10 = fx * invFy;
      const w01 = invFx * fy;
      const w11 = fx * fy;

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;

      const a00 = srcData[i00 + 3];
      const a10 = srcData[i10 + 3];
      const a01 = srcData[i01 + 3];
      const a11 = srcData[i11 + 3];
      const sampledAlpha = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
      const effectiveAlpha = sampledAlpha * coverage;

      const dPixel = y * dstW + x;
      const dOff = dPixel * 4;
      if (sampledAlpha >= 0.5 && effectiveAlpha >= 0.5) {
        const invAlpha = 1 / sampledAlpha;
        for (let c = 0; c < 3; c += 1) {
          const premult =
            srcData[i00 + c] * a00 * w00 +
            srcData[i10 + c] * a10 * w10 +
            srcData[i01 + c] * a01 * w01 +
            srcData[i11 + c] * a11 * w11;
          data[dOff + c] = Math.max(
            0,
            Math.min(255, Math.round(premult * invAlpha)),
          );
        }
        data[dOff + 3] = Math.max(0, Math.min(255, Math.round(effectiveAlpha)));
      }
      validMask[dPixel] = effectiveAlpha >= VALID_ALPHA_THRESHOLD ? 255 : 0;
    }
  }

  return { width: dstW, height: dstH, data, components: 4, validMask };
}
