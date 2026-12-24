/**
 * Shared Photoshop Artboard (画板) types and pure layout/routing helpers.
 */

export type OutputDestination = "current" | "new-artboard" | "new-document";

/** Placeholder document id for tasks started while no document is open; real Photoshop ids are positive. */
export const NO_DOCUMENT_ID = -1;

/** Pixel area basis when there is no canvas to derive an output size from. */
export const NO_DOCUMENT_BASE_SIZE = { width: 1024, height: 1024 } as const;

export const EDIT_RATIO_SAME = "same";

export interface ArtboardBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ArtboardInfo {
  id: number;
  name: string;
  index: number;
  bounds: ArtboardBounds;
  isActive: boolean;
}

export interface ArtboardDocumentContext {
  isArtboardDocument: boolean;
  artboards: ArtboardInfo[];
  activeArtboard: ArtboardInfo | null;
}

export interface NextArtboardPlacementResult {
  bounds: ArtboardBounds;
  exceedsPsdWarning: boolean;
}

export const ARTBOARD_DEFAULT_GAP = 100;
export const ARTBOARD_MAX_PER_ROW = 4;
export const ARTBOARD_PSD_WARNING_SPAN = 25_000;
export const ARTBOARD_PSD_WARNING_COUNT = 12;
export const ARTBOARD_ROW_WRAP_SPAN = 24_000;

/** Parse a ratio string such as `"16:9"` or `"9x16"` into `width / height`. */
export function parseAspectRatioValue(ratio?: string | null): number | null {
  if (!ratio) return null;
  const trimmed = ratio.trim();
  const lower = trimmed.toLowerCase();
  if (
    !trimmed ||
    lower === EDIT_RATIO_SAME ||
    lower === "auto" ||
    lower === "follow" ||
    lower === "__follow__"
  ) {
    return null;
  }
  const match = /^(\d+(?:\.\d+)?)\s*[:xX/]\s*(\d+(?:\.\d+)?)$/.exec(trimmed);
  if (!match) return null;
  const w = Number(match[1]);
  const h = Number(match[2]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return null;
  }
  return w / h;
}

/** Format ratio strings into a concise filename/artboard-safe tag (e.g. `"9:16"` -> `"9x16"`). */
export function formatRatioTag(ratio?: string | null): string {
  if (!ratio) return "";
  const trimmed = ratio.trim();
  const lower = trimmed.toLowerCase();
  if (
    !trimmed ||
    lower === EDIT_RATIO_SAME ||
    lower === "auto" ||
    lower === "follow" ||
    lower === "__follow__"
  ) {
    return "";
  }
  return trimmed.replace(/[:/]/g, "x").replace(/\s+/g, "");
}

/**
 * Determine whether a chosen output ratio meaningfully differs from source
 * dimensions (tolerance 5% so rounded pixel selections like 1920x1080 vs 16:9
 * are treated as same ratio).
 */
export function isCrossAspectRatio(
  selectedRatio: string | null | undefined,
  sourceWidth: number | null | undefined,
  sourceHeight: number | null | undefined,
): boolean {
  const targetRatio = parseAspectRatioValue(selectedRatio);
  if (targetRatio === null) return false;
  if (
    typeof sourceWidth !== "number" ||
    typeof sourceHeight !== "number" ||
    !Number.isFinite(sourceWidth) ||
    !Number.isFinite(sourceHeight) ||
    sourceWidth <= 0 ||
    sourceHeight <= 0
  ) {
    return true;
  }
  const srcRatio = sourceWidth / sourceHeight;
  const relDiff = Math.abs(targetRatio - srcRatio) / Math.max(targetRatio, srcRatio);
  return relDiff > 0.05;
}

export interface ResolveCreateOutputDestinationOptions {
  attachCanvas: boolean;
  selectedRatio?: string | null;
  sourceWidth?: number | null;
  sourceHeight?: number | null;
  followSelection?: boolean;
  hasSelection?: boolean;
  manualOverride?: OutputDestination | null;
  /** `false` when no document is open, so only a new document can receive results. */
  hasDocument?: boolean;
}

/**
 * Unified smart default output destination for the merged Create panel:
 * - Without an open document the result always goes to `"new-document"`.
 * - User manual choice always wins.
 * - `attachCanvas === true`: same/auto ratio defaults to `"current"`, explicit
 *   cross-ratio defaults to `"new-artboard"`.
 * - `attachCanvas === false`: `followSelection`, or an active selection whose
 *   aspect ratio isn't overridden by a mismatched fixed ratio, defaults to
 *   `"current"`; an explicit ratio without a selection (or mismatching the
 *   selection) defaults to `"new-artboard"`; otherwise `"current"`.
 */
export function resolveCreateOutputDestination(
  options: ResolveCreateOutputDestinationOptions,
): OutputDestination {
  if (options.hasDocument === false) return "new-document";
  if (options.manualOverride) {
    return options.manualOverride;
  }
  if (options.attachCanvas) {
    return isCrossAspectRatio(
      options.selectedRatio,
      options.sourceWidth,
      options.sourceHeight,
    )
      ? "new-artboard"
      : "current";
  }
  if (options.followSelection) {
    return "current";
  }
  const hasExplicitRatio = parseAspectRatioValue(options.selectedRatio) !== null;
  if (!hasExplicitRatio) {
    return "current";
  }
  if (!options.hasSelection) {
    return "new-artboard";
  }
  const hasSourceDims =
    typeof options.sourceWidth === "number" &&
    typeof options.sourceHeight === "number" &&
    Number.isFinite(options.sourceWidth) &&
    Number.isFinite(options.sourceHeight) &&
    options.sourceWidth > 0 &&
    options.sourceHeight > 0;
  if (
    hasSourceDims &&
    isCrossAspectRatio(
      options.selectedRatio,
      options.sourceWidth,
      options.sourceHeight,
    )
  ) {
    return "new-artboard";
  }
  return "current";
}

/**
 * Compute non-overlapping, strictly non-negative coordinates for a new artboard
 * arranged left-to-right in rows (`maxPerRow` per row, wrapping cleanly when a
 * row is full or approaches PSD's 30,000 px limit).
 */
export function computeNextArtboardPlacement(
  existingBounds: readonly ArtboardBounds[],
  targetWidth: number,
  targetHeight: number,
  options?: {
    gap?: number;
    maxPerRow?: number;
  },
): NextArtboardPlacementResult {
  const width = Math.max(1, Math.round(targetWidth));
  const height = Math.max(1, Math.round(targetHeight));
  const gap = Math.max(0, Math.round(options?.gap ?? ARTBOARD_DEFAULT_GAP));
  const maxPerRow = Math.max(1, Math.round(options?.maxPerRow ?? ARTBOARD_MAX_PER_ROW));

  if (existingBounds.length === 0) {
    const bounds: ArtboardBounds = {
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
    };
    return {
      bounds,
      exceedsPsdWarning:
        width > ARTBOARD_PSD_WARNING_SPAN || height > ARTBOARD_PSD_WARNING_SPAN,
    };
  }

  // Preserve raw coordinates for accurate PSD span calculation, while keeping
  // newly placed coordinates strictly non-negative so artboards never drift left/up.
  const rawRects = existingBounds.map((b) => {
    const left = Math.round(b.left);
    const top = Math.round(b.top);
    const right = Math.max(left + 1, Math.round(b.right));
    const bottom = Math.max(top + 1, Math.round(b.bottom));
    return { left, top, right, bottom };
  });

  const normalized = rawRects.map((b) => {
    const left = Math.max(0, b.left);
    const top = Math.max(0, b.top);
    const right = Math.max(left + 1, b.right);
    const bottom = Math.max(top + 1, b.bottom);
    return { left, top, right, bottom };
  });

  const sortedByTop = [...normalized].sort((a, b) =>
    a.top !== b.top ? a.top - b.top : a.left - b.left,
  );

  interface RowBand {
    top: number;
    bottom: number;
    maxRight: number;
    count: number;
  }
  const rows: RowBand[] = [];
  for (const rect of sortedByTop) {
    const last = rows[rows.length - 1];
    if (last && rect.top < last.bottom) {
      last.bottom = Math.max(last.bottom, rect.bottom);
      last.maxRight = Math.max(last.maxRight, rect.right);
      last.count += 1;
    } else {
      rows.push({
        top: rect.top,
        bottom: rect.bottom,
        maxRight: rect.right,
        count: 1,
      });
    }
  }

  const lastRow = rows[rows.length - 1];
  const candidateLeft = lastRow.maxRight + gap;
  const fitsInLastRow =
    lastRow.count < maxPerRow &&
    candidateLeft + width <= ARTBOARD_ROW_WRAP_SPAN;

  let left: number;
  let top: number;
  if (fitsInLastRow) {
    left = candidateLeft;
    top = lastRow.top;
  } else {
    left = 0;
    top = Math.max(0, lastRow.bottom + gap);
  }

  const bounds: ArtboardBounds = {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };

  let minLeft = bounds.left;
  let minTop = bounds.top;
  let maxRight = bounds.right;
  let maxBottom = bounds.bottom;
  for (const rect of rawRects) {
    if (rect.left < minLeft) minLeft = rect.left;
    if (rect.top < minTop) minTop = rect.top;
    if (rect.right > maxRight) maxRight = rect.right;
    if (rect.bottom > maxBottom) maxBottom = rect.bottom;
  }

  const totalSpanW = maxRight - minLeft;
  const totalSpanH = maxBottom - minTop;

  const exceedsPsdWarning =
    totalSpanW > ARTBOARD_PSD_WARNING_SPAN ||
    totalSpanH > ARTBOARD_PSD_WARNING_SPAN ||
    existingBounds.length + 1 > ARTBOARD_PSD_WARNING_COUNT;

  return { bounds, exceedsPsdWarning };
}

/**
 * Generate a readable, collision-free artboard name such as `海报_9x16` or `9x16_1`.
 */
export function formatNextArtboardName(options: {
  baseName?: string | null;
  ratioLabel?: string | null;
  existingNames: readonly string[];
  fallbackPrefix?: string;
}): string {
  const existing = new Set(
    options.existingNames.map((n) => n.trim().toLowerCase()).filter(Boolean),
  );
  const ratioTag = formatRatioTag(options.ratioLabel);
  const sanitizedBase = (options.baseName ?? "")
    .replace(/\.(?:psd|psb|png|jpe?g|webp|tiff?|gif|bmp|svg)$/i, "")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .trim();
  const cleanBase = Array.from(sanitizedBase).slice(0, 28).join("").trim();

  const root = cleanBase
    ? ratioTag && !cleanBase.toLowerCase().includes(ratioTag.toLowerCase())
      ? `${cleanBase}_${ratioTag}`
      : cleanBase
    : ratioTag || (options.fallbackPrefix?.trim() || "Artboard");

  if (!existing.has(root.toLowerCase())) {
    return root;
  }
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${root}_${i}`;
    if (!existing.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `${root}_${Date.now()}`;
}

/**
 * Compute target dimensions for a requested aspect ratio, optionally matching
 * a target resolution tier or preserving the source area.
 */
export function computeAspectRatioDimensions(
  ratioStr: string,
  baseWidth: number,
  baseHeight: number,
): { width: number; height: number } | null {
  const ratio = parseAspectRatioValue(ratioStr);
  if (ratio === null) return null;
  const safeW = Number.isFinite(baseWidth) && baseWidth > 0 ? Math.round(baseWidth) : 1024;
  const safeH = Number.isFinite(baseHeight) && baseHeight > 0 ? Math.round(baseHeight) : 1024;
  const area = Math.max(64 * 64, safeW * safeH);
  const width = Math.max(8, Math.round(Math.sqrt(area * ratio) / 8) * 8);
  const height = Math.max(8, Math.round(Math.sqrt(area / ratio) / 8) * 8);
  return { width, height };
}
