import type { Model } from "../../core/types";
import {
  COMMON_RATIOS,
  closestRatio,
  collectInputImages,
  defineModel,
  imageCapabilities,
} from "../shared/provider-model";

const model: Model = defineModel({
  id: "grsai-nano-banana-2-lite",
  name: "Nano Banana 2 Lite",
  provider: "Grsai",
  providerId: "grsai",
  sortFamily: "Nano Banana",
  sortVersion: "2-lite",
  capabilities: imageCapabilities(14),
  supportedRatios: COMMON_RATIOS,
  defaultParams: {},
  createPayload: (options) => {
    const images = collectInputImages(options, 14);
    return {
      model: "nano-banana-2-lite",
      prompt: options.prompt,
      aspectRatio: closestRatio(options.width, options.height, COMMON_RATIOS),
      ...(images.length > 0 ? { images } : {}),
    };
  },
});

export default model;
