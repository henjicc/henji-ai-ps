import { KieApi } from "../../providers/kie";
import type { Model } from "../../core/types";

const ASPECT_RATIOS = [
  { str: "1:1", ratio: 1 },
  { str: "2:3", ratio: 2 / 3 },
  { str: "3:2", ratio: 3 / 2 },
];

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
    `[GPT1.5] Calculated aspect ratio: ${width}x${height} -> ${closest.str}`,
  );
  return closest.str;
}

const model: Model = {
  id: "kie-gpt-image-1.5",
  name: "GPT Image 1.5",
  provider: "KIE",
  providerId: "kie",
  sortFamily: "GPT Image",
  sortVersion: "1.5",

  capabilities: {
    auto_size: false,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    quality_ui: true,
    quality: true,
    ref_images: true,
    ref_images_generate: false,
    maxRefImages: 15,
    forceRatioLimit: true,
    edit: true,
    generate: true,
  },

  supportedRatios: ["1:1", "2:3", "3:2"],

  defaultParams: {
    quality: "medium",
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
    const aspectRatio = findClosestAspectRatio(width, height);

    // Map UI quality ('basic'/'high') to API quality ('medium'/'high')
    let apiQuality = "medium";
    if (quality === "high") {
      apiQuality = "high";
    }

    const payload: Record<string, unknown> = {
      model: isEditMode
        ? "gpt-image/1.5-image-to-image"
        : "gpt-image/1.5-text-to-image",
      input: {
        prompt,
        aspect_ratio: aspectRatio,
        quality: apiQuality,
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
        payload._imagesToUpload = imagesToUpload;
        payload._uploadTargetField = "input_urls";
        (payload.input as Record<string, unknown>).input_urls = [];
      }
    }

    console.log(
      `[GPT1.5] Payload: mode=${isEditMode ? "edit" : "generate"}, quality=${apiQuality}, ratio=${aspectRatio}`,
    );
    return payload;
  },

  generate: async (payload, apiKey, isCancelled) => {
    return await KieApi.sendRequest(payload, apiKey, isCancelled);
  },
};

export default model;
