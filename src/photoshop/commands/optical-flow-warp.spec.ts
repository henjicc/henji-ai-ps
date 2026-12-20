import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DenseOpticalFlowField } from "../../core/registration";

const mocks = vi.hoisted(() => {
  const tempFile = {
    write: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
  };
  const tempFolder = {
    createFile: vi.fn().mockResolvedValue(tempFile),
  };
  const doc: {
    id: number;
    width: number;
    height: number;
    layers?: Array<{ id: number; visible: boolean }>;
  } = { id: 7, width: 200, height: 200, layers: undefined };
  return {
    doc,
    tempFile,
    tempFolder,
    batchPlay: vi.fn(),
    getPixels: vi.fn(),
    createSessionToken: vi.fn().mockResolvedValue("token-flow-1"),
    alignSmartObjectToFullBounds: vi.fn().mockResolvedValue({
      nativeWidth: 16,
      nativeHeight: 16,
    }),
    fitLayerToRegion: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("../host", () => ({
  app: {
    documents: [mocks.doc],
    activeDocument: mocks.doc,
  },
  action: { batchPlay: mocks.batchPlay },
  imaging: { getPixels: mocks.getPixels },
  fs: {
    getTemporaryFolder: vi.fn().mockResolvedValue(mocks.tempFolder),
    createSessionToken: mocks.createSessionToken,
  },
  formats: { binary: "binary" },
}));

vi.mock("./place-file-layer", () => ({
  alignSmartObjectToFullBounds: mocks.alignSmartObjectToFullBounds,
}));

vi.mock("./layer", () => ({
  fitLayerToRegion: mocks.fitLayerToRegion,
}));

import { clearLayerPixelStrategyCache } from "../queries/imaging-capture";
import { applyOpticalFlowWarpToSmartObject } from "./optical-flow-warp";

function makeAcceptedFlowField(): DenseOpticalFlowField {
  const displacements = new Float32Array(4 * 4 * 2);
  for (let i = 0; i < displacements.length; i += 2) {
    displacements[i] = 0.75;
    displacements[i + 1] = -0.5;
  }
  return {
    gridWidth: 4,
    gridHeight: 4,
    frameWidth: 16,
    frameHeight: 16,
    displacements,
    accepted: true,
    acceptedAnchors: 40,
    anchoredFraction: 0.85,
    anchoredSides: 4,
    maxDisplacement: 0.9,
    minJacobianDet: 0.95,
    scoreBefore: 0.9,
    scoreAfter: 0.94,
    heldOutErrorBefore: 0.9,
    heldOutErrorAfter: 0.25,
  };
}

describe("applyOpticalFlowWarpToSmartObject", () => {
  let getDataMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    clearLayerPixelStrategyCache();
    mocks.doc.layers = undefined;
    const pixels = new Uint8Array(16 * 16 * 3).fill(128);
    const dispose = vi.fn().mockResolvedValue(undefined);
    getDataMock = vi.fn().mockResolvedValue(pixels);
    mocks.getPixels.mockResolvedValue({
      imageData: {
        width: 16,
        height: 16,
        components: 3,
        getData: getDataMock,
        dispose,
      },
      sourceBounds: { left: 10, top: 20, right: 26, bottom: 36 },
      level: 0,
    });
    mocks.batchPlay.mockResolvedValue([{}, {}, {}]);
  });

  it("warps Smart Object pixels with Catmull-Rom, omits redundant 1:1 targetSize, uses fullRange: true, replaces contents synchronously, realigns 1:1, and deletes temp file", async () => {
    const applied = await applyOpticalFlowWarpToSmartObject({
      documentId: 7,
      layerId: 42,
      bounds: { left: 10, top: 20, right: 26, bottom: 36, width: 16, height: 16 },
      field: makeAcceptedFlowField(),
    });

    expect(applied).toBe(true);
    expect(mocks.getPixels).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 7,
        layerID: 42,
        applyAlpha: false,
      }),
    );
    expect(mocks.getPixels.mock.calls[0][0]).not.toHaveProperty("targetSize");
    expect(getDataMock).toHaveBeenCalledWith({ chunky: true, fullRange: true });
    expect(mocks.tempFile.write).toHaveBeenCalledTimes(1);
    const [writtenPng] = mocks.tempFile.write.mock.calls[0];
    expect(writtenPng).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(writtenPng as ArrayBuffer).slice(0, 4))).toEqual([
      137, 80, 78, 71,
    ]);
    expect(mocks.batchPlay).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          _obj: "select",
          _target: [{ _ref: "layer", _id: 42 }],
        }),
        expect.objectContaining({
          _obj: "placedLayerReplaceContents",
          null: { _path: "token-flow-1", _kind: "local" },
        }),
        expect.objectContaining({
          _obj: "placedLayerResetTransforms",
          _target: [{ _ref: "layer", _id: 42 }],
        }),
      ],
      { synchronousExecution: true },
    );
    expect(mocks.alignSmartObjectToFullBounds).toHaveBeenCalledWith(
      mocks.doc,
      42,
      { left: 10, top: 20, width: 16, height: 16 },
    );
    expect(mocks.tempFile.delete).toHaveBeenCalledTimes(1);
  });

  it("skips when dense optical-flow field is not accepted", async () => {
    const applied = await applyOpticalFlowWarpToSmartObject({
      documentId: 7,
      layerId: 42,
      bounds: { left: 10, top: 20, right: 26, bottom: 36, width: 16, height: 16 },
      field: { ...makeAcceptedFlowField(), accepted: false },
    });

    expect(applied).toBe(false);
    expect(mocks.getPixels).not.toHaveBeenCalled();
    expect(mocks.batchPlay).not.toHaveBeenCalled();
  });

  it("falls back to visibility-isolated composite on 16-bit Smart Object -32005 error and restores visibility", async () => {
    const targetLayer = { id: 42, visible: true };
    const bgLayer = { id: 1, visible: true };
    mocks.doc.layers = [targetLayer, bgLayer];

    const pixels16 = new Uint16Array(16 * 16 * 3).fill(65535);
    let bgVisibleDuringRead = true;
    mocks.getPixels.mockImplementation(async (opts: Record<string, unknown>) => {
      if ("layerID" in opts) {
        throw new Error("(-32005) layerID failed on 16-bit Smart Object");
      }
      bgVisibleDuringRead = bgLayer.visible;
      return {
        imageData: {
          width: 16,
          height: 16,
          components: 3,
          getData: vi.fn().mockResolvedValue(pixels16),
          dispose: vi.fn().mockResolvedValue(undefined),
        },
        sourceBounds: { left: 10, top: 20, right: 26, bottom: 36 },
        level: 0,
      };
    });

    const applied = await applyOpticalFlowWarpToSmartObject({
      documentId: 7,
      layerId: 42,
      bounds: { left: 10, top: 20, right: 26, bottom: 36, width: 16, height: 16 },
      field: makeAcceptedFlowField(),
    });

    expect(applied).toBe(true);
    expect(bgVisibleDuringRead).toBe(false);
    expect(bgLayer.visible).toBe(true);
    expect(targetLayer.visible).toBe(true);
    const replaceCalls = mocks.batchPlay.mock.calls.filter((call) =>
      Array.isArray(call[0]) &&
      call[0].some(
        (cmd: { _obj?: string }) => cmd._obj === "placedLayerReplaceContents",
      ),
    );
    expect(replaceCalls).toHaveLength(1);
  });

  it("clamps fallback read resolution to native Smart Object size, strips opaque alpha to 3-channel RGB, and writes level-1 compressed PNG", async () => {
    mocks.doc.width = 4000;
    mocks.doc.height = 5000;
    const nativeW = 768;
    const nativeH = 1024;
    const selW = 2984;
    const selH = 3979;

    mocks.batchPlay
      .mockResolvedValueOnce([
        {
          smartObjectMore: {
            size: { width: nativeW, height: nativeH },
            transform: [0, 0, selW, 0, selW, selH, 0, selH],
          },
        },
      ])
      .mockResolvedValueOnce([{}, {}, {}]);

    // Simulate Photoshop returning fully opaque 4-channel RGBA at clamped targetSize.
    const rgba = new Uint8Array(nativeW * nativeH * 4);
    for (let i = 0; i < nativeW * nativeH; i += 1) {
      rgba[i * 4] = (i * 3) & 0xff;
      rgba[i * 4 + 1] = (i >> 2) & 0xff;
      rgba[i * 4 + 2] = 140;
      rgba[i * 4 + 3] = 255;
    }
    mocks.getPixels.mockResolvedValueOnce({
      imageData: {
        width: nativeW,
        height: nativeH,
        components: 4,
        getData: vi.fn().mockResolvedValue(rgba),
        dispose: vi.fn().mockResolvedValue(undefined),
      },
      sourceBounds: { left: 0, top: 0, right: selW, bottom: selH },
      level: 0,
    });

    const applied = await applyOpticalFlowWarpToSmartObject({
      documentId: 7,
      layerId: 42,
      bounds: { left: 0, top: 0, right: selW, bottom: selH, width: selW, height: selH },
      field: makeAcceptedFlowField(),
    });

    expect(applied).toBe(true);
    expect(mocks.getPixels).toHaveBeenCalledWith(
      expect.objectContaining({
        targetSize: { width: nativeW, height: nativeH },
      }),
    );
    const writtenBuf = mocks.tempFile.write.mock.calls[0][0] as ArrayBuffer;
    const png = new Uint8Array(writtenBuf);
    // IHDR starts at byte 16: width(4), height(4), bitDepth(1), colorType(1).
    const ihdrW =
      ((png[16] << 24) | (png[17] << 16) | (png[18] << 8) | png[19]) >>> 0;
    const ihdrH =
      ((png[20] << 24) | (png[21] << 16) | (png[22] << 8) | png[23]) >>> 0;
    const colorType = png[25];
    expect(ihdrW).toBe(nativeW);
    expect(ihdrH).toBe(nativeH);
    expect(colorType).toBe(2); // 3-channel RGB (opaque alpha stripped)
    // Compressed PNG must be far smaller than raw uncompressed 768x1024x3 (2.36MB) or 2984x3979x4 (47.5MB).
    expect(png.byteLength).toBeLessThan(nativeW * nativeH * 3);
    expect(mocks.alignSmartObjectToFullBounds).toHaveBeenCalledWith(
      mocks.doc,
      42,
      { left: 0, top: 0, width: selW, height: selH },
    );
  });
});
