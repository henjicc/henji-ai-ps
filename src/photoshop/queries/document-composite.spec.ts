import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => {
  const copy = {
    flatten: vi.fn(),
    changeMode: vi.fn(),
    convertProfile: vi.fn(),
    resizeImage: vi.fn(),
    closeWithoutSaving: vi.fn(),
    bitsPerChannel: 16,
  };
  const source = {
    id: 42,
    width: 2000,
    height: 1000,
    duplicate: vi.fn(async () => copy),
    activeLayers: [{ id: 9 }],
    selection: { bounds: { left: 10, top: 10, right: 30, bottom: 30 } },
  };
  const other = {
    id: 99,
    width: 2000,
    height: 1000,
    duplicate: vi.fn(async () => copy),
    activeLayers: [{ id: 9 }],
    selection: { bounds: null },
  };
  const appMock = {
    activeDocument: source as typeof source | typeof other | null,
    documents: [source, other] as Array<typeof source | typeof other>,
  };
  return {
    copy,
    source,
    other,
    appMock,
    batchPlay: vi.fn(),
    cleanup: vi.fn(),
    read: vi.fn(async () => "data:image/jpeg;base64,/9j/"),
  };
});
vi.mock("../host", () => ({
  app: mocks.appMock,
  core: { executeAsModal: async (fn: () => Promise<unknown>) => fn() },
  constants: {
    ChangeMode: { RGB: "RGB" },
    BitsPerChannelType: { EIGHT: 8 },
    Intent: { RELATIVECOLORIMETRIC: "relativeColorimetric" },
  },
  action: { batchPlay: mocks.batchPlay },
  fs: { createSessionToken: () => "file-token" },
}));
vi.mock("../../infrastructure/filesystem/layer-stack-files", () => ({
  createImageTempFile: async () => ({}),
  readImageDataUrl: mocks.read,
  removeImageTempFile: mocks.cleanup,
}));
import { captureDocumentComposite } from "./document-composite";

describe("document composite capture", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.batchPlay.mockResolvedValue([{}]);
    mocks.source.width = 2000;
    mocks.source.height = 1000;
    mocks.appMock.documents = [mocks.source, mocks.other];
    mocks.appMock.activeDocument = mocks.source;
  });
  it("captures a merged duplicate of the complete document regardless of selected layer or selection", async () => {
    expect(await captureDocumentComposite()).toMatchObject({
      documentId: 42,
      width: 2000,
      height: 1000,
      inputWidth: 2000,
      inputHeight: 1000,
    });
    expect(mocks.source.duplicate).toHaveBeenCalledWith(
      "Seedream composite",
      true,
    );
    expect(mocks.copy.resizeImage).not.toHaveBeenCalled();
    expect(mocks.copy.closeWithoutSaving).toHaveBeenCalledOnce();
    expect(mocks.cleanup).toHaveBeenCalledOnce();
  });
  it("closes the duplicate and removes temporary media when saving fails", async () => {
    mocks.batchPlay.mockRejectedValueOnce(new Error("save failed"));
    await expect(captureDocumentComposite()).rejects.toThrow("save failed");
    expect(mocks.copy.closeWithoutSaving).toHaveBeenCalledOnce();
    expect(mocks.cleanup).toHaveBeenCalledOnce();
    expect(mocks.read).not.toHaveBeenCalled();
  });
  it("downscales large documents while retaining original placement dimensions", async () => {
    mocks.source.width = 12000;
    mocks.source.height = 6000;
    const result = await captureDocumentComposite();
    expect(result.width).toBe(12000);
    expect(result.inputWidth * result.inputHeight).toBeLessThanOrEqual(
      36000000,
    );
    expect(mocks.copy.resizeImage).toHaveBeenCalledWith(
      result.inputWidth,
      result.inputHeight,
    );
  });

  it("captures the fixed target document when activeDocument switches to a same-size document", async () => {
    mocks.appMock.activeDocument = mocks.other;

    const result = await captureDocumentComposite({
      documentId: 42,
      width: 2000,
      height: 1000,
    });

    expect(result.documentId).toBe(42);
    expect(mocks.source.duplicate).toHaveBeenCalledOnce();
    expect(mocks.other.duplicate).not.toHaveBeenCalled();
  });

  it("aborts safely when target document closed or resized", async () => {
    mocks.appMock.documents = [mocks.other];
    mocks.appMock.activeDocument = mocks.other;

    await expect(
      captureDocumentComposite({ documentId: 42, width: 2000, height: 1000 }),
    ).rejects.toThrow("原文档已关闭");
    expect(mocks.other.duplicate).not.toHaveBeenCalled();

    mocks.appMock.documents = [mocks.source, mocks.other];
    mocks.source.width = 1000;
    await expect(
      captureDocumentComposite({ documentId: 42, width: 2000, height: 1000 }),
    ).rejects.toThrow("文档尺寸已改变");
    expect(mocks.source.duplicate).not.toHaveBeenCalled();
  });
});
