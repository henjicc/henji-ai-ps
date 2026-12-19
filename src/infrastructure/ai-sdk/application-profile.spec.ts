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
  "apimart-gpt-image-2.6",
  "apimart-nano-banana-2.1",
  "apimart-nano-banana-3",
  "apimart-seedream-5.5",
  "apimart-seedream-5.0-flash",
  "apimart-kling-image-4.0",
  "apimart-minimax-h3-image",
  "apimart-flux-3-image",
  "apimart-mai-image-2.6",
  "apimart-mai-image-2.7",
  "apimart-wan-2.7-image",
  "apimart-hy-image-3.5-preview",
  "apimart-muse-image",
  "fal-ai-gpt-image-2.6",
  "fal-ai-nano-banana-2.1",
  "fal-ai-nano-banana-3",
  "fal-ai-seedream-5.5",
  "fal-ai-kling-image-4.0",
  "fal-ai-minimax-h3-image",
  "fal-ai-flux-3",
  "fal-ai-flux-3.1",
  "fal-ai-mai-image-2.7",
  "fal-ai-ideogram-4.6",
  "fal-ai-krea-3",
  "fal-ai-recraft-v4.1-flash-v2",
  "fal-ai-unlimited-svg",
  "fal-ai-recraft-vectorize-pro",
  "fal-ai-recraft-v4.1-vector",
  "fal-ai-ideogram-vector",
  "grsai-gpt-image-2.6",
  "grsai-nano-banana-2.1",
  "grsai-nano-banana-3",
  "kie-gpt-image-2.6",
  "kie-nano-banana-2.1",
  "kie-nano-banana-3",
  "kie-seedream-5.5",
  "kie-seedream-5.0-flash",
  "kie-qwen-image-2.1",
  "kie-kling-image-4.0",
  "kie-minimax-h3-image",
  "kie-flux-3-klein",
  "bailian-kling-image-4.0",
  "bailian-qwen-image-2.1",
  "volcengine-seedream-5.5",
  "volcengine-seedream-5.0-flash",
  "Qwen/Qwen-Image-2512",
  "Qwen/Qwen-Image-Edit-2511",
] as const;

const ERASE_IDS = [
  "fal-flux-pro-erase",
  "fal-bria-eraser",
  "fal-finegrain-eraser",
] as const;

describe("Photoshop SDK application profile", () => {
  it("discovers only the 86 selected image generation capabilities", () => {
    expect(PHOTOSHOP_GENERATION_CAPABILITIES.map((item) => item.id)).toEqual(
      GENERATION_IDS,
    );
    for (const item of PHOTOSHOP_GENERATION_CAPABILITIES) {
      expect(item.sourceKind).toBe("generation-model");
      expect(item.profile.outputContentKinds).toContain("image");
      expect(
        item.profile.operations.includes("image-generation") ||
          item.profile.operations.includes("image-edit"),
      ).toBe(true);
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

  it("builds a modular client with only the 96 explicitly imported models", () => {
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

    expect(PHOTOSHOP_SDK_PACKS).toHaveLength(96);
    expect(client.catalog.list().map((model) => model.meta.id)).toEqual([
      ...GENERATION_IDS,
      ...ERASE_IDS,
      "fal-ai-seedvr2-image-upscale",
      "fal-ai-topaz-image-upscale",
      "fal-ai-topaz-transparent-upscale",
      "fal-ai-bria-creative-upscale",
      "fal-ai-ideogram-upscale",
      "fal-ai-bria-upscale-exact",
      "fal-ai-kandinsky-image-sr-2",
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
