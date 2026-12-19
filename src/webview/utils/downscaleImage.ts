/**
 * Downscale a `data:image/*` URL in WebView via offscreen canvas so visual
 * context thumbnails sent over the UXP bridge and to vision LLMs stay compact.
 */
export function downscaleImageDataUrl(
  url: string,
  maxEdge = 512,
  quality = 0.78,
): Promise<string> {
  const trimmed = url.trim();
  if (!trimmed.startsWith("data:image/")) {
    return Promise.resolve(trimmed);
  }
  if (typeof Image === "undefined" || typeof document === "undefined") {
    return Promise.resolve(trimmed);
  }

  return new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (w <= 0 || h <= 0) {
          resolve(trimmed);
          return;
        }
        const scale = Math.min(1, maxEdge / Math.max(w, h));
        const targetW = Math.max(1, Math.round(w * scale));
        const targetH = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement("canvas");
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(trimmed);
          return;
        }
        // Fill neutral dark-safe opaque background before JPEG export so PNG alpha stays readable.
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);
        const encoded = canvas.toDataURL("image/jpeg", quality);
        resolve(encoded.startsWith("data:image/") ? encoded : trimmed);
      } catch {
        resolve(trimmed);
      }
    };
    img.onerror = () => resolve(trimmed);
    img.src = trimmed;
  });
}
