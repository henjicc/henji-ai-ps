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
  const document = {
    id: 7,
    width: 100,
    height: 100,
    layers: [] as Array<typeof stencil | typeof redLayer>,
    selection: { bounds: { left: 0, top: 0, right: 20, bottom: 20 } },
    createPixelLayer: vi.fn(),
  };
  return {
    stencil,
    redLayer,
    document,
    batchPlay: vi.fn(async () => []),
    executeAsModal: vi.fn(async (callback: () => Promise<void>) => callback()),
  };
});

vi.mock("../host", () => ({
  app: {
    activeDocument: mocks.document,
    documents: [mocks.document],
  },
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
  captureEraseInputs,
  captureEraseInputsFromSelection,
} from "./erase-mask";

describe("erase input capture cleanup", () => {
  beforeEach(() => {
    mocks.stencil.delete.mockClear();
    mocks.redLayer.delete.mockClear();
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
});
