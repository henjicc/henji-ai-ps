import type { GenerationPack } from "@henjicc/ai-sdk/generation/core";
import type { SdkGenerationParams } from "./generation-bindings/shared";

type SdkModel = GenerationPack["models"][number];

export const RATIO_STRING_PATTERN = /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/;

export interface ResolveSdkSupportedRatiosInput {
  sdkModel: SdkModel;
  ratioParamId: string;
  baseParams: SdkGenerationParams;
  baselineRatio?: string;
}

/**
 * Pure SDK builder preflight: validates all non-ratio parameters via a baseline
 * value ("smart"/"auto") first, then probes each ratio option directly against
 * the SDK builder without relying on brittle hardcoded error messages.
 */
export async function resolveSdkSupportedRatios(
  input: ResolveSdkSupportedRatiosInput,
): Promise<string[]> {
  const { sdkModel, ratioParamId, baseParams } = input;
  const definition = sdkModel.params.find((param) => param.id === ratioParamId);
  const builder = sdkModel.request?.builder;
  if (!builder || !definition || !("options" in definition)) {
    throw new Error(`SDK ratio contract unavailable for ${sdkModel.meta.id}`);
  }
  const optionValues = definition.options.map((option) => String(option.value));
  const baseline =
    input.baselineRatio ??
    (optionValues.includes("smart")
      ? "smart"
      : optionValues.includes("auto")
        ? "auto"
        : undefined);

  // Validate all non-ratio inputs first so broken prompts/variants/counts
  // propagate instead of being masked as unsupported ratios.
  if (baseline) {
    await builder({ ...baseParams, [ratioParamId]: baseline });
  }

  const supported: string[] = [];
  for (const ratio of optionValues) {
    if (!RATIO_STRING_PATTERN.test(ratio)) continue;
    try {
      await builder({ ...baseParams, [ratioParamId]: ratio });
      supported.push(ratio);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error instanceof TypeError ||
        error instanceof ReferenceError ||
        error instanceof RangeError
      ) {
        throw error;
      }
    }
  }
  if (!supported.length) {
    throw new Error(
      `SDK model ${sdkModel.meta.id} has no valid output ratios for current settings`,
    );
  }
  return supported;
}
