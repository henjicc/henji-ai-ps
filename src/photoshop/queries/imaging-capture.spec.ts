import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearDiagnostics,
  getDiagnosticEntries,
} from "../../infrastructure/diagnostics/ring-buffer";

const mocks = vi.hoisted(() => {
  const doc = {
    id: 12,
    width: 4000,
    height: 4000,
    layers: [{ id: 77, visible: true }],
  };
  return {
    doc,
    app: {
      documents: [doc],
      activeDocument: doc,
    },
    getPixels: vi.fn(),
  };
});

vi.mock("../host", () => ({
  app: mocks.app,
  imaging: { getPixels: mocks.getPixels },
}));

import {
  clearLayerPixelStrategyCache,
  readLayerPixelsResilient,
} from "./imaging-capture";

describe("readLayerPixelsResilient direct_target_native_depth fast path", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearLayerPixelStrategyCache();
    clearDiagnostics();
  });

  it("reads downscaled 16-bit layer pixels via direct_target_native_depth without full-res read or visibility isolation", async () => {
    const raw16 = new Uint16Array(800 * 1024 * 3);
    raw16[0] = 65535;
    raw16[1] = 32768;
    raw16[2] = 0;

    const getData = vi.fn().mockResolvedValue(raw16);
    const dispose = vi.fn().mockResolvedValue(undefined);

    mocks.getPixels
      .mockRejectedValueOnce(new Error("(-32005) componentSize:8 rejected on 16-bit layer"))
      .mockResolvedValueOnce({
        imageData: {
          width: 800,
          height: 1024,
          components: 3,
          getData,
          dispose,
        },
        sourceBounds: { left: 100, top: 200, right: 2600, bottom: 3400 },
        level: 0,
      });

    const bounds = {
      left: 100,
      top: 200,
      right: 2600,
      bottom: 3400,
      width: 2500,
      height: 3200,
    };
    const first = await readLayerPixelsResilient(
      12,
      77,
      bounds,
      { width: 800, height: 1024 },
      { applyAlpha: false },
    );

    expect(first).not.toBeNull();
    expect(first!.strategy).toBe("direct_target_native_depth");
    expect(first!.width).toBe(800);
    expect(first!.height).toBe(1024);
    expect([first!.data[0], first!.data[1], first!.data[2]]).toEqual([255, 128, 0]);
    expect(mocks.getPixels).toHaveBeenCalledTimes(2);
    expect(mocks.getPixels.mock.calls[0][0]).toMatchObject({
      layerID: 77,
      targetSize: { width: 800, height: 1024 },
      componentSize: 8,
    });
    expect(mocks.getPixels.mock.calls[1][0]).toMatchObject({
      layerID: 77,
      targetSize: { width: 800, height: 1024 },
      colorSpace: "RGB",
      colorProfile: "sRGB IEC61966-2.1",
    });
    expect(mocks.getPixels.mock.calls[1][0]).not.toHaveProperty("componentSize");
    expect(getData).toHaveBeenCalledWith({ chunky: true, fullRange: true });
    expect(dispose).toHaveBeenCalledOnce();

    // Strategy memory jumps directly to direct_target_native_depth on subsequent reads.
    mocks.getPixels.mockClear();
    mocks.getPixels.mockResolvedValueOnce({
      imageData: {
        width: 800,
        height: 1024,
        components: 3,
        getData: vi.fn().mockResolvedValue(raw16),
        dispose: vi.fn().mockResolvedValue(undefined),
      },
      sourceBounds: { left: 100, top: 200, right: 2600, bottom: 3400 },
      level: 0,
    });

    const second = await readLayerPixelsResilient(
      12,
      77,
      bounds,
      { width: 800, height: 1024 },
      { applyAlpha: false },
    );
    expect(second?.strategy).toBe("direct_target_native_depth");
    expect(mocks.getPixels).toHaveBeenCalledTimes(1);
    expect(mocks.getPixels.mock.calls[0][0]).not.toHaveProperty("componentSize");
    expect(mocks.getPixels.mock.calls[0][0]).toMatchObject({
      layerID: 77,
      targetSize: { width: 800, height: 1024 },
    });

    const fallbacks = getDiagnosticEntries().filter(
      (entry) => entry.event === "read_pixels_fallback",
    );
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0].detail).toMatchObject({
      target: "layer",
      strategy: "direct_target_native_depth",
    });
  });

  it("skips duplicate native-depth scaled reads on >25MP selections and skips direct_target_native_depth on 1:1 reads", async () => {
    // >25MP downscale: direct -> direct_target_native_depth -> (skips direct_no_target_size & duplicate direct_native_depth) -> isolated_composite
    const bigBounds = {
      left: 0,
      top: 0,
      right: 6000,
      bottom: 5000,
      width: 6000,
      height: 5000,
    };
    mocks.getPixels.mockImplementation(async (opts: Record<string, unknown>) => {
      if ("layerID" in opts) {
        throw new Error("(-32005) layerID failed");
      }
      return {
        imageData: {
          width: 600,
          height: 500,
          components: 3,
          getData: vi.fn().mockResolvedValue(new Uint8Array(600 * 500 * 3).fill(90)),
          dispose: vi.fn().mockResolvedValue(undefined),
        },
        sourceBounds: { left: 0, top: 0, right: 6000, bottom: 5000 },
        level: 0,
      };
    });

    const bigRead = await readLayerPixelsResilient(
      12,
      77,
      bigBounds,
      { width: 600, height: 500 },
    );
    expect(bigRead?.strategy).toBe("isolated_composite");
    // Only 2 layerID attempts (direct + direct_target_native_depth) + 1 composite call.
    expect(mocks.getPixels).toHaveBeenCalledTimes(3);

    // 1:1 read skips direct_target_native_depth and goes straight from direct -> direct_native_depth.
    clearLayerPixelStrategyCache();
    mocks.getPixels.mockReset();
    mocks.getPixels
      .mockRejectedValueOnce(new Error("(-32005) componentSize:8 rejected"))
      .mockResolvedValueOnce({
        imageData: {
          width: 64,
          height: 64,
          components: 3,
          getData: vi.fn().mockResolvedValue(new Uint16Array(64 * 64 * 3).fill(65535)),
          dispose: vi.fn().mockResolvedValue(undefined),
        },
        sourceBounds: { left: 0, top: 0, right: 64, bottom: 64 },
        level: 0,
      });

    const oneToOne = await readLayerPixelsResilient(
      12,
      77,
      { left: 0, top: 0, right: 64, bottom: 64, width: 64, height: 64 },
      { width: 64, height: 64 },
    );
    expect(oneToOne?.strategy).toBe("direct_native_depth");
    expect(mocks.getPixels).toHaveBeenCalledTimes(2);
    expect(mocks.getPixels.mock.calls[1][0]).not.toHaveProperty("targetSize");
    expect(mocks.getPixels.mock.calls[1][0]).not.toHaveProperty("componentSize");
  });
});
