import { describe, expect, it } from "vitest";
import {
  encodeCompressedPng,
  encodePng,
} from "../../infrastructure/comfyui/png-encoder";
import { encodeJpeg } from "../../shared/utils/jpeg-encoder";
import {
  chooseFitModeForMedia,
  detectCorruptOrNonImagePayload,
  inspectImageBytes,
  parseAnyDataUrl,
  prepareMediaBytesForPlacement,
} from "./image-inspection";

function makePng(
  width: number,
  height: number,
  fill: (x: number, y: number) => [number, number, number, number],
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = fill(x, y);
      const off = (y * width + x) * 4;
      rgba[off] = r;
      rgba[off + 1] = g;
      rgba[off + 2] = b;
      rgba[off + 3] = a;
    }
  }
  return encodePng(rgba, width, height, 4);
}

describe("image-inspection", () => {
  it("reports opaque 4-channel RGBA PNG (A=255 everywhere) as hasMeaningfulAlpha=false", () => {
    const png = makePng(4, 4, () => [120, 180, 220, 255]);
    const info = inspectImageBytes(png);
    expect(info.format).toBe("png");
    expect(info.extension).toBe("png");
    expect(info.isVector).toBe(false);
    expect(info.hasAlphaChannel).toBe(true);
    expect(info.hasMeaningfulAlpha).toBe(false);
    expect(info.width).toBe(4);
    expect(info.height).toBe(4);
  });

  it("reports 4-channel RGBA PNG with genuine transparency as hasMeaningfulAlpha=true", () => {
    const png = makePng(4, 4, (x, y) =>
      x === 2 && y === 1 ? [255, 0, 0, 128] : [20, 30, 40, 255],
    );
    const info = inspectImageBytes(png);
    expect(info.format).toBe("png");
    expect(info.hasAlphaChannel).toBe(true);
    expect(info.hasMeaningfulAlpha).toBe(true);
  });

  it("treats JPEG magic bytes as opaque non-vector jpg", () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const info = inspectImageBytes(jpeg);
    expect(info.format).toBe("jpeg");
    expect(info.extension).toBe("jpg");
    expect(info.isVector).toBe(false);
    expect(info.hasAlphaChannel).toBe(false);
    expect(info.hasMeaningfulAlpha).toBe(false);
  });

  it("distinguishes WebP VP8X alpha channel header from confirmed meaningful alpha", () => {
    // Minimal RIFF....WEBPVP8X header with alpha bit (0x10) set
    const webp = new Uint8Array(30);
    webp.set(new TextEncoder().encode("RIFF"), 0);
    webp.set(new TextEncoder().encode("WEBP"), 8);
    webp.set(new TextEncoder().encode("VP8X"), 12);
    webp[16] = 10; // chunk size = 10
    webp[20] = 0x10; // alpha flag bit
    const info = inspectImageBytes(webp);
    expect(info.format).toBe("webp");
    expect(info.extension).toBe("webp");
    expect(info.hasAlphaChannel).toBe(true);
    expect(info.hasMeaningfulAlpha).toBe(false);

    // Clear alpha bit -> opaque WebP
    webp[20] = 0x00;
    const opaqueInfo = inspectImageBytes(webp);
    expect(opaqueInfo.hasAlphaChannel).toBe(false);
    expect(opaqueInfo.hasMeaningfulAlpha).toBe(false);
  });

  it("does not misclassify opaque 4K RGBA PNGs or single-pixel alpha noise as transparent cutouts", () => {
    // 64x64 RGBA PNG with 1 isolated noisy pixel (alpha=180) must remain opaque for edit post-processing.
    const noisyPng = makePng(64, 64, (x, y) =>
      x === 10 && y === 12 ? [100, 120, 140, 180] : [100, 120, 140, 255],
    );
    const noisyInfo = inspectImageBytes(noisyPng);
    expect(noisyInfo.hasAlphaChannel).toBe(true);
    expect(noisyInfo.hasMeaningfulAlpha).toBe(false);

    // 64x64 RGBA PNG with a real transparent border/region (>= 16 px & >= 0.05%) stays protected.
    const cutoutPng = makePng(64, 64, (x, y) =>
      x < 4 && y < 8 ? [0, 0, 0, 0] : [100, 120, 140, 255],
    );
    expect(inspectImageBytes(cutoutPng).hasMeaningfulAlpha).toBe(true);

    // 4K (4096x4096) opaque 8-bit RGBA PNG inflates to ~67.1 MB and must not fail-safe to transparent.
    const rgba4k = new Uint8Array(4096 * 4096 * 4);
    rgba4k.fill(255);
    const png4k = encodeCompressedPng(rgba4k, 4096, 4096, 4, 1);
    const info4k = inspectImageBytes(png4k);
    expect(info4k.format).toBe("png");
    expect(info4k.width).toBe(4096);
    expect(info4k.height).toBe(4096);
    expect(info4k.hasAlphaChannel).toBe(true);
    expect(info4k.hasMeaningfulAlpha).toBe(false);
  });

  it("decodes both base64 and UTF-8 URL-encoded SVG data URLs", () => {
    const rawSvg = '<svg viewBox="0 0 64 32"><rect width="64" height="32"/></svg>';
    const encoded = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`;
    const decoded = parseAnyDataUrl(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded!.mimeType).toBe("image/svg+xml");
    expect(new TextDecoder().decode(decoded!.bytes)).toBe(rawSvg);

    const b64 = `data:image/svg+xml;base64,${Buffer.from(rawSvg, "utf8").toString("base64")}`;
    const decodedB64 = parseAnyDataUrl(b64);
    expect(decodedB64).not.toBeNull();
    expect(new TextDecoder().decode(decodedB64!.bytes)).toBe(rawSvg);
  });

  it("sanitizes SVG and normalizes dimensions in prepareMediaBytesForPlacement", () => {
    const dirtySvg = new TextEncoder().encode(
      '<svg viewBox="0 0 320 180" onload="alert(1)"><script>x()</script><circle cx="50" cy="50" r="20"/></svg>',
    );
    const prepared = prepareMediaBytesForPlacement(dirtySvg, "image/svg+xml");
    expect(prepared.media.format).toBe("svg");
    expect(prepared.media.extension).toBe("svg");
    expect(prepared.media.isVector).toBe(true);
    expect(prepared.media.hasMeaningfulAlpha).toBe(true);
    expect(prepared.media.width).toBe(320);
    expect(prepared.media.height).toBe(180);
    const text = new TextDecoder().decode(prepared.bytes);
    expect(text).not.toContain("script");
    expect(text).not.toContain("onload");
    expect(text).toContain("<circle");
  });

  it("detects transparent GIF89a, WebP dimensions, scale-invariant fitMode, and unescaped % in SVG data URLs", () => {
    // Minimal GIF89a with Graphic Control Extension transparent bit (0x01) set
    const gif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
      0x20, 0x00, 0x10, 0x00, // 32x16
      0x00, 0x00, 0x00, // no GCT
      0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, // GCE with transparent flag=1
      0x3b, // trailer
    ]);
    const gifInfo = inspectImageBytes(gif);
    expect(gifInfo.format).toBe("gif");
    expect(gifInfo.hasMeaningfulAlpha).toBe(true);
    expect(gifInfo.width).toBe(32);
    expect(gifInfo.height).toBe(16);

    // Scale-invariant chooseFitModeForMedia must NOT stretch narrow portrait 214x1000 into 200x1000 (7% distortion)
    expect(
      chooseFitModeForMedia(
        { isVector: false, hasMeaningfulAlpha: true, width: 214, height: 1000 },
        { width: 200, height: 1000 },
      ),
    ).toBe("contain");
    // Ultra-wide 2990x500 into 3000x500 (0.33% difference) should still match exact
    expect(
      chooseFitModeForMedia(
        { isVector: false, hasMeaningfulAlpha: true, width: 2990, height: 500 },
        { width: 3000, height: 500 },
      ),
    ).toBe("exact");

    // Unescaped '%' mixed with '%23' in SVG data URL
    const mixed = parseAnyDataUrl(
      'data:image/svg+xml;utf8,<svg width="100%" height="100%"><rect fill="%23ff0000"/></svg>',
    );
    expect(mixed).not.toBeNull();
    expect(new TextDecoder().decode(mixed!.bytes)).toContain('fill="#ff0000"');
    expect(new TextDecoder().decode(mixed!.bytes)).toContain('width="100%"');
  });

  it("tags untagged JPEG placement bytes with sRGB ICC profile and parses JPEG SOF, WebP VP8, and SVG dimensions", () => {
    const rawJpeg = encodeJpeg(new Uint8Array(24 * 16 * 3).fill(128), 24, 16, 90, 3);
    const prepared = prepareMediaBytesForPlacement(rawJpeg, "image/jpeg");
    expect(prepared.media.format).toBe("jpeg");
    expect(prepared.media.width).toBe(24);
    expect(prepared.media.height).toBe(16);
    expect(prepared.bytes.byteLength).toBeGreaterThan(rawJpeg.byteLength);
    expect(
      new TextDecoder("latin1").decode(prepared.bytes.subarray(0, 64)),
    ).toContain("ICC_PROFILE");

    // Lossy WebP VP8 keyframe dimensions
    const vp8 = new Uint8Array(30);
    vp8.set(new TextEncoder().encode("RIFF"), 0);
    vp8.set(new TextEncoder().encode("WEBP"), 8);
    vp8.set(new TextEncoder().encode("VP8 "), 12);
    vp8[16] = 10;
    vp8[20] = 0x00; // keyframe bit = 0
    vp8[23] = 0x9d;
    vp8[24] = 0x01;
    vp8[25] = 0x2a;
    vp8[26] = 0x80; // 640 = 0x0280
    vp8[27] = 0x02;
    vp8[28] = 0xe0; // 480 = 0x01e0
    vp8[29] = 0x01;
    const vp8Info = inspectImageBytes(vp8);
    expect(vp8Info.format).toBe("webp");
    expect(vp8Info.width).toBe(640);
    expect(vp8Info.height).toBe(480);

    // SVG quick dimension extraction
    const svgInfo = inspectImageBytes(
      new TextEncoder().encode('<svg viewBox="0 0 800 600"><rect/></svg>'),
      "image/svg+xml",
    );
    expect(svgInfo.isVector).toBe(true);
    expect(svgInfo.width).toBe(800);
    expect(svgInfo.height).toBe(600);
  });

  it("detects BMP, TIFF, AVIF, and HEIC from magic bytes even with a misleading image/png hint", () => {
    // Synthetic 24-bit 16x8 BMP (BITMAPINFOHEADER size=40)
    const bmp = new Uint8Array(54);
    bmp[0] = 0x42; // 'B'
    bmp[1] = 0x4d; // 'M'
    bmp[14] = 40; // DIB header size
    bmp[18] = 16; // width=16
    bmp[22] = 8; // height=8
    bmp[28] = 24; // 24bpp
    const bmpInfo = inspectImageBytes(bmp, "image/png");
    expect(bmpInfo.format).toBe("bmp");
    expect(bmpInfo.extension).toBe("bmp");
    expect(bmpInfo.mimeType).toBe("image/bmp");
    expect(bmpInfo.width).toBe(16);
    expect(bmpInfo.height).toBe(8);

    // Little-endian & big-endian TIFF
    expect(
      inspectImageBytes(new Uint8Array([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0]), "image/png"),
    ).toMatchObject({ format: "tiff", extension: "tif", mimeType: "image/tiff" });
    expect(
      inspectImageBytes(new Uint8Array([0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8]), "image/png"),
    ).toMatchObject({ format: "tiff", extension: "tif", mimeType: "image/tiff" });

    // ISO BMFF AVIF (`ftypavif`) and HEIC (`ftypheic`)
    const makeFtyp = (brand: string) => {
      const buf = new Uint8Array(20);
      buf[3] = 20;
      buf.set([0x66, 0x74, 0x79, 0x70], 4); // "ftyp"
      for (let i = 0; i < 4; i += 1) buf[8 + i] = brand.charCodeAt(i);
      return buf;
    };
    expect(inspectImageBytes(makeFtyp("avif"), "image/png")).toMatchObject({
      format: "avif",
      extension: "avif",
      mimeType: "image/avif",
    });
    expect(inspectImageBytes(makeFtyp("heic"), "image/png")).toMatchObject({
      format: "heic",
      extension: "heic",
      mimeType: "image/heic",
    });
  });

  it("flags all-zero buffers and HTML/JSON error bodies as corrupt/non-image while working without global TextDecoder/TextEncoder", () => {
    const origDecoder = globalThis.TextDecoder;
    const origEncoder = globalThis.TextEncoder;
    try {
      (globalThis as Record<string, unknown>).TextDecoder = undefined;
      (globalThis as Record<string, unknown>).TextEncoder = undefined;

      const zeros = new Uint8Array(64);
      const zeroMedia = inspectImageBytes(zeros, "image/png");
      expect(zeroMedia.format).toBe("unknown");
      expect(detectCorruptOrNonImagePayload(zeros, zeroMedia)).toMatch(/all-zero/i);

      const htmlBytes = Uint8Array.from(
        Array.from("<!DOCTYPE html><html><body>502 Bad Gateway</body></html>").map(
          (ch) => ch.charCodeAt(0),
        ),
      );
      const htmlMedia = inspectImageBytes(htmlBytes, "image/png");
      expect(htmlMedia.format).toBe("unknown");
      expect(detectCorruptOrNonImagePayload(htmlBytes, htmlMedia)).toMatch(/HTML/i);

      const jsonBytes = Uint8Array.from(
        Array.from('{"error":"expired token"}').map((ch) => ch.charCodeAt(0)),
      );
      const jsonMedia = inspectImageBytes(jsonBytes, "image/png");
      expect(detectCorruptOrNonImagePayload(jsonBytes, jsonMedia)).toMatch(/JSON/i);

      // SVG inspection & sanitization still succeed without TextDecoder/TextEncoder
      const svgText = '<svg viewBox="0 0 120 60"><rect width="120" height="60"/></svg>';
      const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgText)}`;
      const parsed = parseAnyDataUrl(svgUrl);
      expect(parsed).not.toBeNull();
      const prepared = prepareMediaBytesForPlacement(parsed!.bytes, parsed!.mimeType);
      expect(prepared.media.format).toBe("svg");
      expect(prepared.media.width).toBe(120);
      expect(prepared.media.height).toBe(60);
    } finally {
      (globalThis as Record<string, unknown>).TextDecoder = origDecoder;
      (globalThis as Record<string, unknown>).TextEncoder = origEncoder;
    }
  });
});
