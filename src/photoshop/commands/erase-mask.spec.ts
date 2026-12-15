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
  const document = {
    id: 7,
    width: 100,
    height: 100,
    layers: [] as Array<typeof stencil | typeof redLayer>,
    selection: {
      bounds: { left: 0, top: 0, right: 20, bottom: 20 },
      load: vi.fn(async () => undefined),
      expand: vi.fn(async () => undefined),
      contract: vi.fn(async () => undefined),
      smooth: vi.fn(async () => undefined),
    },
    createPixelLayer: vi.fn(),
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
    batchPlay: vi.fn(async () => [{}]),
    executeAsModal: vi.fn(async (callback: () => Promise<void>) => callback()),
  };
});

vi.mock("../host", () => ({
  app: mocks.appMock,
  core: { executeAsModal: mocks.executeAsModal },
  action: { batchPlay: mocks.batchPlay },
  fs: {},
  formats: {},
}));

vi.mock("../../infrastructure/storage", () => ({
  isAdjustRatioEnabled: vi.fn(() => false),
  getRatioPresets: vi.fn(() => []),
}));

vi.mock("../../tools/erase/geometry", () => ({
  computeExpandedRegion: vi.fn(),
}));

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
    mocks.document.layers = [];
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
});
