import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const app = {
    documents: [] as unknown as Array<{ id: number }> & {
      add: ReturnType<typeof vi.fn>;
    },
    activeDocument: null as { id: number } | null,
  };
  return {
    app,
    inspect: vi.fn(),
    place: vi.fn(),
    cleanup: vi.fn(),
  };
});

vi.mock("../host", () => ({
  app: mocks.app,
  core: { executeAsModal: async (fn: () => Promise<unknown>) => fn() },
  constants: {
    NewDocumentMode: { RGB: "RGBColorMode" },
    DocumentFill: { WHITE: "white" },
  },
}));
vi.mock("./artboard", () => ({
  inferExtension: () => "png",
  inspectLocalFileMedia: mocks.inspect,
  findLayerById: (layers: Array<{ id: number }>, id: number) =>
    layers.find((layer) => layer.id === id) ?? null,
}));
vi.mock("./place-file-layer", () => ({
  canPlaceFileDirectly: () => true,
  placeFileAsSmartObjectLayer: mocks.place,
}));
vi.mock("../../infrastructure/filesystem/layer-stack-files", () => ({
  downloadLayerFile: vi.fn(async () => ({})),
  removeImageTempFile: mocks.cleanup,
}));

import { placeImageToNewDocument } from "./new-document";

function makeDocument(id: number, width: number, height: number) {
  return {
    id,
    width,
    height,
    layers: [{ id: 1, delete: vi.fn(async () => undefined) }],
    closeWithoutSaving: vi.fn(async () => undefined),
  };
}

const media = { width: 1600, height: 900, hasAlpha: false, isVector: false };
const options = { url: "https://result.example/a.png", documentName: "Poster" };

describe("placeImageToNewDocument", () => {
  let created: ReturnType<typeof makeDocument>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.app.documents.length = 0;
    mocks.app.activeDocument = null;
    mocks.app.documents.add = vi.fn(
      async (args: { width: number; height: number }) => {
        created = makeDocument(50, args.width, args.height);
        mocks.app.documents.push(created);
        mocks.app.activeDocument = created;
        return created;
      },
    );
    mocks.inspect.mockResolvedValue(media);
    mocks.place.mockResolvedValue({ layer: { id: 9, name: "" } });
  });

  it("creates a result-sized document when none is open", async () => {
    await expect(placeImageToNewDocument(options)).resolves.toEqual({
      documentId: 50,
      layerId: 9,
    });
    expect(mocks.app.documents.add).toHaveBeenCalledWith(
      expect.objectContaining({ width: 1600, height: 900 }),
    );
    expect(created.layers[0].delete).not.toHaveBeenCalled();
    expect(mocks.app.activeDocument?.id).toBe(50);
  });

  it("drops the background for transparent results and keeps focus on unrelated work", async () => {
    const unrelated = makeDocument(3, 100, 100);
    mocks.app.documents.push(unrelated);
    mocks.app.activeDocument = unrelated;
    mocks.inspect.mockResolvedValue({ ...media, hasAlpha: true });

    await placeImageToNewDocument({ ...options, sourceDocumentId: 2 });

    expect(created.layers[0].delete).toHaveBeenCalledOnce();
    expect(mocks.app.activeDocument?.id).toBe(3);
  });

  it("closes the created document and restores focus when placement fails", async () => {
    const source = makeDocument(2, 100, 100);
    mocks.app.documents.push(source);
    mocks.app.activeDocument = source;
    mocks.place.mockRejectedValue(new Error("place failed"));

    await expect(
      placeImageToNewDocument({ ...options, sourceDocumentId: 2 }),
    ).rejects.toThrow("place failed");

    expect(created.closeWithoutSaving).toHaveBeenCalledOnce();
    expect(mocks.app.activeDocument?.id).toBe(2);
    expect(mocks.cleanup).toHaveBeenCalledOnce();
  });

  it("replaces the previous result inside the reused document", async () => {
    const reused = makeDocument(60, 1600, 900);
    mocks.app.documents.push(reused);
    mocks.app.activeDocument = reused;

    await placeImageToNewDocument({
      ...options,
      reuseDocumentId: 60,
      replaceLayerId: 1,
    });

    expect(mocks.app.documents.add).not.toHaveBeenCalled();
    expect(reused.layers[0].delete).toHaveBeenCalledOnce();
  });
});
