// General-purpose helpers (no UXP / host dependencies).
import {
  base64ToUint8Array,
  uint8ArrayToBase64,
} from "../../infrastructure/comfyui/png-encoder";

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
  return uint8ArrayToBase64(new Uint8Array(buffer));
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const bytes = base64ToUint8Array(base64);
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

export interface DebouncedFunction<A extends unknown[]> {
  (...args: A): void;
  cancel(): void;
  flush(): void;
}

export function debounce<A extends unknown[]>(
  func: (...args: A) => void,
  wait: number,
): DebouncedFunction<A> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let pendingArgs: A | null = null;
  const executedFunction = ((...args: A) => {
    pendingArgs = args;
    if (timeout !== undefined) clearTimeout(timeout);
    timeout = setTimeout(() => {
      timeout = undefined;
      const invokeArgs = pendingArgs;
      pendingArgs = null;
      if (invokeArgs) func(...invokeArgs);
    }, wait);
  }) as DebouncedFunction<A>;

  executedFunction.cancel = () => {
    if (timeout !== undefined) {
      clearTimeout(timeout);
      timeout = undefined;
    }
    pendingArgs = null;
  };

  executedFunction.flush = () => {
    if (timeout !== undefined) {
      clearTimeout(timeout);
      timeout = undefined;
    }
    const invokeArgs = pendingArgs;
    pendingArgs = null;
    if (invokeArgs) func(...invokeArgs);
  };

  return executedFunction;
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
