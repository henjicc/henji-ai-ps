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
import { getSelectionBounds } from "./selection";

describe("selection document identity", () => {
  beforeEach(() => {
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
      return [];
    });

    await setSelection(20, 10, 220, 110, 42);

    expect(mocks.executeAsModal).toHaveBeenCalledOnce();
    expect(mocks.batchPlay).toHaveBeenCalledOnce();
  });
});
