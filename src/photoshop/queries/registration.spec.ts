import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  restoreTrimmedFrame,
  type TrimmedPixelFrame,
} from "../../core/registration";
import {
  clearDiagnostics,
  getDiagnosticEntries,
} from "../../infrastructure/diagnostics/ring-buffer";
import { clearLayerPixelStrategyCache } from "./imaging-capture";

interface MockLayer {
  id: number;
  kind?: string;
  visible: boolean;
  layers?: MockLayer[];
}

const mocks = vi.hoisted(() => {
  const hostControl = {
    suspendHistory: vi.fn(async () => 55),
    resumeHistory: vi.fn(async () => undefined),
  };
  const doc: {
    id: number;
    width: number;
    height: number;
    layers?: MockLayer[];
  } = { id: 7, width: 100, height: 80, layers: undefined };
  return {
    doc,
    hostControl,
    app: {
      documents: [doc],
      activeDocument: doc,
    },
    getPixels: vi.fn(),
    executeAsModal: vi.fn(
      async (cb: (ctx?: { hostControl?: typeof hostControl }) => Promise<unknown>) =>
        cb(undefined),
    ),
  };
});

vi.mock("../host", () => ({
  app: mocks.app,
  core: { executeAsModal: mocks.executeAsModal },
  imaging: { getPixels: mocks.getPixels },
}));

import {
  captureLayerFrameInBounds,
  captureRegistrationReference,
  captureStablePlacedLayerFrame,
} from "./registration";

const requested = {
  left: 0,
  top: 0,
  right: 100,
  bottom: 100,
  width: 100,
  height: 100,
};

function makeRead(level: number): TrimmedPixelFrame {
  const divisor = 2 ** level;
  return {
    frame: {
      width: 2,
      height: 2,
      components: 1,
      data: new Uint8Array([11, 22, 33, 44]),
    },
    sourceBounds: {
      left: 20 / divisor,
      top: 30 / divisor,
      right: 40 / divisor,
      bottom: 50 / divisor,
    },
    level,
  };
}

describe("registration pixel frame restoration", () => {
  it.each([0, 1, 2])(
    "restores a level-%i trimmed layer into document coordinates",
    (level) => {
      const result = restoreTrimmedFrame(makeRead(level), requested, 10, 10);
      expect(result.width).toBe(10);
      expect(result.height).toBe(10);
      expect(result.data[3 * 10 + 2]).toBe(11);
      expect(result.data[3 * 10 + 3]).toBe(22);
      expect(result.data[4 * 10 + 2]).toBe(33);
      expect(result.data[4 * 10 + 3]).toBe(44);
      expect(result.data[0]).toBe(0);
      expect(result.data[9 * 10 + 9]).toBe(0);
      expect(result.validMask?.[3 * 10 + 2]).toBe(255);
      expect(result.validMask?.[0]).toBe(0);
    },
  );

  it("uses area-weighted box downsampling for high-resolution frames without nearest-neighbor aliasing and preserves premultiplied RGBA validMask", () => {
    // 4x4 checkerboard of 0 and 200 RGB values downscaled to 2x2 should average cleanly to 100.
    const checker = new Uint8Array(4 * 4 * 3);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const v = (x + y) % 2 === 0 ? 0 : 200;
        const off = (y * 4 + x) * 3;
        checker[off] = v;
        checker[off + 1] = v;
        checker[off + 2] = v;
      }
    }
    const downscaledRgb = restoreTrimmedFrame(
      {
        frame: { width: 4, height: 4, components: 3, data: checker },
        sourceBounds: { left: 0, top: 0, right: 4, bottom: 4 },
        level: 0,
      },
      { left: 0, top: 0, right: 4, bottom: 4, width: 4, height: 4 },
      2,
      2,
    );
    expect(Array.from(downscaledRgb.data)).toEqual(new Array(2 * 2 * 3).fill(100));
    expect(Array.from(downscaledRgb.validMask!)).toEqual([255, 255, 255, 255]);

    // 4x4 RGBA: top half opaque red (200, 40, 20, 255), bottom half transparent (0,0,0,0).
    // Downscaled to 1x1 must keep pure red color (no dark halo bleed) and mark validMask=0.
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 4; x++) {
        const off = (y * 4 + x) * 4;
        rgba[off] = 200;
        rgba[off + 1] = 40;
        rgba[off + 2] = 20;
        rgba[off + 3] = 255;
      }
    }
    const downscaledRgba = restoreTrimmedFrame(
      {
        frame: { width: 4, height: 4, components: 4, data: rgba },
        sourceBounds: { left: 0, top: 0, right: 4, bottom: 4 },
        level: 0,
      },
      { left: 0, top: 0, right: 4, bottom: 4, width: 4, height: 4 },
      1,
      1,
    );
    expect(Array.from(downscaledRgba.data)).toEqual([200, 40, 20, 128]);
    expect(downscaledRgba.validMask![0]).toBe(0);
  });
});

describe("registration Imaging API capture hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearLayerPixelStrategyCache();
    clearDiagnostics();
    mocks.doc.width = 100;
    mocks.doc.height = 80;
    mocks.doc.layers = undefined;
    mocks.app.documents = [mocks.doc];
    mocks.app.activeDocument = mocks.doc;
    mocks.hostControl.suspendHistory.mockReset().mockResolvedValue(55);
    mocks.hostControl.resumeHistory.mockReset().mockResolvedValue(undefined);
    mocks.executeAsModal.mockReset().mockImplementation(async (cb) =>
      cb({ hostControl: mocks.hostControl }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("normalizes Uint16Array, Float32Array, cross-realm Uint8Array, and raw ArrayBuffer with sourceBounds/level fallbacks", async () => {
    const crossRealm = vm.runInNewContext(
      "new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120])",
    );
    expect(crossRealm instanceof Uint8Array).toBe(false);

    const payloads: Array<{ raw: unknown; expectedFirst: [number, number, number] }> = [
      {
        raw: new Uint16Array([0, 32768, 65535, 0, 32768, 65535, 0, 32768, 65535, 0, 32768, 65535]),
        expectedFirst: [0, 128, 255],
      },
      {
        raw: new Float32Array([0, 0.5, 1, 0, 0.5, 1, 0, 0.5, 1, 0, 0.5, 1]),
        expectedFirst: [0, 128, 255],
      },
      {
        raw: crossRealm,
        expectedFirst: [10, 20, 30],
      },
      {
        raw: new Uint8Array([15, 25, 35, 15, 25, 35, 15, 25, 35, 15, 25, 35]).buffer,
        expectedFirst: [15, 25, 35],
      },
    ];

    for (const { raw, expectedFirst } of payloads) {
      const dispose = vi.fn().mockResolvedValue(undefined);
      mocks.getPixels.mockResolvedValueOnce({
        imageData: {
          width: 2,
          height: 2,
          components: 3,
          getData: vi.fn().mockResolvedValue(raw),
          dispose,
        },
        // Omit sourceBounds and level to verify fallback handling.
        sourceBounds: undefined,
        level: undefined,
      });

      const frame = await captureLayerFrameInBounds(
        7,
        42,
        { left: -10, top: -5, right: 120, bottom: 90, width: 130, height: 95 },
        2,
        2,
      );

      expect(frame).not.toBeNull();
      expect([frame!.data[0], frame!.data[1], frame!.data[2]]).toEqual(
        expectedFirst,
      );
      expect(dispose).toHaveBeenCalledOnce();
    }

    // Verify sourceBounds were clamped to doc [0..100, 0..80].
    expect(mocks.getPixels).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 7,
        layerID: 42,
        sourceBounds: { left: 0, top: 0, right: 100, bottom: 80 },
      }),
    );
  });

  it("retries when initial placed-layer read returns null and stabilizes within 6 attempts", async () => {
    vi.useFakeTimers();
    const stablePixels = new Uint8Array(2 * 2 * 3).fill(140);
    const makeResult = (data: Uint8Array) => ({
      imageData: {
        width: 2,
        height: 2,
        components: 3,
        getData: vi.fn().mockResolvedValue(data),
        dispose: vi.fn().mockResolvedValue(undefined),
      },
      sourceBounds: { left: 0, top: 0, right: 100, bottom: 80 },
      level: 0,
    });

    // Attempt 1: empty/null; Attempt 2: warming frame; Attempt 3: settled; Attempt 4: matches -> stable!
    mocks.getPixels
      .mockResolvedValueOnce({
        imageData: { width: 0, height: 0, components: 3, getData: vi.fn(), dispose: vi.fn() },
      })
      .mockResolvedValueOnce(makeResult(new Uint8Array(2 * 2 * 3).fill(20)))
      .mockResolvedValueOnce(makeResult(stablePixels))
      .mockResolvedValueOnce(makeResult(stablePixels));

    const promise = captureStablePlacedLayerFrame(
      7,
      42,
      { left: 0, top: 0, right: 100, bottom: 80, width: 100, height: 80 },
      2,
      2,
    );
    await vi.runAllTimersAsync();
    const stable = await promise;

    expect(stable).not.toBeNull();
    expect(stable!.stable).toBe(true);
    expect(stable!.attempts).toBe(4);
    expect(stable!.frame.data[0]).toBe(140);
  });

  it("falls back Tier 0 (-32005) -> Tier 1 (direct_target_native_depth) -> Tier 2 (direct_no_target_size) and passes fullRange: true", async () => {
    const getData = vi.fn().mockResolvedValue(new Uint8Array(4 * 4 * 3).fill(180));
    mocks.doc.width = 4;
    mocks.doc.height = 4;
    mocks.getPixels
      .mockRejectedValueOnce(new Error("getPixels failed (-32005)"))
      .mockRejectedValueOnce(new Error("targetSize native depth failed (-32005)"))
      .mockResolvedValueOnce({
        imageData: {
          width: 4,
          height: 4,
          components: 3,
          getData,
          dispose: vi.fn().mockResolvedValue(undefined),
        },
        sourceBounds: { left: 0, top: 0, right: 4, bottom: 4 },
        level: 0,
      });

    const frame = await captureLayerFrameInBounds(
      7,
      42,
      { left: 0, top: 0, right: 4, bottom: 4, width: 4, height: 4 },
      2,
      2,
    );

    expect(frame).not.toBeNull();
    expect(frame!.data[0]).toBe(180);
    expect(mocks.getPixels).toHaveBeenCalledTimes(3);
    expect(mocks.getPixels.mock.calls[0][0]).toMatchObject({
      layerID: 42,
      targetSize: { width: 2, height: 2 },
      componentSize: 8,
    });
    expect(mocks.getPixels.mock.calls[1][0]).toMatchObject({
      layerID: 42,
      targetSize: { width: 2, height: 2 },
      colorSpace: "RGB",
      colorProfile: "sRGB IEC61966-2.1",
    });
    expect(mocks.getPixels.mock.calls[1][0]).not.toHaveProperty("componentSize");
    expect(mocks.getPixels.mock.calls[2][0]).not.toHaveProperty("targetSize");
    expect(mocks.getPixels.mock.calls[2][0]).toMatchObject({
      layerID: 42,
      componentSize: 8,
      colorSpace: "RGB",
      colorProfile: "sRGB IEC61966-2.1",
    });
    expect(getData).toHaveBeenCalledWith({ chunky: true, fullRange: true });

    const fallbacks = getDiagnosticEntries().filter(
      (entry) => entry.event === "read_pixels_fallback",
    );
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0].detail).toMatchObject({
      target: "layer",
      strategy: "direct_no_target_size",
    });
  });

  it("falls back Tier 0 -> Tier 1 -> Tier 2 -> Tier 3 (native 16-bit depth) with fullRange: true preserving full brightness", async () => {
    mocks.doc.width = 4;
    mocks.doc.height = 4;
    const getData = vi.fn(async (opts?: { chunky?: boolean; fullRange?: boolean }) => {
      // Simulate real Photoshop 16-bit behavior: fullRange=true returns [0..65535],
      // omitting fullRange returns half-range [0..32768].
      const white = opts?.fullRange ? 65535 : 32768;
      const mid = opts?.fullRange ? 32768 : 16384;
      const buf = new Uint16Array(4 * 4 * 3);
      for (let i = 0; i < 4 * 4; i++) {
        buf[i * 3] = white;
        buf[i * 3 + 1] = mid;
        buf[i * 3 + 2] = 0;
      }
      return buf;
    });

    mocks.getPixels
      .mockRejectedValueOnce(new Error("(-32005) targetSize + 8-bit rejected"))
      .mockRejectedValueOnce(new Error("(-32005) targetSize native depth rejected"))
      .mockRejectedValueOnce(new Error("(-32005) componentSize:8 rejected"))
      .mockResolvedValueOnce({
        imageData: {
          width: 4,
          height: 4,
          components: 3,
          getData,
          dispose: vi.fn().mockResolvedValue(undefined),
        },
        sourceBounds: { left: 0, top: 0, right: 4, bottom: 4 },
        level: 0,
      });

    const frame = await captureLayerFrameInBounds(
      7,
      42,
      { left: 0, top: 0, right: 4, bottom: 4, width: 4, height: 4 },
      2,
      2,
    );

    expect(frame).not.toBeNull();
    expect([frame!.data[0], frame!.data[1], frame!.data[2]]).toEqual([255, 128, 0]);
    expect(mocks.getPixels).toHaveBeenCalledTimes(4);
    expect(mocks.getPixels.mock.calls[3][0]).not.toHaveProperty("targetSize");
    expect(mocks.getPixels.mock.calls[3][0]).not.toHaveProperty("componentSize");
    expect(mocks.getPixels.mock.calls[3][0]).toMatchObject({
      layerID: 42,
      colorSpace: "RGB",
      colorProfile: "sRGB IEC61966-2.1",
    });
    expect(getData).toHaveBeenCalledWith({ chunky: true, fullRange: true });
  });

  it("falls back to Tier 4 (isolated_composite without layerID), survives nested suspendHistory error, strictly restores visibility, and remembers the strategy", async () => {
    const siblingInside: MockLayer = { id: 10, visible: true };
    const targetLayer: MockLayer = { id: 42, visible: false };
    const ancestorGroup: MockLayer = {
      id: 9,
      kind: "group",
      visible: false,
      layers: [siblingInside, targetLayer],
    };
    const siblingTop: MockLayer = { id: 2, visible: true };
    const alreadyHiddenTop: MockLayer = { id: 3, visible: false };
    mocks.doc.layers = [ancestorGroup, siblingTop, alreadyHiddenTop];
    mocks.doc.width = 4;
    mocks.doc.height = 4;

    // Simulate outer executeImagePlacement already holding an active history suspension.
    mocks.hostControl.suspendHistory.mockRejectedValue(
      new Error("History is already suspended for this document"),
    );

    const visibilitySnapshots: Array<Record<number, boolean>> = [];
    const compositePixels = new Uint8Array(2 * 2 * 3).fill(210);
    mocks.getPixels.mockImplementation(async (opts: Record<string, unknown>) => {
      if ("layerID" in opts) {
        throw new Error("(-32005) layerID unsupported for 16-bit smart object");
      }
      visibilitySnapshots.push({
        9: ancestorGroup.visible,
        10: siblingInside.visible,
        42: targetLayer.visible,
        2: siblingTop.visible,
        3: alreadyHiddenTop.visible,
      });
      return {
        imageData: {
          width: 2,
          height: 2,
          components: 3,
          getData: vi.fn().mockResolvedValue(compositePixels),
          dispose: vi.fn().mockResolvedValue(undefined),
        },
        sourceBounds: { left: 0, top: 0, right: 4, bottom: 4 },
        level: 0,
      };
    });

    const first = await captureLayerFrameInBounds(
      7,
      42,
      { left: 0, top: 0, right: 4, bottom: 4, width: 4, height: 4 },
      2,
      2,
    );

    expect(first).not.toBeNull();
    expect(first!.data[0]).toBe(210);
    // Tier 0..3 all threw -> Tier 4 composite succeeded on call 5.
    expect(mocks.getPixels).toHaveBeenCalledTimes(5);
    expect(mocks.getPixels.mock.calls[4][0]).not.toHaveProperty("layerID");
    // During Tier 3 read, only target and its ancestor group were visible.
    expect(visibilitySnapshots).toEqual([
      { 9: true, 10: false, 42: true, 2: false, 3: false },
    ]);
    // All visibilities restored exactly in finally.
    expect(ancestorGroup.visible).toBe(false);
    expect(siblingInside.visible).toBe(true);
    expect(targetLayer.visible).toBe(false);
    expect(siblingTop.visible).toBe(true);
    expect(alreadyHiddenTop.visible).toBe(false);
    // Outer suspendHistory failed -> resumeHistory was not called with invalid ID.
    expect(mocks.hostControl.resumeHistory).not.toHaveBeenCalled();

    // Second read for the same (docId=7, layerId=42) uses strategy memory and
    // jumps straight to Tier 3 (1 getPixels call, no layerID, no duplicate fallback log).
    mocks.getPixels.mockClear();
    const second = await captureLayerFrameInBounds(
      7,
      42,
      { left: 0, top: 0, right: 4, bottom: 4, width: 4, height: 4 },
      2,
      2,
    );
    expect(second).not.toBeNull();
    expect(mocks.getPixels).toHaveBeenCalledTimes(1);
    expect(mocks.getPixels.mock.calls[0][0]).not.toHaveProperty("layerID");
    expect(ancestorGroup.visible).toBe(false);
    expect(siblingInside.visible).toBe(true);
    expect(targetLayer.visible).toBe(false);
    expect(siblingTop.visible).toBe(true);

    const fallbacks = getDiagnosticEntries().filter(
      (entry) => entry.event === "read_pixels_fallback",
    );
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0].detail).toMatchObject({
      target: "layer",
      strategy: "isolated_composite",
    });
  });

  it("resumes history with commit=false and restores visibility even when Tier 3 composite read fails", async () => {
    const targetLayer: MockLayer = { id: 42, visible: true };
    const sibling: MockLayer = { id: 2, visible: true };
    mocks.doc.layers = [targetLayer, sibling];
    mocks.doc.width = 4;
    mocks.doc.height = 4;
    mocks.getPixels.mockRejectedValue(new Error("(-32005) hard failure"));

    const frame = await captureLayerFrameInBounds(
      7,
      42,
      { left: 0, top: 0, right: 4, bottom: 4, width: 4, height: 4 },
      2,
      2,
    );

    expect(frame).toBeNull();
    expect(sibling.visible).toBe(true);
    expect(targetLayer.visible).toBe(true);
    expect(mocks.hostControl.suspendHistory).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(55, false);
  });

  it("fast-stops captureStablePlacedLayerFrame after 2 attempts when every tier throws deterministic API errors", async () => {
    vi.useFakeTimers();
    mocks.doc.layers = [{ id: 42, visible: true }];
    mocks.getPixels.mockRejectedValue(new Error("(-32005) fatal"));

    const promise = captureStablePlacedLayerFrame(
      7,
      42,
      { left: 0, top: 0, right: 100, bottom: 80, width: 100, height: 80 },
      50,
      40,
    );
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toBeNull();
    // Should stop after 2 error attempts instead of burning all 6 backoff attempts.
    expect(mocks.executeAsModal).toHaveBeenCalledTimes(2);
    const placedEvents = getDiagnosticEntries().filter(
      (entry) => entry.event === "placed_frame",
    );
    expect(placedEvents[placedEvents.length - 1]?.detail).toMatchObject({
      attempts: 2,
      errorCount: 2,
      fastStopped: true,
    });
  });

  it("omits redundant targetSize on 1:1 captureRegistrationReference and falls back to native depth on error", async () => {
    mocks.doc.width = 64;
    mocks.doc.height = 64;
    const pixels16 = new Uint16Array(64 * 64 * 3).fill(65535);
    mocks.getPixels
      .mockRejectedValueOnce(new Error("(-32005) 8-bit conversion rejected"))
      .mockResolvedValueOnce({
        imageData: {
          width: 64,
          height: 64,
          components: 3,
          getData: vi.fn().mockResolvedValue(pixels16),
          dispose: vi.fn().mockResolvedValue(undefined),
        },
        sourceBounds: { left: 0, top: 0, right: 64, bottom: 64 },
        level: 0,
      });

    const ref = await captureRegistrationReference(
      7,
      { left: 0, top: 0, right: 64, bottom: 64, width: 64, height: 64 },
      1024,
    );

    expect(ref).not.toBeNull();
    expect(ref!.data[0]).toBe(255);
    expect(mocks.getPixels).toHaveBeenCalledTimes(2);
    expect(mocks.getPixels.mock.calls[0][0]).not.toHaveProperty("targetSize");
    expect(mocks.getPixels.mock.calls[0][0]).toMatchObject({ componentSize: 8 });
    expect(mocks.getPixels.mock.calls[1][0]).not.toHaveProperty("targetSize");
    expect(mocks.getPixels.mock.calls[1][0]).not.toHaveProperty("componentSize");
  });

  it("uses progressive short backoff (20, 40, 80, 160, 320, 480ms) and skips nested executeAsModal when inModal is true", async () => {
    vi.useFakeTimers();
    const callTimestamps: number[] = [];
    const stablePixels = new Uint8Array(2 * 2 * 3).fill(155);
    const makeRead = (val: number) => ({
      imageData: {
        width: 2,
        height: 2,
        components: 3,
        getData: vi.fn().mockResolvedValue(new Uint8Array(2 * 2 * 3).fill(val)),
        dispose: vi.fn().mockResolvedValue(undefined),
      },
      sourceBounds: { left: 0, top: 0, right: 100, bottom: 80 },
      level: 0,
    });

    // 6 distinct frames to observe all 6 backoff delays: 20, 40, 80, 160, 320, 480ms.
    let idx = 0;
    const vals = [10, 40, 80, 120, 160, 200];
    mocks.getPixels.mockImplementation(async () => {
      callTimestamps.push(Date.now());
      return makeRead(vals[idx++] ?? 200);
    });

    const t0 = Date.now();
    const promiseAll = captureStablePlacedLayerFrame(
      7,
      42,
      { left: 0, top: 0, right: 100, bottom: 80, width: 100, height: 80 },
      2,
      2,
      { inModal: true },
    );
    await vi.runAllTimersAsync();
    const resAll = await promiseAll;

    expect(resAll?.stable).toBe(false);
    expect(resAll?.attempts).toBe(6);
    expect(mocks.executeAsModal).not.toHaveBeenCalled();
    const deltas = callTimestamps.map((ts, i) =>
      i === 0 ? ts - t0 : ts - callTimestamps[i - 1],
    );
    expect(deltas).toEqual([20, 40, 80, 160, 320, 480]);

    // Typical already-settled smart object stabilizes in 2 reads (20 + 40 = 60ms).
    mocks.getPixels.mockReset().mockResolvedValue({
      imageData: {
        width: 2,
        height: 2,
        components: 3,
        getData: vi.fn().mockResolvedValue(stablePixels),
        dispose: vi.fn().mockResolvedValue(undefined),
      },
      sourceBounds: { left: 0, top: 0, right: 100, bottom: 80 },
      level: 0,
    });
    const tFast = Date.now();
    const fastPromise = captureStablePlacedLayerFrame(
      7,
      42,
      { left: 0, top: 0, right: 100, bottom: 80, width: 100, height: 80 },
      2,
      2,
      { inModal: true },
    );
    await vi.runAllTimersAsync();
    const fast = await fastPromise;
    expect(fast?.stable).toBe(true);
    expect(fast?.attempts).toBe(2);
    expect(Date.now() - tFast).toBe(60);
    expect(mocks.executeAsModal).not.toHaveBeenCalled();

    // captureRegistrationReference also respects inModal: true.
    mocks.doc.width = 64;
    mocks.doc.height = 64;
    mocks.getPixels.mockResolvedValueOnce({
      imageData: {
        width: 64,
        height: 64,
        components: 4,
        getData: vi.fn().mockResolvedValue(
          (() => {
            const rgba = new Uint8Array(64 * 64 * 4).fill(255);
            rgba[3] = 0; // first pixel transparent
            return rgba;
          })(),
        ),
        dispose: vi.fn().mockResolvedValue(undefined),
      },
      sourceBounds: { left: 0, top: 0, right: 64, bottom: 64 },
      level: 0,
    });
    const ref = await captureRegistrationReference(
      7,
      { left: 0, top: 0, right: 64, bottom: 64, width: 64, height: 64 },
      1024,
      { inModal: true },
    );
    expect(ref).not.toBeNull();
    expect(ref!.validMask?.[0]).toBe(0);
    expect(ref!.validMask?.[1]).toBe(255);
    expect(mocks.executeAsModal).not.toHaveBeenCalled();
  });
});
