import { computeDefaultFeatherWidth } from "./planner";
import {
  OUTPAINT_PADDING_BLUE,
  OUTPAINT_PADDING_CYAN,
  OUTPAINT_PADDING_GREEN,
  OUTPAINT_PADDING_MAGENTA,
  OUTPAINT_PADDING_RED,
  OUTPAINT_PADDING_YELLOW,
  type BuildOutpaintPromptOptions,
  type ComposedOutpaintInput,
  type ComposeOutpaintInputOptions,
  type InwardFeatheredMaskOptions,
  type OutpaintEdge,
  type OutpaintPaddingColor,
  type OutpaintRect,
} from "./types";

const EDGE_SCAN_BAND_PX = 4;
const VIVID_EDGE_WEIGHT_BAND_PX = 12;
const VIVID_EDGE_WEIGHT_MULTIPLIER = 3;
const GREEN_FRACTION_THRESHOLD = 0.12;
const COMFY_MASK_INWARD_SEAM_PX = 2;
const REGISTRATION_MASK_INWARD_GUARD_PX = 3;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

/** Indexed by 60-degree HSV hue sector: 0=red, 1=yellow, 2=green, 3=cyan, 4=blue, 5=magenta. */
const VIVID_SECTOR_COLORS: readonly OutpaintPaddingColor[] = [
  OUTPAINT_PADDING_RED,
  OUTPAINT_PADDING_YELLOW,
  OUTPAINT_PADDING_GREEN,
  OUTPAINT_PADDING_CYAN,
  OUTPAINT_PADDING_BLUE,
  OUTPAINT_PADDING_MAGENTA,
] as const;

/** Tie-break priority prefers hues rarest in natural photography and clearest for edit models. */
const VIVID_TIEBREAK_SECTORS: readonly number[] = [5, 0, 3, 2, 4, 1] as const;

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

/**
 * Strategy A (Cloud Edit): Downsample `validRect` and tally HSV hue presence
 * across 6 primary/secondary 60-degree sectors (including mid/low-value
 * chromatic pixels such as dark grass), giving 3x weight to the 12px band
 * adjacent to expanded edges, then pick the least-present vivid solid color.
 */
export function chooseLeastPresentVividColor(
  rgba: Uint8Array,
  width: number,
  height: number,
  validRect?: OutpaintRect,
): OutpaintPaddingColor {
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (w <= 0 || h <= 0 || rgba.byteLength < w * h * 4) {
    return OUTPAINT_PADDING_MAGENTA;
  }

  const vL = validRect ? clampInt(validRect.left, 0, w) : 0;
  const vT = validRect ? clampInt(validRect.top, 0, h) : 0;
  const vR = validRect ? clampInt(validRect.right, vL, w) : w;
  const vB = validRect ? clampInt(validRect.bottom, vT, h) : h;
  const validW = vR - vL;
  const validH = vB - vT;
  if (validW <= 0 || validH <= 0) {
    return OUTPAINT_PADDING_MAGENTA;
  }

  const hasLeftExt = vL > 0;
  const hasTopExt = vT > 0;
  const hasRightExt = vR < w;
  const hasBottomExt = vB < h;
  const weightAllBorders =
    !hasLeftExt && !hasTopExt && !hasRightExt && !hasBottomExt;

  const weightLeft = weightAllBorders || hasLeftExt;
  const weightTop = weightAllBorders || hasTopExt;
  const weightRight = weightAllBorders || hasRightExt;
  const weightBottom = weightAllBorders || hasBottomExt;

  const step = Math.max(1, Math.min(6, Math.floor(Math.max(validW, validH) / 160)));
  const sectorWeights = new Float64Array(6);

  for (let y = vT; y < vB; y += step) {
    const nearTop = weightTop && y - vT < VIVID_EDGE_WEIGHT_BAND_PX;
    const nearBottom = weightBottom && vB - 1 - y < VIVID_EDGE_WEIGHT_BAND_PX;
    const rowOff = y * w;

    for (let x = vL; x < vR; x += step) {
      const off = (rowOff + x) * 4;
      if (rgba[off + 3] < 16) continue;

      const r = rgba[off];
      const g = rgba[off + 1];
      const b = rgba[off + 2];
      const max = r > g ? (r > b ? r : b) : g > b ? g : b;
      if (max < 24) continue;
      const min = r < g ? (r < b ? r : b) : g < b ? g : b;
      const delta = max - min;
      if (delta < 16 || delta / max < 0.15) continue;

      let hue: number;
      if (max === r) {
        hue = 60 * (((g - b) / delta + 6) % 6);
      } else if (max === g) {
        hue = 60 * ((b - r) / delta + 2);
      } else {
        hue = 60 * ((r - g) / delta + 4);
      }
      const sector = Math.floor(((hue + 30) % 360) / 60) % 6;

      const nearEdge =
        nearTop ||
        nearBottom ||
        (weightLeft && x - vL < VIVID_EDGE_WEIGHT_BAND_PX) ||
        (weightRight && vR - 1 - x < VIVID_EDGE_WEIGHT_BAND_PX);
      sectorWeights[sector] += nearEdge ? VIVID_EDGE_WEIGHT_MULTIPLIER : 1;
    }
  }

  let bestSector = VIVID_TIEBREAK_SECTORS[0];
  let bestWeight = sectorWeights[bestSector];
  for (let i = 1; i < VIVID_TIEBREAK_SECTORS.length; i += 1) {
    const candidate = VIVID_TIEBREAK_SECTORS[i];
    if (sectorWeights[candidate] < bestWeight) {
      bestWeight = sectorWeights[candidate];
      bestSector = candidate;
    }
  }

  return VIVID_SECTOR_COLORS[bestSector];
}

function mirrorIndex(coord: number, start: number, len: number): number {
  if (len <= 1) return start;
  let rel = coord - start;
  const period = 2 * (len - 1);
  rel = ((rel % period) + period) % period;
  if (rel >= len) {
    rel = period - rel;
  }
  return start + rel;
}

function hash2dNormalized(x: number, y: number): number {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

function boxBlurHorizontalRgb(
  src: Float32Array,
  dst: Float32Array,
  width: number,
  height: number,
  radius: number,
): void {
  const windowSize = radius * 2 + 1;
  const invWindow = 1 / windowSize;
  const maxX = width - 1;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    const firstOff = row * 3;
    let sumR = src[firstOff] * (radius + 1);
    let sumG = src[firstOff + 1] * (radius + 1);
    let sumB = src[firstOff + 2] * (radius + 1);
    for (let dx = 1; dx <= radius; dx += 1) {
      const ix = dx < maxX ? dx : maxX;
      const off = (row + ix) * 3;
      sumR += src[off];
      sumG += src[off + 1];
      sumB += src[off + 2];
    }

    for (let x = 0; x < width; x += 1) {
      const outOff = (row + x) * 3;
      dst[outOff] = sumR * invWindow;
      dst[outOff + 1] = sumG * invWindow;
      dst[outOff + 2] = sumB * invWindow;

      const removeX = x - radius > 0 ? x - radius : 0;
      const addX = x + radius + 1 < maxX ? x + radius + 1 : maxX;
      const remOff = (row + removeX) * 3;
      const addOff = (row + addX) * 3;
      sumR += src[addOff] - src[remOff];
      sumG += src[addOff + 1] - src[remOff + 1];
      sumB += src[addOff + 2] - src[remOff + 2];
    }
  }
}

function boxBlurVerticalRgb(
  src: Float32Array,
  dst: Float32Array,
  width: number,
  height: number,
  radius: number,
): void {
  const windowSize = radius * 2 + 1;
  const invWindow = 1 / windowSize;
  const maxY = height - 1;
  for (let x = 0; x < width; x += 1) {
    const firstOff = x * 3;
    let sumR = src[firstOff] * (radius + 1);
    let sumG = src[firstOff + 1] * (radius + 1);
    let sumB = src[firstOff + 2] * (radius + 1);
    for (let dy = 1; dy <= radius; dy += 1) {
      const iy = dy < maxY ? dy : maxY;
      const off = (iy * width + x) * 3;
      sumR += src[off];
      sumG += src[off + 1];
      sumB += src[off + 2];
    }

    for (let y = 0; y < height; y += 1) {
      const outOff = (y * width + x) * 3;
      dst[outOff] = sumR * invWindow;
      dst[outOff + 1] = sumG * invWindow;
      dst[outOff + 2] = sumB * invWindow;

      const removeY = y - radius > 0 ? y - radius : 0;
      const addY = y + radius + 1 < maxY ? y + radius + 1 : maxY;
      const remOff = (removeY * width + x) * 3;
      const addOff = (addY * width + x) * 3;
      sumR += src[addOff] - src[remOff];
      sumG += src[addOff + 1] - src[remOff + 1];
      sumB += src[addOff + 2] - src[remOff + 2];
    }
  }
}

/**
 * Strategy B (Local ComfyUI): Fill pixels outside `validRect` using mirrored
 * edge reflection + 3-pass separable large-radius Gaussian blur + subtle
 * low-frequency texture jitter (`±4`) so VAE encoding receives natural
 * local luminance/chroma without vivid color bleed. Core pixels inside
 * `validRect` are preserved bit-for-bit unchanged.
 */
export function fillOutpaintRegionMirrorBlur(
  rgba: Uint8Array,
  width: number,
  height: number,
  validRect: OutpaintRect,
): Uint8Array {
  const w = Math.max(0, Math.floor(width));
  const h = Math.max(0, Math.floor(height));
  const byteLength = w * h * 4;
  const out = new Uint8Array(byteLength);
  if (byteLength === 0) return out;
  if (rgba.byteLength > 0) {
    out.set(rgba.subarray(0, Math.min(byteLength, rgba.byteLength)), 0);
  }

  const vL = clampInt(validRect.left, 0, w);
  const vT = clampInt(validRect.top, 0, h);
  const vR = clampInt(validRect.right, vL, w);
  const vB = clampInt(validRect.bottom, vT, h);
  const validW = vR - vL;
  const validH = vB - vT;
  if (
    validW <= 0 ||
    validH <= 0 ||
    (vL === 0 && vT === 0 && vR === w && vB === h)
  ) {
    return out;
  }

  const nativeBlur = (
    globalThis as {
      __NATIVE__?: {
        outpaintMirrorBlur?: (
          buf: Uint8Array,
          width: number,
          height: number,
          l: number,
          t: number,
          r: number,
          b: number,
        ) => Uint8Array | null;
      };
    }
  ).__NATIVE__?.outpaintMirrorBlur;
  if (typeof nativeBlur === "function") {
    const fast = nativeBlur(out, w, h, vL, vT, vR, vB);
    if (fast && fast.byteLength === byteLength) {
      return fast;
    }
  }

  // 1. Build mirror-reflected full RGB canvas from validRect pixels.
  const bufA = new Float32Array(w * h * 3);
  const bufB = new Float32Array(w * h * 3);
  const srcXMap = new Int32Array(w);
  for (let x = 0; x < w; x += 1) {
    srcXMap[x] = x >= vL && x < vR ? x : mirrorIndex(x, vL, validW);
  }
  for (let y = 0; y < h; y += 1) {
    const sy = y >= vT && y < vB ? y : mirrorIndex(y, vT, validH);
    const srcRow = sy * w;
    const dstRow = y * w;
    for (let x = 0; x < w; x += 1) {
      const sOff = (srcRow + srcXMap[x]) * 4;
      const dOff = (dstRow + x) * 3;
      bufA[dOff] = out[sOff];
      bufA[dOff + 1] = out[sOff + 1];
      bufA[dOff + 2] = out[sOff + 2];
    }
  }

  // 2. Separable 3-pass box blur approximating Gaussian with radius in [14, 36].
  const targetRadius = clampInt(Math.round(Math.max(w, h) * 0.025), 14, 36);
  const boxRadius = Math.max(1, Math.round(targetRadius * 0.58));
  for (let pass = 0; pass < 3; pass += 1) {
    boxBlurHorizontalRgb(bufA, bufB, w, h, boxRadius);
    boxBlurVerticalRgb(bufB, bufA, w, h, boxRadius);
  }

  // 3. Write blurred + subtle low-frequency jitter ONLY outside validRect.
  for (let y = 0; y < h; y += 1) {
    const inValidY = y >= vT && y < vB;
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      if (inValidY && x >= vL && x < vR) continue;
      const sOff = (row + x) * 3;
      const dOff = (row + x) * 4;
      const coarse = hash2dNormalized(x >> 2, y >> 2);
      const fine = hash2dNormalized(x, y);
      const jitter = Math.round(((coarse * 0.7 + fine * 0.3) * 2 - 1) * 4);
      out[dOff] = clampInt(bufA[sOff] + jitter, 0, 255);
      out[dOff + 1] = clampInt(bufA[sOff + 1] + jitter, 0, 255);
      out[dOff + 2] = clampInt(bufA[sOff + 2] + jitter, 0, 255);
      out[dOff + 3] = 255;
    }
  }

  return out;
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

  let finalRgba: Uint8Array = rgba;
  if (options.fillMode === "mirror-blur") {
    finalRgba = fillOutpaintRegionMirrorBlur(
      rgba,
      width,
      height,
      options.validRectInRegion,
    );
  } else {
    const padRgb = options.padRgb ?? OUTPAINT_PADDING_GREEN.rgb;
    // Fill the four strips outside validRectInRegion with opaque padding color.
    fillRgbaRect(rgba, width, 0, 0, width, vT, padRgb);
    fillRgbaRect(rgba, width, 0, vB, width, height, padRgb);
    fillRgbaRect(rgba, width, 0, vT, vL, vB, padRgb);
    fillRgbaRect(rgba, width, vR, vT, width, vB, padRgb);
  }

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
    rgba: finalRgba,
    comfyMask,
    validMask,
    registrationFrame: {
      width,
      height,
      data: finalRgba,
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

  const applyOverlapFeathers = () => {
    const overlap = options.overlapEdges;
    if (!overlap) return;
    const topW =
      typeof overlap.top === "number" && Number.isFinite(overlap.top)
        ? Math.max(0, Math.min(height, Math.round(overlap.top)))
        : 0;
    const bottomW =
      typeof overlap.bottom === "number" && Number.isFinite(overlap.bottom)
        ? Math.max(0, Math.min(height, Math.round(overlap.bottom)))
        : 0;
    const leftW =
      typeof overlap.left === "number" && Number.isFinite(overlap.left)
        ? Math.max(0, Math.min(width, Math.round(overlap.left)))
        : 0;
    const rightW =
      typeof overlap.right === "number" && Number.isFinite(overlap.right)
        ? Math.max(0, Math.min(width, Math.round(overlap.right)))
        : 0;
    if (topW <= 0 && bottomW <= 0 && leftW <= 0 && rightW <= 0) return;

    const cosineRamp = (dist: number, span: number) =>
      0.5 * (1 - Math.cos((Math.PI * dist) / span));

    for (let y = 0; y < height; y += 1) {
      let fy = 1;
      if (topW > 0 && y < topW) {
        fy = Math.min(fy, cosineRamp(y, topW));
      }
      if (bottomW > 0 && height - 1 - y < bottomW) {
        fy = Math.min(fy, cosineRamp(height - 1 - y, bottomW));
      }
      const rowOffset = y * width;
      if (fy < 1) {
        for (let x = 0; x < width; x += 1) {
          const val = mask[rowOffset + x];
          if (val === 0) continue;
          let f = fy;
          if (leftW > 0 && x < leftW) f = Math.min(f, cosineRamp(x, leftW));
          if (rightW > 0 && width - 1 - x < rightW) {
            f = Math.min(f, cosineRamp(width - 1 - x, rightW));
          }
          mask[rowOffset + x] = Math.round(val * f);
        }
      } else if (leftW > 0 || rightW > 0) {
        for (let x = 0; x < leftW; x += 1) {
          const val = mask[rowOffset + x];
          if (val === 0) continue;
          let f = cosineRamp(x, leftW);
          if (rightW > 0 && width - 1 - x < rightW) {
            f = Math.min(f, cosineRamp(width - 1 - x, rightW));
          }
          mask[rowOffset + x] = Math.round(val * f);
        }
        const rightStart = Math.max(leftW, width - rightW);
        for (let x = rightStart; x < width; x += 1) {
          const val = mask[rowOffset + x];
          if (val === 0) continue;
          const f = cosineRamp(width - 1 - x, rightW);
          mask[rowOffset + x] = Math.round(val * f);
        }
      }
    }
  };

  if (validW <= 0 || validH <= 0) {
    mask.fill(255);
    applyOverlapFeathers();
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
    applyOverlapFeathers();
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

  applyOverlapFeathers();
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
 * Build a clear, high-compliance outpainting instruction tailored to either
 * Strategy A (cloud vivid solid padding removal with strict anti-shrink /
 * zero-border constraints) or Strategy B (ComfyUI mirror-blur natural
 * continuation without solid color artifacts).
 */
export function buildOutpaintPrompt(options: BuildOutpaintPromptOptions): string {
  const trimmedUser = (options.userPrompt ?? "").trim();
  const lang: "zh" | "en" =
    options.language ?? (CJK_RE.test(trimmedUser) ? "zh" : "en");
  const edgeText = formatEdges(options.edges, lang);
  const fillMode = options.fillMode ?? "solid";

  if (fillMode === "mirror-blur") {
    if (lang === "zh") {
      const parts: string[] = [
        `请对画面${edgeText}的模糊镜像外延过渡区域进行自然无缝扩图重绘，彻底去除模糊、拖影与镜像重复痕迹，替换为清晰锐利、连贯自然的真实场景延展，并画满整幅画布。`,
        "严格保持清晰原图核心区域的主体、位置、比例、构图、细节纹理与色彩光影 100% 不变，绝不缩小原图或保留任何边框留白，仅向外平滑延续场景环境、透视、材质与景深。",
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
      `Seamlessly outpaint and regenerate the blurred mirrored outer extension along ${edgeText}, completely replacing all blur, smearing, and mirrored repetition with crisp, natural, coherent scene continuation that fills 100% of the canvas.`,
      "Strictly preserve the sharp original core image 100% unchanged in position, scale, proportions, composition, subject identity, fine details, lighting, and color grading; never shrink the original image or leave any border or margin, only continue the surrounding environment, perspective, textures, and depth of field smoothly outward.",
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

  const padColor = options.padColor ?? OUTPAINT_PADDING_GREEN;

  if (lang === "zh") {
    const parts: string[] = [
      `请对画面${edgeText}的${padColor.nameZh}占位填充区域进行自然无缝扩图延展，彻底移除所有${padColor.nameZh}边框、色块与色边残留，使自然画面完全画满整幅画布。`,
      "严格保持原图在画布中的位置、大小、比例、构图、主体细节纹理与色彩光影 100% 不变，绝不缩小原图成画中画，绝不保留任何边框、留白或纯色背景，仅向外平滑延续场景环境、透视、材质与景深。",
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
    `Seamlessly outpaint and extend the image into the ${padColor.nameEn} padded region along ${edgeText}, completely replacing every ${padColor.nameEn} border pixel so the natural scene fills 100% of the entire canvas with zero colored fringe, white margin, or solid background artifacts.`,
    "Strictly keep the original non-padded image content 100% unchanged in exact position, scale, proportions, composition, subject identity, fine details, lighting, and color grading; never shrink the original image into a picture-in-picture frame and never leave any border, margin, or solid background, only continue the surrounding environment, perspective, textures, and depth of field smoothly outward.",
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
