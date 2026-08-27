import { prepareOpaqueJpegBase64Image } from "../../../shared/utils/image";
import type { GenPayload } from "../../../core/types";
import type { SdkGenerationBinding } from "./shared";
import { optionalString, requireString, uploadedFilePaths } from "./shared";

async function qwenMedia(payload: GenPayload): Promise<string[]> {
  return Promise.all(
    uploadedFilePaths(payload).map((source) =>
      /^https?:\/\//.test(source)
        ? source
        : prepareOpaqueJpegBase64Image(source),
    ),
  );
}

export const FAL_GENERATION_BINDINGS: readonly SdkGenerationBinding[] = [
  {
    legacyModelId: "fal-seedream-5-0-pro",
    sdkModelId: "fal-ai-seedream-5.0-pro",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      falSeedream50ProAspectRatio: requireString(
        p._aspectRatio,
        "_aspectRatio",
      ),
      falSeedream50ProResolution: "1MP",
      falSeedream50ProNumImages: 1,
      uploadedFilePaths: uploadedFilePaths(p),
    }),
  },
  {
    legacyModelId: "fal-seedream-5-0-lite",
    sdkModelId: "fal-ai-seedream-5.0-lite",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      falSeedream50LiteAspectRatio: requireString(
        p._aspectRatio,
        "_aspectRatio",
      ),
      falSeedream50LiteResolution: "1MP",
      falSeedream50LiteNumImages: 1,
      falSeedream50LiteMaxImages: 1,
      uploadedFilePaths: uploadedFilePaths(p),
    }),
  },
  {
    legacyModelId: "fal-qwen-image-3-0",
    sdkModelId: "fal-ai-qwen-image-3.0",
    async toSdkParams(p) {
      return {
        prompt: requireString(p.prompt, "prompt"),
        falQwenImage30AspectRatio: requireString(
          p._aspectRatio,
          "_aspectRatio",
        ),
        falQwenImage30Resolution: "1MP",
        falQwenImage30NumImages: 1,
        falQwenImage30PromptExpansion: false,
        uploadedFilePaths: await qwenMedia(p),
      };
    },
  },
  {
    legacyModelId: "fal-z-image-turbo",
    sdkModelId: "fal-ai-z-image-turbo",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      falZImageTurboAspectRatio: requireString(p._aspectRatio, "_aspectRatio"),
      falZImageTurboImageSize: "1MP",
      falZImageTurboNumImages: 1,
      falZImageTurboNumInferenceSteps: 8,
      falZImageTurboAcceleration: "regular",
      falZImageTurboPromptExpansion: false,
      falZImageTurboStrength: Number(p.strength) || 0.75,
      uploadedFilePaths: uploadedFilePaths(p),
    }),
  },
  {
    legacyModelId: "fal-gpt-image-2",
    sdkModelId: "fal-ai-gpt-image-2",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      falGptImage2AspectRatio: requireString(p._aspectRatio, "_aspectRatio"),
      falGptImage2ImageSize: "1MP",
      falGptImage2Resolution: optionalString(p.quality, "auto"),
      falGptImage2NumImages: 1,
      uploadedFilePaths: uploadedFilePaths(p),
    }),
  },
  {
    legacyModelId: "fal-nano-banana-2",
    sdkModelId: "fal-ai-nano-banana-2",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      falNanoBanana2AspectRatio: requireString(p.aspect_ratio, "aspect_ratio"),
      falNanoBanana2Resolution: requireString(p.resolution, "resolution"),
      falNanoBanana2NumImages: 1,
      falNanoBanana2WebSearch: false,
      falNanoBanana2Thinking: "off",
      uploadedFilePaths: uploadedFilePaths(p),
    }),
  },
  {
    legacyModelId: "fal-nano-banana-pro",
    sdkModelId: "fal-ai-nano-banana-pro",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      falNanoBananaProAspectRatio: requireString(
        p.aspect_ratio,
        "aspect_ratio",
      ),
      falNanoBananaProResolution: requireString(p.resolution, "resolution"),
      falNanoBananaProNumImages: 1,
      falNanoBananaProWebSearch: false,
      uploadedFilePaths: uploadedFilePaths(p),
    }),
  },
  {
    legacyModelId: "fal-grok-imagine-2-0",
    sdkModelId: "fal-ai-grok-imagine-2.0",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      falGrokImagine20AspectRatio: requireString(
        p.aspect_ratio,
        "aspect_ratio",
      ),
      falGrokImagine20Resolution: requireString(
        p.resolution,
        "resolution",
      ).toUpperCase(),
      falGrokImagine20Quality: optionalString(p.quality, "medium"),
      falGrokImagine20NumImages: 1,
      uploadedFilePaths: uploadedFilePaths(p),
    }),
  },
];
