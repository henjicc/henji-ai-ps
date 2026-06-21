// Base64 image helpers backed by the panel's Chromium webview (Image/canvas).
// No UXP/Photoshop host dependencies.

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode image for resize"));
    img.src = dataUrl;
  });
}

/**
 * Downscale a base64 data URL (preserving aspect ratio) so neither edge
 * exceeds `maxDimension`. Returns the original string unchanged when already
 * within bounds or when decoding/resizing isn't possible.
 */
export async function constrainBase64ImageDimension(
  dataUrl: string,
  maxDimension: number,
): Promise<string> {
  let img: HTMLImageElement;
  try {
    img = await loadImage(dataUrl);
  } catch (e) {
    console.warn("[image] Failed to decode image for size check:", e);
    return dataUrl;
  }

  const { naturalWidth: width, naturalHeight: height } = img;
  const maxDim = Math.max(width, height);
  if (!width || !height || maxDim <= maxDimension) {
    return dataUrl;
  }

  const scale = maxDimension / maxDim;
  const newWidth = Math.max(1, Math.round(width * scale));
  const newHeight = Math.max(1, Math.round(height * scale));

  const canvas = document.createElement("canvas");
  canvas.width = newWidth;
  canvas.height = newHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return dataUrl;
  }
  ctx.drawImage(img, 0, 0, newWidth, newHeight);

  const mimeMatch = /^data:([^;]+);/.exec(dataUrl);
  const mime = mimeMatch ? mimeMatch[1] : "image/jpeg";
  console.log(
    `[image] Resized input image ${width}x${height} -> ${newWidth}x${newHeight}`,
  );
  return canvas.toDataURL(mime, 0.92);
}
