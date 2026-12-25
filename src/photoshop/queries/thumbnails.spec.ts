import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const doc = {
    id: 42,
    width: 1600,
    height: 800,
    layers: [] as unknown[],
    activeLayers: [] as unknown[],
  };
  const appMock = {
    documents: [doc] as Array<typeof doc>,
    activeDocument: doc as typeof doc | null,
  };
  return {
    doc,
    appMock,
    batchPlay: vi.fn(),
    getPixels: vi.fn(),
    executeAsModal: vi.fn(),
  };
});

vi.mock("../host", () => ({
  app: mocks.appMock,
  core: { executeAsModal: mocks.executeAsModal },
  action: { batchPlay: mocks.batchPlay },
  imaging: { getPixels: mocks.getPixels },
  constants: {},
}));

vi.mock("../../globals", () => ({
  photoshop: {},
}));

import { photoshop } from "../../globals";
import {
  captureActiveCanvasThumbnail,
  captureArtboardAsDataUrl,
  listDocumentLayersFast,
  listDocumentLayersWithThumbnails,
  resetDocumentLayerThumbnailsCache,
} from "./thumbnails";

function readPngDimensions(dataUrl: string): { width: number; height: number } {
  const prefix = "data:image/png;base64,";
  expect(dataUrl.startsWith(prefix)).toBe(true);
  const bytes = Buffer.from(dataUrl.slice(prefix.length), "base64");
  // PNG signature (8 bytes) + IHDR length/type (8 bytes) => width at 16..19, height at 20..23
  expect(Array.from(bytes.subarray(0, 8))).toEqual([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
}

describe("captureActiveCanvasThumbnail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDocumentLayerThumbnailsCache();
    mocks.doc.id = 42;
    mocks.doc.width = 1600;
    mocks.doc.height = 800;
    mocks.doc.layers = [];
    mocks.doc.activeLayers = [];
    mocks.appMock.documents = [mocks.doc];
    mocks.appMock.activeDocument = mocks.doc;
    mocks.batchPlay.mockResolvedValue([{}]);
    mocks.executeAsModal.mockImplementation(async (fn) => fn({}));
  });

  it("returns a full-canvas thumbnail at 160px default maxEdge when no selection is active", async () => {
    const dispose = vi.fn(async () => undefined);
    const rgb = new Uint8Array(160 * 80 * 3).fill(128);
    mocks.getPixels.mockResolvedValueOnce({
      imageData: {
        width: 160,
        height: 80,
        components: 3,
        getData: vi.fn(async () => rgb),
        dispose,
      },
      sourceBounds: { left: 0, top: 0, right: 1600, bottom: 800 },
      level: 0,
    });

    const preview = await captureActiveCanvasThumbnail();

    expect(preview).not.toBeNull();
    expect(preview).toMatchObject({
      documentId: 42,
      hasSelection: false,
      isPartialSelection: false,
      selectionBounds: null,
      width: 1600,
      height: 800,
    });
    expect(readPngDimensions(preview!.thumbnailSrc)).toEqual({
      width: 160,
      height: 80,
    });
    expect(mocks.getPixels).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 42,
        targetSize: { width: 160, height: 80 },
        componentSize: 8,
        applyAlpha: false,
      }),
    );
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("falls back to scaled native 16-bit read (direct_target_native_depth) when 8-bit getPixels rejects with -32005", async () => {
    mocks.doc.width = 200;
    mocks.doc.height = 100;
    const dispose = vi.fn(async () => undefined);
    const raw16 = new Uint16Array(160 * 80 * 3).fill(32768);
    const getData = vi.fn(async () => raw16);

    mocks.getPixels
      .mockRejectedValueOnce(new Error("getPixels error -32005"))
      .mockResolvedValueOnce({
        imageData: {
          width: 160,
          height: 80,
          components: 3,
          getData,
          dispose,
        },
        sourceBounds: { left: 0, top: 0, right: 200, bottom: 100 },
        level: 0,
      });

    const preview = await captureActiveCanvasThumbnail();

    expect(preview).not.toBeNull();
    expect(preview!.hasSelection).toBe(false);
    expect(readPngDimensions(preview!.thumbnailSrc)).toEqual({
      width: 160,
      height: 80,
    });
    expect(mocks.getPixels).toHaveBeenCalledTimes(2);
    const secondCall = mocks.getPixels.mock.calls[1][0] as Record<
      string,
      unknown
    >;
    expect(secondCall.componentSize).toBeUndefined();
    expect(secondCall.targetSize).toEqual({ width: 160, height: 80 });
    expect(getData).toHaveBeenCalledWith({ chunky: true, fullRange: true });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("encodes a valid transparent PNG instead of returning null for a fully transparent canvas", async () => {
    const dispose = vi.fn(async () => undefined);
    mocks.getPixels.mockResolvedValueOnce({
      imageData: {
        width: 0,
        height: 0,
        components: 4,
        getData: vi.fn(),
        dispose,
      },
      sourceBounds: { left: 0, top: 0, right: 0, bottom: 0 },
      level: 0,
    });

    const preview = await captureActiveCanvasThumbnail();

    expect(preview).not.toBeNull();
    expect(preview).toMatchObject({
      documentId: 42,
      hasSelection: false,
      width: 1600,
      height: 800,
    });
    expect(readPngDimensions(preview!.thumbnailSrc)).toEqual({
      width: 160,
      height: 80,
    });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("returns null when no document is open and propagates modal-busy errors", async () => {
    mocks.appMock.activeDocument = null;
    await expect(captureActiveCanvasThumbnail()).resolves.toBeNull();
    expect(mocks.executeAsModal).not.toHaveBeenCalled();

    mocks.appMock.activeDocument = mocks.doc;
    mocks.executeAsModal.mockRejectedValueOnce(new Error("Modal state busy"));
    await expect(captureActiveCanvasThumbnail()).rejects.toThrow(
      "Modal state busy",
    );
  });

  it("includes rounded selectionBounds when an active selection exists without extra PS calls", async () => {
    mocks.batchPlay.mockResolvedValueOnce([
      {
        selection: {
          left: { _value: 100.4 },
          top: { _value: 50.6 },
          right: { _value: 420.2 },
          bottom: { _value: 210.8 },
        },
      },
    ]);
    const dispose = vi.fn(async () => undefined);
    const rgb = new Uint8Array(160 * 80 * 3).fill(200);
    mocks.getPixels.mockResolvedValueOnce({
      imageData: {
        width: 160,
        height: 80,
        components: 3,
        getData: vi.fn(async () => rgb),
        dispose,
      },
      sourceBounds: { left: 100, top: 50, right: 420, bottom: 211 },
      level: 0,
    });

    const preview = await captureActiveCanvasThumbnail();

    expect(preview).not.toBeNull();
    expect(preview).toMatchObject({
      hasSelection: true,
      isPartialSelection: true,
      selectionBounds: { left: 100, top: 51, right: 420, bottom: 211 },
    });
    expect(mocks.batchPlay).toHaveBeenCalledTimes(1);
  });

  it("batches artboard thumbnails in a single zero-flash composite read and skips per-layer exports in companion mode", async () => {
    const psObj = photoshop as Record<string, unknown>;
    psObj.__henjiPlaceCompound = vi.fn();
    try {
      mocks.doc.width = 2400;
      mocks.doc.height = 1200;
      mocks.doc.layers = [
        {
          id: 10,
          name: "Artboard 1",
          kind: "group",
          visible: true,
          hasUserMask: false,
          layers: [
            { id: 11, name: "Layer A", kind: "pixel", visible: true, hasUserMask: false },
            { id: 12, name: "Layer B", kind: "pixel", visible: true, hasUserMask: false },
          ],
        },
        {
          id: 20,
          name: "Artboard 2",
          kind: "group",
          visible: true,
          hasUserMask: false,
          layers: [
            { id: 21, name: "Layer C", kind: "pixel", visible: true, hasUserMask: false },
          ],
        },
      ];
      mocks.batchPlay.mockResolvedValueOnce([
        {
          artboardEnabled: true,
          name: "Artboard 1",
          artboard: {
            artboardRect: { left: 0, top: 0, right: 1000, bottom: 1200 },
          },
        },
        {
          artboardEnabled: true,
          name: "Artboard 2",
          artboard: {
            artboardRect: { left: 1200, top: 0, right: 2400, bottom: 1200 },
          },
        },
      ]);
      const dispose = vi.fn(async () => undefined);
      const rgba = new Uint8Array(224 * 112 * 4).fill(200);
      mocks.getPixels.mockResolvedValueOnce({
        imageData: {
          width: 224,
          height: 112,
          components: 4,
          getData: vi.fn(async () => rgba),
          dispose,
        },
        sourceBounds: { left: 0, top: 0, right: 2400, bottom: 1200 },
        level: 0,
      });

      const items = await listDocumentLayersWithThumbnails(56, 16);

      // Single composite read with skipFallbackExport: true, zero per-layer layerID reads!
      expect(mocks.getPixels).toHaveBeenCalledTimes(1);
      expect(mocks.getPixels).toHaveBeenCalledWith(
        expect.objectContaining({
          documentID: 42,
          skipFallbackExport: true,
        }),
      );
      expect(dispose).toHaveBeenCalledOnce();

      const ab1 = items.find((i) => i.id === 10);
      const ab2 = items.find((i) => i.id === 20);
      const layerA = items.find((i) => i.id === 11);
      const layerC = items.find((i) => i.id === 21);
      expect(ab1?.isArtboard).toBe(true);
      expect(ab1?.thumbnailSrc?.startsWith("data:image/png;base64,")).toBe(true);
      expect(ab2?.isArtboard).toBe(true);
      expect(ab2?.thumbnailSrc?.startsWith("data:image/png;base64,")).toBe(true);
      expect(layerA?.thumbnailSrc).toBeUndefined();
      expect(layerA?.artboardId).toBe(10);
      expect(layerC?.thumbnailSrc).toBe(ab2?.thumbnailSrc);
      expect(layerC?.artboardId).toBe(20);
    } finally {
      delete psObj.__henjiPlaceCompound;
    }
  });

  it("populates all visible, hidden, and multi-layer artboard thumbnails in a single v0.4.0 native batch call", async () => {
    const psObj = photoshop as Record<string, unknown>;
    psObj.__henjiPlaceCompound = vi.fn();
    const compBytes = new Uint8Array(64 * 32 * 4).fill(180);
    const compBase64 = Buffer.from(compBytes).toString("base64");
    const captureLayerThumbnails = vi.fn(async () => ({
      supported: true,
      docWidth: 2400,
      docHeight: 1200,
      composite: {
        layerId: 0,
        width: 64,
        height: 32,
        bounds: { left: 0, top: 0, right: 2400, bottom: 1200 },
        visible: true,
        dataBase64: compBase64,
        components: 4,
      },
      layers: [
        {
          layerId: 11,
          width: 56,
          height: 56,
          bounds: { left: 0, top: 0, right: 1000, bottom: 1000 },
          visible: true,
          dataUrl: "data:image/png;base64,LAYER11",
        },
        {
          layerId: 12,
          width: 56,
          height: 40,
          bounds: { left: 100, top: 100, right: 900, bottom: 670 },
          visible: false,
          dataUrl: "data:image/png;base64,LAYER12_HIDDEN",
        },
      ],
    }));
    psObj.__henjiCaptureLayerThumbnails = captureLayerThumbnails;
    try {
      mocks.doc.width = 2400;
      mocks.doc.height = 1200;
      mocks.doc.layers = [
        {
          id: 10,
          name: "Artboard 1",
          kind: "group",
          visible: true,
          hasUserMask: false,
          layers: [
            { id: 11, name: "Visible Cat", kind: "smartObject", visible: true, hasUserMask: false },
            { id: 12, name: "Hidden Dog", kind: "pixel", visible: false, hasUserMask: false },
            { id: 13, name: "Curves 1", kind: "adjustment", visible: true, hasUserMask: false },
          ],
        },
      ];
      mocks.batchPlay.mockResolvedValueOnce([
        {
          artboardEnabled: true,
          name: "Artboard 1",
          artboard: {
            artboardRect: { left: 0, top: 0, right: 1000, bottom: 1200 },
          },
        },
      ]);

      const items = await listDocumentLayersWithThumbnails(56, 16);

      expect(captureLayerThumbnails).toHaveBeenCalledTimes(1);
      expect(mocks.getPixels).not.toHaveBeenCalled();

      expect(items.find((i) => i.id === 10)?.thumbnailSrc?.startsWith("data:image/png;base64,")).toBe(true);
      expect(items.find((i) => i.id === 11)?.thumbnailSrc).toBe("data:image/png;base64,LAYER11");
      expect(items.find((i) => i.id === 12)?.thumbnailSrc).toBe("data:image/png;base64,LAYER12_HIDDEN");
      expect(items.find((i) => i.id === 13)?.thumbnailSrc).toBeUndefined();

      // Re-querying unchanged document state hits host cache with zero extra PS calls,
      // and listDocumentLayersFast reuses cached thumbnails immediately.
      mocks.batchPlay.mockResolvedValue([
        {
          artboardEnabled: true,
          name: "Artboard 1",
          artboard: {
            artboardRect: { left: 0, top: 0, right: 1000, bottom: 1200 },
          },
        },
      ]);
      const cachedAgain = await listDocumentLayersWithThumbnails(56, 16);
      expect(captureLayerThumbnails).toHaveBeenCalledTimes(1);
      expect(cachedAgain.find((i) => i.id === 11)?.thumbnailSrc).toBe("data:image/png;base64,LAYER11");

      const fastItems = await listDocumentLayersFast();
      expect(captureLayerThumbnails).toHaveBeenCalledTimes(1);
      expect(mocks.getPixels).not.toHaveBeenCalled();
      expect(fastItems.find((i) => i.id === 11)?.thumbnailSrc).toBe("data:image/png;base64,LAYER11");
      expect(fastItems.find((i) => i.id === 10)?.isArtboard).toBe(true);
    } finally {
      delete psObj.__henjiPlaceCompound;
      delete psObj.__henjiCaptureLayerThumbnails;
    }
  });

  it("uses native Go JPEG artboard export when available in companion mode", async () => {
    const psObj = photoshop as Record<string, unknown>;
    const exportArtboard = vi.fn(async () => ({
      dataUrl: "data:image/jpeg;base64,FAST_AB",
      width: 800,
      height: 600,
    }));
    psObj.__henjiExportArtboardDataUrl = exportArtboard;
    try {
      mocks.doc.width = 1600;
      mocks.doc.height = 1200;
      mocks.doc.layers = [
        {
          id: 50,
          name: "画板 A",
          kind: "group",
          visible: true,
          isArtboard: true,
          artboardBounds: { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 },
          layers: [{ id: 51, name: "Layer 1", kind: "pixel", visible: true }],
        },
      ];
      const exported = await captureArtboardAsDataUrl(50, 2048, 42);
      expect(exported).toEqual({
        url: "data:image/jpeg;base64,FAST_AB",
        artboardId: 50,
        name: "画板 A",
      });
      expect(exportArtboard).toHaveBeenCalledTimes(1);
      expect(mocks.getPixels).not.toHaveBeenCalled();
      expect(mocks.batchPlay).not.toHaveBeenCalled();
    } finally {
      delete psObj.__henjiExportArtboardDataUrl;
    }
  });
});
