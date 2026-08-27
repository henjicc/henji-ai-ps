import type { Model } from "../../core/types";
import {
  closestRatio,
  collectInputImages,
  defineModel,
  imageCapabilities,
} from "../shared/provider-model";

const RATIOS = ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"];

function createSeedreamModel(config: {
  id: string;
  name: string;
  apiModelId: string;
  resolutions: string[];
  defaultResolution: string;
  maxImages: number;
}): Model {
  return defineModel({
    id: `volcengine-${config.id}`,
    name: config.name,
    provider: "火山引擎",
    providerId: "volcengine",
    apiModelId: config.apiModelId,
    sortFamily: "Seedream",
    sortVersion: config.id,
    capabilities: imageCapabilities(config.maxImages, { resolution: true }),
    supportedRatios: RATIOS,
    resolutionOptions: config.resolutions,
    defaultParams: { resolution: config.defaultResolution },
    createPayload: (options) => {
      const ratio = closestRatio(options.width, options.height, RATIOS);
      const resolution = options.resolution || config.defaultResolution;
      const images = collectInputImages(options, config.maxImages);
      return {
        prompt: options.prompt,
        _aspectRatio: ratio,
        _resolution: resolution,
        _count: 1,
        _imagesToUpload: images,
      };
    },
  });
}

export const volcengineSeedream50Pro = createSeedreamModel({
  id: "seedream-5-0-pro",
  name: "Seedream 5.0 Pro",
  apiModelId: "doubao-seedream-5-0-pro-260628",
  resolutions: ["1K", "1.5K", "2K"],
  defaultResolution: "1.5K",
  maxImages: 10,
});

export const volcengineSeedream50Lite = createSeedreamModel({
  id: "seedream-5-0-lite",
  name: "Seedream 5.0 Lite",
  apiModelId: "doubao-seedream-5-0-260128",
  resolutions: ["2K", "3K", "4K"],
  defaultResolution: "2K",
  maxImages: 14,
});

export const VOLCENGINE_MODELS: Model[] = [
  volcengineSeedream50Pro,
  volcengineSeedream50Lite,
];
