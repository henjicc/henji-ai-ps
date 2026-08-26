import type { Model } from "../../core/types";
import { KieApi } from "../../providers/kie";
import {
  closestRatio,
  collectInputImages,
  defineModel,
  imageCapabilities,
} from "../shared/provider-model";

const RATIOS = ["1:1", "2:3", "3:2", "16:9", "9:16"];

const model: Model = defineModel({
  id: "kie-grok-imagine-2-0",
  name: "Grok Imagine 2.0",
  provider: "KIE",
  providerId: "kie",
  sortFamily: "Grok Imagine",
  sortVersion: "2.0",
  capabilities: imageCapabilities(5),
  supportedRatios: RATIOS,
  defaultParams: {},
  createPayload: (options) => {
    const images = collectInputImages(options, 5);
    const payload: Record<string, unknown> = {
      model:
        images.length > 0
          ? "grok-imagine-image-2-0/image-edit"
          : "grok-imagine-image-2-0/text-to-image",
      input: {
        prompt: options.prompt,
        aspect_ratio: closestRatio(options.width, options.height, RATIOS),
        output_format: "png",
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
