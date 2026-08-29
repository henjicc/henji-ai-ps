import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tempFile = {
    write: vi.fn(),
    delete: vi.fn(),
  };
  const oldLayer = {
    id: 7,
    name: "Existing result",
    delete: vi.fn(),
  };
  const newLayer = {
    id: 8,
    name: "",
  };
  const document = {
    id: 42,
    layers: [oldLayer] as Array<typeof oldLayer | typeof newLayer>,
    activeLayers: [newLayer],
  };
  const hostControl = {
    suspendHistory: vi.fn(),
    resumeHistory: vi.fn(),
  };
  return {
    tempFile,
    oldLayer,
    newLayer,
    document,
    hostControl,
    batchPlay: vi.fn(),
    executeAsModal: vi.fn(),
  };
});

vi.mock("../host", () => ({
  app: {
    documents: [mocks.document],
    activeDocument: mocks.document,
  },
  core: { executeAsModal: mocks.executeAsModal },
  action: { batchPlay: mocks.batchPlay },
  fs: {
    getTemporaryFolder: vi.fn(async () => ({
      createFile: vi.fn(async () => mocks.tempFile),
    })),
    createSessionToken: vi.fn(() => "temp-token"),
  },
  formats: { binary: Symbol("binary") },
}));

vi.mock("../../infrastructure/storage", () => ({
  getLayerColor: vi.fn(() => "none"),
}));

vi.mock("../../core/registration", () => ({
  registrationPlacement: {},
}));

vi.mock("../../i18n", () => ({ t: (key: string) => key }));

import { placeImageToSelection, replaceLayerContent } from "./layer";

describe("generated layer placement failure safety", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mocks.tempFile.write.mockReset();
    mocks.tempFile.delete.mockReset().mockResolvedValue(0);
    mocks.oldLayer.delete.mockReset();
    mocks.newLayer.name = "";
    mocks.document.layers = [mocks.oldLayer];
    mocks.document.activeLayers = [mocks.newLayer];
    mocks.batchPlay.mockReset().mockResolvedValue([]);
    mocks.hostControl.suspendHistory.mockReset().mockResolvedValue(99);
    mocks.hostControl.resumeHistory.mockReset().mockResolvedValue(undefined);
    mocks.executeAsModal.mockReset().mockImplementation(async (callback) =>
      callback({ hostControl: mocks.hostControl }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("propagates download failures and still deletes the temporary file", async () => {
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
    expect(mocks.tempFile.delete).toHaveBeenCalledOnce();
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
});
