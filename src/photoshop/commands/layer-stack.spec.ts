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
    activeLayers: [] as typeof imported,
    createLayerGroup: vi.fn(async () => group),
  };
  const fs = {} as { createSessionToken?: ReturnType<typeof vi.fn> };
  const history = {
    suspendHistory: vi.fn(async () => 99),
    resumeHistory: vi.fn(),
  };
  const imageDataDispose = vi.fn(async () => undefined);
  const createImageDataFromBuffer = vi.fn(
    async (buf: Uint8Array, opts: Record<string, unknown>) => ({
      buf,
      opts,
      dispose: imageDataDispose,
    }),
  );
  const putLayerMask = vi.fn(async () => undefined);
  const batchPlay = vi.fn(async (cmds: unknown[]) => cmds.map(() => ({})));
  return {
    target,
    group,
    images,
    imported,
    history,
    imageDataDispose,
    createImageDataFromBuffer,
    putLayerMask,
    batchPlay,
    fs,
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
  action: {
    batchPlay: mocks.batchPlay,
  },
  fs: mocks.fs,
  imaging: {
    createImageDataFromBuffer: mocks.createImageDataFromBuffer,
    putLayerMask: mocks.putLayerMask,
  },
  constants: {
    ElementPlacement: { PLACEINSIDE: "inside", PLACEBEFORE: "before" },
    BlendMode: {
      NORMAL: "normal",
      MULTIPLY: "multiply",
      SCREEN: "screen",
      OVERLAY: "overlay",
      SOFTLIGHT: "softLight",
      HARDLIGHT: "hardLight",
      COLORDODGE: "colorDodge",
      LINEARDODGE: "linearDodge",
      COLORBURN: "colorBurn",
      LINEARBURN: "linearBurn",
      DARKEN: "darken",
      LIGHTEN: "lighten",
      DIFFERENCE: "difference",
      EXCLUSION: "exclusion",
      HUE: "hue",
      SATURATION: "saturation",
      COLOR: "color",
      LUMINOSITY: "luminosity",
    },
  },
}));
vi.mock("../../infrastructure/filesystem/layer-stack-files", () => ({
  downloadLayerFile: mocks.download,
  removeImageTempFile: mocks.cleanup,
}));
import {
  BLEND_MODE_MAP,
  importCompositeLayerStack,
  importLayerStack,
  resolvePhotoshopBlendMode,
} from "./layer-stack";
import type { ComfyBlendMode } from "../../core/types/comfyui";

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
    mocks.target.layers = [{ id: 4 }];
    mocks.target.activeLayers = [];
    mocks.fs.createSessionToken = undefined;
    for (const layer of mocks.imported)
      layer.translate.mockReset().mockResolvedValue(undefined);
  });
  it("places layers directly via placeEvent + smartObjectMore without flashing app.open temp tabs", async () => {
    mocks.fs.createSessionToken = vi.fn(async () => "tok-layer");
    let placedCount = 0;
    mocks.batchPlay.mockReset().mockImplementation(async (cmds: unknown[]) => {
      const cmd = cmds[0] as { _obj: string };
      if (cmd._obj === "placeEvent") {
        const nextLayer = mocks.imported[placedCount++];
        mocks.target.layers = [...mocks.target.layers, nextLayer];
        mocks.target.activeLayers = [nextLayer];
        return [{}];
      }
      if (cmd._obj === "get") {
        // First layer: 1000x1000 placed centered at (500..1500, 500..1500)
        // Second layer: 300x200 placed centered at (850..1150, 900..1100)
        if (placedCount === 1) {
          return [{ smartObjectMore: { size: { width: 1000, height: 1000 }, transform: [500, 500, 1500, 500, 1500, 1500, 500, 1500] } }];
        }
        return [{ smartObjectMore: { size: { width: 300, height: 200 }, transform: [850, 900, 1150, 900, 1150, 1100, 850, 1100] } }];
      }
      return [{}];
    });

    await expect(importLayerStack(stack, source)).resolves.toBe(90);
    expect(mocks.open).not.toHaveBeenCalled();
    // Second layer target bounds are left=400, top=200, width=800, height=600 (center 800,500 vs placed 1000,1000)
    expect(mocks.batchPlay).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          _obj: "transform",
          width: { _unit: "percentUnit", _value: (800 / 300) * 100 },
          height: { _unit: "percentUnit", _value: (600 / 200) * 100 },
          offset: {
            _obj: "offset",
            horizontal: { _unit: "pixelsUnit", _value: -200 },
            vertical: { _unit: "pixelsUnit", _value: -500 },
          },
        }),
      ],
      { synchronousExecution: true },
    );
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(99, true);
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

  it("supports custom dynamic groupName and full-canvas flat RGBA stacks (width=0, height=0)", async () => {
    const flatStack: LayerStack = {
      version: 1,
      kind: "layer-stack",
      primary: {
        version: 1,
        sourceOutputIndex: 0,
        zIndex: 0,
        role: "base",
        name: "底图",
        url: "https://example.test/nb3-base.png",
        width: 0,
        height: 0,
        format: "png",
      },
      outputs: [
        {
          version: 1,
          sourceOutputIndex: 0,
          zIndex: 0,
          role: "base",
          name: "底图",
          url: "https://example.test/nb3-base.png",
          width: 0,
          height: 0,
          format: "png",
        },
        {
          version: 1,
          sourceOutputIndex: 1,
          zIndex: 1,
          role: "content",
          name: "图层 1",
          url: "https://example.test/nb3-fg.png",
          width: 0,
          height: 0,
          format: "png",
          boundingBox: { normalized: [0, 0, 1000, 1000] },
        },
      ],
      metadata: {
        colorSpace: "srgb",
        alphaMode: "straight",
        compositeOperation: "source-over",
        order: "bottom-to-top",
      },
    };
    await expect(
      importLayerStack(flatStack, source, undefined, {
        groupName: "Nano Banana 3 - 图层分离",
      }),
    ).resolves.toBe(90);
    expect(mocks.target.createLayerGroup).toHaveBeenCalledWith({
      name: "Nano Banana 3 - 图层分离",
    });
  });
});

describe("Composite layer stack import & blend mode mapping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.open
      .mockReset()
      .mockResolvedValueOnce(mocks.images[0])
      .mockResolvedValueOnce(mocks.images[1]);
    mocks.download
      .mockReset()
      .mockImplementation(async (url: string) => ({ url }));
    mocks.batchPlay
      .mockReset()
      .mockImplementation(async (cmds: unknown[]) => cmds.map(() => ({})));
    mocks.putLayerMask.mockReset().mockResolvedValue(undefined);
    mocks.imageDataDispose.mockReset().mockResolvedValue(undefined);
    mocks.target.width = 2000;
    mocks.target.height = 2000;
    mocks.target.activeLayers = [];
    mocks.fs.createSessionToken = undefined;
    for (const layer of mocks.imported) {
      layer.translate.mockReset().mockResolvedValue(undefined);
      layer.blendMode = "";
      layer.opacity = 0;
      layer.visible = false;
    }
  });

  it("maps every ComfyBlendMode value to Photoshop BlendMode constants", () => {
    const allModes: ComfyBlendMode[] = [
      "normal",
      "multiply",
      "screen",
      "overlay",
      "softLight",
      "hardLight",
      "colorDodge",
      "linearDodge",
      "colorBurn",
      "linearBurn",
      "darken",
      "lighten",
      "difference",
      "exclusion",
      "hue",
      "saturation",
      "color",
      "luminosity",
    ];
    expect(Object.keys(BLEND_MODE_MAP).sort()).toEqual([...allModes].sort());
    for (const mode of allModes) {
      expect(BLEND_MODE_MAP[mode]).toBe(mode);
      expect(resolvePhotoshopBlendMode(mode)).toBe(mode);
    }
    expect(resolvePhotoshopBlendMode(undefined)).toBe("normal");
  });

  it("imports composite layers sorted by zIndex with blendMode, opacity, visibility, bounds, and maskData", async () => {
    const maskBytes = new Uint8Array([0, 255, 128, 64]);
    const groupId = await importCompositeLayerStack({
      documentId: 42,
      groupName: "Relight Stack",
      sourceSize: { width: 2000, height: 2000 },
      allowedHttpOrigins: ["http://127.0.0.1:8188"],
      layers: [
        {
          name: "Lighting",
          url: "http://127.0.0.1:8188/view?filename=light.png",
          zIndex: 2,
          blendMode: "softLight",
          opacity: 65,
          visible: false,
          bounds: {
            left: 400,
            top: 200,
            right: 1200,
            bottom: 800,
            width: 800,
            height: 600,
          },
          maskData: { width: 2, height: 2, data: maskBytes },
        },
        {
          name: "Base",
          url: "http://127.0.0.1:8188/view?filename=base.png",
          zIndex: 0,
          blendMode: "normal",
          opacity: 100,
          visible: true,
        },
      ],
    });

    expect(groupId).toBe(90);
    expect(mocks.download).toHaveBeenNthCalledWith(
      1,
      "http://127.0.0.1:8188/view?filename=base.png",
      "png",
      expect.any(Function),
      { allowedHttpOrigins: ["http://127.0.0.1:8188"] },
    );
    expect(mocks.download).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:8188/view?filename=light.png",
      "png",
      expect.any(Function),
      { allowedHttpOrigins: ["http://127.0.0.1:8188"] },
    );

    // Base layer (zIndex 0) first, Lighting (zIndex 2) second
    expect(mocks.imported[0].name).toBe("Base");
    expect(mocks.imported[0].blendMode).toBe("normal");
    expect(mocks.imported[0].opacity).toBe(100);
    expect(mocks.imported[0].visible).toBe(true);

    expect(mocks.imported[1].name).toBe("Lighting");
    expect(mocks.imported[1].blendMode).toBe("softLight");
    expect(mocks.imported[1].opacity).toBe(65);
    expect(mocks.imported[1].visible).toBe(false);
    expect(mocks.images[1].resizeImage).toHaveBeenCalledWith(800, 600);
    expect(mocks.imported[1].translate).toHaveBeenCalledWith(
      400 + 12 - 700,
      200 + 8 - 500,
    );

    expect(mocks.createImageDataFromBuffer).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.objectContaining({
        width: 800,
        height: 600,
        components: 1,
        chunky: false,
        colorSpace: "Grayscale",
        colorProfile: "Gray Gamma 2.2",
      }),
    );
    expect(mocks.putLayerMask).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 42,
        layerID: 1,
        kind: "user",
        targetBounds: { left: 400, top: 200, width: 800, height: 600 },
      }),
    );
    expect(mocks.imageDataDispose).toHaveBeenCalledOnce();
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(99, true);
    expect(mocks.cleanup).toHaveBeenCalledTimes(2);
  });

  it("disposes mask imageData and rolls back history when putLayerMask fails", async () => {
    mocks.putLayerMask.mockRejectedValueOnce(new Error("mask write failed"));
    await expect(
      importCompositeLayerStack({
        documentId: 42,
        groupName: "Broken Mask Stack",
        sourceSize: { width: 2000, height: 2000 },
        layers: [
          {
            name: "Base",
            url: "https://result.test/base.png",
            zIndex: 0,
            maskData: {
              width: 2,
              height: 2,
              data: new Uint8Array([255, 255, 255, 255]),
            },
          },
        ],
      }),
    ).rejects.toThrow("mask write failed");

    expect(mocks.imageDataDispose).toHaveBeenCalledOnce();
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(99, false);
    expect(mocks.history.resumeHistory).not.toHaveBeenCalledWith(99, true);
    expect(mocks.images[0].closeWithoutSaving).toHaveBeenCalledOnce();
    expect(mocks.cleanup).toHaveBeenCalledOnce();
  });

  it("rolls back history on cancellation during composite import", async () => {
    let cancelled = false;
    mocks.imported[0].translate.mockImplementationOnce(async () => {
      cancelled = true;
    });
    await expect(
      importCompositeLayerStack({
        documentId: 42,
        groupName: "Cancelled Stack",
        sourceSize: { width: 2000, height: 2000 },
        layers: [
          { name: "Base", url: "https://result.test/a.png", zIndex: 0 },
          { name: "Top", url: "https://result.test/b.png", zIndex: 1 },
        ],
        isCancelled: () => cancelled,
      }),
    ).rejects.toThrow("Cancelled");

    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(99, false);
    expect(mocks.cleanup).toHaveBeenCalledTimes(2);
  });
});
