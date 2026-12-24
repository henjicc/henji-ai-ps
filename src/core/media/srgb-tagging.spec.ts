import { describe, expect, it } from "vitest";
import { crc32, encodePng } from "../../infrastructure/comfyui/png-encoder";
import { encodeJpeg } from "../../shared/utils/jpeg-encoder";
import { decodePngToRgba } from "./png-decoder";
import {
  buildSrgbIccProfile,
  buildWideGamutIccProfile,
  convertSrgbPngForTargetProfile,
  ensureSrgbColorTag,
  ensureSrgbTagForJpeg,
  ensureSrgbTagForPng,
  ensureSrgbTagForWebp,
  resolveWideGamutTargetProfile,
} from "./srgb-tagging";

function readU32BE(buf: Uint8Array, off: number): number {
  return (
    ((buf[off] << 24) |
      (buf[off + 1] << 16) |
      (buf[off + 2] << 8) |
      buf[off + 3]) >>>
    0
  );
}

function readU16BE(buf: Uint8Array, off: number): number {
  return (buf[off] << 8) | buf[off + 1];
}

function readU32LE(buf: Uint8Array, off: number): number {
  return (
    (buf[off] |
      (buf[off + 1] << 8) |
      (buf[off + 2] << 16) |
      (buf[off + 3] << 24)) >>>
    0
  );
}

function readAscii(buf: Uint8Array, off: number, len: number): string {
  return String.fromCharCode(...buf.subarray(off, off + len));
}

function listPngChunkTypes(png: Uint8Array): string[] {
  const types: string[] = [];
  let pos = 8;
  while (pos + 12 <= png.byteLength) {
    const len = readU32BE(png, pos);
    const type = readAscii(png, pos + 4, 4);
    const storedCrc = readU32BE(png, pos + 8 + len);
    expect(storedCrc).toBe(crc32(png, pos + 4, 4 + len));
    types.push(type);
    pos += 12 + len;
  }
  return types;
}

function stripPngChunk(png: Uint8Array, chunkType: string): Uint8Array {
  const parts: Uint8Array[] = [png.subarray(0, 8)];
  let pos = 8;
  while (pos + 12 <= png.byteLength) {
    const len = readU32BE(png, pos);
    const type = readAscii(png, pos + 4, 4);
    const end = pos + 12 + len;
    if (type !== chunkType) {
      parts.push(png.subarray(pos, end));
    }
    pos = end;
  }
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function insertPngChunkAfterIhdr(
  png: Uint8Array,
  type: string,
  payload: Uint8Array,
): Uint8Array {
  const ihdrLen = readU32BE(png, 8);
  const ihdrEnd = 8 + 12 + ihdrLen;
  const chunk = new Uint8Array(12 + payload.byteLength);
  chunk[0] = (payload.byteLength >>> 24) & 0xff;
  chunk[1] = (payload.byteLength >>> 16) & 0xff;
  chunk[2] = (payload.byteLength >>> 8) & 0xff;
  chunk[3] = payload.byteLength & 0xff;
  for (let i = 0; i < 4; i += 1) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(payload, 8);
  const c = crc32(chunk, 4, 4 + payload.byteLength);
  chunk[8 + payload.byteLength] = (c >>> 24) & 0xff;
  chunk[9 + payload.byteLength] = (c >>> 16) & 0xff;
  chunk[10 + payload.byteLength] = (c >>> 8) & 0xff;
  chunk[11 + payload.byteLength] = c & 0xff;

  const out = new Uint8Array(png.byteLength + chunk.byteLength);
  out.set(png.subarray(0, ihdrEnd), 0);
  out.set(chunk, ihdrEnd);
  out.set(png.subarray(ihdrEnd), ihdrEnd + chunk.byteLength);
  return out;
}

function listJpegMarkers(jpeg: Uint8Array): number[] {
  expect(jpeg[0]).toBe(0xff);
  expect(jpeg[1]).toBe(0xd8);
  const markers: number[] = [];
  let pos = 2;
  while (pos + 1 < jpeg.byteLength) {
    while (pos < jpeg.byteLength && jpeg[pos] === 0xff) pos += 1;
    const marker = jpeg[pos++];
    markers.push(marker);
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    const len = readU16BE(jpeg, pos);
    pos += len;
  }
  return markers;
}

function makeSimpleWebp(fourcc: "VP8 " | "VP8L", payload: Uint8Array): Uint8Array {
  const pad = payload.byteLength & 1;
  const out = new Uint8Array(12 + 8 + payload.byteLength + pad);
  out.set(new TextEncoder().encode("RIFF"), 0);
  const riffSize = out.byteLength - 8;
  out[4] = riffSize & 0xff;
  out[5] = (riffSize >>> 8) & 0xff;
  out[6] = (riffSize >>> 16) & 0xff;
  out[7] = (riffSize >>> 24) & 0xff;
  out.set(new TextEncoder().encode("WEBP"), 8);
  out.set(new TextEncoder().encode(fourcc), 12);
  out[16] = payload.byteLength & 0xff;
  out[17] = (payload.byteLength >>> 8) & 0xff;
  out[18] = (payload.byteLength >>> 16) & 0xff;
  out[19] = (payload.byteLength >>> 24) & 0xff;
  out.set(payload, 20);
  return out;
}

describe("sRGB lossless color tagging", () => {
  it("builds a valid ICC v2.1.0 sRGB profile with exact D50 white point and 256-entry TRC", () => {
    const icc = buildSrgbIccProfile();
    expect(icc.byteLength % 4).toBe(0);
    expect(readU32BE(icc, 0)).toBe(icc.byteLength);
    expect(icc[8]).toBe(2);
    expect(icc[9]).toBe(0x10);
    expect(readAscii(icc, 12, 4)).toBe("mntr");
    expect(readAscii(icc, 16, 4)).toBe("RGB ");
    expect(readAscii(icc, 20, 4)).toBe("XYZ ");
    expect(readAscii(icc, 36, 4)).toBe("acsp");

    const tagCount = readU32BE(icc, 128);
    expect(tagCount).toBe(11);
    const tags = new Map<string, { offset: number; size: number }>();
    for (let i = 0; i < tagCount; i += 1) {
      const base = 132 + i * 12;
      const sig = readAscii(icc, base, 4);
      const offset = readU32BE(icc, base + 4);
      const size = readU32BE(icc, base + 8);
      expect(offset % 4).toBe(0);
      expect(offset + size).toBeLessThanOrEqual(icc.byteLength);
      tags.set(sig, { offset, size });
    }

    // Verify rXYZ + gXYZ + bXYZ sums strictly to PCS D50 illuminant
    const r = tags.get("rXYZ")!;
    const g = tags.get("gXYZ")!;
    const b = tags.get("bXYZ")!;
    const sumX =
      readU32BE(icc, r.offset + 8) +
      readU32BE(icc, g.offset + 8) +
      readU32BE(icc, b.offset + 8);
    const sumY =
      readU32BE(icc, r.offset + 12) +
      readU32BE(icc, g.offset + 12) +
      readU32BE(icc, b.offset + 12);
    const sumZ =
      readU32BE(icc, r.offset + 16) +
      readU32BE(icc, g.offset + 16) +
      readU32BE(icc, b.offset + 16);
    expect(sumX).toBe(readU32BE(icc, 68));
    expect(sumY).toBe(readU32BE(icc, 72));
    expect(sumZ).toBe(readU32BE(icc, 76));

    // rTRC / gTRC / bTRC share the same 256-entry 16-bit sRGB curve
    const rTrc = tags.get("rTRC")!;
    expect(tags.get("gTRC")!.offset).toBe(rTrc.offset);
    expect(tags.get("bTRC")!.offset).toBe(rTrc.offset);
    expect(readAscii(icc, rTrc.offset, 4)).toBe("curv");
    expect(readU32BE(icc, rTrc.offset + 8)).toBe(256);
    expect(readU16BE(icc, rTrc.offset + 12)).toBe(0);
    expect(readU16BE(icc, rTrc.offset + 12 + 255 * 2)).toBe(65535);
    const expectedMid = Math.round(
      Math.pow((128 / 255 + 0.055) / 1.055, 2.4) * 65535,
    );
    expect(readU16BE(icc, rTrc.offset + 12 + 128 * 2)).toBe(expectedMid);
  });

  it("inserts sRGB chunk into untagged RGB/RGBA PNGs and preserves already-tagged or grayscale PNGs", () => {
    const rgbPng = encodePng(new Uint8Array([255, 0, 0, 0, 255, 0]), 2, 1, 3);
    const untagged = stripPngChunk(rgbPng, "sRGB");
    expect(listPngChunkTypes(untagged)).toEqual(["IHDR", "IDAT", "IEND"]);

    const tagged = ensureSrgbTagForPng(untagged);
    expect(listPngChunkTypes(tagged)).toEqual(["IHDR", "sRGB", "IDAT", "IEND"]);
    // Idempotent on second call
    expect(ensureSrgbTagForPng(tagged)).toBe(tagged);

    // Preserve existing iCCP / cICP / gAMA untouched
    const withIccp = insertPngChunkAfterIhdr(
      untagged,
      "iCCP",
      new Uint8Array([0x50, 0x33, 0x00, 0x00]),
    );
    expect(ensureSrgbTagForPng(withIccp)).toBe(withIccp);

    const withCicp = insertPngChunkAfterIhdr(
      untagged,
      "cICP",
      new Uint8Array([12, 13, 0, 1]),
    );
    expect(ensureSrgbTagForPng(withCicp)).toBe(withCicp);

    // Grayscale mask PNG stays untagged
    const grayPng = encodePng(new Uint8Array([0, 128, 255, 64]), 2, 2, 1);
    expect(ensureSrgbTagForPng(grayPng)).toBe(grayPng);
    expect(listPngChunkTypes(grayPng)).toEqual(["IHDR", "IDAT", "IEND"]);

    // Untagged RGB PNG with ancillary C2PA `caBX` chunk after IHDR gets cleanly tagged with valid CRCs
    const withCabx = insertPngChunkAfterIhdr(
      untagged,
      "caBX",
      new Uint8Array([0x00, 0x00, 0x00, 0x10, 0x6a, 0x75, 0x6d, 0x62, 0x63, 0x32, 0x70, 0x61]),
    );
    expect(listPngChunkTypes(withCabx)).toEqual(["IHDR", "caBX", "IDAT", "IEND"]);
    const taggedCabx = ensureSrgbTagForPng(withCabx);
    expect(listPngChunkTypes(taggedCabx)).toEqual(["IHDR", "sRGB", "caBX", "IDAT", "IEND"]);
    expect(ensureSrgbTagForPng(taggedCabx)).toBe(taggedCabx);
  });

  it("embeds APP2 ICC_PROFILE into untagged 3-channel JPEGs while preserving JFIF order, existing ICC, and CMYK/truncated files", () => {
    const pixels = new Uint8Array(8 * 8 * 3).fill(180);
    const rawJpeg = encodeJpeg(pixels, 8, 8, 90, 3);
    expect(listJpegMarkers(rawJpeg)[0]).toBe(0xe0); // JFIF APP0 first
    expect(listJpegMarkers(rawJpeg)).not.toContain(0xe2);

    const tagged = ensureSrgbTagForJpeg(rawJpeg);
    const markers = listJpegMarkers(tagged);
    expect(markers[0]).toBe(0xe0); // JFIF stays right after SOI
    expect(markers[1]).toBe(0xe2); // APP2 ICC_PROFILE immediately follows
    expect(markers[markers.length - 1]).toBe(0xda); // Reaches SOS cleanly
    expect(tagged.byteLength).toBeGreaterThan(rawJpeg.byteLength + 900);

    // Idempotent when APP2 ICC_PROFILE is already present
    expect(ensureSrgbTagForJpeg(tagged)).toBe(tagged);

    // 4-channel CMYK SOF0 JPEG must not be tagged as sRGB
    const cmykJpeg = new Uint8Array(rawJpeg);
    for (let i = 2; i < cmykJpeg.byteLength - 8; i += 1) {
      if (cmykJpeg[i] === 0xff && cmykJpeg[i + 1] === 0xc0) {
        cmykJpeg[i + 9] = 4; // 4 components (CMYK)
        break;
      }
    }
    expect(ensureSrgbTagForJpeg(cmykJpeg)).toBe(cmykJpeg);

    // Truncated synthetic test buffer must fail safe untouched
    const truncated = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(ensureSrgbTagForJpeg(truncated)).toBe(truncated);
  });

  it("upgrades simple WebP (VP8 and VP8L) with VP8X + ICCP and preserves existing ICCP", () => {
    // Minimal lossless VP8L header: signature 0x2F, width=64 (63), height=32 (31), alpha=1
    const bits = (63 & 0x3fff) | ((31 & 0x3fff) << 14) | (1 << 28);
    const vp8lPayload = new Uint8Array([
      0x2f,
      bits & 0xff,
      (bits >>> 8) & 0xff,
      (bits >>> 16) & 0xff,
      (bits >>> 24) & 0xff,
      0x00,
    ]);
    const simpleWebp = makeSimpleWebp("VP8L", vp8lPayload);
    const tagged = ensureSrgbTagForWebp(simpleWebp);

    expect(readAscii(tagged, 0, 4)).toBe("RIFF");
    expect(readU32LE(tagged, 4)).toBe(tagged.byteLength - 8);
    expect(readAscii(tagged, 8, 4)).toBe("WEBP");
    expect(readAscii(tagged, 12, 4)).toBe("VP8X");
    expect(tagged[20] & 0x20).toBe(0x20); // ICCP flag set
    expect(tagged[20] & 0x10).toBe(0x10); // Alpha flag preserved
    const canvasW = 1 + (tagged[24] | (tagged[25] << 8) | (tagged[26] << 16));
    const canvasH = 1 + (tagged[27] | (tagged[28] << 8) | (tagged[29] << 16));
    expect(canvasW).toBe(64);
    expect(canvasH).toBe(32);
    expect(readAscii(tagged, 30, 4)).toBe("ICCP");
    // Idempotent on second run
    expect(ensureSrgbTagForWebp(tagged)).toBe(tagged);

    // Non-raster / unsupported format dispatch returns untouched reference
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    expect(ensureSrgbColorTag(gif, "gif")).toBe(gif);
  });

  it("pre-converts sRGB PNGs for Adobe RGB, Display P3, and ProPhoto RGB with valid D50 ICC and preserves alpha", () => {
    expect(resolveWideGamutTargetProfile("sRGB IEC61966-2.1")).toBeNull();
    expect(resolveWideGamutTargetProfile("Adobe RGB (1998)")).toBe("adobe-rgb");
    expect(
      resolveWideGamutTargetProfile("Adobe RGB (1998) (Linear RGB Profile)"),
    ).toBe("adobe-rgb");
    expect(resolveWideGamutTargetProfile("Display P3")).toBe("display-p3");
    expect(resolveWideGamutTargetProfile("ProPhoto RGB")).toBe("prophoto-rgb");

    // Verify all 3 wide-gamut ICC profiles sum strictly to D50 PCS illuminant
    for (const kind of [
      "adobe-rgb",
      "display-p3",
      "prophoto-rgb",
    ] as const) {
      const icc = buildWideGamutIccProfile(kind);
      expect(icc.byteLength % 4).toBe(0);
      expect(readU32BE(icc, 0)).toBe(icc.byteLength);
      const tagCount = readU32BE(icc, 128);
      const tags = new Map<string, { offset: number; size: number }>();
      for (let i = 0; i < tagCount; i += 1) {
        const base = 132 + i * 12;
        tags.set(readAscii(icc, base, 4), {
          offset: readU32BE(icc, base + 4),
          size: readU32BE(icc, base + 8),
        });
      }
      const r = tags.get("rXYZ")!;
      const g = tags.get("gXYZ")!;
      const b = tags.get("bXYZ")!;
      const s32 = (off: number) => readU32BE(icc, off) | 0;
      expect(s32(r.offset + 8) + s32(g.offset + 8) + s32(b.offset + 8)).toBe(
        readU32BE(icc, 68),
      );
      expect(s32(r.offset + 12) + s32(g.offset + 12) + s32(b.offset + 12)).toBe(
        readU32BE(icc, 72),
      );
      expect(s32(r.offset + 16) + s32(g.offset + 16) + s32(b.offset + 16)).toBe(
        readU32BE(icc, 76),
      );
    }

    // Pixels: pure sRGB green (0,255,0,255) -> Adobe RGB ~(144,255,60), vivid red (220,40,30,128)
    const srcPng = encodePng(
      new Uint8Array([0, 255, 0, 255, 220, 40, 30, 128]),
      2,
      1,
      4,
    );

    // sRGB target returns original bytes untouched
    expect(convertSrgbPngForTargetProfile(srcPng, "sRGB IEC61966-2.1")).toBe(
      srcPng,
    );

    // Adobe RGB target converts pixels, replaces sRGB chunk with iCCP, and preserves alpha
    const adobePng = convertSrgbPngForTargetProfile(srcPng, "Adobe RGB (1998)");
    expect(adobePng).not.toBe(srcPng);
    expect(listPngChunkTypes(adobePng)).toEqual([
      "IHDR",
      "iCCP",
      "IDAT",
      "IEND",
    ]);
    const decoded = decodePngToRgba(adobePng)!;
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(1);
    // Pure sRGB green in Adobe RGB (1998) is ~(144, 255, 60)
    expect(decoded.rgba[0]).toBeGreaterThanOrEqual(143);
    expect(decoded.rgba[0]).toBeLessThanOrEqual(145);
    expect(decoded.rgba[1]).toBeGreaterThanOrEqual(254);
    expect(decoded.rgba[2]).toBeGreaterThanOrEqual(59);
    expect(decoded.rgba[2]).toBeLessThanOrEqual(61);
    expect(decoded.rgba[3]).toBe(255);
    // Vivid sRGB red (220, 40, 30, 128) desaturates cleanly into Adobe RGB (~189, 43, 32) with alpha preserved
    expect(decoded.rgba[4]).toBeGreaterThanOrEqual(186);
    expect(decoded.rgba[4]).toBeLessThanOrEqual(192);
    expect(decoded.rgba[7]).toBe(128);

    // Idempotent: PNG that already has iCCP is not double-converted
    expect(convertSrgbPngForTargetProfile(adobePng, "Adobe RGB (1998)")).toBe(
      adobePng,
    );

    // Display P3 & ProPhoto RGB produce valid iCCP PNGs
    const p3Png = convertSrgbPngForTargetProfile(srcPng, "Display P3");
    expect(listPngChunkTypes(p3Png)).toEqual(["IHDR", "iCCP", "IDAT", "IEND"]);
    const proPng = convertSrgbPngForTargetProfile(srcPng, "ProPhoto RGB");
    expect(listPngChunkTypes(proPng)).toEqual(["IHDR", "iCCP", "IDAT", "IEND"]);

    // Grayscale PNG stays untouched
    const grayPng = encodePng(new Uint8Array([0, 128, 255, 64]), 2, 2, 1);
    expect(convertSrgbPngForTargetProfile(grayPng, "Adobe RGB (1998)")).toBe(
      grayPng,
    );
  });
});
