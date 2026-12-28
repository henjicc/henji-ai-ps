import { zlibSync } from "fflate";
import { isSvgBytes } from "../../core/media/svg-sanitize";

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_DEFLATE_BLOCK = 65535;
const MOD_ADLER = 65521;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array, start = 0, length = bytes.length - start): number {
  let crc = 0xffffffff;
  const end = start + length;
  for (let i = start; i < end; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// 13-byte PNG `sRGB` chunk (rendering intent 0 = Perceptual) for RGB/RGBA outputs.
// Omitted for 1-channel grayscale masks so Photoshop treats them as neutral grayscale.
const PNG_SRGB_CHUNK = (() => {
  const chunk = new Uint8Array(13);
  chunk[3] = 1;
  chunk[4] = 0x73; // 's'
  chunk[5] = 0x52; // 'R'
  chunk[6] = 0x47; // 'G'
  chunk[7] = 0x42; // 'B'
  chunk[8] = 0x00; // Perceptual
  const checksum = crc32(chunk, 4, 5);
  chunk[9] = (checksum >>> 24) & 0xff;
  chunk[10] = (checksum >>> 16) & 0xff;
  chunk[11] = (checksum >>> 8) & 0xff;
  chunk[12] = checksum & 0xff;
  return chunk;
})();

function writeU32BE(out: Uint8Array, offset: number, value: number): void {
  out[offset] = (value >>> 24) & 0xff;
  out[offset + 1] = (value >>> 16) & 0xff;
  out[offset + 2] = (value >>> 8) & 0xff;
  out[offset + 3] = value & 0xff;
}

function writeU16LE(out: Uint8Array, offset: number, value: number): void {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
}

function writeChunkHeader(
  out: Uint8Array,
  offset: number,
  type: string,
  dataLength: number,
): number {
  writeU32BE(out, offset, dataLength);
  out[offset + 4] = type.charCodeAt(0);
  out[offset + 5] = type.charCodeAt(1);
  out[offset + 6] = type.charCodeAt(2);
  out[offset + 7] = type.charCodeAt(3);
  return offset + 8;
}

interface NativeFastCodec {
  encodePng?: (
    pixels: Uint8Array,
    width: number,
    height: number,
    channels: number,
    level: number,
  ) => Uint8Array | null;
  bytesToBase64?: (bytes: Uint8Array) => string;
  base64ToBytes?: (b64: string, maxBytes?: number) => Uint8Array;
}

function getNativeFastCodec(): NativeFastCodec | undefined {
  return (globalThis as unknown as { __NATIVE__?: NativeFastCodec }).__NATIVE__;
}

/**
 * Pure TypeScript, zero-dependency lossless PNG encoder (uncompressed stored
 * DEFLATE blocks inside a standard zlib stream). Safe in Adobe UXP without
 * Canvas, WebCodecs, or Node Buffer.
 */
export function encodePng(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3 | 4,
): Uint8Array {
  validatePngInputs(pixels, width, height, channels);
  const nativeEncode = getNativeFastCodec()?.encodePng;
  if (typeof nativeEncode === "function") {
    const fast = nativeEncode(pixels, width, height, channels, 0);
    if (fast && fast.byteLength > 0) {
      return fast;
    }
  }

  const colorType = channels === 1 ? 0 : channels === 3 ? 2 : 6;
  const rowStride = width * channels;
  const scanlineStride = rowStride + 1;
  const rawLen = height * scanlineStride;
  const blockCount = Math.max(1, Math.ceil(rawLen / MAX_DEFLATE_BLOCK));
  const zlibLen = 2 + rawLen + blockCount * 5 + 4;

  const includeSrgb = channels === 3 || channels === 4;
  const srgbLen = includeSrgb ? PNG_SRGB_CHUNK.byteLength : 0;
  const totalLen = 8 + (12 + 13) + srgbLen + (12 + zlibLen) + 12;
  const out = new Uint8Array(totalLen);
  let pos = 0;

  // 1. PNG signature
  out.set(PNG_SIGNATURE, pos);
  pos += 8;

  // 2. IHDR chunk
  const ihdrTypeStart = pos + 4;
  pos = writeChunkHeader(out, pos, "IHDR", 13);
  writeU32BE(out, pos, width);
  writeU32BE(out, pos + 4, height);
  out[pos + 8] = 8; // bit depth
  out[pos + 9] = colorType;
  out[pos + 10] = 0; // compression method: deflate
  out[pos + 11] = 0; // filter method: adaptive
  out[pos + 12] = 0; // interlace method: none
  pos += 13;
  writeU32BE(out, pos, crc32(out, ihdrTypeStart, 4 + 13));
  pos += 4;

  // 2b. sRGB chunk for RGB/RGBA outputs so wide-gamut Photoshop documents preserve colors
  if (includeSrgb) {
    out.set(PNG_SRGB_CHUNK, pos);
    pos += srgbLen;
  }

  // 3. IDAT chunk (zlib header + stored deflate blocks + Adler-32)
  const idatTypeStart = pos + 4;
  pos = writeChunkHeader(out, pos, "IDAT", zlibLen);

  // Zlib header: CMF=0x78 (deflate, 32K window), FLG=0x01 (FCHECK makes 0x7801 % 31 === 0)
  out[pos] = 0x78;
  out[pos + 1] = 0x01;
  pos += 2;

  let s1 = 1;
  let s2 = 0;
  let rawRemaining = rawLen;
  let row = 0;
  let col = -1; // -1 signals the leading filter byte (0x00 = None) of the current row

  for (let blockIdx = 0; blockIdx < blockCount; blockIdx += 1) {
    const blockLen = Math.min(MAX_DEFLATE_BLOCK, rawRemaining);
    const isFinal = blockIdx === blockCount - 1;
    out[pos] = isFinal ? 0x01 : 0x00; // BFINAL + BTYPE=00 (stored)
    writeU16LE(out, pos + 1, blockLen);
    writeU16LE(out, pos + 3, ~blockLen & 0xffff);
    pos += 5;

    let blockRemaining = blockLen;
    while (blockRemaining > 0) {
      if (col === -1) {
        out[pos] = 0x00; // Filter type 0 (None)
        // s1 += 0 -> unchanged
        s2 = (s2 + s1) % MOD_ADLER;
        pos += 1;
        blockRemaining -= 1;
        col = 0;
      } else {
        const copyLen = Math.min(blockRemaining, rowStride - col);
        const srcStart = row * rowStride + col;
        out.set(pixels.subarray(srcStart, srcStart + copyLen), pos);

        // Update Adler-32 in bounded batches so intermediate sums stay small.
        let idx = srcStart;
        const srcEnd = srcStart + copyLen;
        while (idx < srcEnd) {
          const batchEnd = Math.min(srcEnd, idx + 4096);
          for (; idx < batchEnd; idx += 1) {
            s1 += pixels[idx];
            s2 += s1;
          }
          s1 %= MOD_ADLER;
          s2 %= MOD_ADLER;
        }

        pos += copyLen;
        blockRemaining -= copyLen;
        col += copyLen;
        if (col === rowStride) {
          row += 1;
          col = -1;
        }
      }
    }

    rawRemaining -= blockLen;
  }

  const adler32 = ((s2 << 16) | s1) >>> 0;
  writeU32BE(out, pos, adler32);
  pos += 4;
  writeU32BE(out, pos, crc32(out, idatTypeStart, 4 + zlibLen));
  pos += 4;

  // 4. IEND chunk
  const iendTypeStart = pos + 4;
  pos = writeChunkHeader(out, pos, "IEND", 0);
  writeU32BE(out, pos, crc32(out, iendTypeStart, 4));

  return out;
}

function buildSubFilteredScanlines(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3 | 4,
): Uint8Array {
  const rowStride = width * channels;
  const scanlineStride = rowStride + 1;
  const filtered = new Uint8Array(height * scanlineStride);

  // PNG Filter Type 1 (Sub): Raw(x) - Raw(x - bpp) mod 256
  if (channels === 3) {
    for (let y = 0; y < height; y += 1) {
      const srcRow = y * rowStride;
      const dstRow = y * scanlineStride;
      filtered[dstRow] = 1;
      filtered[dstRow + 1] = pixels[srcRow];
      filtered[dstRow + 2] = pixels[srcRow + 1];
      filtered[dstRow + 3] = pixels[srcRow + 2];
      for (let x = 3; x < rowStride; x += 3) {
        const s = srcRow + x;
        const d = dstRow + 1 + x;
        filtered[d] = (pixels[s] - pixels[s - 3]) & 0xff;
        filtered[d + 1] = (pixels[s + 1] - pixels[s - 2]) & 0xff;
        filtered[d + 2] = (pixels[s + 2] - pixels[s - 1]) & 0xff;
      }
    }
  } else if (channels === 4) {
    for (let y = 0; y < height; y += 1) {
      const srcRow = y * rowStride;
      const dstRow = y * scanlineStride;
      filtered[dstRow] = 1;
      filtered[dstRow + 1] = pixels[srcRow];
      filtered[dstRow + 2] = pixels[srcRow + 1];
      filtered[dstRow + 3] = pixels[srcRow + 2];
      filtered[dstRow + 4] = pixels[srcRow + 3];
      for (let x = 4; x < rowStride; x += 4) {
        const s = srcRow + x;
        const d = dstRow + 1 + x;
        filtered[d] = (pixels[s] - pixels[s - 4]) & 0xff;
        filtered[d + 1] = (pixels[s + 1] - pixels[s - 3]) & 0xff;
        filtered[d + 2] = (pixels[s + 2] - pixels[s - 2]) & 0xff;
        filtered[d + 3] = (pixels[s + 3] - pixels[s - 1]) & 0xff;
      }
    }
  } else {
    for (let y = 0; y < height; y += 1) {
      const srcRow = y * rowStride;
      const dstRow = y * scanlineStride;
      filtered[dstRow] = 1;
      filtered[dstRow + 1] = pixels[srcRow];
      for (let x = 1; x < rowStride; x += 1) {
        filtered[dstRow + 1 + x] = (pixels[srcRow + x] - pixels[srcRow + x - 1]) & 0xff;
      }
    }
  }
  return filtered;
}

function assembleCompressedPng(
  compressed: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3 | 4,
): Uint8Array {
  const colorType = channels === 1 ? 0 : channels === 3 ? 2 : 6;
  const includeSrgb = channels === 3 || channels === 4;
  const srgbLen = includeSrgb ? PNG_SRGB_CHUNK.byteLength : 0;
  const totalLen = 8 + (12 + 13) + srgbLen + (12 + compressed.byteLength) + 12;
  const out = new Uint8Array(totalLen);
  let pos = 0;

  out.set(PNG_SIGNATURE, pos);
  pos += 8;

  const ihdrTypeStart = pos + 4;
  pos = writeChunkHeader(out, pos, "IHDR", 13);
  writeU32BE(out, pos, width);
  writeU32BE(out, pos + 4, height);
  out[pos + 8] = 8;
  out[pos + 9] = colorType;
  out[pos + 10] = 0;
  out[pos + 11] = 0;
  out[pos + 12] = 0;
  pos += 13;
  writeU32BE(out, pos, crc32(out, ihdrTypeStart, 4 + 13));
  pos += 4;

  if (includeSrgb) {
    out.set(PNG_SRGB_CHUNK, pos);
    pos += srgbLen;
  }

  const idatTypeStart = pos + 4;
  pos = writeChunkHeader(out, pos, "IDAT", compressed.byteLength);
  out.set(compressed, pos);
  pos += compressed.byteLength;
  writeU32BE(out, pos, crc32(out, idatTypeStart, 4 + compressed.byteLength));
  pos += 4;

  const iendTypeStart = pos + 4;
  pos = writeChunkHeader(out, pos, "IEND", 0);
  writeU32BE(out, pos, crc32(out, iendTypeStart, 4));

  return out;
}

function validatePngInputs(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3 | 4,
): void {
  if (!Number.isInteger(width) || width <= 0) {
    throw new RangeError(`PNG width must be a positive integer, got ${width}`);
  }
  if (!Number.isInteger(height) || height <= 0) {
    throw new RangeError(
      `PNG height must be a positive integer, got ${height}`,
    );
  }
  if (channels !== 1 && channels !== 3 && channels !== 4) {
    throw new RangeError(
      `PNG channels must be 1, 3, or 4, got ${String(channels)}`,
    );
  }
  const expectedBytes = width * height * channels;
  if (pixels.byteLength !== expectedBytes) {
    throw new RangeError(
      `PNG pixel buffer length mismatch: expected ${expectedBytes}, got ${pixels.byteLength}`,
    );
  }
}

/**
 * Pure TypeScript lossless PNG encoder with PNG Sub row filtering and fflate
 * zlib compression. Produces compact RGBA/RGB/Grayscale PNGs suitable for
 * cloud uploads (e.g. AI Upscale, Erase masks, and layer exports) in UXP.
 */
export function encodeCompressedPng(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3 | 4,
  level: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 = 6,
): Uint8Array {
  validatePngInputs(pixels, width, height, channels);
  const nativeEncode = getNativeFastCodec()?.encodePng;
  if (typeof nativeEncode === "function") {
    const fast = nativeEncode(pixels, width, height, channels, level);
    if (fast && fast.byteLength > 0) {
      return fast;
    }
  }
  const filtered = buildSubFilteredScanlines(pixels, width, height, channels);
  const compressed = zlibSync(filtered, { level });
  return assembleCompressedPng(compressed, width, height, channels);
}

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const BASE64_DECODE_TABLE = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  // Support URL-safe base64 variants cleanly as well.
  table["-".charCodeAt(0)] = 62;
  table["_".charCodeAt(0)] = 63;
  return table;
})();

/**
 * Pure JS Base64 encoder safe for arbitrarily large Uint8Array buffers in UXP
 * (no Node Buffer, no btoa/String.fromCharCode spread stack overflow).
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  if (len === 0) return "";
  const nativeEnc = getNativeFastCodec()?.bytesToBase64;
  if (typeof nativeEnc === "function") {
    return nativeEnc(bytes);
  }

  const chunks: string[] = [];
  const CHUNK_BYTES = 24_576; // multiple of 3 for clean chunking
  for (let start = 0; start < len; start += CHUNK_BYTES) {
    const end = Math.min(len, start + CHUNK_BYTES);
    let out = "";
    let i = start;
    while (i + 2 < end) {
      const triplet = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      out +=
        BASE64_ALPHABET[(triplet >>> 18) & 0x3f] +
        BASE64_ALPHABET[(triplet >>> 12) & 0x3f] +
        BASE64_ALPHABET[(triplet >>> 6) & 0x3f] +
        BASE64_ALPHABET[triplet & 0x3f];
      i += 3;
    }
    const rem = end - i;
    if (rem === 1) {
      const b0 = bytes[i];
      out +=
        BASE64_ALPHABET[(b0 >>> 2) & 0x3f] +
        BASE64_ALPHABET[(b0 << 4) & 0x3f] +
        "==";
    } else if (rem === 2) {
      const pair = (bytes[i] << 8) | bytes[i + 1];
      out +=
        BASE64_ALPHABET[(pair >>> 10) & 0x3f] +
        BASE64_ALPHABET[(pair >>> 4) & 0x3f] +
        BASE64_ALPHABET[(pair << 2) & 0x3f] +
        "=";
    }
    chunks.push(out);
  }
  return chunks.join("");
}

export function uint8ArrayToDataUrl(
  bytes: Uint8Array,
  mimeType = "image/png",
): string {
  const safeMime = mimeType.trim() || "image/png";
  return `data:${safeMime};base64,${uint8ArrayToBase64(bytes)}`;
}

const DEFAULT_MAX_BASE64_BYTES = 128 * 1024 * 1024;
const MAX_DATA_URL_HEADER_LEN = 512;

export function parseDataUrl(
  input: string,
  maxBytes = DEFAULT_MAX_BASE64_BYTES,
): { mimeType: string; bytes: Uint8Array } | null {
  const trimmed = input.trim();
  if (!/^data:/i.test(trimmed)) return null;
  const commaIdx = trimmed.indexOf(",");
  if (commaIdx < 5 || commaIdx > MAX_DATA_URL_HEADER_LEN) return null;
  const header = trimmed.slice(5, commaIdx);
  const match = /^([^;,]+)?;base64$/i.exec(header);
  if (!match) return null;
  const mimeType = match[1]?.trim() || "image/png";
  return {
    mimeType,
    bytes: base64ToUint8Array(trimmed.slice(commaIdx + 1), maxBytes),
  };
}

/**
 * Pure JS Base64 / data-URL decoder (no Node Buffer or atob assumptions).
 */
export function base64ToUint8Array(
  base64OrDataUrl: string,
  maxBytes = DEFAULT_MAX_BASE64_BYTES,
): Uint8Array {
  const trimmed = base64OrDataUrl.trim();
  let body = trimmed;
  if (/^data:/i.test(trimmed)) {
    const commaIdx = trimmed.indexOf(",");
    if (commaIdx >= 5 && commaIdx <= MAX_DATA_URL_HEADER_LEN) {
      const header = trimmed.slice(5, commaIdx);
      if (/^[^;,]*;base64$/i.test(header)) {
        body = trimmed.slice(commaIdx + 1);
      }
    }
  }
  // Bound raw character length before stripping whitespace to avoid large intermediate copies.
  const maxBodyChars = Math.ceil((maxBytes * 4) / 3) * 2 + 1024;
  if (body.length > maxBodyChars) {
    throw new Error(`Base64 payload exceeds maximum size (${maxBytes} bytes)`);
  }
  const nativeDec = getNativeFastCodec()?.base64ToBytes;
  if (typeof nativeDec === "function") {
    return nativeDec(body, maxBytes);
  }
  const raw = body.replace(/\s+/g, "");
  if (raw.length === 0) return new Uint8Array(0);
  if (raw.length % 4 === 1) {
    throw new Error("Invalid base64 input length");
  }

  let padding = 0;
  if (raw.endsWith("==")) padding = 2;
  else if (raw.endsWith("=")) padding = 1;

  const effectiveLen = raw.length - padding;
  const paddedLen = Math.ceil(raw.length / 4) * 4;
  const outputLen =
    Math.floor((paddedLen * 3) / 4) - padding - (paddedLen - raw.length);
  if (outputLen > maxBytes) {
    throw new Error(`Base64 payload exceeds maximum size (${maxBytes} bytes)`);
  }
  const out = new Uint8Array(Math.max(0, outputLen));

  let outIdx = 0;
  let acc = 0;
  let bits = 0;

  for (let i = 0; i < effectiveLen; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 128) {
      throw new Error("Invalid non-ASCII character in base64 input");
    }
    const val = BASE64_DECODE_TABLE[code];
    if (val === -1) {
      throw new Error(`Invalid character in base64 input at index ${i}`);
    }
    acc = (acc << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (outIdx < out.length) {
        out[outIdx] = (acc >>> bits) & 0xff;
        outIdx += 1;
      }
    }
  }

  return outIdx === out.length ? out : out.subarray(0, outIdx);
}

/**
 * Detect common image MIME types from leading magic bytes.
 */
export function detectImageMimeType(bytes: Uint8Array): string {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46
  ) {
    return "image/gif";
  }
  if (isSvgBytes(bytes)) {
    return "image/svg+xml";
  }
  return "image/png";
}
