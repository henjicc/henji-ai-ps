import { KieApi } from "../../providers/kie";
import type { Model } from "../../core/types";

const SUPPORTED_RATIOS = [
  "1:1",
  "3:2",
  "2:3",
  "4:3",
  "3:4",
  "5:4",
  "4:5",
  "16:9",
  "9:16",
  "2:1",
  "1:2",
  "3:1",
  "1:3",
  "21:9",
  "9:21",
];

function findClosestRatio(width: number, height: number): string {
  const currentRatio = width / height;

  const ratioValues = SUPPORTED_RATIOS.map((ratioStr) => {
    const [ratioWidth, ratioHeight] = ratioStr.split(":").map(Number);
    return { ratioStr, ratio: ratioWidth / ratioHeight };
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

  console.log(
    `[KIE-GPT2] Calculated aspect ratio: ${width}x${height} -> ${closest.ratioStr}`,
  );
  return closest.ratioStr;
}

function normalizeResolution(
  resolution: string | undefined,
  aspectRatio: string,
): string {
  const normalized =
    resolution === "1K" || resolution === "4K" ? resolution : "2K";

  if (normalized === "4K" && aspectRatio === "1:1") {
    console.log("[KIE-GPT2] 4K is not supported for 1:1, fallback to 2K");
    return "2K";
  }

  return normalized;
}

const model: Model = {
  id: "kie-gpt-image-2",
  name: "GPT Image 2",
  provider: "KIE",
  providerId: "kie",
  sortFamily: "GPT Image",
  sortVersion: "2",

  capabilities: {
    auto_size: false,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    ref_images: true,
    ref_images_generate: false,
    maxRefImages: 15,
    resolution: true,
    forceRatioLimit: true,
    useModelRatios: true,
    edit: true,
    generate: true,
  },

  supportedRatios: SUPPORTED_RATIOS,
  resolutionOptions: ["1K", "2K", "4K"],

  defaultParams: {
    resolution: "2K",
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
    const normalizedResolution = normalizeResolution(resolution, aspectRatio);
    const payload: Record<string, unknown> = {
      model: isEditMode
        ? "gpt-image-2-image-to-image"
        : "gpt-image-2-text-to-image",
      input: {
        prompt,
        aspect_ratio: aspectRatio,
        resolution: normalizedResolution,
      },
    };

    if (isEditMode) {
      const imagesToUpload: string[] = [];

      if (selectionImage) {
        imagesToUpload.push(selectionImage);
      }

      if (Array.isArray(referenceImages) && referenceImages.length > 0) {
        imagesToUpload.push(...referenceImages.slice(0, 15));
      }

      if (imagesToUpload.length > 0) {
        payload._imagesToUpload = imagesToUpload;
        payload._uploadTargetField = "input_urls";
        (payload.input as Record<string, unknown>).input_urls = [];
      }
    }

    console.log(
      `[KIE-GPT2] Payload created: mode=${isEditMode ? "edit" : "generate"}, ratio=${aspectRatio}, resolution=${normalizedResolution}, images=${(payload._imagesToUpload as unknown[] | undefined)?.length || 0}`,
    );

    return payload;
  },

  generate: async (payload, apiKey, isCancelled) => {
    return await KieApi.sendRequest(payload, apiKey, isCancelled);
  },
};

export default model;
