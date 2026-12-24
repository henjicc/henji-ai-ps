import { afterEach, describe, expect, it, vi } from "vitest";
import { encodePng } from "../../infrastructure/comfyui/png-encoder";
import { encodeJpeg } from "../../shared/utils/jpeg-encoder";
import {
  clampRegionToDocument,
  computePlacedRect,
  decodeImageToRgba,
  isInProcessImageDecoderAvailable,
  registerWebViewImageDecoder,
  renderSourceToReferenceFrame,
} from "./in-memory-frame";

function makeGradientSource(width: number, height: number): {
  width: number;
  height: number;
  rgba: Uint8Array;
} {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const off = (y * width + x) * 4;
      rgba[off] = x & 0xff;
      rgba[off + 1] = y & 0xff;
      rgba[off + 2] = ((x + y) * 3) & 0xff;
      rgba[off + 3] = 255;
    }
  }
  return { width, height, rgba };
}

function pixelAt(
  frame: { width: number; data: Uint8Array },
  x: number,
  y: number,
): [number, number, number, number] {
  const off = (y * frame.width + x) * 4;
  return [
    frame.data[off],
    frame.data[off + 1],
    frame.data[off + 2],
    frame.data[off + 3],
  ];
}

describe("in-memory-frame geometry & decoding", () => {
  afterEach(() => {
    registerWebViewImageDecoder(null);
  });

  it("replicates centered cover crop geometry 1:1 with Photoshop fitLayerToRegion", () => {
    // 200x100 wide source placed with cover into 100x100 region:
    // scale = max(100/200, 100/100) = 1.0 -> placed rect is [-50..150, 0..100] inside region [0..100, 0..100].
    // Therefore visible x in [0..99] maps 1:1 to source x in [50..149].
    const src = makeGradientSource(200, 100);
    const region = { left: 0, top: 0, right: 100, bottom: 100 };
    const doc = { width: 500, height: 500 };

    const placed = computePlacedRect({ width: 200, height: 100 }, region, "cover");
    expect(placed).toEqual({
      left: -50,
      top: 0,
      right: 150,
      bottom: 100,
      width: 200,
      height: 100,
    });

    const frame = renderSourceToReferenceFrame(
      src,
      region,
      doc,
      { width: 100, height: 100 },
      "cover",
    );
    expect(frame).not.toBeNull();
    expect(frame!.width).toBe(100);
    expect(frame!.height).toBe(100);
    expect(frame!.components).toBe(4);
    expect(pixelAt(frame!, 0, 0)).toEqual([50, 0, (50 * 3) & 0xff, 255]);
    expect(pixelAt(frame!, 99, 40)).toEqual([149, 40, ((149 + 40) * 3) & 0xff, 255]);
    expect(frame!.validMask[0]).toBe(255);
    expect(frame!.validMask[99 * 100 + 99]).toBe(255);
  });

  it("handles out-of-document targetRegion clipping 1:1 for both exact and cover modes", () => {
    // Selection overhangs the left edge: [-40..160, 20..120] (200x100) in a 500x500 document.
    // Clamped doc bounds = [0..160, 20..120] (160x100).
    // With 200x100 source in exact mode, placed rect = [-40..160, 20..120],
    // so frame x=0 corresponds to doc x=0 -> source x=40!
    const src = makeGradientSource(200, 100);
    const region = { left: -40, top: 20, right: 160, bottom: 120 };
    const doc = { width: 500, height: 500 };

    expect(clampRegionToDocument(region, doc)).toEqual({
      left: 0,
      top: 20,
      right: 160,
      bottom: 120,
      width: 160,
      height: 100,
    });

    const frameExact = renderSourceToReferenceFrame(
      src,
      region,
      doc,
      { width: 160, height: 100 },
      "exact",
    );
    expect(frameExact).not.toBeNull();
    expect(pixelAt(frameExact!, 0, 0)).toEqual([40, 0, (40 * 3) & 0xff, 255]);
    expect(pixelAt(frameExact!, 159, 99)).toEqual([
      199,
      99,
      ((199 + 99) * 3) & 0xff,
      255,
    ]);

    // Selection overhanging right & bottom edges: [420..520, 440..540] (100x100) in 500x500 doc.
    // Clamped = [420..500, 440..500] (80x60). With 200x100 wide cover, placed = [370..570, 440..540].
    // Frame (0,0) -> doc (420,440) -> source (50, 0); Frame (79,59) -> doc (499,499) -> source (129, 59).
    const frameRightBottom = renderSourceToReferenceFrame(
      src,
      { left: 420, top: 440, right: 520, bottom: 540 },
      doc,
      { width: 80, height: 60 },
      "cover",
    );
    expect(frameRightBottom).not.toBeNull();
    expect(pixelAt(frameRightBottom!, 0, 0)).toEqual([50, 0, (50 * 3) & 0xff, 255]);
    expect(pixelAt(frameRightBottom!, 79, 59)).toEqual([
      129,
      59,
      ((129 + 59) * 3) & 0xff,
      255,
    ]);

    // Completely out-of-document region returns null.
    expect(
      renderSourceToReferenceFrame(
        src,
        { left: 600, top: 0, right: 700, bottom: 100 },
        doc,
        { width: 100, height: 100 },
        "exact",
      ),
    ).toBeNull();
  });

  it("marks centered contain letterbox margins with validMask=0 and area-averages box downsampling cleanly", () => {
    // 100x50 source in 100x100 contain -> placed [0..100, 25..75]; y < 25 and y >= 75 are invalid margins.
    const solid = new Uint8Array(100 * 50 * 4);
    for (let i = 0; i < 100 * 50; i += 1) {
      solid[i * 4] = 180;
      solid[i * 4 + 1] = 90;
      solid[i * 4 + 2] = 45;
      solid[i * 4 + 3] = 255;
    }
    const contained = renderSourceToReferenceFrame(
      { width: 100, height: 50, rgba: solid },
      { left: 0, top: 0, right: 100, bottom: 100 },
      { width: 100, height: 100 },
      { width: 100, height: 100 },
      "contain",
    );
    expect(contained).not.toBeNull();
    expect(contained!.validMask[10 * 100 + 50]).toBe(0);
    expect(pixelAt(contained!, 50, 10)).toEqual([0, 0, 0, 0]);
    expect(contained!.validMask[50 * 100 + 50]).toBe(255);
    expect(pixelAt(contained!, 50, 50)).toEqual([180, 90, 45, 255]);
    expect(contained!.validMask[90 * 100 + 50]).toBe(0);

    // 4x4 checkerboard of 0 and 200 downscaled to 2x2 averages cleanly to 100 via box filter.
    const checker = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 4; y += 1) {
      for (let x = 0; x < 4; x += 1) {
        const v = (x + y) % 2 === 0 ? 0 : 200;
        const off = (y * 4 + x) * 4;
        checker[off] = v;
        checker[off + 1] = v;
        checker[off + 2] = v;
        checker[off + 3] = 255;
      }
    }
    const downscaled = renderSourceToReferenceFrame(
      { width: 4, height: 4, rgba: checker },
      { left: 0, top: 0, right: 4, bottom: 4 },
      { width: 4, height: 4 },
      { width: 2, height: 2 },
      "exact",
    );
    expect(downscaled).not.toBeNull();
    expect(pixelAt(downscaled!, 0, 0)).toEqual([100, 100, 100, 255]);
    expect(pixelAt(downscaled!, 1, 1)).toEqual([100, 100, 100, 255]);
    expect(Array.from(downscaled!.validMask)).toEqual([255, 255, 255, 255]);
  });

  it("routes decodeImageToRgba across native PNG and WebView createImageBitmap with safe fallback", async () => {
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i += 1) {
      rgba[i * 4] = 42;
      rgba[i * 4 + 1] = 84;
      rgba[i * 4 + 2] = 126;
      rgba[i * 4 + 3] = 255;
    }
    const pngBytes = encodePng(rgba, 4, 4, 4);
    const jpegBytes = encodeJpeg(new Uint8Array(8 * 8 * 3).fill(150), 8, 8, 90, 3);

    // Without WebView decoder: PNG decodes natively, JPEG returns null safely.
    const nativePng = await decodeImageToRgba(pngBytes, "image/png");
    expect(nativePng?.width).toBe(4);
    expect(nativePng?.rgba[0]).toBe(42);
    expect(await decodeImageToRgba(jpegBytes, "image/jpeg")).toBeNull();

    // With WebView decoder ready:
    // - Full-res PNG (no maxEdge) stays native on host without calling WebView
    // - Thumbnail PNG (maxEdge <= 1024) prefers WebView fast path and falls back to native if null
    // - JPEG delegates to WebView decoder
    const mockDecode = vi.fn();
    registerWebViewImageDecoder({
      isReady: () => true,
      decode: mockDecode,
    });

    const fullPng = await decodeImageToRgba(pngBytes, "image/png");
    expect(fullPng?.width).toBe(4);
    expect(mockDecode).not.toHaveBeenCalled();

    // WebView fails on PNG thumbnail -> seamlessly falls back to pure-TS PNG decoder.
    mockDecode.mockResolvedValueOnce(null);
    const thumbPng = await decodeImageToRgba(pngBytes, "image/png", { maxEdge: 2 });
    expect(mockDecode).toHaveBeenCalledWith(pngBytes, "image/png", 2, undefined);
    expect(thumbPng?.width).toBe(2);
    expect(thumbPng?.height).toBe(2);
    expect(thumbPng?.rgba[0]).toBe(42);

    // JPEG uses WebView decoder directly.
    const fakeJpegRgba = new Uint8Array(8 * 8 * 4).fill(150);
    mockDecode.mockResolvedValueOnce({
      width: 8,
      height: 8,
      rgba: fakeJpegRgba,
      sourceWidth: 8,
      sourceHeight: 8,
    });
    const decodedJpeg = await decodeImageToRgba(jpegBytes, "image/jpeg", {
      maxEdge: 1024,
      timeoutMs: 2500,
    });
    expect(mockDecode).toHaveBeenCalledWith(jpegBytes, "image/jpeg", 1024, 2500);
    expect(decodedJpeg?.width).toBe(8);
    expect(decodedJpeg?.rgba).toBe(fakeJpegRgba);
    expect(isInProcessImageDecoderAvailable()).toBe(false);

    // An in-process zero-IPC decoder (e.g. Companion WebView2) takes full-res PNGs too.
    const inProcessDecode = vi.fn().mockResolvedValueOnce({
      width: 4,
      height: 4,
      rgba,
      sourceWidth: 4,
      sourceHeight: 4,
    });
    registerWebViewImageDecoder({
      isReady: () => true,
      inProcess: true,
      decode: inProcessDecode,
    });
    expect(isInProcessImageDecoderAvailable()).toBe(true);
    const fastFullPng = await decodeImageToRgba(pngBytes, "image/png");
    expect(inProcessDecode).toHaveBeenCalledWith(
      pngBytes,
      "image/png",
      undefined,
      undefined,
    );
    expect(fastFullPng?.width).toBe(4);
  });
});
