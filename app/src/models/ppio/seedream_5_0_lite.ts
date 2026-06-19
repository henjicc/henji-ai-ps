import { PpioApi } from "../../providers/ppio";
import { clampToMaxPixels } from "../../shared/utils/size";
import type { Model } from "../../core/types";

// 最大像素限制：10404496 (~3072x3072)
const MAX_PIXELS = 10404496;

const model: Model = {
  id: "seedream-5.0-lite",
  name: "Seedream 5.0 Lite",
  provider: "PPIO",
  sortFamily: "seedream",
  sortVersion: "5.0-lite",
  capabilities: {
    auto_size: true,
    multi_image: true,
    feather: false,
    optimize_prompt: true,
    maxRefImages: 7,
    maxRefImagesGenerate: 8,
    ref_images: true,
  },
  defaultParams: {
    quantity: 1,
  },

  createPayload: (options) => {
    const {
      prompt,
      width,
      height,
      watermark,
      optimizePrompt,
      quantity,
      quantityPrefix,
      referenceImages,
      selectionImage,
      isEditMode,
    } = options;
    const refImages = referenceImages || [];

    let finalPrompt = prompt;
    if (quantity && quantity > 1 && quantityPrefix) {
      finalPrompt = quantityPrefix + prompt;
    }

    const clamped = clampToMaxPixels(width, height, MAX_PIXELS);

    const payload: Record<string, unknown> = {
      prompt: finalPrompt,
      size: `${clamped.width}x${clamped.height}`,
      watermark: watermark ?? false,
    };

    if (quantity && quantity > 1) {
      payload.sequential_image_generation = "auto";
      payload.sequential_image_generation_options = {
        max_images: quantity,
      };
    } else {
      payload.sequential_image_generation = "disabled";
    }

    if (optimizePrompt && optimizePrompt !== "disabled") {
      payload.optimize_prompt_options = {
        mode: optimizePrompt,
      };
    }

    const allImages = [...refImages];
    if (isEditMode && selectionImage) {
      allImages.unshift(selectionImage);
    }
    if (allImages.length > 0) {
      payload.image = allImages;
    }

    return payload;
  },

  generate: async (payload, apiKey) => {
    return await PpioApi.sendRequest(
      payload,
      apiKey,
      "https://api.ppio.com/v3/seedream-5.0-lite",
    );
  },
};

export default model;
