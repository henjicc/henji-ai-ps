import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import {
  base64ToUint8Array,
  crc32,
  detectImageMimeType,
  encodeCompressedPng,
  encodePng,
  parseDataUrl,
  uint8ArrayToBase64,
  uint8ArrayToDataUrl,
} from "./png-encoder";

interface ParsedPngChunk {
  type: string;
  data: Uint8Array;
  storedCrc: number;
  computedCrc: number;
}

function parsePngChunks(png: Uint8Array): ParsedPngChunk[] {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  expect(Array.from(png.subarray(0, 8))).toEqual(sig);

  const chunks: ParsedPngChunk[] = [];
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let pos = 8;
  while (pos < png.byteLength) {
    const length = view.getUint32(pos, false);
    const type = String.fromCharCode(
      png[pos + 4],
      png[pos + 5],
      png[pos + 6],
      png[pos + 7],
    );
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    const data = png.subarray(dataStart, dataEnd);
    const storedCrc = view.getUint32(dataEnd, false);
    const computedCrc = crc32(png, pos + 4, 4 + length);
    chunks.push({ type, data, storedCrc, computedCrc });
    pos = dataEnd + 4;
  }
  return chunks;
}

function verifyLosslessRoundtrip(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3 | 4,
): void {
  const png = encodePng(pixels, width, height, channels);
  expect(detectImageMimeType(png)).toBe("image/png");

  const chunks = parsePngChunks(png);
  const expectedTypes =
    channels === 1
      ? ["IHDR", "IDAT", "IEND"]
      : ["IHDR", "sRGB", "IDAT", "IEND"];
  expect(chunks.map((c) => c.type)).toEqual(expectedTypes);
  for (const chunk of chunks) {
    expect(chunk.storedCrc).toBe(chunk.computedCrc);
  }
  if (channels !== 1) {
    const srgbChunk = chunks.find((c) => c.type === "sRGB")!;
    expect(Array.from(srgbChunk.data)).toEqual([0]);
  }

  const ihdrChunk = chunks.find((c) => c.type === "IHDR")!;
  const idatChunk = chunks.find((c) => c.type === "IDAT")!;
  const iendChunk = chunks.find((c) => c.type === "IEND")!;

  const ihdr = new DataView(
    ihdrChunk.data.buffer,
    ihdrChunk.data.byteOffset,
    ihdrChunk.data.byteLength,
  );
  expect(ihdr.getUint32(0, false)).toBe(width);
  expect(ihdr.getUint32(4, false)).toBe(height);
  expect(ihdrChunk.data[8]).toBe(8);
  expect(ihdrChunk.data[9]).toBe(channels === 1 ? 0 : channels === 3 ? 2 : 6);
  expect(ihdrChunk.data[10]).toBe(0);
  expect(ihdrChunk.data[11]).toBe(0);
  expect(ihdrChunk.data[12]).toBe(0);

  // Decompress zlib IDAT with Node's standard zlib (validates zlib header, deflate blocks, and Adler-32!)
  const inflated = new Uint8Array(inflateSync(idatChunk.data));
  const rowStride = width * channels;
  expect(inflated.byteLength).toBe(height * (rowStride + 1));

  for (let y = 0; y < height; y += 1) {
    const scanlineOffset = y * (rowStride + 1);
    expect(inflated[scanlineOffset]).toBe(0);
    const rowSlice = inflated.subarray(
      scanlineOffset + 1,
      scanlineOffset + 1 + rowStride,
    );
    const expectedSlice = pixels.subarray(y * rowStride, (y + 1) * rowStride);
    expect(rowSlice).toEqual(expectedSlice);
  }

  expect(iendChunk.data.byteLength).toBe(0);
}

describe("pure TS PNG encoder & base64 helpers", () => {
  it("encodes valid lossless 1-channel Grayscale PNG", () => {
    const pixels = new Uint8Array([0, 64, 128, 192, 255, 42]);
    verifyLosslessRoundtrip(pixels, 3, 2, 1);
  });

  it("encodes valid lossless 3-channel RGB PNG", () => {
    const pixels = new Uint8Array([
      255, 0, 0, 0, 255, 0,
      0, 0, 255, 128, 128, 128,
    ]);
    verifyLosslessRoundtrip(pixels, 2, 2, 3);
  });

  it("encodes valid lossless 4-channel RGBA PNG", () => {
    const pixels = new Uint8Array([
      255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 0,
    ]);
    verifyLosslessRoundtrip(pixels, 3, 1, 4);
  });

  it("encodes multi-block (>65KB) images across multiple stored deflate blocks", () => {
    const width = 200;
    const height = 200;
    const channels = 4;
    // 200 * (200 * 4 + 1) = 160,200 bytes -> 3 stored deflate blocks!
    const pixels = new Uint8Array(width * height * channels);
    for (let i = 0; i < pixels.length; i += 1) {
      pixels[i] = (i * 13 + (i >>> 8) * 7) & 0xff;
    }
    verifyLosslessRoundtrip(pixels, width, height, channels);
  });

  it("handles exact 65535-byte and 65536-byte deflate block boundaries", () => {
    // 1 row with width=65534, channels=1 => rawLen = 65535 (exactly 1 block)
    const exactOneBlock = new Uint8Array(65534);
    for (let i = 0; i < exactOneBlock.length; i += 1) exactOneBlock[i] = i & 0xff;
    verifyLosslessRoundtrip(exactOneBlock, 65534, 1, 1);

    // 1 row with width=65535, channels=1 => rawLen = 65536 (2 blocks: 65535 + 1)
    const twoBlocks = new Uint8Array(65535);
    for (let i = 0; i < twoBlocks.length; i += 1) twoBlocks[i] = (255 - i) & 0xff;
    verifyLosslessRoundtrip(twoBlocks, 65535, 1, 1);
  });

  it("rejects invalid dimensions or mismatched pixel length", () => {
    expect(() => encodePng(new Uint8Array(4), 0, 1, 4)).toThrow(RangeError);
    expect(() => encodePng(new Uint8Array(4), 1, -2, 4)).toThrow(RangeError);
    expect(() => encodePng(new Uint8Array(3), 1, 1, 4)).toThrow(RangeError);
  });

  it("round-trips base64 and data URLs for small and large (>128KB) buffers", () => {
    for (const size of [0, 1, 2, 3, 4, 17, 150_000]) {
      const raw = new Uint8Array(size);
      for (let i = 0; i < size; i += 1) raw[i] = (i * 29 + 5) & 0xff;

      const b64 = uint8ArrayToBase64(raw);
      expect(b64).toBe(Buffer.from(raw).toString("base64"));
      expect(base64ToUint8Array(b64)).toEqual(raw);

      const dataUrl = uint8ArrayToDataUrl(raw, "image/png");
      expect(dataUrl.startsWith("data:image/png;base64,")).toBe(true);
      expect(base64ToUint8Array(dataUrl)).toEqual(raw);
      const parsed = parseDataUrl(dataUrl);
      expect(parsed?.mimeType).toBe("image/png");
      expect(parsed?.bytes).toEqual(raw);
    }
  });

  it("encodes compressed lossless PNGs (1/3/4 channels) smaller than uncompressed PNGs", () => {
    for (const channels of [1, 3, 4] as const) {
      const width = 64;
      const height = 48;
      const pixels = new Uint8Array(width * height * channels);
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const base = (y * width + x) * channels;
          pixels[base] = (x * 4) & 0xff;
          if (channels >= 3) {
            pixels[base + 1] = (y * 5) & 0xff;
            pixels[base + 2] = ((x + y) * 2) & 0xff;
          }
          if (channels === 4) {
            pixels[base + 3] = x < 16 ? 0 : 255;
          }
        }
      }

      const stored = encodePng(pixels, width, height, channels);
      const compressed = encodeCompressedPng(pixels, width, height, channels);
      expect(detectImageMimeType(compressed)).toBe("image/png");
      expect(compressed.byteLength).toBeLessThan(stored.byteLength);

      const chunks = parsePngChunks(compressed);
      expect(chunks.map((c) => c.type)).toEqual(
        channels === 1
          ? ["IHDR", "IDAT", "IEND"]
          : ["IHDR", "sRGB", "IDAT", "IEND"],
      );
      for (const chunk of chunks) {
        expect(chunk.storedCrc).toBe(chunk.computedCrc);
      }

      // Unfilter Sub scanlines after zlib decompression and verify bit-exact equality
      const idatChunk = chunks.find((c) => c.type === "IDAT")!;
      const inflated = new Uint8Array(inflateSync(idatChunk.data));
      const rowStride = width * channels;
      const restored = new Uint8Array(width * height * channels);
      for (let y = 0; y < height; y += 1) {
        const srcRow = y * (rowStride + 1);
        expect(inflated[srcRow]).toBe(1);
        const dstRow = y * rowStride;
        for (let x = 0; x < rowStride; x += 1) {
          const left = x >= channels ? restored[dstRow + x - channels] : 0;
          restored[dstRow + x] = (inflated[srcRow + 1 + x] + left) & 0xff;
        }
      }
      expect(restored).toEqual(pixels);
    }
  });
});
