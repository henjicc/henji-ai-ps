import { KieApi } from "../../providers/kie";
import type { Model } from "../../core/types";

const SUPPORTED_RATIOS = [
  "1:1",
  "4:3",
  "3:4",
  "16:9",
  "9:16",
  "2:3",
  "3:2",
  "21:9",
];

function findClosestRatio(width: number, height: number): string {
  const currentRatio = width / height;
  let closest = SUPPORTED_RATIOS[0];
  let minDiff = Math.abs(1 - currentRatio);

  for (const ratioStr of SUPPORTED_RATIOS) {
    const [ratioWidth, ratioHeight] = ratioStr.split(":").map(Number);
    const diff = Math.abs(ratioWidth / ratioHeight - currentRatio);
    if (diff < minDiff) {
      minDiff = diff;
      closest = ratioStr;
    }
  }

  return closest;
}

const model: Model = {
  id: "kie-seedream-5-0-pro",
  name: "Seedream 5.0 Pro",
  provider: "KIE",
  providerId: "kie",
  sortFamily: "seedream",
  sortVersion: "5.0-pro",

  capabilities: {
    auto_size: false,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    ref_images: true,
    ref_images_generate: false,
    maxRefImages: 9,
    resolution: true,
    forceRatioLimit: true,
    edit: true,
    generate: true,
  },

  supportedRatios: SUPPORTED_RATIOS,
  resolutionOptions: ["1K", "2K"],

  defaultParams: {
    resolution: "1K",
  },

  createPayload: (options) => {
    const {
      prompt,
      width,
      height,
      referenceImages,
      selectionImage,
      isEditMode,
      resolution,
    } = options;
    const aspectRatio = findClosestRatio(width, height);

    const payload: Record<string, unknown> = {
      model: isEditMode
        ? "seedream/5-pro-image-to-image"
        : "seedream/5-pro-text-to-image",
      input: {
        prompt,
        aspect_ratio: aspectRatio,
        quality: resolution === "2K" ? "high" : "basic",
        output_format: "png",
      },
    };

    if (isEditMode) {
      const imagesToUpload = [
        ...(selectionImage ? [selectionImage] : []),
        ...(referenceImages || []),
      ].slice(0, 10);

      if (imagesToUpload.length > 0) {
        payload._imagesToUpload = imagesToUpload;
        payload._uploadTargetField = "image_urls";
        (payload.input as Record<string, unknown>).image_urls = [];
      }
    }

    return payload;
  },

  generate: async (payload, apiKey, isCancelled) => {
    return await KieApi.sendRequest(payload, apiKey, isCancelled);
  },
};

export default model;
