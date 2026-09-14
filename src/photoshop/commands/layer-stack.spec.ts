import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LayerStack } from "../../core/types/layer-stack";

const mocks = vi.hoisted(() => {
  const group = { id: 90, move: vi.fn(), blendMode: "" };
  const imported = [0, 1].map((id) => ({
    id,
    name: "",
    bounds: { left: 700, top: 500 },
    move: vi.fn(),
    translate: vi.fn(),
    blendMode: "",
    opacity: 0,
    visible: false,
  }));
  const images = imported.map((layer, i) => ({
    width: i ? 300 : 1000,
    height: i ? 200 : 1000,
    resizeImage: vi.fn(),
    closeWithoutSaving: vi.fn(),
    layers: [
      {
        bounds: { left: i ? 12 : 0, top: i ? 8 : 0 },
        duplicate: vi.fn(async () => layer),
      },
    ],
  }));
  const target = {
    id: 42,
    width: 2000,
    height: 2000,
    layers: [{ id: 4 }],
    createLayerGroup: vi.fn(async () => group),
  };
  const history = {
    suspendHistory: vi.fn(async () => 99),
    resumeHistory: vi.fn(),
  };
  return {
    target,
    group,
    images,
    imported,
    history,
    open: vi.fn(),
    download: vi.fn(),
    cleanup: vi.fn(),
  };
});
vi.mock("../host", () => ({
  app: {
    documents: [mocks.target],
    activeDocument: mocks.target,
    open: mocks.open,
  },
  core: {
    executeAsModal: async (fn: (ctx: unknown) => Promise<unknown>) =>
      fn({ hostControl: mocks.history }),
  },
  constants: {
    ElementPlacement: { PLACEINSIDE: "inside", PLACEBEFORE: "before" },
    BlendMode: { NORMAL: "normal" },
  },
}));
vi.mock("../../infrastructure/filesystem/layer-stack-files", () => ({
  downloadLayerFile: mocks.download,
  removeImageTempFile: mocks.cleanup,
}));
import { importLayerStack } from "./layer-stack";

const base = {
  version: 1 as const,
  sourceOutputIndex: 0,
  zIndex: 0,
  role: "base" as const,
  url: "https://result.test/base.jpg",
  width: 1000,
  height: 1000,
  format: "jpeg" as const,
};
const stack: LayerStack = {
  version: 1,
  kind: "layer-stack",
  primary: base,
  outputs: [
    base,
    {
      ...base,
      zIndex: 1,
      sourceOutputIndex: 1,
      role: "content",
      width: 300,
      height: 200,
      format: "png",
      name: "Foreground",
      url: "https://result.test/content.png",
      boundingBox: { normalized: [200, 100, 600, 400] },
    },
  ],
  metadata: {
    colorSpace: "srgb",
    alphaMode: "straight",
    compositeOperation: "source-over",
    order: "bottom-to-top",
  },
};
const source = {
  documentId: 42,
  width: 2000,
  height: 2000,
  inputWidth: 2000,
  inputHeight: 2000,
};

describe("Photoshop layer stack import", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.open
      .mockReset()
      .mockResolvedValueOnce(mocks.images[0])
      .mockResolvedValueOnce(mocks.images[1]);
    mocks.download
      .mockReset()
      .mockImplementation(async (url: string) => ({ url }));
    mocks.target.width = 2000;
    for (const layer of mocks.imported)
      layer.translate.mockReset().mockResolvedValue(undefined);
  });
  it("imports bottom-to-top, preserving transparent canvas padding and grouping into one history state", async () => {
    await expect(importLayerStack(stack, source)).resolves.toBe(90);
    expect(mocks.images[1].resizeImage).toHaveBeenCalledWith(800, 600);
    expect(mocks.imported[1].translate).toHaveBeenCalledWith(
      400 + 12 - 700,
      200 + 8 - 500,
    );
    expect(mocks.imported[1].move).toHaveBeenCalledWith(
      mocks.imported[0],
      "before",
    );
    expect(mocks.imported[1].name).toBe("Foreground");
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(99, true);
    expect(mocks.cleanup).toHaveBeenCalledTimes(2);
    expect(mocks.images[0].closeWithoutSaving).toHaveBeenCalledOnce();
    expect(mocks.images[1].closeWithoutSaving).toHaveBeenCalledOnce();
  });
  it("rolls back the whole group on a later layer failure", async () => {
    mocks.imported[1].translate.mockRejectedValueOnce(
      new Error("placement failed"),
    );
    await expect(importLayerStack(stack, source)).rejects.toThrow(
      "placement failed",
    );
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(99, false);
    expect(mocks.history.resumeHistory).not.toHaveBeenCalledWith(99, true);
    expect(mocks.cleanup).toHaveBeenCalledTimes(2);
  });
  it("rejects resized targets without changing any layers", async () => {
    mocks.target.width = 3000;
    await expect(importLayerStack(stack, source)).rejects.toThrow("尺寸已改变");
    expect(mocks.target.createLayerGroup).not.toHaveBeenCalled();
  });
  it("does not mutate Photoshop if downloading a layer fails", async () => {
    mocks.download
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("network failed"));
    await expect(importLayerStack(stack, source)).rejects.toThrow(
      "network failed",
    );
    expect(mocks.history.suspendHistory).not.toHaveBeenCalled();
    expect(mocks.cleanup).toHaveBeenCalledOnce();
  });
  it("rolls back on cancellation during placement", async () => {
    let cancelled = false;
    mocks.imported[0].translate.mockImplementationOnce(async () => {
      cancelled = true;
    });
    await expect(
      importLayerStack(stack, source, () => cancelled),
    ).rejects.toThrow("Cancelled");
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(99, false);
    expect(mocks.open).toHaveBeenCalledOnce();
  });
});
