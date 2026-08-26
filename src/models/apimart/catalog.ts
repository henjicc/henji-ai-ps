import type { GenerateOptions, Model } from "../../core/types";
import { ApiMartApi } from "../../providers/apimart";
import {
  COMMON_RATIOS,
  closestRatio,
  collectInputImages,
  defineModel,
  imageCapabilities,
} from "../shared/provider-model";

interface ApiMartModelConfig {
  id: string;
  name: string;
  apiModelId?: string;
  ratios: string[];
  resolutions?: string[];
  defaultResolution?: string;
  maxImages: number;
  edit?: boolean;
  quality?: boolean;
  ratioField?: "size" | "aspect_ratio";
  resolutionCase?: "lower" | "preserve";
  path?: string;
  editPath?: string;
  includeN?: boolean;
  extra?: (
    options: GenerateOptions,
    hasImages: boolean,
  ) => Record<string, unknown>;
}

function createApiMartModel(config: ApiMartModelConfig): Model {
  return defineModel({
    id: `apimart-${config.id}`,
    name: config.name,
    provider: "APIMart",
    providerId: "apimart",
    apiModelId: config.apiModelId,
    sortFamily: config.name,
    capabilities: imageCapabilities(config.maxImages, {
      edit: config.edit,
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
      const images = collectInputImages(options, config.maxImages);
      const ratio = closestRatio(options.width, options.height, config.ratios);
      const payload: Record<string, unknown> = {
        ...(config.apiModelId ? { model: config.apiModelId } : {}),
        prompt: options.prompt,
        [config.ratioField || "size"]: ratio,
        ...(config.includeN === false ? {} : { n: 1 }),
        ...config.extra?.(options, images.length > 0),
      };

      if (config.resolutions?.length) {
        const resolution =
          options.resolution ||
          config.defaultResolution ||
          config.resolutions[0];
        payload.resolution =
          config.resolutionCase === "lower"
            ? resolution.toLowerCase()
            : resolution;
      }
      if (config.quality && images.length === 0)
        payload.quality = options.quality || "auto";
      if (images.length > 0) {
        payload._imagesToUpload = images;
        payload._uploadTargetField = "image_urls";
      }
      payload._requestPath =
        options.isEditMode && config.editPath ? config.editPath : config.path;
      return payload;
    },
    generate: async (payload, apiKey, isCancelled) => {
      const path =
        typeof payload._requestPath === "string"
          ? payload._requestPath
          : "/v1/images/generations";
      delete payload._requestPath;
      return ApiMartApi.sendRequest(payload, apiKey, isCancelled, path);
    },
  });
}

const EXTREME_RATIOS = [...COMMON_RATIOS, "1:4", "4:1", "1:8", "8:1"];
const GPT_RATIOS = [...COMMON_RATIOS, "2:1", "1:2", "3:1", "1:3", "9:21"];

export const apimartSeedream50Pro = createApiMartModel({
  id: "seedream-5-0-pro",
  name: "Seedream 5.0 Pro",
  apiModelId: "seedream-5-0-pro",
  ratios: [...COMMON_RATIOS, "2:1", "1:2"],
  resolutions: ["1K", "1.5K", "2K"],
  defaultResolution: "1.5K",
  maxImages: 10,
});

export const apimartSeedream50Lite = createApiMartModel({
  id: "seedream-5-0-lite",
  name: "Seedream 5.0 Lite",
  apiModelId: "seedream-5-0-lite",
  ratios: [...COMMON_RATIOS, "2:1", "1:2"],
  resolutions: ["2K", "3K", "4K"],
  defaultResolution: "2K",
  maxImages: 14,
});

export const apimartQwenImage30 = createApiMartModel({
  id: "qwen-image-3-0",
  name: "Qwen Image 3.0",
  apiModelId: "qwen-image-3.0",
  ratios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
  resolutions: ["1K", "2K"],
  defaultResolution: "1K",
  maxImages: 3,
});

export const apimartZImageTurbo = createApiMartModel({
  id: "z-image-turbo",
  name: "Z-Image Turbo",
  apiModelId: "z-image-turbo",
  ratios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
  resolutions: ["1K", "2K"],
  defaultResolution: "1K",
  maxImages: 0,
  edit: false,
  includeN: false,
});

export const apimartGptImage2 = createApiMartModel({
  id: "gpt-image-2",
  name: "GPT Image 2",
  apiModelId: "gpt-image-2",
  ratios: GPT_RATIOS,
  resolutions: ["1K", "2K", "4K"],
  defaultResolution: "1K",
  resolutionCase: "lower",
  maxImages: 16,
});

export const apimartNanoBanana2 = createApiMartModel({
  id: "nano-banana-2",
  name: "Nano Banana 2",
  apiModelId: "gemini-3.1-flash-image-preview",
  ratios: EXTREME_RATIOS,
  resolutions: ["0.5K", "1K", "2K", "4K"],
  defaultResolution: "1K",
  maxImages: 14,
});

export const apimartNanoBanana2Lite = createApiMartModel({
  id: "nano-banana-2-lite",
  name: "Nano Banana 2 Lite",
  apiModelId: "gemini-3.1-flash-lite-image-ext",
  ratios: COMMON_RATIOS,
  maxImages: 14,
});

export const apimartNanoBananaPro = createApiMartModel({
  id: "nano-banana-pro",
  name: "Nano Banana Pro",
  apiModelId: "gemini-3-pro-image-preview",
  ratios: COMMON_RATIOS,
  resolutions: ["1K", "2K", "4K"],
  defaultResolution: "1K",
  maxImages: 14,
});

export const apimartMidjourney = createApiMartModel({
  id: "midjourney",
  name: "Midjourney",
  ratios: COMMON_RATIOS,
  maxImages: 8,
  path: "/v1/midjourney/generations",
  editPath: "/v1/midjourney/generations/edits",
  includeN: false,
});

export const apimartGrokImagine20 = createApiMartModel({
  id: "grok-imagine-2-0",
  name: "Grok Imagine 2.0",
  apiModelId: "grok-imagine-image-2.0",
  ratios: [
    "1:1",
    "3:4",
    "4:3",
    "9:16",
    "16:9",
    "2:3",
    "3:2",
    "9:19.5",
    "19.5:9",
    "9:20",
    "20:9",
    "1:2",
    "2:1",
  ],
  ratioField: "aspect_ratio",
  resolutions: ["1K", "2K"],
  defaultResolution: "1K",
  resolutionCase: "lower",
  maxImages: 3,
  extra: (_options, hasImages) => (hasImages ? {} : { quality: "medium" }),
});

export const APIMART_MODELS: Model[] = [
  apimartSeedream50Pro,
  apimartSeedream50Lite,
  apimartQwenImage30,
  apimartZImageTurbo,
  apimartGptImage2,
  apimartNanoBanana2,
  apimartNanoBanana2Lite,
  apimartNanoBananaPro,
  apimartMidjourney,
  apimartGrokImagine20,
];
