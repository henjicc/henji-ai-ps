import { GrsaiApi } from "../../providers/grsai";
import type { Model, ModelVariant } from "../../core/types";

const SUPPORTED_RATIOS = ["1:1", "3:2", "2:3"];

const MODEL_VARIANTS: Record<string, ModelVariant> = {
  "gpt-image-1.5": { label: "GPT Image 1.5" },
  "sora-image": { label: "Sora Image" },
};

function findClosestAspectRatio(width: number, height: number): string {
  const currentRatio = width / height;

  const ratioValues: Record<string, number> = {
    "1:1": 1,
    "3:2": 3 / 2,
    "2:3": 2 / 3,
  };

  let closest = "1:1";
  let minDiff = Math.abs(ratioValues["1:1"] - currentRatio);

  for (const [ratioStr, ratioVal] of Object.entries(ratioValues)) {
    const diff = Math.abs(ratioVal - currentRatio);
    if (diff < minDiff) {
      minDiff = diff;
      closest = ratioStr;
    }
  }

  console.log(
    `[Grsai GPT] Calculated aspect ratio: ${width}x${height} -> ${closest}`,
  );
  return closest;
}

const model: Model = {
  id: "grsai-gpt-image-15",
  name: "GPT Image 1.5",
  provider: "Grsai",
  providerId: "grsai",
  sortFamily: "GPT Image",
  sortVersion: "1.5",

  capabilities: {
    auto_size: false,
    multi_image: true,
    maxMultiImage: 2,
    feather: false,
    optimize_prompt: false,
    ref_images: true,
    maxRefImages: 8,
    maxRefImagesGenerate: 8,
    grsai_gpt_version: true,
    forceRatioLimit: true,
    edit: true,
    generate: true,
  },

  supportedRatios: SUPPORTED_RATIOS,

  modelVariants: MODEL_VARIANTS,

  defaultParams: {
    grsaiGptVersion: "gpt-image-1.5",
  },

  createPayload: (options) => {
    const {
      prompt,
      width,
      height,
      referenceImages,
      selectionImage,
      isEditMode,
      quantity,
      grsaiGptVersion,
    } = options;

    const refImages = referenceImages || [];
    const modelName = grsaiGptVersion || "gpt-image-1.5";

    const size = findClosestAspectRatio(width, height);

    const payload: Record<string, unknown> = {
      model: modelName,
      prompt,
      size,
    };

    const variants = Math.min(quantity || 1, 2); // 最大 2
    if (variants > 1) {
      payload.variants = variants;
    }

    const imagesToUpload = [...refImages];
    if (isEditMode && selectionImage) {
      imagesToUpload.unshift(selectionImage);
    }

    if (imagesToUpload.length > 0) {
      payload.urls = imagesToUpload;
    }

    console.log(
      `[Grsai GPT] Payload created: model=${modelName}, size=${size}, variants=${variants}, images=${imagesToUpload.length}`,
    );
    return payload;
  },

  generate: async (payload, apiKey, isCancelled) => {
    return await GrsaiApi.sendCompletionsRequest(payload, apiKey, isCancelled);
  },
};

export default model;
