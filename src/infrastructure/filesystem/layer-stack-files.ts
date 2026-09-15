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

export async function downloadLayerFile(
  url: string,
  extension: string,
  isCancelled: () => boolean,
) {
  if (isCancelled()) throw new Error("Cancelled");
  let buffer: ArrayBuffer;
  if (url.startsWith("data:image/")) {
    buffer = base64ToArrayBuffer(url.slice(url.indexOf(",") + 1));
  } else {
    if (!/^https:\/\//i.test(url) && !url.startsWith("blob:"))
      throw new Error("Invalid layer image URL");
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

export async function removeImageTempFile(
  file: Awaited<ReturnType<typeof createImageTempFile>>,
) {
  try {
    await file.delete();
  } catch (error) {
    console.warn("[LayerStack] Temporary image cleanup failed", error);
  }
}
