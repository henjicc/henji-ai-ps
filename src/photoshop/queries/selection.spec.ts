import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const targetDocument = {
    id: 42,
    width: 800,
    height: 600,
    layers: [{ isBackgroundLayer: true }],
    crop: vi.fn(async () => {}),
    resizeImage: vi.fn(async () => {}),
    flatten: vi.fn(async () => {}),
    changeMode: vi.fn(async () => {}),
    convertProfile: vi.fn(async () => {}),
    bitsPerChannel: 8,
  };
  const otherDocument = {
    id: 7,
    width: 400,
    height: 300,
    layers: [{ isBackgroundLayer: true }],
    crop: vi.fn(async () => {}),
    resizeImage: vi.fn(async () => {}),
    flatten: vi.fn(async () => {}),
    changeMode: vi.fn(async () => {}),
    convertProfile: vi.fn(async () => {}),
    bitsPerChannel: 8,
  };
  const app = {
    documents: [targetDocument, otherDocument],
    activeDocument: otherDocument,
  };
  const tempFile = {
    read: vi.fn(async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer),
    delete: vi.fn(async () => {}),
  };
  const fs = {
    getTemporaryFolder: vi.fn(async () => ({
      createFile: vi.fn(async () => tempFile),
    })),
    createSessionToken: vi.fn(async () => "tok_temp_sel"),
  };
  const hostControl = {
    suspendHistory: vi.fn(async () => 101),
    resumeHistory: vi.fn(async () => {}),
  };
  const imaging: {
    getPixels?: ReturnType<typeof vi.fn>;
    getSelection?: ReturnType<typeof vi.fn>;
    createImageDataFromBuffer?: ReturnType<typeof vi.fn>;
    putSelection?: ReturnType<typeof vi.fn>;
  } = {
    getPixels: vi.fn(),
    getSelection: vi.fn(),
    createImageDataFromBuffer: vi.fn(),
    putSelection: vi.fn(),
  };
  return {
    app,
    targetDocument,
    otherDocument,
    tempFile,
    fs,
    hostControl,
    imaging,
    batchPlay: vi.fn(),
    executeAsModal: vi.fn(
      async (callback: (ctx: { hostControl: typeof hostControl }) => Promise<void>) =>
        callback({ hostControl }),
    ),
  };
});

vi.mock("../host", () => ({
  app: mocks.app,
  action: { batchPlay: mocks.batchPlay },
  core: { executeAsModal: mocks.executeAsModal },
  constants: {
    ChangeMode: { RGB: "RGB" },
    BitsPerChannelType: { EIGHT: 8 },
    Intent: { RELATIVECOLORIMETRIC: "relativeColorimetric" },
  },
  fs: mocks.fs,
  formats: { binary: "binary" },
  imaging: mocks.imaging,
}));

import {
  clearDiagnostics,
  getDiagnosticEntries,
} from "../../infrastructure/diagnostics/ring-buffer";
import { restoreSelection, setSelection } from "../commands/selection";
import {
  captureSelectionMaskSnapshot,
  getSelectionBounds,
  getSelectionCapture,
  readSelectionBounds,
} from "./selection";

describe("selection document identity", () => {
  beforeEach(() => {
    clearDiagnostics();
    mocks.app.documents = [mocks.targetDocument, mocks.otherDocument];
    mocks.app.activeDocument = mocks.otherDocument;
    mocks.targetDocument.layers = [{ isBackgroundLayer: true }];
    mocks.targetDocument.crop.mockClear();
    mocks.targetDocument.resizeImage.mockClear();
    mocks.targetDocument.flatten.mockClear();
    mocks.fs.getTemporaryFolder.mockClear();
    mocks.batchPlay.mockReset();
    mocks.executeAsModal.mockClear();
    mocks.hostControl.suspendHistory.mockClear();
    mocks.hostControl.resumeHistory.mockClear();
    mocks.imaging.getPixels = vi.fn();
    mocks.imaging.getSelection = vi.fn();
    mocks.imaging.createImageDataFromBuffer = vi.fn();
    mocks.imaging.putSelection = vi.fn();
  });

  it("queries selection bounds by document ID without following the active tab", async () => {
    mocks.batchPlay.mockResolvedValueOnce([
      {
        selection: {
          left: { _value: 10 },
          top: { _value: 20 },
          right: { _value: 110 },
          bottom: { _value: 220 },
        },
      },
    ]);

    await expect(getSelectionBounds(42)).resolves.toMatchObject({
      left: 10,
      top: 20,
      width: 100,
      height: 200,
    });
    expect(mocks.batchPlay).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          _target: [
            { _property: "selection" },
            { _ref: "document", _id: 42 },
          ],
        }),
      ],
      { synchronousExecution: true },
    );
    expect(mocks.app.activeDocument.id).toBe(7);
  });

  it("activates the target document inside the selection modal", async () => {
    mocks.batchPlay.mockImplementationOnce(async () => {
      expect(mocks.app.activeDocument.id).toBe(42);
      return [{}];
    });

    await setSelection(20, 10, 220, 110, 42);

    expect(mocks.executeAsModal).toHaveBeenCalledOnce();
    expect(mocks.batchPlay).toHaveBeenCalledOnce();
  });

  it("distinguishes confirmed no-selection from error descriptors, exceptions, and invalid bounds", async () => {
    // Confirmed no selection: PS 25.0+ returns [{}] with no selection property
    mocks.batchPlay.mockResolvedValueOnce([{}]);
    await expect(readSelectionBounds(42)).resolves.toEqual({ status: "none" });
    mocks.batchPlay.mockResolvedValueOnce([{}]);
    await expect(getSelectionBounds(42)).resolves.toBeNull();

    // Explicit batchPlay error descriptor -> error (must NOT look like no selection)
    mocks.batchPlay.mockResolvedValueOnce([
      { _obj: "error", message: "Selection unavailable" },
    ]);
    await expect(readSelectionBounds(42)).resolves.toEqual({
      status: "error",
      message: "Selection unavailable",
    });
    mocks.batchPlay.mockResolvedValueOnce([
      { _obj: "error", message: "Selection unavailable" },
    ]);
    await expect(getSelectionBounds(42)).rejects.toThrow(
      "Selection unavailable",
    );

    // Thrown host exception -> error
    mocks.batchPlay.mockRejectedValueOnce(new Error("Host busy"));
    await expect(getSelectionBounds(42)).rejects.toThrow("Host busy");

    // Empty descriptor array -> error
    mocks.batchPlay.mockResolvedValueOnce([]);
    await expect(getSelectionBounds(42)).rejects.toThrow();

    // Invalid zero-area bounds -> error
    mocks.batchPlay.mockResolvedValueOnce([
      {
        selection: {
          left: { _value: 50 },
          top: { _value: 50 },
          right: { _value: 50 },
          bottom: { _value: 100 },
        },
      },
    ]);
    await expect(getSelectionBounds(42)).rejects.toThrow(/Invalid selection/i);

    // Target document closed -> error
    await expect(getSelectionBounds(999)).rejects.toThrow(
      /Target document is not open/i,
    );
  });

  it("rejects when setSelection returns a Photoshop error descriptor", async () => {
    mocks.batchPlay.mockResolvedValueOnce([
      { _obj: "error", message: "Cannot set selection" },
    ]);
    await expect(setSelection(0, 0, 100, 100, 42)).rejects.toThrow(
      "Cannot set selection",
    );
  });

  it("captures selection non-destructively via Imaging API without cropping, mutating history, switching tabs, or writing temp files", async () => {
    const dispose = vi.fn(async () => {});
    const rgb = new Uint8Array(40 * 20 * 3);
    for (let i = 0; i < 40 * 20; i += 1) {
      rgb[i * 3] = 200;
      rgb[i * 3 + 1] = 100;
      rgb[i * 3 + 2] = 50;
    }
    mocks.imaging.getPixels!.mockResolvedValueOnce({
      imageData: {
        width: 40,
        height: 20,
        components: 3,
        getData: vi.fn(async () => rgb),
        dispose,
      },
      sourceBounds: { left: 10, top: 20, right: 90, bottom: 60 },
      level: 0,
    });

    const capture = await getSelectionCapture(
      40,
      1024,
      42,
      { width: 800, height: 600 },
      { left: 10, top: 20, right: 90, bottom: 60, width: 80, height: 40 },
    );

    expect(capture.base64).toMatch(/^data:image\/jpeg;base64,/);
    expect(capture.registrationReference).toMatchObject({
      width: 40,
      height: 20,
      components: 3,
    });
    expect(mocks.imaging.getPixels).toHaveBeenCalledWith({
      documentID: 42,
      sourceBounds: { left: 10, top: 20, right: 90, bottom: 60 },
      targetSize: { width: 40, height: 20 },
      colorSpace: "RGB",
      colorProfile: "sRGB IEC61966-2.1",
      componentSize: 8,
      applyAlpha: true,
    });
    expect(dispose).toHaveBeenCalledOnce();
    // Zero document mutation, zero canvas flicker, zero active tab switch, zero disk I/O
    expect(mocks.batchPlay).not.toHaveBeenCalled();
    expect(mocks.targetDocument.crop).not.toHaveBeenCalled();
    expect(mocks.targetDocument.resizeImage).not.toHaveBeenCalled();
    expect(mocks.targetDocument.flatten).not.toHaveBeenCalled();
    expect(mocks.hostControl.suspendHistory).not.toHaveBeenCalled();
    expect(mocks.fs.getTemporaryFolder).not.toHaveBeenCalled();
    expect(mocks.app.activeDocument.id).toBe(7);
  });

  it("restores trimmed transparent margins onto white canvas when Imaging API returns smaller sourceBounds", async () => {
    const dispose = vi.fn(async () => {});
    // Only the bottom-right 20x20 quadrant has dark blue pixels; top/left trimmed by PS.
    const trimmed = new Uint8Array(20 * 20 * 3);
    for (let i = 0; i < 20 * 20; i += 1) {
      trimmed[i * 3] = 20;
      trimmed[i * 3 + 1] = 40;
      trimmed[i * 3 + 2] = 220;
    }
    const getData = vi.fn(async () => trimmed);
    mocks.imaging.getPixels!.mockResolvedValueOnce({
      imageData: {
        width: 20,
        height: 20,
        components: 3,
        getData,
        dispose,
      },
      sourceBounds: { left: 20, top: 20, right: 40, bottom: 40 },
      level: 0,
    });

    const capture = await getSelectionCapture(
      undefined,
      1024,
      42,
      { width: 800, height: 600 },
      { left: 0, top: 0, right: 40, bottom: 40, width: 40, height: 40 },
    );

    expect(capture.base64).toMatch(/^data:image\/jpeg;base64,/);
    expect(mocks.imaging.getPixels!.mock.calls[0][0]).not.toHaveProperty("targetSize");
    expect(getData).toHaveBeenCalledWith({ chunky: true, fullRange: true });
    const ref = capture.registrationReference!;
    expect(ref.width).toBe(40);
    expect(ref.height).toBe(40);
    // Top-left (0,0) was trimmed transparent margin -> matted to pure white
    expect([ref.data[0], ref.data[1], ref.data[2]]).toEqual([255, 255, 255]);
    // Bottom-right (30,30) retains the dark blue pixel
    const brOffset = (30 * 40 + 30) * 3;
    expect([
      ref.data[brOffset],
      ref.data[brOffset + 1],
      ref.data[brOffset + 2],
    ]).toEqual([20, 40, 220]);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("fails closed on document dimension mismatch without falling back to legacy crop", async () => {
    await expect(
      getSelectionCapture(
        undefined,
        1024,
        42,
        { width: 999, height: 600 },
        { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 },
      ),
    ).rejects.toThrow(/dimensions changed/i);

    expect(mocks.imaging.getPixels).not.toHaveBeenCalled();
    expect(mocks.targetDocument.crop).not.toHaveBeenCalled();
  });

  it("falls back to legacy history-suspended crop cleanly on single-layer Background docs when Imaging API is unavailable", async () => {
    mocks.imaging.getPixels = undefined;
    mocks.batchPlay
      .mockResolvedValueOnce([
        {
          selection: {
            left: { _value: 10 },
            top: { _value: 20 },
            right: { _value: 210 },
            bottom: { _value: 320 },
          },
        },
      ])
      // save JPEG
      .mockResolvedValueOnce([{}]);

    const capture = await getSelectionCapture(undefined, 1024, 42, {
      width: 800,
      height: 600,
    });

    expect(capture.base64).toMatch(/^data:image\/jpeg;base64,/);
    expect(mocks.targetDocument.crop).toHaveBeenCalledWith({
      left: 10,
      top: 20,
      right: 210,
      bottom: 320,
    });
    expect(mocks.targetDocument.flatten).not.toHaveBeenCalled();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(101, false);
  });

  it("retries direct_target_native_depth, without targetSize, and at native 16-bit depth before falling back to legacy crop", async () => {
    const dispose = vi.fn(async () => {});
    const pixels16 = new Uint16Array(80 * 40 * 3);
    for (let i = 0; i < 80 * 40; i += 1) {
      pixels16[i * 3] = 65535;
      pixels16[i * 3 + 1] = 32768;
      pixels16[i * 3 + 2] = 0;
    }
    const getData = vi.fn(async (opts?: { chunky?: boolean; fullRange?: boolean }) =>
      opts?.fullRange ? pixels16 : new Uint16Array(80 * 40 * 3).fill(16384),
    );
    mocks.imaging.getPixels!
      .mockRejectedValueOnce(new Error("(-32005) targetSize + 8-bit rejected"))
      .mockRejectedValueOnce(new Error("(-32005) targetSize native depth rejected"))
      .mockRejectedValueOnce(new Error("(-32005) componentSize:8 rejected"))
      .mockResolvedValueOnce({
        imageData: {
          width: 80,
          height: 40,
          components: 3,
          getData,
          dispose,
        },
        sourceBounds: { left: 10, top: 20, right: 90, bottom: 60 },
        level: 0,
      });

    const capture = await getSelectionCapture(
      40,
      1024,
      42,
      { width: 800, height: 600 },
      { left: 10, top: 20, right: 90, bottom: 60, width: 80, height: 40 },
    );

    expect(capture.base64).toMatch(/^data:image\/jpeg;base64,/);
    expect([
      capture.registrationReference!.data[0],
      capture.registrationReference!.data[1],
      capture.registrationReference!.data[2],
    ]).toEqual([255, 128, 0]);
    expect(mocks.imaging.getPixels).toHaveBeenCalledTimes(4);
    expect(mocks.imaging.getPixels!.mock.calls[1][0]).toHaveProperty("targetSize");
    expect(mocks.imaging.getPixels!.mock.calls[1][0]).not.toHaveProperty("componentSize");
    expect(mocks.imaging.getPixels!.mock.calls[2][0]).not.toHaveProperty("targetSize");
    expect(mocks.imaging.getPixels!.mock.calls[2][0]).toMatchObject({ componentSize: 8 });
    expect(mocks.imaging.getPixels!.mock.calls[3][0]).not.toHaveProperty("targetSize");
    expect(mocks.imaging.getPixels!.mock.calls[3][0]).not.toHaveProperty("componentSize");
    expect(mocks.targetDocument.crop).not.toHaveBeenCalled();
    expect(
      getDiagnosticEntries().some(
        (entry) => entry.event === "selection_imaging_fallback",
      ),
    ).toBe(false);
  });

  it("falls back to legacy crop and logs selection_imaging_fallback when all Imaging API tiers reject and survives mergeVisible unavailable error", async () => {
    mocks.imaging.getPixels!.mockRejectedValue(
      new Error("Unsupported color mode CMYK"),
    );
    mocks.targetDocument.layers = [
      { isBackgroundLayer: false },
      { isBackgroundLayer: true },
    ];
    mocks.batchPlay
      .mockResolvedValueOnce([
        {
          selection: {
            left: { _value: 0 },
            top: { _value: 0 },
            right: { _value: 100 },
            bottom: { _value: 100 },
          },
        },
      ])
      // mergeVisible returns localized Photoshop unavailable error
      .mockResolvedValueOnce([
        { _obj: "error", message: "命令“合并可见图层”当前不可用。" },
      ])
      // save JPEG succeeds
      .mockResolvedValueOnce([{}]);

    const capture = await getSelectionCapture(undefined, 1024, 42);
    expect(capture.base64).toMatch(/^data:image\/jpeg;base64,/);
    expect(mocks.targetDocument.flatten).toHaveBeenCalledOnce();
    const fallbackEvents = getDiagnosticEntries().filter(
      (entry) => entry.event === "selection_imaging_fallback",
    );
    expect(fallbackEvents).toHaveLength(1);
    expect(fallbackEvents[0].detail?.error).toBeDefined();
  });

  it("returns null for pure rectangular selection masks and retains 8-bit grayscale masks for feathered/non-rectangular shapes", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 14,
      bottom: 24,
      width: 4,
      height: 4,
    };

    // 1. All pixels 255 covering bounds -> pure rectangle -> returns null (zero extra memory).
    const rectDispose = vi.fn(async () => {});
    mocks.imaging.getSelection!.mockResolvedValueOnce({
      imageData: {
        width: 4,
        height: 4,
        components: 1,
        getData: vi.fn(async () => new Uint8Array(16).fill(255)),
        dispose: rectDispose,
      },
      sourceBounds: { left: 10, top: 20, right: 14, bottom: 24 },
    });
    await expect(
      captureSelectionMaskSnapshot(bounds, 42, { width: 800, height: 600 }),
    ).resolves.toBeNull();
    expect(rectDispose).toHaveBeenCalledOnce();

    // 2. Feathered / non-rectangular mask -> preserves 8-bit grayscale buffer and bounds.
    const featheredDispose = vi.fn(async () => {});
    const feathered = new Uint8Array(16).fill(255);
    feathered[0] = 0;
    feathered[1] = 128;
    mocks.imaging.getSelection!.mockResolvedValueOnce({
      imageData: {
        width: 4,
        height: 4,
        components: 1,
        getData: vi.fn(async () => feathered),
        dispose: featheredDispose,
      },
      sourceBounds: { left: 10, top: 20, right: 14, bottom: 24 },
    });
    const mask = await captureSelectionMaskSnapshot(bounds, 42, {
      width: 800,
      height: 600,
    });
    expect(mask).not.toBeNull();
    expect(mask?.width).toBe(4);
    expect(mask?.height).toBe(4);
    expect(mask?.bounds).toEqual(bounds);
    expect(mask?.data[0]).toBe(0);
    expect(mask?.data[1]).toBe(128);
    expect(mask?.data[15]).toBe(255);
    expect(featheredDispose).toHaveBeenCalledOnce();
  });

  it("restoreSelection uses imaging.putSelection for selectionMask and falls back to setSelection for rectangular bounds", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 14,
      bottom: 24,
      width: 4,
      height: 4,
    };

    // 1. With selectionMask -> imaging.createImageDataFromBuffer + imaging.putSelection + dispose
    const dispose = vi.fn(async () => {});
    mocks.imaging.createImageDataFromBuffer!.mockResolvedValueOnce({
      dispose,
    });
    mocks.imaging.putSelection!.mockResolvedValueOnce(undefined);

    const maskData = new Uint8Array(16).fill(255);
    maskData[0] = 0;
    maskData[5] = 128;
    await restoreSelection(
      bounds,
      { width: 4, height: 4, bounds, data: maskData },
      42,
      { width: 800, height: 600 },
    );

    expect(mocks.imaging.createImageDataFromBuffer).toHaveBeenCalledWith(
      maskData,
      expect.objectContaining({
        width: 4,
        height: 4,
        components: 1,
        colorSpace: "Grayscale",
      }),
    );
    expect(mocks.imaging.putSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 42,
        replace: true,
        targetBounds: { left: 10, top: 20, width: 4, height: 4 },
      }),
    );
    expect(dispose).toHaveBeenCalledOnce();
    expect(mocks.batchPlay).not.toHaveBeenCalled();

    // 2. Without selectionMask -> rectangular setSelection via batchPlay
    mocks.batchPlay.mockResolvedValueOnce([{}]);
    await restoreSelection(bounds, null, 42, { width: 800, height: 600 });
    expect(mocks.batchPlay).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          _obj: "set",
          to: expect.objectContaining({
            _obj: "rectangle",
            top: { _unit: "pixelsUnit", _value: 20 },
            left: { _unit: "pixelsUnit", _value: 10 },
            bottom: { _unit: "pixelsUnit", _value: 24 },
            right: { _unit: "pixelsUnit", _value: 14 },
          }),
        }),
      ],
      {},
    );
  });
});
