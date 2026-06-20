// General-purpose helpers (no UXP / host dependencies).

export interface AdaptedSize {
  width: number;
  height: number;
  needsResize: boolean;
}

/**
 * Clamp dimensions to API-safe pixel/aspect bounds and snap to multiples of 8.
 */
export function adaptSizeForApi(
  width: number,
  height: number,
): AdaptedSize {
  const MIN_PIXELS = 3686400; // ~1920x1920
  const MAX_PIXELS = 16777216; // ~4096x4096
  const MIN_RATIO = 1 / 16;
  const MAX_RATIO = 16;

  let w = Number(width);
  let h = Number(height);

  if (!w || !h || w <= 0 || h <= 0) {
    return { width: 2048, height: 2048, needsResize: false };
  }

  const ratio = w / h;

  if (ratio < MIN_RATIO) {
    w = h * MIN_RATIO;
  } else if (ratio > MAX_RATIO) {
    h = w / MAX_RATIO;
  }

  const currentPixels = w * h;
  if (currentPixels < MIN_PIXELS) {
    const scale = Math.sqrt(MIN_PIXELS / currentPixels);
    w *= scale;
    h *= scale;
  } else if (currentPixels > MAX_PIXELS) {
    const scale = Math.sqrt(MAX_PIXELS / currentPixels);
    w *= scale;
    h *= scale;
  }

  w = Math.round(w / 8) * 8;
  h = Math.round(h / 8) * 8;

  if (w * h < MIN_PIXELS) {
    const scale = Math.sqrt(MIN_PIXELS / (w * h)) * 1.01;
    w = Math.round((w * scale) / 8) * 8;
    h = Math.round((h * scale) / 8) * 8;
  }

  return {
    width: w,
    height: h,
    needsResize: w !== Number(width) || h !== Number(height),
  };
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
}

export function debounce<A extends unknown[]>(
  func: (...args: A) => void,
  wait: number,
): (...args: A) => void {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  return function executedFunction(...args: A) {
    const later = () => {
      clearTimeout(timeout);
      func(...args);
    };
    clearTimeout(timeout);
    timeout = setTimeout(later, wait);
  };
}

/**
 * Recursively truncate base64 strings in an object for safe logging.
 */
export function truncateBase64ForLog(obj: unknown, maxLength = 200): unknown {
  if (obj === null || obj === undefined) {
    return obj;
  }

  if (typeof obj === "string") {
    const isBase64 =
      obj.startsWith("data:image/") ||
      (obj.length > maxLength && /^[A-Za-z0-9+/=]+$/.test(obj.substring(0, 100)));

    if (isBase64 && obj.length > maxLength) {
      return (
        obj.substring(0, 50) + `...[Base64 ${Math.round(obj.length / 1024)}KB]`
      );
    }
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => truncateBase64ForLog(item, maxLength));
  }

  if (typeof obj === "object") {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(obj as Record<string, unknown>)) {
      result[key] = truncateBase64ForLog(
        (obj as Record<string, unknown>)[key],
        maxLength,
      );
    }
    return result;
  }

  return obj;
}
