import type { GenerationPack } from "@henjicc/ai-sdk/generation/core";
import type {
  GenerateOptions,
  Model,
  ModelCapabilities,
  ModelUiControl,
} from "../../core/types";
import { closestRatio, collectInputImages } from "./provider-model";
import { RATIO_STRING_PATTERN } from "../../infrastructure/ai-sdk/sdk-ratio-preflight";

type SdkModel = GenerationPack["models"][number];

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  apimart: "APIMart",
  kie: "KIE",
  volcengine: "Volcengine",
  bailian: "Bailian",
  fal: "Fal",
  grsai: "Grsai",
  modelscope: "ModelScope",
};

const RATIO_PATTERN = RATIO_STRING_PATTERN;

export interface SdkImageModelConfig {
  readonly id: string;
  readonly name: string;
  readonly pack: GenerationPack;
  readonly provider?: string;
  readonly sortFamily?: string;
  readonly sortVersion?: string;
  /** SDK param ID carrying aspect ratio (e.g. "gpt26AspectRatio"). */
  readonly ratioParamId?: string;
  /** Explicit supported ratios override (otherwise derived from ratioParamId options). */
  readonly supportedRatios?: readonly string[];
  /** SDK param ID carrying resolution (e.g. "gpt26Resolution"). */
  readonly resolutionParamId?: string;
  /** Explicit resolution options override (otherwise derived from resolutionParamId options). */
  readonly resolutionOptions?: readonly string[];
  /** Explicit default resolution override. */
  readonly defaultResolution?: string;
  /** Fallback max total input images when SDK `inputLimits.images.max` is omitted. */
  readonly fallbackMaxTotalImages?: number;
  /** Force edit capability on/off (default derived from SDK tags & inputLimits). */
  readonly edit?: boolean;
  /** Force generate capability on/off (default derived from SDK tags & inputLimits). */
  readonly generate?: boolean;
  /** Optional negative prompt SDK param ID (exposes standard negative prompt control). */
  readonly negativePromptParamId?: string;
  /** Optional steps SDK param ID (exposes standard steps control). */
  readonly stepsParamId?: string;
  /** Optional model-specific UI controls rendered by shared Edit/Generate panels. */
  readonly uiControls?: readonly ModelUiControl[];
  /** Map from UI control ID -> SDK param ID. */
  readonly uiControlParamMap?: Readonly<Record<string, string>>;
  /** Fixed SDK params injected into every request (e.g. locking bitmap output/mode). */
  readonly fixedSdkParams?: Readonly<Record<string, unknown>>;
  /** Optional custom SDK param post-processor for model-specific rules. */
  readonly refineSdkParams?: (
    sdkParams: Record<string, unknown>,
    options: GenerateOptions,
  ) => Record<string, unknown>;
  /** Optional conditional ratio preflight resolver (e.g. GPT Image 2.6). */
  readonly resolveSupportedRatios?: (
    options: GenerateOptions,
    sdkModel: SdkModel,
    toSdkParams: (options: GenerateOptions) => Record<string, unknown>,
  ) => Promise<string[]>;
  /** Optional capability overrides. */
  readonly capabilities?: Partial<ModelCapabilities>;
  /** Optional max pixel edge for selection capture input images. */
  readonly maxInputImageDimension?: number;
}

function readDropdownValues(
  sdkModel: SdkModel,
  paramId: string | undefined,
): string[] {
  if (!paramId) return [];
  const param = sdkModel.params.find((item) => item.id === paramId);
  if (!param || !("options" in param) || !Array.isArray(param.options)) {
    return [];
  }
  return param.options
    .filter((option) => !("disabled" in option && option.disabled))
    .map((option) => String(option.value));
}

function readParamDefault(
  sdkModel: SdkModel,
  paramId: string | undefined,
): unknown {
  if (!paramId) return undefined;
  return sdkModel.params.find((item) => item.id === paramId)?.default;
}

/**
 * Single-point declarative factory that derives a Photoshop `Model` directly
 * from an explicit `@henjicc/ai-sdk` `GenerationPack`, emitting `_sdkParams`
 * without redundant fake provider payload shells.
 */
export function createSdkImageModel(config: SdkImageModelConfig): Model {
  const sdkModel = config.pack.models[0];
  if (!sdkModel) {
    throw new Error(`SDK pack for ${config.id} has no model definition`);
  }
  const providerId = sdkModel.meta.provider.toLowerCase();
  const provider =
    config.provider ?? PROVIDER_DISPLAY_NAMES[providerId] ?? sdkModel.meta.provider;
  const tags = sdkModel.meta.tags ?? [];
  const rawLimits =
    typeof sdkModel.inputLimits === "function"
      ? sdkModel.inputLimits({})
      : sdkModel.inputLimits;
  const imageLimitMax = rawLimits?.images?.max;
  const imageLimitMin = rawLimits?.images?.min ?? 0;

  const canEdit =
    config.edit ??
    (tags.includes("image-to-image") && imageLimitMax !== 0);
  const canGenerate =
    config.generate ??
    (tags.includes("text-to-image") && imageLimitMin === 0);

  const maxTotalImages =
    imageLimitMax !== undefined
      ? imageLimitMax
      : canEdit
        ? (config.fallbackMaxTotalImages ?? 14)
        : 0;

  const ratios = config.supportedRatios
    ? [...config.supportedRatios]
    : readDropdownValues(sdkModel, config.ratioParamId).filter((value) =>
        RATIO_PATTERN.test(value),
      );

  const resolutionOptions = config.resolutionOptions
    ? [...config.resolutionOptions]
    : readDropdownValues(sdkModel, config.resolutionParamId);

  const defaultResolution =
    config.defaultResolution ??
    (typeof readParamDefault(sdkModel, config.resolutionParamId) === "string"
      ? String(readParamDefault(sdkModel, config.resolutionParamId))
      : resolutionOptions[0]);

  const supportsRefEdit = canEdit && maxTotalImages > 1;
  const supportsRefGenerate = canGenerate && maxTotalImages > 0;

  const capabilities: ModelCapabilities = {
    auto_size: false,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    ref_images: supportsRefEdit,
    ref_images_generate: supportsRefGenerate,
    maxRefImages: supportsRefEdit ? maxTotalImages - 1 : 0,
    maxRefImagesGenerate: supportsRefGenerate ? maxTotalImages : 0,
    resolution: resolutionOptions.length > 0,
    negative_prompt: Boolean(config.negativePromptParamId),
    steps: Boolean(config.stepsParamId),
    forceRatioLimit: ratios.length > 0,
    useModelRatios: ratios.length > 0,
    edit: canEdit,
    generate: canGenerate,
    ...config.capabilities,
  };

  const defaultParams: Record<string, unknown> = {};
  if (defaultResolution) {
    defaultParams.resolution = defaultResolution;
  }

  const buildSdkParams = (options: GenerateOptions): Record<string, unknown> => {
    const sdkParams: Record<string, unknown> = {
      prompt: options.prompt,
      ...(config.fixedSdkParams ?? {}),
    };

    if (config.ratioParamId && ratios.length > 0) {
      const aspectRatio =
        options.resolvedAspectRatio ||
        closestRatio(options.width, options.height, ratios);
      sdkParams[config.ratioParamId] = aspectRatio;
    }

    if (config.resolutionParamId && resolutionOptions.length > 0) {
      const candidate = options.resolution || defaultResolution;
      sdkParams[config.resolutionParamId] =
        candidate && resolutionOptions.includes(candidate)
          ? candidate
          : defaultResolution;
    }

    if (config.negativePromptParamId) {
      sdkParams[config.negativePromptParamId] = options.negativePrompt ?? "";
    }

    if (config.stepsParamId && options.steps !== undefined) {
      sdkParams[config.stepsParamId] = options.steps;
    }

    if (config.uiControls && config.uiControlParamMap) {
      for (const control of config.uiControls) {
        const sdkParamId = config.uiControlParamMap[control.id];
        if (!sdkParamId) continue;
        const value = options[control.id];
        sdkParams[sdkParamId] =
          value !== undefined ? value : control.defaultValue;
      }
    }

    const images =
      maxTotalImages > 0 ? collectInputImages(options, maxTotalImages) : [];
    if (images.length > 0) {
      sdkParams.uploadedFilePaths = images;
    }

    return config.refineSdkParams
      ? config.refineSdkParams(sdkParams, options)
      : sdkParams;
  };

  const model: Model = {
    id: config.id,
    name: config.name,
    provider,
    providerId,
    sortFamily: config.sortFamily ?? sdkModel.meta.seriesId,
    sortVersion:
      config.sortVersion ??
      (sdkModel.meta.seriesRank !== undefined
        ? String(sdkModel.meta.seriesRank)
        : undefined),
    capabilities,
    ...(ratios.length > 0 ? { supportedRatios: ratios } : {}),
    ...(resolutionOptions.length > 0 ? { resolutionOptions } : {}),
    ...(Object.keys(defaultParams).length > 0 ? { defaultParams } : {}),
    ...(config.uiControls?.length ? { uiControls: config.uiControls } : {}),
    ...(config.maxInputImageDimension
      ? { maxInputImageDimension: config.maxInputImageDimension }
      : {}),
    createPayload(options) {
      const sdkParams = buildSdkParams(options);
      const images = Array.isArray(sdkParams.uploadedFilePaths)
        ? (sdkParams.uploadedFilePaths as string[])
        : [];
      return {
        prompt: options.prompt,
        ...(config.ratioParamId && typeof sdkParams[config.ratioParamId] === "string"
          ? { aspectRatio: sdkParams[config.ratioParamId] as string }
          : {}),
        ...(config.resolutionParamId &&
        typeof sdkParams[config.resolutionParamId] === "string"
          ? { resolution: sdkParams[config.resolutionParamId] as string }
          : {}),
        _sdkParams: sdkParams,
        ...(images.length > 0 ? { _imagesToUpload: images } : {}),
      };
    },
  };

  if (config.resolveSupportedRatios) {
    const resolver = config.resolveSupportedRatios;
    model.resolveSupportedRatios = (options) =>
      resolver(options, sdkModel, buildSdkParams);
  }

  return model;
}
