import type { Model } from "../../core/types";
import { VolcengineApi } from "../../providers/volcengine";
import {
  closestRatio,
  collectInputImages,
  defineModel,
  imageCapabilities,
} from "../shared/provider-model";

const RATIOS = ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"];

const PRO_SIZES: Record<string, Record<string, string>> = {
  "1K": {
    "1:1": "1024x1024",
    "4:3": "1152x864",
    "3:4": "864x1152",
    "16:9": "1424x800",
    "9:16": "800x1424",
    "3:2": "1248x832",
    "2:3": "832x1248",
    "21:9": "1568x672",
  },
  "1.5K": {
    "1:1": "1536x1536",
    "4:3": "1792x1344",
    "3:4": "1344x1792",
    "16:9": "2048x1152",
    "9:16": "1152x2048",
    "3:2": "1872x1248",
    "2:3": "1248x1872",
    "21:9": "2352x1008",
  },
  "2K": {
    "1:1": "2048x2048",
    "4:3": "2368x1776",
    "3:4": "1776x2368",
    "16:9": "2816x1584",
    "9:16": "1584x2816",
    "3:2": "2496x1664",
    "2:3": "1664x2496",
    "21:9": "3136x1344",
  },
};

const LITE_SIZES: Record<string, Record<string, string>> = {
  "2K": {
    "1:1": "2048x2048",
    "4:3": "2304x1728",
    "3:4": "1728x2304",
    "16:9": "2848x1600",
    "9:16": "1600x2848",
    "3:2": "2496x1664",
    "2:3": "1664x2496",
    "21:9": "3136x1344",
  },
  "3K": {
    "1:1": "3072x3072",
    "4:3": "3456x2592",
    "3:4": "2592x3456",
    "16:9": "4096x2304",
    "9:16": "2304x4096",
    "3:2": "3744x2496",
    "2:3": "2496x3744",
    "21:9": "4704x2016",
  },
  "4K": {
    "1:1": "4096x4096",
    "4:3": "4704x3520",
    "3:4": "3520x4704",
    "16:9": "5504x3040",
    "9:16": "3040x5504",
    "3:2": "4992x3328",
    "2:3": "3328x4992",
    "21:9": "6240x2656",
  },
};

function createSeedreamModel(config: {
  id: string;
  name: string;
  apiModelId: string;
  resolutions: string[];
  defaultResolution: string;
  sizes: Record<string, Record<string, string>>;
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
        model: config.apiModelId,
        prompt: options.prompt,
        size: config.sizes[resolution]?.[ratio] || resolution,
        response_format: "url",
        watermark: false,
        ...(images.length === 1 ? { image: images[0] } : {}),
        ...(images.length > 1 ? { image: images } : {}),
      };
    },
    generate: (payload, apiKey, isCancelled) =>
      VolcengineApi.sendRequest(payload, apiKey, isCancelled),
  });
}

export const volcengineSeedream50Pro = createSeedreamModel({
  id: "seedream-5-0-pro",
  name: "Seedream 5.0 Pro",
  apiModelId: "doubao-seedream-5-0-pro-260628",
  resolutions: ["1K", "1.5K", "2K"],
  defaultResolution: "1.5K",
  sizes: PRO_SIZES,
  maxImages: 10,
});

export const volcengineSeedream50Lite = createSeedreamModel({
  id: "seedream-5-0-lite",
  name: "Seedream 5.0 Lite",
  apiModelId: "doubao-seedream-5-0-260128",
  resolutions: ["2K", "3K", "4K"],
  defaultResolution: "2K",
  sizes: LITE_SIZES,
  maxImages: 14,
});

export const VOLCENGINE_MODELS: Model[] = [
  volcengineSeedream50Pro,
  volcengineSeedream50Lite,
];
