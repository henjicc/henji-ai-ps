import { uxp } from "../../globals";
import { base64ToArrayBuffer } from "../../shared/utils";
import { readImageBytes } from "../network/read-image";
import { getComfyUiConfig } from "../storage";
import { isAllowedLayerImageUrl } from "./layer-stack-files";
import {
  parseAnyDataUrl,
  prepareMediaBytesForPlacement,
} from "../../core/media/image-inspection";

function getDefaultAllowedHttpOrigins(): string[] {
  try {
    const parsed = new URL(getComfyUiConfig().baseUrl);
    return parsed.protocol === "http:" ? [parsed.origin] : [];
  } catch {
    return [];
  }
}

export async function saveResultImage(
  url: string,
  name: string,
  options?: { allowedHttpOrigins?: readonly string[] },
): Promise<boolean> {
  const trimmedUrl = typeof url === "string" ? url.trim() : "";
  if (!trimmedUrl) throw new Error("Result image is unavailable");

  let rawBytes: Uint8Array;
  let mimeHint: string | undefined;
  if (/^data:/i.test(trimmedUrl)) {
    const parsed = parseAnyDataUrl(trimmedUrl);
    if (!parsed) throw new Error("Unsupported image encoding");
    rawBytes = parsed.bytes;
    mimeHint = parsed.mimeType;
  } else if (/^[a-z][a-z\d+.-]*:/i.test(trimmedUrl)) {
    const allowedHttpOrigins =
      options?.allowedHttpOrigins ?? getDefaultAllowedHttpOrigins();
    if (!isAllowedLayerImageUrl(trimmedUrl, allowedHttpOrigins)) {
      throw new Error("Unsupported image source URL");
    }
    const fetched = await readImageBytes(trimmedUrl);
    if (
      fetched.finalUrl &&
      fetched.finalUrl !== trimmedUrl &&
      !isAllowedLayerImageUrl(fetched.finalUrl, allowedHttpOrigins)
    ) {
      throw new Error("Unsupported image source URL");
    }
    rawBytes = new Uint8Array(fetched.data);
    mimeHint = fetched.mimeType;
  } else {
    rawBytes = new Uint8Array(base64ToArrayBuffer(trimmedUrl));
  }

  // Preserve the actual encoding (JPEG/WebP/PNG/SVG); sanitize SVG before writing to disk.
  const { bytes: safeBytes, media } = prepareMediaBytesForPlacement(
    rawBytes,
    mimeHint,
  );
  if (media.format === "unknown") {
    throw new Error("Unsupported image encoding");
  }
  const extension = media.extension;
  const file = await uxp.storage.localFileSystem.getFileForSaving(
    `${Array.from(name)
      .map((char) => (char.charCodeAt(0) < 32 ? "_" : char))
      .join("")
      .replace(/[<>:"/\\|?*]/g, "_")
      .slice(0, 100)}.${extension}`,
    { types: [extension] },
  );
  if (!file) return false;
  const payload =
    safeBytes.byteOffset === 0 &&
    safeBytes.byteLength === safeBytes.buffer.byteLength
      ? safeBytes.buffer
      : safeBytes.buffer.slice(
          safeBytes.byteOffset,
          safeBytes.byteOffset + safeBytes.byteLength,
        );
  await file.write(payload, { format: uxp.storage.formats.binary });
  return true;
}
