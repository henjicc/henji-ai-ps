import type { SdkGenerationBinding } from "./shared";
import { layerDecompositionParams } from "../layer-decomposition-models";
import {
  boundedNumber,
  optionalString,
  positiveInteger,
  requireString,
  uploadedFilePaths,
} from "./shared";

function channelFor(
  model: unknown,
  officialModel: string,
): "official" | "standard" {
  return model === officialModel ? "official" : "standard";
}

export const APIMART_GENERATION_BINDINGS: readonly SdkGenerationBinding[] = [
  {
    legacyModelId: "apimart-seedream-5-0-pro",
    sdkModelId: "apimart-seedream-5.0-pro",
    toSdkParams: (p) =>
      layerDecompositionParams("apimart-seedream-5.0-pro", p) ?? {
        prompt: requireString(p.prompt, "prompt"),
        apimartSeedream50ProMode: "generate",
        apimartSeedream50ProAspectRatio: requireString(p.size, "size"),
        apimartSeedream50ProResolution: requireString(
          p.resolution,
          "resolution",
        ),
        apimartSeedream50ProBackground: "opaque",
        uploadedFilePaths: uploadedFilePaths(p),
      },
  },
  {
    legacyModelId: "apimart-seedream-5-0-lite",
    sdkModelId: "apimart-seedream-5.0-lite",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      apimartSeedream50LiteAspectRatio: requireString(p.size, "size"),
      apimartSeedream50LiteResolution: requireString(
        p.resolution,
        "resolution",
      ),
      apimartSeedream50LiteCount: positiveInteger(p.n),
      uploadedFilePaths: uploadedFilePaths(p),
    }),
  },
  {
    legacyModelId: "apimart-qwen-image-3-0",
    sdkModelId: "apimart-qwen-image-3.0",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      apimartQwenImage30Variant: "standard",
      apimartQwenImage30AspectRatio: requireString(p.size, "size"),
      apimartQwenImage30Resolution: requireString(p.resolution, "resolution"),
      apimartQwenImage30Count: positiveInteger(p.n),
      apimartQwenImage30PromptExtend: false,
      uploadedFilePaths: uploadedFilePaths(p),
    }),
  },
  {
    legacyModelId: "apimart-z-image-turbo",
    sdkModelId: "apimart-z-image-turbo",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      apimartZImageTurboAspectRatio: requireString(p.size, "size"),
      apimartZImageTurboResolution: requireString(p.resolution, "resolution"),
      apimartZImageTurboPromptExtend: false,
    }),
  },
  {
    legacyModelId: "apimart-gpt-image-2",
    sdkModelId: "apimart-gpt-image-2",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      apimartGptImage2Version:
        p.model === "gpt-image-2-official" ? "official" : "ext",
      apimartGptImage2AspectRatio: requireString(p.size, "size"),
      apimartGptImage2Resolution: requireString(
        p.resolution,
        "resolution",
      ).toUpperCase(),
      apimartGptImage2Quality: optionalString(p.quality, "auto"),
      apimartGptImage2Background: "auto",
      apimartGptImage2Count: positiveInteger(p.n),
      uploadedFilePaths: uploadedFilePaths(p),
    }),
  },
  {
    legacyModelId: "apimart-nano-banana-2",
    sdkModelId: "apimart-nano-banana-2",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      apimartNanoBanana2Channel: channelFor(
        p.model,
        "gemini-3.1-flash-image-preview-official",
      ),
      apimartNanoBanana2AspectRatio: requireString(p.size, "size"),
      apimartNanoBanana2Resolution: requireString(p.resolution, "resolution"),
      apimartNanoBanana2GoogleSearch: p.google_search === true,
      apimartNanoBanana2GoogleImageSearch: false,
      uploadedFilePaths: uploadedFilePaths(p),
    }),
  },
  {
    legacyModelId: "apimart-nano-banana-2-lite",
    sdkModelId: "apimart-nano-banana-2-lite",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      apimartNanoBanana2LiteChannel: channelFor(
        p.model,
        "gemini-3.1-flash-lite-image",
      ),
      apimartNanoBanana2LiteAspectRatio: requireString(p.size, "size"),
      apimartNanoBanana2LiteCount: positiveInteger(p.n),
      uploadedFilePaths: uploadedFilePaths(p),
    }),
  },
  {
    legacyModelId: "apimart-nano-banana-pro",
    sdkModelId: "apimart-nano-banana-pro",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      apimartNanoBananaProChannel: channelFor(
        p.model,
        "gemini-3-pro-image-preview-official",
      ),
      apimartNanoBananaProAspectRatio: requireString(p.size, "size"),
      apimartNanoBananaProResolution: requireString(p.resolution, "resolution"),
      uploadedFilePaths: uploadedFilePaths(p),
    }),
  },
  {
    legacyModelId: "apimart-midjourney",
    sdkModelId: "apimart-midjourney",
    toSdkParams(p) {
      const images = uploadedFilePaths(p);
      return {
        prompt: requireString(p.prompt, "prompt"),
        apimartMidjourneyMode:
          p._requestPath === "/v1/midjourney/generations/edits"
            ? "edit"
            : "imagine",
        apimartMidjourneyAspectRatio: requireString(p.size, "size"),
        apimartMidjourneySpeed: optionalString(p.speed, "relax"),
        apimartMidjourneyQuality: optionalString(p.quality, "1"),
        apimartMidjourneyRepeat: Math.min(4, positiveInteger(p.repeat)),
        apimartMidjourneyVersion: optionalString(p.version, "8.2"),
        apimartMidjourneyNiji: p.niji === true,
        apimartMidjourneyStylize: boundedNumber(p.stylize, 100, 0, 1000),
        apimartMidjourneyChaos: boundedNumber(p.chaos, 0, 0, 100),
        apimartMidjourneyWeird: boundedNumber(p.weird, 0, 0, 3000),
        apimartMidjourneyImageWeight: boundedNumber(p.iw, 1, 0, 3),
        apimartMidjourneyTile: p.tile === true,
        apimartMidjourneyRaw: p.raw === true,
        apimartMidjourneyDraft: false,
        apimartMidjourneyHd: p.hd === true,
        apimartMidjourneyStop: 100,
        apimartMidjourneyExtra: "",
        uploadedFilePaths: images,
      };
    },
  },
  {
    legacyModelId: "apimart-grok-imagine-2-0",
    sdkModelId: "apimart-grok-imagine-2.0",
    toSdkParams(p) {
      const official = p.model === "grok-imagine-image-2.0";
      return {
        prompt: requireString(p.prompt, "prompt"),
        apimartGrokImagine20Version: official ? "official" : "ext",
        apimartGrokImagine20AspectRatio: requireString(
          official ? p.aspect_ratio : p.size,
          official ? "aspect_ratio" : "size",
        ),
        apimartGrokImagine20Resolution: optionalString(
          p.resolution,
          "1k",
        ).toUpperCase(),
        apimartGrokImagine20Quality: optionalString(p.quality, "medium"),
        apimartGrokImagine20Count: positiveInteger(p.n),
        uploadedFilePaths: uploadedFilePaths(p),
      };
    },
  },
];
