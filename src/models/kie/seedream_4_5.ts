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

  const ratioValues = SUPPORTED_RATIOS.map((str) => {
    const [w, h] = str.split(":").map(Number);
    return { str, ratio: w / h };
  });

  let closest = ratioValues[0];
  let minDiff = Math.abs(closest.ratio - currentRatio);

  for (const r of ratioValues) {
    const diff = Math.abs(r.ratio - currentRatio);
    if (diff < minDiff) {
      minDiff = diff;
      closest = r;
    }
  }

  return closest.str;
}

const model: Model = {
  id: "kie-seedream-4-5",
  name: "Seedream 4.5",
  provider: "KIE",
  providerId: "kie",
  sortFamily: "seedream",
  sortVersion: "4.5",

  capabilities: {
    auto_size: false,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    ref_images: true,
    maxRefImages: 13,
    maxRefImagesGenerate: 14,
    quality: true,
    forceRatioLimit: true,
    edit: true,
    generate: true,
  },

  supportedRatios: SUPPORTED_RATIOS,

  defaultParams: {
    quality: "basic",
  },

  createPayload: (options) => {
    const {
      prompt,
      width,
      height,
      referenceImages,
      selectionImage,
      isEditMode,
      quality,
    } = options;

    const refImages = referenceImages || [];
    const ratioStr = findClosestRatio(width, height);

    console.log(
      `[Seedream4.5] Mode: ${isEditMode ? "edit" : "generate"}, Ratio: ${ratioStr}, quality: ${quality || "basic"}`,
    );

    const payload: Record<string, unknown> = {
      model: isEditMode ? "seedream/4.5-edit" : "seedream/4.5-text-to-image",
      input: {
        prompt,
        aspect_ratio: ratioStr,
        quality: quality || "basic",
      },
      _uploadTargetField: "image_urls",
    };

    const imagesToUpload = [...refImages];
    if (isEditMode && selectionImage) {
      imagesToUpload.unshift(selectionImage);
    }

    if (imagesToUpload.length > 0) {
      payload._imagesToUpload = imagesToUpload;
      (payload.input as Record<string, unknown>).image_urls = [];
    }

    return payload;
  },

  generate: async (payload, apiKey, isCancelled) => {
    return await KieApi.sendRequest(payload, apiKey, isCancelled);
  },
};

export default model;
