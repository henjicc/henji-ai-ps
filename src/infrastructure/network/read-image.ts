export interface ImageReadOptions {
  isCancelled?: () => boolean;
  timeoutMs?: number;
  maxBytes?: number;
}

async function readBoundedResponseBuffer(
  response: Response,
  maxBytes: number,
  isCancelled: () => boolean,
  controller?: AbortController,
): Promise<ArrayBuffer> {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const data = await response.arrayBuffer();
    if (isCancelled()) throw new Error("Cancelled");
    if (!data.byteLength || data.byteLength > maxBytes) {
      throw new Error("Invalid image size");
    }
    return data;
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
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          controller?.abort();
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          throw new Error("Image exceeds download size limit");
        }
        chunks.push(value);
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
    isCancelled = () => false,
    timeoutMs = 120_000,
    maxBytes = 128 * 1024 * 1024,
  } = options;
  if (isCancelled()) throw new Error("Cancelled");
  const controller =
    typeof AbortController === "function" ? new AbortController() : undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const started = Date.now();
  const interrupted = new Promise<never>((_resolve, reject) => {
    timer = setInterval(() => {
      const cancelled = isCancelled();
      if (cancelled || Date.now() - started >= timeoutMs) {
        controller?.abort();
        reject(new Error(cancelled ? "Cancelled" : "Image download timed out"));
      }
    }, 100);
  });
  try {
    const downloadPromise = (async () => {
      const response = await fetch(
        url,
        controller ? { signal: controller.signal } : undefined,
      );
      if (!response.ok)
        throw new Error(`Failed to read image source (${response.status})`);
      if (Number(response.headers.get("content-length")) > maxBytes) {
        controller?.abort();
        throw new Error("Image exceeds download size limit");
      }
      const data = await readBoundedResponseBuffer(
        response,
        maxBytes,
        isCancelled,
        controller,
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
    if (timer) clearInterval(timer);
  }
}
