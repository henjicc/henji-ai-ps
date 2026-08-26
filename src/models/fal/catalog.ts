import type { GenerateOptions, Model } from "../../core/types";
import { FalApi } from "../../providers/fal";
import {
  COMMON_RATIOS,
  closestRatio,
  collectInputImages,
  defineModel,
  falImageSize,
  imageCapabilities,
} from "../shared/provider-model";

interface FalModelConfig {
  id: string;
  name: string;
  generateEndpoint: string;
  editEndpoint: string;
  ratios: string[];
  maxImages: number;
  sizeField: "image_size" | "aspect_ratio";
  resolutions?: string[];
  defaultResolution?: string;
  quality?: boolean;
  imageField?: "image_urls" | "image_url";
  omitSizeWithImages?: boolean;
  imagePreprocessor?: "opaque-jpeg-384-2048";
  extra?: (
    options: GenerateOptions,
    hasImages: boolean,
  ) => Record<string, unknown>;
}

function createFalModel(config: FalModelConfig): Model {
  return defineModel({
    id: `fal-${config.id}`,
    name: config.name,
    provider: "Fal",
    providerId: "fal",
    apiModelId: config.generateEndpoint,
    sortFamily: config.name,
    capabilities: imageCapabilities(config.maxImages, {
      resolution: Boolean(config.resolutions?.length),
      quality: config.quality,
    }),
    supportedRatios: config.ratios,
    resolutionOptions: config.resolutions,
    defaultParams: {
      ...(config.defaultResolution
        ? { resolution: config.defaultResolution }
        : {}),
      ...(config.quality ? { quality: "auto" } : {}),
    },
    createPayload: (options) => {
      const ratio = closestRatio(options.width, options.height, config.ratios);
      const images = collectInputImages(options, config.maxImages);
      const payload: Record<string, unknown> = {
        prompt: options.prompt,
        ...(!config.omitSizeWithImages || images.length === 0
          ? {
              [config.sizeField]:
                config.sizeField === "image_size" ? falImageSize(ratio) : ratio,
            }
          : {}),
        ...config.extra?.(options, images.length > 0),
        _endpoint:
          images.length > 0 ? config.editEndpoint : config.generateEndpoint,
      };
      if (config.resolutions?.length) {
        payload.resolution =
          options.resolution ||
          config.defaultResolution ||
          config.resolutions[0];
      }
      if (config.quality) payload.quality = options.quality || "auto";
      if (images.length > 0) {
        payload._imagesToUpload = images;
        payload._uploadTargetField = config.imageField || "image_urls";
        if (config.imagePreprocessor) {
          payload._imagePreprocessor = config.imagePreprocessor;
        }
      }
      return payload;
    },
    generate: async (payload, apiKey, isCancelled) => {
      const endpoint = String(payload._endpoint);
      delete payload._endpoint;
      return FalApi.runQueueModel(endpoint, payload, apiKey, isCancelled);
    },
  });
}

const EXTREME_RATIOS = [...COMMON_RATIOS, "1:4", "4:1", "1:8", "8:1"];

export const falSeedream50Pro = createFalModel({
  id: "seedream-5-0-pro",
  name: "Seedream 5.0 Pro",
  generateEndpoint: "bytedance/seedream/v5/pro/text-to-image",
  editEndpoint: "bytedance/seedream/v5/pro/edit",
  ratios: COMMON_RATIOS,
  maxImages: 10,
  sizeField: "image_size",
});

export const falSeedream50Lite = createFalModel({
  id: "seedream-5-0-lite",
  name: "Seedream 5.0 Lite",
  generateEndpoint: "bytedance/seedream/v5/lite/text-to-image",
  editEndpoint: "bytedance/seedream/v5/lite/edit",
  ratios: COMMON_RATIOS,
  maxImages: 10,
  sizeField: "image_size",
});

export const falQwenImage30 = createFalModel({
  id: "qwen-image-3-0",
  name: "Qwen Image 3.0",
  generateEndpoint: "alibaba/qwen-image-3/text-to-image",
  editEndpoint: "alibaba/qwen-image-3/edit",
  ratios: COMMON_RATIOS,
  maxImages: 3,
  sizeField: "image_size",
  omitSizeWithImages: true,
  imagePreprocessor: "opaque-jpeg-384-2048",
});

export const falZImageTurbo = createFalModel({
  id: "z-image-turbo",
  name: "Z-Image Turbo",
  generateEndpoint: "fal-ai/z-image/turbo",
  editEndpoint: "fal-ai/z-image/turbo/image-to-image",
  ratios: ["1:1", "4:3", "3:4", "16:9", "9:16"],
  maxImages: 1,
  sizeField: "image_size",
  imageField: "image_url",
  extra: (_options, hasImages) => (hasImages ? { strength: 0.75 } : {}),
});

export const falGptImage2 = createFalModel({
  id: "gpt-image-2",
  name: "GPT Image 2",
  generateEndpoint: "openai/gpt-image-2",
  editEndpoint: "openai/gpt-image-2/edit",
  ratios: COMMON_RATIOS,
  maxImages: 16,
  sizeField: "image_size",
  quality: true,
});

export const falNanoBanana2 = createFalModel({
  id: "nano-banana-2",
  name: "Nano Banana 2",
  generateEndpoint: "fal-ai/nano-banana-2",
  editEndpoint: "fal-ai/nano-banana-2/edit",
  ratios: EXTREME_RATIOS,
  maxImages: 14,
  sizeField: "aspect_ratio",
  resolutions: ["0.5K", "1K", "2K", "4K"],
  defaultResolution: "1K",
});

export const falNanoBananaPro = createFalModel({
  id: "nano-banana-pro",
  name: "Nano Banana Pro",
  generateEndpoint: "fal-ai/nano-banana-pro",
  editEndpoint: "fal-ai/nano-banana-pro/edit",
  ratios: COMMON_RATIOS,
  maxImages: 14,
  sizeField: "aspect_ratio",
  resolutions: ["1K", "2K", "4K"],
  defaultResolution: "1K",
});

export const falGrokImagine20 = createFalModel({
  id: "grok-imagine-2-0",
  name: "Grok Imagine 2.0",
  generateEndpoint: "xai/grok-imagine-image/v2.0/text-to-image",
  editEndpoint: "xai/grok-imagine-image/v2.0/edit",
  ratios: [
    "2:1",
    "20:9",
    "19.5:9",
    "16:9",
    "4:3",
    "3:2",
    "1:1",
    "2:3",
    "3:4",
    "9:16",
    "9:19.5",
    "9:20",
    "1:2",
  ],
  maxImages: 3,
  sizeField: "aspect_ratio",
  resolutions: ["1k", "2k"],
  defaultResolution: "1k",
  extra: () => ({ quality: "medium" }),
});

export const FAL_MODELS: Model[] = [
  falSeedream50Pro,
  falSeedream50Lite,
  falQwenImage30,
  falZImageTurbo,
  falGptImage2,
  falNanoBanana2,
  falNanoBananaPro,
  falGrokImagine20,
];
