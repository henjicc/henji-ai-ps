import { getDefaultSdkGenerationBridge } from "../../../../infrastructure/ai-sdk/generation-client";
import {
  assertProviderEnabledForSubmission,
  assertProviderReadyForSubmission,
} from "../../../../infrastructure/ai-sdk/provider-policy";
import {
  getUpscaleModel,
  normalizeUpscaleParams,
} from "../../../../infrastructure/ai-sdk/upscale-models";
import {
  encodedMediaFromDataUrl,
  executeComfyToolWorkflow,
  isComfyModelId,
} from "../../../../infrastructure/comfyui";
import {
  assertExtensionModelEnabled,
  executeExtensionImageGeneration,
  isExtensionModelId,
} from "../../../../infrastructure/extensions/runtime";
import { getComfyUiConfig } from "../../../../infrastructure/storage";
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
  const isExtension = isExtensionModelId(options.modelId);
  const extEntry = isExtension
    ? assertExtensionModelEnabled(options.modelId, { kind: "upscale" })
    : undefined;
  const model = getUpscaleModel(options.modelId);
  const params = normalizeUpscaleParams(model.id, options.params);
  const isComfy = isComfyModelId(model.id);
  if (isExtension) {
    // Already validated via assertExtensionModelEnabled above; skip built-in SDK checks.
  } else if (isComfy) {
    if (!getComfyUiConfig().enabled) {
      throw new Error(t("comfy_error_disabled"));
    }
  } else {
    await assertProviderReadyForSubmission(model.providerId, {
      missingKeyMessage: t("upscale_missing_key"),
    });
  }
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
  if (isExtension) {
    assertExtensionModelEnabled(model.id, { kind: "upscale" });
  } else if (!isComfy) {
    assertProviderEnabledForSubmission(model.providerId);
  }
  options.onStage("generate");
  const requestId =
    options.requestId ??
    `upscale-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const comfyParams: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(params)) {
    if (
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "boolean"
    ) {
      comfyParams[k] = v;
    }
  }
  const urls = isExtension
    ? await executeExtensionImageGeneration(
        model.id,
        {
          prompt: "",
          _imagesToUpload: [image],
          _extTask: "upscale",
          _extIsEditMode: true,
          _extWidth: source.bounds?.width ?? source.width,
          _extHeight: source.bounds?.height ?? source.height,
          _extRawOptions: {
            ...(extEntry?.spec.defaultParams ?? {}),
            ...params,
          },
        },
        {
          requestId,
          isCancelled: options.isCancelled,
        },
      )
    : isComfy
      ? (
          await executeComfyToolWorkflow({
            modelId: model.id,
            requestId,
            sourceMedia: encodedMediaFromDataUrl(image),
            width: source.bounds?.width ?? source.width,
            height: source.bounds?.height ?? source.height,
            comfyParams,
            isCancelled: options.isCancelled,
            onPending: options.onPending,
          })
        ).resultUrls
      : await getDefaultSdkGenerationBridge().generate({
          legacyModelId: model.id,
          requestId,
          onPending: options.onPending,
          payload: { upscaleParams: params, _imagesToUpload: [image] },
          isCancelled: options.isCancelled,
        });
  check();
  if (!urls[0]) throw new Error(t("upscale_empty_result"));
  return { url: urls[0], source, name: `${model.name} - ${t("tool_upscale")}` };
}
