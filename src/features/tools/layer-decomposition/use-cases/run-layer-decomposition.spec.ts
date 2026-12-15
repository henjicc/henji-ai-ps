import { beforeEach, describe, expect, it, vi } from "vitest";
import { runLayerDecomposition } from "./run-layer-decomposition";

const mocks = vi.hoisted(() => ({
  capture: vi.fn(),
  generate: vi.fn(),
  key: vi.fn(),
  enabled: vi.fn(),
}));
vi.mock("../../../../infrastructure/storage", () => ({
  getApiKey: mocks.key,
  isProviderEnabled: mocks.enabled,
  getProviderConfig: (id: string) => ({ id, name: id, userVisible: true }),
}));
vi.mock("../../../../infrastructure/ai-sdk/generation-client", () => ({
  getDefaultSdkGenerationBridge: () => ({ generateDetailed: mocks.generate }),
}));
vi.mock("../../../../photoshop/queries/document-composite", () => ({
  captureDocumentComposite: mocks.capture,
}));
vi.mock("../../../../photoshop/commands/layer-stack", () => ({
  importLayerStack: vi.fn(),
}));

const snapshot = {
  documentId: 42,
  width: 2048,
  height: 1024,
  inputWidth: 2048,
  inputHeight: 1024,
  image: "data:image/jpeg;base64,/9j/",
};
const options = {
  size: "auto",
  prompt: "",
  isCancelled: () => false,
  onStage: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.enabled.mockReturnValue(true);
  mocks.key.mockResolvedValue("fixture-key");
  mocks.capture.mockResolvedValue(snapshot);
  mocks.generate.mockResolvedValue({
    structuredOutput: { kind: "layer-stack" },
  });
});

describe("layer decomposition provider routing", () => {
  it.each(["kie", "apimart", "volcengine"])(
    "uses %s credentials and sends only the document composite",
    async (provider) => {
      const modelId = `${provider}-seedream-5-0-pro`;
      const result = await runLayerDecomposition({ ...options, modelId });
      expect(mocks.key).toHaveBeenCalledWith(provider);
      expect(mocks.capture).toHaveBeenCalledOnce();
      expect(mocks.generate).toHaveBeenCalledWith(
        expect.objectContaining({
          legacyModelId: modelId,
          payload: {
            _layerDecomposition: true,
            size: "auto",
            prompt: "",
            _imagesToUpload: [snapshot.image],
          },
        }),
      );
      expect(result.source).toEqual({
        documentId: 42,
        width: 2048,
        height: 1024,
        inputWidth: 2048,
        inputHeight: 1024,
      });
    },
  );

  it("does not capture or submit when the selected provider has no credential", async () => {
    mocks.key.mockResolvedValue("");
    await expect(
      runLayerDecomposition({
        ...options,
        modelId: "apimart-seedream-5-0-pro",
      }),
    ).rejects.toThrow("API Key");
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("blocks layer decomposition before capture when the provider is disabled", async () => {
    mocks.enabled.mockReturnValue(false);
    await expect(
      runLayerDecomposition({
        ...options,
        modelId: "apimart-seedream-5-0-pro",
      }),
    ).rejects.toThrow("供应商已关闭");
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("re-checks provider availability after capture before submitting", async () => {
    mocks.capture.mockImplementationOnce(async () => {
      mocks.enabled.mockReturnValue(false);
      return snapshot;
    });
    await expect(
      runLayerDecomposition({
        ...options,
        modelId: "apimart-seedream-5-0-pro",
      }),
    ).rejects.toThrow("供应商已关闭");
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("forwards the pinned target document across an async credential pause", async () => {
    let releaseKey!: (value: string) => void;
    mocks.key.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          releaseKey = resolve;
        }),
    );
    const targetDocument = { documentId: 42, width: 2048, height: 1024 };
    const pending = runLayerDecomposition({
      ...options,
      modelId: "apimart-seedream-5-0-pro",
      targetDocument,
    });
    await Promise.resolve();
    releaseKey("apimart-key");
    await pending;

    expect(mocks.capture).toHaveBeenCalledWith(
      targetDocument,
      options.isCancelled,
    );
  });
});
