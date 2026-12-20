import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  restoreTrimmedFrame,
  type TrimmedPixelFrame,
} from "../../core/registration";

const mocks = vi.hoisted(() => {
  const doc = { id: 7, width: 100, height: 80 };
  return {
    doc,
    app: {
      documents: [doc],
      activeDocument: doc,
    },
    getPixels: vi.fn(),
    executeAsModal: vi.fn(async (cb: () => Promise<unknown>) => cb()),
  };
});

vi.mock("../host", () => ({
  app: mocks.app,
  core: { executeAsModal: mocks.executeAsModal },
  imaging: { getPixels: mocks.getPixels },
}));

import {
  captureLayerFrameInBounds,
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
});

describe("registration Imaging API capture hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.doc.width = 100;
    mocks.doc.height = 80;
    mocks.app.documents = [mocks.doc];
    mocks.app.activeDocument = mocks.doc;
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
});
