/**
 * Zero-dependency (reuses `fflate`) pure-TypeScript PNG decoder for standard
 * non-interlaced PNGs (color types 0, 2, 3, 4, 6; 1/2/4/8/16-bit) with
 * area-weighted premultiplied-alpha box downscaling.
 *
 * Returns `null` on interlaced, malformed, or unsupported PNGs so callers can
 * safely fall back to WebView `createImageBitmap` or Photoshop `getPixels`.
 */

import { Unzlib } from "fflate";

const MAX_PNG_DECODE_PIXELS = 64_000_000;
const MAX_PNG_INFLATE_BYTES = 128 * 1024 * 1024;
const MAX_PNG_IDAT_BYTES = MAX_PNG_INFLATE_BYTES + 1024 * 1024;
const PNG_UNZLIB_SLICE_BYTES = 16 * 1024;

export interface DecodedRgbaImage {
  width: number;
  height: number;
  /** Chunky 8-bit RGBA (`width * height * 4` bytes). */
  rgba: Uint8Array;
  /** Native decoded width before any optional `maxEdge` downscaling. */
  sourceWidth?: number;
  /** Native decoded height before any optional `maxEdge` downscaling. */
  sourceHeight?: number;
}

export interface DecodePngOptions {
  /** Optional maximum edge length; downscales via area-weighted box filter when exceeded. */
  maxEdge?: number;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function sample16To8(val16: number): number {
  return Math.round((val16 * 255) / 65535);
}

function isValidColorBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return (
        bitDepth === 1 ||
        bitDepth === 2 ||
        bitDepth === 4 ||
        bitDepth === 8 ||
        bitDepth === 16
      );
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return (
        bitDepth === 1 ||
        bitDepth === 2 ||
        bitDepth === 4 ||
        bitDepth === 8
      );
    default:
      return false;
  }
}

function samplesPerPixelForColorType(colorType: number): number {
  switch (colorType) {
    case 0:
    case 3:
      return 1;
    case 2:
      return 3;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      return 0;
  }
}

function inflateIdatBounded(
  idatChunks: readonly Uint8Array[],
  expectedInflated: number,
): Uint8Array | null {
  const out = new Uint8Array(expectedInflated);
  let written = 0;
  let overflow = false;
  try {
    const stream = new Unzlib((chunk) => {
      if (written + chunk.byteLength > expectedInflated) {
        overflow = true;
        throw new Error("PNG inflated payload exceeds expected scanline size");
      }
      out.set(chunk, written);
      written += chunk.byteLength;
    });

    for (let c = 0; c < idatChunks.length; c += 1) {
      const chunk = idatChunks[c];
      const isLastChunk = c === idatChunks.length - 1;
      for (
        let pos = 0;
        pos < chunk.byteLength;
        pos += PNG_UNZLIB_SLICE_BYTES
      ) {
        const end = Math.min(chunk.byteLength, pos + PNG_UNZLIB_SLICE_BYTES);
        const isFinal = isLastChunk && end >= chunk.byteLength;
        stream.push(chunk.subarray(pos, end), isFinal);
        if (overflow) return null;
      }
    }
    if (written < expectedInflated) return null;
    return out;
  } catch {
    return null;
  }
}

function readSubByteSample(
  row: Uint8Array,
  pixelIndex: number,
  bitDepth: number,
): number {
  const pixelsPerByte = 8 / bitDepth;
  const byteIndex = Math.floor(pixelIndex / pixelsPerByte);
  const slot = pixelIndex % pixelsPerByte;
  const shift = 8 - bitDepth * (slot + 1);
  const mask = (1 << bitDepth) - 1;
  return (row[byteIndex] >>> shift) & mask;
}

/**
 * Area-weighted premultiplied-alpha box filter downscaler for 8-bit RGBA buffers.
 * Avoids nearest-neighbor aliasing and dark transparent-edge halos.
 */
export function boxDownscaleRgba(
  src: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
): Uint8Array {
  if (dstWidth <= 0 || dstHeight <= 0 || srcWidth <= 0 || srcHeight <= 0) {
    return new Uint8Array(0);
  }
  if (srcWidth === dstWidth && srcHeight === dstHeight) {
    return new Uint8Array(src);
  }
  const nativeDownscale = (
    globalThis as {
      __NATIVE__?: {
        boxDownscaleRgba?: (
          s: Uint8Array,
          sw: number,
          sh: number,
          dw: number,
          dh: number,
        ) => Uint8Array | null;
      };
    }
  ).__NATIVE__?.boxDownscaleRgba;
  if (typeof nativeDownscale === "function") {
    const fast = nativeDownscale(src, srcWidth, srcHeight, dstWidth, dstHeight);
    if (fast && fast.byteLength === dstWidth * dstHeight * 4) {
      return fast;
    }
  }
  const out = new Uint8Array(dstWidth * dstHeight * 4);
  const scaleX = srcWidth / dstWidth;
  const scaleY = srcHeight / dstHeight;

  let allOpaque = true;
  for (let i = 3, len = src.byteLength; i < len; i += 4) {
    if (src[i] !== 255) {
      allOpaque = false;
      break;
    }
  }

  const ixStartArr = new Int32Array(dstWidth);
  const ixEndArr = new Int32Array(dstWidth);
  const u0Arr = new Float32Array(dstWidth);
  const u1Arr = new Float32Array(dstWidth);
  for (let x = 0; x < dstWidth; x += 1) {
    const u0 = x * scaleX;
    const u1 = (x + 1) * scaleX;
    u0Arr[x] = u0;
    u1Arr[x] = u1;
    ixStartArr[x] = Math.floor(u0);
    ixEndArr[x] = Math.min(srcWidth - 1, Math.ceil(u1) - 1);
  }

  // Exact separable 2-pass area-weighted box filter for opaque RGBA images.
  if (allOpaque) {
    const invScaleX = 1 / scaleX;
    const invScaleY = 1 / scaleY;
    const horiz = new Float32Array(srcHeight * dstWidth * 3);
    for (let y = 0; y < srcHeight; y += 1) {
      const srcRow = y * srcWidth * 4;
      const hRow = y * dstWidth * 3;
      for (let x = 0; x < dstWidth; x += 1) {
        const u0 = u0Arr[x];
        const u1 = u1Arr[x];
        const ixStart = ixStartArr[x];
        const ixEnd = ixEndArr[x];
        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        for (let ix = ixStart; ix <= ixEnd; ix += 1) {
          const left = ix > u0 ? ix : u0;
          const right = ix + 1 < u1 ? ix + 1 : u1;
          const wx = right - left;
          const off = srcRow + ix * 4;
          rSum += src[off] * wx;
          gSum += src[off + 1] * wx;
          bSum += src[off + 2] * wx;
        }
        const hOff = hRow + x * 3;
        horiz[hOff] = rSum * invScaleX;
        horiz[hOff + 1] = gSum * invScaleX;
        horiz[hOff + 2] = bSum * invScaleX;
      }
    }
    for (let y = 0; y < dstHeight; y += 1) {
      const v0 = y * scaleY;
      const v1 = (y + 1) * scaleY;
      const iyStart = Math.floor(v0);
      const iyEnd = Math.min(srcHeight - 1, Math.ceil(v1) - 1);
      const dstRow = y * dstWidth * 4;
      for (let x = 0; x < dstWidth; x += 1) {
        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        const x3 = x * 3;
        for (let iy = iyStart; iy <= iyEnd; iy += 1) {
          const top = iy > v0 ? iy : v0;
          const bot = iy + 1 < v1 ? iy + 1 : v1;
          const wy = bot - top;
          const hOff = iy * dstWidth * 3 + x3;
          rSum += horiz[hOff] * wy;
          gSum += horiz[hOff + 1] * wy;
          bSum += horiz[hOff + 2] * wy;
        }
        const dstOff = dstRow + x * 4;
        const rv = (rSum * invScaleY + 0.5) | 0;
        const gv = (gSum * invScaleY + 0.5) | 0;
        const bv = (bSum * invScaleY + 0.5) | 0;
        out[dstOff] = rv > 255 ? 255 : rv;
        out[dstOff + 1] = gv > 255 ? 255 : gv;
        out[dstOff + 2] = bv > 255 ? 255 : bv;
        out[dstOff + 3] = 255;
      }
    }
    return out;
  }

  for (let y = 0; y < dstHeight; y += 1) {
    const v0 = y * scaleY;
    const v1 = (y + 1) * scaleY;
    const iyStart = Math.floor(v0);
    const iyEnd = Math.min(srcHeight - 1, Math.ceil(v1) - 1);
    const vSpan = v1 - v0;

    for (let x = 0; x < dstWidth; x += 1) {
      const u0 = u0Arr[x];
      const u1 = u1Arr[x];
      const ixStart = ixStartArr[x];
      const ixEnd = ixEndArr[x];
      const cellArea = (u1 - u0) * vSpan;

      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;

      for (let iy = iyStart; iy <= iyEnd; iy += 1) {
        const wy = (iy + 1 < v1 ? iy + 1 : v1) - (iy > v0 ? iy : v0);
        const rowOffset = iy * srcWidth;
        for (let ix = ixStart; ix <= ixEnd; ix += 1) {
          const wx = (ix + 1 < u1 ? ix + 1 : u1) - (ix > u0 ? ix : u0);
          const w = wx * wy;
          const off = (rowOffset + ix) * 4;
          const a = src[off + 3];
          const wa = w * a;
          aSum += wa;
          if (a > 0) {
            rSum += wa * src[off];
            gSum += wa * src[off + 1];
            bSum += wa * src[off + 2];
          }
        }
      }

      const dstOff = (y * dstWidth + x) * 4;
      if (aSum > 0) {
        const invAlpha = 1 / aSum;
        const rv = (rSum * invAlpha + 0.5) | 0;
        const gv = (gSum * invAlpha + 0.5) | 0;
        const bv = (bSum * invAlpha + 0.5) | 0;
        const av = (aSum / cellArea + 0.5) | 0;
        out[dstOff] = rv > 255 ? 255 : rv;
        out[dstOff + 1] = gv > 255 ? 255 : gv;
        out[dstOff + 2] = bv > 255 ? 255 : bv;
        out[dstOff + 3] = av > 255 ? 255 : av;
      }
    }
  }
  return out;
}

/**
 * Decode a standard non-interlaced PNG buffer into 8-bit chunky RGBA.
 * Optionally downscales via area-weighted box filter when `options.maxEdge`
 * is smaller than the decoded image's longest side.
 */
export function decodePngToRgba(
  bytes: Uint8Array,
  options?: DecodePngOptions,
): DecodedRgbaImage | null {
  if (
    bytes.byteLength < 33 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }

  const nativeDecodePng = (
    globalThis as {
      __NATIVE__?: {
        decodePng?: (raw: Uint8Array, maxEdge?: number) => Uint8Array | null;
      };
    }
  ).__NATIVE__?.decodePng;
  if (typeof nativeDecodePng === "function") {
    const maxEdge =
      typeof options?.maxEdge === "number" &&
      Number.isFinite(options.maxEdge) &&
      options.maxEdge > 0
        ? Math.round(options.maxEdge)
        : 0;
    const packed = nativeDecodePng(bytes, maxEdge);
    if (packed && packed.byteLength > 16) {
      const dv = new DataView(
        packed.buffer,
        packed.byteOffset,
        packed.byteLength,
      );
      const w = dv.getUint32(0, true);
      const h = dv.getUint32(4, true);
      const sw = dv.getUint32(8, true);
      const sh = dv.getUint32(12, true);
      if (w > 0 && h > 0 && packed.byteLength === 16 + w * h * 4) {
        return {
          width: w,
          height: h,
          rgba: packed.subarray(16),
          sourceWidth: sw || w,
          sourceHeight: sh || h,
        };
      }
    }
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let compressionMethod = -1;
  let filterMethod = -1;
  let interlace = -1;
  let plteChunk: Uint8Array | null = null;
  let trnsChunk: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];
  let totalIdatLen = 0;

  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const length = readU32BE(bytes, offset);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) return null;

    if (type === "IHDR") {
      if (length < 13) return null;
      width = readU32BE(bytes, dataStart);
      height = readU32BE(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      compressionMethod = bytes[dataStart + 10];
      filterMethod = bytes[dataStart + 11];
      interlace = bytes[dataStart + 12];
    } else if (type === "PLTE") {
      plteChunk = bytes.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trnsChunk = bytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
      totalIdatLen += length;
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (
    width <= 0 ||
    height <= 0 ||
    compressionMethod !== 0 ||
    filterMethod !== 0 ||
    interlace !== 0 ||
    !isValidColorBitDepth(colorType, bitDepth) ||
    totalIdatLen === 0 ||
    totalIdatLen > MAX_PNG_IDAT_BYTES ||
    width * height > MAX_PNG_DECODE_PIXELS
  ) {
    return null;
  }

  if (
    colorType === 3 &&
    (!plteChunk || plteChunk.byteLength < 3 || plteChunk.byteLength % 3 !== 0)
  ) {
    return null;
  }

  const samplesPerPixel = samplesPerPixelForColorType(colorType);
  const bitsPerPixel = samplesPerPixel * bitDepth;
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const expectedInflated = height * (rowBytes + 1);
  if (expectedInflated <= 0 || expectedInflated > MAX_PNG_INFLATE_BYTES) {
    return null;
  }

  const inflated = inflateIdatBounded(idatChunks, expectedInflated);
  if (!inflated) return null;

  const rgba = new Uint8Array(width * height * 4);
  let prevRow = new Uint8Array(rowBytes);
  let currRow = new Uint8Array(rowBytes);

  const hasGrayTrns =
    colorType === 0 && trnsChunk !== null && trnsChunk.byteLength >= 2;
  const grayTrnsKey = hasGrayTrns ? readU16BE(trnsChunk!, 0) : -1;

  const hasRgbTrns =
    colorType === 2 && trnsChunk !== null && trnsChunk.byteLength >= 6;
  const rgbTrnsR = hasRgbTrns ? readU16BE(trnsChunk!, 0) : -1;
  const rgbTrnsG = hasRgbTrns ? readU16BE(trnsChunk!, 2) : -1;
  const rgbTrnsB = hasRgbTrns ? readU16BE(trnsChunk!, 4) : -1;

  const paletteCount = plteChunk ? Math.floor(plteChunk.byteLength / 3) : 0;

  for (let y = 0; y < height; y += 1) {
    const scanStart = y * (rowBytes + 1);
    const filterType = inflated[scanStart];

    switch (filterType) {
      case 0: // None
        currRow.set(
          inflated.subarray(scanStart + 1, scanStart + 1 + rowBytes),
        );
        break;
      case 1: // Sub
        for (let x = 0; x < rowBytes; x += 1) {
          const left = x >= bpp ? currRow[x - bpp] : 0;
          currRow[x] = (inflated[scanStart + 1 + x] + left) & 0xff;
        }
        break;
      case 2: // Up
        for (let x = 0; x < rowBytes; x += 1) {
          currRow[x] = (inflated[scanStart + 1 + x] + prevRow[x]) & 0xff;
        }
        break;
      case 3: // Average
        for (let x = 0; x < rowBytes; x += 1) {
          const left = x >= bpp ? currRow[x - bpp] : 0;
          const up = prevRow[x];
          currRow[x] =
            (inflated[scanStart + 1 + x] + ((left + up) >>> 1)) & 0xff;
        }
        break;
      case 4: // Paeth
        for (let x = 0; x < rowBytes; x += 1) {
          const left = x >= bpp ? currRow[x - bpp] : 0;
          const up = prevRow[x];
          const upLeft = x >= bpp ? prevRow[x - bpp] : 0;
          currRow[x] =
            (inflated[scanStart + 1 + x] + paethPredictor(left, up, upLeft)) &
            0xff;
        }
        break;
      default:
        return null;
    }

    const rowOutStart = y * width * 4;
    if (colorType === 6 && bitDepth === 8) {
      rgba.set(currRow, rowOutStart);
    } else if (colorType === 6 && bitDepth === 16) {
      for (let x = 0; x < width; x += 1) {
        const s = x * 8;
        const d = rowOutStart + x * 4;
        rgba[d] = sample16To8(readU16BE(currRow, s));
        rgba[d + 1] = sample16To8(readU16BE(currRow, s + 2));
        rgba[d + 2] = sample16To8(readU16BE(currRow, s + 4));
        rgba[d + 3] = sample16To8(readU16BE(currRow, s + 6));
      }
    } else if (colorType === 2 && bitDepth === 8) {
      for (let x = 0; x < width; x += 1) {
        const s = x * 3;
        const d = rowOutStart + x * 4;
        const r = currRow[s];
        const g = currRow[s + 1];
        const b = currRow[s + 2];
        rgba[d] = r;
        rgba[d + 1] = g;
        rgba[d + 2] = b;
        rgba[d + 3] =
          hasRgbTrns && r === rgbTrnsR && g === rgbTrnsG && b === rgbTrnsB
            ? 0
            : 255;
      }
    } else if (colorType === 2 && bitDepth === 16) {
      for (let x = 0; x < width; x += 1) {
        const s = x * 6;
        const d = rowOutStart + x * 4;
        const r16 = readU16BE(currRow, s);
        const g16 = readU16BE(currRow, s + 2);
        const b16 = readU16BE(currRow, s + 4);
        rgba[d] = sample16To8(r16);
        rgba[d + 1] = sample16To8(g16);
        rgba[d + 2] = sample16To8(b16);
        rgba[d + 3] =
          hasRgbTrns && r16 === rgbTrnsR && g16 === rgbTrnsG && b16 === rgbTrnsB
            ? 0
            : 255;
      }
    } else if (colorType === 0 && bitDepth === 8) {
      for (let x = 0; x < width; x += 1) {
        const g = currRow[x];
        const d = rowOutStart + x * 4;
        rgba[d] = g;
        rgba[d + 1] = g;
        rgba[d + 2] = g;
        rgba[d + 3] = hasGrayTrns && g === grayTrnsKey ? 0 : 255;
      }
    } else if (colorType === 0 && bitDepth === 16) {
      for (let x = 0; x < width; x += 1) {
        const g16 = readU16BE(currRow, x * 2);
        const g8 = sample16To8(g16);
        const d = rowOutStart + x * 4;
        rgba[d] = g8;
        rgba[d + 1] = g8;
        rgba[d + 2] = g8;
        rgba[d + 3] = hasGrayTrns && g16 === grayTrnsKey ? 0 : 255;
      }
    } else if (colorType === 0) {
      // Sub-byte grayscale (1/2/4-bit)
      const maxSample = (1 << bitDepth) - 1;
      for (let x = 0; x < width; x += 1) {
        const sample = readSubByteSample(currRow, x, bitDepth);
        const g8 = Math.round((sample * 255) / maxSample);
        const d = rowOutStart + x * 4;
        rgba[d] = g8;
        rgba[d + 1] = g8;
        rgba[d + 2] = g8;
        rgba[d + 3] = hasGrayTrns && sample === grayTrnsKey ? 0 : 255;
      }
    } else if (colorType === 4 && bitDepth === 8) {
      for (let x = 0; x < width; x += 1) {
        const s = x * 2;
        const g = currRow[s];
        const d = rowOutStart + x * 4;
        rgba[d] = g;
        rgba[d + 1] = g;
        rgba[d + 2] = g;
        rgba[d + 3] = currRow[s + 1];
      }
    } else if (colorType === 4 && bitDepth === 16) {
      for (let x = 0; x < width; x += 1) {
        const s = x * 4;
        const g8 = sample16To8(readU16BE(currRow, s));
        const a8 = sample16To8(readU16BE(currRow, s + 2));
        const d = rowOutStart + x * 4;
        rgba[d] = g8;
        rgba[d + 1] = g8;
        rgba[d + 2] = g8;
        rgba[d + 3] = a8;
      }
    } else if (colorType === 3 && plteChunk) {
      for (let x = 0; x < width; x += 1) {
        const idx =
          bitDepth === 8
            ? currRow[x]
            : readSubByteSample(currRow, x, bitDepth);
        if (idx >= paletteCount) return null;
        const pOff = idx * 3;
        const d = rowOutStart + x * 4;
        rgba[d] = plteChunk[pOff];
        rgba[d + 1] = plteChunk[pOff + 1];
        rgba[d + 2] = plteChunk[pOff + 2];
        rgba[d + 3] =
          trnsChunk && idx < trnsChunk.byteLength ? trnsChunk[idx] : 255;
      }
    }

    const swap = prevRow;
    prevRow = currRow;
    currRow = swap;
  }

  const maxEdge = options?.maxEdge;
  if (
    typeof maxEdge === "number" &&
    Number.isFinite(maxEdge) &&
    maxEdge > 0 &&
    Math.max(width, height) > maxEdge
  ) {
    const scale = maxEdge / Math.max(width, height);
    const dstWidth = Math.max(1, Math.round(width * scale));
    const dstHeight = Math.max(1, Math.round(height * scale));
    return {
      width: dstWidth,
      height: dstHeight,
      rgba: boxDownscaleRgba(rgba, width, height, dstWidth, dstHeight),
      sourceWidth: width,
      sourceHeight: height,
    };
  }

  return {
    width,
    height,
    rgba,
    sourceWidth: width,
    sourceHeight: height,
  };
}
