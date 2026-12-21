import type { RegistrationFrame } from "../registration/types";

export type OutpaintEdge = "top" | "right" | "bottom" | "left";

/** Non-negative integer pixel expansion on each side of the source canvas. */
export interface OutpaintExpansion {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** Nine-grid anchor describing where the original image stays in the expanded canvas. */
export type OutpaintAnchor =
  | "center"
  | "top-left"
  | "top"
  | "top-right"
  | "left"
  | "right"
  | "bottom-left"
  | "bottom"
  | "bottom-right";

export type OutpaintMode = "auto" | "whole" | "strip";

export type OutpaintPresetId =
  | "16:9"
  | "9:16"
  | "4:3"
  | "3:2"
  | "1:1"
  | "1.25x"
  | "1.5x"
  | "2x";

export const OUTPAINT_PRESET_IDS: readonly OutpaintPresetId[] = [
  "16:9",
  "9:16",
  "4:3",
  "3:2",
  "1:1",
  "1.25x",
  "1.5x",
  "2x",
] as const;

export interface OutpaintRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface OutpaintPaddingColor {
  rgb: readonly [number, number, number];
  nameEn: string;
  nameZh: string;
}

export const OUTPAINT_PADDING_RED: OutpaintPaddingColor = {
  rgb: [255, 0, 0],
  nameEn: "bright solid red",
  nameZh: "大红色",
};

export const OUTPAINT_PADDING_YELLOW: OutpaintPaddingColor = {
  rgb: [255, 255, 0],
  nameEn: "bright solid yellow",
  nameZh: "纯黄色",
};

export const OUTPAINT_PADDING_GREEN: OutpaintPaddingColor = {
  rgb: [0, 255, 0],
  nameEn: "bright solid green",
  nameZh: "纯绿色",
};

export const OUTPAINT_PADDING_CYAN: OutpaintPaddingColor = {
  rgb: [0, 255, 255],
  nameEn: "bright solid cyan",
  nameZh: "纯青色",
};

export const OUTPAINT_PADDING_BLUE: OutpaintPaddingColor = {
  rgb: [0, 0, 255],
  nameEn: "bright solid blue",
  nameZh: "纯蓝色",
};

export const OUTPAINT_PADDING_MAGENTA: OutpaintPaddingColor = {
  rgb: [255, 0, 255],
  nameEn: "bright solid magenta",
  nameZh: "纯品红色",
};

/** 6 high-saturation primary/secondary hues used by `chooseLeastPresentVividColor`. */
export const OUTPAINT_VIVID_PADDING_COLORS: readonly OutpaintPaddingColor[] = [
  OUTPAINT_PADDING_RED,
  OUTPAINT_PADDING_YELLOW,
  OUTPAINT_PADDING_GREEN,
  OUTPAINT_PADDING_CYAN,
  OUTPAINT_PADDING_BLUE,
  OUTPAINT_PADDING_MAGENTA,
] as const;

export type OutpaintFillMode = "solid" | "mirror-blur";

export interface SupersetOutpaintRectInput {
  /** Target outpaint region in target-canvas coordinates (`region.width x region.height`). */
  region: OutpaintRect;
  /** Known real-image sub-rectangle in `region`-local coordinates. */
  validOrigRect: OutpaintRect;
  /** Discrete aspect ratios supported by the target model (e.g. `["1:1", "3:2", "16:9"]`). */
  supportedRatios?: readonly string[] | null;
  /**
   * Active expansion edges for this region/strip. When omitted, automatically
   * inferred from which edges of `validOrigRect` sit strictly inside `region`.
   */
  activeEdges?: readonly OutpaintEdge[] | null;
  /**
   * Fractional bleed added outside active expanded edges (defaults to `0.04`,
   * i.e. 4%) so the placed layer naturally extends past canvas edges and absorbs
   * small alignment shifts/scales without exposing blanks. Pass `0` to disable.
   */
  outerBleedRatio?: number;
}

export interface SupersetOutpaintRectResult {
  /**
   * Outer rectangle in target-canvas coordinates (`sendRect ⊇ region`) whose
   * aspect ratio matches `apiRatio` (within integer pixel rounding).
   */
  sendRect: OutpaintRect;
  /** Offset of `region` inside `sendRect`-local coordinates (`x >= 0`, `y >= 0`). */
  regionOffsetInSend: { x: number; y: number };
  /** `validOrigRect` mapped into `sendRect`-local coordinates. */
  validOrigRectInSend: OutpaintRect;
  /** Matched discrete ratio label (e.g. `"4:3"`), or `null` when no discrete ratio applies. */
  apiRatioLabel: string | null;
  /** Numeric `width / height` ratio of `apiRatioLabel` (or `region.width / region.height`). */
  apiRatio: number;
  /** True when `sendRect` extends beyond `region` to match `apiRatio`. */
  padded: boolean;
}

/** Default linear upscale threshold above which `auto` switches 1/2-edge jobs to strip mode. */
export const OUTPAINT_AUTO_STRIP_UPSCALE_THRESHOLD = 1.85;
export const OUTPAINT_DEFAULT_MODEL_MAX_EDGE = 1024;
export const OUTPAINT_DEFAULT_MIN_RATIO = 0.45;
export const OUTPAINT_DEFAULT_MAX_RATIO = 2.25;
export const OUTPAINT_SEGMENT_OVERLAP_RATIO = 0.18;

/** Photoshop action descriptor unit-value shape used in `crop` event bounds. */
export interface PsUnitValue {
  _unit?: string;
  _value?: number;
  unit?: string;
  value?: number;
}

export type PsCropCoordInput = number | PsUnitValue;

export interface PsCropBoundsDescriptor {
  top: PsCropCoordInput;
  left: PsCropCoordInput;
  bottom: PsCropCoordInput;
  right: PsCropCoordInput;
}

export type CropExpansionErrorReason =
  | "rotated_crop_unsupported"
  | "no_expansion"
  | "invalid_input"
  | "unsupported_unit";

export type CropExpansionResult =
  | {
      ok: true;
      expansion: OutpaintExpansion;
      targetWidth: number;
      targetHeight: number;
      /** Position of the kept source image inside the new target canvas. */
      originalRectInTarget: OutpaintRect;
      /** Kept sub-rectangle of the original image before mapping into target space. */
      keptSourceRect: OutpaintRect;
      /** True when at least one side of the crop cut inward into the original image. */
      hasCrop: boolean;
    }
  | {
      ok: false;
      reason: CropExpansionErrorReason;
    };

/** Single generation request within an outpaint execution plan. */
export interface OutpaintStripJob {
  id: string;
  /** Execution stage (0 or 1). Jobs within a stage may run in parallel; stages run serially. */
  stageIndex: 0 | 1;
  /** Exact crop region in target canvas coordinates `[0, targetWidth] × [0, targetHeight]`. */
  region: OutpaintRect;
  /** Known real-image sub-rectangle in `region`-local coordinates. */
  validOrigRect: OutpaintRect;
  /** Expansion directions generated by this request. */
  edges: OutpaintEdge[];
  /** Whether attaching a red-boxed full-canvas context reference is recommended. */
  includeFullCanvasRef: boolean;
  /** Inward feather width (pixels) applied along edges of `validOrigRect` touching expansion. */
  featherWidth: number;
  /** Present when a long edge strip was subdivided into overlapping segments. */
  segmentIndex?: number;
  segmentCount?: number;
  /**
   * Smooth linear feather widths (in `region` pixels) along edges that overlap
   * an earlier sibling segment on the same long edge, eliminating hard seams.
   */
  overlapFeather?: Partial<Record<OutpaintEdge, number>>;
}

export interface OutpaintExecutionPlan {
  effectiveMode: "whole" | "strip";
  targetWidth: number;
  targetHeight: number;
  originalRectInTarget: OutpaintRect;
  stages: OutpaintStripJob[][];
  totalCalls: number;
  estimatedUpscaleFactor: number;
  reason: string;
}

export interface PlanOutpaintExecutionOptions {
  origW: number;
  origH: number;
  expansion: OutpaintExpansion;
  mode?: OutpaintMode;
  modelMaxEdge?: number;
  modelMinRatio?: number;
  modelMaxRatio?: number;
  /** Optional explicit inward feather width override (pixels). */
  featherWidth?: number;
}

export interface ComposeOutpaintInputOptions {
  /** RGBA buffer sized `regionW * regionH * 4` containing known pixels inside `validRectInRegion`. */
  regionRgba: Uint8Array;
  regionW: number;
  regionH: number;
  /** Known real-image area in `region`-local coordinates. */
  validRectInRegion: OutpaintRect;
  /** Solid high-contrast RGB padding color written outside `validRectInRegion` when `fillMode === "solid"`. */
  padRgb?: readonly [number, number, number];
  /** Padding strategy for expansion areas (`"solid"` for cloud edit, `"mirror-blur"` for ComfyUI). */
  fillMode?: OutpaintFillMode;
}

export interface ComposedOutpaintInput {
  width: number;
  height: number;
  /** RGBA buffer ready for generation (solid vivid padding or mirror-blurred extension). */
  rgba: Uint8Array;
  /** ComfyUI outpaint mask: 255 in expansion (+ 2px inward seam margin), 0 inside source core. */
  comfyMask: Uint8Array;
  /** Registration/photometric valid mask: 255 inside source core (3px inset from expansion), 0 outside. */
  validMask: Uint8Array;
  /** `RegistrationFrame`-compatible view backed by `rgba` and `validMask`. */
  registrationFrame: RegistrationFrame;
}

export interface InwardFeatheredMaskOptions {
  width: number;
  height: number;
  validRect: OutpaintRect;
  /** Inward feather width in pixels; defaults to `clamp(round(min(validW, validH) * 0.025), 8, 48)`. */
  featherPx?: number;
  /**
   * Optional per-edge smooth linear feather widths (pixels) along outer edges
   * that overlap a previously placed sibling segment, preventing hard seams.
   */
  overlapEdges?: Partial<Record<OutpaintEdge, number>>;
}

export interface BuildOutpaintPromptOptions {
  userPrompt?: string;
  /** Padding color used when `fillMode === "solid"` (defaults to `OUTPAINT_PADDING_GREEN`). */
  padColor?: OutpaintPaddingColor;
  /** Input padding strategy used for the expansion region (default `"solid"`). */
  fillMode?: OutpaintFillMode;
  edges: readonly OutpaintEdge[];
  isStrip?: boolean;
  language?: "zh" | "en";
}
