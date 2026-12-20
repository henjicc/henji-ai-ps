import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const history = {
    suspendHistory: vi.fn(async () => 77),
    resumeHistory: vi.fn(async () => undefined),
  };
  const doc = {
    id: 10,
    width: 1000,
    height: 800,
    layers: [] as unknown[],
  };
  const appMock = {
    documents: [doc] as Array<typeof doc>,
    activeDocument: doc as typeof doc | null,
  };
  return {
    doc,
    appMock,
    history,
    batchPlay: vi.fn(),
    getPixels: vi.fn(),
    getSelection: vi.fn(),
    executeAsModal: vi.fn(),
  };
});

vi.mock("../host", () => ({
  app: mocks.appMock,
  core: { executeAsModal: mocks.executeAsModal },
  action: { batchPlay: mocks.batchPlay },
  imaging: {
    getPixels: mocks.getPixels,
    getSelection: mocks.getSelection,
  },
  constants: {
    LayerKind: {
      GROUP: "group",
      NORMAL: "pixel",
      SMARTOBJECT: "smartObject",
    },
  },
}));

import {
  captureComfyCanvasAndMask,
  captureComfyLayer,
  computeComfyModelSize,
  listDocumentLayers,
  normalizePhotoshopColorProfile,
  projectRevealMaskToCrop,
  STANDARD_SRGB_PROFILE,
} from "./comfy-capture";
import { clearLayerPixelStrategyCache } from "./imaging-capture";

function makeImageData(
  width: number,
  height: number,
  components: number,
  fill: Uint8Array | (() => Promise<never>),
) {
  const dispose = vi.fn(async () => undefined);
  return {
    dispose,
    imageData: {
      width,
      height,
      components,
      componentSize: 8 as const,
      colorSpace: components === 1 ? "Grayscale" : "RGB",
      colorProfile:
        components === 1 ? "Gray Gamma 2.2" : STANDARD_SRGB_PROFILE,
      hasAlpha: components === 4,
      chunky: true,
      getData:
        typeof fill === "function" ? vi.fn(fill) : vi.fn(async () => fill),
      dispose,
    },
  };
}

describe("comfy-capture helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.doc.width = 1000;
    mocks.doc.height = 800;
    mocks.doc.layers = [];
    mocks.appMock.documents = [mocks.doc];
    mocks.appMock.activeDocument = mocks.doc;
    mocks.history.suspendHistory.mockReset().mockResolvedValue(77);
    mocks.history.resumeHistory.mockReset().mockResolvedValue(undefined);
    mocks.executeAsModal.mockReset().mockImplementation(async (fn) =>
      fn({ hostControl: mocks.history }),
    );
  });

  it("strips 32-bit Linear RGB Profile suffix and defaults empty profiles to sRGB", () => {
    expect(
      normalizePhotoshopColorProfile("sRGB IEC61966-2.1 (Linear RGB Profile)"),
    ).toBe("sRGB IEC61966-2.1");
    expect(
      normalizePhotoshopColorProfile("Display P3 (Linear RGB Profile)"),
    ).toBe("Display P3");
    expect(normalizePhotoshopColorProfile("")).toBe(STANDARD_SRGB_PROFILE);
    expect(normalizePhotoshopColorProfile(null)).toBe(STANDARD_SRGB_PROFILE);
  });

  it("computes aligned ComfyUI model sizes respecting megapixels, minSide, maxSide, and multipleOf", () => {
    // Default multipleOf=16
    expect(computeComfyModelSize({ width: 1000, height: 800 })).toEqual({
      width: 1008,
      height: 800,
    });

    // Tiny input clamps to >= multipleOf
    expect(
      computeComfyModelSize({ width: 3, height: 5 }, { multipleOf: 16 }),
    ).toEqual({ width: 16, height: 16 });

    // 1.05MP budget (1K) keeps 1024x1024 exact and scales down 4000x3000 cleanly
    expect(
      computeComfyModelSize(
        { width: 1024, height: 1024 },
        { multipleOf: 16, megapixels: 1.05 },
      ),
    ).toEqual({ width: 1024, height: 1024 });

    const scaled1MP = computeComfyModelSize(
      { width: 4000, height: 3000 },
      { multipleOf: 16, megapixels: 1 },
    );
    expect(scaled1MP.width % 16).toBe(0);
    expect(scaled1MP.height % 16).toBe(0);
    expect(scaled1MP.width * scaled1MP.height).toBeLessThanOrEqual(
      1024 * 1024,
    );
    expect(scaled1MP.width).toBeGreaterThan(scaled1MP.height);

    // minSide upscales small regions proportionally
    expect(
      computeComfyModelSize(
        { width: 200, height: 100 },
        { multipleOf: 16, minSide: 512, maxSide: 2048 },
      ),
    ).toEqual({ width: 1024, height: 512 });

    // maxSide + multipleOf=64
    expect(
      computeComfyModelSize(
        { width: 3000, height: 1500 },
        { multipleOf: 64, maxSide: 1024 },
      ),
    ).toEqual({ width: 1024, height: 512 });
  });

  it("lists document layers recursively in top-to-bottom stack order without modal locking", async () => {
    mocks.doc.layers = [
      {
        id: 1,
        name: "Top Group",
        kind: "group",
        visible: true,
        layers: [
          {
            id: 2,
            name: "Foreground Cutout",
            kind: "pixel",
            visible: true,
            hasUserMask: true,
          },
          {
            id: 3,
            name: "Hidden Guide",
            kind: "smartObject",
            visible: false,
          },
        ],
      },
      {
        id: 4,
        name: "Background",
        kind: "pixel",
        visible: true,
      },
    ];
    mocks.batchPlay.mockResolvedValueOnce([
      { hasUserMask: false },
      { hasUserMask: true },
      { hasUserMask: false },
    ]);

    const layers = await listDocumentLayers(10);
    expect(mocks.executeAsModal).not.toHaveBeenCalled();
    expect(layers).toEqual([
      {
        id: 1,
        name: "Top Group",
        kind: "group",
        visible: true,
        isGroup: true,
        hasUserMask: false,
        depth: 0,
      },
      {
        id: 2,
        name: "Foreground Cutout",
        kind: "pixel",
        visible: true,
        isGroup: false,
        hasUserMask: true,
        depth: 1,
      },
      {
        id: 3,
        name: "Hidden Guide",
        kind: "smartObject",
        visible: false,
        isGroup: false,
        hasUserMask: true,
        depth: 1,
      },
      {
        id: 4,
        name: "Background",
        kind: "pixel",
        visible: true,
        isGroup: false,
        hasUserMask: false,
        depth: 0,
      },
    ]);

    // Safe fallback when no document exists
    mocks.appMock.documents = [];
    mocks.appMock.activeDocument = null;
    await expect(listDocumentLayers()).resolves.toEqual([]);
  });

  it("projects document-space revealMask cleanly into expanded Crop & Stitch local mask coordinates", () => {
    const revealMask = {
      width: 2,
      height: 2,
      bounds: { left: 100, top: 100, width: 100, height: 100 },
      documentWidth: 400,
      documentHeight: 400,
      expandPixels: 0,
      data: new Uint8Array([255, 255, 255, 128]),
    };
    const cropBounds = {
      left: 50,
      top: 50,
      right: 250,
      bottom: 250,
      width: 200,
      height: 200,
    };

    const projected = projectRevealMaskToCrop(revealMask, cropBounds, {
      width: 4,
      height: 4,
    });
    // Output 4x4 covers [50..250]x[50..250], so each pixel is 50x50 doc px:
    // col 0 ([50..100]) = 0, col 1 ([100..150]) & col 2 ([150..200]) = inside revealMask, col 3 ([200..250]) = 0
    expect(projected[0 * 4 + 0]).toBe(0);
    expect(projected[0 * 4 + 1]).toBe(0);
    expect(projected[1 * 4 + 0]).toBe(0);
    expect(projected[1 * 4 + 1]).toBe(255);
    expect(projected[1 * 4 + 2]).toBe(255);
    expect(projected[2 * 4 + 1]).toBe(255);
    expect(projected[2 * 4 + 2]).toBe(128);
    expect(projected[3 * 4 + 3]).toBe(0);
  });
});

describe("captureComfyCanvasAndMask", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.doc.width = 1000;
    mocks.doc.height = 800;
    mocks.appMock.documents = [mocks.doc];
    mocks.appMock.activeDocument = mocks.doc;
    mocks.executeAsModal.mockReset().mockImplementation(async (fn) =>
      fn({ hostControl: mocks.history }),
    );
  });

  it("captures full document with white mask when no selection exists and disposes imageData", async () => {
    // readSelectionBounds returns [{}] => status: "none"
    mocks.batchPlay.mockResolvedValueOnce([{}]);

    const rgba = new Uint8Array(64 * 48 * 4);
    rgba.fill(200);
    const { imageData, dispose } = makeImageData(64, 48, 4, rgba);
    mocks.getPixels.mockResolvedValueOnce({
      imageData,
      sourceBounds: { left: 0, top: 0, right: 1000, bottom: 800 },
      level: 0,
    });

    const result = await captureComfyCanvasAndMask({
      documentId: 10,
      expectedSize: { width: 1000, height: 800 },
      sizeConstraint: { multipleOf: 16, maxSide: 64 },
      captureMask: true,
      captureRegistration: true,
      registrationMaxEdge: 32,
    });

    expect(mocks.getPixels).toHaveBeenCalledTimes(1);
    expect(mocks.getPixels).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 10,
        colorSpace: "RGB",
        colorProfile: STANDARD_SRGB_PROFILE,
        componentSize: 8,
        applyAlpha: false,
      }),
    );
    expect(dispose).toHaveBeenCalledOnce();
    expect(result.image.format).toBe("raw-rgba8");
    expect(result.image.channels).toBe(4);
    expect(result.mask?.format).toBe("raw-gray8");
    expect(result.mask?.channels).toBe(1);
    expect(result.mask?.data.every((v) => v === 255)).toBe(true);
    // Registration reference is derived without a second getPixels call
    expect(result.registrationReference).not.toBeNull();
    expect(result.registrationReference?.components).toBe(3);
    expect(result.cropPlan.cropBounds).toEqual({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 800,
      width: 1000,
      height: 800,
    });
  });

  it("applies Crop & Stitch padding for sub-document selections and disposes both selection and pixel imageData", async () => {
    mocks.batchPlay.mockResolvedValueOnce([
      {
        selection: {
          left: { _value: 400 },
          top: { _value: 300 },
          right: { _value: 600 },
          bottom: { _value: 500 },
        },
      },
    ]);

    const selData = new Uint8Array(200 * 200).fill(255);
    const selObj = makeImageData(200, 200, 1, selData);
    mocks.getSelection.mockResolvedValueOnce({
      imageData: selObj.imageData,
      sourceBounds: { left: 400, top: 300, right: 600, bottom: 500 },
    });

    // Expanded region around 200x200 with marginRatio=0.25 -> margin=50 => 300x300 snapped to 8px
    const pxData = new Uint8Array(304 * 304 * 3).fill(120);
    const pxObj = makeImageData(304, 304, 3, pxData);
    mocks.getPixels.mockResolvedValueOnce({
      imageData: pxObj.imageData,
      sourceBounds: { left: 352, top: 248, right: 656, bottom: 552 },
      level: 0,
    });

    const result = await captureComfyCanvasAndMask({
      documentId: 10,
      cropStitch: {
        enabled: true,
        contextPaddingRatio: 0.25,
        minPaddingPx: 32,
      },
      sizeConstraint: { multipleOf: 16 },
      captureMask: true,
      featherRadius: 6,
    });

    expect(selObj.dispose).toHaveBeenCalledOnce();
    expect(pxObj.dispose).toHaveBeenCalledOnce();
    expect(result.image.format).toBe("raw-rgb8");
    expect(result.cropPlan.selectionBounds).toEqual({
      left: 400,
      top: 300,
      right: 600,
      bottom: 500,
      width: 200,
      height: 200,
    });
    expect(result.cropPlan.cropBounds.width).toBeGreaterThan(200);
    expect(result.cropPlan.cropBounds.height).toBeGreaterThan(200);
    expect(result.cropPlan.featherRadius).toBe(6);
    expect(result.cropPlan.revealMask).toBeDefined();
    // Projected mask must be black (0) at corners (context padding) and white (255) at center (selection)
    expect(result.mask).toBeDefined();
    expect(result.mask!.data[0]).toBe(0);
    const midY = Math.floor(result.mask!.height / 2);
    const midX = Math.floor(result.mask!.width / 2);
    expect(result.mask!.data[midY * result.mask!.width + midX]).toBe(255);
  });

  it("disposes imageData even when getData throws on selection or composite capture", async () => {
    // 1. getSelection getData failure
    mocks.batchPlay.mockResolvedValueOnce([
      {
        selection: { left: 10, top: 10, right: 110, bottom: 110 },
      },
    ]);
    const failingSel = makeImageData(100, 100, 1, async () => {
      throw new Error("selection getData boom");
    });
    mocks.getSelection.mockResolvedValueOnce({
      imageData: failingSel.imageData,
      sourceBounds: { left: 10, top: 10, right: 110, bottom: 110 },
    });

    await expect(captureComfyCanvasAndMask({ documentId: 10 })).rejects.toThrow(
      "selection getData boom",
    );
    expect(failingSel.dispose).toHaveBeenCalledOnce();

    // 2. getPixels getData failure across all fallback tiers
    mocks.batchPlay.mockResolvedValueOnce([{}]);
    const failingPx = makeImageData(64, 64, 4, async () => {
      throw new Error("pixels getData boom");
    });
    mocks.getPixels.mockResolvedValue({
      imageData: failingPx.imageData,
      sourceBounds: { left: 0, top: 0, right: 1000, bottom: 800 },
      level: 0,
    });

    await expect(captureComfyCanvasAndMask({ documentId: 10 })).rejects.toThrow(
      "pixels getData boom",
    );
    expect(failingPx.dispose).toHaveBeenCalledTimes(
      mocks.getPixels.mock.calls.length,
    );
  });

  it("omits targetSize when 32px rounding upscales or matches 1:1 and falls back to native 16-bit depth on -32005", async () => {
    // 1000x800 rounded to multipleOf=32 -> 992x800 or 1024x800 (1008x800 for multipleOf=16):
    // upscaled width must NEVER pass targetSize to imaging.getPixels.
    mocks.doc.width = 1008;
    mocks.doc.height = 800;
    mocks.batchPlay.mockResolvedValueOnce([{}]);

    const pixels16 = new Uint16Array(1008 * 800 * 3);
    for (let i = 0; i < 1008 * 800; i += 1) {
      pixels16[i * 3] = 65535;
      pixels16[i * 3 + 1] = 32768;
      pixels16[i * 3 + 2] = 0;
    }
    const dispose = vi.fn(async () => undefined);
    const getData = vi.fn(async () => pixels16);
    mocks.getPixels
      .mockRejectedValueOnce(new Error("getPixels failed (-32005)"))
      .mockResolvedValueOnce({
        imageData: {
          width: 1008,
          height: 800,
          components: 3,
          getData,
          dispose,
        },
        sourceBounds: { left: 0, top: 0, right: 1008, bottom: 800 },
        level: 0,
      });

    const result = await captureComfyCanvasAndMask({
      documentId: 10,
      sizeConstraint: { multipleOf: 32 },
    });

    expect(result.image.width).toBe(1024);
    expect(result.image.height).toBe(800);
    expect(mocks.getPixels).toHaveBeenCalledTimes(2);
    expect(mocks.getPixels.mock.calls[0][0]).not.toHaveProperty("targetSize");
    expect(mocks.getPixels.mock.calls[0][0]).toMatchObject({ componentSize: 8 });
    expect(mocks.getPixels.mock.calls[1][0]).not.toHaveProperty("targetSize");
    expect(mocks.getPixels.mock.calls[1][0]).not.toHaveProperty("componentSize");
    expect(getData).toHaveBeenCalledWith({ chunky: true, fullRange: true });
    expect(Array.from(result.image.data.subarray(0, 3))).toEqual([255, 128, 0]);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("uses direct_target_native_depth first when downscaling 24MP+ 16-bit documents fails on componentSize: 8", async () => {
    mocks.doc.width = 6000;
    mocks.doc.height = 4000;
    mocks.batchPlay.mockResolvedValueOnce([{}]);

    const scaled16 = new Uint16Array(64 * 48 * 3);
    for (let i = 0; i < 64 * 48; i += 1) {
      scaled16[i * 3] = 65535;
      scaled16[i * 3 + 1] = 0;
      scaled16[i * 3 + 2] = 32768;
    }
    const dispose = vi.fn(async () => undefined);
    mocks.getPixels
      .mockRejectedValueOnce(new Error("getPixels failed (-32005)"))
      .mockResolvedValueOnce({
        imageData: {
          width: 64,
          height: 48,
          components: 3,
          getData: vi.fn(async () => scaled16),
          dispose,
        },
        sourceBounds: { left: 0, top: 0, right: 6000, bottom: 4000 },
        level: 0,
      });

    const result = await captureComfyCanvasAndMask({
      documentId: 10,
      sizeConstraint: { multipleOf: 16, maxSide: 64 },
    });

    expect(mocks.getPixels).toHaveBeenCalledTimes(2);
    expect(mocks.getPixels.mock.calls[0][0]).toMatchObject({
      targetSize: { width: 64, height: 48 },
      componentSize: 8,
    });
    expect(mocks.getPixels.mock.calls[1][0]).toMatchObject({
      targetSize: { width: 64, height: 48 },
    });
    expect(mocks.getPixels.mock.calls[1][0]).not.toHaveProperty("componentSize");
    expect(Array.from(result.image.data.subarray(0, 3))).toEqual([255, 0, 128]);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("retries getSelection without targetSize and downsamples in JS when scaled selection read fails", async () => {
    mocks.doc.width = 4000;
    mocks.doc.height = 3000;
    mocks.batchPlay.mockResolvedValueOnce([
      {
        selection: {
          left: { _value: 0 },
          top: { _value: 0 },
          right: { _value: 4000 },
          bottom: { _value: 3000 },
        },
      },
    ]);

    // Simulate oversized (> 4MP) selection whose scaled getSelection throws -32005;
    // unscaled retry returns a compact buffer (e.g. 2048x2049 > 4MP -> JS downsampled).
    const unscaledW = 2048;
    const unscaledH = 2049;
    const selPixels = new Uint8Array(unscaledW * unscaledH).fill(255);
    const selObj = makeImageData(unscaledW, unscaledH, 1, selPixels);
    mocks.getSelection
      .mockRejectedValueOnce(new Error("getSelection (-32005)"))
      .mockResolvedValueOnce({
        imageData: selObj.imageData,
        sourceBounds: { left: 0, top: 0, right: 4000, bottom: 3000 },
      });

    const pxObj = makeImageData(64, 48, 3, new Uint8Array(64 * 48 * 3).fill(90));
    mocks.getPixels.mockResolvedValueOnce({
      imageData: pxObj.imageData,
      sourceBounds: { left: 0, top: 0, right: 4000, bottom: 3000 },
      level: 0,
    });

    const result = await captureComfyCanvasAndMask({
      documentId: 10,
      sizeConstraint: { multipleOf: 16, maxSide: 64 },
      captureMask: true,
    });

    expect(mocks.getSelection).toHaveBeenCalledTimes(2);
    expect(mocks.getSelection.mock.calls[0][0]).toHaveProperty("targetSize");
    expect(mocks.getSelection.mock.calls[1][0]).not.toHaveProperty("targetSize");
    expect(selObj.dispose).toHaveBeenCalledOnce();
    const maskMeta = result.cropPlan.revealMask!;
    expect(maskMeta.width * maskMeta.height).toBeLessThanOrEqual(4_194_304);
    expect(result.mask!.data.every((v) => v === 255)).toBe(true);
  });

  it("fails closed when target document dimensions changed", async () => {
    mocks.doc.width = 500;
    await expect(
      captureComfyCanvasAndMask({
        documentId: 10,
        expectedSize: { width: 1000, height: 800 },
      }),
    ).rejects.toThrow("Target document dimensions changed");
  });
});

describe("captureComfyLayer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearLayerPixelStrategyCache();
    mocks.doc.width = 1000;
    mocks.doc.height = 800;
    mocks.appMock.documents = [mocks.doc];
    mocks.appMock.activeDocument = mocks.doc;
    mocks.history.suspendHistory.mockReset().mockResolvedValue(77);
    mocks.history.resumeHistory.mockReset().mockResolvedValue(undefined);
    mocks.executeAsModal.mockReset().mockImplementation(async (fn) =>
      fn({ hostControl: mocks.history }),
    );
  });

  it("restores trimmed level-1 layer pixels aligned to cropBounds on fast path and disposes imageData", async () => {
    mocks.doc.layers = [{ id: 5, name: "Pose", kind: "pixel", visible: true }];
    // Requested 100x100 at (0,0), level=1 trimmed to [10..20]x[15..25] => doc [20..40]x[30..50]
    const trimmedPixels = new Uint8Array([
      10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255,
    ]);
    const { imageData, dispose } = makeImageData(2, 2, 4, trimmedPixels);
    mocks.getPixels.mockResolvedValueOnce({
      imageData,
      sourceBounds: { left: 10, top: 15, right: 20, bottom: 25 },
      level: 1,
    });

    const captured = await captureComfyLayer({
      documentId: 10,
      layerId: 5,
      cropBounds: {
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      },
      targetSize: { width: 10, height: 10 },
    });

    expect(dispose).toHaveBeenCalledOnce();
    expect(mocks.history.suspendHistory).not.toHaveBeenCalled();
    expect(captured).not.toBeNull();
    expect(captured!.width).toBe(10);
    expect(captured!.height).toBe(10);
    expect(captured!.format).toBe("raw-rgba8");
    // Pixel (2, 3) corresponds to doc (20..30, 30..40) -> first pixel [10,20,30,255]
    const offset = (3 * 10 + 2) * 4;
    expect(Array.from(captured!.data.subarray(offset, offset + 4))).toEqual([
      10, 20, 30, 255,
    ]);
    // Outside trimmed area is transparent [0,0,0,0]
    expect(Array.from(captured!.data.subarray(0, 4))).toEqual([0, 0, 0, 0]);
  });

  it("falls back to history-suspended visibility isolation for group/non-pixel layers and always rolls back history", async () => {
    const childVisible = {
      id: 21,
      name: "Visible Child",
      kind: "pixel",
      visible: true,
    };
    const childHidden = {
      id: 22,
      name: "Hidden Child",
      kind: "pixel",
      visible: false,
    };
    const targetGroup = {
      id: 20,
      name: "Character Group",
      kind: "group",
      visible: false,
      layers: [childVisible, childHidden],
    };
    const parentGroup = {
      id: 19,
      name: "Scene",
      kind: "group",
      visible: false,
      layers: [
        targetGroup,
        { id: 23, name: "Sibling Layer", kind: "pixel", visible: true },
      ],
    };
    const bgLayer = { id: 24, name: "Background", kind: "pixel", visible: true };
    mocks.doc.layers = [parentGroup, bgLayer];

    let capturedVisibilitySnapshot: Record<string, boolean> | null = null;
    const fallbackPixels = new Uint8Array(16 * 16 * 4).fill(99);
    const fallbackObj = makeImageData(16, 16, 4, fallbackPixels);

    mocks.getPixels.mockImplementation(async (opts: Record<string, unknown>) => {
      if ("layerID" in opts) {
        throw new Error("Layer is a group");
      }
      capturedVisibilitySnapshot = {
        parent: parentGroup.visible,
        target: targetGroup.visible,
        childVisible: childVisible.visible,
        childHidden: childHidden.visible,
        sibling: parentGroup.layers[1].visible,
        bg: bgLayer.visible,
      };
      return {
        imageData: fallbackObj.imageData,
        sourceBounds: { left: 0, top: 0, right: 16, bottom: 16 },
        level: 0,
      };
    });

    const result = await captureComfyLayer({
      documentId: 10,
      layerId: 20,
      cropBounds: {
        left: 0,
        top: 0,
        right: 16,
        bottom: 16,
        width: 16,
        height: 16,
      },
      targetSize: { width: 16, height: 16 },
    });

    expect(result).not.toBeNull();
    expect(capturedVisibilitySnapshot).toEqual({
      parent: true,
      target: true,
      childVisible: true,
      childHidden: false,
      sibling: false,
      bg: false,
    });
    // Visibility strictly restored even before history resume
    expect(parentGroup.visible).toBe(false);
    expect(targetGroup.visible).toBe(false);
    expect(parentGroup.layers[1].visible).toBe(true);
    expect(bgLayer.visible).toBe(true);
    expect(fallbackObj.dispose).toHaveBeenCalledOnce();
    expect(mocks.history.suspendHistory).toHaveBeenCalledOnce();
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(77, false);
  });

  it("disposes imageData and rolls back history when fallback capture throws", async () => {
    mocks.doc.layers = [
      { id: 30, name: "Smart Object", kind: "smartObject", visible: true },
    ];
    const failingFallback = makeImageData(16, 16, 4, async () => {
      throw new Error("fallback getData failed");
    });

    mocks.getPixels.mockImplementation(async (opts: Record<string, unknown>) => {
      if ("layerID" in opts) {
        throw new Error("unsupported direct read");
      }
      return {
        imageData: failingFallback.imageData,
        sourceBounds: { left: 0, top: 0, right: 16, bottom: 16 },
        level: 0,
      };
    });

    await expect(
      captureComfyLayer({
        documentId: 10,
        layerId: 30,
        cropBounds: {
          left: 0,
          top: 0,
          right: 16,
          bottom: 16,
          width: 16,
          height: 16,
        },
        targetSize: { width: 16, height: 16 },
      }),
    ).rejects.toThrow("fallback getData failed");

    expect(failingFallback.dispose).toHaveBeenCalled();
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(77, false);
  });
});
