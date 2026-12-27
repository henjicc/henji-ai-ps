import {
  OUTPAINT_AUTO_STRIP_UPSCALE_THRESHOLD,
  OUTPAINT_DEFAULT_MAX_RATIO,
  OUTPAINT_DEFAULT_MIN_RATIO,
  OUTPAINT_DEFAULT_MODEL_MAX_EDGE,
  OUTPAINT_SEGMENT_OVERLAP_RATIO,
  type CropExpansionResult,
  type OutpaintAnchor,
  type OutpaintEdge,
  type OutpaintExecutionPlan,
  type OutpaintExpansion,
  type OutpaintMode,
  type OutpaintPresetId,
  type OutpaintRect,
  type OutpaintStripJob,
  type PlanOutpaintExecutionOptions,
  type PsCropBoundsDescriptor,
  type PsCropCoordInput,
  type SupersetOutpaintRectInput,
  type SupersetOutpaintRectResult,
} from "./types";

const ROTATION_EPSILON_DEG = 0.01;
const MIN_MODEL_MAX_EDGE = 512;
const DEFAULT_CONTEXT_EXPANSION_RATIO = 1.35;
const MIN_CONTEXT_EXPANSION_RATIO = 1.0;
const DEFAULT_OUTER_BLEED_RATIO = 0.04;
const MAX_OUTER_BLEED_RATIO = 0.25;
const DEFAULT_FEATHER_RATIO = 0.045;
const MIN_DEFAULT_FEATHER_PX = 16;
const MAX_DEFAULT_FEATHER_PX = 72;

const ASPECT_RATIO_PRESETS: Readonly<Record<string, readonly [number, number]>> =
  {
    "16:9": [16, 9],
    "9:16": [9, 16],
    "4:3": [4, 3],
    "3:2": [3, 2],
    "1:1": [1, 1],
  };

const SCALE_PRESETS: Readonly<Record<string, number>> = {
  "1.25x": 1.25,
  "1.5x": 1.5,
  "2x": 2,
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function makeOutpaintRect(
  left: number,
  top: number,
  right: number,
  bottom: number,
): OutpaintRect {
  const l = Math.round(left);
  const t = Math.round(top);
  const r = Math.max(l, Math.round(right));
  const b = Math.max(t, Math.round(bottom));
  return {
    left: l,
    top: t,
    right: r,
    bottom: b,
    width: r - l,
    height: b - t,
  };
}

export function computeDefaultFeatherWidth(
  validW: number,
  validH: number,
): number {
  const minEdge = Math.max(0, Math.min(validW, validH));
  if (minEdge <= 0) return 0;
  const clamped = clamp(
    Math.round(minEdge * DEFAULT_FEATHER_RATIO),
    MIN_DEFAULT_FEATHER_PX,
    MAX_DEFAULT_FEATHER_PX,
  );
  return Math.min(clamped, Math.max(1, Math.floor(minEdge * 0.25)));
}

function distributeByAnchor(
  extraW: number,
  extraH: number,
  anchor: OutpaintAnchor,
): OutpaintExpansion {
  const safeExtraW = Math.max(0, Math.round(extraW));
  const safeExtraH = Math.max(0, Math.round(extraH));

  let left: number;
  let right: number;
  if (anchor === "top-left" || anchor === "left" || anchor === "bottom-left") {
    left = 0;
    right = safeExtraW;
  } else if (
    anchor === "top-right" ||
    anchor === "right" ||
    anchor === "bottom-right"
  ) {
    left = safeExtraW;
    right = 0;
  } else {
    left = Math.floor(safeExtraW / 2);
    right = safeExtraW - left;
  }

  let top: number;
  let bottom: number;
  if (anchor === "top-left" || anchor === "top" || anchor === "top-right") {
    top = 0;
    bottom = safeExtraH;
  } else if (
    anchor === "bottom-left" ||
    anchor === "bottom" ||
    anchor === "bottom-right"
  ) {
    top = safeExtraH;
    bottom = 0;
  } else {
    top = Math.floor(safeExtraH / 2);
    bottom = safeExtraH - top;
  }

  return { top, right, bottom, left };
}

/**
 * Compute non-negative outward pixel expansion for an aspect-ratio or scale preset.
 * Aspect-ratio presets strictly expand outward (minimal bounding box, never cropping).
 */
export function computeExpansionFromPreset(
  origW: number,
  origH: number,
  preset: OutpaintPresetId,
  anchor: OutpaintAnchor = "center",
): OutpaintExpansion {
  if (
    !Number.isFinite(origW) ||
    !Number.isFinite(origH) ||
    origW <= 0 ||
    origH <= 0
  ) {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }

  const w = Math.max(1, Math.round(origW));
  const h = Math.max(1, Math.round(origH));

  const scale = SCALE_PRESETS[preset];
  if (scale !== undefined) {
    const targetW = Math.max(w, Math.round(w * scale));
    const targetH = Math.max(h, Math.round(h * scale));
    return distributeByAnchor(targetW - w, targetH - h, anchor);
  }

  const ratioPair = ASPECT_RATIO_PRESETS[preset];
  if (!ratioPair) {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }

  const [rw, rh] = ratioPair;
  const targetRatio = rw / rh;
  const currentRatio = w / h;

  let targetW = w;
  let targetH = h;
  if (currentRatio < targetRatio) {
    targetW = Math.max(w, Math.round(h * targetRatio));
  } else if (currentRatio > targetRatio) {
    targetH = Math.max(h, Math.round(w / targetRatio));
  }

  return distributeByAnchor(targetW - w, targetH - h, anchor);
}

type ParsedCoordResult =
  | { ok: true; px: number }
  | { ok: false; reason: "invalid_input" | "unsupported_unit" };

function parsePsCropCoordToPx(
  input: PsCropCoordInput,
  docResolutionDpi: number,
): ParsedCoordResult {
  if (typeof input === "number") {
    return Number.isFinite(input)
      ? { ok: true, px: input }
      : { ok: false, reason: "invalid_input" };
  }
  if (!input || typeof input !== "object") {
    return { ok: false, reason: "invalid_input" };
  }
  const value = input._value ?? input.value;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { ok: false, reason: "invalid_input" };
  }
  const unit = input._unit ?? input.unit;
  if (unit === undefined || unit === "pixelsUnit") {
    return { ok: true, px: value };
  }
  if (unit === "distanceUnit") {
    return { ok: true, px: value * (docResolutionDpi / 72) };
  }
  return { ok: false, reason: "unsupported_unit" };
}

/**
 * Parse Photoshop `crop` action descriptor `to.{top,left,bottom,right}` into
 * pixel expansion amounts and the exact target-space original image rect.
 * Handles mixed expand-one-side / crop-another-side operations accurately.
 */
export function computeExpansionFromCropDescriptor(
  prevW: number,
  prevH: number,
  docResolutionDpi: number,
  cropTo: PsCropBoundsDescriptor,
  angleDeg?: number,
): CropExpansionResult {
  if (angleDeg !== undefined) {
    if (typeof angleDeg !== "number" || !Number.isFinite(angleDeg)) {
      return { ok: false, reason: "invalid_input" };
    }
    if (Math.abs(angleDeg) > ROTATION_EPSILON_DEG) {
      return { ok: false, reason: "rotated_crop_unsupported" };
    }
  }

  if (
    !Number.isFinite(prevW) ||
    !Number.isFinite(prevH) ||
    !Number.isFinite(docResolutionDpi) ||
    prevW <= 0 ||
    prevH <= 0 ||
    docResolutionDpi <= 0 ||
    !cropTo
  ) {
    return { ok: false, reason: "invalid_input" };
  }

  const parsedLeft = parsePsCropCoordToPx(cropTo.left, docResolutionDpi);
  if (!parsedLeft.ok) return parsedLeft;
  const parsedTop = parsePsCropCoordToPx(cropTo.top, docResolutionDpi);
  if (!parsedTop.ok) return parsedTop;
  const parsedRight = parsePsCropCoordToPx(cropTo.right, docResolutionDpi);
  if (!parsedRight.ok) return parsedRight;
  const parsedBottom = parsePsCropCoordToPx(cropTo.bottom, docResolutionDpi);
  if (!parsedBottom.ok) return parsedBottom;

  const srcW = Math.round(prevW);
  const srcH = Math.round(prevH);
  const toLeftPx = parsedLeft.px;
  const toTopPx = parsedTop.px;
  const toRightPx = parsedRight.px;
  const toBottomPx = parsedBottom.px;

  if (toRightPx <= toLeftPx || toBottomPx <= toTopPx) {
    return { ok: false, reason: "invalid_input" };
  }

  const left = Math.max(0, Math.round(-toLeftPx));
  const top = Math.max(0, Math.round(-toTopPx));
  const right = Math.max(0, Math.round(toRightPx - srcW));
  const bottom = Math.max(0, Math.round(toBottomPx - srcH));

  if (left === 0 && top === 0 && right === 0 && bottom === 0) {
    return { ok: false, reason: "no_expansion" };
  }

  // Keep integer crop coordinates strictly consistent with rounded expansion amounts.
  const cropLeft = toLeftPx < 0 ? -left : Math.round(toLeftPx);
  const cropTop = toTopPx < 0 ? -top : Math.round(toTopPx);
  const cropRight = toRightPx > srcW ? srcW + right : Math.round(toRightPx);
  const cropBottom = toBottomPx > srcH ? srcH + bottom : Math.round(toBottomPx);

  const targetWidth = cropRight - cropLeft;
  const targetHeight = cropBottom - cropTop;
  if (targetWidth <= 0 || targetHeight <= 0) {
    return { ok: false, reason: "invalid_input" };
  }

  const keptLeft = Math.max(0, cropLeft);
  const keptTop = Math.max(0, cropTop);
  const keptRight = Math.min(srcW, cropRight);
  const keptBottom = Math.min(srcH, cropBottom);
  if (keptRight <= keptLeft || keptBottom <= keptTop) {
    return { ok: false, reason: "invalid_input" };
  }

  const keptSourceRect = makeOutpaintRect(
    keptLeft,
    keptTop,
    keptRight,
    keptBottom,
  );
  const originalRectInTarget = makeOutpaintRect(
    keptLeft - cropLeft,
    keptTop - cropTop,
    keptRight - cropLeft,
    keptBottom - cropTop,
  );
  const hasCrop =
    keptLeft > 0 || keptTop > 0 || keptRight < srcW || keptBottom < srcH;

  return {
    ok: true,
    expansion: { top, right, bottom, left },
    targetWidth,
    targetHeight,
    originalRectInTarget,
    keptSourceRect,
    hasCrop,
  };
}

interface SpanSegment {
  start: number;
  end: number;
}

/**
 * Evenly split `[spanStart, spanStart + totalSpan]` into `K` overlapping segments
 * (with ~`overlapRatio` overlap) so each segment's length does not exceed `maxSegmentLength`.
 */
function splitLongSpanWithOverlap(
  spanStart: number,
  totalSpan: number,
  maxSegmentLength: number,
  overlapRatio: number,
  minSegmentLength?: number,
): SpanSegment[] {
  const safeMax = Math.max(1, Math.floor(maxSegmentLength));
  if (totalSpan <= safeMax) {
    return [{ start: spanStart, end: spanStart + totalSpan }];
  }

  const stepFactor = 1 - overlapRatio;
  let k = Math.max(
    2,
    Math.ceil(1 + (totalSpan / safeMax - 1) / stepFactor),
  );
  let segLen = Math.ceil(totalSpan / (1 + (k - 1) * stepFactor));
  // Guard rare integer-ceil boundary where segLen exceeds safeMax by 1px.
  while (segLen > safeMax && segLen > 1) {
    k += 1;
    segLen = Math.ceil(totalSpan / (1 + (k - 1) * stepFactor));
  }
  if (minSegmentLength !== undefined && Number.isFinite(minSegmentLength)) {
    const safeMin = Math.min(safeMax, Math.max(1, Math.ceil(minSegmentLength)));
    if (segLen < safeMin) {
      segLen = safeMin;
    }
  }
  segLen = Math.min(totalSpan, Math.max(1, segLen));

  const maxOffset = totalSpan - segLen;
  const segments: SpanSegment[] = [];
  for (let i = 0; i < k; i += 1) {
    const offset =
      i === 0
        ? 0
        : i === k - 1
          ? maxOffset
          : Math.round((i * maxOffset) / (k - 1));
    segments.push({
      start: spanStart + offset,
      end: spanStart + offset + segLen,
    });
  }
  return segments;
}

function resolveRatioBounds(
  modelMinRatio?: number,
  modelMaxRatio?: number,
): { minRatio: number; maxRatio: number } {
  const minR =
    typeof modelMinRatio === "number" &&
    Number.isFinite(modelMinRatio) &&
    modelMinRatio > 0
      ? modelMinRatio
      : OUTPAINT_DEFAULT_MIN_RATIO;
  const maxR =
    typeof modelMaxRatio === "number" &&
    Number.isFinite(modelMaxRatio) &&
    modelMaxRatio > 0
      ? modelMaxRatio
      : OUTPAINT_DEFAULT_MAX_RATIO;
  if (minR > maxR) {
    return {
      minRatio: OUTPAINT_DEFAULT_MIN_RATIO,
      maxRatio: OUTPAINT_DEFAULT_MAX_RATIO,
    };
  }
  return { minRatio: minR, maxRatio: maxR };
}

function resolveFeatherWidth(
  validRect: OutpaintRect,
  explicitFeather?: number,
): number {
  if (
    typeof explicitFeather === "number" &&
    Number.isFinite(explicitFeather) &&
    explicitFeather >= 0
  ) {
    return Math.round(explicitFeather);
  }
  return computeDefaultFeatherWidth(validRect.width, validRect.height);
}

interface HorizontalStripBuildParams {
  edge: "left" | "right";
  extWidth: number;
  origW: number;
  origH: number;
  origLeft: number;
  origTop: number;
  targetWidth: number;
  minRatio: number;
  maxRatio: number;
  explicitFeather?: number;
}

function buildHorizontalEdgeJobs(
  params: HorizontalStripBuildParams,
): OutpaintStripJob[] {
  const {
    edge,
    extWidth,
    origW,
    origH,
    origLeft,
    origTop,
    targetWidth,
    minRatio,
    maxRatio,
    explicitFeather,
  } = params;

  const minCtx = Math.min(
    origW,
    Math.max(1, Math.round(extWidth * MIN_CONTEXT_EXPANSION_RATIO)),
  );
  const preferredCtx = clamp(
    Math.round(extWidth * DEFAULT_CONTEXT_EXPANSION_RATIO),
    minCtx,
    origW,
  );
  let ctx = preferredCtx;
  let stripW = extWidth + ctx;
  const stripH = origH;

  if (stripW / stripH < minRatio) {
    // Expand context within origW first to satisfy the model aspect ratio without splitting.
    const neededW = Math.ceil(stripH * minRatio);
    ctx = Math.min(origW, Math.max(ctx, neededW - extWidth));
    stripW = extWidth + ctx;
  } else if (stripW / stripH > maxRatio) {
    // Trim context only down to minCtx so overlap stays sufficient for seamless blending.
    const desiredW = Math.floor(stripH * maxRatio);
    ctx = Math.max(minCtx, Math.min(ctx, desiredW - extWidth));
    stripW = extWidth + ctx;
  }

  const maxSegH = stripW / minRatio;
  const minSegH = stripW / maxRatio;
  const segments =
    stripW / stripH < minRatio
      ? splitLongSpanWithOverlap(
          origTop,
          stripH,
          maxSegH,
          OUTPAINT_SEGMENT_OVERLAP_RATIO,
          minSegH,
        )
      : [{ start: origTop, end: origTop + stripH }];

  const regionLeft = edge === "left" ? 0 : targetWidth - stripW;
  const regionRight = edge === "left" ? stripW : targetWidth;
  const origRight = origLeft + origW;
  const validLeftInRegion =
    edge === "left" ? origLeft - regionLeft : 0;
  const validRightInRegion =
    edge === "left" ? regionRight - regionLeft : origRight - regionLeft;

  const segCount = segments.length;
  return segments.map((seg, idx) => {
    const region = makeOutpaintRect(
      regionLeft,
      seg.start,
      regionRight,
      seg.end,
    );
    const validOrigRect = makeOutpaintRect(
      validLeftInRegion,
      0,
      validRightInRegion,
      region.height,
    );
    const job: OutpaintStripJob = {
      id: `s0-${edge}-${idx}`,
      stageIndex: 0,
      region,
      validOrigRect,
      edges: [edge],
      includeFullCanvasRef: true,
      featherWidth: resolveFeatherWidth(validOrigRect, explicitFeather),
    };
    if (segCount > 1) {
      job.segmentIndex = idx;
      job.segmentCount = segCount;
      if (idx > 0) {
        const overlapPx = Math.max(0, segments[idx - 1].end - seg.start);
        if (overlapPx > 0) {
          job.overlapFeather = { top: overlapPx };
        }
      }
    }
    return job;
  });
}

interface VerticalStripBuildParams {
  edge: "top" | "bottom";
  stageIndex: 0 | 1;
  extHeight: number;
  origH: number;
  origTop: number;
  targetWidth: number;
  targetHeight: number;
  minRatio: number;
  maxRatio: number;
  explicitFeather?: number;
}

function buildVerticalEdgeJobs(
  params: VerticalStripBuildParams,
): OutpaintStripJob[] {
  const {
    edge,
    stageIndex,
    extHeight,
    origH,
    origTop,
    targetWidth,
    targetHeight,
    minRatio,
    maxRatio,
    explicitFeather,
  } = params;

  const minCtx = Math.min(
    origH,
    Math.max(1, Math.round(extHeight * MIN_CONTEXT_EXPANSION_RATIO)),
  );
  const preferredCtx = clamp(
    Math.round(extHeight * DEFAULT_CONTEXT_EXPANSION_RATIO),
    minCtx,
    origH,
  );
  let ctx = preferredCtx;
  let stripH = extHeight + ctx;
  const stripW = targetWidth;

  if (stripW / stripH > maxRatio) {
    // Expand context within origH first before splitting horizontally.
    const neededH = Math.ceil(stripW / maxRatio);
    ctx = Math.min(origH, Math.max(ctx, neededH - extHeight));
    stripH = extHeight + ctx;
  } else if (stripW / stripH < minRatio) {
    const desiredH = Math.floor(stripW / minRatio);
    ctx = Math.max(minCtx, Math.min(ctx, desiredH - extHeight));
    stripH = extHeight + ctx;
  }

  const maxSegW = stripH * maxRatio;
  const minSegW = stripH * minRatio;
  const segments =
    stripW / stripH > maxRatio
      ? splitLongSpanWithOverlap(
          0,
          stripW,
          maxSegW,
          OUTPAINT_SEGMENT_OVERLAP_RATIO,
          minSegW,
        )
      : [{ start: 0, end: stripW }];

  const regionTop = edge === "top" ? 0 : targetHeight - stripH;
  const regionBottom = edge === "top" ? stripH : targetHeight;
  const origBottom = origTop + origH;
  const validTopInRegion = edge === "top" ? origTop - regionTop : 0;
  const validBottomInRegion =
    edge === "top" ? regionBottom - regionTop : origBottom - regionTop;

  const segCount = segments.length;
  return segments.map((seg, idx) => {
    const region = makeOutpaintRect(
      seg.start,
      regionTop,
      seg.end,
      regionBottom,
    );
    const validOrigRect = makeOutpaintRect(
      0,
      validTopInRegion,
      region.width,
      validBottomInRegion,
    );
    const job: OutpaintStripJob = {
      id: `s${stageIndex}-${edge}-${idx}`,
      stageIndex,
      region,
      validOrigRect,
      edges: [edge],
      includeFullCanvasRef: true,
      featherWidth: resolveFeatherWidth(validOrigRect, explicitFeather),
    };
    if (segCount > 1) {
      job.segmentIndex = idx;
      job.segmentCount = segCount;
      if (idx > 0) {
        const overlapPx = Math.max(0, segments[idx - 1].end - seg.start);
        if (overlapPx > 0) {
          job.overlapFeather = { left: overlapPx };
        }
      }
    }
    return job;
  });
}

function buildWholePlan(params: {
  targetWidth: number;
  targetHeight: number;
  originalRectInTarget: OutpaintRect;
  activeEdges: OutpaintEdge[];
  estimatedUpscaleFactor: number;
  reason: string;
  explicitFeather?: number;
}): OutpaintExecutionPlan {
  const {
    targetWidth,
    targetHeight,
    originalRectInTarget,
    activeEdges,
    estimatedUpscaleFactor,
    reason,
    explicitFeather,
  } = params;

  const region = makeOutpaintRect(0, 0, targetWidth, targetHeight);
  const job: OutpaintStripJob = {
    id: "whole",
    stageIndex: 0,
    region,
    validOrigRect: originalRectInTarget,
    edges: activeEdges,
    includeFullCanvasRef: false,
    featherWidth: resolveFeatherWidth(originalRectInTarget, explicitFeather),
  };

  return {
    effectiveMode: "whole",
    targetWidth,
    targetHeight,
    originalRectInTarget,
    stages: [[job]],
    totalCalls: 1,
    estimatedUpscaleFactor,
    reason,
  };
}

/**
 * Plan a Phase-1 whole-canvas or Phase-2 adaptive high-resolution strip outpaint.
 *
 * - `whole`: single-call full-canvas generation.
 * - `auto`: switches to `strip` only for 1 or 2 expanded edges (opposite or L-shape)
 *   when `estimatedUpscaleFactor > 1.85`; 3/4 edges or smaller targets stay `whole`.
 * - `strip`: builds stage-0 horizontal strips (height locked to `origH`) and stage-1
 *   vertical strips (width spanning `targetWidth` to absorb corners seamlessly).
 */
export function planOutpaintExecution(
  options: PlanOutpaintExecutionOptions,
): OutpaintExecutionPlan {
  const w = Math.max(1, Math.round(options.origW));
  const h = Math.max(1, Math.round(options.origH));
  const left = Math.max(0, Math.round(options.expansion.left));
  const right = Math.max(0, Math.round(options.expansion.right));
  const top = Math.max(0, Math.round(options.expansion.top));
  const bottom = Math.max(0, Math.round(options.expansion.bottom));

  const targetWidth = w + left + right;
  const targetHeight = h + top + bottom;
  const originalRectInTarget = makeOutpaintRect(left, top, left + w, top + h);

  const safeModelMaxEdge = Math.max(
    MIN_MODEL_MAX_EDGE,
    typeof options.modelMaxEdge === "number" &&
      Number.isFinite(options.modelMaxEdge)
      ? options.modelMaxEdge
      : OUTPAINT_DEFAULT_MODEL_MAX_EDGE,
  );
  const estimatedUpscaleFactor =
    Math.max(targetWidth, targetHeight) / safeModelMaxEdge;

  const activeEdges: OutpaintEdge[] = [];
  if (top > 0) activeEdges.push("top");
  if (right > 0) activeEdges.push("right");
  if (bottom > 0) activeEdges.push("bottom");
  if (left > 0) activeEdges.push("left");

  if (activeEdges.length === 0) {
    return {
      effectiveMode: "whole",
      targetWidth,
      targetHeight,
      originalRectInTarget,
      stages: [],
      totalCalls: 0,
      estimatedUpscaleFactor,
      reason: "no_expansion",
    };
  }

  const mode: OutpaintMode = options.mode ?? "auto";
  if (mode === "whole") {
    return buildWholePlan({
      targetWidth,
      targetHeight,
      originalRectInTarget,
      activeEdges,
      estimatedUpscaleFactor,
      reason: "mode_whole",
      explicitFeather: options.featherWidth,
    });
  }

  if (mode === "auto") {
    if (activeEdges.length > 2) {
      return buildWholePlan({
        targetWidth,
        targetHeight,
        originalRectInTarget,
        activeEdges,
        estimatedUpscaleFactor,
        reason: "auto_multi_edge_whole",
        explicitFeather: options.featherWidth,
      });
    }
    if (estimatedUpscaleFactor <= OUTPAINT_AUTO_STRIP_UPSCALE_THRESHOLD) {
      return buildWholePlan({
        targetWidth,
        targetHeight,
        originalRectInTarget,
        activeEdges,
        estimatedUpscaleFactor,
        reason: "auto_within_upscale_threshold",
        explicitFeather: options.featherWidth,
      });
    }
  }

  const { minRatio, maxRatio } = resolveRatioBounds(
    options.modelMinRatio,
    options.modelMaxRatio,
  );

  const hasHorizontal = left > 0 || right > 0;
  const hasVertical = top > 0 || bottom > 0;

  const horizontalJobs: OutpaintStripJob[] = [];
  if (left > 0) {
    horizontalJobs.push(
      ...buildHorizontalEdgeJobs({
        edge: "left",
        extWidth: left,
        origW: w,
        origH: h,
        origLeft: left,
        origTop: top,
        targetWidth,
        minRatio,
        maxRatio,
        explicitFeather: options.featherWidth,
      }),
    );
  }
  if (right > 0) {
    horizontalJobs.push(
      ...buildHorizontalEdgeJobs({
        edge: "right",
        extWidth: right,
        origW: w,
        origH: h,
        origLeft: left,
        origTop: top,
        targetWidth,
        minRatio,
        maxRatio,
        explicitFeather: options.featherWidth,
      }),
    );
  }

  const verticalStageIndex: 0 | 1 = hasHorizontal ? 1 : 0;
  const verticalJobs: OutpaintStripJob[] = [];
  if (top > 0) {
    verticalJobs.push(
      ...buildVerticalEdgeJobs({
        edge: "top",
        stageIndex: verticalStageIndex,
        extHeight: top,
        origH: h,
        origTop: top,
        targetWidth,
        targetHeight,
        minRatio,
        maxRatio,
        explicitFeather: options.featherWidth,
      }),
    );
  }
  if (bottom > 0) {
    verticalJobs.push(
      ...buildVerticalEdgeJobs({
        edge: "bottom",
        stageIndex: verticalStageIndex,
        extHeight: bottom,
        origH: h,
        origTop: top,
        targetWidth,
        targetHeight,
        minRatio,
        maxRatio,
        explicitFeather: options.featherWidth,
      }),
    );
  }

  const stages: OutpaintStripJob[][] = [];
  if (horizontalJobs.length > 0) stages.push(horizontalJobs);
  if (verticalJobs.length > 0) stages.push(verticalJobs);

  const totalCalls = stages.reduce((sum, stage) => sum + stage.length, 0);

  // If strip planning collapses to a single full-canvas job, gracefully fall back to `whole`.
  if (totalCalls === 1) {
    const onlyJob = stages[0][0];
    if (
      onlyJob.region.left === 0 &&
      onlyJob.region.top === 0 &&
      onlyJob.region.width === targetWidth &&
      onlyJob.region.height === targetHeight
    ) {
      return buildWholePlan({
        targetWidth,
        targetHeight,
        originalRectInTarget,
        activeEdges,
        estimatedUpscaleFactor,
        reason:
          mode === "auto"
            ? "auto_strip_collapsed_to_whole"
            : "strip_collapsed_to_whole",
        explicitFeather: options.featherWidth,
      });
    }
  }

  const reason =
    mode === "auto"
      ? hasHorizontal && hasVertical
        ? "auto_strip_l_shape_two_stage"
        : "auto_strip_high_upscale"
      : hasHorizontal && hasVertical
        ? "strip_two_stage_serial"
        : "strip_single_stage";

  return {
    effectiveMode: "strip",
    targetWidth,
    targetHeight,
    originalRectInTarget,
    stages,
    totalCalls,
    estimatedUpscaleFactor,
    reason,
  };
}

function parseDiscreteRatioLabel(label: string): number | null {
  const parts = label.split(":");
  if (parts.length !== 2) return null;
  const rw = parseFloat(parts[0]);
  const rh = parseFloat(parts[1]);
  if (!Number.isFinite(rw) || !Number.isFinite(rh) || rw <= 0 || rh <= 0) {
    return null;
  }
  return rw / rh;
}

function resolveSupersetActiveEdges(
  regW: number,
  regH: number,
  validOrigRect: OutpaintRect,
  explicitEdges?: readonly OutpaintEdge[] | null,
): Set<OutpaintEdge> {
  if (explicitEdges && explicitEdges.length > 0) {
    return new Set(explicitEdges);
  }
  const inferred = new Set<OutpaintEdge>();
  if (validOrigRect.left > 0) inferred.add("left");
  if (validOrigRect.right < regW) inferred.add("right");
  if (validOrigRect.top > 0) inferred.add("top");
  if (validOrigRect.bottom < regH) inferred.add("bottom");
  return inferred;
}

function distributeExtraAxisPadding(
  extra: number,
  startActive: boolean,
  endActive: boolean,
): readonly [number, number] {
  if (extra <= 0) return [0, 0];
  if (startActive && !endActive) return [extra, 0];
  if (endActive && !startActive) return [0, extra];
  const first = Math.floor(extra / 2);
  return [first, extra - first];
}

/**
 * Compute the minimal superset bounding rectangle (`sendRect ⊇ region`) whose
 * aspect ratio matches the closest discrete ratio in `supportedRatios` under
 * symmetric logarithmic ratio distance `|ln(candidateRatio / targetRatio)|`.
 *
 * Applies a small outward bleed margin along active expanded edges (default 4%)
 * and biases discrete aspect-ratio padding onto expanded outer edges so inner
 * original-image context is never diluted by artificial border padding.
 */
export function computeSupersetOutpaintRect(
  input: SupersetOutpaintRectInput,
): SupersetOutpaintRectResult {
  const { region, validOrigRect, supportedRatios, activeEdges, outerBleedRatio } =
    input;
  const regW = Math.max(1, Math.round(region.width));
  const regH = Math.max(1, Math.round(region.height));
  const normRegion = makeOutpaintRect(
    region.left,
    region.top,
    region.left + regW,
    region.top + regH,
  );
  const normValid = makeOutpaintRect(
    validOrigRect.left,
    validOrigRect.top,
    validOrigRect.right,
    validOrigRect.bottom,
  );
  const activeSet = resolveSupersetActiveEdges(
    regW,
    regH,
    normValid,
    activeEdges,
  );
  const hasLeft = activeSet.has("left");
  const hasRight = activeSet.has("right");
  const hasTop = activeSet.has("top");
  const hasBottom = activeSet.has("bottom");

  const bleedRatio =
    typeof outerBleedRatio === "number" && Number.isFinite(outerBleedRatio)
      ? clamp(outerBleedRatio, 0, MAX_OUTER_BLEED_RATIO)
      : DEFAULT_OUTER_BLEED_RATIO;
  const bleedLeft = hasLeft ? Math.round(regW * bleedRatio) : 0;
  const bleedRight = hasRight ? Math.round(regW * bleedRatio) : 0;
  const bleedTop = hasTop ? Math.round(regH * bleedRatio) : 0;
  const bleedBottom = hasBottom ? Math.round(regH * bleedRatio) : 0;

  const baseW = regW + bleedLeft + bleedRight;
  const baseH = regH + bleedTop + bleedBottom;
  const targetRatio = baseW / baseH;

  let bestLabel: string | null = null;
  let bestRatio = targetRatio;
  let bestSendW = baseW;
  let bestSendH = baseH;
  let bestLogDist = Infinity;
  let bestExtraArea = Infinity;

  if (supportedRatios && supportedRatios.length > 0) {
    for (const rawLabel of supportedRatios) {
      if (typeof rawLabel !== "string") continue;
      const ratio = parseDiscreteRatioLabel(rawLabel.trim());
      if (ratio === null) continue;

      const logDist = Math.abs(Math.log(ratio / targetRatio));
      let candW: number;
      let candH: number;
      if (ratio >= targetRatio) {
        candH = baseH;
        candW = Math.max(baseW, Math.round(candH * ratio));
      } else {
        candW = baseW;
        candH = Math.max(baseH, Math.round(candW / ratio));
      }
      const extraArea = candW * candH - baseW * baseH;

      const isBetter =
        logDist < bestLogDist - 1e-6 ||
        (Math.abs(logDist - bestLogDist) <= 1e-6 && extraArea < bestExtraArea);
      if (isBetter) {
        bestLabel = rawLabel.trim();
        bestRatio = ratio;
        bestSendW = candW;
        bestSendH = candH;
        bestLogDist = logDist;
        bestExtraArea = extraArea;
      }
    }
  }

  const extraW = bestLabel !== null ? Math.max(0, bestSendW - baseW) : 0;
  const extraH = bestLabel !== null ? Math.max(0, bestSendH - baseH) : 0;
  const [ratioPadLeft, ratioPadRight] = distributeExtraAxisPadding(
    extraW,
    hasLeft,
    hasRight,
  );
  const [ratioPadTop, ratioPadBottom] = distributeExtraAxisPadding(
    extraH,
    hasTop,
    hasBottom,
  );

  const padLeft = bleedLeft + ratioPadLeft;
  const padRight = bleedRight + ratioPadRight;
  const padTop = bleedTop + ratioPadTop;
  const padBottom = bleedBottom + ratioPadBottom;

  const sendRect = makeOutpaintRect(
    normRegion.left - padLeft,
    normRegion.top - padTop,
    normRegion.right + padRight,
    normRegion.bottom + padBottom,
  );
  const validOrigRectInSend = makeOutpaintRect(
    normValid.left + padLeft,
    normValid.top + padTop,
    normValid.right + padLeft,
    normValid.bottom + padTop,
  );

  return {
    sendRect,
    regionOffsetInSend: { x: padLeft, y: padTop },
    validOrigRectInSend,
    apiRatioLabel: bestLabel,
    apiRatio: bestRatio,
    padded: padLeft > 0 || padRight > 0 || padTop > 0 || padBottom > 0,
  };
}
