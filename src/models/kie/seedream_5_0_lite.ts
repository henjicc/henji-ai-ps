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
  id: "kie-seedream-5-0-lite",
  name: "Seedream 5.0 Lite",
  provider: "KIE",
  providerId: "kie",
  sortFamily: "seedream",
  sortVersion: "5.0-lite",

  capabilities: {
    auto_size: false,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    ref_images: true,
    ref_images_generate: false,
    maxRefImages: 13,
    maxRefImagesGenerate: 14,
    resolution: true,
    forceRatioLimit: true,
    edit: true,
    generate: true,
  },

  supportedRatios: SUPPORTED_RATIOS,

  resolutionOptions: ["2K", "3K", "4K"],

  defaultParams: { resolution: "2K" },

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
    const refImages = referenceImages || [];

    const payload: Record<string, unknown> = {
      model: isEditMode
        ? "seedream/5-lite-image-to-image"
        : "seedream/5-lite-text-to-image",
      input: {
        prompt,
        aspect_ratio: aspectRatio,
        quality:
          resolution === "4K"
            ? "ultra"
            : resolution === "3K"
              ? "high"
              : "basic",
      },
    };

    if (isEditMode) {
      const imagesToUpload: string[] = [];

      if (selectionImage) {
        imagesToUpload.push(selectionImage);
      }
      if (refImages.length > 0) {
        imagesToUpload.push(...refImages);
      }

      if (imagesToUpload.length > 0) {
        payload._imagesToUpload = imagesToUpload.slice(0, 14);
        payload._uploadTargetField = "image_urls";
        (payload.input as Record<string, unknown>).image_urls = [];
      }
    }

    const imageCount = Array.isArray(payload._imagesToUpload)
      ? payload._imagesToUpload.length
      : 0;
    console.log(
      `[KIE-Seedream5Lite] Payload created: mode=${isEditMode ? "edit" : "generate"}, ratio=${aspectRatio}, resolution=${resolution || "2K"}, images=${imageCount}`,
    );
    return payload;
  },

  generate: async (payload, apiKey, isCancelled) => {
    return await KieApi.sendRequest(payload, apiKey, isCancelled);
  },
};

export default model;
