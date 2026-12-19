import type { GenerationPack } from "@henjicc/ai-sdk/generation/core";
import type { GenerateOptions, Model, ModelUiControl } from "../../core/types";
import type { SdkGenerationParams } from "../../infrastructure/ai-sdk/generation-bindings/shared";
import { resolveSdkSupportedRatios } from "../../infrastructure/ai-sdk/sdk-ratio-preflight";
import { SDK_024_PACK_MAP } from "../../infrastructure/ai-sdk/sdk-024-packs";
import { closestRatio } from "./provider-model";
import { createSdkImageModel, type SdkImageModelConfig } from "./sdk-image-model";

const p = SDK_024_PACK_MAP;

const GPT26_EXT_RATIOS = [
  "1:1",
  "3:2",
  "2:3",
  "4:3",
  "3:4",
  "5:4",
  "4:5",
  "16:9",
  "9:16",
  "21:9",
];

function qualityOptionList(values: readonly string[]) {
  return values.map((value) => ({
    value,
    labelKey: `option_quality_${value}`,
  }));
}

function backgroundControl(
  id: string,
  visibleWhen?: ModelUiControl["visibleWhen"],
): ModelUiControl {
  return {
    id,
    labelKey: "label_gpt_background",
    type: "picker",
    placement: "advanced",
    defaultValue: "auto",
    options: ["auto", "opaque", "transparent"].map((value) => ({
      value,
      labelKey: `option_background_${value}`,
    })),
    ...(visibleWhen ? { visibleWhen } : {}),
  };
}

function outputFormatControl(
  id: string,
  svgValue: string,
  rasterValue: string,
  visibleWhen?: ModelUiControl["visibleWhen"],
): ModelUiControl {
  return {
    id,
    labelKey: "label_output_format",
    type: "segments",
    placement: "advanced",
    defaultValue: rasterValue,
    options: [
      { value: rasterValue, labelKey: "option_output_image" },
      { value: svgValue, labelKey: "option_output_svg" },
    ],
    ...(visibleWhen ? { visibleWhen } : {}),
  };
}

const RECRAFT_VECTOR_RATIOS: string[] = ["1:1", "4:3", "3:4", "16:9", "9:16"];
const RECRAFT_VECTOR_RATIO_TO_SIZE: Record<string, string> = {
  "1:1": "square_hd",
  "4:3": "landscape_4_3",
  "3:4": "portrait_4_3",
  "16:9": "landscape_16_9",
  "9:16": "portrait_16_9",
};

function mapOptionsToRecraftVectorSize(options: GenerateOptions): string {
  const explicit = options.resolvedAspectRatio;
  if (explicit && RECRAFT_VECTOR_RATIO_TO_SIZE[explicit]) {
    return RECRAFT_VECTOR_RATIO_TO_SIZE[explicit];
  }
  const nearest = closestRatio(
    options.width,
    options.height,
    RECRAFT_VECTOR_RATIOS,
  );
  return RECRAFT_VECTOR_RATIO_TO_SIZE[nearest] ?? "square_hd";
}

function builderRatioResolver(ratioParamId: string) {
  return async (
    options: GenerateOptions,
    sdkModel: GenerationPack["models"][number],
    toSdkParams: (options: GenerateOptions) => Record<string, unknown>,
  ): Promise<string[]> =>
    resolveSdkSupportedRatios({
      sdkModel,
      ratioParamId,
      baseParams: toSdkParams(options) as SdkGenerationParams,
    });
}

const apimartGpt26Controls: readonly ModelUiControl[] = [
  {
    id: "gptVariant",
    labelKey: "label_gpt_variant",
    type: "segments",
    placement: "primary",
    defaultValue: "flare",
    options: [
      {
        value: "flare",
        label: "Flare",
        tooltipKey: "tooltip_gpt_variant_flare",
      },
      {
        value: "sunburst",
        label: "Sunburst",
        tooltipKey: "tooltip_gpt_variant_sunburst",
      },
    ],
  },
  {
    id: "gptQuality",
    labelKey: "label_quality",
    type: "picker",
    placement: "primary",
    defaultValue: "medium",
    options: qualityOptionList([
      "auto",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]),
  },
  {
    id: "gptChannel",
    labelKey: "label_channel",
    type: "segments",
    placement: "advanced",
    defaultValue: "ext",
    options: [
      {
        value: "ext",
        label: "Ext",
        tooltipKey: "tooltip_channel_apimart_gpt26_ext",
      },
      {
        value: "official",
        labelKey: "option_channel_official",
        tooltipKey: "tooltip_channel_apimart_gpt26_official",
      },
    ],
  },
  backgroundControl(
    "gptBackground",
    (v, ctx) =>
      v.gptChannel === "official" &&
      (ctx.isEditMode || ctx.hasImageInputs || v.gptOutput !== "svg"),
  ),
  outputFormatControl(
    "gptOutput",
    "svg",
    "image",
    (v, ctx) =>
      v.gptChannel === "official" && !ctx.isEditMode && !ctx.hasImageInputs,
  ),
  {
    id: "gptCount",
    labelKey: "label_gpt_count",
    type: "slider",
    placement: "advanced",
    defaultValue: 1,
    min: 1,
    max: 4,
    step: 1,
    visibleWhen: (v, ctx) =>
      v.gptChannel === "official" &&
      (ctx.isEditMode || ctx.hasImageInputs || v.gptOutput !== "svg"),
  },
];

const falGpt26Controls: readonly ModelUiControl[] = [
  {
    id: "gptVariant",
    labelKey: "label_gpt_variant",
    type: "segments",
    placement: "primary",
    defaultValue: "flare",
    options: [
      {
        value: "flare",
        label: "Flare",
        tooltipKey: "tooltip_gpt_variant_flare",
      },
      {
        value: "sunburst",
        label: "Sunburst",
        tooltipKey: "tooltip_gpt_variant_sunburst",
      },
    ],
  },
  {
    id: "gptQuality",
    labelKey: "label_quality",
    type: "picker",
    placement: "primary",
    defaultValue: "high",
    options: qualityOptionList([
      "auto",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]),
  },
  backgroundControl(
    "gptBackground",
    (v, ctx) => ctx.isEditMode || ctx.hasImageInputs || v.gptOutput !== "svg",
  ),
  outputFormatControl(
    "gptOutput",
    "svg",
    "image",
    (_v, ctx) => !ctx.isEditMode && !ctx.hasImageInputs,
  ),
  {
    id: "gptCount",
    labelKey: "label_gpt_count",
    type: "slider",
    placement: "advanced",
    defaultValue: 1,
    min: 1,
    max: 10,
    step: 1,
    visibleWhen: (v, ctx) =>
      ctx.isEditMode || ctx.hasImageInputs || v.gptOutput !== "svg",
  },
];

const kieGpt26Controls: readonly ModelUiControl[] = [
  {
    id: "gptVariant",
    labelKey: "label_gpt_variant",
    type: "segments",
    placement: "primary",
    defaultValue: "flare",
    options: [
      {
        value: "flare",
        label: "Flare",
        tooltipKey: "tooltip_gpt_variant_flare",
      },
      {
        value: "sunburst",
        label: "Sunburst",
        tooltipKey: "tooltip_gpt_variant_sunburst",
      },
      {
        value: "economy",
        label: "Economy",
        tooltipKey: "tooltip_gpt_variant_economy",
      },
    ],
  },
  {
    id: "gptQuality",
    labelKey: "label_quality",
    type: "picker",
    placement: "primary",
    defaultValue: "medium",
    options: qualityOptionList([
      "auto",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]),
    visibleWhen: (v) => v.gptVariant !== "economy",
  },
  backgroundControl(
    "gptBackground",
    (v) => v.gptVariant === "economy" || v.gptOutput !== "svg",
  ),
  outputFormatControl(
    "gptOutput",
    "svg",
    "image",
    (v) => v.gptVariant !== "economy",
  ),
];

const grsaiGpt26Controls: readonly ModelUiControl[] = [
  {
    id: "gptQuality",
    labelKey: "label_quality",
    type: "picker",
    placement: "primary",
    defaultValue: "auto",
    options: qualityOptionList(["auto", "low", "medium", "high"]),
    visibleWhen: (v) => v.gptChannel !== "standard",
  },
  outputFormatControl(
    "gptOutput",
    "svg",
    "image",
    (v) => v.gptChannel === "standard",
  ),
  {
    id: "gptChannel",
    labelKey: "label_channel",
    type: "segments",
    placement: "advanced",
    defaultValue: "standard",
    options: [
      {
        value: "standard",
        labelKey: "option_channel_standard",
        tooltipKey: "tooltip_channel_grsai_gpt26_standard",
      },
      {
        value: "flare",
        label: "Flare",
        tooltipKey: "tooltip_channel_grsai_gpt26_flare",
      },
      {
        value: "sunburst",
        label: "Sunburst",
        tooltipKey: "tooltip_channel_grsai_gpt26_sunburst",
      },
    ],
  },
];

export interface Sdk024Entry {
  readonly id: string;
  readonly pack: GenerationPack;
  readonly model: Model;
}

const DEFINITIONS: readonly SdkImageModelConfig[] = [
  // ===== APIMart (13) =====
  {
    id: "apimart-gpt-image-2-6",
    name: "GPT Image 2.6",
    pack: p.apimartGptImage26Pack,
    sortFamily: "GPT Image",
    sortVersion: "2.6",
    ratioParamId: "gpt26AspectRatio",
    supportedRatios: GPT26_EXT_RATIOS,
    resolutionParamId: "gpt26Resolution",
    fixedSdkParams: { gpt26Complexity: "high" },
    uiControls: apimartGpt26Controls,
    uiControlParamMap: {
      gptChannel: "gpt26Channel",
      gptVariant: "gpt26Variant",
      gptQuality: "gpt26Quality",
      gptBackground: "gpt26Background",
      gptOutput: "gpt26Output",
      gptCount: "gpt26Count",
    },
    refineSdkParams: (sdkParams) => {
      const hasImages =
        Array.isArray(sdkParams.uploadedFilePaths) &&
        sdkParams.uploadedFilePaths.length > 0;
      if (sdkParams.gpt26Channel !== "official" || hasImages) {
        return { ...sdkParams, gpt26Output: "image" };
      }
      return sdkParams;
    },
    resolveSupportedRatios: builderRatioResolver("gpt26AspectRatio"),
  },
  {
    id: "apimart-nano-banana-2-1",
    name: "Nano Banana 2.1",
    pack: p.apimartNanoBanana21Pack,
    sortFamily: "Nano Banana",
    sortVersion: "2.1",
    ratioParamId: "apimartNanoBanana21AspectRatio",
    resolutionParamId: "apimartNanoBanana21Resolution",
    fallbackMaxTotalImages: 14,
    uiControls: [
      {
        id: "nbChannel",
        labelKey: "label_channel",
        type: "segments",
        placement: "advanced",
        defaultValue: "official",
        options: [
          {
            value: "official",
            labelKey: "option_channel_official",
            tooltipKey: "tooltip_channel_apimart_nb_official",
          },
          {
            value: "ext",
            label: "Ext",
            tooltipKey: "tooltip_channel_apimart_nb_ext",
          },
        ],
      },
    ],
    uiControlParamMap: { nbChannel: "apimartNanoBanana21Channel" },
    resolveSupportedRatios: builderRatioResolver(
      "apimartNanoBanana21AspectRatio",
    ),
  },
  {
    id: "apimart-nano-banana-3",
    name: "Nano Banana 3",
    pack: p.apimartNanoBanana3Pack,
    sortFamily: "Nano Banana",
    sortVersion: "3",
    ratioParamId: "apimartNanoBanana3AspectRatio",
    resolutionParamId: "apimartNanoBanana3Resolution",
    fallbackMaxTotalImages: 14,
    uiControls: [
      {
        id: "nbChannel",
        labelKey: "label_channel",
        type: "segments",
        placement: "advanced",
        defaultValue: "official",
        options: [
          {
            value: "official",
            labelKey: "option_channel_official",
            tooltipKey: "tooltip_channel_apimart_nb_official",
          },
          {
            value: "ext",
            label: "Ext",
            tooltipKey: "tooltip_channel_apimart_nb_ext",
          },
        ],
      },
      backgroundControl(
        "nbBackground",
        (v) => v.nbChannel === "ext" || v.nbOutput !== "svg",
      ),
      outputFormatControl(
        "nbOutput",
        "svg",
        "generate",
        (v) => v.nbChannel !== "ext",
      ),
    ],
    uiControlParamMap: {
      nbChannel: "apimartNanoBanana3Channel",
      nbBackground: "apimartNanoBanana3Background",
      nbOutput: "apimartNanoBanana3Task",
    },
    refineSdkParams: (sdkParams) => {
      if (sdkParams.apimartNanoBanana3Channel === "ext") {
        return { ...sdkParams, apimartNanoBanana3Task: "generate" };
      }
      return sdkParams;
    },
  },
  {
    id: "apimart-seedream-5-5",
    name: "Seedream 5.5",
    pack: p.apimartSeedream55Pack,
    sortFamily: "seedream",
    sortVersion: "5.5",
    ratioParamId: "apimartSeedream55AspectRatio",
    resolutionParamId: "apimartSeedream55Resolution",
    fixedSdkParams: { apimartSeedream55Mode: "generate" },
    uiControls: [backgroundControl("seedreamBackground")],
    uiControlParamMap: { seedreamBackground: "apimartSeedream55Background" },
  },
  {
    id: "apimart-seedream-5-0-flash",
    name: "Seedream 5.0 Flash",
    pack: p.apimartSeedream50FlashPack,
    sortFamily: "seedream",
    sortVersion: "5.0-flash",
    ratioParamId: "apimartSeedream50FlashAspectRatio",
    resolutionParamId: "apimartSeedream50FlashResolution",
  },
  {
    id: "apimart-kling-image-4-0",
    name: "Kling Image 4.0",
    pack: p.apimartKlingImage40Pack,
    sortFamily: "Kling Image",
    sortVersion: "4.0",
    ratioParamId: "apimartKlingImage40AspectRatio",
    resolutionParamId: "apimartKlingImage40Resolution",
    fixedSdkParams: {
      apimartKlingImage40Mode: "generate",
      apimartKlingImage40Series: false,
      apimartKlingImage40Count: 1,
    },
  },
  {
    id: "apimart-minimax-h3-image",
    name: "MiniMax H3 Image",
    pack: p.apimartMinimaxH3ImagePack,
    sortFamily: "MiniMax",
    sortVersion: "3",
    ratioParamId: "apimartMiniMaxH3ImageAspectRatio",
    resolutionParamId: "apimartMiniMaxH3ImageResolution",
    fixedSdkParams: {
      apimartMiniMaxH3ImageVersion: "standard",
      apimartMiniMaxH3ImageCount: 1,
      apimartMiniMaxH3ImagePromptExpansion: true,
    },
  },
  {
    id: "apimart-flux-3-image",
    name: "FLUX 3",
    pack: p.apimartFlux3ImagePack,
    sortFamily: "FLUX",
    sortVersion: "3",
    ratioParamId: "apimartFlux3AspectRatio",
    resolutionParamId: "apimartFlux3Resolution",
    uiControls: [
      {
        id: "fluxVariant",
        labelKey: "label_gpt_variant",
        type: "segments",
        placement: "primary",
        defaultValue: "standard",
        options: [
          {
            value: "standard",
            label: "Standard",
            tooltipKey: "tooltip_flux3_variant_standard",
          },
          {
            value: "klein",
            label: "Klein",
            tooltipKey: "tooltip_flux3_variant_klein",
          },
        ],
      },
    ],
    uiControlParamMap: { fluxVariant: "apimartFlux3Variant" },
  },
  {
    id: "apimart-mai-image-2-6",
    name: "MAI Image 2.6",
    pack: p.apimartMaiImage26Pack,
    sortFamily: "MAI Image",
    sortVersion: "2.6",
    ratioParamId: "apimartMaiImage26AspectRatio",
    resolutionParamId: "apimartMaiImage26Resolution",
    fixedSdkParams: {
      apimartMaiImage26Version: "standard",
      apimartMaiImage26WebGrounding: false,
    },
  },
  {
    id: "apimart-mai-image-2-7",
    name: "MAI Image 2.7",
    pack: p.apimartMaiImage27Pack,
    sortFamily: "MAI Image",
    sortVersion: "2.7",
    ratioParamId: "apimartMaiImage27AspectRatio",
    resolutionParamId: "apimartMaiImage27Resolution",
    fixedSdkParams: { apimartMaiImage27Version: "standard" },
  },
  {
    id: "apimart-wan-2-7-image",
    name: "Wan 2.7 Image",
    pack: p.apimartWan27ImagePack,
    sortFamily: "Wan",
    sortVersion: "2.7",
    ratioParamId: "apimartWan27ImageAspectRatio",
    resolutionParamId: "apimartWan27ImageResolution",
    // Standard tier does not support 4K in SDK 0.24.0 (4K is Pro non-sequential text-only).
    resolutionOptions: ["1K", "2K"],
    fixedSdkParams: {
      apimartWan27ImageVariant: "standard",
      apimartWan27ImageCount: 1,
      apimartWan27ImageSequential: false,
    },
  },
  {
    id: "apimart-hy-image-3-5-preview",
    name: "Hunyuan Image 3.5 Preview",
    pack: p.apimartHyImage35PreviewPack,
    sortFamily: "Hunyuan Image",
    sortVersion: "3.5",
    ratioParamId: "apimartHyImage35AspectRatio",
    resolutionParamId: "apimartHyImage35Resolution",
    negativePromptParamId: "apimartHyImage35NegativePrompt",
  },
  {
    id: "apimart-muse-image",
    name: "Muse Image",
    pack: p.apimartMuseImagePack,
    sortFamily: "Muse",
    sortVersion: "1",
    ratioParamId: "apimartMuseImageAspectRatio",
  },

  // ===== Fal (16) =====
  {
    id: "fal-gpt-image-2-6",
    name: "GPT Image 2.6",
    pack: p.falGptImage26Pack,
    sortFamily: "GPT Image",
    sortVersion: "2.6",
    ratioParamId: "falGptImage26AspectRatio",
    resolutionParamId: "falGptImage26Resolution",
    fixedSdkParams: {
      falGptImage26ReasoningEffort: "high",
      falGptImage26Mask: [],
    },
    uiControls: falGpt26Controls,
    uiControlParamMap: {
      gptVariant: "falGptImage26Variant",
      gptQuality: "falGptImage26Quality",
      gptBackground: "falGptImage26Background",
      gptOutput: "falGptImage26Output",
      gptCount: "falGptImage26Count",
    },
    refineSdkParams: (sdkParams) => {
      const hasImages =
        Array.isArray(sdkParams.uploadedFilePaths) &&
        sdkParams.uploadedFilePaths.length > 0;
      if (hasImages) {
        return { ...sdkParams, falGptImage26Output: "image" };
      }
      return sdkParams;
    },
  },
  {
    id: "fal-nano-banana-2-1",
    name: "Nano Banana 2.1",
    pack: p.falNanoBanana21Pack,
    sortFamily: "Nano Banana",
    sortVersion: "2.1",
    ratioParamId: "falNanoBanana21AspectRatio",
    resolutionParamId: "falNanoBanana21Resolution",
    fallbackMaxTotalImages: 14,
    fixedSdkParams: {
      falNanoBanana21NumImages: 1,
      falNanoBanana21WebSearch: false,
      falNanoBanana21Thinking: "medium",
      falNanoBanana21Pdf: [],
      falNanoBanana21SystemPrompt: "",
      falNanoBanana21OutputFormat: "png",
      falNanoBanana21LimitGenerations: true,
    },
  },
  {
    id: "fal-nano-banana-3",
    name: "Nano Banana 3",
    pack: p.falNanoBanana3Pack,
    sortFamily: "Nano Banana",
    sortVersion: "3",
    ratioParamId: "falNanoBanana3AspectRatio",
    resolutionParamId: "falNanoBanana3Resolution",
    fallbackMaxTotalImages: 14,
    fixedSdkParams: {
      falNanoBanana3NumImages: 1,
      falNanoBanana3Thinking: "medium",
      falNanoBanana3WebSearch: false,
      falNanoBanana3ImageSearch: false,
      falNanoBanana3Pdf: [],
    },
    uiControls: [
      backgroundControl(
        "nbBackground",
        (v) => v.nbOutput !== "svg-layering",
      ),
      outputFormatControl("nbOutput", "svg-layering", "generate"),
    ],
    uiControlParamMap: {
      nbBackground: "falNanoBanana3Background",
      nbOutput: "falNanoBanana3Mode",
    },
  },
  {
    id: "fal-seedream-5-5",
    name: "Seedream 5.5",
    pack: p.falSeedream55Pack,
    sortFamily: "seedream",
    sortVersion: "5.5",
    ratioParamId: "falSeedream55AspectRatio",
    resolutionParamId: "falSeedream55Resolution",
    fixedSdkParams: {
      falSeedream55Mode: "generate",
      falSeedream55NumImages: 1,
    },
    uiControls: [backgroundControl("seedreamBackground")],
    uiControlParamMap: { seedreamBackground: "falSeedream55Background" },
  },
  {
    id: "fal-kling-image-4-0",
    name: "Kling Image 4.0",
    pack: p.falKlingImage40Pack,
    sortFamily: "Kling Image",
    sortVersion: "4.0",
    ratioParamId: "falKlingImage40AspectRatio",
    resolutionParamId: "falKlingImage40Resolution",
    fixedSdkParams: {
      falKlingImage40Mode: "generate",
      falKlingImage40Series: false,
      falKlingImage40Count: 1,
    },
  },
  {
    id: "fal-minimax-h3-image",
    name: "MiniMax H3 Image",
    pack: p.falMinimaxH3ImagePack,
    sortFamily: "MiniMax",
    sortVersion: "3",
    ratioParamId: "falMiniMaxH3ImageAspectRatio",
    resolutionParamId: "falMiniMaxH3ImageResolution",
    fixedSdkParams: {
      falMiniMaxH3ImageVersion: "standard",
      falMiniMaxH3ImageNumImages: 1,
      falMiniMaxH3ImagePromptExpansion: true,
    },
  },
  {
    id: "fal-flux-3",
    name: "FLUX 3",
    pack: p.falFlux3Pack,
    sortFamily: "FLUX",
    sortVersion: "3",
    ratioParamId: "falFlux3AspectRatio",
    resolutionParamId: "falFlux3Resolution",
    fixedSdkParams: {
      falFlux3PromptExpansion: false,
      falFlux3Regions: [],
    },
  },
  {
    id: "fal-flux-3-1",
    name: "FLUX 3.1",
    pack: p.falFlux31Pack,
    sortFamily: "FLUX",
    sortVersion: "3.1",
    ratioParamId: "falFlux31AspectRatio",
    resolutionParamId: "falFlux31Resolution",
    fixedSdkParams: {
      falFlux31Tier: "standard",
      falFlux31PromptExpansion: false,
      falFlux31Regions: [],
    },
  },
  {
    id: "fal-mai-image-2-7",
    name: "MAI Image 2.7",
    pack: p.falMaiImage27Pack,
    sortFamily: "MAI Image",
    sortVersion: "2.7",
    ratioParamId: "falMaiImage27AspectRatio",
    resolutionParamId: "falMaiImage27Resolution",
    fixedSdkParams: {
      falMaiImage27Version: "standard",
      falMaiImage27Transparent: false,
    },
  },
  {
    id: "fal-ideogram-4-6",
    name: "Ideogram 4.6",
    pack: p.falIdeogram46Pack,
    sortFamily: "Ideogram",
    sortVersion: "4.6",
    ratioParamId: "falIdeogram46AspectRatio",
    resolutionParamId: "falIdeogram46Resolution",
    fixedSdkParams: {
      falIdeogram46Quality: "medium",
      falIdeogram46Count: 1,
      falIdeogram46Transparent: false,
      falIdeogram46EditPrecision: "regular",
      falIdeogram46PromptExpansion: true,
      falIdeogram46Mask: [],
    },
  },
  {
    id: "fal-krea-3",
    name: "Krea 3",
    pack: p.falKrea3Pack,
    sortFamily: "Krea",
    sortVersion: "3",
    ratioParamId: "falKrea3AspectRatio",
    fixedSdkParams: { falKrea3Reasoning: "medium" },
  },
  {
    id: "fal-recraft-v4-1-flash-v2",
    name: "Recraft V4.1 Flash V2",
    pack: p.falRecraftV41FlashV2Pack,
    sortFamily: "Recraft",
    sortVersion: "4.1",
    ratioParamId: "falRecraftV41AspectRatio",
    edit: false,
    generate: true,
  },
  {
    id: "fal-unlimited-svg",
    name: "Unlimited SVG",
    pack: p.falUnlimitedSvgPack,
    sortFamily: "Unlimited SVG",
    sortVersion: "1",
    edit: true,
    generate: false,
    capabilities: {
      promptOptional: true,
      ref_images: false,
      maxRefImages: 0,
    },
    fixedSdkParams: {
      falUnlimitedSvgMaxTokens: 30720,
      falUnlimitedSvgTemperature: 0.5,
    },
  },
  {
    id: "fal-recraft-vectorize-pro",
    name: "Recraft Vectorize Pro",
    pack: p.falRecraftVectorizeProPack,
    sortFamily: "Recraft",
    sortVersion: "4.0",
    edit: true,
    generate: false,
    maxInputImageDimension: 4000,
    capabilities: {
      promptOptional: true,
      ref_images: false,
      maxRefImages: 0,
    },
    uiControls: [
      {
        id: "vectorStacking",
        labelKey: "label_vector_stacking",
        type: "segments",
        placement: "primary",
        defaultValue: "hierarchical",
        options: [
          {
            value: "hierarchical",
            labelKey: "option_stacking_hierarchical",
          },
          { value: "cut_out", labelKey: "option_stacking_cut_out" },
        ],
      },
    ],
    uiControlParamMap: {
      vectorStacking: "falRecraftVectorizeStacking",
    },
  },
  {
    id: "fal-recraft-v4-1-vector",
    name: "Recraft V4.1 Vector",
    pack: p.falRecraftV41VectorPack,
    sortFamily: "Recraft",
    sortVersion: "4.1",
    edit: false,
    generate: true,
    supportedRatios: ["1:1", "4:3", "3:4", "16:9", "9:16"],
    uiControls: [
      {
        id: "vectorTier",
        labelKey: "label_vector_tier",
        type: "segments",
        placement: "primary",
        defaultValue: "standard",
        options: [
          { value: "standard", labelKey: "option_tier_standard" },
          { value: "pro", labelKey: "option_tier_pro" },
        ],
      },
    ],
    uiControlParamMap: {
      vectorTier: "falRecraftV41VectorTier",
    },
    refineSdkParams: (sdkParams, options) => ({
      ...sdkParams,
      falRecraftV41VectorSize: mapOptionsToRecraftVectorSize(options),
    }),
  },
  {
    id: "fal-ideogram-vector",
    name: "Ideogram Vector",
    pack: p.falIdeogramVectorPack,
    sortFamily: "Ideogram",
    sortVersion: "4.5",
    ratioParamId: "falIdeogramVectorAspectRatio",
    edit: true,
    generate: true,
    capabilities: {
      promptOptionalEdit: true,
      promptOptionalGenerate: false,
      forceRatioLimit: false,
      ref_images: false,
      maxRefImages: 0,
      ref_images_generate: true,
      maxRefImagesGenerate: 4,
    },
    fixedSdkParams: {
      falIdeogramVectorNumImages: 1,
    },
    uiControls: [
      {
        id: "vectorQuality",
        labelKey: "label_quality",
        type: "picker",
        placement: "primary",
        defaultValue: "medium",
        options: qualityOptionList(["low", "medium", "high"]),
        visibleWhen: (_v, ctx) => !ctx.isEditMode,
      },
      {
        id: "vectorStyle",
        labelKey: "label_vector_style",
        type: "segments",
        placement: "primary",
        defaultValue: "default",
        options: [
          { value: "default", labelKey: "option_style_default" },
          { value: "simple", labelKey: "option_style_simple" },
        ],
        visibleWhen: (_v, ctx) => ctx.isEditMode,
      },
    ],
    uiControlParamMap: {
      vectorQuality: "falIdeogramVectorQuality",
      vectorStyle: "falIdeogramVectorizeStyle",
    },
    refineSdkParams: (sdkParams, options) => {
      if (options.isEditMode) {
        const next: Record<string, unknown> = {
          ...sdkParams,
          falIdeogramVectorMode: "image-to-vector",
        };
        delete next.falIdeogramVectorAspectRatio;
        if (
          Array.isArray(next.uploadedFilePaths) &&
          next.uploadedFilePaths.length > 1
        ) {
          next.uploadedFilePaths = next.uploadedFilePaths.slice(0, 1);
        }
        return next;
      }
      return {
        ...sdkParams,
        falIdeogramVectorMode: "text-to-vector",
      };
    },
  },

  // ===== Grsai (3) =====
  {
    id: "grsai-gpt-image-2-6",
    name: "GPT Image 2.6",
    pack: p.grsaiGptImage26Pack,
    sortFamily: "GPT Image",
    sortVersion: "2.6",
    ratioParamId: "grsaiGpt26AspectRatio",
    resolutionParamId: "grsaiGpt26Resolution",
    fallbackMaxTotalImages: 16,
    fixedSdkParams: { grsaiGpt26Transparent: false },
    uiControls: grsaiGpt26Controls,
    uiControlParamMap: {
      gptChannel: "grsaiGpt26Channel",
      gptQuality: "grsaiGpt26Quality",
      gptOutput: "grsaiGpt26Output",
    },
    refineSdkParams: (sdkParams) => {
      if (sdkParams.grsaiGpt26Channel !== "standard") {
        return { ...sdkParams, grsaiGpt26Output: "image" };
      }
      return sdkParams;
    },
  },
  {
    id: "grsai-nano-banana-2-1",
    name: "Nano Banana 2.1",
    pack: p.grsaiNanoBanana21Pack,
    sortFamily: "Nano Banana",
    sortVersion: "2.1",
    ratioParamId: "grsaiNanoBanana21AspectRatio",
    resolutionParamId: "grsaiNanoBanana21Resolution",
    fallbackMaxTotalImages: 14,
  },
  {
    id: "grsai-nano-banana-3",
    name: "Nano Banana 3",
    pack: p.grsaiNanoBanana3Pack,
    sortFamily: "Nano Banana",
    sortVersion: "3",
    ratioParamId: "grsaiNanoBanana3AspectRatio",
    resolutionParamId: "grsaiNanoBanana3Resolution",
  },

  // ===== KIE (9) =====
  {
    id: "kie-gpt-image-2-6",
    name: "GPT Image 2.6",
    pack: p.kieGptImage26Pack,
    sortFamily: "GPT Image",
    sortVersion: "2.6",
    ratioParamId: "kieGpt26AspectRatio",
    resolutionParamId: "kieGpt26Resolution",
    fixedSdkParams: {
      kieGpt26Complexity: "high",
      kieGpt26Mask: [],
    },
    uiControls: kieGpt26Controls,
    uiControlParamMap: {
      gptVariant: "kieGpt26Variant",
      gptQuality: "kieGpt26Quality",
      gptBackground: "kieGpt26Background",
      gptOutput: "kieGpt26Output",
    },
    refineSdkParams: (sdkParams) => {
      if (sdkParams.kieGpt26Variant === "economy") {
        return { ...sdkParams, kieGpt26Output: "image" };
      }
      return sdkParams;
    },
    resolveSupportedRatios: builderRatioResolver("kieGpt26AspectRatio"),
  },
  {
    id: "kie-nano-banana-2-1",
    name: "Nano Banana 2.1",
    pack: p.kieNanoBanana21Pack,
    sortFamily: "Nano Banana",
    sortVersion: "2.1",
    ratioParamId: "kieNanoBanana21AspectRatio",
    resolutionParamId: "kieNanoBanana21Resolution",
    fixedSdkParams: { kieNanoBanana21OutputFormat: "jpg" },
  },
  {
    id: "kie-nano-banana-3",
    name: "Nano Banana 3",
    pack: p.kieNanoBanana3Pack,
    sortFamily: "Nano Banana",
    sortVersion: "3",
    ratioParamId: "kieNanoBanana3AspectRatio",
    resolutionParamId: "kieNanoBanana3Resolution",
    fallbackMaxTotalImages: 14,
    fixedSdkParams: { kieNanoBanana3Mode: "generate" },
    uiControls: [backgroundControl("nbBackground")],
    uiControlParamMap: { nbBackground: "kieNanoBanana3Background" },
  },
  {
    id: "kie-seedream-5-5",
    name: "Seedream 5.5",
    pack: p.kieSeedream55Pack,
    sortFamily: "seedream",
    sortVersion: "5.5",
    ratioParamId: "kieSeedream55AspectRatio",
    resolutionParamId: "kieSeedream55Resolution",
    fixedSdkParams: { kieSeedream55Mode: "generate" },
    uiControls: [backgroundControl("seedreamBackground")],
    uiControlParamMap: { seedreamBackground: "kieSeedream55Background" },
  },
  {
    id: "kie-seedream-5-0-flash",
    name: "Seedream 5.0 Flash",
    pack: p.kieSeedream50FlashPack,
    sortFamily: "seedream",
    sortVersion: "5.0-flash",
    ratioParamId: "kieSeedream50FlashAspectRatio",
    resolutionParamId: "kieSeedream50FlashResolution",
    fixedSdkParams: { kieSeedream50FlashMode: "generate" },
  },
  {
    id: "kie-qwen-image-2-1",
    name: "Qwen Image 2.1",
    pack: p.kieQwenImage21Pack,
    sortFamily: "Qwen Image",
    sortVersion: "2.1",
    ratioParamId: "kieQwenImage21AspectRatio",
    resolutionParamId: "kieQwenImage21Resolution",
    fixedSdkParams: {
      kieQwenImage21Transparent: false,
      kieQwenImage21EnhancePrompt: true,
      kieQwenImage21Mask: [],
    },
  },
  {
    id: "kie-kling-image-4-0",
    name: "Kling Image 4.0",
    pack: p.kieKlingImage40Pack,
    sortFamily: "Kling Image",
    sortVersion: "4.0",
    ratioParamId: "kieKlingImage40AspectRatio",
    resolutionParamId: "kieKlingImage40Resolution",
    fixedSdkParams: {
      kieKlingImage40Mode: "generate",
      kieKlingImage40Series: false,
      kieKlingImage40Count: 1,
    },
  },
  {
    id: "kie-minimax-h3-image",
    name: "MiniMax H3 Image",
    pack: p.kieMinimaxH3ImagePack,
    sortFamily: "MiniMax",
    sortVersion: "3",
    ratioParamId: "kieMiniMaxH3ImageAspectRatio",
    resolutionParamId: "kieMiniMaxH3ImageResolution",
    fixedSdkParams: { kieMiniMaxH3ImagePromptExpansion: true },
  },
  {
    id: "kie-flux-3-klein",
    name: "FLUX 3 Klein",
    pack: p.kieFlux3KleinPack,
    sortFamily: "FLUX",
    sortVersion: "3-klein",
    ratioParamId: "kieFlux3KleinAspectRatio",
    resolutionParamId: "kieFlux3KleinResolution",
    fixedSdkParams: {
      kieFlux3KleinCount: 1,
      kieFlux3KleinEnhancePrompt: true,
    },
  },

  // ===== Bailian (2) =====
  {
    id: "bailian-kling-image-4-0",
    name: "Kling Image 4.0",
    pack: p.bailianKlingImage40Pack,
    sortFamily: "Kling Image",
    sortVersion: "4.0",
    ratioParamId: "bailianKlingImage4AspectRatio",
    resolutionParamId: "bailianKlingImage4Resolution",
    fixedSdkParams: {
      bailianKlingImage4ResultType: "single",
      bailianKlingImage4Count: 1,
    },
  },
  {
    id: "bailian-qwen-image-2-1",
    name: "Qwen Image 2.1",
    pack: p.bailianQwenImage21Pack,
    sortFamily: "Qwen Image",
    sortVersion: "2.1",
    ratioParamId: "bailianQwenImage21AspectRatio",
    resolutionParamId: "bailianQwenImage21Resolution",
    fixedSdkParams: {
      bailianQwenImage21Variant: "pro",
      bailianQwenImage21Count: 1,
    },
  },

  // ===== Volcengine (2) =====
  {
    id: "volcengine-seedream-5-5",
    name: "Seedream 5.5",
    pack: p.volcengineSeedream55Pack,
    sortFamily: "seedream",
    sortVersion: "5.5",
    ratioParamId: "volcengineSeedream55AspectRatio",
    resolutionParamId: "volcengineSeedream55Resolution",
    fixedSdkParams: { volcengineSeedream55Mode: "generate" },
    uiControls: [backgroundControl("seedreamBackground")],
    uiControlParamMap: { seedreamBackground: "volcengineSeedream55Background" },
  },
  {
    id: "volcengine-seedream-5-0-flash",
    name: "Seedream 5.0 Flash",
    pack: p.volcengineSeedream50FlashPack,
    sortFamily: "seedream",
    sortVersion: "5.0-flash",
    ratioParamId: "volcengineSeedream50FlashAspectRatio",
    resolutionParamId: "volcengineSeedream50FlashResolution",
    fixedSdkParams: {
      volcengineSeedream50FlashMode: "generate",
      volcengineSeedream50FlashBackground: "opaque",
    },
  },

  // ===== ModelScope (2) =====
  {
    id: "modelscope-qwen-image-2512",
    name: "Qwen Image 2512",
    pack: p.modelscopeQwenImage2512Pack,
    sortFamily: "Qwen Image",
    sortVersion: "2512",
    ratioParamId: "modelscopeImageSize",
    negativePromptParamId: "modelscopeNegativePrompt",
    stepsParamId: "modelscopeSteps",
    fixedSdkParams: {
      resolutionBaseSize: 1024,
      modelscopeSteps: 30,
      modelscopeGuidance: 7.5,
    },
    edit: false,
    generate: true,
  },
  {
    id: "modelscope-qwen-image-edit-2511",
    name: "Qwen Image Edit 2511",
    pack: p.modelscopeQwenImageEdit2511Pack,
    sortFamily: "Qwen Image",
    sortVersion: "2511",
    ratioParamId: "modelscopeImageSize",
    stepsParamId: "modelscopeSteps",
    fixedSdkParams: { modelscopeSteps: 30 },
    edit: true,
    generate: false,
  },
];

export const SDK_024_ENTRIES: readonly Sdk024Entry[] = DEFINITIONS.map(
  (config) => ({
    id: config.id,
    pack: config.pack,
    model: createSdkImageModel(config),
  }),
);

export const SDK_024_MODELS: readonly Model[] = SDK_024_ENTRIES.map(
  (entry) => entry.model,
);
