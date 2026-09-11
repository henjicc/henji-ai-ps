import { model as kie } from "@henjicc/ai-sdk/models/kie/gpt-image-2.5";
import { model as apimart } from "@henjicc/ai-sdk/models/apimart/gpt-image-2.5";
import { model as fal } from "@henjicc/ai-sdk/models/fal/gpt-image-2.5";
import { model as grsai } from "@henjicc/ai-sdk/models/grsai/gpt-image-2.5";
import type { GenPayload } from "../../core/types";
import { GPT_IMAGE_25_BINDINGS } from "./generation-bindings/gpt-image-25";

const models = { kie, apimart, fal, grsai };

/** Pure SDK builder preflight: no client, uploads, credentials or network. */
export async function resolveGptImage25Ratios(
  provider: keyof typeof models,
  payload: GenPayload,
): Promise<string[]> {
  const model = models[provider];
  const binding = GPT_IMAGE_25_BINDINGS.find(
    (item) => item.sdkModelId === model.meta.id,
  );
  const definition = model.params.find(
    (param) => param.id === "gpt25AspectRatio",
  );
  const builder = model.request?.builder;
  if (!binding || !builder || !definition || !("options" in definition)) {
    throw new Error("GPT Image 2.5 SDK ratio contract is unavailable");
  }
  const params = await binding.toSdkParams(payload);
  // Validate all non-ratio inputs first; they must never trigger ratio fallback.
  await builder({ ...params, gpt25AspectRatio: "smart" });
  const supported: string[] = [];
  for (const option of definition.options) {
    const ratio = String(option.value);
    if (!/^\d+:\d+$/.test(ratio)) continue;
    try {
      await builder({ ...params, gpt25AspectRatio: ratio });
      supported.push(ratio);
    } catch (error) {
      // SDK 0.4.1 exposes conditional restrictions in its builder, not its
      // static dropdown. Only these exact ratio failures are recoverable.
      if (
        !(error instanceof Error) ||
        (error.message !== `GPT Image 2.5 参数不支持：${ratio}` &&
          error.message !== "该比例与分辨率组合尚无官方像素规格")
      )
        throw error;
    }
  }
  if (!supported.length)
    throw new Error("GPT Image 2.5 SDK has no valid output ratios");
  return supported;
}
