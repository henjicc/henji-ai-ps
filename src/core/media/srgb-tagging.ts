/**
 * Lossless sRGB color profile tagging for untagged raster images before
 * Photoshop `placeEvent` placement.
 *
 * Most AI image models and ComfyUI pipelines output sRGB pixel values without
 * an embedded ICC profile or PNG `sRGB` chunk. When placed into a wide-gamut
 * (Display P3 / Adobe RGB / ProPhoto RGB) or CMYK Photoshop document, untagged
 * images are interpreted directly in the working space instead of converted,
 * causing systematic oversaturation or hue shifts.
 *
 * Tagging strictly untagged RGB images lets Photoshop's native ACE engine
 * perform exact ICC gamut mapping on placement, while leaving already-tagged
 * images, grayscale/CMYK assets, and existing color-correction logic untouched.
 */

import { crc32 } from "../../infrastructure/comfyui/png-encoder";
import type { InspectedMediaFormat } from "./image-inspection";

const ICC_JPEG_SIGNATURE = new Uint8Array([
  0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00,
]); // "ICC_PROFILE\0"

const PNG_SRGB_CHUNK = (() => {
  // 13-byte PNG `sRGB` chunk: length=1, type="sRGB", rendering intent=0 (Perceptual), CRC32
  const chunk = new Uint8Array(13);
  chunk[3] = 1;
  chunk[4] = 0x73; // 's'
  chunk[5] = 0x52; // 'R'
  chunk[6] = 0x47; // 'G'
  chunk[7] = 0x42; // 'B'
  chunk[8] = 0x00; // Perceptual intent
  const checksum = crc32(chunk, 4, 5);
  chunk[9] = (checksum >>> 24) & 0xff;
  chunk[10] = (checksum >>> 16) & 0xff;
  chunk[11] = (checksum >>> 8) & 0xff;
  chunk[12] = checksum & 0xff;
  return chunk;
})();

function writeU16BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 8) & 0xff;
  buf[offset + 1] = value & 0xff;
}

function writeU32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function writeU32LE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
  buf[offset + 3] = (value >>> 24) & 0xff;
}

function readU16BE(buf: Uint8Array, offset: number): number {
  return (buf[offset] << 8) | buf[offset + 1];
}

function readU32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] |
      (buf[offset + 1] << 8) |
      (buf[offset + 2] << 16) |
      (buf[offset + 3] << 24)) >>>
    0
  );
}

function writeAscii(buf: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    buf[offset + i] = text.charCodeAt(i) & 0x7f;
  }
}

function toS15Fixed16(value: number): number {
  return Math.round(value * 65536) >>> 0;
}

function buildXyzTag(x: number, y: number, z: number): Uint8Array {
  const tag = new Uint8Array(20);
  writeAscii(tag, 0, "XYZ ");
  writeU32BE(tag, 8, x);
  writeU32BE(tag, 12, y);
  writeU32BE(tag, 16, z);
  return tag;
}

function buildDescTag(name: string): Uint8Array {
  const asciiLen = name.length + 1;
  // ICC v2 textDescriptionType: 12-byte header + NUL-terminated ASCII + 8-byte Unicode + 70-byte ScriptCode block
  const tag = new Uint8Array(12 + asciiLen + 8 + 70);
  writeAscii(tag, 0, "desc");
  writeU32BE(tag, 8, asciiLen);
  writeAscii(tag, 12, name);
  return tag;
}

function buildTextTag(text: string): Uint8Array {
  const tag = new Uint8Array(8 + text.length + 1);
  writeAscii(tag, 0, "text");
  writeAscii(tag, 8, text);
  return tag;
}

function buildChadTag(matrix: readonly number[]): Uint8Array {
  const tag = new Uint8Array(8 + matrix.length * 4);
  writeAscii(tag, 0, "sf32");
  for (let i = 0; i < matrix.length; i += 1) {
    writeU32BE(tag, 8 + i * 4, toS15Fixed16(matrix[i]));
  }
  return tag;
}

function buildSrgbCurvTag(): Uint8Array {
  // 256-entry 16-bit LUT maps every 8-bit channel value 0..255 with zero interpolation error.
  const count = 256;
  const tag = new Uint8Array(12 + count * 2);
  writeAscii(tag, 0, "curv");
  writeU32BE(tag, 8, count);
  for (let i = 0; i < count; i += 1) {
    const u = i / 255;
    const linear =
      u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
    writeU16BE(tag, 12 + i * 2, Math.round(linear * 65535));
  }
  return tag;
}

let cachedSrgbIccProfile: Uint8Array | null = null;

/**
 * Build (and cache) a compact, ICC v2.1.0 spec-compliant `sRGB IEC61966-2.1`
 * Display RGB profile (~1 KB) using exact Bradford-adapted D50 primaries and
 * a 256-entry 16-bit piecewise sRGB TRC LUT.
 */
export function buildSrgbIccProfile(): Uint8Array {
  if (cachedSrgbIccProfile) return cachedSrgbIccProfile;

  // D50 PCS illuminant (ICC standard fixed-point s15Fixed16 values)
  const D50_X = 0x0000f6d6;
  const D50_Y = 0x00010000;
  const D50_Z = 0x0000d32d;

  // Bradford D65->D50 adapted sRGB primaries summing strictly to D50 (X=0xF6D6, Y=0x10000, Z=0xD32D)
  const descData = buildDescTag("sRGB IEC61966-2.1");
  const cprtData = buildTextTag("Public Domain");
  const wtptData = buildXyzTag(D50_X, D50_Y, D50_Z);
  const bkptData = buildXyzTag(0, 0, 0);
  const rXyzData = buildXyzTag(0x00006fa0, 0x000038f5, 0x0000038f);
  const gXyzData = buildXyzTag(0x00006296, 0x0000b787, 0x000018da);
  const bXyzData = buildXyzTag(0x000024a0, 0x00000f84, 0x0000b6c4);
  const chadData = buildChadTag([
    1.047886, 0.022919, -0.050216,
    0.029582, 0.990484, -0.017079,
    -0.009252, 0.015073, 0.751678,
  ]);
  const trcData = buildSrgbCurvTag();

  const tagPayloads: Array<{ sig: string; data: Uint8Array }> = [
    { sig: "desc", data: descData },
    { sig: "cprt", data: cprtData },
    { sig: "wtpt", data: wtptData },
    { sig: "bkpt", data: bkptData },
    { sig: "rXYZ", data: rXyzData },
    { sig: "gXYZ", data: gXyzData },
    { sig: "bXYZ", data: bXyzData },
    { sig: "chad", data: chadData },
    { sig: "rTRC", data: trcData },
    { sig: "gTRC", data: trcData },
    { sig: "bTRC", data: trcData },
  ];

  const headerSize = 128;
  const tagTableSize = 4 + tagPayloads.length * 12;
  const dataOffsetStart = headerSize + tagTableSize;

  const uniqueData = new Map<Uint8Array, number>();
  let cursor = dataOffsetStart;
  const tagRecords: Array<{ sig: string; offset: number; size: number }> = [];
  for (const entry of tagPayloads) {
    let offset = uniqueData.get(entry.data);
    if (offset === undefined) {
      offset = cursor;
      uniqueData.set(entry.data, offset);
      cursor += (entry.data.byteLength + 3) & ~3;
    }
    tagRecords.push({ sig: entry.sig, offset, size: entry.data.byteLength });
  }

  const profile = new Uint8Array(cursor);
  // ICC v2.1.0 header
  writeU32BE(profile, 0, cursor);
  profile[8] = 0x02;
  profile[9] = 0x10;
  writeAscii(profile, 12, "mntr");
  writeAscii(profile, 16, "RGB ");
  writeAscii(profile, 20, "XYZ ");
  writeU16BE(profile, 24, 2026);
  writeU16BE(profile, 26, 1);
  writeU16BE(profile, 28, 1);
  writeAscii(profile, 36, "acsp");
  writeU32BE(profile, 68, D50_X);
  writeU32BE(profile, 72, D50_Y);
  writeU32BE(profile, 76, D50_Z);

  // Tag table
  writeU32BE(profile, headerSize, tagRecords.length);
  for (let i = 0; i < tagRecords.length; i += 1) {
    const rec = tagRecords[i];
    const base = headerSize + 4 + i * 12;
    writeAscii(profile, base, rec.sig);
    writeU32BE(profile, base + 4, rec.offset);
    writeU32BE(profile, base + 8, rec.size);
  }

  // Unique tag data blocks (4-byte aligned)
  for (const [data, offset] of uniqueData) {
    profile.set(data, offset);
  }

  cachedSrgbIccProfile = profile;
  return profile;
}

/** Return the canonical 13-byte PNG `sRGB` chunk (Perceptual intent, valid CRC). */
export function getPngSrgbChunk(): Uint8Array {
  return PNG_SRGB_CHUNK;
}

/**
 * Losslessly insert a PNG `sRGB` chunk immediately after `IHDR` when the PNG
 * is a structurally valid RGB/RGBA/Indexed image with no existing color
 * metadata (`iCCP`, `sRGB`, `cICP`, `cHRM`, `gAMA`).
 */
export function ensureSrgbTagForPng(bytes: Uint8Array): Uint8Array {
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
    return bytes;
  }

  let ihdrEnd = -1;
  let colorType = -1;
  let hasIdat = false;
  let pos = 8;

  while (pos + 12 <= bytes.byteLength) {
    const length = readU32BE(bytes, pos);
    const type = String.fromCharCode(
      bytes[pos + 4],
      bytes[pos + 5],
      bytes[pos + 6],
      bytes[pos + 7],
    );
    const dataStart = pos + 8;
    const nextPos = dataStart + length + 4;
    if (nextPos > bytes.byteLength) return bytes;

    if (type === "IHDR") {
      if (length < 13 || ihdrEnd !== -1) return bytes;
      colorType = bytes[dataStart + 9];
      ihdrEnd = nextPos;
      // Leave Grayscale (0) and Grayscale+Alpha (4) untouched.
      if (colorType !== 2 && colorType !== 3 && colorType !== 6) {
        return bytes;
      }
    } else if (
      type === "iCCP" ||
      type === "sRGB" ||
      type === "cICP" ||
      type === "cHRM" ||
      type === "gAMA"
    ) {
      return bytes;
    } else if (type === "IDAT") {
      hasIdat = true;
      break;
    } else if (type === "IEND") {
      break;
    }
    pos = nextPos;
  }

  if (ihdrEnd < 0 || !hasIdat) return bytes;

  const out = new Uint8Array(bytes.byteLength + PNG_SRGB_CHUNK.byteLength);
  out.set(bytes.subarray(0, ihdrEnd), 0);
  out.set(PNG_SRGB_CHUNK, ihdrEnd);
  out.set(bytes.subarray(ihdrEnd), ihdrEnd + PNG_SRGB_CHUNK.byteLength);
  return out;
}

function startsWithBytes(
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

/**
 * Losslessly insert a JPEG `APP2 ICC_PROFILE` sRGB segment into an untagged
 * 3-component RGB/YCbCr JPEG. Leaves already-tagged JPEGs, grayscale/CMYK
 * JPEGs, and truncated/malformed buffers untouched.
 */
export function ensureSrgbTagForJpeg(bytes: Uint8Array): Uint8Array {
  if (
    bytes.byteLength < 16 ||
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8 ||
    bytes[2] !== 0xff
  ) {
    return bytes;
  }

  let pos = 2;
  let insertOffset = 2;
  let seenFirstMarker = false;
  let sofComponents = -1;
  let seenSos = false;

  while (pos + 1 < bytes.byteLength) {
    while (pos < bytes.byteLength && bytes[pos] === 0xff) {
      pos += 1;
    }
    if (pos >= bytes.byteLength) return bytes;
    const marker = bytes[pos];
    pos += 1;

    if (marker === 0xd9) {
      break;
    }
    if (marker === 0xda) {
      seenSos = true;
      break;
    }
    // Standalone markers without a 2-byte length field (TEM / RST0..RST7 / SOI)
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }

    if (pos + 2 > bytes.byteLength) return bytes;
    const segmentLen = readU16BE(bytes, pos);
    if (segmentLen < 2 || pos + segmentLen > bytes.byteLength) return bytes;

    const payloadStart = pos + 2;
    const nextPos = pos + segmentLen;

    // Keep leading APP0 (JFIF) immediately after SOI per JFIF specification.
    if (!seenFirstMarker) {
      seenFirstMarker = true;
      if (marker === 0xe0) {
        insertOffset = nextPos;
      }
    }

    // Preserve any existing embedded ICC profile.
    if (
      marker === 0xe2 &&
      startsWithBytes(bytes, payloadStart, ICC_JPEG_SIGNATURE)
    ) {
      return bytes;
    }

    // Capture channel count from SOF frame header (Baseline / Extended / Progressive / Lossless).
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (payloadStart + 6 <= nextPos) {
        sofComponents = bytes[payloadStart + 5];
      }
    }

    pos = nextPos;
  }

  if (!seenSos || sofComponents !== 3) {
    return bytes;
  }

  const icc = buildSrgbIccProfile();
  const app2PayloadLen = 2 + ICC_JPEG_SIGNATURE.byteLength + 2 + icc.byteLength;
  const app2Segment = new Uint8Array(2 + app2PayloadLen);
  app2Segment[0] = 0xff;
  app2Segment[1] = 0xe2;
  writeU16BE(app2Segment, 2, app2PayloadLen);
  app2Segment.set(ICC_JPEG_SIGNATURE, 4);
  app2Segment[4 + ICC_JPEG_SIGNATURE.byteLength] = 1; // sequence number 1
  app2Segment[5 + ICC_JPEG_SIGNATURE.byteLength] = 1; // total markers 1
  app2Segment.set(icc, 6 + ICC_JPEG_SIGNATURE.byteLength);

  const out = new Uint8Array(bytes.byteLength + app2Segment.byteLength);
  out.set(bytes.subarray(0, insertOffset), 0);
  out.set(app2Segment, insertOffset);
  out.set(bytes.subarray(insertOffset), insertOffset + app2Segment.byteLength);
  return out;
}

function buildRiffChunk(fourcc: string, payload: Uint8Array): Uint8Array {
  const pad = payload.byteLength & 1;
  const chunk = new Uint8Array(8 + payload.byteLength + pad);
  writeAscii(chunk, 0, fourcc);
  writeU32LE(chunk, 4, payload.byteLength);
  chunk.set(payload, 8);
  return chunk;
}

function parseSimpleVp8Size(
  payload: Uint8Array,
): { width: number; height: number } | null {
  if (payload.byteLength < 10) return null;
  // Keyframe bit (bit 0 of byte 0) must be 0, followed by VP8 start code 9D 01 2A.
  if (
    (payload[0] & 0x01) !== 0 ||
    payload[3] !== 0x9d ||
    payload[4] !== 0x01 ||
    payload[5] !== 0x2a
  ) {
    return null;
  }
  const width = (payload[6] | (payload[7] << 8)) & 0x3fff;
  const height = (payload[8] | (payload[9] << 8)) & 0x3fff;
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseSimpleVp8lHeader(
  payload: Uint8Array,
): { width: number; height: number; hasAlpha: boolean } | null {
  if (payload.byteLength < 5 || payload[0] !== 0x2f) return null;
  const bits = readU32LE(payload, 1);
  const width = (bits & 0x3fff) + 1;
  const height = ((bits >>> 14) & 0x3fff) + 1;
  const hasAlpha = ((bits >>> 28) & 0x01) !== 0;
  return width > 0 && height > 0 ? { width, height, hasAlpha } : null;
}

/**
 * Losslessly insert an `ICCP` sRGB chunk into an untagged WebP container
 * (upgrading simple `VP8 `/`VP8L` files to extended `VP8X` when dimensions
 * can be parsed cleanly). Preserves existing `ICCP` chunks untouched.
 */
export function ensureSrgbTagForWebp(bytes: Uint8Array): Uint8Array {
  if (
    bytes.byteLength < 20 ||
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  ) {
    return bytes;
  }

  const riffDeclaredEnd = 8 + readU32LE(bytes, 4);
  if (riffDeclaredEnd > bytes.byteLength || riffDeclaredEnd < 20) {
    return bytes;
  }

  let pos = 12;
  let vp8xOffset = -1;
  let vp8xEnd = -1;
  let firstChunkType = "";
  let firstChunkPayloadStart = -1;
  let firstChunkPayloadLen = 0;

  while (pos + 8 <= riffDeclaredEnd) {
    const fourcc = String.fromCharCode(
      bytes[pos],
      bytes[pos + 1],
      bytes[pos + 2],
      bytes[pos + 3],
    );
    const size = readU32LE(bytes, pos + 4);
    const dataStart = pos + 8;
    const padded = size + (size & 1);
    const nextPos = dataStart + padded;
    if (nextPos > riffDeclaredEnd) return bytes;

    if (!firstChunkType) {
      firstChunkType = fourcc;
      firstChunkPayloadStart = dataStart;
      firstChunkPayloadLen = size;
    }

    if (fourcc === "ICCP") {
      return bytes;
    }
    if (fourcc === "VP8X") {
      if (size < 10) return bytes;
      // ICCP flag bit (0x20) already set
      if ((bytes[dataStart] & 0x20) !== 0) return bytes;
      vp8xOffset = pos;
      vp8xEnd = nextPos;
    }

    pos = nextPos;
  }

  const iccpChunk = buildRiffChunk("ICCP", buildSrgbIccProfile());

  // Case 1: Already Extended WebP (`VP8X`) — set ICC flag and insert `ICCP` immediately after `VP8X`.
  if (vp8xOffset >= 0 && vp8xEnd > vp8xOffset) {
    const body = bytes.subarray(0, riffDeclaredEnd);
    const out = new Uint8Array(body.byteLength + iccpChunk.byteLength);
    out.set(body.subarray(0, vp8xEnd), 0);
    out[vp8xOffset + 8] |= 0x20;
    out.set(iccpChunk, vp8xEnd);
    out.set(body.subarray(vp8xEnd), vp8xEnd + iccpChunk.byteLength);
    writeU32LE(out, 4, out.byteLength - 8);
    return out;
  }

  // Case 2: Simple WebP (`VP8 ` or `VP8L`) — wrap with `VP8X` + `ICCP` + original bitstream chunks.
  let width = 0;
  let height = 0;
  let flags = 0x20; // ICCP bit
  if (firstChunkType === "VP8 ") {
    const parsed = parseSimpleVp8Size(
      bytes.subarray(
        firstChunkPayloadStart,
        firstChunkPayloadStart + firstChunkPayloadLen,
      ),
    );
    if (!parsed) return bytes;
    width = parsed.width;
    height = parsed.height;
  } else if (firstChunkType === "VP8L") {
    const parsed = parseSimpleVp8lHeader(
      bytes.subarray(
        firstChunkPayloadStart,
        firstChunkPayloadStart + firstChunkPayloadLen,
      ),
    );
    if (!parsed) return bytes;
    width = parsed.width;
    height = parsed.height;
    if (parsed.hasAlpha) flags |= 0x10;
  } else {
    return bytes;
  }

  if (width > 16777216 || height > 16777216) return bytes;
  const vp8xPayload = new Uint8Array(10);
  vp8xPayload[0] = flags;
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  vp8xPayload[4] = wMinus1 & 0xff;
  vp8xPayload[5] = (wMinus1 >>> 8) & 0xff;
  vp8xPayload[6] = (wMinus1 >>> 16) & 0xff;
  vp8xPayload[7] = hMinus1 & 0xff;
  vp8xPayload[8] = (hMinus1 >>> 8) & 0xff;
  vp8xPayload[9] = (hMinus1 >>> 16) & 0xff;
  const vp8xChunk = buildRiffChunk("VP8X", vp8xPayload);

  const rest = bytes.subarray(12, riffDeclaredEnd);
  const out = new Uint8Array(
    12 + vp8xChunk.byteLength + iccpChunk.byteLength + rest.byteLength,
  );
  out.set(bytes.subarray(0, 12), 0);
  out.set(vp8xChunk, 12);
  out.set(iccpChunk, 12 + vp8xChunk.byteLength);
  out.set(rest, 12 + vp8xChunk.byteLength + iccpChunk.byteLength);
  writeU32LE(out, 4, out.byteLength - 8);
  return out;
}

/**
 * Ensure an untagged raster image carries a standard sRGB color profile before
 * placing into Photoshop so wide-gamut / CMYK documents convert accurately.
 */
export function ensureSrgbColorTag(
  bytes: Uint8Array,
  format: InspectedMediaFormat,
): Uint8Array {
  if (format === "png") return ensureSrgbTagForPng(bytes);
  if (format === "jpeg") return ensureSrgbTagForJpeg(bytes);
  if (format === "webp") return ensureSrgbTagForWebp(bytes);
  return bytes;
}
