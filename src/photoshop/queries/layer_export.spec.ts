import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const docA = {
    id: 1,
    width: 1000,
    height: 1000,
    layers: [{ id: 5, name: "RefLayerA" }],
    activeLayers: [{ id: 5, name: "RefLayerA", itemIndex: 1 }],
  };
  const docB = {
    id: 2,
    width: 1000,
    height: 1000,
    layers: [{ id: 5, name: "RefLayerB" }, { id: 9, name: "OtherB" }],
    activeLayers: [{ id: 5, name: "RefLayerB", itemIndex: 1 }],
  };
  const appMock = {
    activeDocument: docA as typeof docA | typeof docB | null,
    documents: [docA, docB] as Array<typeof docA | typeof docB>,
  };
  const pngFile = {
    isFile: true,
    name: "layer.png",
    size: 4,
    read: vi.fn(async () => new Uint8Array([1, 2, 3, 4]).buffer),
    delete: vi.fn(async () => undefined),
  };
  const folder = {
    nativePath: "/tmp/export",
    getEntries: vi.fn(async () => [pngFile]),
    delete: vi.fn(async () => undefined),
  };
  return {
    docA,
    docB,
    appMock,
    pngFile,
    folder,
    batchPlay: vi.fn(),
    executeAsModal: vi.fn(async (cb: () => Promise<void>) => cb()),
    imaging: {} as { getPixels?: ReturnType<typeof vi.fn> },
  };
});

vi.mock("../host", () => ({
  app: mocks.appMock,
  core: { executeAsModal: mocks.executeAsModal },
  action: { batchPlay: mocks.batchPlay },
  imaging: mocks.imaging,
  fs: {
    getTemporaryFolder: vi.fn(async () => ({
      createFolder: vi.fn(async () => mocks.folder),
    })),
  },
  formats: { binary: Symbol("binary") },
}));

import { photoshop } from "../../globals";
import { quickExportLayersToPngBase64 } from "./layer_export";

describe("reference layer export document isolation (1.2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.appMock.documents = [mocks.docA, mocks.docB];
    mocks.appMock.activeDocument = mocks.docB;
    mocks.batchPlay.mockResolvedValue([{}]);
    mocks.imaging.getPixels = undefined;
  });

  it("exports plain raster layers directly via Imaging API without switching activeDocument, selecting layers, or writing temp files", async () => {
    const dispose = vi.fn(async () => undefined);
    const rgba = new Uint8Array(8 * 6 * 4).fill(200);
    mocks.batchPlay.mockResolvedValueOnce([{ layerKind: 1 }]);
    mocks.imaging.getPixels = vi.fn(async () => ({
      imageData: {
        width: 8,
        height: 6,
        components: 4,
        getData: vi.fn(async () => rgba),
        dispose,
      },
    }));

    const result = await quickExportLayersToPngBase64([5], {
      documentId: 1,
      width: 1000,
      height: 1000,
    });

    expect(result[0]).toMatch(/^data:image\/png;base64,/);
    expect(mocks.imaging.getPixels).toHaveBeenCalledWith(
      expect.objectContaining({ documentID: 1, layerID: 5, applyAlpha: false }),
    );
    expect(dispose).toHaveBeenCalledOnce();
    expect(mocks.appMock.activeDocument).toBe(mocks.docB);
    expect(mocks.batchPlay).not.toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ _obj: "exportSelectionAsFileTypePressed" }),
      ]),
      expect.anything(),
    );
  });

  it("retries direct raster export without componentSize on 16-bit -32005 before falling back to Quick Export", async () => {
    const dispose = vi.fn(async () => undefined);
    const rgba16 = new Uint16Array(8 * 6 * 4).fill(65535);
    const getData = vi.fn(async () => rgba16);
    mocks.batchPlay.mockResolvedValueOnce([{ layerKind: 1 }]);
    mocks.imaging.getPixels = vi
      .fn()
      .mockRejectedValueOnce(new Error("getPixels (-32005)"))
      .mockResolvedValueOnce({
        imageData: {
          width: 8,
          height: 6,
          components: 4,
          getData,
          dispose,
        },
      });

    const result = await quickExportLayersToPngBase64([5], {
      documentId: 1,
      width: 1000,
      height: 1000,
    });

    expect(result[0]).toMatch(/^data:image\/png;base64,/);
    expect(mocks.imaging.getPixels).toHaveBeenCalledTimes(2);
    expect(mocks.imaging.getPixels.mock.calls[0][0]).toMatchObject({
      componentSize: 8,
    });
    expect(mocks.imaging.getPixels.mock.calls[1][0]).not.toHaveProperty(
      "componentSize",
    );
    expect(getData).toHaveBeenCalledWith({ chunky: true, fullRange: true });
    expect(dispose).toHaveBeenCalledOnce();
    expect(mocks.batchPlay).not.toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ _obj: "exportSelectionAsFileTypePressed" }),
      ]),
      expect.anything(),
    );
  });

  it("falls back to Quick Export for masked or smart-object layers so masks and effects stay WYSIWYG", async () => {
    mocks.imaging.getPixels = vi.fn();
    mocks.batchPlay
      .mockResolvedValueOnce([{ layerKind: 5, hasUserMask: true }])
      .mockResolvedValue([{}]);

    const result = await quickExportLayersToPngBase64([5], {
      documentId: 1,
      width: 1000,
      height: 1000,
    });

    expect(mocks.imaging.getPixels).not.toHaveBeenCalled();
    expect(result[0]).toMatch(/^data:image\/png;base64,/);
    expect(mocks.batchPlay).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ _obj: "exportSelectionAsFileTypePressed" }),
      ]),
      expect.anything(),
    );
  });

  it("switches to and exports only from the pinned target document and restores activeDocument", async () => {
    const exportedDocs: number[] = [];
    mocks.batchPlay.mockImplementation(async (cmds: Array<{ _obj: string }>) => {
      if (cmds.some((c) => c._obj === "exportSelectionAsFileTypePressed")) {
        exportedDocs.push(mocks.appMock.activeDocument?.id ?? -1);
      }
      return [{}];
    });

    const result = await quickExportLayersToPngBase64([5], {
      documentId: 1,
      width: 1000,
      height: 1000,
    });

    expect(exportedDocs).toEqual([1]);
    expect(result[0]).toMatch(/^data:image\/png;base64,/);
    expect(mocks.appMock.activeDocument).toBe(mocks.docB);
  });

  it("skips layer IDs that do not belong to the target document instead of exporting doc B's layer", async () => {
    const exported: unknown[] = [];
    mocks.batchPlay.mockImplementation(async (cmds: Array<{ _obj: string }>) => {
      if (cmds.some((c) => c._obj === "exportSelectionAsFileTypePressed")) {
        exported.push(cmds);
      }
      return [{}];
    });

    const result = await quickExportLayersToPngBase64([9], {
      documentId: 1,
      width: 1000,
      height: 1000,
    });

    expect(exported).toHaveLength(0);
    expect(result).toEqual([null]);
  });

  it("rejects when the target document closed before export", async () => {
    mocks.appMock.documents = [mocks.docB];
    await expect(
      quickExportLayersToPngBase64([5], {
        documentId: 1,
        width: 1000,
        height: 1000,
      }),
    ).rejects.toThrow(/Target document is not open/i);
  });

  it("uses native companion single-call layer export with maxEdge when available", async () => {
    const psObj = photoshop as Record<string, unknown>;
    const exportLayer = vi.fn(async () => ({
      dataUrl: "data:image/jpeg;base64,COMPANION_FAST",
      width: 1024,
      height: 768,
    }));
    psObj.__henjiExportLayerDataUrl = exportLayer;
    try {
      const result = await quickExportLayersToPngBase64(
        [5],
        { documentId: 1, width: 1000, height: 1000 },
        { maxEdge: 2048 },
      );
      expect(result).toEqual(["data:image/jpeg;base64,COMPANION_FAST"]);
      expect(exportLayer).toHaveBeenCalledWith({
        documentId: 1,
        layerId: 5,
        maxEdge: 2048,
      });
      expect(mocks.batchPlay).not.toHaveBeenCalled();
    } finally {
      delete psObj.__henjiExportLayerDataUrl;
    }
  });
});
