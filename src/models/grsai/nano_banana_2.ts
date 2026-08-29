import type { Model, ModelChannel } from "../../core/types";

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
  { str: "1:4", ratio: 1 / 4 },
  { str: "4:1", ratio: 4 },
  { str: "1:8", ratio: 1 / 8 },
  { str: "8:1", ratio: 8 },
];

const CHANNELS: ModelChannel[] = [
  {
    id: "standard",
    labelKey: "option_channel_standard",
    apiModelId: "nano-banana-2",
    capabilities: { resolution: true },
    defaultParams: { resolution: "1K" },
    resolutionOptions: ["1K", "2K", "4K"],
  },
  {
    id: "cl-1k",
    labelKey: "option_channel_cl_1k",
    apiModelId: "nano-banana-2-cl",
    capabilities: { resolution: false },
  },
  {
    id: "cl-2k",
    labelKey: "option_channel_cl_2k",
    apiModelId: "nano-banana-2-2k-cl",
    capabilities: { resolution: false },
  },
  {
    id: "cl-4k",
    labelKey: "option_channel_cl_4k",
    apiModelId: "nano-banana-2-4k-cl",
    capabilities: { resolution: false },
  },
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
    `[Grsai] Calculated aspect ratio: ${width}x${height} -> ${closest.str}`,
  );
  return closest.str;
}

const model: Model = {
  id: "grsai-nano-banana-2",
  name: "Nano Banana 2",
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
    resolution: true,
    forceRatioLimit: true,
    useModelRatios: true,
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
    "1:4",
    "4:1",
    "1:8",
    "8:1",
  ],

  resolutionOptions: ["1K", "2K", "4K"],
  channels: CHANNELS,
  defaultChannel: "standard",

  defaultParams: {
    channel: "standard",
    resolution: "1K",
  },

  createPayload: (options) => {
    const {
      prompt,
      width,
      height,
      referenceImages,
      selectionImage,
      isEditMode,
      channel,
      resolution,
    } = options;

    const refImages = referenceImages || [];
    const selectedChannel =
      CHANNELS.find((item) => item.id === channel) || CHANNELS[0];
    const modelName = selectedChannel.apiModelId || "nano-banana-2";

    const aspectRatio = findClosestAspectRatio(width, height);

    const payload: Record<string, unknown> = {
      model: modelName,
      prompt,
      aspectRatio,
    };

    if (selectedChannel.resolutionOptions) {
      const requestedResolution = resolution || "1K";
      payload.imageSize = selectedChannel.resolutionOptions.includes(
        requestedResolution,
      )
        ? requestedResolution
        : "1K";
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
};

export default model;
