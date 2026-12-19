import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => {
  const imported = {
    name: "",
    opacity: 0,
    blendMode: "",
    visible: false,
    bounds: { left: 400, top: 300 },
    scale: vi.fn(),
    translate: vi.fn(),
    move: vi.fn(),
  };
  const result = { id: 3, closeWithoutSaving: vi.fn() };
  const image = {
    id: 2,
    width: 4800,
    height: 3200,
    activeLayers: [
      {
        bounds: { left: 800, top: 400 },
        duplicate: vi.fn(async () => imported),
      },
    ],
    duplicate: vi.fn(async () => result),
    closeWithoutSaving: vi.fn(),
    resizeImage: vi.fn(),
  };
  const target = {
    id: 1,
    width: 1200,
    height: 800,
    layers: [{ id: 10 }],
    activeLayers: [] as Array<typeof imported & { id: number }>,
    resizeImage: vi.fn(),
  };
  const fs = {} as { createSessionToken?: ReturnType<typeof vi.fn> };
  return {
    image,
    target,
    result,
    imported,
    fs,
    file: {},
    download: vi.fn(),
    cleanup: vi.fn(),
    batchPlay: vi.fn(),
    open: vi.fn(),
    history: { suspendHistory: vi.fn(async () => 99), resumeHistory: vi.fn() },
  };
});
vi.mock("../host", () => ({
  app: {
    documents: [mocks.target, mocks.image, mocks.result],
    activeDocument: mocks.target,
    open: mocks.open,
  },
  action: { batchPlay: mocks.batchPlay },
  fs: mocks.fs,
  core: {
    executeAsModal: async (fn: (ctx: unknown) => Promise<unknown>) =>
      fn({ hostControl: mocks.history }),
  },
  constants: {
    AnchorPosition: { TOPLEFT: "top-left" },
    ElementPlacement: { PLACEBEFORE: "before" },
    BlendMode: { NORMAL: "normal" },
  },
}));
vi.mock("../../infrastructure/filesystem/layer-stack-files", () => ({
  downloadLayerFile: mocks.download,
  removeImageTempFile: mocks.cleanup,
}));
vi.mock("../../i18n", () => ({ t: (key: string) => key }));
import { placeUpscaleResult } from "./upscale-result";
import { app } from "../host";
const source = {
  documentId: 1,
  width: 1200,
  height: 800,
  name: "Original.psd",
};
const place = (
  destination: "new-document" | "fit-original",
  cancelled = () => false,
) =>
  placeUpscaleResult(
    "https://result.test/upscaled.png",
    source,
    destination,
    "Topaz",
    cancelled,
  );

describe("upscale output placement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.target.width = 1200;
    mocks.target.activeLayers = [];
    mocks.fs.createSessionToken = undefined;
    mocks.open.mockResolvedValue(mocks.image);
    mocks.download.mockResolvedValue(mocks.file);
    mocks.imported.scale.mockResolvedValue(undefined);
  });
  it("opens an unsaved full-resolution new document and leaves source dimensions untouched", async () => {
    expect(await place("new-document")).toEqual({ width: 4800, height: 3200 });
    expect(mocks.image.duplicate).toHaveBeenCalledWith("Original.psd - Topaz");
    expect(mocks.image.closeWithoutSaving).toHaveBeenCalledOnce();
    expect(mocks.result.closeWithoutSaving).not.toHaveBeenCalled();
    expect(mocks.target.resizeImage).not.toHaveBeenCalled();
    expect(mocks.image.resizeImage).not.toHaveBeenCalled();
    expect(mocks.cleanup).toHaveBeenCalledWith(mocks.file);
    expect(app.activeDocument).toBe(mocks.result);
  });
  it("fits a smart object by full canvas dimensions, retaining off-center transparent padding", async () => {
    await place("fit-original");
    expect(mocks.batchPlay).toHaveBeenCalledWith(
      [{ _obj: "newPlacedLayer", _options: { dialogOptions: "dontDisplay" } }],
      { synchronousExecution: true },
    );
    expect(mocks.imported.scale).toHaveBeenCalledWith(25, 25, "top-left");
    expect(mocks.imported.translate).toHaveBeenCalledWith(-200, -200);
    expect(mocks.imported.move).toHaveBeenCalledWith(
      mocks.target.layers[0],
      "before",
    );
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(99, true);
    expect(mocks.target.resizeImage).not.toHaveBeenCalled();
    expect(mocks.image.resizeImage).not.toHaveBeenCalled();
  });
  it("refuses a resized source but still permits opening the same result in a new document", async () => {
    mocks.target.width = 1500;
    await expect(place("fit-original")).rejects.toThrow(
      "upscale_source_changed",
    );
    expect(mocks.open).not.toHaveBeenCalled();
    await expect(place("new-document")).resolves.toMatchObject({ width: 4800 });
  });
  it("rolls back the single insertion history group on failure", async () => {
    mocks.imported.scale.mockRejectedValueOnce(new Error("scale failed"));
    await expect(place("fit-original")).rejects.toThrow("scale failed");
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(99, false);
    expect(mocks.image.closeWithoutSaving).toHaveBeenCalledOnce();
    expect(mocks.cleanup).toHaveBeenCalledOnce();
  });
  it("does not open or mutate a document after cancellation", async () => {
    await expect(place("fit-original", () => true)).rejects.toThrow(
      "Cancelled",
    );
    expect(mocks.open).not.toHaveBeenCalled();
  });
  it("places fit-original smart object directly via placeEvent + smartObjectMore without opening temp tabs", async () => {
    const placedLayer = { ...mocks.imported, id: 77 };
    mocks.fs.createSessionToken = vi.fn(async () => "tok-upscale");
    mocks.batchPlay.mockReset().mockImplementation(async (cmds: Array<{ _obj: string }>) => {
      if (cmds[0]._obj === "placeEvent") {
        mocks.target.layers = [...mocks.target.layers, placedLayer];
        mocks.target.activeLayers = [placedLayer];
        return [{}];
      }
      if (cmds[0]._obj === "get") {
        // Photoshop placed a 4800x3200 PNG auto-scaled to 1200x800 centered at (0..1200, 0..800)
        return [
          {
            smartObjectMore: {
              size: { width: 4800, height: 3200 },
              transform: [0, 0, 1200, 0, 1200, 800, 0, 800],
            },
          },
        ];
      }
      return [{}];
    });

    await expect(place("fit-original")).resolves.toEqual({
      width: 4800,
      height: 3200,
    });
    expect(mocks.open).not.toHaveBeenCalled();
    expect(placedLayer.name).toBe("Topaz");
    expect(placedLayer.move).toHaveBeenCalledWith(
      mocks.target.layers[0],
      "before",
    );
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(99, true);
  });
});
