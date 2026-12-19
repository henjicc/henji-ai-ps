export interface ImageReadOptions {
  isCancelled?: () => boolean;
  timeoutMs?: number;
  maxBytes?: number;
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
    const download = async () => {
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
      const data = await response.arrayBuffer();
      if (isCancelled()) throw new Error("Cancelled");
      if (!data.byteLength || data.byteLength > maxBytes)
        throw new Error("Invalid image size");
      return {
        data,
        mimeType: response.headers.get("content-type")?.split(";")[0]?.trim(),
        finalUrl: response.url || url,
      };
    };
    return await Promise.race([download(), interrupted]);
  } finally {
    if (timer) clearInterval(timer);
  }
}
