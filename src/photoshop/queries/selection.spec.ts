import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const targetDocument = { id: 42, width: 800, height: 600 };
  const otherDocument = { id: 7, width: 400, height: 300 };
  const app = {
    documents: [targetDocument, otherDocument],
    activeDocument: otherDocument,
  };
  return {
    app,
    targetDocument,
    otherDocument,
    batchPlay: vi.fn(),
    executeAsModal: vi.fn(async (callback: () => Promise<void>) => callback()),
  };
});

vi.mock("../host", () => ({
  app: mocks.app,
  action: { batchPlay: mocks.batchPlay },
  core: { executeAsModal: mocks.executeAsModal },
  fs: {},
  formats: {},
  imaging: {},
}));

import { setSelection } from "../commands/selection";
import { getSelectionBounds, readSelectionBounds } from "./selection";

describe("selection document identity", () => {
  beforeEach(() => {
    mocks.app.documents = [mocks.targetDocument, mocks.otherDocument];
    mocks.app.activeDocument = mocks.otherDocument;
    mocks.batchPlay.mockReset();
    mocks.executeAsModal.mockClear();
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
});
