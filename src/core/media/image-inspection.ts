/**
 * Pure TypeScript image/vector inspection and data-URL decoding helpers.
 * Distinguishes genuinely transparent PNG/WebP/SVG images from opaque 4-channel
 * RGBA exports (`A === 255` everywhere) so alignment and color correction only
 * skip when real transparency or vector artwork is present.
 */

import { Unzlib } from "fflate";
import { base64ToUint8Array } from "../../infrastructure/comfyui/png-encoder";
import { ensureSrgbColorTag } from "./srgb-tagging";
import {
  decodeUtf8Bytes,
  encodeUtf8String,
  isSvgBytes,
  MAX_SVG_BYTES,
  sanitizeSvgBytes,
} from "./svg-sanitize";

const PNG_ALPHA_OPAQUE_THRESHOLD = 252;
const PNG_MEANINGFUL_ALPHA_MIN_PIXELS = 16;
const PNG_MEANINGFUL_ALPHA_MIN_RATIO = 0.0005;
const PNG_TINY_IMAGE_ALPHA_RATIO = 0.05;
const MAX_PNG_INSPECT_PIXELS = 64_000_000;
const MAX_PNG_INFLATE_BYTES = 128 * 1024 * 1024;
const MAX_PNG_IDAT_BYTES = MAX_PNG_INFLATE_BYTES + 1024 * 1024;
const MAX_ICC_PROFILE_BYTES = 4 * 1024 * 1024;
const PNG_UNZLIB_SLICE_BYTES = 16 * 1024;
const MAX_DATA_URL_HEADER_LEN = 512;

const JPEG_ICC_SIGNATURE = new Uint8Array([
  0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00,
]); // "ICC_PROFILE\0"

export type InspectedMediaFormat =
  | "png"
  | "jpeg"
  | "webp"
  | "gif"
  | "bmp"
  | "tiff"
  | "avif"
  | "heic"
  | "svg"
  | "unknown";

export type InspectedMediaExtension =
  | "png"
  | "jpg"
  | "webp"
  | "gif"
  | "bmp"
  | "tif"
  | "avif"
  | "heic"
  | "svg";

export interface InspectedImageMedia {
  format: InspectedMediaFormat;
  mimeType: string;
  extension: InspectedMediaExtension;
  isVector: boolean;
  hasAlphaChannel: boolean;
  /** True when the image is SVG or actually contains non-opaque pixels (alpha < 252). */
  hasMeaningfulAlpha: boolean;
  /**
   * True when the image carries a non-sRGB embedded color profile (e.g. Adobe RGB,
   * Display P3, ProPhoto, CMYK, unknown custom ICC, or non-sRGB PNG `cICP`), signaling
   * in-memory pipelines to fall back to Photoshop's native ACE color engine.
   */
  hasNonSrgbIcc?: boolean;
  width?: number;
  height?: number;
}

export type ImageInspectionResult = InspectedImageMedia;

export interface DecodedDataUrl {
  mimeType: string;
  bytes: Uint8Array;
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

function readAsciiZ(bytes: Uint8Array, start: number, maxLen: number): string {
  const end = Math.min(bytes.byteLength, start + Math.max(0, maxLen));
  let out = "";
  for (let i = start; i < end; i += 1) {
    const code = bytes[i];
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

function readUtf16Be(bytes: Uint8Array, start: number, byteLen: number): string {
  const end = Math.min(bytes.byteLength, start + Math.max(0, byteLen));
  let out = "";
  for (let i = start; i + 1 < end; i += 2) {
    const code = (bytes[i] << 8) | bytes[i + 1];
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

const NON_SRGB_PROFILE_NAME_RE =
  /\b(?:adobe|p3|display\s*p3|dci|prophoto|romm|rec\s*\.?\s*2020|bt\s*\.?\s*2020|wide\s*gamut|cmyk|gray|grey|linear|scrgb|hdr|pq|hlg|extended|aces|eci|colormatch|apple\s*rgb|lab)\b/i;

const EXPLICIT_SRGB_PROFILE_NAME_RE =
  /(?:(?:^|[^a-z])srgb(?:\s*v?\d|\s*2014|[^a-z]|$)|iec\s*61966[\s-]*2[\s.-]*1)/i;

function isExplicitNonSrgbProfileName(name: string): boolean {
  return NON_SRGB_PROFILE_NAME_RE.test(name);
}

function isSrgbProfileName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (isExplicitNonSrgbProfileName(trimmed)) return false;
  return EXPLICIT_SRGB_PROFILE_NAME_RE.test(trimmed);
}

function extractIccProfileDescription(icc: Uint8Array): string | null {
  if (icc.byteLength < 132) return null;
  if (readAsciiZ(icc, 36, 4) !== "acsp") return null;
  // Non-RGB color spaces (CMYK, GRAY, Lab, etc.) are never sRGB.
  if (readAsciiZ(icc, 16, 4) !== "RGB ") return null;

  const tagCount = Math.min(readU32BE(icc, 128), 512);
  const tableEnd = 132 + tagCount * 12;
  if (tableEnd > icc.byteLength) return null;

  for (let i = 0; i < tagCount; i += 1) {
    const entryOffset = 132 + i * 12;
    const sig = readAsciiZ(icc, entryOffset, 4);
    if (sig !== "desc") continue;

    const tagOffset = readU32BE(icc, entryOffset + 4);
    const tagSize = readU32BE(icc, entryOffset + 8);
    if (tagSize < 12 || tagOffset + tagSize > icc.byteLength) return null;

    const tagType = readAsciiZ(icc, tagOffset, 4);
    if (tagType === "desc") {
      const asciiLen = readU32BE(icc, tagOffset + 8);
      const safeLen = Math.min(asciiLen, tagSize - 12);
      return readAsciiZ(icc, tagOffset + 12, safeLen);
    }
    if (tagType === "mluc" && tagSize >= 16) {
      const recordCount = Math.min(readU32BE(icc, tagOffset + 8), 32);
      const recordSize = readU32BE(icc, tagOffset + 12);
      if (recordSize < 12) return null;
      let fallbackDesc: string | null = null;
      for (let r = 0; r < recordCount; r += 1) {
        const recOff = tagOffset + 16 + r * recordSize;
        if (recOff + 12 > tagOffset + tagSize) break;
        const lang = readAsciiZ(icc, recOff, 2).toLowerCase();
        const strLen = readU32BE(icc, recOff + 4);
        const strOff = readU32BE(icc, recOff + 8);
        if (strOff + strLen > tagSize) continue;
        const decoded = readUtf16Be(icc, tagOffset + strOff, strLen).trim();
        if (!decoded) continue;
        if (lang === "en") return decoded;
        if (fallbackDesc === null) fallbackDesc = decoded;
      }
      return fallbackDesc;
    }
    if (tagType === "text") {
      return readAsciiZ(icc, tagOffset + 8, tagSize - 8);
    }
    return null;
  }
  return null;
}

function isSrgbIccProfileBytes(icc: Uint8Array): boolean {
  const desc = extractIccProfileDescription(icc);
  if (!desc) return false;
  return isSrgbProfileName(desc);
}

function inflateZlibBounded(
  compressed: Uint8Array,
  maxBytes: number,
): Uint8Array | null {
  if (compressed.byteLength === 0 || compressed.byteLength > maxBytes) {
    return null;
  }
  try {
    const chunks: Uint8Array[] = [];
    let totalLen = 0;
    let overflow = false;
    const stream = new Unzlib((chunk) => {
      totalLen += chunk.byteLength;
      if (totalLen > maxBytes) {
        overflow = true;
        throw new Error("Inflated ICC profile exceeds size limit");
      }
      chunks.push(chunk.slice());
    });
    for (
      let pos = 0;
      pos < compressed.byteLength;
      pos += PNG_UNZLIB_SLICE_BYTES
    ) {
      const end = Math.min(compressed.byteLength, pos + PNG_UNZLIB_SLICE_BYTES);
      stream.push(compressed.subarray(pos, end), end >= compressed.byteLength);
      if (overflow) return null;
    }
    if (totalLen === 0) return null;
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of chunks) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

function hasPrefixBytes(
  buf: Uint8Array,
  offset: number,
  prefix: Uint8Array,
): boolean {
  if (offset + prefix.byteLength > buf.byteLength) return false;
  for (let i = 0; i < prefix.byteLength; i += 1) {
    if (buf[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function inspectPngColorProfile(
  iccpChunk: Uint8Array | null,
  cicpChunk: Uint8Array | null,
): boolean {
  // PNG `cICP` (ISO/IEC 23091-2): sRGB is primaries=1 (BT.709), transfer=13 (sRGB), matrix=0 (RGB).
  if (cicpChunk && cicpChunk.byteLength >= 3) {
    if (
      cicpChunk[0] !== 1 ||
      cicpChunk[1] !== 13 ||
      cicpChunk[2] !== 0
    ) {
      return true;
    }
  }
  if (!iccpChunk) return false;

  let nulIdx = -1;
  const maxNameLen = Math.min(iccpChunk.byteLength, 80);
  for (let i = 0; i < maxNameLen; i += 1) {
    if (iccpChunk[i] === 0) {
      nulIdx = i;
      break;
    }
  }
  if (nulIdx < 1 || nulIdx + 2 >= iccpChunk.byteLength) {
    return true;
  }
  const profileName = readAsciiZ(iccpChunk, 0, nulIdx);
  if (isExplicitNonSrgbProfileName(profileName)) {
    return true;
  }
  const compressionMethod = iccpChunk[nulIdx + 1];
  if (compressionMethod !== 0) {
    return true;
  }
  const inflatedIcc = inflateZlibBounded(
    iccpChunk.subarray(nulIdx + 2),
    MAX_ICC_PROFILE_BYTES,
  );
  if (!inflatedIcc) {
    return true;
  }
  return !isSrgbIccProfileBytes(inflatedIcc);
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

function inflateIdatBounded(
  idatChunks: readonly Uint8Array[],
  expectedInflated: number,
): Uint8Array {
  const out = new Uint8Array(expectedInflated);
  let written = 0;
  let overflow = false;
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
    for (let pos = 0; pos < chunk.byteLength; pos += PNG_UNZLIB_SLICE_BYTES) {
      const end = Math.min(chunk.byteLength, pos + PNG_UNZLIB_SLICE_BYTES);
      const isFinal = isLastChunk && end >= chunk.byteLength;
      stream.push(chunk.subarray(pos, end), isFinal);
      if (overflow) {
        throw new Error("PNG inflated payload exceeds expected scanline size");
      }
    }
  }
  if (written < expectedInflated) {
    throw new Error("Truncated PNG zlib stream");
  }
  return out;
}

function inspectPng(bytes: Uint8Array): {
  width?: number;
  height?: number;
  hasAlphaChannel: boolean;
  hasMeaningfulAlpha: boolean;
  hasNonSrgbIcc: boolean;
} {
  if (bytes.byteLength < 33) {
    return {
      hasAlphaChannel: false,
      hasMeaningfulAlpha: false,
      hasNonSrgbIcc: false,
    };
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let trnsChunk: Uint8Array | null = null;
  let iccpChunk: Uint8Array | null = null;
  let cicpChunk: Uint8Array | null = null;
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
    if (dataEnd + 4 > bytes.byteLength) break;

    if (type === "IHDR" && length >= 13) {
      width = readU32BE(bytes, dataStart);
      height = readU32BE(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      interlace = bytes[dataStart + 12];
    } else if (type === "tRNS") {
      trnsChunk = bytes.subarray(dataStart, dataEnd);
    } else if (type === "iCCP") {
      iccpChunk = bytes.subarray(dataStart, dataEnd);
    } else if (type === "cICP") {
      cicpChunk = bytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
      totalIdatLen += length;
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || colorType === -1) {
    return {
      hasAlphaChannel: false,
      hasMeaningfulAlpha: false,
      hasNonSrgbIcc: false,
    };
  }

  const hasNonSrgbIcc = inspectPngColorProfile(iccpChunk, cicpChunk);

  // Indexed palette PNG with tRNS chunk
  if (colorType === 3) {
    if (!trnsChunk || trnsChunk.byteLength === 0) {
      return {
        width,
        height,
        hasAlphaChannel: false,
        hasMeaningfulAlpha: false,
        hasNonSrgbIcc,
      };
    }
    let hasTransparentEntry = false;
    for (let i = 0; i < trnsChunk.byteLength; i += 1) {
      if (trnsChunk[i] < PNG_ALPHA_OPAQUE_THRESHOLD) {
        hasTransparentEntry = true;
        break;
      }
    }
    return {
      width,
      height,
      hasAlphaChannel: true,
      hasMeaningfulAlpha: hasTransparentEntry,
      hasNonSrgbIcc,
    };
  }

  // Grayscale (0) or RGB (2): only transparent if tRNS chunk exists
  if (colorType === 0 || colorType === 2) {
    const hasTrns = Boolean(trnsChunk && trnsChunk.byteLength > 0);
    return {
      width,
      height,
      hasAlphaChannel: hasTrns,
      hasMeaningfulAlpha: hasTrns,
      hasNonSrgbIcc,
    };
  }

  // Grayscale+Alpha (4) or RGBA (6)
  if (colorType !== 4 && colorType !== 6) {
    return {
      width,
      height,
      hasAlphaChannel: false,
      hasMeaningfulAlpha: false,
      hasNonSrgbIcc,
    };
  }

  // Interlaced or huge PNGs conservatively preserve alpha protection rather than risk OOM or corruption.
  if (
    interlace !== 0 ||
    (bitDepth !== 8 && bitDepth !== 16) ||
    width * height > MAX_PNG_INSPECT_PIXELS ||
    totalIdatLen === 0
  ) {
    return {
      width,
      height,
      hasAlphaChannel: true,
      hasMeaningfulAlpha: true,
      hasNonSrgbIcc,
    };
  }

  const samplesPerPixel = colorType === 6 ? 4 : 2;
  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const bpp = samplesPerPixel * bytesPerSample;
  const rowBytes = width * bpp;
  const expectedInflated = height * (rowBytes + 1);
  if (
    expectedInflated <= 0 ||
    expectedInflated > MAX_PNG_INFLATE_BYTES ||
    totalIdatLen > MAX_PNG_IDAT_BYTES
  ) {
    return {
      width,
      height,
      hasAlphaChannel: true,
      hasMeaningfulAlpha: true,
      hasNonSrgbIcc,
    };
  }

  try {
    const inflated = inflateIdatBounded(idatChunks, expectedInflated);

    let prevRow = new Uint8Array(rowBytes);
    let currRow = new Uint8Array(rowBytes);
    const alphaOffsetInPixel = (samplesPerPixel - 1) * bytesPerSample;
    const totalPixels = width * height;
    // Require enough transparent pixels to avoid skipping alignment/color correction
    // on single-pixel compression noise while still protecting real cutouts and tiny icons.
    const minMeaningfulAlphaPixels = Math.max(
      Math.min(
        PNG_MEANINGFUL_ALPHA_MIN_PIXELS,
        Math.ceil(totalPixels * PNG_TINY_IMAGE_ALPHA_RATIO),
      ),
      Math.ceil(totalPixels * PNG_MEANINGFUL_ALPHA_MIN_RATIO),
    );
    let transparentPixels = 0;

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
          return {
            width,
            height,
            hasAlphaChannel: true,
            hasMeaningfulAlpha: true,
            hasNonSrgbIcc,
          };
      }

      // Check high byte of alpha (identical for 8-bit and MSB of big-endian 16-bit).
      for (let x = alphaOffsetInPixel; x < rowBytes; x += bpp) {
        if (currRow[x] < PNG_ALPHA_OPAQUE_THRESHOLD) {
          transparentPixels += 1;
          if (transparentPixels >= minMeaningfulAlphaPixels) {
            return {
              width,
              height,
              hasAlphaChannel: true,
              hasMeaningfulAlpha: true,
              hasNonSrgbIcc,
            };
          }
        }
      }

      const swap = prevRow;
      prevRow = currRow;
      currRow = swap;
    }

    return {
      width,
      height,
      hasAlphaChannel: true,
      hasMeaningfulAlpha: false,
      hasNonSrgbIcc,
    };
  } catch {
    // On decode errors, fail safe toward preserving transparency rather than running destructive ops.
    return {
      width,
      height,
      hasAlphaChannel: true,
      hasMeaningfulAlpha: true,
      hasNonSrgbIcc,
    };
  }
}

function inspectJpeg(bytes: Uint8Array): {
  width?: number;
  height?: number;
  hasNonSrgbIcc: boolean;
} {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return { hasNonSrgbIcc: false };
  }
  let width: number | undefined;
  let height: number | undefined;
  let sofComponents = -1;
  let expectedIccChunks = 0;
  let totalIccBytes = 0;
  let malformedIcc = false;
  const iccChunks = new Map<number, Uint8Array>();

  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    // Skip any 0xFF padding bytes before marker.
    while (offset < bytes.byteLength && bytes[offset] !== 0xff) {
      offset += 1;
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset];
    offset += 1;

    // Standalone markers with no length payload: TEM (0x01), RST0-7 (0xD0-0xD7), SOI (0xD8), EOI (0xD9).
    if (marker === 0xd9 || marker === 0xda) {
      // EOI or SOS (entropy-coded scan starts; SOF and APP2 precede SOS)
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }
    if (offset + 2 > bytes.byteLength) break;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.byteLength) break;

    const payloadStart = offset + 2;
    const payloadEnd = offset + segLen;

    // APP2 ICC_PROFILE segment(s)
    if (
      marker === 0xe2 &&
      segLen >= 2 + JPEG_ICC_SIGNATURE.byteLength + 2 &&
      hasPrefixBytes(bytes, payloadStart, JPEG_ICC_SIGNATURE)
    ) {
      const seqNo = bytes[payloadStart + JPEG_ICC_SIGNATURE.byteLength];
      const total = bytes[payloadStart + JPEG_ICC_SIGNATURE.byteLength + 1];
      const chunkStart = payloadStart + JPEG_ICC_SIGNATURE.byteLength + 2;
      const chunk = bytes.subarray(chunkStart, payloadEnd);
      if (seqNo < 1 || total < 1 || seqNo > total) {
        malformedIcc = true;
      } else {
        if (expectedIccChunks === 0) {
          expectedIccChunks = total;
        } else if (expectedIccChunks !== total) {
          malformedIcc = true;
        }
        if (!iccChunks.has(seqNo)) {
          totalIccBytes += chunk.byteLength;
          if (totalIccBytes > MAX_ICC_PROFILE_BYTES) {
            malformedIcc = true;
          } else {
            iccChunks.set(seqNo, chunk);
          }
        }
      }
    }

    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15 (excludes DHT=0xC4, JPG=0xC8, DAC=0xCC).
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && width === undefined && segLen >= 7 && offset + 7 <= bytes.byteLength) {
      const h = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const w = (bytes[offset + 5] << 8) | bytes[offset + 6];
      if (w > 0 && h > 0) {
        width = w;
        height = h;
      }
      if (segLen >= 8 && offset + 8 <= bytes.byteLength) {
        sofComponents = bytes[offset + 7];
      }
    }
    offset = payloadEnd;
  }

  let hasNonSrgbIcc = false;
  if (malformedIcc) {
    hasNonSrgbIcc = true;
  } else if (expectedIccChunks > 0) {
    if (iccChunks.size !== expectedIccChunks) {
      hasNonSrgbIcc = true;
    } else if (expectedIccChunks === 1) {
      const single = iccChunks.get(1);
      hasNonSrgbIcc = !single || !isSrgbIccProfileBytes(single);
    } else {
      const assembled = new Uint8Array(totalIccBytes);
      let cursor = 0;
      let complete = true;
      for (let seq = 1; seq <= expectedIccChunks; seq += 1) {
        const part = iccChunks.get(seq);
        if (!part) {
          complete = false;
          break;
        }
        assembled.set(part, cursor);
        cursor += part.byteLength;
      }
      hasNonSrgbIcc = !complete || !isSrgbIccProfileBytes(assembled);
    }
  } else if (sofComponents === 4) {
    hasNonSrgbIcc = true;
  }

  return {
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    hasNonSrgbIcc,
  };
}

function inspectSvgQuickDimensions(bytes: Uint8Array): {
  width?: number;
  height?: number;
} {
  try {
    const headLen = Math.min(bytes.byteLength, 4096);
    const head = decodeUtf8Bytes(bytes.subarray(0, headLen), false);
    const svgTagMatch = /<svg\b([^>]*)>/i.exec(head);
    if (!svgTagMatch) return {};
    const attrs = svgTagMatch[1];
    const readDimAttr = (name: string): number | null => {
      const m = new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, "i").exec(
        attrs,
      );
      if (!m) return null;
      const raw = m[1].trim();
      if (raw.endsWith("%")) return null;
      const num = Number.parseFloat(raw);
      return Number.isFinite(num) && num > 0 ? Math.round(num) : null;
    };
    const w = readDimAttr("width");
    const h = readDimAttr("height");
    if (w && h) return { width: w, height: h };
    const vbMatch = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (vbMatch) {
      const parts = vbMatch[1]
        .trim()
        .split(/[\s,]+/)
        .map((p) => Number.parseFloat(p));
      if (
        parts.length >= 4 &&
        Number.isFinite(parts[2]) &&
        Number.isFinite(parts[3]) &&
        parts[2] > 0 &&
        parts[3] > 0
      ) {
        return {
          width: w ?? Math.round(parts[2]),
          height: h ?? Math.round(parts[3]),
        };
      }
    }
  } catch {
    // Ignore malformed SVG heads here; sanitizeSvgBytes handles full validation.
  }
  return {};
}

function inspectWebp(bytes: Uint8Array): {
  hasAlpha: boolean;
  hasNonSrgbIcc: boolean;
  width?: number;
  height?: number;
} {
  if (bytes.byteLength < 21) return { hasAlpha: false, hasNonSrgbIcc: false };
  let hasAlpha = false;
  let hasIccFlag = false;
  let iccpChunk: Uint8Array | null = null;
  let width: number | undefined;
  let height: number | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const fourcc = String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3],
    );
    const chunkSize =
      (bytes[offset + 4] |
        (bytes[offset + 5] << 8) |
        (bytes[offset + 6] << 16) |
        (bytes[offset + 7] << 24)) >>>
      0;
    const dataStart = offset + 8;
    if (fourcc === "ICCP") {
      if (dataStart + chunkSize <= bytes.byteLength && chunkSize > 0) {
        iccpChunk = bytes.subarray(dataStart, dataStart + chunkSize);
      } else {
        // Truncated ICCP chunk: fail safe to non-sRGB.
        hasIccFlag = true;
      }
    } else if (fourcc === "ALPH") {
      hasAlpha = true;
    } else if (fourcc === "VP8X" && chunkSize >= 10 && dataStart + 10 <= bytes.byteLength) {
      if ((bytes[dataStart] & 0x10) !== 0) hasAlpha = true;
      if ((bytes[dataStart] & 0x20) !== 0) hasIccFlag = true;
      width =
        1 +
        (bytes[dataStart + 4] |
          (bytes[dataStart + 5] << 8) |
          (bytes[dataStart + 6] << 16));
      height =
        1 +
        (bytes[dataStart + 7] |
          (bytes[dataStart + 8] << 8) |
          (bytes[dataStart + 9] << 16));
    } else if (fourcc === "VP8L" && chunkSize >= 5 && dataStart + 5 <= bytes.byteLength) {
      // Lossless WebP header: 1-byte signature 0x2F, then 14-bit width-1, 14-bit height-1, 1-bit alpha-is-used.
      if (bytes[dataStart] === 0x2f) {
        const bits =
          (bytes[dataStart + 1] |
            (bytes[dataStart + 2] << 8) |
            (bytes[dataStart + 3] << 16) |
            (bytes[dataStart + 4] << 24)) >>>
          0;
        if (width === undefined) width = (bits & 0x3fff) + 1;
        if (height === undefined) height = ((bits >>> 14) & 0x3fff) + 1;
        if ((bytes[dataStart + 4] & 0x10) !== 0) hasAlpha = true;
      }
    } else if (fourcc === "VP8 " && chunkSize >= 10 && dataStart + 10 <= bytes.byteLength) {
      // Lossy WebP keyframe (RFC 6386): bit 0 of byte 0 == 0, start code 0x9D 0x01 0x2A at +3..+5.
      if (
        (bytes[dataStart] & 0x01) === 0 &&
        bytes[dataStart + 3] === 0x9d &&
        bytes[dataStart + 4] === 0x01 &&
        bytes[dataStart + 5] === 0x2a
      ) {
        const rawW = (bytes[dataStart + 6] | (bytes[dataStart + 7] << 8)) & 0x3fff;
        const rawH = (bytes[dataStart + 8] | (bytes[dataStart + 9] << 8)) & 0x3fff;
        if (width === undefined && rawW > 0) width = rawW;
        if (height === undefined && rawH > 0) height = rawH;
      }
    }
    const padded = chunkSize + (chunkSize & 1);
    if (padded === 0 && chunkSize === 0 && offset === dataStart) break;
    offset = dataStart + padded;
  }
  const hasNonSrgbIcc = iccpChunk
    ? !isSrgbIccProfileBytes(iccpChunk)
    : hasIccFlag;
  return { hasAlpha, hasNonSrgbIcc, width, height };
}

function inspectGif(bytes: Uint8Array): {
  width?: number;
  height?: number;
  hasMeaningfulAlpha: boolean;
} {
  if (bytes.byteLength < 13) return { hasMeaningfulAlpha: false };
  const isGif89a =
    bytes[3] === 0x38 && bytes[4] === 0x39 && bytes[5] === 0x61;
  const width = bytes[6] | (bytes[7] << 8);
  const height = bytes[8] | (bytes[9] << 8);
  let pos = 13;
  const packed = bytes[10];
  if ((packed & 0x80) !== 0) {
    pos += 3 * (1 << ((packed & 0x07) + 1));
  }

  const skipSubBlocks = (start: number): number => {
    let p = start;
    while (p < bytes.byteLength) {
      const sz = bytes[p];
      p += 1;
      if (sz === 0) return p;
      p += sz;
    }
    return bytes.byteLength + 1;
  };

  while (pos < bytes.byteLength) {
    const marker = bytes[pos];
    if (marker === 0x3b) {
      return { width, height, hasMeaningfulAlpha: false };
    }
    if (marker === 0x21) {
      if (pos + 2 >= bytes.byteLength) {
        return { width, height, hasMeaningfulAlpha: isGif89a };
      }
      const label = bytes[pos + 1];
      if (
        label === 0xf9 &&
        pos + 4 < bytes.byteLength &&
        bytes[pos + 2] === 4 &&
        (bytes[pos + 3] & 0x01) !== 0
      ) {
        return { width, height, hasMeaningfulAlpha: true };
      }
      pos = skipSubBlocks(pos + 2);
      continue;
    }
    if (marker === 0x2c) {
      if (pos + 10 >= bytes.byteLength) {
        return { width, height, hasMeaningfulAlpha: isGif89a };
      }
      const imgPacked = bytes[pos + 9];
      pos += 10;
      if ((imgPacked & 0x80) !== 0) {
        pos += 3 * (1 << ((imgPacked & 0x07) + 1));
      }
      pos += 1; // LZW minimum code size
      pos = skipSubBlocks(pos);
      continue;
    }
    return { width, height, hasMeaningfulAlpha: isGif89a };
  }
  return { width, height, hasMeaningfulAlpha: false };
}

const VALID_BMP_DIB_HEADER_SIZES = new Set([12, 40, 52, 56, 108, 124]);

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function readI32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)
  );
}

function inspectBmp(bytes: Uint8Array): {
  valid: boolean;
  width?: number;
  height?: number;
  hasAlphaChannel: boolean;
} {
  if (bytes.byteLength < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
    return { valid: false, hasAlphaChannel: false };
  }
  const dibSize = readU32LE(bytes, 14);
  if (!VALID_BMP_DIB_HEADER_SIZES.has(dibSize)) {
    return { valid: false, hasAlphaChannel: false };
  }
  if (dibSize === 12) {
    const width = readU16LE(bytes, 18);
    const height = readU16LE(bytes, 20);
    return {
      valid: width > 0 && height > 0,
      ...(width > 0 ? { width } : {}),
      ...(height > 0 ? { height } : {}),
      hasAlphaChannel: false,
    };
  }
  if (bytes.byteLength < 30) {
    return { valid: false, hasAlphaChannel: false };
  }
  const width = Math.abs(readI32LE(bytes, 18));
  const height = Math.abs(readI32LE(bytes, 22));
  const bitCount = readU16LE(bytes, 28);
  return {
    valid: width > 0 && height > 0,
    ...(width > 0 ? { width } : {}),
    ...(height > 0 ? { height } : {}),
    hasAlphaChannel: bitCount === 32,
  };
}

function detectIsoBmffImageFormat(bytes: Uint8Array): "avif" | "heic" | null {
  if (
    bytes.byteLength < 12 ||
    bytes[4] !== 0x66 || // 'f'
    bytes[5] !== 0x74 || // 't'
    bytes[6] !== 0x79 || // 'y'
    bytes[7] !== 0x70 // 'p'
  ) {
    return null;
  }
  const boxSize = readU32BE(bytes, 0);
  const end = Math.min(
    bytes.byteLength,
    boxSize >= 12 ? boxSize : bytes.byteLength,
    128,
  );
  const readFourcc = (offset: number) =>
    String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3],
    );
  const brands: string[] = [readFourcc(8)];
  for (let off = 16; off + 4 <= end; off += 4) {
    brands.push(readFourcc(off));
  }
  if (brands.some((b) => b === "avif" || b === "avis")) {
    return "avif";
  }
  if (
    brands.some(
      (b) =>
        b === "heic" ||
        b === "heix" ||
        b === "hevc" ||
        b === "hevx" ||
        b === "mif1" ||
        b === "msf1",
    )
  ) {
    return "heic";
  }
  return null;
}

/**
 * Inspect raw image/vector bytes to determine format, safe extension, and
 * whether meaningful alpha transparency or vector content is present.
 */
export function inspectImageBytes(
  bytes: Uint8Array,
  mimeHint?: string,
): InspectedImageMedia {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    // Fast path: in the embedded QuickJS-NG companion, delegate PNG header/ICC/alpha
    // inspection to compiled Go `image/png` (~15ms vs ~5-12s pure-JS fflate.Unzlib).
    const nativeInspect = (
      globalThis as {
        __NATIVE__?: {
          inspectImage?: (raw: Uint8Array, hint?: string) => string | null;
        };
      }
    ).__NATIVE__?.inspectImage;
    if (typeof nativeInspect === "function") {
      try {
        const jsonStr = nativeInspect(bytes, mimeHint ?? "image/png");
        if (jsonStr) {
          const parsed = JSON.parse(jsonStr) as {
            format?: string;
            width?: number;
            height?: number;
            hasAlphaChannel?: boolean;
            hasMeaningfulAlpha?: boolean;
            hasNonSrgbIcc?: boolean;
          };
          if (parsed && parsed.format === "png") {
            return {
              format: "png",
              mimeType: "image/png",
              extension: "png",
              isVector: false,
              hasAlphaChannel: Boolean(parsed.hasAlphaChannel),
              hasMeaningfulAlpha: Boolean(parsed.hasMeaningfulAlpha),
              hasNonSrgbIcc: Boolean(parsed.hasNonSrgbIcc),
              ...(typeof parsed.width === "number" && parsed.width > 0
                ? { width: parsed.width }
                : {}),
              ...(typeof parsed.height === "number" && parsed.height > 0
                ? { height: parsed.height }
                : {}),
            };
          }
        }
      } catch {
        // Fall back to pure-TS inspection below.
      }
    }
    const png = inspectPng(bytes);
    return {
      format: "png",
      mimeType: "image/png",
      extension: "png",
      isVector: false,
      hasAlphaChannel: png.hasAlphaChannel,
      hasMeaningfulAlpha: png.hasMeaningfulAlpha,
      hasNonSrgbIcc: png.hasNonSrgbIcc,
      ...(png.width !== undefined ? { width: png.width } : {}),
      ...(png.height !== undefined ? { height: png.height } : {}),
    };
  }

  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    const jpeg = inspectJpeg(bytes);
    return {
      format: "jpeg",
      mimeType: "image/jpeg",
      extension: "jpg",
      isVector: false,
      hasAlphaChannel: false,
      hasMeaningfulAlpha: false,
      hasNonSrgbIcc: jpeg.hasNonSrgbIcc,
      ...(jpeg.width !== undefined ? { width: jpeg.width } : {}),
      ...(jpeg.height !== undefined ? { height: jpeg.height } : {}),
    };
  }

  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const webp = inspectWebp(bytes);
    return {
      format: "webp",
      mimeType: "image/webp",
      extension: "webp",
      isVector: false,
      hasAlphaChannel: webp.hasAlpha,
      // Header flags alone cannot verify transparent pixels without WebP decoding;
      // keep false so opaque WebP edit outputs still run alignment & color correction.
      hasMeaningfulAlpha: false,
      hasNonSrgbIcc: webp.hasNonSrgbIcc,
      ...(webp.width !== undefined ? { width: webp.width } : {}),
      ...(webp.height !== undefined ? { height: webp.height } : {}),
    };
  }

  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46
  ) {
    const gif = inspectGif(bytes);
    return {
      format: "gif",
      mimeType: "image/gif",
      extension: "gif",
      isVector: false,
      hasAlphaChannel: true,
      hasMeaningfulAlpha: gif.hasMeaningfulAlpha,
      ...(gif.width ? { width: gif.width } : {}),
      ...(gif.height ? { height: gif.height } : {}),
    };
  }

  if (
    bytes.byteLength >= 8 &&
    ((bytes[0] === 0x49 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x2a &&
      bytes[3] === 0x00) ||
      (bytes[0] === 0x4d &&
        bytes[1] === 0x4d &&
        bytes[2] === 0x00 &&
        bytes[3] === 0x2a))
  ) {
    return {
      format: "tiff",
      mimeType: "image/tiff",
      extension: "tif",
      isVector: false,
      hasAlphaChannel: false,
      hasMeaningfulAlpha: false,
    };
  }

  const bmp = inspectBmp(bytes);
  if (bmp.valid) {
    return {
      format: "bmp",
      mimeType: "image/bmp",
      extension: "bmp",
      isVector: false,
      hasAlphaChannel: bmp.hasAlphaChannel,
      hasMeaningfulAlpha: false,
      ...(bmp.width !== undefined ? { width: bmp.width } : {}),
      ...(bmp.height !== undefined ? { height: bmp.height } : {}),
    };
  }

  const bmff = detectIsoBmffImageFormat(bytes);
  if (bmff === "avif") {
    return {
      format: "avif",
      mimeType: "image/avif",
      extension: "avif",
      isVector: false,
      hasAlphaChannel: true,
      hasMeaningfulAlpha: false,
    };
  }
  if (bmff === "heic") {
    return {
      format: "heic",
      mimeType: "image/heic",
      extension: "heic",
      isVector: false,
      hasAlphaChannel: true,
      hasMeaningfulAlpha: false,
    };
  }

  if (isSvgBytes(bytes) || mimeHint?.toLowerCase().includes("svg")) {
    const svgDims = inspectSvgQuickDimensions(bytes);
    return {
      format: "svg",
      mimeType: "image/svg+xml",
      extension: "svg",
      isVector: true,
      hasAlphaChannel: true,
      hasMeaningfulAlpha: true,
      ...(svgDims.width !== undefined ? { width: svgDims.width } : {}),
      ...(svgDims.height !== undefined ? { height: svgDims.height } : {}),
    };
  }

  return {
    format: "unknown",
    mimeType: mimeHint?.trim() || "image/png",
    extension: "png",
    isVector: false,
    hasAlphaChannel: false,
    hasMeaningfulAlpha: false,
  };
}

/**
 * Decode either a base64 `data:` URL or a URL-encoded/UTF-8 SVG `data:` URL.
 */
export function parseAnyDataUrl(input: string): DecodedDataUrl | null {
  const trimmed = input.trim();
  if (!/^data:/i.test(trimmed)) return null;
  const commaIdx = trimmed.indexOf(",");
  if (commaIdx < 5 || commaIdx > MAX_DATA_URL_HEADER_LEN) return null;

  const meta = trimmed.slice(5, commaIdx);
  const payload = trimmed.slice(commaIdx + 1);
  const rawParts = meta.split(";").map((p) => p.trim());
  const firstPart = (rawParts[0] ?? "").toLowerCase();
  const isFirstParam =
    !firstPart ||
    firstPart === "base64" ||
    firstPart === "utf8" ||
    firstPart === "utf-8" ||
    firstPart.startsWith("charset=");
  const mimeType = isFirstParam ? "image/png" : firstPart;
  if (
    !mimeType.startsWith("image/") &&
    mimeType !== "application/octet-stream"
  ) {
    return null;
  }
  const isBase64 = rawParts.some((p) => p.toLowerCase() === "base64");

  if (isBase64) {
    return {
      mimeType,
      bytes: base64ToUint8Array(
        payload,
        mimeType === "image/svg+xml" ? MAX_SVG_BYTES : undefined,
      ),
    };
  }

  // Only allow non-base64 UTF-8 / percent-encoded payloads for SVG data URLs.
  if (mimeType === "image/svg+xml") {
    if (payload.length > MAX_SVG_BYTES * 3) {
      throw new Error(
        `SVG exceeds maximum size limit (${MAX_SVG_BYTES / (1024 * 1024)} MB)`,
      );
    }
    let decodedText: string;
    try {
      decodedText = decodeURIComponent(payload);
    } catch {
      // Tolerate unescaped '%' (e.g., width="100%") mixed with valid '%23' escapes.
      decodedText = payload.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
        try {
          return decodeURIComponent(seq);
        } catch {
          return seq;
        }
      });
    }
    if (decodedText.length > MAX_SVG_BYTES) {
      throw new Error(
        `SVG exceeds maximum size limit (${MAX_SVG_BYTES / (1024 * 1024)} MB)`,
      );
    }
    return {
      mimeType,
      bytes: encodeUtf8String(decodedText),
    };
  }

  return null;
}

export function chooseFitModeForMedia(
  media: Pick<
    InspectedImageMedia,
    "isVector" | "hasMeaningfulAlpha" | "width" | "height"
  > | null | undefined,
  region: { width: number; height: number },
): "exact" | "contain" | "cover" {
  if (!media || (!media.isVector && !media.hasMeaningfulAlpha)) {
    return "cover";
  }
  if (
    media.width &&
    media.height &&
    media.width > 0 &&
    media.height > 0 &&
    region.width > 0 &&
    region.height > 0
  ) {
    const mediaAspect = media.width / media.height;
    const regionAspect = region.width / region.height;
    if (Math.abs(mediaAspect / regionAspect - 1) < 0.015) {
      return "exact";
    }
  }
  return "contain";
}

/**
 * Detect obviously corrupted or non-image HTTP payloads (e.g., all-zero
 * buffers from broken stream reads or 200 OK HTML/JSON error pages) before
 * writing a misleading `.png` temp file for Photoshop `placeEvent`.
 */
export function detectCorruptOrNonImagePayload(
  bytes: Uint8Array,
  media: InspectedImageMedia,
): string | null {
  if (media.format !== "unknown" || bytes.byteLength === 0) {
    return null;
  }
  if (bytes.byteLength >= 16) {
    let allZero = true;
    for (let i = 0; i < bytes.byteLength; i += 1) {
      if (bytes[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      return "Downloaded image payload is corrupted (all-zero buffer)";
    }
  }
  const headLen = Math.min(bytes.byteLength, 256);
  let hasNul = false;
  for (let i = 0; i < headLen; i += 1) {
    if (bytes[i] === 0) {
      hasNul = true;
      break;
    }
  }
  if (!hasNul && bytes.byteLength >= 8) {
    const trimmed = decodeUtf8Bytes(bytes.subarray(0, headLen), false)
      .replace(/^\ufeff/, "")
      .trimStart();
    if (/^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(trimmed)) {
      return "Image source returned an HTML page instead of an image";
    }
    if (/^\{\s*"[^"]+"\s*:/.test(trimmed)) {
      return "Image source returned JSON instead of an image";
    }
  }
  return null;
}

/**
 * Inspect bytes and prepare them safely for Photoshop placement:
 * - SVG payloads are sanitized in-place with normalized dimensions.
 * - Untagged raster PNG/JPEG/WebP payloads receive a lossless sRGB color tag
 *   so wide-gamut / CMYK documents perform accurate ACE color conversion.
 */
export function prepareMediaBytesForPlacement(
  rawBytes: Uint8Array,
  mimeHint?: string,
): { bytes: Uint8Array; media: InspectedImageMedia } {
  const inspected = inspectImageBytes(rawBytes, mimeHint);
  if (!inspected.isVector) {
    return {
      bytes: ensureSrgbColorTag(rawBytes, inspected.format),
      media: inspected,
    };
  }
  const sanitized = sanitizeSvgBytes(rawBytes);
  return {
    bytes: sanitized.bytes,
    media: {
      ...inspected,
      width: sanitized.width,
      height: sanitized.height,
    },
  };
}
