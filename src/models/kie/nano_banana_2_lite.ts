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
  id: "kie-nano-banana-2-lite",
  name: "Nano Banana 2 Lite",
  provider: "KIE",
  providerId: "kie",

  capabilities: {
    auto_size: false,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    ref_images: true,
    ref_images_generate: true,
    maxRefImages: 9,
    maxRefImagesGenerate: 10,
    forceRatioLimit: true,
    edit: true,
    generate: true,
  },

  supportedRatios: SUPPORTED_RATIOS,

  createPayload: (options) => {
    const {
      prompt,
      width,
      height,
      referenceImages,
      selectionImage,
      isEditMode,
    } = options;
    const imagesToUpload = [
      ...(isEditMode && selectionImage ? [selectionImage] : []),
      ...(referenceImages || []),
    ].slice(0, 10);

    const payload: Record<string, unknown> = {
      model: "nano-banana-2-lite",
      input: {
        prompt,
        aspect_ratio: findClosestRatio(width, height),
      },
    };

    if (imagesToUpload.length > 0) {
      payload._imagesToUpload = imagesToUpload;
      payload._uploadTargetField = "image_urls";
      (payload.input as Record<string, unknown>).image_urls = [];
    }

    return payload;
  },

  generate: async (payload, apiKey, isCancelled) => {
    return await KieApi.sendRequest(payload, apiKey, isCancelled);
  },
};

export default model;
