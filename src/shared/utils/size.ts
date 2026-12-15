import { getRatioPresets } from "../../infrastructure/storage";

export interface ParsedRatio {
  w: number;
  h: number;
  ratio: number;
}

export interface ClosestRatio extends ParsedRatio {
  ratioStr: string;
}

export interface Size {
  width: number;
  height: number;
}

/** Parse a ratio string such as "16:9" or "19.5:9" into numeric width/height/ratio. */
export function parseRatio(ratioStr: string): ParsedRatio | null {
  const parts = ratioStr.split(":");
  if (parts.length !== 2) return null;
  const w = parseFloat(parts[0]);
  const h = parseFloat(parts[1]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0)
    return null;
  return { w, h, ratio: w / h };
}

export interface FittedSelectionBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * Fit a centered rectangular selection of `ratioStr` (including decimal ratios
 * such as "19.5:9") inside a document of `docWidth x docHeight`.
 */
export function fitRatioSelectionBounds(
  ratioStr: string,
  docWidth: number,
  docHeight: number,
): FittedSelectionBounds | null {
  const parsed = parseRatio(ratioStr);
  if (!parsed || docWidth <= 0 || docHeight <= 0) return null;
  const targetRatio = parsed.ratio;
  const docRatio = docWidth / docHeight;

  let selWidth: number;
  let selHeight: number;
  if (targetRatio > docRatio) {
    selWidth = docWidth;
    selHeight = docWidth / targetRatio;
  } else {
    selHeight = docHeight;
    selWidth = docHeight * targetRatio;
  }

  const width = Math.max(1, Math.min(docWidth, Math.round(selWidth)));
  const height = Math.max(1, Math.min(docHeight, Math.round(selHeight)));
  const left = Math.max(0, Math.round((docWidth - width) / 2));
  const top = Math.max(0, Math.round((docHeight - height) / 2));
  const right = Math.min(docWidth, left + width);
  const bottom = Math.min(docHeight, top + height);

  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}

/**
 * Find the closest preset ratio for the given size.
 * @param customRatios model-driven ratio list; when null, user presets are used.
 */
export function findClosestRatio(
  width: number,
  height: number,
  customRatios: string[] | null = null,
): ClosestRatio | null {
  const presets = customRatios || getRatioPresets();
  const currentRatio = width / height;

  let closest: ClosestRatio | null = null;
  let minDiff = Infinity;

  presets.forEach((ratioStr) => {
    const parsed = parseRatio(ratioStr);
    if (!parsed) return;

    const diff = Math.abs(parsed.ratio - currentRatio);
    if (diff < minDiff) {
      minDiff = diff;
      closest = { ratioStr, ...parsed };
    }
  });

  return closest;
}

/** Expand a size to a target ratio (w/h), growing the smaller dimension. */
export function expandToRatio(
  width: number,
  height: number,
  targetRatio: number,
): Size {
  const currentRatio = width / height;

  if (Math.abs(currentRatio - targetRatio) < 0.001) {
    return { width, height };
  }

  if (currentRatio > targetRatio) {
    const newHeight = width / targetRatio;
    return { width, height: Math.round(newHeight) };
  } else {
    const newWidth = height * targetRatio;
    return { width: Math.round(newWidth), height };
  }
}

/** Scale a size to the target pixel budget for the given auto-size mode. */
export function calculateAutoSizeDimensions(
  width: number,
  height: number,
  mode: "2K" | "4K",
): Size {
  const currentPixels = width * height;

  if (mode === "4K") {
    const targetPixels = 16777216; // ~4096x4096
    const scale = Math.sqrt(targetPixels / currentPixels);
    return {
      width: Math.floor(width * scale),
      height: Math.floor(height * scale),
    };
  } else if (mode === "2K") {
    const targetPixels = 4194304;
    const scale = Math.sqrt(targetPixels / currentPixels);
    return {
      width: Math.ceil(width * scale),
      height: Math.ceil(height * scale),
    };
  }

  return { width, height };
}

/** Shrink (keeping ratio) so total pixels never exceed maxPixels. */
export function clampToMaxPixels(
  width: number,
  height: number,
  maxPixels = 16777216,
): Size {
  const currentPixels = width * height;
  if (currentPixels <= maxPixels) {
    return { width, height };
  }

  const scale = Math.sqrt(maxPixels / currentPixels);
  return {
    width: Math.floor(width * scale),
    height: Math.floor(height * scale),
  };
}
