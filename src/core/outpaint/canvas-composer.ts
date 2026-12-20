import { computeDefaultFeatherWidth } from "./planner";
import {
  OUTPAINT_PADDING_GREEN,
  OUTPAINT_PADDING_MAGENTA,
  type BuildOutpaintPromptOptions,
  type ComposedOutpaintInput,
  type ComposeOutpaintInputOptions,
  type InwardFeatheredMaskOptions,
  type OutpaintEdge,
  type OutpaintPaddingColor,
} from "./types";

const EDGE_SCAN_BAND_PX = 4;
const GREEN_FRACTION_THRESHOLD = 0.12;
const COMFY_MASK_INWARD_SEAM_PX = 2;
const REGISTRATION_MASK_INWARD_GUARD_PX = 3;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function isNeonGreenPixel(r: number, g: number, b: number): boolean {
  return g > 150 && g - r > 50 && g - b > 50;
}

/**
 * Scan 4px bands along all four edges of the source RGBA buffer and pick a
 * high-contrast padding color that won't collide with existing border hues:
 * bright solid green by default, switching to bright solid magenta when >= 12%
 * of sampled edge pixels are already bright green.
 */
export function chooseAdaptivePaddingColor(
  rgba: Uint8Array,
  width: number,
  height: number,
): OutpaintPaddingColor {
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (w <= 0 || h <= 0 || rgba.byteLength < w * h * 4) {
    return OUTPAINT_PADDING_GREEN;
  }

  const topEnd = Math.min(EDGE_SCAN_BAND_PX, h);
  const bottomStart = Math.max(topEnd, h - EDGE_SCAN_BAND_PX);
  const leftEnd = Math.min(EDGE_SCAN_BAND_PX, w);
  const rightStart = Math.max(leftEnd, w - EDGE_SCAN_BAND_PX);

  let sampled = 0;
  let greenCount = 0;

  const inspectPixel = (x: number, y: number) => {
    const off = (y * w + x) * 4;
    if (rgba[off + 3] === 0) return;
    sampled += 1;
    if (isNeonGreenPixel(rgba[off], rgba[off + 1], rgba[off + 2])) {
      greenCount += 1;
    }
  };

  // Top edge band (full width)
  for (let y = 0; y < topEnd; y += 1) {
    for (let x = 0; x < w; x += 1) {
      inspectPixel(x, y);
    }
  }
  // Bottom edge band (full width, non-overlapping with top band)
  for (let y = bottomStart; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      inspectPixel(x, y);
    }
  }
  // Left & right edge bands on interior rows (no corner double-counting)
  for (let y = topEnd; y < bottomStart; y += 1) {
    for (let x = 0; x < leftEnd; x += 1) {
      inspectPixel(x, y);
    }
    for (let x = rightStart; x < w; x += 1) {
      inspectPixel(x, y);
    }
  }

  if (sampled === 0) {
    return OUTPAINT_PADDING_GREEN;
  }
  return greenCount / sampled < GREEN_FRACTION_THRESHOLD
    ? OUTPAINT_PADDING_GREEN
    : OUTPAINT_PADDING_MAGENTA;
}

function fillRgbaRect(
  rgba: Uint8Array,
  width: number,
  left: number,
  top: number,
  right: number,
  bottom: number,
  padRgb: readonly [number, number, number],
): void {
  if (right <= left || bottom <= top) return;
  const [r, g, b] = padRgb;
  for (let y = top; y < bottom; y += 1) {
    let off = (y * width + left) * 4;
    for (let x = left; x < right; x += 1) {
      rgba[off] = r;
      rgba[off + 1] = g;
      rgba[off + 2] = b;
      rgba[off + 3] = 255;
      off += 4;
    }
  }
}

function fillMaskRect(
  mask: Uint8Array,
  width: number,
  left: number,
  top: number,
  right: number,
  bottom: number,
  value: number,
): void {
  if (right <= left || bottom <= top) return;
  for (let y = top; y < bottom; y += 1) {
    const rowStart = y * width + left;
    mask.fill(value, rowStart, rowStart + (right - left));
  }
}

/**
 * Build the model-ready RGBA canvas (opaque high-contrast padding outside
 * `validRectInRegion`), the ComfyUI outpaint mask (255 in expansion + 2px
 * inward seam margin, 0 in source core), and the registration/photometric
 * `validMask` (255 in source core inset 3px from expansion, 0 outside).
 */
export function composeOutpaintInputCanvas(
  options: ComposeOutpaintInputOptions,
): ComposedOutpaintInput {
  const width = Math.max(0, Math.floor(options.regionW));
  const height = Math.max(0, Math.floor(options.regionH));
  const pixelCount = width * height;
  const byteLength = pixelCount * 4;

  const rgba = new Uint8Array(byteLength);
  if (byteLength > 0 && options.regionRgba.byteLength > 0) {
    const copyLen = Math.min(byteLength, options.regionRgba.byteLength);
    rgba.set(options.regionRgba.subarray(0, copyLen), 0);
  }

  const comfyMask = new Uint8Array(pixelCount);
  const validMask = new Uint8Array(pixelCount);

  if (width === 0 || height === 0) {
    return {
      width,
      height,
      rgba,
      comfyMask,
      validMask,
      registrationFrame: {
        width,
        height,
        data: rgba,
        components: 4,
        validMask,
      },
    };
  }

  const vL = clampInt(options.validRectInRegion.left, 0, width);
  const vT = clampInt(options.validRectInRegion.top, 0, height);
  const vR = clampInt(options.validRectInRegion.right, vL, width);
  const vB = clampInt(options.validRectInRegion.bottom, vT, height);

  // Fill the four strips outside validRectInRegion with opaque padding color.
  fillRgbaRect(rgba, width, 0, 0, width, vT, options.padRgb);
  fillRgbaRect(rgba, width, 0, vB, width, height, options.padRgb);
  fillRgbaRect(rgba, width, 0, vT, vL, vB, options.padRgb);
  fillRgbaRect(rgba, width, vR, vT, width, vB, options.padRgb);

  const hasLeftExt = vL > 0;
  const hasTopExt = vT > 0;
  const hasRightExt = vR < width;
  const hasBottomExt = vB < height;

  // ComfyUI mask: 255 everywhere except source core inset 2px along expanded edges.
  comfyMask.fill(255);
  const comfyCoreL = hasLeftExt ? vL + COMFY_MASK_INWARD_SEAM_PX : vL;
  const comfyCoreT = hasTopExt ? vT + COMFY_MASK_INWARD_SEAM_PX : vT;
  const comfyCoreR = hasRightExt ? vR - COMFY_MASK_INWARD_SEAM_PX : vR;
  const comfyCoreB = hasBottomExt ? vB - COMFY_MASK_INWARD_SEAM_PX : vB;
  if (comfyCoreR > comfyCoreL && comfyCoreB > comfyCoreT) {
    fillMaskRect(
      comfyMask,
      width,
      comfyCoreL,
      comfyCoreT,
      comfyCoreR,
      comfyCoreB,
      0,
    );
  }

  // Registration validMask: 255 inside source core inset 3px along expanded edges, 0 outside.
  const regCoreL = hasLeftExt ? vL + REGISTRATION_MASK_INWARD_GUARD_PX : vL;
  const regCoreT = hasTopExt ? vT + REGISTRATION_MASK_INWARD_GUARD_PX : vT;
  const regCoreR = hasRightExt ? vR - REGISTRATION_MASK_INWARD_GUARD_PX : vR;
  const regCoreB = hasBottomExt ? vB - REGISTRATION_MASK_INWARD_GUARD_PX : vB;
  if (regCoreR > regCoreL && regCoreB > regCoreT) {
    fillMaskRect(
      validMask,
      width,
      regCoreL,
      regCoreT,
      regCoreR,
      regCoreB,
      255,
    );
  }

  return {
    width,
    height,
    rgba,
    comfyMask,
    validMask,
    registrationFrame: {
      width,
      height,
      data: rgba,
      components: 4,
      validMask,
    },
  };
}

/**
 * Build a lossless single-channel layer mask (`Uint8Array(width * height)`):
 * - Expansion area outside `validRect`: strictly `255` (never semi-transparent).
 * - Inward band of `featherPx` inside `validRect`, ONLY along edges that actually
 *   touch an expansion area: smooth raised-cosine falloff `round(255 * 0.5 * (1 + cos(PI * d / featherPx)))`.
 * - Core interior of `validRect` (and any unexpanded edges flush with the canvas border): strictly `0`.
 */
export function buildInwardFeatheredOutpaintMask(
  options: InwardFeatheredMaskOptions,
): Uint8Array {
  const width = Math.max(0, Math.floor(options.width));
  const height = Math.max(0, Math.floor(options.height));
  const mask = new Uint8Array(width * height);
  if (width === 0 || height === 0) {
    return mask;
  }

  const vL = clampInt(options.validRect.left, 0, width);
  const vT = clampInt(options.validRect.top, 0, height);
  const vR = clampInt(options.validRect.right, vL, width);
  const vB = clampInt(options.validRect.bottom, vT, height);
  const validW = vR - vL;
  const validH = vB - vT;

  if (validW <= 0 || validH <= 0) {
    mask.fill(255);
    return mask;
  }

  const hasLeftExt = vL > 0;
  const hasTopExt = vT > 0;
  const hasRightExt = vR < width;
  const hasBottomExt = vB < height;

  if (!hasLeftExt && !hasTopExt && !hasRightExt && !hasBottomExt) {
    return mask;
  }

  // 1. Expansion areas outside validRect are always solid 255.
  fillMaskRect(mask, width, 0, 0, width, vT, 255);
  fillMaskRect(mask, width, 0, vB, width, height, 255);
  fillMaskRect(mask, width, 0, vT, vL, vB, 255);
  fillMaskRect(mask, width, vR, vT, width, vB, 255);

  const feather =
    typeof options.featherPx === "number" && Number.isFinite(options.featherPx)
      ? Math.max(0, Math.round(options.featherPx))
      : computeDefaultFeatherWidth(validW, validH);

  if (feather === 0) {
    return mask;
  }

  // Precompute raised-cosine falloff LUT for integer distances d in [0, feather - 1].
  const lut = new Uint8Array(feather);
  for (let d = 0; d < feather; d += 1) {
    lut[d] = Math.round(255 * 0.5 * (1 + Math.cos((Math.PI * d) / feather)));
  }

  const coreL = hasLeftExt ? Math.min(vR, vL + feather) : vL;
  const coreR = hasRightExt ? Math.max(vL, vR - feather) : vR;
  const coreT = hasTopExt ? Math.min(vB, vT + feather) : vT;
  const coreB = hasBottomExt ? Math.max(vT, vB - feather) : vB;
  const hasInteriorCoreX = coreL < coreR;

  const paintFeatherPixel = (x: number, rowOffset: number, dy: number) => {
    let d = dy;
    if (hasLeftExt) {
      const dl = x - vL;
      if (dl < d) d = dl;
    }
    if (hasRightExt) {
      const dr = vR - 1 - x;
      if (dr < d) d = dr;
    }
    if (d < feather) {
      mask[rowOffset + x] = lut[d];
    }
  };

  for (let y = vT; y < vB; y += 1) {
    let dy = feather;
    if (hasTopExt) {
      const dt = y - vT;
      if (dt < dy) dy = dt;
    }
    if (hasBottomExt) {
      const db = vB - 1 - y;
      if (db < dy) dy = db;
    }

    const rowOffset = y * width;
    if (y < coreT || y >= coreB || !hasInteriorCoreX) {
      for (let x = vL; x < vR; x += 1) {
        paintFeatherPixel(x, rowOffset, dy);
      }
    } else {
      for (let x = vL; x < coreL; x += 1) {
        paintFeatherPixel(x, rowOffset, dy);
      }
      for (let x = coreR; x < vR; x += 1) {
        paintFeatherPixel(x, rowOffset, dy);
      }
    }
  }

  return mask;
}

const EDGE_LABEL_EN: Readonly<Record<OutpaintEdge, string>> = {
  top: "top",
  right: "right",
  bottom: "bottom",
  left: "left",
};

const EDGE_LABEL_ZH: Readonly<Record<OutpaintEdge, string>> = {
  top: "上方",
  right: "右侧",
  bottom: "下方",
  left: "左侧",
};

function formatEdges(edges: readonly OutpaintEdge[], lang: "zh" | "en"): string {
  const unique = Array.from(new Set(edges));
  if (unique.length === 0 || unique.length === 4) {
    return lang === "zh" ? "四周" : "all four sides";
  }
  if (lang === "zh") {
    return unique.map((e) => EDGE_LABEL_ZH[e]).join("、");
  }
  const names = unique.map((e) => EDGE_LABEL_EN[e]);
  if (names.length === 1) return `the ${names[0]} side`;
  if (names.length === 2) return `the ${names[0]} and ${names[1]} sides`;
  return `the ${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]} sides`;
}

/**
 * Build a clear, high-compliance outpainting instruction that eliminates the
 * high-contrast padding strip while preserving existing image content intact.
 */
export function buildOutpaintPrompt(options: BuildOutpaintPromptOptions): string {
  const trimmedUser = (options.userPrompt ?? "").trim();
  const lang: "zh" | "en" =
    options.language ?? (CJK_RE.test(trimmedUser) ? "zh" : "en");
  const edgeText = formatEdges(options.edges, lang);

  if (lang === "zh") {
    const parts: string[] = [
      `请对画面${edgeText}的${options.padColor.nameZh}占位填充区域进行自然无缝扩图延展，并彻底消除所有${options.padColor.nameZh}边框与色边残留。`,
      "严格保持非占位色区域内已有画面的主体、构图、比例、细节纹理与色彩光影完全不变，仅向外平滑延续场景环境、透视、材质与景深。",
    ];
    if (options.isStrip) {
      parts.push(
        "当前输入为整幅画面的局部边缘切片，请严格保持原有局部取景与缩放比例，切勿缩小视野、重新构图或生成独立画框。",
      );
    }
    if (trimmedUser) {
      parts.push(`延展区域补充内容：${trimmedUser}`);
    }
    return parts.join("\n");
  }

  const parts: string[] = [
    `Seamlessly outpaint and extend the image into the ${options.padColor.nameEn} padded region along ${edgeText}, completely replacing every ${options.padColor.nameEn} border pixel with natural scene continuation and leaving zero colored fringe or frame artifacts.`,
    "Strictly preserve the existing non-padded image content unchanged in composition, subject identity, proportions, fine details, lighting, and color grading; only continue the surrounding environment, perspective, textures, and depth of field smoothly outward.",
  ];
  if (options.isStrip) {
    parts.push(
      "This input is a local edge crop of a larger canvas; keep the exact local framing and scale without zooming out, recropping, or adding borders.",
    );
  }
  if (trimmedUser) {
    parts.push(`Extended area guidance: ${trimmedUser}`);
  }
  return parts.join("\n");
}
