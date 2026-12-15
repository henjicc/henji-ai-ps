import type { GenPayload } from "../../core/types";
import type { SdkGenerationParams } from "./generation-bindings/shared";
import { getManifestEntryById } from "./model-manifest";
import { resolveSdkSupportedRatios } from "./sdk-ratio-preflight";

export {
  RATIO_STRING_PATTERN,
  resolveSdkSupportedRatios,
  type ResolveSdkSupportedRatiosInput,
} from "./sdk-ratio-preflight";

/** Pure SDK builder preflight: no client, uploads, credentials or network. */
export async function resolveGptImage25Ratios(
  provider: "kie" | "apimart" | "fal" | "grsai",
  payload: GenPayload,
): Promise<string[]> {
  const entry = getManifestEntryById(`${provider}-gpt-image-2-5`);
  const model = entry?.sdkModel;
  if (!entry || !model) {
    throw new Error("GPT Image 2.5 SDK ratio contract is unavailable");
  }
  const params = (await entry.toSdkParams(payload)) as SdkGenerationParams;
  return resolveSdkSupportedRatios({
    sdkModel: model,
    ratioParamId: "gpt25AspectRatio",
    baseParams: params,
    baselineRatio: "smart",
  });
}
