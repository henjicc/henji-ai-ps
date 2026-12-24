import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tempFile = {
    write: vi.fn(),
    delete: vi.fn(),
  };
  const oldLayer = {
    id: 7,
    name: "Existing result",
    bounds: { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 },
    delete: vi.fn(),
  };
  const otherLayer = {
    id: 5,
    name: "User background",
    bounds: { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 },
    delete: vi.fn(),
  };
  const newLayer = {
    id: 8,
    name: "",
    bounds: { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 },
    delete: vi.fn(),
  };
  const foreignLayer = {
    id: 99,
    name: "Other doc layer",
    bounds: { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 },
    delete: vi.fn(),
  };
  const imageDataDispose = vi.fn(async () => undefined);
  const createImageDataFromBuffer = vi.fn(async (buf: Uint8Array, opts: Record<string, unknown>) => ({
    buf,
    opts,
    dispose: imageDataDispose,
  }));
  const putSelection = vi.fn(async () => undefined);
  const document = {
    id: 42,
    width: 100,
    height: 100,
    selection: {
      load: vi.fn(async () => undefined),
      expand: vi.fn(async () => undefined),
      deselect: vi.fn(async () => undefined),
    },
    layers: [oldLayer] as Array<
      typeof oldLayer | typeof otherLayer | typeof newLayer
    >,
    activeLayers: [oldLayer] as Array<
      typeof oldLayer | typeof otherLayer | typeof newLayer | typeof foreignLayer
    >,
  };
  const hostControl = {
    suspendHistory: vi.fn(),
    resumeHistory: vi.fn(),
  };
  const appMock = {
    documents: [document] as Array<typeof document>,
    activeDocument: document as typeof document | null,
  };
  const createFile = vi.fn(async () => tempFile);
  return {
    tempFile,
    createFile,
    oldLayer,
    otherLayer,
    newLayer,
    foreignLayer,
    document,
    hostControl,
    appMock,
    imageDataDispose,
    createImageDataFromBuffer,
    putSelection,
    batchPlay: vi.fn(),
    executeAsModal: vi.fn(),
  };
});

vi.mock("../host", () => ({
  app: mocks.appMock,
  core: { executeAsModal: mocks.executeAsModal },
  action: { batchPlay: mocks.batchPlay },
  imaging: {
    createImageDataFromBuffer: mocks.createImageDataFromBuffer,
    putSelection: mocks.putSelection,
  },
  fs: {
    getTemporaryFolder: vi.fn(async () => ({
      createFile: mocks.createFile,
    })),
    createSessionToken: vi.fn(() => "temp-token"),
  },
  formats: { binary: Symbol("binary") },
}));

vi.mock("../../infrastructure/storage", () => ({
  getLayerColor: vi.fn(() => "none"),
}));

vi.mock("../../core/registration", () => ({
  registrationPlacement: vi.fn(() => ({
    scaleX: 1.005,
    scaleY: 0.996,
    angle: 0,
    offsetX: 0.625,
    offsetY: -0.375,
  })),
}));

vi.mock("../../i18n", () => ({ t: (key: string) => key }));

import {
  isLayerVisible,
  placeImageToSelection,
  replaceLayerContent,
  transformLayerByRegistration,
} from "./layer";
import { encodePng } from "../../infrastructure/comfyui/png-encoder";

describe("generated layer placement failure safety", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
    mocks.tempFile.write.mockReset();
    mocks.tempFile.delete.mockReset().mockResolvedValue(0);
    mocks.oldLayer.name = "Existing result";
    mocks.oldLayer.delete.mockReset().mockImplementation(async () => {
      mocks.document.layers = mocks.document.layers.filter(
        (l) => l.id !== mocks.oldLayer.id,
      );
    });
    mocks.otherLayer.name = "User background";
    mocks.otherLayer.delete.mockReset();
    mocks.newLayer.name = "";
    mocks.newLayer.delete.mockReset();
    mocks.document.width = 100;
    mocks.document.height = 100;
    mocks.document.selection.load.mockClear();
    mocks.document.selection.expand.mockClear();
    mocks.document.selection.deselect.mockClear();
    mocks.imageDataDispose.mockClear();
    mocks.createImageDataFromBuffer.mockClear();
    mocks.putSelection.mockClear();
    mocks.document.layers = [mocks.otherLayer, mocks.oldLayer];
    mocks.document.activeLayers = [mocks.oldLayer];
    mocks.appMock.documents = [mocks.document];
    mocks.appMock.activeDocument = mocks.document;
    mocks.batchPlay.mockReset().mockImplementation(
      async (commands: Array<{ _obj: string }>) => {
        if (commands.some((cmd) => cmd._obj === "placeEvent")) {
          if (!mocks.document.layers.includes(mocks.newLayer)) {
            mocks.document.layers = [...mocks.document.layers, mocks.newLayer];
          }
          mocks.document.activeLayers = [mocks.newLayer];
        }
        return commands.map(() => ({}));
      },
    );
    mocks.hostControl.suspendHistory.mockReset().mockResolvedValue(99);
    mocks.hostControl.resumeHistory.mockReset().mockResolvedValue(undefined);
    mocks.executeAsModal.mockReset().mockImplementation(async (callback) =>
      callback({ hostControl: mocks.hostControl }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("propagates download failures before creating temporary files or mutating Photoshop", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("failed", { status: 503 })),
    );

    await expect(
      placeImageToSelection(
        "https://example.invalid/result.png",
        null,
        undefined,
        undefined,
        42,
        "none",
      ),
    ).rejects.toThrow("Failed to read image source (503)");
    expect(mocks.createFile).not.toHaveBeenCalled();
    expect(mocks.executeAsModal).not.toHaveBeenCalled();
  });

  it("keeps the old layer when replacement placement fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("failed", { status: 500 })),
    );

    await expect(
      replaceLayerContent(
        7,
        "https://example.invalid/result.png",
        null,
        undefined,
        undefined,
        42,
        "none",
      ),
    ).rejects.toThrow("Failed to read image source (500)");
    expect(mocks.oldLayer.delete).not.toHaveBeenCalled();
  });

  it("propagates finalizer failures and rolls back placement history", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );
    const finalizer = vi.fn(async () => {
      throw new Error("alignment failed");
    });

    await expect(
      placeImageToSelection(
        "https://example.invalid/result.png",
        null,
        "Result",
        undefined,
        42,
        "none",
        undefined,
        true,
        finalizer,
      ),
    ).rejects.toThrow("alignment failed");
    expect(finalizer).toHaveBeenCalledWith(8);
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, false);
    expect(mocks.tempFile.delete).toHaveBeenCalledOnce();
  });

  it("rejects when placeEvent returns an error descriptor without renaming or deleting the old layer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );
    mocks.batchPlay.mockResolvedValue([
      { _obj: "error", message: "Place rejected by host" },
    ]);

    await expect(
      replaceLayerContent(
        7,
        "https://example.invalid/result.png",
        null,
        "New Result",
        undefined,
        42,
        "none",
      ),
    ).rejects.toThrow("Place rejected by host");

    expect(mocks.oldLayer.name).toBe("Existing result");
    expect(mocks.oldLayer.delete).not.toHaveBeenCalled();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, false);
    expect(mocks.tempFile.delete).toHaveBeenCalledOnce();
  });

  it("rejects when placeEvent returns an empty descriptor array", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );
    mocks.batchPlay.mockResolvedValue([]);

    await expect(
      placeImageToSelection(
        "https://example.invalid/result.png",
        null,
        "New Result",
        undefined,
        42,
        "none",
      ),
    ).rejects.toThrow();

    expect(mocks.oldLayer.name).toBe("Existing result");
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, false);
    expect(mocks.tempFile.delete).toHaveBeenCalledOnce();
  });

  it("rejects when activeLayers still points to the old layer after placeEvent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );
    mocks.batchPlay.mockResolvedValue([{}]);

    await expect(
      replaceLayerContent(
        7,
        "https://example.invalid/result.png",
        null,
        "New Result",
        undefined,
        42,
        "none",
      ),
    ).rejects.toThrow(/verify newly placed layer/i);

    expect(mocks.oldLayer.name).toBe("Existing result");
    expect(mocks.oldLayer.delete).not.toHaveBeenCalled();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, false);
  });

  it("rejects when activeLayers switches to another pre-existing layer instead of a new layer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );
    mocks.batchPlay.mockImplementation(async () => {
      mocks.document.activeLayers = [mocks.otherLayer];
      return [{}];
    });

    await expect(
      replaceLayerContent(
        7,
        "https://example.invalid/result.png",
        null,
        "New Result",
        undefined,
        42,
        "none",
      ),
    ).rejects.toThrow(/verify newly placed layer/i);

    expect(mocks.otherLayer.name).toBe("User background");
    expect(mocks.oldLayer.name).toBe("Existing result");
    expect(mocks.oldLayer.delete).not.toHaveBeenCalled();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, false);
  });

  it("rejects when activeLayers points to a layer that does not belong to the target document", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );
    mocks.batchPlay.mockImplementation(async () => {
      mocks.document.activeLayers = [mocks.foreignLayer];
      return [{}];
    });

    await expect(
      placeImageToSelection(
        "https://example.invalid/result.png",
        null,
        "New Result",
        undefined,
        42,
        "none",
      ),
    ).rejects.toThrow(/verify newly placed layer/i);

    expect(mocks.foreignLayer.name).toBe("Other doc layer");
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, false);
  });

  it("rejects before mutating Photoshop when history control is unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );
    mocks.executeAsModal.mockImplementation(async (callback) => callback({}));

    await expect(
      replaceLayerContent(
        7,
        "https://example.invalid/result.png",
        null,
        "New Result",
        undefined,
        42,
        "none",
      ),
    ).rejects.toThrow(/history control/i);

    expect(mocks.batchPlay).not.toHaveBeenCalled();
    expect(mocks.oldLayer.delete).not.toHaveBeenCalled();
    expect(mocks.tempFile.delete).toHaveBeenCalledOnce();
  });

  it("replaces the old layer inside a single modal and history commit on success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );

    const createdId = await replaceLayerContent(
      7,
      "https://example.invalid/result.png",
      null,
      "New Result",
      undefined,
      42,
      "none",
    );

    expect(createdId).toBe(8);
    expect(mocks.newLayer.name).toBe("New Result");
    expect(mocks.oldLayer.delete).toHaveBeenCalledOnce();
    expect(mocks.executeAsModal).toHaveBeenCalledOnce();
    expect(mocks.hostControl.suspendHistory).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, true);
    expect(mocks.tempFile.delete).toHaveBeenCalledOnce();
  });

  it("rolls back the entire replacement history when deleting the old layer fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );
    mocks.oldLayer.delete.mockRejectedValue(new Error("Layer is locked"));

    await expect(
      replaceLayerContent(
        7,
        "https://example.invalid/result.png",
        null,
        "New Result",
        undefined,
        42,
        "none",
      ),
    ).rejects.toThrow("Layer is locked");

    expect(mocks.executeAsModal).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, false);
    expect(mocks.tempFile.delete).toHaveBeenCalledOnce();
  });

  it("creates a new layer cleanly when the old layer to replace no longer exists", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );
    mocks.document.layers = [mocks.otherLayer];
    mocks.document.activeLayers = [mocks.otherLayer];

    const createdId = await replaceLayerContent(
      7,
      "https://example.invalid/result.png",
      null,
      "Fresh Result",
      undefined,
      42,
      "none",
    );

    expect(createdId).toBe(8);
    expect(mocks.newLayer.name).toBe("Fresh Result");
    expect(mocks.oldLayer.delete).not.toHaveBeenCalled();
    expect(mocks.executeAsModal).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, true);
  });

  it("rejects when the target document is missing during replacement", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );
    mocks.appMock.documents = [];
    mocks.appMock.activeDocument = null;

    await expect(
      replaceLayerContent(
        7,
        "https://example.invalid/result.png",
        null,
        "New Result",
        undefined,
        42,
        "none",
      ),
    ).rejects.toThrow(/No active document/i);
    expect(mocks.tempFile.delete).toHaveBeenCalledOnce();
  });

  it("rolls back placement history when mask batchPlay returns an error descriptor", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );
    mocks.batchPlay.mockImplementation(
      async (commands: Array<{ _obj: string }>) => {
        if (commands.some((cmd) => cmd._obj === "placeEvent")) {
          mocks.document.layers = [...mocks.document.layers, mocks.newLayer];
          mocks.document.activeLayers = [mocks.newLayer];
          return [{}];
        }
        return commands.map((cmd) =>
          cmd._obj === "make"
            ? { _obj: "error", message: "Mask creation failed" }
            : {},
        );
      },
    );

    await expect(
      replaceLayerContent(
        7,
        "https://example.invalid/result.png",
        null,
        "New Result",
        8,
        42,
        "selection",
      ),
    ).rejects.toThrow("Mask creation failed");

    expect(mocks.oldLayer.delete).not.toHaveBeenCalled();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, false);
  });

  it("reconstructs soft-edge, scaled, and boundary reveal masks via Photoshop 25.0+ Imaging API when stencil layer is gone (3.3)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );
    const scaledSoftMask = {
      width: 2,
      height: 2,
      bounds: { left: 0, top: 0, width: 4, height: 4 },
      documentWidth: 100,
      documentHeight: 100,
      expandPixels: 6,
      data: new Uint8Array([0, 128, 128, 255]),
    };

    const createdId = await placeImageToSelection(
      "https://example.invalid/erased.png",
      { left: 0, top: 0, width: 40, height: 40 },
      "Erase Result",
      25,
      42,
      "none",
      null,
      false,
      undefined,
      { revealMask: scaledSoftMask, requireRevealMask: true },
    );

    expect(createdId).toBe(8);
    expect(mocks.createImageDataFromBuffer).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.objectContaining({
        width: 4,
        height: 4,
        components: 1,
        colorSpace: "Grayscale",
      }),
    );
    const writtenBuffer = mocks.createImageDataFromBuffer.mock.calls[0][0] as Uint8Array;
    expect(writtenBuffer).toHaveLength(16);
    // Soft corners & interpolated interior preserved (0 -> intermediate -> 255).
    expect(writtenBuffer[0]).toBe(0);
    expect(writtenBuffer[15]).toBe(255);
    expect(writtenBuffer[5]).toBeGreaterThan(0);
    expect(writtenBuffer[5]).toBeLessThan(255);
    expect(mocks.putSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 42,
        replace: true,
        targetBounds: { left: 0, top: 0, width: 4, height: 4 },
      }),
    );
    expect(mocks.document.selection.expand).toHaveBeenCalledWith(6, false);
    expect(mocks.document.selection.deselect).toHaveBeenCalledOnce();
    expect(mocks.imageDataDispose).toHaveBeenCalledOnce();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, true);
  });

  it("fails closed and rolls back history when erase reveal mask is missing or document dimensions do not match (3.3)", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    // 1. Missing both stencil and revealMask when requireRevealMask is true -> fails before fetch/modal.
    await expect(
      placeImageToSelection(
        "https://example.invalid/erased.png",
        { left: 0, top: 0, width: 40, height: 40 },
        "Erase Result",
        25,
        42,
        "none",
        null,
        false,
        undefined,
        { revealMask: null, requireRevealMask: true },
      ),
    ).rejects.toThrow(/reveal mask is missing or corrupted/i);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.executeAsModal).not.toHaveBeenCalled();

    // 2. Stencil layer ID missing from document and no revealMask -> rolls back history instead of skipping mask.
    await expect(
      placeImageToSelection(
        "https://example.invalid/erased.png",
        { left: 0, top: 0, width: 40, height: 40 },
        "Erase Result",
        25,
        42,
        "none",
        999,
        false,
        undefined,
        { revealMask: null, requireRevealMask: true },
      ),
    ).rejects.toThrow(/reveal mask is missing or corrupted/i);
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, false);

    // 3. Target document resized since capture -> rejects and rolls back history.
    mocks.hostControl.resumeHistory.mockClear();
    mocks.document.layers = [mocks.otherLayer, mocks.oldLayer];
    mocks.document.activeLayers = [mocks.oldLayer];
    mocks.document.width = 200;
    await expect(
      placeImageToSelection(
        "https://example.invalid/erased.png",
        { left: 0, top: 0, width: 40, height: 40 },
        "Erase Result",
        25,
        42,
        "none",
        null,
        false,
        undefined,
        {
          revealMask: {
            width: 2,
            height: 2,
            bounds: { left: 0, top: 0, width: 2, height: 2 },
            documentWidth: 100,
            documentHeight: 100,
            expandPixels: 4,
            data: new Uint8Array([0, 128, 255, 255]),
          },
          requireRevealMask: true,
        },
      ),
    ).rejects.toThrow(/dimensions.*do not match/i);
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, false);
  });

  it("applies sub-pixel registration offset inside a single transform command instead of integer-snapping move", async () => {
    await transformLayerByRegistration(
      7,
      { a: 1.005, b: 0, c: 0, d: 0.996, tx: 0.2, ty: -0.1 },
      { width: 480, height: 640 },
      { left: 0, top: 0, width: 960, height: 1280 },
      42,
    );

    const allCommands = mocks.batchPlay.mock.calls.flatMap(
      (call) => call[0] as Array<Record<string, unknown>>,
    );
    expect(allCommands.some((cmd) => cmd._obj === "move")).toBe(false);
    const transformCmd = allCommands.find((cmd) => cmd._obj === "transform");
    expect(transformCmd).toBeDefined();
    expect(transformCmd?._target).toEqual([
      { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
    ]);
    expect(transformCmd?.offset).toEqual({
      _obj: "offset",
      horizontal: { _unit: "pixelsUnit", _value: 0.625 },
      vertical: { _unit: "pixelsUnit", _value: -0.375 },
    });
    expect(transformCmd?.width).toEqual({
      _unit: "percentUnit",
      _value: expect.closeTo(100.5, 10),
    });
    expect(transformCmd?.height).toEqual({
      _unit: "percentUnit",
      _value: expect.closeTo(99.6, 10),
    });
  });

  it("writes sanitized .svg temp files and skips transparencyEnum selection mask for SVG vectors", async () => {
    const dirtySvg =
      '<svg viewBox="0 0 200 100" onload="evil()"><script>bad()</script><rect width="200" height="100" fill="#123456"/></svg>';
    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(dirtySvg)}`;
    const inspected = vi.fn();

    await placeImageToSelection(
      dataUrl,
      { left: 0, top: 0, width: 200, height: 100 },
      "Vector Logo",
      0,
      42,
      "selection",
      null,
      false,
      undefined,
      { onMediaInspected: inspected },
    );

    expect(mocks.createFile).toHaveBeenCalledWith(
      expect.stringMatching(/^gen_\d+_[a-z0-9]+\.svg$/),
      { overwrite: true },
    );
    const writtenBuf = mocks.tempFile.write.mock.calls[0][0] as ArrayBuffer;
    const writtenSvg = new TextDecoder().decode(new Uint8Array(writtenBuf));
    expect(writtenSvg).not.toContain("<script");
    expect(writtenSvg).not.toContain("onload");
    expect(writtenSvg).toContain("<rect");
    expect(inspected).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "svg",
        isVector: true,
        hasMeaningfulAlpha: true,
      }),
    );

    const allCommands = mocks.batchPlay.mock.calls.flatMap(
      (call) => call[0] as Array<Record<string, unknown>>,
    );
    expect(
      allCommands.some(
        (cmd) =>
          cmd._obj === "make" &&
          (cmd.using as Record<string, unknown> | undefined)?._value ===
            "revealSelection",
      ),
    ).toBe(false);
    expect(mocks.tempFile.delete).toHaveBeenCalledOnce();
  });

  it("writes intact PNG bytes when UXP ReadableStream yields ArrayBuffer chunks", async () => {
    const png = encodePng(new Uint8Array([10, 20, 30, 40, 50, 60]), 2, 1, 3);
    const chunks = [png.slice(0, 24).buffer, png.slice(24).buffer];
    let idx = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        url: "https://cdn.example/result.png",
        headers: new Headers({ "content-type": "image/png" }),
        body: {
          getReader: () => ({
            read: async () =>
              idx < chunks.length
                ? { done: false, value: chunks[idx++] }
                : { done: true, value: undefined },
            cancel: async () => undefined,
            releaseLock: () => undefined,
          }),
        },
      })),
    );

    await placeImageToSelection(
      "https://cdn.example/result.png",
      null,
      "Streamed PNG",
      0,
      42,
      "none",
    );

    expect(mocks.createFile).toHaveBeenCalledWith(
      expect.stringMatching(/^gen_\d+_[a-z0-9]+\.png$/),
      { overwrite: true },
    );
    const written = new Uint8Array(mocks.tempFile.write.mock.calls[0][0] as ArrayBuffer);
    expect(Array.from(written.subarray(0, 8))).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    expect(written).toEqual(png);
  });

  it("uses magic-byte extension instead of a misleading .png URL or Content-Type", async () => {
    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(fakeJpeg, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      ),
    );
    await placeImageToSelection(
      "https://cdn.example/actually-jpeg.png",
      null,
      "Mislabeled JPEG",
      0,
      42,
      "none",
    );
    expect(mocks.createFile).toHaveBeenCalledWith(
      expect.stringMatching(/^gen_\d+_[a-z0-9]+\.jpg$/),
      { overwrite: true },
    );
  });

  it("rejects all-zero or HTML error payloads before writing a temp .png file or invoking placeEvent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array(64), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      ),
    );
    await expect(
      placeImageToSelection(
        "https://cdn.example/zeros.png",
        null,
        "Broken",
        0,
        42,
        "none",
      ),
    ).rejects.toThrow(/all-zero/i);
    expect(mocks.createFile).not.toHaveBeenCalled();
    expect(mocks.executeAsModal).not.toHaveBeenCalled();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response("<html><body>Error</body></html>", {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      ),
    );
    await expect(
      placeImageToSelection(
        "https://cdn.example/html.png",
        null,
        "Broken HTML",
        0,
        42,
        "none",
      ),
    ).rejects.toThrow(/HTML/i);
    expect(mocks.createFile).not.toHaveBeenCalled();
    expect(mocks.executeAsModal).not.toHaveBeenCalled();
  });

  it("clears marching ants consistently on current-canvas placement for none and hidden mask modes, and reports layer visibility", async () => {
    const png = encodePng(new Uint8Array([10, 20, 30]), 1, 1, 3);
    const pngBuffer = png.buffer.slice(
      png.byteOffset,
      png.byteOffset + png.byteLength,
    ) as ArrayBuffer;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(pngBuffer, { status: 200 })),
    );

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

    await placeImageToSelection(
      "https://cdn.example/none-mode.png",
      null,
      "None Mode",
      0,
      42,
      "none",
    );
    expect(hasDeselectCommand()).toBe(true);

    mocks.batchPlay.mockClear();
    mocks.document.layers = [mocks.otherLayer, mocks.oldLayer];
    mocks.document.activeLayers = [mocks.oldLayer];
    await placeImageToSelection(
      "https://cdn.example/hidden-mode.png",
      null,
      "Hidden Mode",
      0,
      42,
      "hidden",
    );
    expect(hasDeselectCommand()).toBe(true);

    expect(isLayerVisible(7, 42)).toBe(true);
    (mocks.oldLayer as { visible?: boolean }).visible = false;
    expect(isLayerVisible(7, 42)).toBe(false);
    (mocks.oldLayer as { visible?: boolean }).visible = true;
    expect(isLayerVisible(999, 42)).toBe(false);
  });

  it("selects replaceLayerId before placeEvent to preserve Z-order and tolerates select errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ),
    );
    // Simulate user clicking another layer before switching a task thumbnail.
    mocks.document.activeLayers = [mocks.otherLayer];

    const createdId = await replaceLayerContent(
      7,
      "https://example.invalid/result.png",
      null,
      "In-place Result",
      undefined,
      42,
      "none",
    );

    expect(createdId).toBe(8);
    const commands = mocks.batchPlay.mock.calls.flatMap(
      (call) => call[0] as Array<Record<string, unknown>>,
    );
    const selectIdx = commands.findIndex(
      (cmd) =>
        cmd._obj === "select" &&
        Array.isArray(cmd._target) &&
        (cmd._target[0] as Record<string, unknown>)?._ref === "layer" &&
        (cmd._target[0] as Record<string, unknown>)?._id === 7,
    );
    const placeIdx = commands.findIndex((cmd) => cmd._obj === "placeEvent");
    expect(selectIdx).toBeGreaterThanOrEqual(0);
    expect(placeIdx).toBeGreaterThan(selectIdx);
    expect(mocks.oldLayer.delete).toHaveBeenCalledOnce();

    // Even if selecting the old layer throws (e.g. locked), replacement still proceeds.
    mocks.document.layers = [mocks.otherLayer, mocks.oldLayer];
    mocks.document.activeLayers = [mocks.otherLayer];
    mocks.oldLayer.delete.mockClear();
    mocks.batchPlay.mockImplementation(
      async (cmds: Array<{ _obj: string }>) => {
        if (cmds.some((cmd) => cmd._obj === "select")) {
          throw new Error("Layer is locked");
        }
        if (cmds.some((cmd) => cmd._obj === "placeEvent")) {
          mocks.document.layers = [...mocks.document.layers, mocks.newLayer];
          mocks.document.activeLayers = [mocks.newLayer];
        }
        return cmds.map(() => ({}));
      },
    );

    const fallbackId = await replaceLayerContent(
      7,
      "https://example.invalid/result-2.png",
      null,
      "In-place Fallback",
      undefined,
      42,
      "none",
    );
    expect(fallbackId).toBe(8);
    expect(mocks.oldLayer.delete).toHaveBeenCalledOnce();
  });

  it("pre-converts sRGB PNGs with embedded iCCP when placing into wide-gamut Adobe RGB documents in UXP mode", async () => {
    const srgbPng = encodePng(new Uint8Array([220, 40, 30]), 1, 1, 3);
    const dataUrl = `data:image/png;base64,${Buffer.from(srgbPng).toString("base64")}`;
    (mocks.document as Record<string, unknown>).colorProfileName =
      "Adobe RGB (1998)";
    mocks.batchPlay.mockImplementation(async (cmds: Array<{ _obj: string }>) => {
      if (cmds.some((cmd) => cmd._obj === "placeEvent")) {
        mocks.document.layers = [mocks.otherLayer, mocks.newLayer];
        mocks.document.activeLayers = [mocks.newLayer];
      }
      return cmds.map(() => ({}));
    });

    try {
      await placeImageToSelection(
        dataUrl,
        null,
        "Wide Gamut Result",
        0,
        42,
        "none",
      );
      const written = new Uint8Array(
        mocks.tempFile.write.mock.calls[0][0] as ArrayBuffer,
      );
      const ascii = new TextDecoder("latin1").decode(written);
      expect(ascii).toContain("iCCP");
      expect(ascii).toContain("Adobe RGB (1998)");
      expect(ascii).not.toContain("sRGB");
    } finally {
      delete (mocks.document as Record<string, unknown>).colorProfileName;
    }
  });
});
