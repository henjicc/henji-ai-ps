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
  const other = {
    id: 99,
    title: "Other.psd",
    width: 1200,
    height: 800,
    duplicate: vi.fn(async () => copy),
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
    file: {},
    cleanup: vi.fn(),
    read: vi.fn(async () => "data:image/png;base64,AAAA"),
    imaging: {} as { getPixels?: ReturnType<typeof vi.fn> },
  };
});
vi.mock("../host", () => ({
  app: mocks.appMock,
  core: { executeAsModal: async (fn: () => Promise<unknown>) => fn() },
  constants: {
    ChangeMode: { RGB: "rgb" },
    BitsPerChannelType: { EIGHT: 8 },
    Intent: { RELATIVECOLORIMETRIC: "relative" },
  },
  imaging: mocks.imaging,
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
    mocks.source.width = 1200;
    mocks.source.height = 800;
    mocks.appMock.documents = [mocks.source, mocks.other];
    mocks.appMock.activeDocument = mocks.source;
    mocks.copy.saveAs.png.mockResolvedValue(undefined);
    mocks.imaging.getPixels = undefined;
  });
  it("captures alpha-preserving compressed PNG via Imaging API without duplicating tabs or writing temp files", async () => {
    const dispose = vi.fn(async () => undefined);
    mocks.source.width = 16;
    mocks.source.height = 12;
    const rgba = new Uint8Array(8 * 6 * 4);
    rgba.fill(200);
    mocks.imaging.getPixels = vi.fn(async () => ({
      imageData: {
        width: 8,
        height: 6,
        components: 4,
        getData: vi.fn(async () => rgba),
        dispose,
      },
      sourceBounds: { left: 4, top: 3, right: 12, bottom: 9 },
      level: 0,
    }));

    const result = await captureUpscaleSource(() => false);
    expect(result.source).toEqual({
      documentId: 42,
      name: "Artwork.psd",
      width: 16,
      height: 12,
    });
    expect(result.image).toMatch(/^data:image\/png;base64,/);
    expect(dispose).toHaveBeenCalledOnce();
    expect(mocks.source.duplicate).not.toHaveBeenCalled();
    expect(mocks.cleanup).not.toHaveBeenCalled();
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

  it("captures the fixed target document even after activeDocument switches to a same-size document", async () => {
    mocks.appMock.activeDocument = mocks.other;

    const result = await captureUpscaleSource(() => false, {
      documentId: 42,
      width: 1200,
      height: 800,
    });

    expect(result.source.documentId).toBe(42);
    expect(mocks.source.duplicate).toHaveBeenCalledOnce();
    expect(mocks.other.duplicate).not.toHaveBeenCalled();
    expect(app.activeDocument).toBe(mocks.other);
  });

  it("aborts safely when the fixed target document closed or changed size", async () => {
    mocks.appMock.documents = [mocks.other];
    mocks.appMock.activeDocument = mocks.other;

    await expect(
      captureUpscaleSource(() => false, {
        documentId: 42,
        width: 1200,
        height: 800,
      }),
    ).rejects.toThrow("upscale_source_changed");
    expect(mocks.other.duplicate).not.toHaveBeenCalled();

    mocks.appMock.documents = [mocks.source, mocks.other];
    mocks.source.width = 600;
    await expect(
      captureUpscaleSource(() => false, {
        documentId: 42,
        width: 1200,
        height: 800,
      }),
    ).rejects.toThrow("upscale_source_changed");
    expect(mocks.source.duplicate).not.toHaveBeenCalled();
  });
});
