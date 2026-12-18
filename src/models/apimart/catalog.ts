import type {
  GenerateOptions,
  Model,
  ModelCapabilities,
  ModelChannel,
} from "../../core/types";
import {
  COMMON_RATIOS,
  closestRatio,
  collectInputImages,
  defineModel,
  imageCapabilities,
} from "../shared/provider-model";
import {
  createMidjourneyPayloadOptions,
  MIDJOURNEY_UI_CONTROLS,
  normalizeMidjourneyUiControlValues,
} from "./midjourney-controls";

interface ApiMartChannelConfig {
  id: string;
  labelKey: string;
  tooltipKey?: string;
  apiModelId: string;
  ratios?: string[];
  resolutions?: string[];
  defaultResolution?: string;
  maxImages?: number;
  maxOutputImages?: number;
  edit?: boolean;
  qualityOptions?: string[];
  defaultQuality?: string;
  qualityTextOnly?: boolean;
  ratioField?: "size" | "aspect_ratio";
  resolutionCase?: "lower" | "preserve";
  googleSearch?: boolean;
}

interface ApiMartModelConfig {
  id: string;
  name: string;
  apiModelId?: string;
  ratios: string[];
  resolutions?: string[];
  defaultResolution?: string;
  maxImages: number;
  maxOutputImages?: number;
  edit?: boolean;
  qualityOptions?: string[];
  defaultQuality?: string;
  qualityTextOnly?: boolean;
  ratioField?: "size" | "aspect_ratio";
  resolutionCase?: "lower" | "preserve";
  googleSearch?: boolean;
  path?: string;
  editPath?: string;
  includeN?: boolean;
  promptMaxLength?: number;
  defaultChannel?: string;
  channels?: ApiMartChannelConfig[];
  extra?: (
    options: GenerateOptions,
    hasImages: boolean,
  ) => Record<string, unknown>;
  uiControls?: Model["uiControls"];
  normalizeUiControlValues?: Model["normalizeUiControlValues"];
}

interface ResolvedApiMartChannel {
  id?: string;
  labelKey?: string;
  tooltipKey?: string;
  apiModelId?: string;
  ratios: string[];
  resolutions?: string[];
  defaultResolution?: string;
  maxImages: number;
  maxOutputImages: number;
  edit: boolean;
  qualityOptions?: string[];
  defaultQuality?: string;
  qualityTextOnly?: boolean;
  ratioField: "size" | "aspect_ratio";
  resolutionCase?: "lower" | "preserve";
  googleSearch: boolean;
}

function resolveChannelConfig(
  config: ApiMartModelConfig,
  channel?: ApiMartChannelConfig,
): ResolvedApiMartChannel {
  return {
    id: channel?.id,
    labelKey: channel?.labelKey,
    tooltipKey: channel?.tooltipKey,
    apiModelId: channel?.apiModelId ?? config.apiModelId,
    ratios: channel?.ratios ?? config.ratios,
    resolutions: channel?.resolutions ?? config.resolutions,
    defaultResolution: channel?.defaultResolution ?? config.defaultResolution,
    maxImages: channel?.maxImages ?? config.maxImages,
    maxOutputImages: channel?.maxOutputImages ?? config.maxOutputImages ?? 1,
    edit: channel?.edit ?? config.edit ?? true,
    qualityOptions: channel?.qualityOptions ?? config.qualityOptions,
    defaultQuality: channel?.defaultQuality ?? config.defaultQuality,
    qualityTextOnly: channel?.qualityTextOnly ?? config.qualityTextOnly,
    ratioField: channel?.ratioField ?? config.ratioField ?? "size",
    resolutionCase: channel?.resolutionCase ?? config.resolutionCase,
    googleSearch: channel?.googleSearch ?? config.googleSearch ?? false,
  };
}

function channelCapabilities(
  channel: ResolvedApiMartChannel,
): ModelCapabilities {
  return {
    ...imageCapabilities(channel.maxImages, {
      edit: channel.edit,
      resolution: Boolean(channel.resolutions?.length),
      quality: Boolean(channel.qualityOptions?.length),
      googleSearch: channel.googleSearch,
    }),
    multi_image: channel.maxOutputImages > 1,
    maxImages: channel.maxOutputImages,
  };
}

function channelDefaults(
  channel: ResolvedApiMartChannel,
): Record<string, unknown> {
  return {
    ...(channel.defaultResolution
      ? { resolution: channel.defaultResolution }
      : {}),
    ...(channel.qualityOptions?.length
      ? { quality: channel.defaultQuality || channel.qualityOptions[0] }
      : {}),
    ...(channel.googleSearch ? { googleSearch: false } : {}),
    ...(channel.id ? { channel: channel.id } : {}),
    quantity: 1,
  };
}

function aggregateCapabilities(
  channels: ResolvedApiMartChannel[],
): ModelCapabilities {
  const all = channels.map(channelCapabilities);
  const first = all[0];
  return {
    ...first,
    edit: all.some((caps) => caps.edit !== false),
    ref_images: all.some((caps) => caps.ref_images === true),
    ref_images_generate: all.some((caps) => caps.ref_images_generate === true),
    maxRefImages: Math.max(...all.map((caps) => caps.maxRefImages || 0)),
    maxRefImagesGenerate: Math.max(
      ...all.map((caps) => caps.maxRefImagesGenerate || 0),
    ),
    resolution: all.some((caps) => caps.resolution === true),
    quality_select: all.some((caps) => caps.quality_select === true),
    google_search: all.some((caps) => caps.google_search === true),
    multi_image: all.some((caps) => caps.multi_image === true),
    maxImages: Math.max(...all.map((caps) => caps.maxImages || 1)),
  };
}

function createApiMartModel(config: ApiMartModelConfig): Model {
  const resolvedChannels = config.channels?.map((channel) =>
    resolveChannelConfig(config, channel),
  );
  const defaultResolved =
    resolvedChannels?.find((item) => item.id === config.defaultChannel) ||
    resolvedChannels?.[0] ||
    resolveChannelConfig(config);
  const publicChannels: ModelChannel[] | undefined = resolvedChannels?.map(
    (channel) => ({
      id: channel.id || "",
      labelKey: channel.labelKey || "",
      ...(channel.tooltipKey ? { tooltipKey: channel.tooltipKey } : {}),
      apiModelId: channel.apiModelId,
      capabilities: channelCapabilities(channel),
      defaultParams: channelDefaults(channel),
      supportedRatios: channel.ratios,
      resolutionOptions: channel.resolutions,
      qualityOptions: channel.qualityOptions,
      qualityTextOnly: channel.qualityTextOnly,
    }),
  );

  return defineModel({
    id: `apimart-${config.id}`,
    name: config.name,
    provider: "APIMart",
    providerId: "apimart",
    apiModelId: defaultResolved.apiModelId,
    sortFamily: config.name,
    capabilities: resolvedChannels
      ? aggregateCapabilities(resolvedChannels)
      : channelCapabilities(defaultResolved),
    supportedRatios: defaultResolved.ratios,
    resolutionOptions: defaultResolved.resolutions,
    qualityOptions: defaultResolved.qualityOptions,
    defaultParams: channelDefaults(defaultResolved),
    uiControls: config.uiControls,
    normalizeUiControlValues: config.normalizeUiControlValues,
    channels: publicChannels,
    defaultChannel: config.defaultChannel,
    createPayload: (options) => {
      const selectedChannel =
        resolvedChannels?.find((item) => item.id === options.channel) ||
        defaultResolved;
      const images = selectedChannel.edit
        ? collectInputImages(options, selectedChannel.maxImages)
        : [];
      const ratio = closestRatio(
        options.width,
        options.height,
        selectedChannel.ratios,
      );
      const quantity = Math.min(
        selectedChannel.maxOutputImages,
        Math.max(1, Number(options.quantity) || 1),
      );
      const payload: Record<string, unknown> = {
        ...(selectedChannel.apiModelId
          ? { model: selectedChannel.apiModelId }
          : {}),
        prompt:
          config.promptMaxLength === undefined
            ? options.prompt
            : options.prompt.slice(0, config.promptMaxLength),
        [selectedChannel.ratioField]: ratio,
        ...(config.includeN === false ? {} : { n: quantity }),
        ...config.extra?.(options, images.length > 0),
      };

      if (selectedChannel.resolutions?.length) {
        const requested =
          options.resolution ||
          selectedChannel.defaultResolution ||
          selectedChannel.resolutions[0];
        const resolution = selectedChannel.resolutions.includes(requested)
          ? requested
          : selectedChannel.defaultResolution || selectedChannel.resolutions[0];
        payload.resolution =
          selectedChannel.resolutionCase === "lower"
            ? resolution.toLowerCase()
            : resolution;
      }
      if (
        selectedChannel.qualityOptions?.length &&
        !(selectedChannel.qualityTextOnly && images.length > 0)
      ) {
        const requested = options.quality || selectedChannel.defaultQuality;
        payload.quality =
          requested && selectedChannel.qualityOptions.includes(requested)
            ? requested
            : selectedChannel.defaultQuality ||
              selectedChannel.qualityOptions[0];
      }
      if (selectedChannel.googleSearch)
        payload.google_search = Boolean(options.googleSearch);
      if (images.length > 0) {
        payload._imagesToUpload = images;
        payload._uploadTargetField = "image_urls";
      }
      payload._requestPath =
        options.isEditMode && config.editPath ? config.editPath : config.path;
      return payload;
    },
  });
}

const EXTREME_RATIOS = [...COMMON_RATIOS, "1:4", "4:1", "1:8", "8:1"];
const SEEDREAM_5_RATIOS = [
  "1:1",
  "4:3",
  "3:4",
  "16:9",
  "9:16",
  "3:2",
  "2:3",
  "2:1",
  "1:2",
  "21:9",
];
const GPT_RATIOS = [...COMMON_RATIOS, "2:1", "1:2", "3:1", "1:3", "9:21"];
const GROK_EXT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9"];
const GROK_OFFICIAL_RATIOS = [
  "1:1",
  "3:4",
  "4:3",
  "9:16",
  "16:9",
  "2:3",
  "3:2",
  "9:19.5",
  "19.5:9",
  "9:20",
  "20:9",
  "1:2",
  "2:1",
];

const STANDARD_CHANNEL = {
  id: "standard",
  labelKey: "option_channel_ext",
};
const OFFICIAL_CHANNEL = {
  id: "official",
  labelKey: "option_channel_official",
};

export const apimartSeedream50Pro = createApiMartModel({
  id: "seedream-5-0-pro",
  name: "Seedream 5.0 Pro",
  apiModelId: "seedream-5-0-pro",
  ratios: SEEDREAM_5_RATIOS,
  resolutions: ["1K", "1.5K", "2K"],
  defaultResolution: "1.5K",
  maxImages: 10,
});

export const apimartSeedream50Lite = createApiMartModel({
  id: "seedream-5-0-lite",
  name: "Seedream 5.0 Lite",
  apiModelId: "seedream-5-0-lite",
  ratios: SEEDREAM_5_RATIOS,
  resolutions: ["2K", "3K", "4K"],
  defaultResolution: "2K",
  maxImages: 14,
});

export const apimartQwenImage30 = createApiMartModel({
  id: "qwen-image-3-0",
  name: "Qwen Image 3.0",
  apiModelId: "qwen-image-3.0",
  ratios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
  resolutions: ["1K", "2K"],
  defaultResolution: "1K",
  maxImages: 3,
});

export const apimartZImageTurbo = createApiMartModel({
  id: "z-image-turbo",
  name: "Z-Image Turbo",
  apiModelId: "z-image-turbo",
  ratios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
  resolutions: ["1K", "2K"],
  defaultResolution: "1K",
  maxImages: 0,
  edit: false,
  includeN: false,
  promptMaxLength: 800,
});

export const apimartGptImage2 = createApiMartModel({
  id: "gpt-image-2",
  name: "GPT Image 2",
  ratios: GPT_RATIOS,
  resolutions: ["1K", "2K", "4K"],
  defaultResolution: "1K",
  resolutionCase: "lower",
  maxImages: 16,
  defaultChannel: "standard",
  channels: [
    {
      ...STANDARD_CHANNEL,
      apiModelId: "gpt-image-2",
      maxOutputImages: 1,
    },
    {
      ...OFFICIAL_CHANNEL,
      apiModelId: "gpt-image-2-official",
      maxOutputImages: 4,
      qualityOptions: ["auto", "low", "medium", "high"],
      defaultQuality: "auto",
    },
  ],
});

export const apimartNanoBanana2 = createApiMartModel({
  id: "nano-banana-2",
  name: "Nano Banana 2",
  ratios: EXTREME_RATIOS,
  resolutions: ["0.5K", "1K", "2K", "4K"],
  defaultResolution: "1K",
  maxImages: 14,
  googleSearch: true,
  defaultChannel: "standard",
  channels: [
    {
      ...STANDARD_CHANNEL,
      apiModelId: "gemini-3.1-flash-image-preview",
    },
    {
      ...OFFICIAL_CHANNEL,
      apiModelId: "gemini-3.1-flash-image-preview-official",
    },
  ],
});

export const apimartNanoBanana2Lite = createApiMartModel({
  id: "nano-banana-2-lite",
  name: "Nano Banana 2 Lite",
  ratios: COMMON_RATIOS,
  maxImages: 14,
  maxOutputImages: 4,
  defaultChannel: "standard",
  channels: [
    {
      ...STANDARD_CHANNEL,
      apiModelId: "gemini-3.1-flash-lite-image-ext",
    },
    {
      ...OFFICIAL_CHANNEL,
      apiModelId: "gemini-3.1-flash-lite-image",
    },
  ],
});

export const apimartNanoBananaPro = createApiMartModel({
  id: "nano-banana-pro",
  name: "Nano Banana Pro",
  ratios: COMMON_RATIOS,
  resolutions: ["1K", "2K", "4K"],
  defaultResolution: "1K",
  maxImages: 14,
  defaultChannel: "standard",
  channels: [
    {
      ...STANDARD_CHANNEL,
      apiModelId: "gemini-3-pro-image-preview",
    },
    {
      ...OFFICIAL_CHANNEL,
      apiModelId: "gemini-3-pro-image-preview-official",
    },
  ],
});

export const apimartMidjourney = createApiMartModel({
  id: "midjourney",
  name: "Midjourney",
  ratios: COMMON_RATIOS,
  maxImages: 6,
  path: "/v1/midjourney/generations",
  editPath: "/v1/midjourney/generations/edits",
  includeN: false,
  uiControls: MIDJOURNEY_UI_CONTROLS,
  normalizeUiControlValues: normalizeMidjourneyUiControlValues,
  extra: createMidjourneyPayloadOptions,
});

export const apimartGrokImagine20 = createApiMartModel({
  id: "grok-imagine-2-0",
  name: "Grok Imagine 2.0",
  ratios: GROK_EXT_RATIOS,
  maxImages: 0,
  edit: false,
  defaultChannel: "standard",
  channels: [
    {
      ...STANDARD_CHANNEL,
      tooltipKey: "tooltip_channel_apimart_grok_ext",
      apiModelId: "grok-imagine-2.0-ext",
      maxOutputImages: 12,
    },
    {
      ...OFFICIAL_CHANNEL,
      tooltipKey: "tooltip_channel_apimart_grok_official",
      apiModelId: "grok-imagine-image-2.0",
      ratios: GROK_OFFICIAL_RATIOS,
      ratioField: "aspect_ratio",
      resolutions: ["1K", "2K"],
      defaultResolution: "1K",
      resolutionCase: "lower",
      maxImages: 3,
      maxOutputImages: 10,
      edit: true,
      qualityOptions: ["low", "medium"],
      defaultQuality: "medium",
      qualityTextOnly: true,
    },
  ],
});

export const APIMART_MODELS: Model[] = [
  apimartSeedream50Pro,
  apimartSeedream50Lite,
  apimartQwenImage30,
  apimartZImageTurbo,
  apimartGptImage2,
  apimartNanoBanana2,
  apimartNanoBanana2Lite,
  apimartNanoBananaPro,
  apimartMidjourney,
  apimartGrokImagine20,
];
