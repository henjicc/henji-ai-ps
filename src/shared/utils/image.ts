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

/**
 * Normalize a local image for APIs that require opaque 384–2048 px inputs.
 * The white background removes PNG alpha and JPEG keeps the upload below the
 * provider's 10 MB limit for the supported dimensions.
 */
export async function prepareOpaqueJpegBase64Image(
  dataUrl: string,
  minDimension = 384,
  maxDimension = 2048,
): Promise<string> {
  const img = await loadImage(dataUrl);
  const { naturalWidth: width, naturalHeight: height } = img;
  if (!width || !height) {
    throw new Error("Failed to read image dimensions");
  }

  let scale = Math.min(1, maxDimension / width, maxDimension / height);
  let outputWidth = width * scale;
  let outputHeight = height * scale;

  if (Math.min(outputWidth, outputHeight) < minDimension) {
    const upscale = minDimension / Math.min(outputWidth, outputHeight);
    outputWidth *= upscale;
    outputHeight *= upscale;
    scale *= upscale;
  }

  if (outputWidth > maxDimension + 0.5 || outputHeight > maxDimension + 0.5) {
    throw new Error(
      `Input aspect ratio cannot fit within ${minDimension}-${maxDimension}px per edge`,
    );
  }

  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Failed to create image conversion canvas");
  }

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  const maxBytes = 10 * 1024 * 1024;
  for (const quality of [0.92, 0.85, 0.75, 0.65]) {
    const jpeg = canvas.toDataURL("image/jpeg", quality);
    const encoded = jpeg.split(",", 2)[1] || "";
    if (Math.floor((encoded.length * 3) / 4) <= maxBytes) {
      return jpeg;
    }
  }

  throw new Error("Converted input image exceeds the 10 MB limit");
}
