/**
 * Pure TypeScript, zero-dependency ITU-T T.81 JFIF Baseline DCT JPEG encoder
 * (4:4:4 chroma, configurable quality 1-100, default 92).
 *
 * Designed for Adobe Photoshop UXP where neither Canvas 2D nor Node `Buffer`
 * is reliably available, and `imaging.encodeImageData()` lacks a quality
 * control. Produces standard JFIF byte streams directly from `Uint8Array`
 * RGB/RGBA pixel buffers using an AAN fast 8x8 FDCT and Annex K Huffman tables.
 */

const ZIGZAG_TO_NATURAL = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

// ITU-T T.81 Table K.1 (luminance) in natural 8x8 raster order
const BASE_Y_QUANT_NATURAL = new Uint8Array([
  16, 11, 10, 16, 24, 40, 51, 61,
  12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77,
  24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
]);

// ITU-T T.81 Table K.2 (chrominance) in natural 8x8 raster order
const BASE_UV_QUANT_NATURAL = new Uint8Array([
  17, 18, 24, 47, 99, 99, 99, 99,
  18, 21, 26, 66, 99, 99, 99, 99,
  24, 26, 56, 99, 99, 99, 99, 99,
  47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
]);

// AAN FDCT scale factors: cos(k * pi / 16) * sqrt(2) for k = 1..7, 1.0 for k = 0
const AAN_SCALE = new Float64Array([
  1.0,
  1.3870398453221475,
  1.3065629648763766,
  1.1758756024193588,
  1.0,
  0.7856949583871022,
  0.541196100146197,
  0.2758993792829431,
]);

// ITU-T T.81 Annex K standard Huffman tables
const STD_DC_Y_BITS = new Uint8Array([
  0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0,
]);
const STD_DC_Y_VALS = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

const STD_AC_Y_BITS = new Uint8Array([
  0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d,
]);
const STD_AC_Y_VALS = new Uint8Array([
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12,
  0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
  0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16,
  0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
  0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
  0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79,
  0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
  0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
  0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4,
  0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea,
  0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
]);

const STD_DC_UV_BITS = new Uint8Array([
  0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0,
]);
const STD_DC_UV_VALS = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

const STD_AC_UV_BITS = new Uint8Array([
  0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77,
]);
const STD_AC_UV_VALS = new Uint8Array([
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21,
  0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
  0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
  0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
  0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34,
  0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38,
  0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
  0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
  0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
  0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78,
  0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
  0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96,
  0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
  0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
  0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2,
  0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9,
  0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
]);

interface HuffmanLookup {
  codes: Uint32Array;
  lengths: Uint8Array;
}

function buildHuffmanLookup(
  bits: Uint8Array,
  vals: Uint8Array,
): HuffmanLookup {
  const codes = new Uint32Array(256);
  const lengths = new Uint8Array(256);
  let code = 0;
  let valIdx = 0;
  for (let bitLen = 1; bitLen <= 16; bitLen += 1) {
    const count = bits[bitLen - 1];
    for (let i = 0; i < count; i += 1) {
      const symbol = vals[valIdx++];
      codes[symbol] = code;
      lengths[symbol] = bitLen;
      code += 1;
    }
    code <<= 1;
  }
  return { codes, lengths };
}

const Y_DC_HT = buildHuffmanLookup(STD_DC_Y_BITS, STD_DC_Y_VALS);
const Y_AC_HT = buildHuffmanLookup(STD_AC_Y_BITS, STD_AC_Y_VALS);
const UV_DC_HT = buildHuffmanLookup(STD_DC_UV_BITS, STD_DC_UV_VALS);
const UV_AC_HT = buildHuffmanLookup(STD_AC_UV_BITS, STD_AC_UV_VALS);

// Fixed-point RGB -> YCbCr tables (scaled by 2^16, full-range BT.601 JFIF)
const RGB_YUV_TABLE = (() => {
  const table = new Int32Array(2048);
  for (let i = 0; i < 256; i += 1) {
    table[i] = 19595 * i; // 0.299 * 65536
    table[i + 256] = 38470 * i; // 0.587 * 65536
    table[i + 512] = 7471 * i + 0x8000; // 0.114 * 65536 + rounding half
    table[i + 768] = -11059 * i; // -0.168736 * 65536
    table[i + 1024] = -21709 * i; // -0.331264 * 65536
    table[i + 1280] = 32768 * i + 0x8000; // +0.5 * 65536 + rounding half
    table[i + 1536] = -27439 * i; // -0.418688 * 65536
    table[i + 1792] = -5329 * i; // -0.081312 * 65536
  }
  return table;
})();

// Precomputed category & amplitude bit-code tables for DCT values in [-2047..2047]
const VAL_OFFSET = 2047;
const CATEGORY_TABLE = new Uint8Array(4095);
const BITCODE_TABLE = new Uint16Array(4095);
(() => {
  let lower = 1;
  let upper = 2;
  for (let cat = 1; cat <= 11; cat += 1) {
    for (let v = lower; v < upper; v += 1) {
      CATEGORY_TABLE[VAL_OFFSET + v] = cat;
      BITCODE_TABLE[VAL_OFFSET + v] = v;
      CATEGORY_TABLE[VAL_OFFSET - v] = cat;
      BITCODE_TABLE[VAL_OFFSET - v] = upper - 1 - v;
    }
    lower <<= 1;
    upper <<= 1;
  }
})();

interface QuantTables {
  yQuantZigzag: Uint8Array;
  uvQuantZigzag: Uint8Array;
  yFdctScale: Float64Array;
  uvFdctScale: Float64Array;
}

const quantTableCache = new Map<number, QuantTables>();

function getQuantTables(quality: number): QuantTables {
  const clamped = Math.max(1, Math.min(100, Math.round(quality)));
  const cached = quantTableCache.get(clamped);
  if (cached) return cached;

  const scale = clamped < 50 ? Math.floor(5000 / clamped) : 200 - clamped * 2;
  const yQuantZigzag = new Uint8Array(64);
  const uvQuantZigzag = new Uint8Array(64);
  const yFdctScale = new Float64Array(64);
  const uvFdctScale = new Float64Array(64);

  for (let zz = 0; zz < 64; zz += 1) {
    const nat = ZIGZAG_TO_NATURAL[zz];
    const row = nat >> 3;
    const col = nat & 7;
    const yq = Math.max(
      1,
      Math.min(255, Math.floor((BASE_Y_QUANT_NATURAL[nat] * scale + 50) / 100)),
    );
    const uvq = Math.max(
      1,
      Math.min(255, Math.floor((BASE_UV_QUANT_NATURAL[nat] * scale + 50) / 100)),
    );
    yQuantZigzag[zz] = yq;
    uvQuantZigzag[zz] = uvq;
    const aan = AAN_SCALE[row] * AAN_SCALE[col] * 8.0;
    yFdctScale[nat] = 1.0 / (yq * aan);
    uvFdctScale[nat] = 1.0 / (uvq * aan);
  }

  const tables: QuantTables = {
    yQuantZigzag,
    uvQuantZigzag,
    yFdctScale,
    uvFdctScale,
  };
  quantTableCache.set(clamped, tables);
  return tables;
}

class JpegByteWriter {
  private buf: Uint8Array;
  private pos = 0;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(initialCapacity: number) {
    this.buf = new Uint8Array(Math.max(4096, initialCapacity));
  }

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let nextLen = this.buf.length * 2;
    while (nextLen < this.pos + extra) nextLen *= 2;
    const next = new Uint8Array(nextLen);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }

  writeByte(b: number): void {
    this.ensure(1);
    this.buf[this.pos++] = b & 0xff;
  }

  writeWord(w: number): void {
    this.ensure(2);
    this.buf[this.pos++] = (w >>> 8) & 0xff;
    this.buf[this.pos++] = w & 0xff;
  }

  writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  writeBits(code: number, length: number): void {
    let bb = this.bitBuf;
    let bc = this.bitCount;
    bb = (bb << length) | (code & ((1 << length) - 1));
    bc += length;
    while (bc >= 8) {
      bc -= 8;
      const outByte = (bb >>> bc) & 0xff;
      this.ensure(2);
      this.buf[this.pos++] = outByte;
      if (outByte === 0xff) {
        this.buf[this.pos++] = 0x00;
      }
    }
    this.bitBuf = bb & ((1 << bc) - 1);
    this.bitCount = bc;
  }

  flushBits(): void {
    if (this.bitCount > 0) {
      const padLen = 8 - this.bitCount;
      this.writeBits((1 << padLen) - 1, padLen);
    }
  }

  toUint8Array(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

function writeDhtSection(
  writer: JpegByteWriter,
  tableInfo: number,
  bits: Uint8Array,
  vals: Uint8Array,
): void {
  writer.writeWord(0xffc4);
  writer.writeWord(2 + 1 + 16 + vals.length);
  writer.writeByte(tableInfo);
  writer.writeBytes(bits);
  writer.writeBytes(vals);
}

/**
 * In-place 8x8 AAN FDCT + quantization into zigzag-ordered `du` buffer.
 */
function fdctAndQuantize(
  data: Float64Array,
  fdctScale: Float64Array,
  du: Int32Array,
): void {
  // Pass 1: process rows
  for (let row = 0; row < 64; row += 8) {
    const d0 = data[row];
    const d1 = data[row + 1];
    const d2 = data[row + 2];
    const d3 = data[row + 3];
    const d4 = data[row + 4];
    const d5 = data[row + 5];
    const d6 = data[row + 6];
    const d7 = data[row + 7];

    const tmp0 = d0 + d7;
    const tmp7 = d0 - d7;
    const tmp1 = d1 + d6;
    const tmp6 = d1 - d6;
    const tmp2 = d2 + d5;
    const tmp5 = d2 - d5;
    const tmp3 = d3 + d4;
    const tmp4 = d3 - d4;

    // Even part
    const tmp10 = tmp0 + tmp3;
    const tmp13 = tmp0 - tmp3;
    const tmp11 = tmp1 + tmp2;
    const tmp12 = tmp1 - tmp2;

    data[row] = tmp10 + tmp11;
    data[row + 4] = tmp10 - tmp11;

    const z1 = (tmp12 + tmp13) * 0.707106781;
    data[row + 2] = tmp13 + z1;
    data[row + 6] = tmp13 - z1;

    // Odd part
    const tmp10o = tmp4 + tmp5;
    const tmp11o = tmp5 + tmp6;
    const tmp12o = tmp6 + tmp7;

    const z5 = (tmp10o - tmp12o) * 0.382683433;
    const z2 = 0.5411961 * tmp10o + z5;
    const z4 = 1.306562965 * tmp12o + z5;
    const z3 = tmp11o * 0.707106781;

    const z11 = tmp7 + z3;
    const z13 = tmp7 - z3;

    data[row + 5] = z13 + z2;
    data[row + 3] = z13 - z2;
    data[row + 1] = z11 + z4;
    data[row + 7] = z11 - z4;
  }

  // Pass 2: process columns
  for (let col = 0; col < 8; col += 1) {
    const d0 = data[col];
    const d1 = data[col + 8];
    const d2 = data[col + 16];
    const d3 = data[col + 24];
    const d4 = data[col + 32];
    const d5 = data[col + 40];
    const d6 = data[col + 48];
    const d7 = data[col + 56];

    const tmp0 = d0 + d7;
    const tmp7 = d0 - d7;
    const tmp1 = d1 + d6;
    const tmp6 = d1 - d6;
    const tmp2 = d2 + d5;
    const tmp5 = d2 - d5;
    const tmp3 = d3 + d4;
    const tmp4 = d3 - d4;

    const tmp10 = tmp0 + tmp3;
    const tmp13 = tmp0 - tmp3;
    const tmp11 = tmp1 + tmp2;
    const tmp12 = tmp1 - tmp2;

    data[col] = tmp10 + tmp11;
    data[col + 32] = tmp10 - tmp11;

    const z1 = (tmp12 + tmp13) * 0.707106781;
    data[col + 16] = tmp13 + z1;
    data[col + 48] = tmp13 - z1;

    const tmp10o = tmp4 + tmp5;
    const tmp11o = tmp5 + tmp6;
    const tmp12o = tmp6 + tmp7;

    const z5 = (tmp10o - tmp12o) * 0.382683433;
    const z2 = 0.5411961 * tmp10o + z5;
    const z4 = 1.306562965 * tmp12o + z5;
    const z3 = tmp11o * 0.707106781;

    const z11 = tmp7 + z3;
    const z13 = tmp7 - z3;

    data[col + 40] = z13 + z2;
    data[col + 24] = z13 - z2;
    data[col + 8] = z11 + z4;
    data[col + 56] = z11 - z4;
  }

  for (let zz = 0; zz < 64; zz += 1) {
    const nat = ZIGZAG_TO_NATURAL[zz];
    const scaled = data[nat] * fdctScale[nat];
    du[zz] = scaled >= 0 ? (scaled + 0.5) | 0 : (scaled - 0.5) | 0;
  }
}

function encodeBlock(
  writer: JpegByteWriter,
  block: Float64Array,
  fdctScale: Float64Array,
  du: Int32Array,
  prevDc: number,
  dcHt: HuffmanLookup,
  acHt: HuffmanLookup,
): number {
  fdctAndQuantize(block, fdctScale, du);

  const dc = du[0];
  const diff = dc - prevDc;
  if (diff === 0) {
    writer.writeBits(dcHt.codes[0], dcHt.lengths[0]);
  } else {
    const idx = VAL_OFFSET + Math.max(-2047, Math.min(2047, diff));
    const cat = CATEGORY_TABLE[idx];
    writer.writeBits(dcHt.codes[cat], dcHt.lengths[cat]);
    writer.writeBits(BITCODE_TABLE[idx], cat);
  }

  let endPos = 63;
  while (endPos > 0 && du[endPos] === 0) {
    endPos -= 1;
  }

  if (endPos === 0) {
    writer.writeBits(acHt.codes[0x00], acHt.lengths[0x00]);
    return dc;
  }

  const zrlCode = acHt.codes[0xf0];
  const zrlLen = acHt.lengths[0xf0];
  let i = 1;
  while (i <= endPos) {
    const startZero = i;
    while (i <= endPos && du[i] === 0) {
      i += 1;
    }
    let zeroRun = i - startZero;
    while (zeroRun >= 16) {
      writer.writeBits(zrlCode, zrlLen);
      zeroRun -= 16;
    }
    const val = Math.max(-2047, Math.min(2047, du[i]));
    const idx = VAL_OFFSET + val;
    const cat = CATEGORY_TABLE[idx];
    const sym = (zeroRun << 4) | cat;
    writer.writeBits(acHt.codes[sym], acHt.lengths[sym]);
    writer.writeBits(BITCODE_TABLE[idx], cat);
    i += 1;
  }

  if (endPos !== 63) {
    writer.writeBits(acHt.codes[0x00], acHt.lengths[0x00]);
  }
  return dc;
}

/**
 * Encode an 8-bit chunky RGB (or RGBA, alpha ignored) pixel buffer into a
 * standard JFIF Baseline JPEG (4:4:4 chroma, default quality 92).
 */
export function encodeJpeg(
  pixels: Uint8Array,
  width: number,
  height: number,
  quality = 92,
  channels: 3 | 4 = 3,
): Uint8Array {
  if (!Number.isInteger(width) || width <= 0 || width > 65535) {
    throw new RangeError(`JPEG width must be an integer in 1..65535, got ${width}`);
  }
  if (!Number.isInteger(height) || height <= 0 || height > 65535) {
    throw new RangeError(
      `JPEG height must be an integer in 1..65535, got ${height}`,
    );
  }
  if (channels !== 3 && channels !== 4) {
    throw new RangeError(`JPEG channels must be 3 or 4, got ${String(channels)}`);
  }
  const expectedBytes = width * height * channels;
  if (pixels.byteLength < expectedBytes) {
    throw new RangeError(
      `JPEG pixel buffer too small: expected at least ${expectedBytes}, got ${pixels.byteLength}`,
    );
  }

  const nativeEncodeJpeg = (
    globalThis as {
      __NATIVE__?: {
        encodeJpeg?: (
          pix: Uint8Array,
          w: number,
          h: number,
          ch: number,
          q: number,
        ) => Uint8Array | null;
      };
    }
  ).__NATIVE__?.encodeJpeg;
  if (typeof nativeEncodeJpeg === "function") {
    const q = Math.max(1, Math.min(100, Math.round(quality)));
    const fast = nativeEncodeJpeg(pixels, width, height, channels, q);
    if (fast && fast.byteLength > 0) {
      return fast;
    }
  }

  const quant = getQuantTables(quality);
  const writer = new JpegByteWriter(Math.max(4096, Math.ceil((width * height) / 2)));

  // SOI
  writer.writeWord(0xffd8);

  // APP0 (JFIF 1.01)
  writer.writeWord(0xffe0);
  writer.writeWord(16);
  writer.writeByte(0x4a); // 'J'
  writer.writeByte(0x46); // 'F'
  writer.writeByte(0x49); // 'I'
  writer.writeByte(0x46); // 'F'
  writer.writeByte(0x00);
  writer.writeByte(1); // major
  writer.writeByte(1); // minor
  writer.writeByte(0); // density units: aspect ratio
  writer.writeWord(1); // X density
  writer.writeWord(1); // Y density
  writer.writeByte(0); // thumb W
  writer.writeByte(0); // thumb H

  // DQT (Y + UV)
  writer.writeWord(0xffdb);
  writer.writeWord(2 + 65 + 65);
  writer.writeByte(0x00); // 8-bit precision, table 0
  writer.writeBytes(quant.yQuantZigzag);
  writer.writeByte(0x01); // 8-bit precision, table 1
  writer.writeBytes(quant.uvQuantZigzag);

  // SOF0 (Baseline DCT, 8-bit, 3 components, 4:4:4 sampling)
  writer.writeWord(0xffc0);
  writer.writeWord(17);
  writer.writeByte(8);
  writer.writeWord(height);
  writer.writeWord(width);
  writer.writeByte(3);
  writer.writeByte(1); // Y
  writer.writeByte(0x11);
  writer.writeByte(0);
  writer.writeByte(2); // Cb
  writer.writeByte(0x11);
  writer.writeByte(1);
  writer.writeByte(3); // Cr
  writer.writeByte(0x11);
  writer.writeByte(1);

  // DHT (Annex K standard DC/AC tables)
  writeDhtSection(writer, 0x00, STD_DC_Y_BITS, STD_DC_Y_VALS);
  writeDhtSection(writer, 0x10, STD_AC_Y_BITS, STD_AC_Y_VALS);
  writeDhtSection(writer, 0x01, STD_DC_UV_BITS, STD_DC_UV_VALS);
  writeDhtSection(writer, 0x11, STD_AC_UV_BITS, STD_AC_UV_VALS);

  // SOS
  writer.writeWord(0xffda);
  writer.writeWord(12);
  writer.writeByte(3);
  writer.writeByte(1);
  writer.writeByte(0x00);
  writer.writeByte(2);
  writer.writeByte(0x11);
  writer.writeByte(3);
  writer.writeByte(0x11);
  writer.writeByte(0x00);
  writer.writeByte(0x3f);
  writer.writeByte(0x00);

  // Entropy-coded MCU loop (8x8 blocks)
  const yBlock = new Float64Array(64);
  const cbBlock = new Float64Array(64);
  const crBlock = new Float64Array(64);
  const du = new Int32Array(64);

  const maxX = width - 1;
  const maxY = height - 1;
  const rowStride = width * channels;
  const tbl = RGB_YUV_TABLE;

  let prevDcY = 0;
  let prevDcCb = 0;
  let prevDcCr = 0;

  for (let by = 0; by < height; by += 8) {
    for (let bx = 0; bx < width; bx += 8) {
      let blockIdx = 0;
      const fullBlock = bx + 8 <= width && by + 8 <= height;
      if (fullBlock) {
        let rowOffset = by * rowStride + bx * channels;
        for (let dy = 0; dy < 8; dy += 1) {
          let p = rowOffset;
          for (let dx = 0; dx < 8; dx += 1) {
            const r = pixels[p];
            const g = pixels[p + 1];
            const b = pixels[p + 2];
            p += channels;
            yBlock[blockIdx] = ((tbl[r] + tbl[g + 256] + tbl[b + 512]) >> 16) - 128;
            cbBlock[blockIdx] = (tbl[r + 768] + tbl[g + 1024] + tbl[b + 1280]) >> 16;
            crBlock[blockIdx] = (tbl[r + 1280] + tbl[g + 1536] + tbl[b + 1792]) >> 16;
            blockIdx += 1;
          }
          rowOffset += rowStride;
        }
      } else {
        for (let dy = 0; dy < 8; dy += 1) {
          const sy = by + dy <= maxY ? by + dy : maxY;
          const rowBase = sy * rowStride;
          for (let dx = 0; dx < 8; dx += 1) {
            const sx = bx + dx <= maxX ? bx + dx : maxX;
            const p = rowBase + sx * channels;
            const r = pixels[p];
            const g = pixels[p + 1];
            const b = pixels[p + 2];
            yBlock[blockIdx] = ((tbl[r] + tbl[g + 256] + tbl[b + 512]) >> 16) - 128;
            cbBlock[blockIdx] = (tbl[r + 768] + tbl[g + 1024] + tbl[b + 1280]) >> 16;
            crBlock[blockIdx] = (tbl[r + 1280] + tbl[g + 1536] + tbl[b + 1792]) >> 16;
            blockIdx += 1;
          }
        }
      }

      prevDcY = encodeBlock(
        writer,
        yBlock,
        quant.yFdctScale,
        du,
        prevDcY,
        Y_DC_HT,
        Y_AC_HT,
      );
      prevDcCb = encodeBlock(
        writer,
        cbBlock,
        quant.uvFdctScale,
        du,
        prevDcCb,
        UV_DC_HT,
        UV_AC_HT,
      );
      prevDcCr = encodeBlock(
        writer,
        crBlock,
        quant.uvFdctScale,
        du,
        prevDcCr,
        UV_DC_HT,
        UV_AC_HT,
      );
    }
  }

  writer.flushBits();

  // EOI
  writer.writeWord(0xffd9);
  return writer.toUint8Array();
}
