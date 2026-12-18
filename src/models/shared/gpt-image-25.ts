import type { Model, ModelUiControl } from "../../core/types";
import { resolveGptImage25Ratios } from "../../infrastructure/ai-sdk/gpt-image-25-ratios";
import {
  closestRatio,
  collectInputImages,
  imageCapabilities,
} from "./provider-model";

type Provider = "kie" | "apimart" | "fal" | "grsai";
const RATIOS = [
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
  "21:9",
  "9:21",
];
// Keep the ratio picker valid across all three resolution settings.
const KIE_RATIOS = ["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"];
const EXT_RATIOS = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "5:4",
  "4:5",
  "21:9",
];
const PROVIDERS = {
  kie: "KIE",
  apimart: "APIMart",
  fal: "Fal",
  grsai: "Grsai",
};
const qualityOptions = (values: string[]) =>
  values.map((value) => ({ value, labelKey: `option_quality_${value}` }));

export function createGptImage25Model(provider: Provider): Model {
  const isGrsai = provider === "grsai";
  const ratios =
    provider === "kie"
      ? KIE_RATIOS
      : provider === "apimart"
        ? EXT_RATIOS
        : RATIOS;
  const controls: ModelUiControl[] = [];
  if (!isGrsai) {
    controls.push({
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
    });
    if (provider !== "kie")
      controls.push({
        id: "gptQuality",
        labelKey: "label_quality",
        type: "picker",
        placement: "primary",
        defaultValue: provider === "fal" ? "high" : "medium",
        options: () =>
          qualityOptions(["auto", "low", "medium", "high", "xhigh", "max"]),
        visibleWhen: (values) =>
          provider !== "apimart" || values.gptChannel === "official",
      });
  }
  if (provider === "apimart")
    controls.push({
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
    });
  if (!isGrsai) {
    controls.push({
      id: "gptBackground",
      labelKey: "label_gpt_background",
      type: "picker",
      placement: "advanced",
      defaultValue: "auto",
      options: ["auto", "opaque", "transparent"].map((value) => ({
        value,
        labelKey: `option_background_${value}`,
      })),
      visibleWhen: (values) =>
        provider !== "apimart" || values.gptChannel === "official",
    });
  }
  if (provider === "apimart" || provider === "fal")
    controls.push({
      id: "gptCount",
      labelKey: "label_gpt_count",
      type: "slider",
      placement: "advanced",
      defaultValue: 1,
      min: 1,
      max: provider === "fal" ? 10 : 4,
      step: 1,
    });

  const model: Model = {
    id: `${provider}-gpt-image-2-5`,
    name: "GPT Image 2.5",
    provider: PROVIDERS[provider],
    providerId: provider,
    sortFamily: "GPT Image",
    sortVersion: "2.5",
    capabilities: imageCapabilities(16, isGrsai ? {} : { resolution: true }),
    supportedRatios: ratios,
    ...(isGrsai
      ? {}
      : {
          resolutionOptions: ["1K", "2K", "4K"],
          defaultParams: { resolution: "1K" },
        }),
    uiControls: controls,
    createPayload(options) {
      if (isGrsai) {
        return {
          prompt: options.prompt,
          aspectRatio:
            options.resolvedAspectRatio ||
            closestRatio(options.width, options.height, ratios),
          variant: "standard",
          _imagesToUpload: collectInputImages(options, 16),
        };
      }
      return {
        prompt: options.prompt,
        aspectRatio:
          options.resolvedAspectRatio ||
          closestRatio(options.width, options.height, ratios),
        resolution: options.resolution || "1K",
        variant:
          typeof options.gptVariant === "string" ? options.gptVariant : "flare",
        channel:
          typeof options.gptChannel === "string" ? options.gptChannel : "ext",
        quality:
          typeof options.gptQuality === "string"
            ? options.gptQuality
            : provider === "fal"
              ? "high"
              : "medium",
        background:
          typeof options.gptBackground === "string"
            ? options.gptBackground
            : "auto",
        count: typeof options.gptCount === "number" ? options.gptCount : 1,
        _imagesToUpload: collectInputImages(options, 16),
      };
    },
  };
  model.resolveSupportedRatios = (options) =>
    resolveGptImage25Ratios(provider, model.createPayload(options));
  return model;
}
