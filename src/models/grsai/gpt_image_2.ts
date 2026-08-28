import type { Model, ModelChannel } from "../../core/types";

const ASPECT_RATIOS = [
  { str: "1:1", ratio: 1 },
  { str: "3:2", ratio: 3 / 2 },
  { str: "2:3", ratio: 2 / 3 },
  { str: "16:9", ratio: 16 / 9 },
  { str: "9:16", ratio: 9 / 16 },
  { str: "5:4", ratio: 5 / 4 },
  { str: "4:5", ratio: 4 / 5 },
  { str: "4:3", ratio: 4 / 3 },
  { str: "3:4", ratio: 3 / 4 },
  { str: "21:9", ratio: 21 / 9 },
  { str: "9:21", ratio: 9 / 21 },
  { str: "2:1", ratio: 2 / 1 },
  { str: "1:2", ratio: 1 / 2 },
  { str: "3:1", ratio: 3 },
  { str: "1:3", ratio: 1 / 3 },
];

const CHANNELS: ModelChannel[] = [
  {
    id: "standard",
    labelKey: "option_channel_standard",
    apiModelId: "gpt-image-2",
    capabilities: { resolution: false },
    defaultParams: { resolution: "1K" },
  },
  {
    id: "vip",
    labelKey: "option_channel_vip",
    apiModelId: "gpt-image-2-vip",
    capabilities: { resolution: true },
    defaultParams: { resolution: "1K" },
    resolutionOptions: ["1K", "2K", "4K"],
  },
];

const GPT_IMAGE_2_PIXEL_RATIOS: Record<string, string> = {
  "1:1": "1024x1024",
  "16:9": "1672x941",
  "9:16": "941x1672",
  "4:3": "1443x1090",
  "3:4": "1090x1443",
  "3:2": "1536x1024",
  "2:3": "1024x1536",
  "5:4": "1408x1120",
  "4:5": "1120x1408",
  "21:9": "1920x832",
  "9:21": "832x1920",
  "2:1": "1792x896",
  "1:2": "896x1792",
};

const GPT_IMAGE_2_VIP_PIXEL_RATIOS: Record<string, Record<string, string>> = {
  "1K": {
    "1:1": "1024x1024",
    "16:9": "1280x720",
    "9:16": "720x1280",
    "4:3": "1152x864",
    "3:4": "864x1152",
    "3:2": "1536x1024",
    "2:3": "1024x1536",
    "5:4": "1120x896",
    "4:5": "896x1120",
    "21:9": "1456x624",
    "9:21": "624x1456",
    "3:1": "2048x688",
    "1:3": "688x2048",
    "2:1": "1536x768",
    "1:2": "768x1536",
  },
  "2K": {
    "1:1": "2048x2048",
    "16:9": "2048x1152",
    "9:16": "1152x2048",
    "4:3": "2304x1728",
    "3:4": "1728x2304",
    "3:2": "2048x1360",
    "2:3": "1360x2048",
    "5:4": "2240x1792",
    "4:5": "1792x2240",
    "21:9": "2912x1248",
    "9:21": "1248x2912",
    "3:1": "2048x688",
    "1:3": "688x2048",
    "2:1": "3072x1536",
    "1:2": "1536x3072",
  },
  "4K": {
    "1:1": "2880x2880",
    "16:9": "3840x2160",
    "9:16": "2160x3840",
    "4:3": "3264x2448",
    "3:4": "2448x3264",
    "3:2": "3504x2336",
    "2:3": "2336x3504",
    "5:4": "3200x2560",
    "4:5": "2560x3200",
    "21:9": "3840x1648",
    "9:21": "1648x3840",
    "3:1": "3840x1280",
    "1:3": "1280x3840",
    "2:1": "3840x1920",
    "1:2": "1920x3840",
  },
};

function findClosestAspectRatio(width: number, height: number): string {
  const currentRatio = width / height;
  const candidates = ASPECT_RATIOS;
  let closest = candidates[0];
  let minDiff = Math.abs(closest.ratio - currentRatio);

  for (const aspectRatio of candidates) {
    const diff = Math.abs(aspectRatio.ratio - currentRatio);
    if (diff < minDiff) {
      minDiff = diff;
      closest = aspectRatio;
    }
  }

  console.log(
    `[Grsai GPT2] Calculated aspect ratio: ${width}x${height} -> ${closest.str}`,
  );
  return closest.str;
}

function getAspectRatioValue(
  width: number,
  height: number,
  resolution: string,
  modelName: string,
): string {
  const aspectRatio = findClosestAspectRatio(width, height);

  if (modelName === "gpt-image-2") {
    const supportedAspectRatio = GPT_IMAGE_2_PIXEL_RATIOS[aspectRatio]
      ? aspectRatio
      : ASPECT_RATIOS.filter(
          (candidate) => GPT_IMAGE_2_PIXEL_RATIOS[candidate.str],
        ).reduce((closest, candidate) => {
          const currentRatio = width / height;
          return Math.abs(candidate.ratio - currentRatio) <
            Math.abs(closest.ratio - currentRatio)
            ? candidate
            : closest;
        }).str;
    return GPT_IMAGE_2_PIXEL_RATIOS[supportedAspectRatio];
  }

  const pixelValue = GPT_IMAGE_2_VIP_PIXEL_RATIOS[resolution]?.[aspectRatio];

  if (!pixelValue) {
    throw new Error(
      `Unsupported aspect ratio for ${modelName} ${resolution}: ${aspectRatio}`,
    );
  }

  return pixelValue;
}

const model: Model = {
  id: "grsai-gpt-image-2",
  name: "GPT Image 2",
  provider: "Grsai",
  providerId: "grsai",
  sortFamily: "GPT Image",
  sortVersion: "2",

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

  supportedRatios: ASPECT_RATIOS.map((aspectRatio) => aspectRatio.str),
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

    const selectedChannel =
      CHANNELS.find((item) => item.id === channel) || CHANNELS[0];
    const modelName = selectedChannel.apiModelId || "gpt-image-2";
    const resolutionOptions = selectedChannel.resolutionOptions;
    const requestedResolution = resolution || "1K";
    const normalizedResolution = resolutionOptions?.includes(
      requestedResolution,
    )
      ? requestedResolution
      : "1K";
    const aspectRatio = getAspectRatioValue(
      width,
      height,
      normalizedResolution,
      modelName,
    );
    const imagesToUpload = referenceImages ? [...referenceImages] : [];

    if (isEditMode && selectionImage) {
      imagesToUpload.unshift(selectionImage);
    }

    const payload: Record<string, unknown> = {
      model: modelName,
      prompt,
      aspectRatio,
      _resolution: normalizedResolution,
    };

    if (imagesToUpload.length > 0) {
      payload.images = imagesToUpload;
    }

    console.log(
      `[Grsai GPT2] Payload created: model=${payload.model}, resolution=${normalizedResolution}, aspectRatio=${aspectRatio}, images=${imagesToUpload.length}`,
    );

    return payload;
  },
};

export default model;
