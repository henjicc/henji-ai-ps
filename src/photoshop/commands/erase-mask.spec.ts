import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const stencil = {
    id: 22,
    name: "",
    visible: true,
    bounds: { left: 0, top: 0, width: 0, height: 0 },
    delete: vi.fn(async () => 0),
  };
  const redLayer = {
    id: 11,
    name: "Erase mask",
    visible: true,
    bounds: { left: 0, top: 0, width: 20, height: 20 },
    duplicate: vi.fn(),
    delete: vi.fn(async () => 0),
  };
  const docBRedLayer = {
    id: 11,
    name: "Doc B Same ID Layer",
    visible: true,
    bounds: { left: 0, top: 0, width: 20, height: 20 },
    duplicate: vi.fn(),
    delete: vi.fn(async () => 0),
  };
  const tempFile = {
    read: vi.fn(async () => new Uint8Array([1, 2, 3, 4]).buffer),
    delete: vi.fn(async () => 0),
  };
  const imageDataDispose = vi.fn(async () => undefined);
  const getSelection = vi.fn();
  const imaging: {
    getSelection: typeof getSelection;
    getPixels?: ReturnType<typeof vi.fn>;
  } = {
    getSelection,
    getPixels: undefined,
  };
  const hostControl = {
    suspendHistory: vi.fn(async () => 55),
    resumeHistory: vi.fn(async () => undefined),
  };
  const document = {
    id: 7,
    width: 100,
    height: 100,
    layers: [] as Array<typeof stencil | typeof redLayer>,
    activeLayers: [] as Array<typeof stencil | typeof redLayer>,
    selection: {
      bounds: { left: 0, top: 0, right: 20, bottom: 20 },
      load: vi.fn(async () => undefined),
      selectAll: vi.fn(async () => undefined),
      deselect: vi.fn(async () => undefined),
      expand: vi.fn(async () => undefined),
      contract: vi.fn(async () => undefined),
      smooth: vi.fn(async () => undefined),
    },
    createPixelLayer: vi.fn(),
    crop: vi.fn(async () => undefined),
    resizeImage: vi.fn(async () => undefined),
    flatten: vi.fn(async () => undefined),
    changeMode: vi.fn(async () => undefined),
    convertProfile: vi.fn(async () => undefined),
    bitsPerChannel: 8,
  };
  const documentB = {
    id: 8,
    width: 100,
    height: 100,
    layers: [docBRedLayer] as Array<typeof stencil | typeof docBRedLayer>,
    selection: {
      bounds: { left: 0, top: 0, right: 20, bottom: 20 },
      load: vi.fn(async () => undefined),
      expand: vi.fn(async () => undefined),
      contract: vi.fn(async () => undefined),
      smooth: vi.fn(async () => undefined),
    },
    createPixelLayer: vi.fn(),
  };
  const appMock = {
    activeDocument: document as typeof document | typeof documentB | null,
    documents: [document, documentB] as Array<
      typeof document | typeof documentB
    >,
  };
  return {
    stencil,
    redLayer,
    docBRedLayer,
    document,
    documentB,
    appMock,
    tempFile,
    imageDataDispose,
    getSelection,
    imaging,
    hostControl,
    batchPlay: vi.fn(async () => [{}]),
    executeAsModal: vi.fn(async (callback: (ctx: unknown) => Promise<void>) =>
      callback({ hostControl }),
    ),
  };
});

vi.mock("../host", () => ({
  app: mocks.appMock,
  core: { executeAsModal: mocks.executeAsModal },
  action: { batchPlay: mocks.batchPlay },
  constants: {
    ChangeMode: { RGB: "RGB" },
    BitsPerChannelType: { EIGHT: 8 },
    Intent: { RELATIVECOLORIMETRIC: "relativeColorimetric" },
  },
  imaging: mocks.imaging,
  fs: {
    getTemporaryFolder: vi.fn(async () => ({
      createFile: vi.fn(async () => mocks.tempFile),
    })),
    createSessionToken: vi.fn(async () => "tok"),
  },
  formats: { binary: Symbol("binary") },
}));

vi.mock("../../infrastructure/storage", () => ({
  isAdjustRatioEnabled: vi.fn(() => false),
  getRatioPresets: vi.fn(() => []),
}));

vi.mock("../../tools/erase/geometry", async () => {
  const actual = await vi.importActual<
    typeof import("../../tools/erase/geometry")
  >("../../tools/erase/geometry");
  return {
    ...actual,
    computeExpandedRegion: vi.fn((bbox: { left: number; top: number; width: number; height: number }) => ({
      left: Math.max(0, bbox.left - 8),
      top: Math.max(0, bbox.top - 8),
      width: Math.min(100, bbox.width + 16),
      height: Math.min(100, bbox.height + 16),
    })),
  };
});

import {
  applySelectionAdjustment,
  captureEraseInputs,
  captureEraseInputsFromSelection,
} from "./erase-mask";

describe("erase input capture cleanup", () => {
  beforeEach(() => {
    mocks.stencil.delete.mockClear();
    mocks.redLayer.delete.mockClear();
    mocks.docBRedLayer.delete.mockClear();
    mocks.docBRedLayer.duplicate.mockClear();
    mocks.redLayer.duplicate.mockReset().mockImplementation(async () => {
      mocks.document.layers.push(mocks.stencil);
      return mocks.stencil;
    });
    mocks.document.createPixelLayer
      .mockReset()
      .mockImplementation(async () => {
        mocks.document.layers.push(mocks.stencil);
        return mocks.stencil;
      });
    mocks.stencil.bounds = { left: 0, top: 0, width: 0, height: 0 };
    mocks.document.width = 100;
    mocks.document.height = 100;
    mocks.document.layers = [];
    mocks.document.activeLayers = [];
    mocks.document.crop.mockClear();
    mocks.document.resizeImage.mockClear();
    mocks.document.flatten.mockClear();
    mocks.document.selection.deselect.mockClear();
    mocks.hostControl.suspendHistory.mockClear();
    mocks.hostControl.resumeHistory.mockClear();
    mocks.imageDataDispose.mockClear();
    mocks.tempFile.read.mockClear();
    mocks.getSelection.mockReset();
    mocks.imaging.getPixels = undefined;
    mocks.documentB.layers = [mocks.docBRedLayer];
    mocks.appMock.documents = [mocks.document, mocks.documentB];
    mocks.appMock.activeDocument = mocks.document;
    mocks.document.selection.load.mockClear();
    mocks.documentB.selection.load.mockClear();
    mocks.batchPlay.mockClear();
    mocks.executeAsModal.mockClear();
  });

  it("deletes a selection stencil when capture fails after creation", async () => {
    await expect(captureEraseInputsFromSelection("task-1")).rejects.toThrow(
      "erase_no_paint",
    );

    expect(mocks.stencil.delete).toHaveBeenCalledOnce();
  });

  it("deletes a duplicated paint stencil when capture fails", async () => {
    mocks.document.layers = [mocks.redLayer];

    await expect(captureEraseInputs(11, "task-2")).rejects.toThrow(
      "erase_no_paint",
    );

    expect(mocks.redLayer.delete).toHaveBeenCalledOnce();
    expect(mocks.stencil.delete).toHaveBeenCalledOnce();
  });

  it("never deletes or captures a same-id layer from document B when activeDocument switched", async () => {
    mocks.document.layers = [mocks.redLayer];
    mocks.appMock.activeDocument = mocks.documentB;

    await expect(captureEraseInputs(11, "task-doc-a", 7)).rejects.toThrow(
      "erase_no_paint",
    );

    expect(mocks.redLayer.duplicate).toHaveBeenCalledOnce();
    expect(mocks.redLayer.delete).toHaveBeenCalledOnce();
    expect(mocks.docBRedLayer.duplicate).not.toHaveBeenCalled();
    expect(mocks.docBRedLayer.delete).not.toHaveBeenCalled();
  });

  it("aborts safely when target document A closed instead of falling back to same-id layer in document B", async () => {
    mocks.appMock.documents = [mocks.documentB];
    mocks.appMock.activeDocument = mocks.documentB;

    await expect(captureEraseInputs(11, "task-closed", 7)).rejects.toThrow(
      /Target document is not open/i,
    );
    expect(mocks.docBRedLayer.duplicate).not.toHaveBeenCalled();
    expect(mocks.docBRedLayer.delete).not.toHaveBeenCalled();
  });

  it("applies selection adjustment only to the target document", async () => {
    mocks.document.layers = [mocks.redLayer];
    mocks.appMock.activeDocument = mocks.documentB;

    await applySelectionAdjustment(11, 5, 2, 7);

    expect(mocks.document.selection.load).toHaveBeenCalledWith(mocks.redLayer);
    expect(mocks.documentB.selection.load).not.toHaveBeenCalled();
  });

  it("captures full-resolution soft-edge revealMask before cropping and preserves boundary + expand semantics (3.3)", async () => {
    const softPixels = new Uint8Array([0, 64, 192, 255]);
    mocks.stencil.bounds = { left: 0, top: 0, width: 2, height: 2 };
    mocks.redLayer.bounds = { left: 0, top: 0, width: 2, height: 2 };
    mocks.document.layers = [mocks.redLayer];
    const order: string[] = [];
    mocks.getSelection.mockImplementationOnce(async () => {
      order.push("getSelection");
      return {
        sourceBounds: { left: 0, top: 0, right: 2, bottom: 2 },
        imageData: {
          width: 2,
          height: 2,
          components: 1,
          getData: vi.fn(async () => softPixels),
          dispose: mocks.imageDataDispose,
        },
      };
    });
    mocks.document.crop.mockImplementationOnce(async () => {
      order.push("crop");
    });

    const result = await captureEraseInputs(11, "task-soft", {
      documentId: 7,
      width: 100,
      height: 100,
    });

    expect(order).toEqual(["getSelection", "crop"]);
    expect(result.revealMask).toEqual({
      width: 2,
      height: 2,
      bounds: { left: 0, top: 0, width: 2, height: 2 },
      documentWidth: 100,
      documentHeight: 100,
      expandPixels: 4,
      data: softPixels,
    });
    expect(mocks.imageDataDispose).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(55, false);
  });

  it("caps stored revealMask grid via targetSize for oversized strokes while keeping full document-space bounds (3.3)", async () => {
    mocks.document.width = 4000;
    mocks.document.height = 3000;
    mocks.stencil.bounds = { left: 0, top: 0, width: 4000, height: 3000 };
    mocks.getSelection.mockResolvedValueOnce({
      sourceBounds: { left: 0, top: 0, right: 4000, bottom: 3000 },
      imageData: {
        width: 2,
        height: 2,
        components: 1,
        getData: vi.fn(async () => new Uint8Array([32, 128, 255, 255])),
        dispose: mocks.imageDataDispose,
      },
    });

    const result = await captureEraseInputsFromSelection("task-huge", {
      documentId: 7,
      width: 4000,
      height: 3000,
    });

    expect(mocks.getSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 7,
        sourceBounds: { left: 0, top: 0, right: 4000, bottom: 3000 },
        targetSize: expect.objectContaining({
          width: expect.any(Number),
          height: expect.any(Number),
        }),
      }),
    );
    expect(result.revealMask.bounds).toEqual({
      left: 0,
      top: 0,
      width: 4000,
      height: 3000,
    });
    expect(result.revealMask.expandPixels).toBe(50);
    expect(mocks.imageDataDispose).toHaveBeenCalledOnce();
  });

  it("captures erase image and mask non-destructively via Imaging API without cropping, flattening, or writing temp files", async () => {
    const softPixels = new Uint8Array([0, 64, 192, 255]);
    mocks.stencil.bounds = { left: 10, top: 10, width: 2, height: 2 };
    mocks.redLayer.bounds = { left: 10, top: 10, width: 2, height: 2 };
    mocks.document.layers = [mocks.redLayer];
    mocks.getSelection.mockResolvedValueOnce({
      sourceBounds: { left: 10, top: 10, right: 12, bottom: 12 },
      imageData: {
        width: 2,
        height: 2,
        components: 1,
        getData: vi.fn(async () => softPixels),
        dispose: mocks.imageDataDispose,
      },
    });
    const disposePixels = vi.fn(async () => undefined);
    // computeExpandedRegion expands 2x2 by 8px on each side -> 18x18
    mocks.imaging.getPixels = vi.fn(async () => ({
      sourceBounds: { left: 2, top: 2, right: 20, bottom: 20 },
      level: 0,
      imageData: {
        width: 18,
        height: 18,
        components: 3,
        getData: vi.fn(async () => new Uint8Array(18 * 18 * 3).fill(120)),
        dispose: disposePixels,
      },
    }));

    const result = await captureEraseInputs(11, "task-imaging", {
      documentId: 7,
      width: 100,
      height: 100,
    });

    expect(result.image).toMatch(/^data:image\/jpeg;base64,/);
    expect(result.mask).toMatch(/^data:image\/png;base64,/);
    expect(mocks.imaging.getPixels).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 7,
        sourceBounds: { left: 2, top: 2, right: 20, bottom: 20 },
        applyAlpha: true,
      }),
    );
    expect(disposePixels).toHaveBeenCalledOnce();
    expect(mocks.document.crop).not.toHaveBeenCalled();
    expect(mocks.document.resizeImage).not.toHaveBeenCalled();
    expect(mocks.document.flatten).not.toHaveBeenCalled();
    expect(mocks.tempFile.read).not.toHaveBeenCalled();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(55, false);
  });
});
