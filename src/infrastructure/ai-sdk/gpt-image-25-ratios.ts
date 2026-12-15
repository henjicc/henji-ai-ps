import type { GenPayload } from "../../core/types";
import { getManifestEntryById } from "./model-manifest";

/** Pure SDK builder preflight: no client, uploads, credentials or network. */
export async function resolveGptImage25Ratios(
  provider: "kie" | "apimart" | "fal" | "grsai",
  payload: GenPayload,
): Promise<string[]> {
  const entry = getManifestEntryById(`${provider}-gpt-image-2-5`);
  const model = entry?.sdkModel;
  const definition = model?.params.find(
    (param) => param.id === "gpt25AspectRatio",
  );
  const builder = model?.request?.builder;
  if (!entry || !builder || !definition || !("options" in definition)) {
    throw new Error("GPT Image 2.5 SDK ratio contract is unavailable");
  }
  const params = await entry.toSdkParams(payload);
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
      // Only these exact SDK conditional ratio failures are recoverable.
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
