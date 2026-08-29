import { beforeEach, describe, expect, it, vi } from "vitest";

interface TestDocument {
  id: number;
  name: string;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const mocks = vi.hoisted(() => {
  const originalDocument = { id: 1, name: "Original.psd" };
  const otherDocument = { id: 2, name: "Other.psd" };
  const app = {
    activeDocument: originalDocument as TestDocument | null,
    documents: [originalDocument, otherDocument] as TestDocument[],
  };
  return {
    app,
    originalDocument,
    otherDocument,
    getEntryForPersistentToken: vi.fn(),
    createSessionToken: vi.fn(() => "save-session-token"),
    executeAsModal: vi.fn(async (callback: () => Promise<void>) => callback()),
    batchPlay: vi.fn(async () => []),
  };
});

vi.mock("../photoshop/host", () => ({
  app: mocks.app,
  fs: {
    getEntryForPersistentToken: mocks.getEntryForPersistentToken,
    createSessionToken: mocks.createSessionToken,
  },
  core: { executeAsModal: mocks.executeAsModal },
  action: { batchPlay: mocks.batchPlay },
}));

vi.mock("../i18n", () => ({
  t: (key: string, params?: Record<string, string>) =>
    key === "msg_saved" ? `saved:${params?.path ?? ""}` : key,
}));

import { quickSaveTool } from "./quick-save";

describe("quick save document identity", () => {
  const saveFile = { name: "saved.jpg" };
  const targetEntry = {
    name: "Exports",
    isFolder: true,
    createFile: vi.fn(async () => saveFile),
  };

  beforeEach(() => {
    mocks.app.activeDocument = mocks.originalDocument;
    mocks.app.documents = [mocks.originalDocument, mocks.otherDocument];
    mocks.getEntryForPersistentToken.mockReset();
    mocks.createSessionToken.mockClear();
    mocks.executeAsModal.mockClear();
    mocks.batchPlay.mockClear();
    targetEntry.createFile.mockClear();
  });

  it("saves the document that was active before persistent-token lookup", async () => {
    const entryLookup = deferred<typeof targetEntry>();
    mocks.getEntryForPersistentToken.mockReturnValue(entryLookup.promise);
    mocks.batchPlay.mockImplementationOnce(async () => {
      expect(mocks.app.activeDocument?.id).toBe(mocks.originalDocument.id);
      return [];
    });

    const save = quickSaveTool.execute({
      _actionTarget: { name: "Exports", token: "target-token" },
      naming: "doc_name",
      format: "jpg",
      quality: 10,
    });
    mocks.app.activeDocument = mocks.otherDocument;
    entryLookup.resolve(targetEntry);

    await expect(save).resolves.toMatchObject({ success: true });
    expect(targetEntry.createFile).toHaveBeenCalledWith("Original.jpg", {
      overwrite: true,
    });
    expect(mocks.batchPlay).toHaveBeenCalledOnce();
  });

  it("fails instead of saving another document when the original closes", async () => {
    const entryLookup = deferred<typeof targetEntry>();
    mocks.getEntryForPersistentToken.mockReturnValue(entryLookup.promise);

    const save = quickSaveTool.execute({
      _actionTarget: { name: "Exports", token: "target-token" },
      naming: "doc_name",
      format: "jpg",
      quality: 10,
    });
    mocks.app.documents = [mocks.otherDocument];
    mocks.app.activeDocument = mocks.otherDocument;
    entryLookup.resolve(targetEntry);

    await expect(save).rejects.toThrow("Target document is not open");
    expect(targetEntry.createFile).not.toHaveBeenCalled();
    expect(mocks.batchPlay).not.toHaveBeenCalled();
  });
});
