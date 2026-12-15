import { getDefaultSdkGenerationBridge } from "../../../../infrastructure/ai-sdk/generation-client";
import {
  assertProviderEnabledForSubmission,
  assertProviderReadyForSubmission,
} from "../../../../infrastructure/ai-sdk/provider-policy";
import {
  getUpscaleModel,
  normalizeUpscaleParams,
} from "../../../../infrastructure/ai-sdk/upscale-models";
import { captureUpscaleSource } from "../../../../photoshop/queries/upscale-source";
import type { DocumentTargetSnapshot } from "../../../../photoshop/queries/document-identity";
import { t } from "../../../../i18n";
import type { UpscaleResult } from "../../../../store/upscale-store";
import type { GenerationCheckpoint } from "../../../../core/types/generation-checkpoint";
export { placeUpscaleResult } from "../../../../photoshop/commands/upscale-result";

export async function runUpscale(options: {
  requestId?: string;
  targetDocument?: DocumentTargetSnapshot;
  onPending?: (checkpoint: GenerationCheckpoint) => Promise<void>;
  onCaptured?: (source: UpscaleResult["source"]) => void;
  modelId: string;
  params: Record<string, unknown>;
  isCancelled: () => boolean;
  onStage: (stage: "capture" | "generate") => void;
}): Promise<UpscaleResult> {
  const model = getUpscaleModel(options.modelId);
  const params = normalizeUpscaleParams(model.id, options.params);
  await assertProviderReadyForSubmission(model.providerId, {
    missingKeyMessage: t("upscale_missing_key"),
  });
  const check = () => {
    if (options.isCancelled()) throw new Error("Cancelled");
  };
  check();
  options.onStage("capture");
  const { source, image } = await captureUpscaleSource(
    options.isCancelled,
    options.targetDocument,
  );
  options.onCaptured?.(source);
  check();
  assertProviderEnabledForSubmission(model.providerId);
  options.onStage("generate");
  const urls = await getDefaultSdkGenerationBridge().generate({
    legacyModelId: model.id,
    requestId:
      options.requestId ??
      `upscale-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    onPending: options.onPending,
    payload: { upscaleParams: params, _imagesToUpload: [image] },
    isCancelled: options.isCancelled,
  });
  check();
  if (!urls[0]) throw new Error(t("upscale_empty_result"));
  return { url: urls[0], source, name: `${model.name} - ${t("tool_upscale")}` };
}
