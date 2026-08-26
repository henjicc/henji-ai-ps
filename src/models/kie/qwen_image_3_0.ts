import type { Model } from "../../core/types";
import { KieApi } from "../../providers/kie";
import {
  closestRatio,
  collectInputImages,
  defineModel,
  imageCapabilities,
} from "../shared/provider-model";

const RATIOS = ["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"];

const model: Model = defineModel({
  id: "kie-qwen-image-3-0",
  name: "Qwen Image 3.0",
  provider: "KIE",
  providerId: "kie",
  sortFamily: "Qwen Image",
  sortVersion: "3.0",
  capabilities: imageCapabilities(3, { resolution: true }),
  supportedRatios: RATIOS,
  resolutionOptions: ["1K", "2K"],
  defaultParams: { resolution: "1K" },
  createPayload: (options) => {
    const images = collectInputImages(options, 3);
    const payload: Record<string, unknown> = {
      model: images.length > 0 ? "qwen3/image-to-image" : "qwen3/text-to-image",
      input: {
        prompt: options.prompt,
        image_size: closestRatio(options.width, options.height, RATIOS),
        resolution: options.resolution || "1K",
        output_format: "png",
        prompt_extend: true,
      },
    };
    if (images.length > 0) {
      payload._imagesToUpload = images;
      payload._uploadTargetField = "image_urls";
    }
    return payload;
  },
  generate: (payload, apiKey, isCancelled) =>
    KieApi.sendRequest(payload, apiKey, isCancelled),
});

export default model;
