import {
  getCompanionProxyOrigin,
  isNativeHistoryAssetUrl,
} from "../../companion/net-proxy";
import { uxp } from "../../globals";
import { readImageBytes } from "../network/read-image";
import {
  detectCorruptOrNonImagePayload,
  parseAnyDataUrl,
  prepareMediaBytesForPlacement,
} from "../../core/media/image-inspection";

export async function createImageTempFile(extension: string) {
  const folder = await uxp.storage.localFileSystem.getTemporaryFolder();
  return folder.createFile(
    `layer_stack_${Date.now()}_${Math.random().toString(36).slice(2)}.${extension}`,
    { overwrite: false },
  );
}

export async function readImageDataUrl(
  file: Awaited<ReturnType<typeof createImageTempFile>>,
  mimeType: "image/jpeg" | "image/png" = "image/jpeg",
) {
  const raw = await file.read({ format: uxp.storage.formats.binary });
  const buffer =
    raw instanceof ArrayBuffer
      ? raw
      : (raw as { binary_data: ArrayBuffer }).binary_data;
  if (!buffer?.byteLength || buffer.byteLength > 30 * 1024 * 1024)
    throw new Error("Document image must be between 1 byte and 30 MB");
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return `data:${mimeType};base64,${btoa(binary)}`;
}

export interface LayerFileDownloadOptions {
  /** Explicitly trusted ComfyUI `http://` origins (e.g. `http://127.0.0.1:8188`). */
  allowedHttpOrigins?: readonly string[];
}

function normalizeHttpOrigin(candidate: string): string | null {
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

const MAX_DATA_URL_HEADER_LEN = 512;

function isSupportedDataUrl(url: string): boolean {
  if (!/^data:/i.test(url)) return false;
  const commaIndex = url.indexOf(",");
  if (commaIndex < 5 || commaIndex > MAX_DATA_URL_HEADER_LEN) return false;
  const meta = url.slice(5, commaIndex);
  const rawParts = meta.split(";").map((part) => part.trim().toLowerCase());
  const first = rawParts[0] ?? "";
  const isFirstParam =
    !first ||
    first === "base64" ||
    first === "utf8" ||
    first === "utf-8" ||
    first.startsWith("charset=");
  const mime = isFirstParam ? "image/png" : first;
  if (!mime.startsWith("image/") && mime !== "application/octet-stream") {
    return false;
  }
  if (rawParts.includes("base64")) return true;
  return mime === "image/svg+xml";
}

function isAllowedHttpUrl(
  url: string,
  allowedHttpOrigins?: readonly string[],
): boolean {
  if (!allowedHttpOrigins?.length || !/^http:\/\//i.test(url)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  for (const origin of allowedHttpOrigins) {
    const normalized = normalizeHttpOrigin(origin);
    if (normalized && normalized === parsed.origin) {
      return true;
    }
  }
  return false;
}

function isCompanionLocalAssetUrl(url: string): boolean {
  if (isNativeHistoryAssetUrl(url)) return true;
  const proxyOrigin = getCompanionProxyOrigin();
  if (!proxyOrigin || !/^http:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.origin === proxyOrigin && parsed.pathname === "/local-asset"
    );
  } catch {
    return false;
  }
}

/** Check whether a layer image URL is permitted under the current origin policy. */
export function isAllowedLayerImageUrl(
  url: string,
  allowedHttpOrigins?: readonly string[],
): boolean {
  if (!url) return false;
  if (isSupportedDataUrl(url)) return true;
  if (/^https:\/\//i.test(url) || url.startsWith("blob:")) return true;
  if (isCompanionLocalAssetUrl(url)) return true;
  return isAllowedHttpUrl(url, allowedHttpOrigins);
}

export async function downloadLayerFile(
  url: string,
  extension: string,
  isCancelled: () => boolean = () => false,
  options: LayerFileDownloadOptions = {},
) {
  if (isCancelled()) throw new Error("Cancelled");
  let rawBytes: Uint8Array;
  let mimeHint: string | undefined;
  if (/^data:/i.test(url)) {
    if (!isSupportedDataUrl(url)) throw new Error("Invalid layer image URL");
    const parsed = parseAnyDataUrl(url);
    if (!parsed || !parsed.bytes.byteLength) throw new Error("Empty layer image");
    rawBytes = parsed.bytes;
    mimeHint = parsed.mimeType;
  } else {
    if (
      !/^https:\/\//i.test(url) &&
      !url.startsWith("blob:") &&
      !isCompanionLocalAssetUrl(url) &&
      !isAllowedHttpUrl(url, options.allowedHttpOrigins)
    ) {
      throw new Error("Invalid layer image URL");
    }
    const fetched = await readImageBytes(url, { isCancelled });
    // Re-validate final redirect URL against origin policy to prevent 3xx SSRF bypasses.
    if (
      fetched.finalUrl &&
      fetched.finalUrl !== url &&
      !isAllowedLayerImageUrl(fetched.finalUrl, options.allowedHttpOrigins)
    ) {
      throw new Error("Invalid layer image URL");
    }
    rawBytes = new Uint8Array(fetched.data);
    mimeHint = fetched.mimeType;
  }
  if (isCancelled()) throw new Error("Cancelled");
  if (!rawBytes.byteLength) throw new Error("Empty layer image");

  const { bytes: safeBytes, media } = prepareMediaBytesForPlacement(
    rawBytes,
    mimeHint ?? (extension.toLowerCase() === "svg" ? "image/svg+xml" : undefined),
  );
  const corruptReason = detectCorruptOrNonImagePayload(safeBytes, media);
  if (corruptReason) {
    throw new Error(corruptReason);
  }
  const rawExt = extension.toLowerCase().trim();
  const safeFallbackExt =
    rawExt !== "svg" && /^[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : "png";
  const resolvedExtension = media.isVector
    ? "svg"
    : media.format !== "unknown"
      ? media.extension
      : safeFallbackExt;
  const buffer =
    safeBytes.byteOffset === 0 &&
    safeBytes.byteLength === safeBytes.buffer.byteLength
      ? safeBytes.buffer
      : safeBytes.buffer.slice(
          safeBytes.byteOffset,
          safeBytes.byteOffset + safeBytes.byteLength,
        );
  const file = await createImageTempFile(resolvedExtension);
  try {
    await file.write(buffer, { format: uxp.storage.formats.binary });
    return file;
  } catch (error) {
    await removeImageTempFile(file);
    throw error;
  }
}

export async function downloadLayerStackFiles(
  items: ReadonlyArray<{ url: string; extension?: string; format?: string }>,
  isCancelled: () => boolean = () => false,
  options: LayerFileDownloadOptions = {},
) {
  const files: Array<Awaited<ReturnType<typeof createImageTempFile>>> = [];
  try {
    for (const item of items) {
      const ext = item.extension ?? item.format ?? "png";
      files.push(await downloadLayerFile(item.url, ext, isCancelled, options));
    }
    return files;
  } catch (error) {
    for (const file of files) {
      await removeImageTempFile(file);
    }
    throw error;
  }
}

export async function removeImageTempFile(
  file: Awaited<ReturnType<typeof createImageTempFile>>,
) {
  try {
    await file.delete();
  } catch (error) {
    console.warn("[LayerStack] Temporary image cleanup failed", error);
  }
}
