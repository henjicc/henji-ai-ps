import { uxp } from "../../globals";
import { base64ToArrayBuffer } from "../../shared/utils";
import { readImageBytes } from "../network/read-image";

export async function saveResultImage(
  url: string,
  name: string,
): Promise<boolean> {
  if (!url) throw new Error("Result image is unavailable");
  const data = url.startsWith("data:")
    ? base64ToArrayBuffer(url.slice(url.indexOf(",") + 1))
    : /^[a-z][a-z\d+.-]*:/i.test(url)
      ? (await readImageBytes(url)).data
      : base64ToArrayBuffer(url);
  const bytes = new Uint8Array(data);
  // Preserve the actual encoding; never relabel JPEG or WebP bytes as PNG.
  const extension =
    bytes[0] === 0xff && bytes[1] === 0xd8
      ? "jpg"
      : String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
          String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
        ? "webp"
        : bytes[0] === 0x89 && bytes[1] === 0x50
          ? "png"
          : null;
  if (!extension) throw new Error("Unsupported image encoding");
  const file = await uxp.storage.localFileSystem.getFileForSaving(
    `${Array.from(name)
      .map((char) => (char.charCodeAt(0) < 32 ? "_" : char))
      .join("")
      .replace(/[<>:"/\\|?*]/g, "_")
      .slice(0, 100)}.${extension}`,
    { types: [extension] },
  );
  if (!file) return false;
  await file.write(data, { format: uxp.storage.formats.binary });
  return true;
}
