import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const targetDocument = {
    id: 42,
    width: 800,
    height: 600,
    layers: [{ isBackgroundLayer: true }],
    crop: vi.fn(async () => {}),
    resizeImage: vi.fn(async () => {}),
    flatten: vi.fn(async () => {}),
  };
  const otherDocument = {
    id: 7,
    width: 400,
    height: 300,
    layers: [{ isBackgroundLayer: true }],
    crop: vi.fn(async () => {}),
    resizeImage: vi.fn(async () => {}),
    flatten: vi.fn(async () => {}),
  };
  const app = {
    documents: [targetDocument, otherDocument],
    activeDocument: otherDocument,
  };
  const tempFile = {
    read: vi.fn(async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer),
    delete: vi.fn(async () => {}),
  };
  const fs = {
    getTemporaryFolder: vi.fn(async () => ({
      createFile: vi.fn(async () => tempFile),
    })),
    createSessionToken: vi.fn(async () => "tok_temp_sel"),
  };
  const hostControl = {
    suspendHistory: vi.fn(async () => 101),
    resumeHistory: vi.fn(async () => {}),
  };
  return {
    app,
    targetDocument,
    otherDocument,
    tempFile,
    fs,
    hostControl,
    batchPlay: vi.fn(),
    executeAsModal: vi.fn(
      async (callback: (ctx: { hostControl: typeof hostControl }) => Promise<void>) =>
        callback({ hostControl }),
    ),
  };
});

vi.mock("../host", () => ({
  app: mocks.app,
  action: { batchPlay: mocks.batchPlay },
  core: { executeAsModal: mocks.executeAsModal },
  fs: mocks.fs,
  formats: { binary: "binary" },
  imaging: {},
}));

import { setSelection } from "../commands/selection";
import {
  getSelectionBounds,
  getSelectionCapture,
  readSelectionBounds,
} from "./selection";

describe("selection document identity", () => {
  beforeEach(() => {
    mocks.app.documents = [mocks.targetDocument, mocks.otherDocument];
    mocks.app.activeDocument = mocks.otherDocument;
    mocks.targetDocument.layers = [{ isBackgroundLayer: true }];
    mocks.targetDocument.crop.mockClear();
    mocks.targetDocument.flatten.mockClear();
    mocks.batchPlay.mockReset();
    mocks.executeAsModal.mockClear();
    mocks.hostControl.suspendHistory.mockClear();
    mocks.hostControl.resumeHistory.mockClear();
  });

  it("queries selection bounds by document ID without following the active tab", async () => {
    mocks.batchPlay.mockResolvedValueOnce([
      {
        selection: {
          left: { _value: 10 },
          top: { _value: 20 },
          right: { _value: 110 },
          bottom: { _value: 220 },
        },
      },
    ]);

    await expect(getSelectionBounds(42)).resolves.toMatchObject({
      left: 10,
      top: 20,
      width: 100,
      height: 200,
    });
    expect(mocks.batchPlay).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          _target: [
            { _property: "selection" },
            { _ref: "document", _id: 42 },
          ],
        }),
      ],
      { synchronousExecution: true },
    );
    expect(mocks.app.activeDocument.id).toBe(7);
  });

  it("activates the target document inside the selection modal", async () => {
    mocks.batchPlay.mockImplementationOnce(async () => {
      expect(mocks.app.activeDocument.id).toBe(42);
      return [{}];
    });

    await setSelection(20, 10, 220, 110, 42);

    expect(mocks.executeAsModal).toHaveBeenCalledOnce();
    expect(mocks.batchPlay).toHaveBeenCalledOnce();
  });

  it("distinguishes confirmed no-selection from error descriptors, exceptions, and invalid bounds", async () => {
    // Confirmed no selection: PS 25.0+ returns [{}] with no selection property
    mocks.batchPlay.mockResolvedValueOnce([{}]);
    await expect(readSelectionBounds(42)).resolves.toEqual({ status: "none" });
    mocks.batchPlay.mockResolvedValueOnce([{}]);
    await expect(getSelectionBounds(42)).resolves.toBeNull();

    // Explicit batchPlay error descriptor -> error (must NOT look like no selection)
    mocks.batchPlay.mockResolvedValueOnce([
      { _obj: "error", message: "Selection unavailable" },
    ]);
    await expect(readSelectionBounds(42)).resolves.toEqual({
      status: "error",
      message: "Selection unavailable",
    });
    mocks.batchPlay.mockResolvedValueOnce([
      { _obj: "error", message: "Selection unavailable" },
    ]);
    await expect(getSelectionBounds(42)).rejects.toThrow(
      "Selection unavailable",
    );

    // Thrown host exception -> error
    mocks.batchPlay.mockRejectedValueOnce(new Error("Host busy"));
    await expect(getSelectionBounds(42)).rejects.toThrow("Host busy");

    // Empty descriptor array -> error
    mocks.batchPlay.mockResolvedValueOnce([]);
    await expect(getSelectionBounds(42)).rejects.toThrow();

    // Invalid zero-area bounds -> error
    mocks.batchPlay.mockResolvedValueOnce([
      {
        selection: {
          left: { _value: 50 },
          top: { _value: 50 },
          right: { _value: 50 },
          bottom: { _value: 100 },
        },
      },
    ]);
    await expect(getSelectionBounds(42)).rejects.toThrow(/Invalid selection/i);

    // Target document closed -> error
    await expect(getSelectionBounds(999)).rejects.toThrow(
      /Target document is not open/i,
    );
  });

  it("rejects when setSelection returns a Photoshop error descriptor", async () => {
    mocks.batchPlay.mockResolvedValueOnce([
      { _obj: "error", message: "Cannot set selection" },
    ]);
    await expect(setSelection(0, 0, 100, 100, 42)).rejects.toThrow(
      "Cannot set selection",
    );
  });

  it("captures selection cleanly on single-layer Background docs without failing on mergeVisible", async () => {
    mocks.batchPlay
      .mockResolvedValueOnce([
        {
          selection: {
            left: { _value: 10 },
            top: { _value: 20 },
            right: { _value: 210 },
            bottom: { _value: 320 },
          },
        },
      ])
      // save JPEG
      .mockResolvedValueOnce([{}]);

    const capture = await getSelectionCapture(undefined, 1024, 42, {
      width: 800,
      height: 600,
    });

    expect(capture.base64).toMatch(/^data:image\/jpeg;base64,/);
    expect(mocks.targetDocument.crop).toHaveBeenCalledWith({
      left: 10,
      top: 20,
      right: 210,
      bottom: 320,
    });
    expect(mocks.targetDocument.flatten).not.toHaveBeenCalled();
    expect(mocks.hostControl.resumeHistory).toHaveBeenCalledWith(101, false);
  });

  it("survives mergeVisible returning a localized unavailable error on multi-layer docs via flatten", async () => {
    mocks.targetDocument.layers = [
      { isBackgroundLayer: false },
      { isBackgroundLayer: true },
    ];
    mocks.batchPlay
      .mockResolvedValueOnce([
        {
          selection: {
            left: { _value: 0 },
            top: { _value: 0 },
            right: { _value: 100 },
            bottom: { _value: 100 },
          },
        },
      ])
      // mergeVisible returns localized Photoshop unavailable error
      .mockResolvedValueOnce([
        { _obj: "error", message: "命令“合并可见图层”当前不可用。" },
      ])
      // save JPEG succeeds
      .mockResolvedValueOnce([{}]);

    const capture = await getSelectionCapture(undefined, 1024, 42);
    expect(capture.base64).toMatch(/^data:image\/jpeg;base64,/);
    expect(mocks.targetDocument.flatten).toHaveBeenCalledOnce();
  });
});
