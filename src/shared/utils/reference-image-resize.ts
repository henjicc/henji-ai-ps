const DEFAULT_MAX_EDGE = 2048;
const DEFAULT_MAX_BYTES = Math.round(2.5 * 1024 * 1024);

export interface ReferenceResizeTarget {
  width: number;
  height: number;
  shouldReencode: boolean;
}

export function computeReferenceResizeTarget(
  width: number,
  height: number,
  byteLength: number,
  maxEdge = DEFAULT_MAX_EDGE,
  maxBytes = DEFAULT_MAX_BYTES,
): ReferenceResizeTarget {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return { width: 0, height: 0, shouldReencode: false };
  }
  const longest = Math.max(width, height);
  if (longest > maxEdge) {
    const scale = maxEdge / longest;
    return {
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      shouldReencode: true,
    };
  }
  if (byteLength > maxBytes) {
    return {
      width: Math.round(width),
      height: Math.round(height),
      shouldReencode: true,
    };
  }
  return {
    width: Math.round(width),
    height: Math.round(height),
    shouldReencode: false,
  };
}

export function readBlobAsDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

function hasTransparentPixel(data: Uint8ClampedArray): boolean {
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 255) return true;
  }
  return false;
}

/**
 * Downscales oversized (> 2048px) or bloated (> 2.5 MB) local reference images in the
 * browser/WebView2 before storing them in React state or sending them across postMessage.
 * Preserves SVG/GIF untouched and falls back cleanly when `createImageBitmap` is unavailable.
 */
export async function optimizeReferenceBlobToDataUrl(
  blob: Blob,
  options?: { maxEdge?: number; maxBytes?: number; jpegQuality?: number },
): Promise<string | null> {
  const mime = (blob.type || "").toLowerCase();
  if (mime === "image/svg+xml" || mime === "image/gif") {
    return readBlobAsDataUrl(blob);
  }
  if (
    typeof createImageBitmap !== "function" ||
    typeof document === "undefined"
  ) {
    return readBlobAsDataUrl(blob);
  }
  const maxEdge = options?.maxEdge ?? DEFAULT_MAX_EDGE;
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  const jpegQuality = options?.jpegQuality ?? 0.92;

  try {
    const bitmap = await createImageBitmap(blob);
    try {
      const target = computeReferenceResizeTarget(
        bitmap.width,
        bitmap.height,
        blob.size,
        maxEdge,
        maxBytes,
      );
      if (!target.shouldReencode || target.width <= 0 || target.height <= 0) {
        return readBlobAsDataUrl(blob);
      }
      const canvas = document.createElement("canvas");
      canvas.width = target.width;
      canvas.height = target.height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) {
        return readBlobAsDataUrl(blob);
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(bitmap, 0, 0, target.width, target.height);

      let opaque = mime === "image/jpeg" || mime === "image/bmp";
      if (!opaque) {
        const pixels = ctx.getImageData(0, 0, target.width, target.height).data;
        opaque = !hasTransparentPixel(pixels);
      }
      const reencoded = opaque
        ? canvas.toDataURL("image/jpeg", jpegQuality)
        : canvas.toDataURL("image/png");
      if (!reencoded || reencoded === "data:,") {
        return readBlobAsDataUrl(blob);
      }
      // If same-dimension transparent PNG re-encoding somehow grew larger than the source,
      // keep the original bytes instead of regressing payload size.
      const resized =
        target.width !== bitmap.width || target.height !== bitmap.height;
      if (!resized && reencoded.length > Math.ceil((blob.size * 4) / 3) + 64) {
        return readBlobAsDataUrl(blob);
      }
      return reencoded;
    } finally {
      bitmap.close();
    }
  } catch {
    return readBlobAsDataUrl(blob);
  }
}

export async function optimizeReferenceBytesToDataUrl(
  bytes: Uint8Array,
  mime: string,
  options?: { maxEdge?: number; maxBytes?: number; jpegQuality?: number },
): Promise<string | null> {
  if (
    typeof Blob !== "function" ||
    typeof createImageBitmap !== "function" ||
    typeof document === "undefined"
  ) {
    return null;
  }
  const normalizedMime = mime.toLowerCase();
  if (normalizedMime === "image/svg+xml" || normalizedMime === "image/gif") {
    return null;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return optimizeReferenceBlobToDataUrl(
    new Blob([copy], { type: mime }),
    options,
  );
}
