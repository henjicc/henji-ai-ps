import { describe, expect, it } from "vitest";

import {
  PHOTOSHOP_ERASE_CAPABILITIES,
  PHOTOSHOP_GENERATION_CAPABILITIES,
  PHOTOSHOP_SDK_PACKS,
  createPhotoshopGenerationClient,
} from "./application-profile";
import { createUxpRuntimeContext } from "./runtime";

const GENERATION_IDS = [
  "grsai-gpt-image-2.5",
  "fal-ai-gpt-image-2.5",
  "apimart-gpt-image-2.5",
  "kie-gpt-image-2.5",
  "kie-z-image",
  "kie-gpt-image-2",
  "kie-grok-imagine-2.0",
  "kie-nano-banana-2-lite",
  "kie-nano-banana-2",
  "kie-nano-banana-pro",
  "kie-qwen-image-3.0",
  "kie-seedream-5.0-lite",
  "kie-seedream-5.0-pro",
  "apimart-seedream-5.0-pro",
  "apimart-seedream-5.0-lite",
  "apimart-qwen-image-3.0",
  "apimart-z-image-turbo",
  "apimart-gpt-image-2",
  "apimart-nano-banana-2",
  "apimart-nano-banana-2-lite",
  "apimart-nano-banana-pro",
  "apimart-midjourney",
  "apimart-grok-imagine-2.0",
  "fal-ai-seedream-5.0-pro",
  "fal-ai-seedream-5.0-lite",
  "fal-ai-qwen-image-3.0",
  "fal-ai-z-image-turbo",
  "fal-ai-gpt-image-2",
  "fal-ai-nano-banana-2",
  "fal-ai-nano-banana-pro",
  "fal-ai-grok-imagine-2.0",
  "grsai-nano-banana-2",
  "grsai-nano-banana-2-lite",
  "grsai-nano-banana-pro",
  "grsai-gpt-image-2",
  "Tongyi-MAI/Z-Image-Turbo",
  "bailian-qwen-image-3.0",
  "bailian-z-image-turbo",
  "volcengine-seedream-5.0-pro",
  "volcengine-seedream-5.0-lite",
] as const;

const ERASE_IDS = [
  "fal-flux-pro-erase",
  "fal-bria-eraser",
  "fal-finegrain-eraser",
] as const;

describe("Photoshop SDK application profile", () => {
  it("discovers only the 40 selected image generation capabilities", () => {
    expect(PHOTOSHOP_GENERATION_CAPABILITIES.map((item) => item.id)).toEqual(
      GENERATION_IDS,
    );
    for (const item of PHOTOSHOP_GENERATION_CAPABILITIES) {
      expect(item.sourceKind).toBe("generation-model");
      expect(item.profile.outputContentKinds).toContain("image");
      expect(item.profile.operations).toEqual(
        expect.arrayContaining(["image-generation"]),
      );
      expect([
        "kie",
        "apimart",
        "fal",
        "grsai",
        "modelscope",
        "bailian",
        "volcengine",
      ]).toContain(item.profile.providerIds[0]);
    }
  });

  it("discovers exactly the three Fal erase tools by capability", () => {
    expect(PHOTOSHOP_ERASE_CAPABILITIES.map((item) => item.id)).toEqual(
      ERASE_IDS,
    );
    for (const item of PHOTOSHOP_ERASE_CAPABILITIES) {
      expect(item.profile.providerIds).toContain("fal");
      expect(item.profile.operations).toContain("image-edit");
      expect(item.profile.features).toContain("erase");
    }
  });

  it("builds a modular client with only the 48 explicitly imported models", () => {
    const client = createPhotoshopGenerationClient(
      createUxpRuntimeContext({
        fetcher: async () => {
          throw new Error("profile fixture must stay offline");
        },
        readGenerationCredential: async () => "fixture-key",
        readEncodedMedia: async () => {
          throw new Error("profile fixture must not read media");
        },
      }),
    );

    expect(PHOTOSHOP_SDK_PACKS).toHaveLength(48);
    expect(client.catalog.list().map((model) => model.meta.id)).toEqual([
      ...GENERATION_IDS,
      ...ERASE_IDS,
      "fal-ai-seedvr2-image-upscale",
      "fal-ai-topaz-image-upscale",
      "fal-ai-topaz-transparent-upscale",
      "fal-ai-bria-creative-upscale",
      "fal-ai-ideogram-upscale",
    ]);
    expect(client.providers.list().sort()).toEqual([
      "apimart",
      "bailian",
      "fal",
      "grsai",
      "kie",
      "modelscope",
      "volcengine",
    ]);
    client.dispose();
  });
});
