import { describe, expect, it } from "vitest";
import { encodeJpeg } from "./jpeg-encoder";

function parseSof0Dimensions(jpeg: Uint8Array): {
  width: number;
  height: number;
  components: number;
} | null {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < jpeg.length) {
    if (jpeg[i] !== 0xff) return null;
    const marker = jpeg[i + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    const len = (jpeg[i + 2] << 8) | jpeg[i + 3];
    if (marker === 0xc0) {
      return {
        height: (jpeg[i + 5] << 8) | jpeg[i + 6],
        width: (jpeg[i + 7] << 8) | jpeg[i + 8],
        components: jpeg[i + 9],
      };
    }
    i += 2 + len;
  }
  return null;
}

describe("encodeJpeg", () => {
  it("encodes valid JFIF Baseline JPEG across odd and multi-MCU dimensions", () => {
    for (const [width, height] of [
      [1, 1],
      [7, 13],
      [16, 16],
      [65, 49],
    ]) {
      const rgb = new Uint8Array(width * height * 3);
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const offset = (y * width + x) * 3;
          rgb[offset] = Math.round((x / Math.max(1, width - 1)) * 255);
          rgb[offset + 1] = Math.round((y / Math.max(1, height - 1)) * 255);
          rgb[offset + 2] = (x * 13 + y * 7) & 0xff;
        }
      }

      const bytes = encodeJpeg(rgb, width, height, 92);
      // SOI + APP0 JFIF + EOI
      expect(bytes[0]).toBe(0xff);
      expect(bytes[1]).toBe(0xd8);
      expect(bytes[2]).toBe(0xff);
      expect(bytes[3]).toBe(0xe0);
      expect(bytes[bytes.length - 2]).toBe(0xff);
      expect(bytes[bytes.length - 1]).toBe(0xd9);

      expect(parseSof0Dimensions(bytes)).toEqual({
        width,
        height,
        components: 3,
      });
    }
  });

  it("supports 4-channel RGBA buffers and produces smaller output at lower quality", () => {
    const width = 64;
    const height = 64;
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = (y * width + x) * 4;
        rgba[i] = ((x * 37 + y * 17) ^ (x * y)) & 0xff;
        rgba[i + 1] = ((x * 11 + y * 53) ^ (x + y * 3)) & 0xff;
        rgba[i + 2] = ((x * 29 + y * 7) ^ (x * 5 - y)) & 0xff;
        rgba[i + 3] = 255;
      }
    }

    const highQ = encodeJpeg(rgba, width, height, 95, 4);
    const lowQ = encodeJpeg(rgba, width, height, 30, 4);
    expect(parseSof0Dimensions(highQ)).toEqual({ width, height, components: 3 });
    expect(parseSof0Dimensions(lowQ)).toEqual({ width, height, components: 3 });
    expect(highQ.byteLength).toBeGreaterThan(lowQ.byteLength);
  });

  it("handles extreme black/white transitions and 1px checkerboard at quality 100", () => {
    const width = 32;
    const height = 16;
    const rgb = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = (y * width + x) * 3;
        const v = x < 8 ? 0 : x < 16 ? 255 : ((x + y) & 1) === 0 ? 0 : 255;
        rgb[i] = v;
        rgb[i + 1] = v;
        rgb[i + 2] = v;
      }
    }
    const bytes = encodeJpeg(rgb, width, height, 100);
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
    expect(bytes[bytes.length - 2]).toBe(0xff);
    expect(bytes[bytes.length - 1]).toBe(0xd9);
    expect(parseSof0Dimensions(bytes)).toEqual({ width, height, components: 3 });
  });

  it("rejects invalid dimensions, channels, or truncated buffers", () => {
    expect(() => encodeJpeg(new Uint8Array(3), 0, 1)).toThrow(RangeError);
    expect(() => encodeJpeg(new Uint8Array(3), 1, -2)).toThrow(RangeError);
    expect(() => encodeJpeg(new Uint8Array(2), 1, 1)).toThrow(RangeError);
  });
});
