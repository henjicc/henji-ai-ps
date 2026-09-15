import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => {
  const copy = {
    changeMode: vi.fn(),
    convertProfile: vi.fn(),
    bitsPerChannel: 16,
    saveAs: { png: vi.fn() },
    closeWithoutSaving: vi.fn(),
    flatten: vi.fn(),
    resizeImage: vi.fn(),
  };
  const source = {
    id: 42,
    title: "Artwork.psd",
    width: 1200,
    height: 800,
    duplicate: vi.fn(async () => copy),
  };
  return {
    copy,
    source,
    file: {},
    cleanup: vi.fn(),
    read: vi.fn(async () => "data:image/png;base64,AAAA"),
  };
});
vi.mock("../host", () => ({
  app: { activeDocument: mocks.source, documents: [mocks.source] },
  core: { executeAsModal: async (fn: () => Promise<unknown>) => fn() },
  constants: {
    ChangeMode: { RGB: "rgb" },
    BitsPerChannelType: { EIGHT: 8 },
    Intent: { RELATIVECOLORIMETRIC: "relative" },
  },
}));
vi.mock("../../i18n", () => ({ t: (key: string) => key }));
vi.mock("../../infrastructure/filesystem/layer-stack-files", () => ({
  createImageTempFile: async () => mocks.file,
  readImageDataUrl: mocks.read,
  removeImageTempFile: mocks.cleanup,
}));
import { captureUpscaleSource } from "./upscale-source";
import { app } from "../host";

describe("upscale source capture", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.copy.saveAs.png.mockResolvedValue(undefined);
  });
  it("exports full-size PNG from a merged duplicate without flattening alpha or resizing", async () => {
    const result = await captureUpscaleSource(() => false);
    expect(result.source).toEqual({
      documentId: 42,
      name: "Artwork.psd",
      width: 1200,
      height: 800,
    });
    expect(mocks.source.duplicate).toHaveBeenCalledWith(
      "AI Upscale input",
      true,
    );
    expect(mocks.copy.flatten).not.toHaveBeenCalled();
    expect(mocks.copy.resizeImage).not.toHaveBeenCalled();
    expect(mocks.copy.saveAs.png).toHaveBeenCalledWith(
      mocks.file,
      undefined,
      true,
    );
    expect(mocks.read).toHaveBeenCalledWith(mocks.file, "image/png");
    expect(mocks.cleanup).toHaveBeenCalledWith(mocks.file);
    expect(app.activeDocument).toBe(mocks.source);
  });
  it("closes only the temporary duplicate and cleans up on export failure", async () => {
    mocks.copy.saveAs.png.mockRejectedValueOnce(new Error("export failed"));
    await expect(captureUpscaleSource(() => false)).rejects.toThrow(
      "export failed",
    );
    expect(mocks.copy.closeWithoutSaving).toHaveBeenCalledOnce();
    expect(mocks.cleanup).toHaveBeenCalledOnce();
    expect(app.activeDocument).toBe(mocks.source);
  });
  it("does not capture when cancelled", async () => {
    await expect(captureUpscaleSource(() => true)).rejects.toThrow("Cancelled");
    expect(mocks.source.duplicate).not.toHaveBeenCalled();
    expect(mocks.cleanup).toHaveBeenCalledOnce();
  });
});
