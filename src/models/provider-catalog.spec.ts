import { describe, expect, it } from "vitest";
import { MODELS } from "./index";
import { listSdkGenerationBindings } from "../infrastructure/ai-sdk";
import { findClosestRatio } from "../shared/utils/size";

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
    expect(MODELS).toHaveLength(40);
  });

  it("binds every active generation model to exactly one SDK model", () => {
    const activeIds = new Set(MODELS.map((model) => model.id));
    const migratedIds = new Set(
      listSdkGenerationBindings()
        .map((binding) => binding.legacyModelId)
        .filter((modelId) => activeIds.has(modelId)),
    );
    expect([...migratedIds].filter((id) => id.startsWith("kie-"))).toEqual([
      "kie-gpt-image-2-5",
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
    ).toHaveLength(11);
    expect([...migratedIds].filter((id) => id.startsWith("fal-"))).toHaveLength(
      9,
    );
    expect(migratedIds.size).toBe(40);
    expect(MODELS.every((model) => migratedIds.has(model.id))).toBe(true);
    expect(MODELS.every((model) => !("generate" in model))).toBe(true);
    expect(MODELS.filter((model) => model.providerId === "kie")).toHaveLength(
      10,
    );
    expect(
      MODELS.some((model) =>
        ["kie-gpt-image-1.5", "kie-seedream-4-0", "kie-seedream-4-5"].includes(
          model.id,
        ),
      ),
    ).toBe(false);
    expect(
      MODELS.some((model) =>
        [
          "grsai-gpt-image-15",
          "modelscope-qwen-image-2512",
          "modelscope-qwen-image-edit-2511",
          "modelscope-firered-image-edit-1-1",
          "modelscope-hidream-o1-image",
        ].includes(model.id),
      ),
    ).toBe(false);
  });

  it("uses model ratios for every forced-ratio Edit model", () => {
    const affectedModels = MODELS.filter(
      (model) =>
        model.capabilities?.forceRatioLimit === true &&
        model.capabilities.edit !== false &&
        Boolean(model.supportedRatios?.length),
    );

    expect(
      affectedModels
        .filter((model) => model.capabilities?.useModelRatios !== true)
        .map((model) => model.id),
    ).toEqual([]);

    const seedream = MODELS.find(
      (model) => model.id === "kie-seedream-5-0-pro",
    );
    const snapped = findClosestRatio(
      1,
      8,
      seedream?.supportedRatios || [],
    );
    expect(snapped?.ratioStr).toBe("9:16");

    const payload = seedream?.createPayload({
      ...options,
      width: snapped?.w || 9,
      height: snapped?.h || 16,
    });
    expect(payload?.input).toMatchObject({ aspect_ratio: snapped?.ratioStr });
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

  it("keeps Fal Z-Image Edit references within its one-image total limit", () => {
    const model = MODELS.find((item) => item.id === "fal-z-image-turbo");

    expect(model?.capabilities).toMatchObject({
      edit: true,
      ref_images: false,
      maxRefImages: 0,
      ref_images_generate: true,
      maxRefImagesGenerate: 1,
    });
  });

  it("stages Bailian media and official size parameters for the SDK", () => {
    const model = MODELS.find((item) => item.id === "bailian-qwen-image-3-0");
    const payload = model?.createPayload(options);
    expect(payload).toMatchObject({
      prompt: options.prompt,
      _aspectRatio: "16:9",
      _count: 1,
      _imagesToUpload: [options.selectionImage, options.referenceImages[0]],
    });
  });

  it("stages Volcengine media and official ratio parameters for the SDK", () => {
    const model = MODELS.find(
      (item) => item.id === "volcengine-seedream-5-0-pro",
    );
    const payload = model?.createPayload(options);

    expect(payload).toMatchObject({
      prompt: options.prompt,
      _aspectRatio: "16:9",
      _resolution: "2K",
      _count: 1,
      _imagesToUpload: [options.selectionImage, options.referenceImages[0]],
    });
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
