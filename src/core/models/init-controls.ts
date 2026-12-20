import type { Model } from "../types";
import {
  getEffectiveModelSettings,
  resolveEffectiveResolution,
} from "./model-channel";
import {
  initModelUiControlValues,
  type GenControls,
} from "./model-ui-controls";

/** Build initial control values for a model from its defaults + paramLimits. */
export function initControls(
  model: Model,
  isEditMode = false,
  hasImageInputs = isEditMode,
): GenControls {
  const settings = getEffectiveModelSettings(
    model,
    undefined,
    isEditMode,
    hasImageInputs,
  );
  const dp = settings.defaultParams;
  const pl = model.paramLimits || {};
  return {
    channel: settings.channel?.id,
    optimizePrompt: "disabled",
    autoSizeMode: null,
    resolution:
      (resolveEffectiveResolution(settings) as GenControls["resolution"]) ||
      "2K",
    qualityHigh: dp.quality === "high",
    qualitySelect: (dp.quality as string) || "auto",
    negativePrompt: (dp.negativePrompt as string) || "",
    steps: (dp.steps as number) ?? pl.steps?.default ?? 30,
    maxSize: (dp.maxSize as number) ?? pl.maxSize?.default ?? 2048,
    googleSearch: Boolean(dp.googleSearch),
    quantity: (dp.quantity as number) || 1,
    modelParams: initModelUiControlValues(model, {
      isEditMode,
      hasImageInputs,
    }),
  };
}
