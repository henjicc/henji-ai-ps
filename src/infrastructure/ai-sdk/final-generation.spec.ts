import { describe, expect, it } from "vitest";

import type { GenerateOptions } from "../../core/types";
import { MODELS } from "../../models";
import { PHOTOSHOP_SDK_PACKS } from "./application-profile";
import { getSdkGenerationBinding } from "./generation-registry";

const SELECTION = "data:image/png;base64,c2VsZWN0aW9u";
const REFERENCE = "data:image/png;base64,cmVmZXJlbmNl";

const BASE_OPTIONS: GenerateOptions = {
  prompt: "fixture prompt",
  width: 1600,
  height: 900,
  isEditMode: true,
  selectionImage: SELECTION,
  referenceImages: [REFERENCE],
  resolution: "2K",
  steps: 12,
  negativePrompt: "blur",
  maxSize: 2048,
};

interface BuilderFixture {
  legacyModelId: string;
  sdkModelId: string;
  route: string;
  options?: Partial<GenerateOptions>;
  expectedBody: unknown;
}

const FIXTURES: readonly BuilderFixture[] = [
  {
    legacyModelId: "grsai-nano-banana-2",
    sdkModelId: "grsai-nano-banana-2",
    route: "/v1/api/generate",
    expectedBody: {
      model: "nano-banana-2",
      prompt: "fixture prompt",
      aspectRatio: "16:9",
      imageSize: "2K",
      images: [SELECTION, REFERENCE],
    },
  },
  {
    legacyModelId: "grsai-nano-banana-2-lite",
    sdkModelId: "grsai-nano-banana-2-lite",
    route: "/v1/api/generate",
    expectedBody: {
      model: "nano-banana-2-lite",
      prompt: "fixture prompt",
      aspectRatio: "16:9",
      images: [SELECTION, REFERENCE],
    },
  },
  {
    legacyModelId: "grsai-nano-banana-pro",
    sdkModelId: "grsai-nano-banana-pro",
    route: "/v1/api/generate",
    expectedBody: {
      model: "nano-banana-pro",
      prompt: "fixture prompt",
      aspectRatio: "16:9",
      imageSize: "2K",
      images: [SELECTION, REFERENCE],
    },
  },
  {
    legacyModelId: "grsai-gpt-image-2",
    sdkModelId: "grsai-gpt-image-2",
    route: "/v1/api/generate",
    options: { channel: "vip", resolution: "2K" },
    expectedBody: {
      model: "gpt-image-2-vip",
      prompt: "fixture prompt",
      aspectRatio: "2048x1152",
      images: [SELECTION, REFERENCE],
    },
  },
  {
    legacyModelId: "modelscope-z-image-turbo",
    sdkModelId: "Tongyi-MAI/Z-Image-Turbo",
    route: "/v1/images/generations",
    expectedBody: {
      model: "Tongyi-MAI/Z-Image-Turbo",
      prompt: "fixture prompt",
      size: "1600x900",
      steps: 12,
      negative_prompt: "blur",
    },
  },
  {
    legacyModelId: "bailian-qwen-image-3-0",
    sdkModelId: "bailian-qwen-image-3.0",
    route: "/api/v1/services/aigc/multimodal-generation/generation",
    expectedBody: {
      model: "qwen-image-3.0",
      input: {
        messages: [
          {
            role: "user",
            content: [
              { image: SELECTION },
              { image: REFERENCE },
              { text: "fixture prompt" },
            ],
          },
        ],
      },
      parameters: {
        prompt_extend: true,
        prompt_extend_mode: "direct",
        enable_thinking: false,
        n: 1,
        size: "1368*768",
        watermark: false,
      },
    },
  },
  {
    legacyModelId: "bailian-z-image-turbo",
    sdkModelId: "bailian-z-image-turbo",
    route: "/api/v1/services/aigc/multimodal-generation/generation",
    expectedBody: {
      model: "z-image-turbo",
      input: {
        messages: [
          {
            role: "user",
            content: [{ text: "fixture prompt" }],
          },
        ],
      },
      parameters: {
        size: "1368*768",
        prompt_extend: false,
        watermark: false,
      },
    },
  },
  {
    legacyModelId: "volcengine-seedream-5-0-pro",
    sdkModelId: "volcengine-seedream-5.0-pro",
    route: "/api/v3/images/generations",
    expectedBody: {
      model: "doubao-seedream-5-0-pro-260628",
      prompt: "fixture prompt",
      size: "2736x1536",
      background: "opaque",
      response_format: "url",
      watermark: false,
      image: [SELECTION, REFERENCE],
    },
  },
  {
    legacyModelId: "volcengine-seedream-5-0-lite",
    sdkModelId: "volcengine-seedream-5.0-lite",
    route: "/api/v3/images/generations",
    expectedBody: {
      model: "doubao-seedream-5-0-260128",
      prompt: "fixture prompt",
      size: "2848x1600",
      sequential_image_generation: "disabled",
      stream: false,
      response_format: "url",
      watermark: false,
      image: [SELECTION, REFERENCE],
    },
  },
];

function findSdkModel(sdkModelId: string) {
  const model = PHOTOSHOP_SDK_PACKS.flatMap((pack) => pack.models).find(
    (candidate) => candidate.meta.id === sdkModelId,
  );
  if (!model) throw new Error(`Missing SDK model fixture: ${sdkModelId}`);
  return model;
}

describe("final provider SDK request builders", () => {
  it.each(FIXTURES)(
    "$legacyModelId selects $sdkModelId and builds the official body",
    async (fixture) => {
      const model = MODELS.find(
        (candidate) => candidate.id === fixture.legacyModelId,
      );
      const binding = getSdkGenerationBinding(fixture.legacyModelId);
      expect(model).toBeDefined();
      expect(binding?.sdkModelId).toBe(fixture.sdkModelId);
      expect("generate" in model!).toBe(false);

      const payload = model!.createPayload({
        ...BASE_OPTIONS,
        ...fixture.options,
      });
      const sdkModel = findSdkModel(fixture.sdkModelId);
      expect(sdkModel.endpoints).toBe(fixture.route);
      const builder = sdkModel.request?.builder;
      if (!builder)
        throw new Error(`Missing SDK builder: ${fixture.sdkModelId}`);
      expect(builder(await binding!.toSdkParams(payload))).toEqual(
        fixture.expectedBody,
      );
    },
  );

  it("does not expose or send the unsupported ModelScope guidance field", async () => {
    const model = MODELS.find(
      (candidate) => candidate.id === "modelscope-z-image-turbo",
    );
    const binding = getSdkGenerationBinding("modelscope-z-image-turbo");
    const payload = model!.createPayload({
      ...BASE_OPTIONS,
      guidance: 9,
    } as GenerateOptions);
    const sdkModel = findSdkModel(binding!.sdkModelId);
    const builder = sdkModel.request?.builder;
    if (!builder)
      throw new Error(`Missing SDK builder: ${binding!.sdkModelId}`);
    const body = builder(await binding!.toSdkParams(payload));

    expect(model?.capabilities).not.toHaveProperty("guidance");
    expect(payload).not.toHaveProperty("guidance");
    expect(body).not.toHaveProperty("guidance");
  });

  it("uses the channel-fixed resolution for Grsai routes without a selector", async () => {
    const cases = [
      {
        legacyModelId: "grsai-nano-banana-2",
        channel: "cl-2k",
        expectedModel: "nano-banana-2-2k-cl",
        expectedResolution: "2K",
      },
      {
        legacyModelId: "grsai-nano-banana-pro",
        channel: "4k-vip",
        expectedModel: "nano-banana-pro-4k-vip",
        expectedResolution: "4K",
      },
    ];

    for (const fixture of cases) {
      const model = MODELS.find(
        (candidate) => candidate.id === fixture.legacyModelId,
      );
      const binding = getSdkGenerationBinding(fixture.legacyModelId);
      const payload = model!.createPayload({
        ...BASE_OPTIONS,
        channel: fixture.channel,
        resolution: "1K",
      });
      const sdkModel = findSdkModel(binding!.sdkModelId);
      const builder = sdkModel.request?.builder;
      if (!builder)
        throw new Error(`Missing SDK builder: ${binding!.sdkModelId}`);
      const body = builder(await binding!.toSdkParams(payload));

      expect(body).toMatchObject({
        model: fixture.expectedModel,
        imageSize: fixture.expectedResolution,
      });
    }
  });
});
