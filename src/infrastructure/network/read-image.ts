export interface ImageReadOptions {
  isCancelled?: () => boolean;
  timeoutMs?: number;
  maxBytes?: number;
}

function isArrayBufferLike(value: unknown): value is ArrayBufferLike {
  if (value instanceof ArrayBuffer) return true;
  if (
    typeof SharedArrayBuffer !== "undefined" &&
    value instanceof SharedArrayBuffer
  ) {
    return true;
  }
  const tag = Object.prototype.toString.call(value);
  return tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]";
}

/**
 * Normalize a stream chunk from Web/UXP `ReadableStreamDefaultReader.read()`
 * into an owned `Uint8Array` copy.
 *
 * Adobe UXP `fetch()` stream readers can yield raw `ArrayBuffer`, `DataView`,
 * or non-`Uint8Array` views, or reuse an internal backing buffer between reads.
 * Passing an `ArrayBuffer` or `DataView` directly into `Uint8Array.prototype.set()`
 * silently copies 0 bytes (producing an all-zero buffer with no exception).
 */
function toOwnedChunkBytes(value: unknown): Uint8Array | null {
  if (value == null) return null;
  if (value instanceof Uint8Array) {
    return value.byteLength > 0 ? value.slice() : null;
  }
  if (ArrayBuffer.isView(value)) {
    if (value.byteLength === 0) return null;
    const copy = new Uint8Array(value.byteLength);
    copy.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    return copy;
  }
  if (isArrayBufferLike(value)) {
    if (value.byteLength === 0) return null;
    const copy = new Uint8Array(value.byteLength);
    copy.set(new Uint8Array(value));
    return copy;
  }
  if (
    typeof value === "object" &&
    "binary_data" in value &&
    (value as { binary_data?: unknown }).binary_data != null
  ) {
    return toOwnedChunkBytes((value as { binary_data: unknown }).binary_data);
  }
  throw new Error("Unexpected non-binary chunk in image response stream");
}

function toExactArrayBuffer(value: unknown): ArrayBuffer {
  if (value instanceof ArrayBuffer) {
    return value;
  }
  const bytes = toOwnedChunkBytes(value);
  if (!bytes || bytes.byteLength === 0) {
    return new ArrayBuffer(0);
  }
  return bytes.buffer as ArrayBuffer;
}

function parseContentLength(response: Response): number | null {
  const raw = response.headers?.get?.("content-length");
  if (raw == null || !/^\s*\d+\s*$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

async function readViaArrayBuffer(
  response: Response,
  maxBytes: number,
  isCancelled: () => boolean,
): Promise<ArrayBuffer> {
  const raw = await response.arrayBuffer();
  if (isCancelled()) throw new Error("Cancelled");
  const data = toExactArrayBuffer(raw);
  if (!data.byteLength) {
    throw new Error("Invalid image size");
  }
  if (data.byteLength > maxBytes) {
    throw new Error("Image exceeds download size limit");
  }
  return data;
}

async function readBoundedResponseBuffer(
  response: Response,
  maxBytes: number,
  isCancelled: () => boolean,
  controller: AbortController | undefined,
  contentLength: number | null,
): Promise<ArrayBuffer> {
  const hasContentEncoding = Boolean(
    response.headers?.get?.("content-encoding")?.trim(),
  );
  // When Content-Length is known, bounded, and uncompressed, prefer native
  // `response.arrayBuffer()` directly to avoid host ReadableStream quirks in UXP.
  if (
    contentLength !== null &&
    contentLength > 0 &&
    contentLength <= maxBytes &&
    !hasContentEncoding &&
    typeof response.arrayBuffer === "function"
  ) {
    return readViaArrayBuffer(response, maxBytes, isCancelled);
  }

  const reader = response.body?.getReader?.();
  if (!reader) {
    return readViaArrayBuffer(response, maxBytes, isCancelled);
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (isCancelled()) {
        controller?.abort();
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        throw new Error("Cancelled");
      }
      const { done, value } = await reader.read();
      if (isCancelled()) {
        controller?.abort();
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        throw new Error("Cancelled");
      }
      if (done) break;
      const chunk = toOwnedChunkBytes(value);
      if (chunk && chunk.byteLength > 0) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          controller?.abort();
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          throw new Error("Image exceeds download size limit");
        }
        chunks.push(chunk);
      }
    }
  } finally {
    try {
      reader.releaseLock?.();
    } catch {
      // ignore
    }
  }

  if (total <= 0) {
    throw new Error("Invalid image size");
  }
  if (chunks.length === 1) {
    return chunks[0].buffer as ArrayBuffer;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

/** Covers both response headers and body, even on hosts that cannot abort fetch. */
export async function readImageBytes(
  url: string,
  options: ImageReadOptions = {},
) {
  const {
    isCancelled,
    timeoutMs = 120_000,
    maxBytes = 128 * 1024 * 1024,
  } = options;
  const userCancelled = isCancelled ?? (() => false);
  if (userCancelled()) throw new Error("Cancelled");
  const controller =
    typeof AbortController === "function" ? new AbortController() : undefined;
  let aborted = false;
  let activeBodyCancel: (() => void) | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const started = Date.now();
  const isAbortedOrCancelled = () => aborted || userCancelled();
  const abortDownload = () => {
    aborted = true;
    controller?.abort();
    activeBodyCancel?.();
  };
  const interrupted = new Promise<never>((_resolve, reject) => {
    if (isCancelled) {
      intervalTimer = setInterval(() => {
        const cancelled = userCancelled();
        if (cancelled || Date.now() - started >= timeoutMs) {
          abortDownload();
          reject(
            new Error(cancelled ? "Cancelled" : "Image download timed out"),
          );
        }
      }, 100);
    } else {
      timeoutTimer = setTimeout(() => {
        abortDownload();
        reject(new Error("Image download timed out"));
      }, timeoutMs);
    }
  });
  try {
    const downloadPromise = (async () => {
      const response = await fetch(
        url,
        controller ? { signal: controller.signal } : undefined,
      );
      activeBodyCancel = () => {
        try {
          void response.body?.cancel?.().catch(() => {});
        } catch {
          // ignore
        }
      };
      if (isAbortedOrCancelled()) {
        activeBodyCancel();
        throw new Error(
          userCancelled() ? "Cancelled" : "Image download timed out",
        );
      }
      if (!response.ok) {
        activeBodyCancel();
        throw new Error(`Failed to read image source (${response.status})`);
      }
      const contentLength = parseContentLength(response);
      if (contentLength !== null && contentLength > maxBytes) {
        abortDownload();
        throw new Error("Image exceeds download size limit");
      }
      const data = await readBoundedResponseBuffer(
        response,
        maxBytes,
        isAbortedOrCancelled,
        controller,
        contentLength,
      );
      return {
        data,
        mimeType: response.headers.get("content-type")?.split(";")[0]?.trim(),
        finalUrl: response.url || url,
      };
    })();
    // Prevent unhandled rejection if `interrupted` wins the race while `downloadPromise` settles later.
    downloadPromise.catch(() => undefined);
    return await Promise.race([downloadPromise, interrupted]);
  } finally {
    if (intervalTimer !== undefined) clearInterval(intervalTimer);
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
  }
}
