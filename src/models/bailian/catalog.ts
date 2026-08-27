import type { Model } from "../../core/types";
import {
  COMMON_RATIOS,
  closestRatio,
  collectInputImages,
  defineModel,
  imageCapabilities,
} from "../shared/provider-model";

const Z_RATIOS = [...COMMON_RATIOS, "7:9", "9:7", "9:21"];

export const bailianQwenImage30: Model = defineModel({
  id: "bailian-qwen-image-3-0",
  name: "Qwen Image 3.0",
  provider: "百炼",
  providerId: "bailian",
  apiModelId: "qwen-image-3.0",
  sortFamily: "Qwen Image",
  sortVersion: "3.0",
  capabilities: imageCapabilities(3),
  supportedRatios: COMMON_RATIOS,
  defaultParams: {},
  createPayload: (options) => {
    const images = collectInputImages(options, 3);
    const aspectRatio = closestRatio(
      options.width,
      options.height,
      COMMON_RATIOS,
    );
    return {
      prompt: options.prompt,
      _aspectRatio: aspectRatio,
      _count: 1,
      _imagesToUpload: images,
    };
  },
});

export const bailianZImageTurbo: Model = defineModel({
  id: "bailian-z-image-turbo",
  name: "Z-Image Turbo",
  provider: "百炼",
  providerId: "bailian",
  apiModelId: "z-image-turbo",
  sortFamily: "Z-Image",
  sortVersion: "Turbo",
  capabilities: imageCapabilities(0, { edit: false }),
  supportedRatios: Z_RATIOS,
  defaultParams: {},
  createPayload: (options) => ({
    prompt: options.prompt.slice(0, 800),
    _aspectRatio: closestRatio(options.width, options.height, Z_RATIOS),
  }),
});

export const BAILIAN_MODELS: Model[] = [bailianQwenImage30, bailianZImageTurbo];
