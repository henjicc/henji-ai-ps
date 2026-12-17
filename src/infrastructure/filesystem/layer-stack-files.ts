import { uxp } from "../../globals";
import { base64ToArrayBuffer } from "../../shared/utils";
import { readImageBytes } from "../network/read-image";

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

function isBase64DataUrl(url: string): boolean {
  if (!/^data:/i.test(url)) return false;
  const commaIndex = url.indexOf(",");
  if (commaIndex < 5) return false;
  const meta = url.slice(5, commaIndex);
  return meta
    .split(";")
    .some((part) => part.trim().toLowerCase() === "base64");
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

/** Check whether a layer image URL is permitted under the current origin policy. */
export function isAllowedLayerImageUrl(
  url: string,
  allowedHttpOrigins?: readonly string[],
): boolean {
  if (!url) return false;
  if (isBase64DataUrl(url)) return true;
  if (/^https:\/\//i.test(url) || url.startsWith("blob:")) return true;
  return isAllowedHttpUrl(url, allowedHttpOrigins);
}

export async function downloadLayerFile(
  url: string,
  extension: string,
  isCancelled: () => boolean = () => false,
  options: LayerFileDownloadOptions = {},
) {
  if (isCancelled()) throw new Error("Cancelled");
  let buffer: ArrayBuffer;
  if (/^data:/i.test(url)) {
    if (!isBase64DataUrl(url)) throw new Error("Invalid layer image URL");
    const payload = url.slice(url.indexOf(",") + 1).trim();
    if (!payload) throw new Error("Empty layer image");
    buffer = base64ToArrayBuffer(payload);
  } else {
    if (
      !/^https:\/\//i.test(url) &&
      !url.startsWith("blob:") &&
      !isAllowedHttpUrl(url, options.allowedHttpOrigins)
    ) {
      throw new Error("Invalid layer image URL");
    }
    buffer = (await readImageBytes(url, { isCancelled })).data;
  }
  if (isCancelled()) throw new Error("Cancelled");
  if (!buffer.byteLength) throw new Error("Empty layer image");
  const file = await createImageTempFile(extension);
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
