import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CropStitchPlan } from "../../core/types/comfyui";

const mocks = vi.hoisted(() => {
  const history = {
    suspendHistory: vi.fn(async () => 88),
    resumeHistory: vi.fn(async () => undefined),
  };
  const activeLayer = {
    id: 50,
    name: "Active Base",
    blendMode: "normal",
    opacity: 100,
    visible: true,
    bounds: { left: 0, top: 0, right: 1000, bottom: 800 },
  };
  const createdLayers = [101, 102, 103].map((id) => ({
    id,
    name: "",
    blendMode: "normal",
    opacity: 100,
    visible: true,
    bounds: { left: 300, top: 200, right: 500, bottom: 400 },
    move: vi.fn(async () => undefined),
    translate: vi.fn(async () => undefined),
  }));
  const openedImages = createdLayers.map((layer, index) => ({
    width: index === 0 ? 400 : 200,
    height: index === 0 ? 400 : 200,
    resizeImage: vi.fn(async () => undefined),
    closeWithoutSaving: vi.fn(async () => undefined),
    layers: [
      {
        bounds: {
          left: index === 0 ? 24 : 0,
          top: index === 0 ? 16 : 0,
          right: index === 0 ? 224 : 200,
          bottom: index === 0 ? 216 : 200,
        },
        duplicate: vi.fn(async () => layer),
      },
    ],
  }));
  const doc = {
    id: 42,
    width: 1000,
    height: 800,
    layers: [activeLayer] as Array<
      typeof activeLayer | (typeof createdLayers)[number]
    >,
    activeLayers: [activeLayer] as Array<
      typeof activeLayer | (typeof createdLayers)[number]
    >,
  };
  const appMock = {
    documents: [doc] as Array<typeof doc>,
    activeDocument: doc as typeof doc | null,
    open: vi.fn(),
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
  const putSelection = vi.fn(async () => undefined);
  const batchPlay = vi.fn();
  const executeAsModal = vi.fn();
  const placeImageToSelection = vi.fn();
  const replaceLayerContent = vi.fn();
  const importCompositeLayerStack = vi.fn();
  const downloadLayerFile = vi.fn();
  const removeImageTempFile = vi.fn();
  const fs = {} as { createSessionToken?: ReturnType<typeof vi.fn> };

  return {
    history,
    activeLayer,
    createdLayers,
    openedImages,
    doc,
    appMock,
    imageDataDispose,
    createImageDataFromBuffer,
    putLayerMask,
    putSelection,
    batchPlay,
    executeAsModal,
    placeImageToSelection,
    replaceLayerContent,
    importCompositeLayerStack,
    downloadLayerFile,
    removeImageTempFile,
    fs,
  };
});

vi.mock("../host", () => ({
  app: mocks.appMock,
  core: { executeAsModal: mocks.executeAsModal },
  action: { batchPlay: mocks.batchPlay },
  fs: mocks.fs,
  imaging: {
    createImageDataFromBuffer: mocks.createImageDataFromBuffer,
    putLayerMask: mocks.putLayerMask,
    putSelection: mocks.putSelection,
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

vi.mock("./layer", () => ({
  placeImageToSelection: mocks.placeImageToSelection,
  replaceLayerContent: mocks.replaceLayerContent,
}));

vi.mock("./layer-stack", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./layer-stack")>();
  return {
    ...actual,
    importCompositeLayerStack: mocks.importCompositeLayerStack,
  };
});

vi.mock("../../infrastructure/filesystem/layer-stack-files", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../infrastructure/filesystem/layer-stack-files")
    >();
  return {
    ...actual,
    downloadLayerFile: mocks.downloadLayerFile,
    removeImageTempFile: mocks.removeImageTempFile,
  };
});

import { applyCropStitchRevealMask, placeComfyOutputs } from "./comfy-place";

const sampleCropPlan: CropStitchPlan = {
  documentWidth: 1000,
  documentHeight: 800,
  selectionBounds: {
    left: 200,
    top: 150,
    right: 400,
    bottom: 350,
    width: 200,
    height: 200,
  },
  cropBounds: {
    left: 100,
    top: 50,
    right: 500,
    bottom: 450,
    width: 400,
    height: 400,
  },
  modelInputSize: { width: 512, height: 512 },
  featherRadius: 4,
  maskExpandPixels: 0,
  revealMask: {
    width: 4,
    height: 4,
    bounds: { left: 200, top: 150, width: 200, height: 200 },
    documentWidth: 1000,
    documentHeight: 800,
    expandPixels: 0,
    data: new Uint8Array(16).fill(255),
  },
};

describe("applyCropStitchRevealMask", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.doc.width = 1000;
    mocks.doc.height = 800;
    mocks.doc.layers = [mocks.activeLayer];
    mocks.doc.activeLayers = [mocks.activeLayer];
    mocks.appMock.documents = [mocks.doc];
    mocks.appMock.activeDocument = mocks.doc;
    mocks.history.suspendHistory.mockReset().mockResolvedValue(88);
    mocks.history.resumeHistory.mockReset().mockResolvedValue(undefined);
    mocks.executeAsModal.mockReset().mockImplementation(async (fn) =>
      fn({ hostControl: mocks.history }),
    );
    mocks.batchPlay.mockReset().mockImplementation(
      async (cmds: Array<{ _obj: string }>) =>
        cmds.map((cmd) =>
          cmd._obj === "get" ? { hasUserMask: false } : {},
        ),
    );
    mocks.putLayerMask.mockReset().mockResolvedValue(undefined);
    mocks.imageDataDispose.mockReset().mockResolvedValue(undefined);
  });

  it("writes revealMask via putLayerMask, applies feather, disposes imageData, and commits history", async () => {
    await applyCropStitchRevealMask(101, sampleCropPlan, 42);

    expect(mocks.createImageDataFromBuffer).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.objectContaining({
        width: 200,
        height: 200,
        components: 1,
        chunky: false,
        colorSpace: "Grayscale",
        colorProfile: "Gray Gamma 2.2",
      }),
    );
    expect(mocks.putLayerMask).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 42,
        layerID: 101,
        kind: "user",
        replace: false,
        targetBounds: { left: 200, top: 150, width: 200, height: 200 },
      }),
    );
    expect(mocks.batchPlay).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          _obj: "set",
          to: expect.objectContaining({
            userMaskFeather: { _unit: "pixelsUnit", _value: 4 },
          }),
        }),
      ]),
      { synchronousExecution: true },
    );
    expect(mocks.imageDataDispose).toHaveBeenCalledOnce();
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(88, true);
  });

  it("disposes imageData and rolls back history if putLayerMask fails", async () => {
    mocks.putLayerMask.mockRejectedValueOnce(new Error("putLayerMask boom"));
    await expect(
      applyCropStitchRevealMask(101, sampleCropPlan, 42),
    ).rejects.toThrow("putLayerMask boom");

    expect(mocks.imageDataDispose).toHaveBeenCalledOnce();
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(88, false);
    expect(mocks.history.resumeHistory).not.toHaveBeenCalledWith(88, true);
  });
});

describe("placeComfyOutputs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.doc.width = 1000;
    mocks.doc.height = 800;
    mocks.doc.layers = [mocks.activeLayer];
    mocks.doc.activeLayers = [mocks.activeLayer];
    mocks.appMock.documents = [mocks.doc];
    mocks.appMock.activeDocument = mocks.doc;
    mocks.history.suspendHistory.mockReset().mockResolvedValue(88);
    mocks.history.resumeHistory.mockReset().mockResolvedValue(undefined);
    mocks.executeAsModal.mockReset().mockImplementation(async (fn) =>
      fn({ hostControl: mocks.history }),
    );
    mocks.batchPlay.mockReset().mockImplementation(
      async (cmds: Array<{ _obj: string }>) =>
        cmds.map((cmd) =>
          cmd._obj === "get" ? { hasUserMask: false } : {},
        ),
    );
    mocks.putLayerMask.mockReset().mockResolvedValue(undefined);
    mocks.putSelection.mockReset().mockResolvedValue(undefined);
    mocks.imageDataDispose.mockReset().mockResolvedValue(undefined);
    mocks.downloadLayerFile
      .mockReset()
      .mockImplementation(async (url: string) => ({ url }));
    mocks.removeImageTempFile.mockReset().mockResolvedValue(undefined);
    mocks.appMock.open
      .mockReset()
      .mockResolvedValueOnce(mocks.openedImages[0])
      .mockResolvedValueOnce(mocks.openedImages[1])
      .mockResolvedValueOnce(mocks.openedImages[2]);
    for (const layer of mocks.createdLayers) {
      layer.name = "";
      layer.blendMode = "normal";
      layer.opacity = 100;
      layer.visible = true;
      layer.move.mockReset().mockResolvedValue(undefined);
      layer.translate.mockReset().mockResolvedValue(undefined);
    }
    for (const img of mocks.openedImages) {
      img.resizeImage.mockReset().mockResolvedValue(undefined);
      img.closeWithoutSaving.mockReset().mockResolvedValue(undefined);
    }
  });

  it("handles edit_result via placeImageToSelection, runs finalizeEditResult before revealMask, and disposes mask imageData", async () => {
    const events: string[] = [];
    mocks.placeImageToSelection.mockImplementationOnce(
      async (
        _url: string,
        _bounds: unknown,
        _name: unknown,
        _feather: unknown,
        _docId: unknown,
        _maskMode: unknown,
        _revealLayer: unknown,
        _defer: unknown,
        finalizer?: (id: number) => Promise<void>,
      ) => {
        mocks.doc.layers.push(mocks.createdLayers[0]);
        if (finalizer) await finalizer(101);
        return 101;
      },
    );
    mocks.putLayerMask.mockImplementationOnce(async () => {
      events.push("putLayerMask");
    });

    const result = await placeComfyOutputs({
      documentId: 42,
      cropPlan: sampleCropPlan,
      allowedHttpOrigins: ["http://127.0.0.1:8188"],
      deferRegionPlacement: true,
      finalizeEditResult: async (layerId) => {
        events.push(`finalize:${layerId}`);
      },
      outputs: [
        {
          role: "edit_result",
          imageUrl: "http://127.0.0.1:8188/view?filename=edit.png",
          layerName: "Inpaint Edit",
          blendMode: "normal",
          opacity: 90,
        },
      ],
    });

    expect(result.primaryLayerId).toBe(101);
    expect(result.placed).toEqual([
      { index: 0, role: "edit_result", layerId: 101 },
    ]);
    expect(mocks.placeImageToSelection).toHaveBeenCalledWith(
      "http://127.0.0.1:8188/view?filename=edit.png",
      sampleCropPlan.cropBounds,
      "Inpaint Edit",
      4,
      42,
      "none",
      null,
      true,
      expect.any(Function),
      expect.objectContaining({ onMediaInspected: expect.any(Function) }),
    );
    expect(events).toEqual(["finalize:101", "putLayerMask"]);
    expect(mocks.createdLayers[0].opacity).toBe(90);
    expect(mocks.imageDataDispose).toHaveBeenCalledOnce();
  });

  it("handles multi-output batch [rgba_cutout, ps_mask, generated_layer(softLight)] in one atomic transaction", async () => {
    const callOrder: string[] = [];
    mocks.downloadLayerFile.mockImplementation(async (url: string) => {
      callOrder.push(`download:${url}`);
      return { url };
    });
    mocks.executeAsModal.mockImplementationOnce(async (fn) => {
      callOrder.push("enterModal");
      return fn({ hostControl: mocks.history });
    });

    const maskBuf = new Uint8Array([0, 255, 255, 0]);
    const result = await placeComfyOutputs({
      documentId: 42,
      cropPlan: sampleCropPlan,
      allowedHttpOrigins: ["http://127.0.0.1:8188"],
      outputs: [
        {
          role: "rgba_cutout",
          imageUrl: "http://127.0.0.1:8188/view?filename=cutout.png",
          layerName: "Subject Cutout",
          opacity: 100,
        },
        {
          role: "ps_mask",
          maskBuffer: { width: 2, height: 2, data: maskBuf },
        },
        {
          role: "generated_layer",
          imageUrl: "http://127.0.0.1:8188/view?filename=relight.png",
          layerName: "Rim Light",
          blendMode: "softLight",
          opacity: 60,
        },
      ],
    });

    // All downloads strictly BEFORE entering executeAsModal
    expect(callOrder).toEqual([
      "download:http://127.0.0.1:8188/view?filename=cutout.png",
      "download:http://127.0.0.1:8188/view?filename=relight.png",
      "enterModal",
    ]);

    // Single modal + single history suspension for the entire batch
    expect(mocks.executeAsModal).toHaveBeenCalledOnce();
    expect(mocks.history.suspendHistory).toHaveBeenCalledOnce();
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(88, true);

    // rgba_cutout preserves transparent padding offset: cropBounds(100,50) + orig(24,16) - imported(300,200)
    expect(mocks.createdLayers[0].name).toBe("Subject Cutout");
    expect(mocks.createdLayers[0].translate).toHaveBeenCalledWith(
      100 + 24 - 300,
      50 + 16 - 200,
    );

    // generated_layer gets softLight blendMode and opacity 60
    expect(mocks.createdLayers[1].name).toBe("Rim Light");
    expect(mocks.createdLayers[1].blendMode).toBe("softLight");
    expect(mocks.createdLayers[1].opacity).toBe(60);

    // ps_mask attaches to the newly placed rgba_cutout layer (101), creating hideAll mask first
    expect(mocks.batchPlay).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          _obj: "make",
          using: { _enum: "userMaskEnabled", _value: "hideAll" },
        }),
      ]),
      { synchronousExecution: true },
    );
    expect(mocks.putLayerMask).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 42,
        layerID: 101,
        kind: "user",
        targetBounds: { left: 100, top: 50, width: 400, height: 400 },
      }),
    );
    expect(mocks.imageDataDispose).toHaveBeenCalledOnce();
    expect(mocks.removeImageTempFile).toHaveBeenCalledTimes(2);
    expect(result.primaryLayerId).toBe(101);
    expect(result.placed).toEqual([
      { index: 0, role: "rgba_cutout", layerId: 101 },
      { index: 1, role: "ps_mask", appliedToLayerId: 101 },
      { index: 2, role: "generated_layer", layerId: 102 },
    ]);
  });

  it("attaches standalone ps_mask to the document active layer and disposes on failure with history rollback", async () => {
    mocks.putLayerMask.mockRejectedValueOnce(new Error("mask failure"));

    await expect(
      placeComfyOutputs({
        documentId: 42,
        outputs: [
          {
            role: "ps_mask",
            maskBuffer: {
              width: 2,
              height: 2,
              data: new Uint8Array([255, 0, 0, 255]),
            },
          },
        ],
      }),
    ).rejects.toThrow("mask failure");

    expect(mocks.putLayerMask).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 42,
        layerID: 50,
      }),
    );
    expect(mocks.imageDataDispose).toHaveBeenCalledOnce();
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(88, false);
  });

  it("handles ps_selection via imaging.putSelection and disposes imageData on both success and failure", async () => {
    const selData = new Uint8Array([0, 128, 255, 255]);
    const res = await placeComfyOutputs({
      documentId: 42,
      cropPlan: sampleCropPlan,
      outputs: [
        {
          role: "ps_selection",
          maskBuffer: { width: 2, height: 2, data: selData },
        },
      ],
    });

    expect(res.placed).toEqual([{ index: 0, role: "ps_selection" }]);
    expect(mocks.putSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 42,
        replace: true,
        targetBounds: { left: 100, top: 50, width: 400, height: 400 },
      }),
    );
    expect(mocks.imageDataDispose).toHaveBeenCalledTimes(1);
    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(88, true);

    // Error path must still dispose and roll back
    mocks.putSelection.mockRejectedValueOnce(new Error("putSelection failed"));
    await expect(
      placeComfyOutputs({
        documentId: 42,
        outputs: [
          {
            role: "ps_selection",
            maskBuffer: { width: 2, height: 2, data: selData },
          },
        ],
      }),
    ).rejects.toThrow("putSelection failed");

    expect(mocks.imageDataDispose).toHaveBeenCalledTimes(2);
    expect(mocks.history.resumeHistory).toHaveBeenLastCalledWith(88, false);
  });

  it("delegates layer_stack outputs to importCompositeLayerStack", async () => {
    mocks.importCompositeLayerStack.mockResolvedValueOnce(909);
    const res = await placeComfyOutputs({
      documentId: 42,
      groupName: "Comfy Decomposition",
      allowedHttpOrigins: ["http://127.0.0.1:8188"],
      outputs: [
        {
          role: "layer_stack",
          imageUrl: "http://127.0.0.1:8188/view?filename=bg.png",
          layerName: "BG",
          zIndex: 0,
        },
        {
          role: "layer_stack",
          imageUrl: "http://127.0.0.1:8188/view?filename=fg.png",
          layerName: "FG",
          zIndex: 1,
          blendMode: "multiply",
          opacity: 80,
        },
      ],
    });

    expect(res.primaryLayerId).toBe(909);
    expect(mocks.importCompositeLayerStack).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: 42,
        groupName: "Comfy Decomposition",
        sourceSize: { width: 1000, height: 800 },
        allowedHttpOrigins: ["http://127.0.0.1:8188"],
        layers: [
          expect.objectContaining({ name: "BG", zIndex: 0 }),
          expect.objectContaining({
            name: "FG",
            zIndex: 1,
            blendMode: "multiply",
            opacity: 80,
          }),
        ],
      }),
    );
  });

  it("rejects unauthorized http:// URLs before mutating Photoshop or downloading files", async () => {
    await expect(
      placeComfyOutputs({
        documentId: 42,
        outputs: [
          {
            role: "generated_layer",
            imageUrl: "http://evil.local/inject.png",
          },
        ],
      }),
    ).rejects.toThrow("Invalid layer image URL");

    expect(mocks.downloadLayerFile).not.toHaveBeenCalled();
    expect(mocks.executeAsModal).not.toHaveBeenCalled();
  });

  it("associates ps_mask with rgba_cutout even when ps_mask precedes rgba_cutout in the outputs array", async () => {
    const res = await placeComfyOutputs({
      documentId: 42,
      outputs: [
        {
          role: "ps_mask",
          maskBuffer: {
            width: 2,
            height: 2,
            data: new Uint8Array([255, 255, 0, 0]),
          },
        },
        {
          role: "rgba_cutout",
          imageUrl: "data:image/png;base64,iVBORw0KGgo=",
          layerName: "Cutout Second",
        },
      ],
    });

    expect(mocks.putLayerMask).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 42,
        layerID: 101,
      }),
    );
    expect(res.placed).toEqual([
      { index: 0, role: "ps_mask", appliedToLayerId: 101 },
      { index: 1, role: "rgba_cutout", layerId: 101 },
    ]);
  });

  it("rolls back entire multi-output batch and cleans up temp files if a later step fails", async () => {
    mocks.createdLayers[1].translate.mockRejectedValueOnce(
      new Error("translate boom"),
    );

    await expect(
      placeComfyOutputs({
        documentId: 42,
        outputs: [
          {
            role: "rgba_cutout",
            imageUrl: "https://result.test/a.png",
          },
          {
            role: "generated_layer",
            imageUrl: "https://result.test/b.png",
            blendMode: "overlay",
          },
        ],
      }),
    ).rejects.toThrow("translate boom");

    expect(mocks.history.resumeHistory).toHaveBeenCalledWith(88, false);
    expect(mocks.history.resumeHistory).not.toHaveBeenCalledWith(88, true);
    expect(mocks.removeImageTempFile).toHaveBeenCalledTimes(2);
    expect(mocks.openedImages[0].closeWithoutSaving).toHaveBeenCalledOnce();
    expect(mocks.openedImages[1].closeWithoutSaving).toHaveBeenCalledOnce();
  });

  it("delegates edit_result with replaceLayerId to replaceLayerContent", async () => {
    mocks.replaceLayerContent.mockResolvedValueOnce(103);
    const res = await placeComfyOutputs({
      documentId: 42,
      cropPlan: sampleCropPlan,
      applyRevealMask: false,
      outputs: [
        {
          role: "edit_result",
          imageUrl: "https://result.test/replaced.png",
          replaceLayerId: 50,
          layerName: "Replaced Edit",
        },
      ],
    });

    expect(res.primaryLayerId).toBe(103);
    expect(mocks.replaceLayerContent).toHaveBeenCalledWith(
      50,
      "https://result.test/replaced.png",
      sampleCropPlan.cropBounds,
      "Replaced Edit",
      4,
      42,
      "selection",
      false,
      undefined,
      expect.objectContaining({ onMediaInspected: expect.any(Function) }),
    );
  });

  it("places svg_vector outputs strictly as Vector Smart Objects via placeEvent without app.open raster fallback", async () => {
    const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
      '<svg viewBox="0 0 120 80"><rect width="120" height="80"/></svg>',
    )}`;

    // Without createSessionToken (placeEvent unavailable), must fail closed and NEVER rasterize via app.open
    mocks.downloadLayerFile.mockResolvedValueOnce({
      url: svgDataUrl,
      nativePath: "/tmp/vector.svg",
    });
    await expect(
      placeComfyOutputs({
        documentId: 42,
        cropPlan: sampleCropPlan,
        outputs: [
          {
            role: "svg_vector",
            imageUrl: svgDataUrl,
            layerName: "Logo Vector",
          },
        ],
      }),
    ).rejects.toThrow(/placeEvent/i);
    expect(mocks.appMock.open).not.toHaveBeenCalled();

    // With createSessionToken available, places as Vector Smart Object via placeEvent without app.open
    mocks.fs.createSessionToken = vi.fn(() => "svg-session-token");
    mocks.batchPlay.mockImplementation(async (cmds: Array<Record<string, unknown>>) =>
      cmds.map((cmd) => {
        if (cmd._obj === "placeEvent") {
          mocks.doc.layers = [...mocks.doc.layers, mocks.createdLayers[0]];
          mocks.doc.activeLayers = [mocks.createdLayers[0]];
        }
        if (cmd._obj === "get") {
          return {
            smartObjectMore: {
              size: { width: 120, height: 80 },
              transform: [0, 0, 120, 0, 120, 80, 0, 80],
            },
          };
        }
        return {};
      }),
    );
    mocks.downloadLayerFile.mockResolvedValueOnce({
      url: svgDataUrl,
      nativePath: "/tmp/vector.svg",
    });
    const res = await placeComfyOutputs({
      documentId: 42,
      cropPlan: sampleCropPlan,
      outputs: [
        {
          role: "svg_vector",
          imageUrl: svgDataUrl,
          layerName: "Logo Vector",
        },
      ],
    });
    expect(res.primaryLayerId).toBe(101);
    expect(res.placed).toEqual([{ index: 0, role: "svg_vector", layerId: 101 }]);
    expect(mocks.appMock.open).not.toHaveBeenCalled();
  });

  it("clears marching ants after current-canvas layer placement but preserves selection when ps_selection output is present", async () => {
    const hasDeselectCommand = () =>
      mocks.batchPlay.mock.calls
        .flatMap((call) => call[0] as Array<Record<string, unknown>>)
        .some(
          (cmd) =>
            cmd._obj === "set" &&
            Array.isArray(cmd._target) &&
            (cmd._target[0] as Record<string, unknown>)?._property ===
              "selection" &&
            (cmd.to as Record<string, unknown>)?._value === "none",
        );

    // 1. Standard layer output (generated_layer) clears marching ants
    mocks.fs.createSessionToken = undefined;
    await placeComfyOutputs({
      documentId: 42,
      cropPlan: sampleCropPlan,
      outputs: [
        {
          role: "generated_layer",
          imageUrl: "data:image/png;base64,iVBORw0KGgo=",
          layerName: "Generated Layer",
        },
      ],
    });
    expect(hasDeselectCommand()).toBe(true);

    // 2. Explicit ps_selection output must NOT clear the newly written selection
    mocks.batchPlay.mockClear();
    await placeComfyOutputs({
      documentId: 42,
      cropPlan: sampleCropPlan,
      outputs: [
        {
          role: "ps_selection",
          maskBuffer: {
            width: 2,
            height: 2,
            data: new Uint8Array([0, 255, 255, 0]),
          },
        },
      ],
    });
    expect(hasDeselectCommand()).toBe(false);
  });

  it("places only the selected visual output when targetResultIndex is specified", async () => {
    mocks.fs.createSessionToken = undefined;
    const res = await placeComfyOutputs({
      documentId: 42,
      allowedHttpOrigins: ["http://127.0.0.1:8188"],
      targetResultIndex: 1,
      outputs: [
        {
          role: "generated_layer",
          resultIndex: 0,
          imageUrl: "http://127.0.0.1:8188/view?filename=draw0.png",
          layerName: "Draw 0",
        },
        {
          role: "generated_layer",
          resultIndex: 1,
          imageUrl: "http://127.0.0.1:8188/view?filename=draw1.png",
          layerName: "Draw 1",
        },
        {
          role: "generated_layer",
          resultIndex: 2,
          imageUrl: "http://127.0.0.1:8188/view?filename=draw2.png",
          layerName: "Draw 2",
        },
      ],
    });

    expect(mocks.downloadLayerFile).toHaveBeenCalledTimes(1);
    expect(mocks.downloadLayerFile).toHaveBeenCalledWith(
      "http://127.0.0.1:8188/view?filename=draw1.png",
      "png",
      expect.any(Function),
      { allowedHttpOrigins: ["http://127.0.0.1:8188"] },
    );
    expect(res.primaryLayerId).toBe(101);
    expect(res.placed).toEqual([
      { index: 1, role: "generated_layer", layerId: 101 },
    ]);
    expect(mocks.createdLayers[0].name).toBe("Draw 1");
  });

  it("replaces generated_layer, rgba_cutout, and svg_vector in-place with Z-order preservation", async () => {
    const replaceableLayer = {
      id: 77,
      name: "Previous Draw",
      blendMode: "normal",
      opacity: 100,
      visible: true,
      bounds: { left: 0, top: 0, right: 1000, bottom: 800 },
      delete: vi.fn(async () => {
        mocks.doc.layers = mocks.doc.layers.filter((l) => l.id !== 77);
      }),
    };
    mocks.doc.layers = [mocks.activeLayer, replaceableLayer];
    mocks.doc.activeLayers = [mocks.activeLayer];

    // 1. placeEvent path (svg_vector): selects replaceLayerId BEFORE placeEvent, skips moving to top, deletes old layer.
    const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
      '<svg viewBox="0 0 120 80"><rect width="120" height="80"/></svg>',
    )}`;
    mocks.fs.createSessionToken = vi.fn(() => "svg-replace-token");
    mocks.batchPlay.mockImplementation(
      async (cmds: Array<Record<string, unknown>>) =>
        cmds.map((cmd) => {
          if (cmd._obj === "placeEvent") {
            mocks.doc.layers = [...mocks.doc.layers, mocks.createdLayers[0]];
            mocks.doc.activeLayers = [mocks.createdLayers[0]];
          }
          if (cmd._obj === "get") {
            return {
              smartObjectMore: {
                size: { width: 120, height: 80 },
                transform: [0, 0, 120, 0, 120, 80, 0, 80],
              },
            };
          }
          return {};
        }),
    );
    mocks.downloadLayerFile.mockResolvedValueOnce({
      url: svgDataUrl,
      nativePath: "/tmp/vector.svg",
    });

    const svgRes = await placeComfyOutputs({
      documentId: 42,
      replaceLayerId: 77,
      targetResultIndex: 1,
      outputs: [
        { role: "svg_vector", resultIndex: 0, imageUrl: svgDataUrl, layerName: "Vec 0" },
        { role: "svg_vector", resultIndex: 1, imageUrl: svgDataUrl, layerName: "Vec 1" },
      ],
    });

    expect(svgRes.primaryLayerId).toBe(101);
    expect(svgRes.placed).toEqual([{ index: 1, role: "svg_vector", layerId: 101 }]);
    const svgCmds = mocks.batchPlay.mock.calls.flatMap(
      (call) => call[0] as Array<Record<string, unknown>>,
    );
    const selectIdx = svgCmds.findIndex(
      (cmd) =>
        cmd._obj === "select" &&
        Array.isArray(cmd._target) &&
        (cmd._target[0] as Record<string, unknown>)?._id === 77,
    );
    const placeIdx = svgCmds.findIndex((cmd) => cmd._obj === "placeEvent");
    expect(selectIdx).toBeGreaterThanOrEqual(0);
    expect(placeIdx).toBeGreaterThan(selectIdx);
    expect(mocks.createdLayers[0].move).not.toHaveBeenCalled();
    expect(replaceableLayer.delete).toHaveBeenCalledOnce();
    expect(mocks.history.resumeHistory).toHaveBeenLastCalledWith(88, true);

    // 2. app.open fallback path (rgba_cutout + paired ps_mask): moves directly above old layer, masks new layer, deletes old layer.
    mocks.fs.createSessionToken = undefined;
    mocks.batchPlay.mockReset().mockImplementation(
      async (cmds: Array<{ _obj: string }>) =>
        cmds.map((cmd) => (cmd._obj === "get" ? { hasUserMask: false } : {})),
    );
    replaceableLayer.delete.mockClear();
    mocks.createdLayers[0].move.mockClear();
    mocks.doc.layers = [mocks.activeLayer, replaceableLayer];
    mocks.doc.activeLayers = [mocks.activeLayer];
    mocks.appMock.open.mockReset().mockResolvedValueOnce(mocks.openedImages[0]);

    const cutoutRes = await placeComfyOutputs({
      documentId: 42,
      replaceLayerId: 77,
      outputs: [
        {
          role: "rgba_cutout",
          imageUrl: "data:image/png;base64,iVBORw0KGgo=",
          layerName: "Cutout Replaced",
        },
        {
          role: "ps_mask",
          maskBuffer: {
            width: 2,
            height: 2,
            data: new Uint8Array([0, 255, 255, 0]),
          },
        },
      ],
    });

    expect(cutoutRes.primaryLayerId).toBe(101);
    expect(mocks.createdLayers[0].move).toHaveBeenCalledWith(
      replaceableLayer,
      "before",
    );
    expect(mocks.putLayerMask).toHaveBeenCalledWith(
      expect.objectContaining({ documentID: 42, layerID: 101 }),
    );
    expect(replaceableLayer.delete).toHaveBeenCalledOnce();

    // 3. Missing replaceLayerId degrades cleanly to creating a new layer.
    mocks.doc.layers = [mocks.activeLayer];
    mocks.appMock.open.mockReset().mockResolvedValueOnce(mocks.openedImages[0]);
    const freshRes = await placeComfyOutputs({
      documentId: 42,
      replaceLayerId: 999,
      outputs: [
        {
          role: "generated_layer",
          imageUrl: "data:image/png;base64,iVBORw0KGgo=",
          layerName: "Fresh Draw",
        },
      ],
    });
    expect(freshRes.primaryLayerId).toBe(101);
  });
});
