/**
 * WebView-side native C++ image frame decoder using `createImageBitmap` + 2D
 * Canvas. Runs strictly inside the isolated WebView sandbox (zero host/UXP
 * imports) to accelerate JPEG/WebP/AVIF/GIF/interlaced-PNG decoding and
 * downscaling for host-side registration and color matching.
 */

import type {
  HostDecodeImageRequestPayload,
  HostDecodeImageSuccessPayload,
} from "../../webview-bridge/protocol";

const MAX_SOURCE_PIXELS = 64_000_000;
const MAX_OUTPUT_PIXELS = 36_000_000;
const BASE64_CHUNK_BYTES = 24_576; // multiple of 3 for clean btoa chunking

function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const len = binary.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  if (len === 0) return "";
  const parts: string[] = [];
  for (let start = 0; start < len; start += BASE64_CHUNK_BYTES) {
    const end = Math.min(len, start + BASE64_CHUNK_BYTES);
    let chunkStr = "";
    for (let i = start; i < end; i += 1) {
      chunkStr += String.fromCharCode(bytes[i]);
    }
    parts.push(btoa(chunkStr));
  }
  return parts.join("");
}

function loadHtmlImageFallback(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("WebView image decode failed"));
    };
    img.src = url;
  });
}

function computeTargetDimensions(
  sourceWidth: number,
  sourceHeight: number,
  maxEdge?: number,
): { width: number; height: number } {
  if (
    typeof maxEdge === "number" &&
    Number.isFinite(maxEdge) &&
    maxEdge > 0 &&
    Math.max(sourceWidth, sourceHeight) > maxEdge
  ) {
    const scale = maxEdge / Math.max(sourceWidth, sourceHeight);
    return {
      width: Math.max(1, Math.round(sourceWidth * scale)),
      height: Math.max(1, Math.round(sourceHeight * scale)),
    };
  }
  return { width: sourceWidth, height: sourceHeight };
}

function renderSourceToRgba(
  drawable: CanvasImageSource,
  width: number,
  height: number,
): Uint8Array {
  if (typeof OffscreenCanvas === "function") {
    const offscreen = new OffscreenCanvas(width, height);
    const ctx = offscreen.getContext("2d", { willReadFrequently: true });
    if (ctx) {
      ctx.imageSmoothingEnabled = true;
      if ("imageSmoothingQuality" in ctx) {
        ctx.imageSmoothingQuality = "high";
      }
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(drawable, 0, 0, width, height);
      const imageData = ctx.getImageData(0, 0, width, height);
      offscreen.width = 0;
      offscreen.height = 0;
      return new Uint8Array(
        imageData.data.buffer,
        imageData.data.byteOffset,
        imageData.data.byteLength,
      );
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    throw new Error("WebView 2D canvas context unavailable");
  }
  try {
    ctx.imageSmoothingEnabled = true;
    if ("imageSmoothingQuality" in ctx) {
      ctx.imageSmoothingQuality = "high";
    }
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(drawable, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    return new Uint8Array(
      imageData.data.buffer,
      imageData.data.byteOffset,
      imageData.data.byteLength,
    );
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Decode an encoded raster image (JPEG/WebP/PNG/AVIF/GIF) into chunky 8-bit
 * RGBA inside the WebView using native `createImageBitmap` + Canvas.
 */
export async function decodeImageInWebView(
  request: HostDecodeImageRequestPayload,
): Promise<HostDecodeImageSuccessPayload> {
  if (!request.dataBase64) {
    throw new Error("Empty image payload");
  }

  const bytes = decodeBase64ToBytes(request.dataBase64);
  const safeMime = request.mimeType?.trim() || "image/png";
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: safeMime });

  let bitmap: ImageBitmap | null = null;
  let imgEl: HTMLImageElement | null = null;
  let sourceWidth = 0;
  let sourceHeight = 0;

  try {
    if (typeof createImageBitmap === "function") {
      try {
        bitmap = await createImageBitmap(blob);
        sourceWidth = bitmap.width;
        sourceHeight = bitmap.height;
      } catch {
        bitmap = null;
      }
    }
    if (!bitmap) {
      imgEl = await loadHtmlImageFallback(blob);
      sourceWidth = imgEl.naturalWidth || imgEl.width;
      sourceHeight = imgEl.naturalHeight || imgEl.height;
    }

    if (
      sourceWidth <= 0 ||
      sourceHeight <= 0 ||
      sourceWidth * sourceHeight > MAX_SOURCE_PIXELS
    ) {
      throw new Error(`Unsupported image dimensions: ${sourceWidth}x${sourceHeight}`);
    }

    const target = computeTargetDimensions(
      sourceWidth,
      sourceHeight,
      request.maxEdge,
    );
    if (target.width * target.height > MAX_OUTPUT_PIXELS) {
      throw new Error(
        `Decoded frame exceeds pixel limit: ${target.width}x${target.height}`,
      );
    }

    const rgba = renderSourceToRgba(
      (bitmap ?? imgEl) as CanvasImageSource,
      target.width,
      target.height,
    );
    if (rgba.byteLength !== target.width * target.height * 4) {
      throw new Error("Unexpected decoded RGBA buffer length");
    }

    return {
      width: target.width,
      height: target.height,
      sourceWidth,
      sourceHeight,
      rgbaBase64: encodeBytesToBase64(rgba),
    };
  } finally {
    bitmap?.close?.();
  }
}
