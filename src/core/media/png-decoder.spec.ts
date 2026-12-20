import { describe, expect, it } from "vitest";
import { zlibSync } from "fflate";
import { crc32 } from "../../infrastructure/comfyui/png-encoder";
import { boxDownscaleRgba, decodePngToRgba } from "./png-decoder";

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const len = data.byteLength;
  out[0] = (len >>> 24) & 0xff;
  out[1] = (len >>> 16) & 0xff;
  out[2] = (len >>> 8) & 0xff;
  out[3] = len & 0xff;
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const checksum = crc32(out, 4, 4 + len);
  out[8 + len] = (checksum >>> 24) & 0xff;
  out[9 + len] = (checksum >>> 16) & 0xff;
  out[10 + len] = (checksum >>> 8) & 0xff;
  out[11 + len] = checksum & 0xff;
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function buildCustomPng(opts: {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace?: number;
  rows: Uint8Array[];
  filters?: number[];
  bpp: number;
  plte?: Uint8Array;
  trns?: Uint8Array;
}): Uint8Array {
  const { width, height, bitDepth, colorType, rows, bpp } = opts;
  const rowBytes = rows[0].byteLength;
  const raw = new Uint8Array(height * (rowBytes + 1));
  const zeroRow = new Uint8Array(rowBytes);

  for (let y = 0; y < height; y += 1) {
    const filter = opts.filters?.[y] ?? 0;
    const curr = rows[y];
    const prev = y > 0 ? rows[y - 1] : zeroRow;
    const dst = y * (rowBytes + 1);
    raw[dst] = filter;
    for (let x = 0; x < rowBytes; x += 1) {
      const left = x >= bpp ? curr[x - bpp] : 0;
      const up = prev[x];
      const upLeft = x >= bpp ? prev[x - bpp] : 0;
      let pred = 0;
      if (filter === 1) pred = left;
      else if (filter === 2) pred = up;
      else if (filter === 3) pred = (left + up) >>> 1;
      else if (filter === 4) pred = paeth(left, up, upLeft);
      raw[dst + 1 + x] = (curr[x] - pred) & 0xff;
    }
  }

  const ihdr = new Uint8Array(13);
  ihdr[0] = (width >>> 24) & 0xff;
  ihdr[1] = (width >>> 16) & 0xff;
  ihdr[2] = (width >>> 8) & 0xff;
  ihdr[3] = width & 0xff;
  ihdr[4] = (height >>> 24) & 0xff;
  ihdr[5] = (height >>> 16) & 0xff;
  ihdr[6] = (height >>> 8) & 0xff;
  ihdr[7] = height & 0xff;
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = opts.interlace ?? 0;

  const chunks: Uint8Array[] = [PNG_SIG, makeChunk("IHDR", ihdr)];
  if (opts.plte) chunks.push(makeChunk("PLTE", opts.plte));
  if (opts.trns) chunks.push(makeChunk("tRNS", opts.trns));
  chunks.push(makeChunk("IDAT", zlibSync(raw)));
  chunks.push(makeChunk("IEND", new Uint8Array(0)));

  const total = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

describe("png-decoder", () => {
  it("decodes all 5 PNG filter types (None/Sub/Up/Average/Paeth) accurately for 8-bit RGBA", () => {
    const width = 4;
    const height = 5;
    const rows: Uint8Array[] = [];
    for (let y = 0; y < height; y += 1) {
      const row = new Uint8Array(width * 4);
      for (let x = 0; x < width; x += 1) {
        const off = x * 4;
        row[off] = (x * 53 + y * 29) & 0xff;
        row[off + 1] = (x * 17 + y * 71 + 40) & 0xff;
        row[off + 2] = (x * 97 + y * 13 + 80) & 0xff;
        row[off + 3] = y === 4 && x === 3 ? 120 : 255;
      }
      rows.push(row);
    }

    const png = buildCustomPng({
      width,
      height,
      bitDepth: 8,
      colorType: 6,
      rows,
      filters: [0, 1, 2, 3, 4],
      bpp: 4,
    });
    const decoded = decodePngToRgba(png);
    expect(decoded).not.toBeNull();
    expect(decoded!.width).toBe(4);
    expect(decoded!.height).toBe(5);
    expect(decoded!.sourceWidth).toBe(4);
    expect(decoded!.sourceHeight).toBe(5);
    for (let y = 0; y < height; y += 1) {
      const actualRow = decoded!.rgba.subarray(y * width * 4, (y + 1) * width * 4);
      expect(Array.from(actualRow)).toEqual(Array.from(rows[y]));
    }
  });

  it("decodes colorType 0 (grayscale+tRNS), 2 (RGB+tRNS), 3 (PLTE+tRNS 4-bit & 8-bit), and 4 (gray+alpha)", () => {
    // ColorType 0 (8-bit grayscale with tRNS=10)
    const ct0 = buildCustomPng({
      width: 2,
      height: 1,
      bitDepth: 8,
      colorType: 0,
      rows: [new Uint8Array([10, 200])],
      bpp: 1,
      trns: new Uint8Array([0, 10]),
    });
    const d0 = decodePngToRgba(ct0);
    expect(Array.from(d0!.rgba)).toEqual([10, 10, 10, 0, 200, 200, 200, 255]);

    // ColorType 2 (8-bit RGB with tRNS=(1,2,3))
    const ct2 = buildCustomPng({
      width: 2,
      height: 1,
      bitDepth: 8,
      colorType: 2,
      rows: [new Uint8Array([1, 2, 3, 250, 100, 50])],
      bpp: 3,
      trns: new Uint8Array([0, 1, 0, 2, 0, 3]),
    });
    const d2 = decodePngToRgba(ct2);
    expect(Array.from(d2!.rgba)).toEqual([1, 2, 3, 0, 250, 100, 50, 255]);

    // ColorType 3 (4-bit indexed palette with PLTE + partial tRNS)
    const plte = new Uint8Array([
      255, 0, 0, // idx 0: red
      0, 255, 0, // idx 1: green
      0, 0, 255, // idx 2: blue
    ]);
    const ct3 = buildCustomPng({
      width: 3,
      height: 1,
      bitDepth: 4,
      colorType: 3,
      rows: [new Uint8Array([(0 << 4) | 1, 2 << 4])], // indices [0, 1, 2]
      bpp: 1,
      plte,
      trns: new Uint8Array([64]), // idx 0 alpha=64, idx 1/2 default 255
    });
    const d3 = decodePngToRgba(ct3);
    expect(Array.from(d3!.rgba)).toEqual([
      255, 0, 0, 64,
      0, 255, 0, 255,
      0, 0, 255, 255,
    ]);

    // ColorType 4 (8-bit grayscale + alpha)
    const ct4 = buildCustomPng({
      width: 2,
      height: 1,
      bitDepth: 8,
      colorType: 4,
      rows: [new Uint8Array([90, 128, 220, 255])],
      bpp: 2,
    });
    const d4 = decodePngToRgba(ct4);
    expect(Array.from(d4!.rgba)).toEqual([90, 90, 90, 128, 220, 220, 220, 255]);
  });

  it("decodes 16-bit PNGs (RGB, Gray+Alpha, RGBA) accurately to 8-bit", () => {
    const row16 = new Uint8Array([
      0xff, 0xff, // R = 65535 -> 255
      0x80, 0x00, // G = 32768 -> 128
      0x00, 0x00, // B = 0 -> 0
      0x40, 0x00, // A = 16384 -> 64
    ]);
    const png16 = buildCustomPng({
      width: 1,
      height: 1,
      bitDepth: 16,
      colorType: 6,
      rows: [row16],
      filters: [4],
      bpp: 8,
    });
    const decoded = decodePngToRgba(png16);
    expect(decoded).not.toBeNull();
    expect(Array.from(decoded!.rgba)).toEqual([255, 128, 0, 64]);

    // 16-bit Gray+Alpha
    const ga16 = buildCustomPng({
      width: 1,
      height: 1,
      bitDepth: 16,
      colorType: 4,
      rows: [new Uint8Array([0x80, 0x00, 0xff, 0xff])],
      bpp: 4,
    });
    expect(Array.from(decodePngToRgba(ga16)!.rgba)).toEqual([128, 128, 128, 255]);
  });

  it("returns null safely on interlaced or invalid PNGs and downscales via premultiplied box filter when maxEdge is set", () => {
    const interlaced = buildCustomPng({
      width: 2,
      height: 2,
      bitDepth: 8,
      colorType: 6,
      interlace: 1,
      rows: [new Uint8Array(8), new Uint8Array(8)],
      bpp: 4,
    });
    expect(decodePngToRgba(interlaced)).toBeNull();
    expect(decodePngToRgba(new Uint8Array([1, 2, 3]))).toBeNull();

    // 4x2 image: left 2x2 opaque red (200, 40, 20, 255), right 2x2 transparent (0, 0, 0, 0)
    const rows: Uint8Array[] = [];
    for (let y = 0; y < 2; y += 1) {
      rows.push(
        new Uint8Array([
          200, 40, 20, 255,
          200, 40, 20, 255,
          0, 0, 0, 0,
          0, 0, 0, 0,
        ]),
      );
    }
    const png = buildCustomPng({
      width: 4,
      height: 2,
      bitDepth: 8,
      colorType: 6,
      rows,
      bpp: 4,
    });

    const scaled = decodePngToRgba(png, { maxEdge: 2 });
    expect(scaled).not.toBeNull();
    expect(scaled!.width).toBe(2);
    expect(scaled!.height).toBe(1);
    expect(scaled!.sourceWidth).toBe(4);
    expect(scaled!.sourceHeight).toBe(2);
    expect(Array.from(scaled!.rgba)).toEqual([
      200, 40, 20, 255,
      0, 0, 0, 0,
    ]);

    // Direct 4x2 -> 1x1 averages alpha=128 without dark RGB bleed.
    const onePx = boxDownscaleRgba(
      decodePngToRgba(png)!.rgba,
      4,
      2,
      1,
      1,
    );
    expect(Array.from(onePx)).toEqual([200, 40, 20, 128]);
  });
});
