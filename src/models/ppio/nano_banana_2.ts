import { PpioApi } from "../../providers/ppio";
import { findClosestRatio } from "../../shared/utils/size";
import type { Model } from "../../core/types";

const GEN_ENDPOINT =
  "https://api.ppio.com/v3/gemini-3.1-flash-image-text-to-image";
const EDIT_ENDPOINT = "https://api.ppio.com/v3/gemini-3.1-flash-image-edit";

const SUPPORTED_RATIOS = [
  "1:1",
  "1:4",
  "1:8",
  "2:3",
  "3:2",
  "3:4",
  "4:1",
  "4:3",
  "4:5",
  "5:4",
  "8:1",
  "9:16",
  "16:9",
  "21:9",
];

const SIZE_PRESETS = [
  { label: "0.5K", value: 512 },
  { label: "1K", value: 1024 },
  { label: "2K", value: 2048 },
  { label: "4K", value: 4096 },
];

/** Pick the closest size tier label by longest dimension. */
function pickSizePreset(width: number, height: number): string {
  const maxDim = Math.max(width, height);
  let closest = SIZE_PRESETS[0];
  let minDiff = Math.abs(maxDim - closest.value);

  for (const preset of SIZE_PRESETS) {
    const diff = Math.abs(maxDim - preset.value);
    if (diff < minDiff) {
      minDiff = diff;
      closest = preset;
    }
  }

  return closest.label;
}

const model: Model = {
  id: "ppio-nano-banana-2",
  name: "Nano Banana 2",
  provider: "PPIO",

  capabilities: {
    auto_size: true,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    ref_images: true,
    ref_images_generate: false,
    maxRefImages: 13,
    forceRatioLimit: true,
    useModelRatios: true,
    edit: true,
    generate: true,
  },

  supportedRatios: SUPPORTED_RATIOS,

  defaultParams: {},

  createPayload: (options) => {
    const { prompt, width, height, referenceImages, selectionImage, isEditMode } =
      options;

    const ratio = findClosestRatio(width, height, SUPPORTED_RATIOS);
    const aspectRatio = ratio ? ratio.ratioStr : "1:1";
    const size = pickSizePreset(width, height);

    const payload = {
      prompt,
      size,
      aspect_ratio: aspectRatio,
      _endpoint: isEditMode ? EDIT_ENDPOINT : GEN_ENDPOINT,
    } as Record<string, unknown>;

    if (isEditMode) {
      const refImages = referenceImages || [];
      const imagesToUpload = [...refImages];
      if (selectionImage) {
        imagesToUpload.unshift(selectionImage);
      }

      if (imagesToUpload.length > 0) {
        payload.image_base64s = imagesToUpload.slice(0, 14);
      }
    }

    return payload;
  },

  generate: async (payload, apiKey) => {
    const { _endpoint, ...requestPayload } = payload;
    return await PpioApi.sendRequest(
      requestPayload,
      apiKey,
      _endpoint || GEN_ENDPOINT,
    );
  },
};

export default model;
