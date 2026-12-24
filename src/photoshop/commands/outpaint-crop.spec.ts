import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const hostControl = {
    suspendHistory: vi.fn(async () => 99),
    resumeHistory: vi.fn(async () => undefined),
  };
  const imageDataDispose = vi.fn(async () => undefined);
  const createImageDataFromBuffer = vi.fn(async (buffer: Uint8Array, opts: unknown) => ({
    buffer,
    opts,
    dispose: imageDataDispose,
  }));
  const putLayerMask = vi.fn(async () => undefined);

  const historyState0 = { name: "Open" };
  const historyState1 = { name: "Crop" };

  const docA = {
    id: 101,
    title: "poster.psd",
    width: 1000,
    height: 800,
    resolution: 300,
    layers: [] as Array<{ id: number; name?: string; isBackgroundLayer?: boolean; layers?: unknown[] }>,
    activeLayers: [] as Array<{ id: number }>,
    historyStates: [historyState0] as unknown[],
    activeHistoryState: historyState0 as unknown,
  };

  const docB = {
    id: 202,
    title: "other.psd",
    width: 500,
    height: 500,
    resolution: 72,
    layers: [] as Array<{ id: number; name?: string; isBackgroundLayer?: boolean; layers?: unknown[] }>,
    activeLayers: [] as Array<{ id: number }>,
    historyStates: [historyState0] as unknown[],
    activeHistoryState: historyState0 as unknown,
  };

  const listeners: Array<{
    events: string[];
    fn: (event: string, descriptor?: Record<string, unknown>) => void;
  }> = [];

  const appMock = {
    activeDocument: docA as typeof docA | typeof docB | null,
    documents: [docA, docB] as Array<typeof docA | typeof docB>,
    currentTool: { id: "moveTool" } as { id: string } | null,
  };

  const batchPlay = vi.fn(async () => [{}]);
  const addNotificationListener = vi.fn(
    async (
      events: string[],
      fn: (event: string, descriptor?: Record<string, unknown>) => void,
    ) => {
      listeners.push({ events, fn });
    },
  );
  const removeNotificationListener = vi.fn(
    async (
      events: string[],
      fn: (event: string, descriptor?: Record<string, unknown>) => void,
    ) => {
      for (let i = listeners.length - 1; i >= 0; i -= 1) {
        if (listeners[i].fn === fn && listeners[i].events.join(",") === events.join(",")) {
          listeners.splice(i, 1);
        }
      }
    },
  );

  const executeAsModal = vi.fn(
    async (callback: (ctx: unknown) => Promise<unknown>) =>
      callback({ hostControl }),
  );

  return {
    hostControl,
    imageDataDispose,
    createImageDataFromBuffer,
    putLayerMask,
    historyState0,
    historyState1,
    docA,
    docB,
    listeners,
    appMock,
    batchPlay,
    addNotificationListener,
    removeNotificationListener,
    executeAsModal,
  };
});

vi.mock("../host", () => ({
  app: mocks.appMock,
  core: { executeAsModal: mocks.executeAsModal },
  action: {
    batchPlay: mocks.batchPlay,
    addNotificationListener: mocks.addNotificationListener,
    removeNotificationListener: mocks.removeNotificationListener,
  },
  imaging: {
    createImageDataFromBuffer: mocks.createImageDataFromBuffer,
    putLayerMask: mocks.putLayerMask,
  },
}));

import { computeExpansionFromCropDescriptor } from "../../core/outpaint";
import {
  buildNonDestructiveOutpaintCropDescriptor,
  cancelOutpaintCropSession,
  expandCanvasForOutpaint,
  finishOutpaintCropSession,
  queryOutpaintCanvasContext,
  startOutpaintCropSession,
  writeOutpaintInwardMaskInModal,
  type OutpaintCropCommittedEvent,
} from "./outpaint-crop";

describe("outpaint Photoshop crop, expand, and inward mask commands", () => {
  beforeEach(async () => {
    mocks.listeners.length = 0;
    mocks.docA.width = 1000;
    mocks.docA.height = 800;
    mocks.docA.resolution = 300;
    mocks.docA.layers = [];
    mocks.docA.activeLayers = [];
    mocks.docA.historyStates = [mocks.historyState0];
    mocks.docA.activeHistoryState = mocks.historyState0;
    mocks.appMock.activeDocument = mocks.docA;
    mocks.appMock.documents = [mocks.docA, mocks.docB];
    mocks.appMock.currentTool = { id: "moveTool" };

    mocks.batchPlay.mockReset().mockResolvedValue([{}]);
    mocks.addNotificationListener.mockClear();
    mocks.removeNotificationListener.mockClear();
    mocks.executeAsModal.mockClear();
    mocks.hostControl.suspendHistory.mockReset().mockResolvedValue(99);
    mocks.hostControl.resumeHistory.mockReset().mockResolvedValue(undefined);
    mocks.createImageDataFromBuffer.mockClear();
    mocks.putLayerMask.mockReset().mockResolvedValue(undefined);
    mocks.imageDataDispose.mockClear();

    await finishOutpaintCropSession({ restoreTool: false });
    mocks.batchPlay.mockClear();
    mocks.removeNotificationListener.mockClear();
  });

  it("queries standard and artboard canvas context with resolution and active artboard bounds", async () => {
    const flat = await queryOutpaintCanvasContext();
    expect(flat).toEqual({
      documentId: 101,
      documentName: "poster.psd",
      width: 1000,
      height: 800,
      resolution: 300,
      isArtboard: false,
      activeArtboardId: null,
      activeArtboardName: null,
      activeArtboardRect: null,
      workingWidth: 1000,
      workingHeight: 800,
      historyCount: 1,
    });

    mocks.docA.layers = [
      { id: 50, name: "Artboard 1", layers: [{ id: 51 }] },
    ];
    mocks.docA.activeLayers = [{ id: 51 }];
    mocks.batchPlay.mockResolvedValueOnce([
      {
        artboardEnabled: true,
        name: "Poster AB",
        artboard: {
          artboardRect: { left: 100, top: 50, right: 900, bottom: 650 },
        },
      },
    ]);

    const abCtx = await queryOutpaintCanvasContext(101);
    expect(abCtx).toMatchObject({
      documentId: 101,
      isArtboard: true,
      activeArtboardId: 50,
      activeArtboardName: "Poster AB",
      activeArtboardRect: {
        left: 100,
        top: 50,
        right: 900,
        bottom: 650,
        width: 800,
        height: 600,
      },
      workingWidth: 800,
      workingHeight: 600,
    });
  });

  it("switches to cropTool, forwards raw crop descriptor + baseline, ignores other documents, and safely reverts/restores on cancel", async () => {
    const received: OutpaintCropCommittedEvent[] = [];
    const session = await startOutpaintCropSession((ev) => {
      received.push(ev);
    });

    expect(session).toMatchObject({
      documentId: 101,
      prevToolId: "moveTool",
      prevWidth: 1000,
      prevHeight: 800,
      resolution: 300,
    });
    expect(mocks.batchPlay).toHaveBeenCalledWith(
      [{ _obj: "select", _target: [{ _ref: "cropTool" }], _isCommand: true }],
      { synchronousExecution: true },
    );
    expect(mocks.addNotificationListener).toHaveBeenCalledWith(
      ["crop"],
      expect.any(Function),
    );
    expect(mocks.listeners).toHaveLength(1);

    // Crop event while another document is active must be ignored.
    mocks.appMock.activeDocument = mocks.docB;
    mocks.listeners[0].fn("crop", {
      to: { top: { _unit: "pixelsUnit", _value: -50 } },
    });
    expect(received).toHaveLength(0);

    // Crop event on session document forwards raw descriptor.to & descriptor.angle untouched.
    mocks.appMock.activeDocument = mocks.docA;
    mocks.docA.width = 1200;
    mocks.docA.height = 900;
    mocks.docA.historyStates = [mocks.historyState0, mocks.historyState1];
    mocks.docA.activeHistoryState = mocks.historyState1;

    const rawTo = {
      _obj: "rectangle",
      top: { _unit: "distanceUnit", _value: -24 },
      left: { _unit: "distanceUnit", _value: -24 },
      bottom: { _unit: "distanceUnit", _value: 216 },
      right: { _unit: "distanceUnit", _value: 264 },
    };
    const rawAngle = { _unit: "angleUnit", _value: 0 };
    mocks.listeners[0].fn("crop", {
      _obj: "crop",
      to: rawTo,
      angle: rawAngle,
      delete: false,
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      documentId: 101,
      to: rawTo,
      angle: rawAngle,
      angleDeg: 0,
      prevWidth: 1000,
      prevHeight: 800,
      resolution: 300,
      nextWidth: 1200,
      nextHeight: 900,
      deleteCroppedPixels: false,
    });

    // Verify forwarded event feeds directly into core/outpaint planner without re-parsing.
    const computed = computeExpansionFromCropDescriptor(
      received[0].prevWidth,
      received[0].prevHeight,
      received[0].resolution,
      received[0].to!,
      received[0].angleDeg,
    );
    expect(computed).toMatchObject({
      ok: true,
      expansion: { top: 100, right: 100, bottom: 100, left: 100 },
    });

    mocks.batchPlay.mockClear();
    const cancelRes = await cancelOutpaintCropSession({ revertCropHistory: true });
    expect(cancelRes).toEqual({ revertedHistory: true });
    expect(mocks.removeNotificationListener).toHaveBeenCalledWith(
      ["crop"],
      expect.any(Function),
    );
    expect(mocks.listeners).toHaveLength(0);
    // Exact pre-crop history state was restored on docA.
    expect(mocks.docA.activeHistoryState).toBe(mocks.historyState0);
    // Previous tool was restored.
    expect(mocks.batchPlay).toHaveBeenCalledWith(
      [{ _obj: "select", _target: [{ _ref: "moveTool" }], _isCommand: true }],
      { synchronousExecution: true },
    );
  });

  it("does not undo unrelated history when cancelled before any crop commit, and falls back to batchPlay undo when activeHistoryState is absent", async () => {
    await startOutpaintCropSession(() => undefined);
    mocks.batchPlay.mockClear();

    const noCommitRes = await cancelOutpaintCropSession({ revertCropHistory: true });
    expect(noCommitRes).toEqual({ revertedHistory: false });
    // Only restores previous tool, never sends historyState previous.
    expect(mocks.batchPlay).toHaveBeenCalledTimes(1);
    expect(mocks.batchPlay).toHaveBeenCalledWith(
      [{ _obj: "select", _target: [{ _ref: "moveTool" }], _isCommand: true }],
      { synchronousExecution: true },
    );

    // Simulate host without historyStates list where crop WAS committed.
    mocks.docA.historyStates = [];
    mocks.docA.activeHistoryState = null;
    await startOutpaintCropSession(() => undefined);
    mocks.listeners[0].fn("crop", { to: {} });
    mocks.batchPlay.mockClear();

    const fallbackRes = await cancelOutpaintCropSession({ revertCropHistory: true });
    expect(fallbackRes).toEqual({ revertedHistory: true });
    expect(mocks.batchPlay).toHaveBeenNthCalledWith(
      1,
      [
        {
          _obj: "select",
          _target: [{ _ref: "historyState", _enum: "ordinal", _value: "previous" }],
          _isCommand: true,
        },
      ],
      { synchronousExecution: true },
    );
  });

  it("expands flat documents non-destructively via single-step suspendHistory crop(delete:false) and rolls back on error", async () => {
    const desc = buildNonDestructiveOutpaintCropDescriptor(1000, 800, {
      top: 100,
      right: 250,
      bottom: 50,
      left: 150,
    });
    expect(desc).toEqual({
      _obj: "crop",
      to: {
        _obj: "rectangle",
        top: { _unit: "pixelsUnit", _value: -100 },
        left: { _unit: "pixelsUnit", _value: -150 },
        bottom: { _unit: "pixelsUnit", _value: 850 },
        right: { _unit: "pixelsUnit", _value: 1250 },
      },
      angle: { _unit: "angleUnit", _value: 0 },
      delete: false,
      _isCommand: true,
      _options: { dialogOptions: "dontDisplay" },
    });

    const result = await expandCanvasForOutpaint({
      documentId: 101,
      expansion: { top: 100, right: 250, bottom: 50, left: 150 },
      isArtboard: false,
    });

    expect(mocks.hostControl.suspendHistory).toHaveBeenCalledWith({
      documentID: 101,
      name: "Expand Canvas for Outpaint",
    });
    expect(mocks.batchPlay).toHaveBeenCalledWith([desc], {
      synchronousExecution: true,
    });
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, true);
    expect(result).toEqual({
      documentId: 101,
      isArtboard: false,
      artboardId: null,
      previousBounds: { left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 },
      expandedBounds: { left: 0, top: 0, right: 1400, bottom: 950, width: 1400, height: 950 },
      originalRectInExpanded: {
        left: 150,
        top: 100,
        right: 1150,
        bottom: 900,
        width: 1000,
        height: 800,
      },
      expansion: { top: 100, right: 250, bottom: 50, left: 150 },
      expanded: true,
    });

    // Zero expansion is a clean no-op without touching history or batchPlay.
    mocks.batchPlay.mockClear();
    mocks.hostControl.suspendHistory.mockClear();
    const noop = await expandCanvasForOutpaint({
      documentId: 101,
      expansion: { top: 0, right: 0, bottom: 0, left: 0 },
    });
    expect(noop.expanded).toBe(false);
    expect(mocks.batchPlay).not.toHaveBeenCalled();
    expect(mocks.hostControl.suspendHistory).not.toHaveBeenCalled();

    // Error during crop rolls back suspendHistory(id, false).
    mocks.hostControl.resumeHistory.mockClear();
    mocks.batchPlay.mockResolvedValueOnce([{ _obj: "error", message: "Crop failed" }]);
    await expect(
      expandCanvasForOutpaint({
        documentId: 101,
        expansion: { top: 10, right: 0, bottom: 0, left: 0 },
      }),
    ).rejects.toThrow("Crop failed");
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, false);
  });

  it("expands artboard documents via selectLayer + editArtboardEvent instead of document crop", async () => {
    const result = await expandCanvasForOutpaint({
      documentId: 101,
      expansion: { top: 60, right: 120, bottom: 40, left: 80 },
      isArtboard: true,
      activeArtboardId: 50,
      activeArtboardRect: {
        left: 200,
        top: 100,
        right: 1000,
        bottom: 700,
        width: 800,
        height: 600,
      },
    });

    expect(mocks.batchPlay).toHaveBeenNthCalledWith(
      1,
      [
        {
          _obj: "select",
          _target: [{ _ref: "layer", _id: 50 }],
          makeVisible: false,
          _options: { dialogOptions: "dontDisplay" },
        },
      ],
      { synchronousExecution: true },
    );
    expect(mocks.batchPlay).toHaveBeenNthCalledWith(
      2,
      [
        {
          _obj: "editArtboardEvent",
          _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
          artboard: {
            _obj: "artboard",
            artboardRect: {
              _obj: "classFloatRect",
              top: 40,
              left: 120,
              bottom: 740,
              right: 1120,
            },
          },
          _options: { dialogOptions: "dontDisplay" },
        },
      ],
      { synchronousExecution: true },
    );
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, true);
    expect(result.expandedBounds).toEqual({
      left: 120,
      top: 40,
      right: 1120,
      bottom: 740,
      width: 1000,
      height: 700,
    });
    expect(result.originalRectInExpanded).toEqual({
      left: 200,
      top: 100,
      right: 1000,
      bottom: 700,
      width: 800,
      height: 600,
    });
  });

  it("writes a hideAll-backed partial strip mask via imaging.putLayerMask and disposes imageData", async () => {
    const stripMask = new Uint8Array([0, 128, 255, 255]);
    mocks.batchPlay
      .mockResolvedValueOnce([{}]) // select layer
      .mockResolvedValueOnce([{ hasUserMask: true }]) // get layer meta
      .mockResolvedValueOnce([{}]) // delete existing mask
      .mockResolvedValueOnce([{}]); // make hideAll mask

    await writeOutpaintInwardMaskInModal({
      documentId: 101,
      layerId: 77,
      maskData: stripMask,
      width: 2,
      height: 2,
      bounds: { left: 800, top: 0, width: 2, height: 2 },
    });

    expect(mocks.batchPlay).toHaveBeenNthCalledWith(
      3,
      [
        {
          _obj: "delete",
          _target: [{ _ref: "channel", _enum: "channel", _value: "mask" }],
          apply: false,
          _isCommand: true,
        },
      ],
      { synchronousExecution: true },
    );
    expect(mocks.batchPlay).toHaveBeenNthCalledWith(
      4,
      [
        {
          _obj: "make",
          new: { _class: "channel" },
          at: { _ref: "channel", _enum: "channel", _value: "mask" },
          using: { _enum: "userMaskEnabled", _value: "hideAll" },
          _isCommand: true,
        },
      ],
      { synchronousExecution: true },
    );
    expect(mocks.createImageDataFromBuffer).toHaveBeenCalledWith(stripMask, {
      width: 2,
      height: 2,
      components: 1,
      chunky: false,
      colorSpace: "Grayscale",
      colorProfile: "Gray Gamma 2.2",
    });
    expect(mocks.putLayerMask).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 101,
        layerID: 77,
        kind: "user",
        replace: false,
        targetBounds: { left: 800, top: 0, width: 2, height: 2 },
      }),
    );
    expect(mocks.imageDataDispose).toHaveBeenCalledOnce();

    // Fails closed on buffer size mismatch.
    await expect(
      writeOutpaintInwardMaskInModal({
        documentId: 101,
        layerId: 77,
        maskData: new Uint8Array([255]),
        width: 2,
        height: 2,
      }),
    ).rejects.toThrow(/buffer size mismatch/i);
  });

  it("re-queries live artboard bounds after editArtboardEvent so post-remap coordinates replace stale negatives (Bug #3A)", async () => {
    mocks.docA.layers = [
      { id: 50, name: "Artboard 1", layers: [{ id: 51 }] },
    ];
    mocks.docA.activeLayers = [{ id: 51 }];
    mocks.batchPlay
      .mockResolvedValueOnce([{}]) // select artboard layer 50
      .mockResolvedValueOnce([{}]) // editArtboardEvent (requested left=-100, top=-50)
      .mockResolvedValueOnce([
        // Post-edit queryArtboardContext returns PS-remapped coordinates shifted to (0, 0)
        {
          artboardEnabled: true,
          name: "Artboard 1",
          artboard: {
            artboardRect: { left: 0, top: 0, right: 1000, bottom: 700 },
          },
        },
      ]);

    const result = await expandCanvasForOutpaint({
      documentId: 101,
      expansion: { top: 50, right: 100, bottom: 50, left: 100 },
      isArtboard: true,
      activeArtboardId: 50,
      activeArtboardRect: {
        left: 0,
        top: 0,
        right: 800,
        bottom: 600,
        width: 800,
        height: 600,
      },
    });

    expect(result.expandedBounds).toEqual({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 700,
      width: 1000,
      height: 700,
    });
    expect(result.originalRectInExpanded).toEqual({
      left: 100,
      top: 50,
      right: 900,
      bottom: 650,
      width: 800,
      height: 600,
    });
  });

  it("fails closed and rolls back history when Photoshop leaves artboard dimensions unexpanded", async () => {
    mocks.docA.layers = [
      { id: 50, name: "Artboard 1", layers: [{ id: 51 }] },
    ];
    mocks.docA.activeLayers = [{ id: 51 }];
    mocks.batchPlay
      .mockResolvedValueOnce([{}]) // select artboard 50
      .mockResolvedValueOnce([{}]) // editArtboardEvent
      .mockResolvedValueOnce([
        {
          artboardEnabled: true,
          name: "Artboard 1",
          artboard: {
            // Unchanged 800x600 instead of requested 1000x700
            artboardRect: { left: 0, top: 0, right: 800, bottom: 600 },
          },
        },
      ]);

    await expect(
      expandCanvasForOutpaint({
        documentId: 101,
        expansion: { top: 50, right: 100, bottom: 50, left: 100 },
        isArtboard: true,
        activeArtboardId: 50,
        activeArtboardRect: {
          left: 0,
          top: 0,
          right: 800,
          bottom: 600,
          width: 800,
          height: 600,
        },
      }),
    ).rejects.toThrow(/failed to resize artboard/i);
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(99, false);
  });

  it("accumulates baseline and originalRect accurately across two consecutive crop commits in one session (Bug #3B)", async () => {
    mocks.docA.width = 1000;
    mocks.docA.height = 800;
    mocks.docA.resolution = 72;

    const received: OutpaintCropCommittedEvent[] = [];
    await startOutpaintCropSession((ev) => {
      received.push(ev);
    });

    // Commit #1: drag left outward by 100px -> canvas becomes 1100x800
    mocks.docA.width = 1100;
    mocks.docA.height = 800;
    mocks.listeners[0].fn("crop", {
      _obj: "crop",
      to: {
        top: { _unit: "pixelsUnit", _value: 0 },
        left: { _unit: "pixelsUnit", _value: -100 },
        bottom: { _unit: "pixelsUnit", _value: 800 },
        right: { _unit: "pixelsUnit", _value: 1000 },
      },
      angle: { _unit: "angleUnit", _value: 0 },
    });

    // Commit #2: on the 1100x800 canvas, drag left 150px more, top 80px, right 100px -> 1350x880
    mocks.docA.width = 1350;
    mocks.docA.height = 880;
    mocks.listeners[0].fn("crop", {
      _obj: "crop",
      to: {
        top: { _unit: "pixelsUnit", _value: -80 },
        left: { _unit: "pixelsUnit", _value: -150 },
        bottom: { _unit: "pixelsUnit", _value: 800 },
        right: { _unit: "pixelsUnit", _value: 1200 },
      },
      angle: { _unit: "angleUnit", _value: 0 },
    });

    expect(received).toHaveLength(2);
    expect(received[1].commitCount).toBe(2);
    expect(received[1].cumulativeOriginalRect).toEqual({
      left: 250,
      top: 80,
      right: 1250,
      bottom: 880,
      width: 1000,
      height: 800,
    });

    const parsed = computeExpansionFromCropDescriptor(
      received[1].prevWidth,
      received[1].prevHeight,
      received[1].resolution,
      received[1].to!,
      received[1].angleDeg,
    );
    expect(parsed).toMatchObject({
      ok: true,
      expansion: { top: 80, right: 100, bottom: 0, left: 250 },
      targetWidth: 1350,
      targetHeight: 880,
      originalRectInTarget: {
        left: 250,
        top: 80,
        right: 1250,
        bottom: 880,
        width: 1000,
        height: 800,
      },
    });
  });

  it("clamps negative and out-of-bounds targetBounds strictly to [0, 0, docW, docH] in writeOutpaintInwardMaskInModal (Bug #7)", async () => {
    mocks.docA.width = 100;
    mocks.docA.height = 80;
    // 4x2 mask where left columns (x=0,1) are outside document (-20..0) and right columns (x=2,3) land inside [0..20)
    const mask = new Uint8Array([
      10, 20, 200, 250,
      10, 20, 200, 250,
    ]);
    mocks.batchPlay
      .mockResolvedValueOnce([{}]) // select layer
      .mockResolvedValueOnce([{ hasUserMask: false }]) // get layer meta
      .mockResolvedValueOnce([{}]); // make hideAll mask

    await writeOutpaintInwardMaskInModal({
      documentId: 101,
      layerId: 88,
      maskData: mask,
      width: 4,
      height: 2,
      bounds: { left: -20, top: -10, width: 140, height: 110 },
    });

    expect(mocks.putLayerMask).toHaveBeenCalledWith(
      expect.objectContaining({
        documentID: 101,
        layerID: 88,
        targetBounds: { left: 0, top: 0, width: 100, height: 80 },
      }),
    );
    expect(mocks.createImageDataFromBuffer).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.objectContaining({ width: 100, height: 80 }),
    );
    expect(mocks.imageDataDispose).toHaveBeenCalledOnce();
  });
});
