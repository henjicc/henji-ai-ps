import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SpatialColorField } from "../../core/registration";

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
    createSessionToken: vi.fn().mockResolvedValue("token-spatial-1"),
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
import { applySpatialHarmonizationToSmartObject } from "./spatial-harmonize";

function makeAcceptedField(): SpatialColorField {
  const deltas = new Float32Array(4 * 4 * 3);
  for (let i = 0; i < deltas.length; i += 3) {
    deltas[i] = 6;
    deltas[i + 1] = -4;
    deltas[i + 2] = 3;
  }
  return {
    gridWidth: 4,
    gridHeight: 4,
    deltas,
    accepted: true,
    baselineRmse: 6,
    rmse: 2,
    baselineSeamRmse: 7,
    seamRmse: 2,
    maxAbsDelta: 6,
    anchoredFraction: 0.9,
    anchoredSides: 4,
    validationSamples: 200,
  };
}

describe("applySpatialHarmonizationToSmartObject", () => {
  let getDataMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    clearLayerPixelStrategyCache();
    mocks.doc.layers = undefined;
    const pixels = new Uint8Array(16 * 16 * 3).fill(120);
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

  it("harmonizes Smart Object pixels, omits redundant 1:1 targetSize, uses fullRange: true, replaces contents synchronously, realigns 1:1, and cleans temp file", async () => {
    const applied = await applySpatialHarmonizationToSmartObject({
      documentId: 7,
      layerId: 42,
      bounds: { left: 10, top: 20, right: 26, bottom: 36, width: 16, height: 16 },
      field: makeAcceptedField(),
      globalModel: null,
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
    // PNG magic signature bytes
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
          null: { _path: "token-spatial-1", _kind: "local" },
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

  it("skips when spatial field is not accepted", async () => {
    const applied = await applySpatialHarmonizationToSmartObject({
      documentId: 7,
      layerId: 42,
      bounds: { left: 10, top: 20, right: 26, bottom: 36, width: 16, height: 16 },
      field: { ...makeAcceptedField(), accepted: false },
      globalModel: null,
    });

    expect(applied).toBe(false);
    expect(mocks.getPixels).not.toHaveBeenCalled();
    expect(mocks.batchPlay).not.toHaveBeenCalled();
  });

  it("falls back to native depth / isolated composite on 16-bit Smart Object -32005 error without redundant targetSize", async () => {
    const targetLayer = { id: 42, visible: true };
    const bgLayer = { id: 1, visible: true };
    mocks.doc.layers = [targetLayer, bgLayer];

    const pixels16 = new Uint16Array(16 * 16 * 3).fill(32768);
    mocks.getPixels
      .mockRejectedValueOnce(new Error("(-32005) 8-bit direct read failed"))
      .mockResolvedValueOnce({
        imageData: {
          width: 16,
          height: 16,
          components: 3,
          getData: vi.fn().mockResolvedValue(pixels16),
          dispose: vi.fn().mockResolvedValue(undefined),
        },
        sourceBounds: { left: 10, top: 20, right: 26, bottom: 36 },
        level: 0,
      });

    const applied = await applySpatialHarmonizationToSmartObject({
      documentId: 7,
      layerId: 42,
      bounds: { left: 10, top: 20, right: 26, bottom: 36, width: 16, height: 16 },
      field: makeAcceptedField(),
      globalModel: null,
    });

    expect(applied).toBe(true);
    // 1:1 skipped Tier 1 and jumped straight from Tier 0 to Tier 2 (omitting componentSize).
    expect(mocks.getPixels).toHaveBeenCalledTimes(2);
    expect(mocks.getPixels.mock.calls[0][0]).not.toHaveProperty("targetSize");
    expect(mocks.getPixels.mock.calls[1][0]).not.toHaveProperty("targetSize");
    expect(mocks.getPixels.mock.calls[1][0]).not.toHaveProperty("componentSize");
    const replaceCalls = mocks.batchPlay.mock.calls.filter((call) =>
      Array.isArray(call[0]) &&
      call[0].some(
        (cmd: { _obj?: string }) => cmd._obj === "placedLayerReplaceContents",
      ),
    );
    expect(replaceCalls).toHaveLength(1);
  });

  it("clamps spatial harmonization fallback read to visible native Smart Object resolution and writes compact 3-channel PNG", async () => {
    mocks.doc.width = 4000;
    mocks.doc.height = 5000;
    const selW = 2984;
    const selH = 3979;
    // Smart Object is 768x1024 cover-cropped wider (curW = 3200 > selW = 2984).
    const expectedReadW = Math.ceil(768 * (selW / 3200));
    const expectedReadH = 1024;

    mocks.batchPlay
      .mockResolvedValueOnce([
        {
          smartObjectMore: {
            size: { width: 768, height: 1024 },
            transform: [-108, 0, 3092, 0, 3092, selH, -108, selH],
          },
        },
      ])
      .mockResolvedValueOnce([{}, {}, {}]);

    const opaqueRgba = new Uint8Array(expectedReadW * expectedReadH * 4).fill(255);
    mocks.getPixels.mockResolvedValueOnce({
      imageData: {
        width: expectedReadW,
        height: expectedReadH,
        components: 4,
        getData: vi.fn().mockResolvedValue(opaqueRgba),
        dispose: vi.fn().mockResolvedValue(undefined),
      },
      sourceBounds: { left: 0, top: 0, right: selW, bottom: selH },
      level: 0,
    });

    const applied = await applySpatialHarmonizationToSmartObject({
      documentId: 7,
      layerId: 42,
      bounds: { left: 0, top: 0, right: selW, bottom: selH, width: selW, height: selH },
      field: makeAcceptedField(),
      globalModel: null,
    });

    expect(applied).toBe(true);
    expect(mocks.getPixels).toHaveBeenCalledWith(
      expect.objectContaining({
        targetSize: { width: expectedReadW, height: expectedReadH },
      }),
    );
    const png = new Uint8Array(mocks.tempFile.write.mock.calls[0][0] as ArrayBuffer);
    const ihdrW =
      ((png[16] << 24) | (png[17] << 16) | (png[18] << 8) | png[19]) >>> 0;
    const ihdrH =
      ((png[20] << 24) | (png[21] << 16) | (png[22] << 8) | png[23]) >>> 0;
    expect(ihdrW).toBe(expectedReadW);
    expect(ihdrH).toBe(expectedReadH);
    expect(png[25]).toBe(2); // 3-channel RGB
    expect(png.byteLength).toBeLessThan(expectedReadW * expectedReadH);
  });
});
