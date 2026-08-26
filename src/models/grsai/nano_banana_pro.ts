import { GrsaiApi } from "../../providers/grsai";
import type { Model, ModelVariant } from "../../core/types";

const ASPECT_RATIOS = [
  { str: "1:1", ratio: 1 },
  { str: "2:3", ratio: 2 / 3 },
  { str: "3:2", ratio: 3 / 2 },
  { str: "3:4", ratio: 3 / 4 },
  { str: "4:3", ratio: 4 / 3 },
  { str: "4:5", ratio: 4 / 5 },
  { str: "5:4", ratio: 5 / 4 },
  { str: "9:16", ratio: 9 / 16 },
  { str: "16:9", ratio: 16 / 9 },
  { str: "21:9", ratio: 21 / 9 },
];

const MODEL_VARIANTS: Record<string, ModelVariant> = {
  "nano-banana-pro": {
    resolutions: ["1K", "2K", "4K"],
    default: "2K",
    label: "标准",
  },
  "nano-banana-pro-vt": {
    resolutions: ["1K", "2K", "4K"],
    default: "2K",
    label: "VT（备用线路）",
  },
  "nano-banana-pro-cl": {
    resolutions: null,
    label: "CL · 1K",
  },
  "nano-banana-pro-vip": {
    resolutions: ["1K", "2K"],
    default: "2K",
    label: "VIP",
  },
  "nano-banana-pro-4k-vip": {
    resolutions: null,
    label: "VIP · 4K",
  },
};

function findClosestAspectRatio(width: number, height: number): string {
  const currentRatio = width / height;

  let closest = ASPECT_RATIOS[0];
  let minDiff = Math.abs(closest.ratio - currentRatio);

  for (const ar of ASPECT_RATIOS) {
    const diff = Math.abs(ar.ratio - currentRatio);
    if (diff < minDiff) {
      minDiff = diff;
      closest = ar;
    }
  }

  console.log(
    `[Grsai] Calculated aspect ratio: ${width}x${height} -> ${closest.str}`,
  );
  return closest.str;
}

const model: Model = {
  id: "grsai-nano-banana-pro",
  name: "Nano Banana Pro",
  provider: "Grsai",
  providerId: "grsai",

  capabilities: {
    auto_size: false,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    ref_images: true,
    maxRefImages: 7,
    maxRefImagesGenerate: 8,
    grsai_model_selector: true,
    grsai_resolution: true,
    forceRatioLimit: true,
    edit: true,
    generate: true,
  },

  supportedRatios: [
    "1:1",
    "2:3",
    "3:2",
    "3:4",
    "4:3",
    "4:5",
    "5:4",
    "9:16",
    "16:9",
    "21:9",
  ],

  modelVariants: MODEL_VARIANTS,

  defaultParams: {
    grsaiModel: "nano-banana-pro",
    grsaiResolution: "2K",
  },

  createPayload: (options) => {
    const {
      prompt,
      width,
      height,
      referenceImages,
      selectionImage,
      isEditMode,
      grsaiModel,
      grsaiResolution,
    } = options;

    const refImages = referenceImages || [];
    const modelName =
      grsaiModel && MODEL_VARIANTS[grsaiModel] ? grsaiModel : "nano-banana-pro";
    const variant = MODEL_VARIANTS[modelName];

    const aspectRatio = findClosestAspectRatio(width, height);

    const payload: Record<string, unknown> = {
      model: modelName,
      prompt,
      aspectRatio,
    };

    if (variant && variant.resolutions) {
      const requestedResolution = grsaiResolution || variant.default || "2K";
      payload.imageSize = variant.resolutions.includes(requestedResolution)
        ? requestedResolution
        : variant.default || variant.resolutions[0];
      console.log(`[Grsai] Using resolution: ${payload.imageSize}`);
    } else {
      console.log(
        `[Grsai] Model ${modelName} does not support resolution selection`,
      );
    }

    const imagesToUpload = [...refImages];
    if (isEditMode && selectionImage) {
      imagesToUpload.unshift(selectionImage);
    }

    if (imagesToUpload.length > 0) {
      payload.images = imagesToUpload;
    }

    console.log(
      `[Grsai] Payload created: model=${modelName}, ratio=${aspectRatio}, images=${imagesToUpload.length}`,
    );
    return payload;
  },

  generate: async (payload, apiKey, isCancelled) => {
    return await GrsaiApi.sendGenerateRequest(payload, apiKey, isCancelled);
  },
};

export default model;
