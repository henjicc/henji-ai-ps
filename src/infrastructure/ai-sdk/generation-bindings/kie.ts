import type { SdkGenerationBinding, SdkGenerationParams } from "./shared";
import {
  inputFor,
  promptFor,
  requireBoolean,
  requireObject,
  requireString,
  uploadedFilePaths,
} from "./shared";

export const KIE_GENERATION_BINDINGS: readonly SdkGenerationBinding[] = [
  {
    legacyModelId: "kie-z-image-turbo",
    sdkModelId: "kie-z-image",
    toSdkParams(payload) {
      const input = requireObject(payload.input, "input");
      return {
        prompt: requireString(input.prompt, "input.prompt"),
        kieZImageAspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
      };
    },
  },
  {
    legacyModelId: "kie-gpt-image-2",
    sdkModelId: "kie-gpt-image-2",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieGptImage2AspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        kieGptImage2Resolution: requireString(
          input.resolution,
          "input.resolution",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-grok-imagine-2-0",
    sdkModelId: "kie-grok-imagine-2.0",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieGrokImagine20AspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-nano-banana-2-lite",
    sdkModelId: "kie-nano-banana-2-lite",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieNanoBanana2LiteAspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-nano-banana-2",
    sdkModelId: "kie-nano-banana-2",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieNanoBanana2AspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        kieNanoBanana2Resolution: requireString(
          input.resolution,
          "input.resolution",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-nano-banana-pro",
    sdkModelId: "kie-nano-banana-pro",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieNanoBananaAspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        kieNanoBananaResolution: requireString(
          input.resolution,
          "input.resolution",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-qwen-image-3-0",
    sdkModelId: "kie-qwen-image-3.0",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieQwenImage30Variant: "standard",
        kieQwenImage30AspectRatio: requireString(
          input.image_size,
          "input.image_size",
        ),
        kieQwenImage30Resolution: requireString(
          input.resolution,
          "input.resolution",
        ),
        kieQwenImage30PromptExtend: requireBoolean(
          input.prompt_extend,
          "input.prompt_extend",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-seedream-5-0-lite",
    sdkModelId: "kie-seedream-5.0-lite",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieSeedream50LiteAspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        kieSeedream50LiteResolution: requireString(
          input.quality,
          "input.quality",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-seedream-5-0-pro",
    sdkModelId: "kie-seedream-5.0-pro",
    toSdkParams(payload): SdkGenerationParams {
      const input = inputFor(payload);
      if (payload.model === "seedream/5-pro-layer-decomposition") {
        const images = uploadedFilePaths(payload);
        if (images.length !== 1)
          throw new Error(
            "Layer decomposition requires exactly one document image",
          );
        const size = requireString(input.size, "input.size");
        if (!["auto", "1K", "1.5K", "2K"].includes(size))
          throw new Error("Invalid layer output size");
        if (typeof input.prompt !== "string" || input.prompt.length > 5000)
          throw new Error("Invalid layer decomposition prompt");
        return {
          prompt: input.prompt,
          kieSeedream50ProMode: "layer-decomposition",
          kieSeedream50ProLayerSize: size,
          uploadedFilePaths: images,
        };
      }
      return {
        prompt: promptFor(input),
        kieSeedream50ProMode: "generate",
        kieSeedream50ProAspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        kieSeedream50ProResolution: requireString(
          input.quality,
          "input.quality",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
];
