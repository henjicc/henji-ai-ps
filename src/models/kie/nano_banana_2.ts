import { KieApi } from "../../providers/kie";
import type { Model } from "../../core/types";

const SUPPORTED_RATIOS = [
  "1:1",
  "1:4",
  "16:9",
  "1:8",
  "21:9",
  "2:3",
  "3:2",
  "3:4",
  "4:1",
  "4:3",
  "4:5",
  "5:4",
  "8:1",
  "9:16",
];

function findClosestRatio(width: number, height: number): string {
  const currentRatio = width / height;

  const ratioValues = SUPPORTED_RATIOS.map((ratioStr) => {
    const [w, h] = ratioStr.split(":").map(Number);
    return { ratioStr, ratio: w / h };
  });

  let closest = ratioValues[0];
  let minDiff = Math.abs(closest.ratio - currentRatio);

  for (const item of ratioValues) {
    const diff = Math.abs(item.ratio - currentRatio);
    if (diff < minDiff) {
      minDiff = diff;
      closest = item;
    }
  }

  return closest.ratioStr;
}

const model: Model = {
  id: "kie-nano-banana-2",
  name: "Nano Banana 2",
  provider: "KIE",
  providerId: "kie",

  capabilities: {
    auto_size: false,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    ref_images: true,
    maxRefImages: 13,
    maxRefImagesGenerate: 14,
    resolution: true,
    google_search: true,
    forceRatioLimit: true,
    edit: true,
    generate: true,
  },

  supportedRatios: SUPPORTED_RATIOS,
  resolutionOptions: ["1K", "2K", "4K"],

  defaultParams: {
    resolution: "2K",
    googleSearch: false,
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
      googleSearch,
    } = options;

    const aspectRatio = findClosestRatio(width, height);
    const refImages = referenceImages || [];

    const payload: Record<string, unknown> = {
      model: "nano-banana-2",
      input: {
        prompt,
        aspect_ratio: aspectRatio,
        resolution: resolution || "2K",
        output_format: "jpg",
        google_search: Boolean(googleSearch),
      },
    };

    const imagesToUpload = [...refImages];
    if (isEditMode && selectionImage) {
      imagesToUpload.unshift(selectionImage);
    }

    if (imagesToUpload.length > 0) {
      payload._imagesToUpload = imagesToUpload.slice(0, 14);
      (payload.input as Record<string, unknown>).image_input = [];
    }

    console.log(
      `[KIE-NanoBanana2] Payload created: mode=${isEditMode ? "edit" : "generate"}, ratio=${aspectRatio}, resolution=${resolution || "2K"}, google_search=${Boolean(googleSearch)}, images=${imagesToUpload.length}`,
    );
    return payload;
  },

  generate: async (payload, apiKey, isCancelled) => {
    return await KieApi.sendRequest(payload, apiKey, isCancelled);
  },
};

export default model;
