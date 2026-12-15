import type { Model } from "../../core/types";
import { getManifestEntryById } from "../../infrastructure/ai-sdk/model-manifest";
import { resolveSdkSupportedRatios } from "../../infrastructure/ai-sdk/sdk-ratio-preflight";
import type { SdkGenerationParams } from "../../infrastructure/ai-sdk/generation-bindings/shared";
import { closestRatio, collectInputImages } from "../shared/provider-model";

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

function normalizeResolution(resolution: string | undefined): string {
  return resolution === "1K" || resolution === "4K" ? resolution : "2K";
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
    const aspectRatio =
      options.resolvedAspectRatio ||
      closestRatio(options.width, options.height, SUPPORTED_RATIOS);
    const normalizedResolution = normalizeResolution(options.resolution);
    const imagesToUpload = options.isEditMode
      ? collectInputImages(options, 16)
      : [];

    console.log(
      `[KIE-GPT2] Payload created: mode=${options.isEditMode ? "edit" : "generate"}, ratio=${aspectRatio}, resolution=${normalizedResolution}, images=${imagesToUpload.length}`,
    );

    return {
      prompt: options.prompt,
      aspectRatio,
      resolution: normalizedResolution,
      ...(imagesToUpload.length > 0
        ? { _imagesToUpload: imagesToUpload }
        : {}),
    };
  },

  resolveSupportedRatios: async (options) => {
    const entry = getManifestEntryById("kie-gpt-image-2");
    if (!entry) {
      throw new Error("KIE GPT Image 2 SDK ratio contract is unavailable");
    }
    const payload = model.createPayload({
      ...options,
      selectionImage: options.isEditMode
        ? (options.selectionImage ?? "https://preflight.local/selection.png")
        : null,
      resolvedAspectRatio: "1:1",
    });
    const baseParams = (await entry.toSdkParams(payload)) as SdkGenerationParams;
    return resolveSdkSupportedRatios({
      sdkModel: entry.sdkModel,
      ratioParamId: "kieGptImage2AspectRatio",
      baseParams,
      baselineRatio: "smart",
    });
  },
};

export default model;
