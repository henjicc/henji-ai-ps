import type { SelectionBounds } from "../../photoshop/queries/selection";

const PARTIAL_SELECTION_AREA_THRESHOLD = 0.96;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

export interface DocumentDimensions {
  width: number;
  height: number;
}

/**
 * Returns true only when `bounds` selects a genuinely partial region of the
 * document (below 96% of total canvas area). Full-canvas or Select-All edits
 * skip full-canvas reference so we never attach a duplicate of Image 1.
 */
export function isPartialSelectionBounds(
  bounds: SelectionBounds | null | undefined,
  docSize: DocumentDimensions | null | undefined,
): boolean {
  if (!bounds || !docSize) return false;
  if (
    !Number.isFinite(docSize.width) ||
    !Number.isFinite(docSize.height) ||
    docSize.width <= 0 ||
    docSize.height <= 0
  ) {
    return false;
  }

  const left = Math.max(0, Math.min(docSize.width, bounds.left));
  const top = Math.max(0, Math.min(docSize.height, bounds.top));
  const right = Math.max(left, Math.min(docSize.width, bounds.right));
  const bottom = Math.max(top, Math.min(docSize.height, bounds.bottom));
  const clampedWidth = right - left;
  const clampedHeight = bottom - top;
  if (clampedWidth <= 0 || clampedHeight <= 0) return false;

  const areaRatio =
    (clampedWidth * clampedHeight) / (docSize.width * docSize.height);
  return areaRatio < PARTIAL_SELECTION_AREA_THRESHOLD;
}

/**
 * Draw a crisp high-contrast red bounding box directly onto an RGB/RGBA pixel
 * buffer (pure typed-array math, safe in UXP without Canvas2D).
 */
export function drawSelectionHighlightBox(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4,
  selectionBounds: SelectionBounds,
  docSize: DocumentDimensions,
): Uint8Array {
  const out = new Uint8Array(pixels);
  if (
    width <= 0 ||
    height <= 0 ||
    docSize.width <= 0 ||
    docSize.height <= 0 ||
    out.byteLength < width * height * channels
  ) {
    return out;
  }

  const scaleX = width / docSize.width;
  const scaleY = height / docSize.height;
  const x0 = Math.max(
    0,
    Math.min(width - 1, Math.floor(selectionBounds.left * scaleX)),
  );
  const y0 = Math.max(
    0,
    Math.min(height - 1, Math.floor(selectionBounds.top * scaleY)),
  );
  const x1 = Math.max(
    x0,
    Math.min(width - 1, Math.ceil(selectionBounds.right * scaleX) - 1),
  );
  const y1 = Math.max(
    y0,
    Math.min(height - 1, Math.ceil(selectionBounds.bottom * scaleY) - 1),
  );

  const stroke = Math.max(
    2,
    Math.min(5, Math.round(Math.max(width, height) / 280)),
  );
  const boxW = x1 - x0 + 1;
  const boxH = y1 - y0 + 1;
  const effStrokeX = Math.min(stroke, Math.max(1, Math.floor(boxW / 2)));
  const effStrokeY = Math.min(stroke, Math.max(1, Math.floor(boxH / 2)));

  const paintPixel = (x: number, y: number) => {
    const idx = (y * width + x) * channels;
    out[idx] = 255;
    out[idx + 1] = 28;
    out[idx + 2] = 28;
    if (channels === 4) {
      out[idx + 3] = 255;
    }
  };

  // Top & bottom horizontal bars
  for (let t = 0; t < effStrokeY; t += 1) {
    const topY = y0 + t;
    const botY = y1 - t;
    for (let x = x0; x <= x1; x += 1) {
      paintPixel(x, topY);
      paintPixel(x, botY);
    }
  }

  // Left & right vertical bars
  for (let t = 0; t < effStrokeX; t += 1) {
    const leftX = x0 + t;
    const rightX = x1 - t;
    for (let y = y0 + effStrokeY; y <= y1 - effStrokeY; y += 1) {
      paintPixel(leftX, y);
      paintPixel(rightX, y);
    }
  }

  return out;
}

export function shouldUseEnglishFullCanvasNote(
  prompt: string,
  options?: { forceEnglish?: boolean; uiLanguage?: "zh" | "en" },
): boolean {
  if (options?.forceEnglish) return true;
  const trimmed = prompt.trim();
  if (!trimmed) return options?.uiLanguage === "en";
  return !CJK_RE.test(trimmed);
}

/**
 * Append a short, deterministic anti-zoom-out instruction telling the edit
 * model that `fullCanvasImageIndex` is a red-box full-canvas context reference
 * while Image 1 remains the sole local crop to edit and output.
 */
export function appendFullCanvasContextPrompt(
  prompt: string,
  fullCanvasImageIndex: number,
  options?: { forceEnglish?: boolean; uiLanguage?: "zh" | "en" },
): string {
  const idx = Math.max(2, Math.floor(fullCanvasImageIndex));
  const useEnglish = shouldUseEnglishFullCanvasNote(prompt, options);
  const note = useEnglish
    ? `[Global context reference: Image ${idx} is the full canvas with a red box marking the exact position of Image 1. Strictly edit and output ONLY the local framing and crop of Image 1; use Image ${idx} solely to match global lighting, color palette, perspective, and scene consistency—do not zoom out or regenerate the full scene.]`
    : `[全局参考说明：图${idx}为整幅画面的全局上下文参考，红框标出了图1在全图中的位置；请严格仅编辑并输出图1的局部构图与取景范围，仅参考图${idx}的整体光影、色调、透视与环境氛围，切勿缩放视野或重绘全图。]`;

  const trimmed = prompt.trim();
  return trimmed ? `${trimmed}\n${note}` : note;
}
