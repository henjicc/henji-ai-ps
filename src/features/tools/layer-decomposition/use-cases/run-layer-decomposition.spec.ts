import { beforeEach, describe, expect, it, vi } from "vitest";
import { runLayerDecomposition } from "./run-layer-decomposition";

const mocks = vi.hoisted(() => ({
  capture: vi.fn(),
  generate: vi.fn(),
  key: vi.fn(),
}));
vi.mock("../../../../infrastructure/storage", () => ({ getApiKey: mocks.key }));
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
});
