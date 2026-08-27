import { describe, expect, it } from "vitest";
import { MODELS } from "./index";
import { listSdkGenerationBindings } from "../infrastructure/ai-sdk";

const options = {
  prompt: "replace the subject",
  width: 1600,
  height: 900,
  isEditMode: true,
  selectionImage: "data:image/png;base64,c2VsZWN0aW9u",
  referenceImages: ["data:image/png;base64,cmVm"],
  resolution: "2K",
  quality: "medium",
};

describe("provider model catalog", () => {
  it("registers every documented provider/model combination", () => {
    const expectedIds = [
      "apimart-seedream-5-0-pro",
      "apimart-seedream-5-0-lite",
      "apimart-qwen-image-3-0",
      "apimart-z-image-turbo",
      "apimart-gpt-image-2",
      "apimart-nano-banana-2",
      "apimart-nano-banana-2-lite",
      "apimart-nano-banana-pro",
      "apimart-midjourney",
      "apimart-grok-imagine-2-0",
      "fal-seedream-5-0-pro",
      "fal-seedream-5-0-lite",
      "fal-qwen-image-3-0",
      "fal-z-image-turbo",
      "fal-gpt-image-2",
      "fal-nano-banana-2",
      "fal-nano-banana-pro",
      "fal-grok-imagine-2-0",
      "bailian-qwen-image-3-0",
      "bailian-z-image-turbo",
      "volcengine-seedream-5-0-pro",
      "volcengine-seedream-5-0-lite",
      "kie-qwen-image-3-0",
      "kie-grok-imagine-2-0",
      "grsai-nano-banana-2-lite",
    ];

    expect(
      expectedIds.every((id) => MODELS.some((model) => model.id === id)),
    ).toBe(true);
    expect(new Set(MODELS.map((model) => model.id)).size).toBe(MODELS.length);
    expect(MODELS).toHaveLength(41);
  });

  it("keeps SDK bindings limited to active generation models", () => {
    const activeIds = new Set(MODELS.map((model) => model.id));
    const migratedIds = new Set(
      listSdkGenerationBindings()
        .map((binding) => binding.legacyModelId)
        .filter((modelId) => activeIds.has(modelId)),
    );
    expect([...migratedIds].filter((id) => id.startsWith("kie-"))).toEqual([
      "kie-z-image-turbo",
      "kie-gpt-image-2",
      "kie-grok-imagine-2-0",
      "kie-nano-banana-2-lite",
      "kie-nano-banana-2",
      "kie-nano-banana-pro",
      "kie-qwen-image-3-0",
      "kie-seedream-5-0-lite",
      "kie-seedream-5-0-pro",
    ]);
    expect(
      [...migratedIds].filter((id) => id.startsWith("apimart-")),
    ).toHaveLength(10);
    expect([...migratedIds].filter((id) => id.startsWith("fal-"))).toHaveLength(
      8,
    );
    expect(migratedIds.size).toBe(27);
    expect(MODELS.filter((model) => !migratedIds.has(model.id))).toHaveLength(
      14,
    );
    expect(
      MODELS.filter((model) => !migratedIds.has(model.id)).every(
        (model) => typeof model.generate === "function",
      ),
    ).toBe(true);
    expect(MODELS.filter((model) => model.providerId === "kie")).toHaveLength(
      9,
    );
    expect(
      MODELS.some((model) =>
        ["kie-gpt-image-1.5", "kie-seedream-4-0", "kie-seedream-4-5"].includes(
          model.id,
        ),
      ),
    ).toBe(false);
  });

  it("stages APIMart edit images for provider upload", () => {
    const model = MODELS.find((item) => item.id === "apimart-gpt-image-2");
    const payload = model?.createPayload(options);

    expect(payload).toMatchObject({
      model: "gpt-image-2",
      size: "16:9",
      resolution: "2k",
      _uploadTargetField: "image_urls",
    });
    expect(payload?._imagesToUpload).toHaveLength(2);
    expect(payload?.quality).toBeUndefined();
  });

  it("selects Fal edit endpoint and preserves model-specific fields", () => {
    const model = MODELS.find((item) => item.id === "fal-z-image-turbo");
    const payload = model?.createPayload(options);

    expect(payload).toMatchObject({
      _endpoint: "fal-ai/z-image/turbo/image-to-image",
      image_size: { width: 1376, height: 768 },
      strength: 0.75,
      _uploadTargetField: "image_url",
    });
  });

  it("builds Bailian multimodal messages with images before text", () => {
    const model = MODELS.find((item) => item.id === "bailian-qwen-image-3-0");
    const payload = model?.createPayload(options);
    const content = payload?.input.messages[0].content;

    expect(content).toEqual([
      { image: options.selectionImage },
      { image: options.referenceImages[0] },
      { text: options.prompt },
    ]);
    expect(payload?.parameters.size).toMatch(/^\d+\*\d+$/);
  });

  it("uses exact Volcengine ratio/resolution mapping and disables watermark", () => {
    const model = MODELS.find(
      (item) => item.id === "volcengine-seedream-5-0-pro",
    );
    const payload = model?.createPayload(options);

    expect(payload).toMatchObject({
      model: "doubao-seedream-5-0-pro-260628",
      size: "2816x1584",
      watermark: false,
      response_format: "url",
    });
    expect(payload?.image).toHaveLength(2);
  });

  it("keeps Grsai Nano Banana 2 Lite free of guessed resolution fields", () => {
    const model = MODELS.find((item) => item.id === "grsai-nano-banana-2-lite");
    const payload = model?.createPayload(options);

    expect(payload).toMatchObject({
      model: "nano-banana-2-lite",
      aspectRatio: "16:9",
    });
    expect(payload?.imageSize).toBeUndefined();
    expect(payload?.images).toHaveLength(2);
  });
});
