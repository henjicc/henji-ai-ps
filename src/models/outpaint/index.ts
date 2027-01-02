import type { GenerationPack } from "@henjicc/ai-sdk/generation/core";
import type { Model } from "../../core/types";
import { ModelManager } from "../../core/models/model-manager";
import type { SdkGenerationBinding } from "../../infrastructure/ai-sdk/generation-bindings/shared";
import {
  getComfyObjectInfoCache,
  getEnabledComfyWorkflowRecordsByCategory,
} from "../../infrastructure/comfyui/workflow-cache";
import { compileWorkflowToModel } from "../../infrastructure/comfyui/workflow-to-model";
import {
  getExtensionModelsByKind,
  isExtensionProviderEnabled,
  isExtensionProviderId,
} from "../../infrastructure/extensions/runtime";
import { isProviderEnabled } from "../../infrastructure/storage";
import falImageAppsV2Outpaint, {
  FAL_OUTPAINT_LIMITS,
  FAL_OUTPAINT_MODEL_ID,
  falOutpaintGenerationBinding,
  falOutpaintPack,
  normalizeFalOutpaintParams,
  toFalOutpaintSdkParams,
  type NormalizedFalOutpaintParams,
  type OutpaintNativeModel,
  type OutpaintNativeSubmitInput,
} from "./fal-image-apps-v2-outpaint";

export {
  FAL_OUTPAINT_LIMITS,
  FAL_OUTPAINT_MODEL_ID,
  falImageAppsV2Outpaint,
  falOutpaintGenerationBinding,
  falOutpaintPack,
  normalizeFalOutpaintParams,
  toFalOutpaintSdkParams,
  type NormalizedFalOutpaintParams,
  type OutpaintNativeModel,
  type OutpaintNativeSubmitInput,
};

/**
 * Dedicated native outpaint models kept isolated from `MODELS` so they never
 * pollute the Create Tab model dropdown (mirrors `ERASE_MODELS` / `UPSCALE_MODELS`).
 */
export const OUTPAINT_NATIVE_MODELS: readonly OutpaintNativeModel[] = [
  falImageAppsV2Outpaint,
];

/** On-demand SDK packs for dedicated outpaint models (ready for manifest wiring). */
export const PHOTOSHOP_OUTPAINT_PACKS: readonly GenerationPack[] = [
  falOutpaintPack,
];

/** SDK generation bindings for dedicated outpaint models (ready for manifest wiring). */
export const OUTPAINT_GENERATION_BINDINGS: readonly SdkGenerationBinding[] = [
  falOutpaintGenerationBinding,
];

/** Vector-only models cannot perform raster canvas outpainting. */
export const OUTPAINT_EXCLUDED_VECTOR_MODEL_IDS: ReadonlySet<string> = new Set([
  "fal-unlimited-svg",
  "fal-recraft-vectorize-pro",
  "fal-recraft-v4-1-vector",
  "fal-ideogram-vector",
]);

export type OutpaintSelectableModelKind =
  | "native-outpaint"
  | "edit-model"
  | "comfyui-workflow";

export interface OutpaintSelectableModel {
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly providerId: string;
  readonly kind: OutpaintSelectableModelKind;
  readonly isNativeOutpaint: boolean;
  readonly isComfyUi: boolean;
  readonly promptOptional: boolean;
  readonly hidden: boolean;
  readonly nativeModel?: OutpaintNativeModel;
  readonly editModel?: Model;
}

export interface ListOutpaintModelsOptions {
  /** Include models hidden in Settings (defaults to false, matching Create Tab). */
  includeHidden?: boolean;
  /** Optional explicit enabled-provider whitelist (e.g. providers with valid API keys). */
  enabledProviderIds?: ReadonlySet<string>;
}

function isComfyModel(model: Model): boolean {
  const providerId = (model.providerId || model.provider).toLowerCase();
  return providerId === "comfyui" || model.id.startsWith("comfyui:");
}

function isProviderAllowed(
  providerId: string,
  enabledProviderIds?: ReadonlySet<string>,
): boolean {
  const normalized = providerId.toLowerCase();
  if (enabledProviderIds) {
    return enabledProviderIds.has(normalized);
  }
  if (isExtensionProviderId(normalized)) {
    return isExtensionProviderEnabled(normalized);
  }
  return isProviderEnabled(normalized);
}

export function isNativeOutpaintModelId(id: string): boolean {
  return OUTPAINT_NATIVE_MODELS.some((model) => model.id === id);
}

export function findOutpaintNativeModelById(
  id: string,
): OutpaintNativeModel | undefined {
  return OUTPAINT_NATIVE_MODELS.find((model) => model.id === id);
}

export function getOutpaintNativeModels(
  enabledProviderIds?: ReadonlySet<string>,
): OutpaintNativeModel[] {
  return OUTPAINT_NATIVE_MODELS.filter((model) =>
    isProviderAllowed(model.providerId || model.provider, enabledProviderIds),
  );
}

export function getOutpaintNativeModel(
  id: string,
  enabledProviderIds?: ReadonlySet<string>,
): OutpaintNativeModel | undefined {
  return getOutpaintNativeModels(enabledProviderIds).find(
    (model) => model.id === id,
  );
}

/**
 * Determine whether a general registered model (cloud SDK edit model or local
 * ComfyUI dual-mode workflow) is eligible for the Outpaint tool:
 * - Must support edit mode (`capabilities.edit !== false`)
 * - Must not be a vector-only model
 */
export function isOutpaintEligibleEditModel(model: Model): boolean {
  if (OUTPAINT_EXCLUDED_VECTOR_MODEL_IDS.has(model.id)) {
    return false;
  }
  const providerId = (model.providerId || model.provider).toLowerCase();
  if (providerId === "runninghub" || model.id.startsWith("runninghub:")) {
    return false;
  }
  return model.capabilities?.edit !== false;
}

/**
 * List every model usable in the Outpaint tool:
 * 1. Dedicated native outpaint models (e.g. `fal-image-apps-v2-outpaint`)
 * 2. All enabled `editEnabled` non-vector cloud edit models
 * 3. All enabled local ComfyUI dual-mode workflows (`capabilities.edit !== false`)
 */
export function getOutpaintSelectableModels(
  options: ListOutpaintModelsOptions = {},
): OutpaintSelectableModel[] {
  const { includeHidden = false, enabledProviderIds } = options;
  const nativeEntries: OutpaintSelectableModel[] = getOutpaintNativeModels(
    enabledProviderIds,
  ).map((model) => ({
    id: model.id,
    name: model.name,
    provider: model.provider,
    providerId: model.providerId.toLowerCase(),
    kind: "native-outpaint",
    isNativeOutpaint: true,
    isComfyUi: false,
    promptOptional: model.capabilities.promptOptional,
    hidden: false,
    nativeModel: model,
  }));

  const seen = new Set(nativeEntries.map((item) => item.id));
  const comfyOutpaintEntries: OutpaintSelectableModel[] = [];
  if (isProviderAllowed("comfyui", enabledProviderIds)) {
    const objectInfo = getComfyObjectInfoCache();
    for (const rec of getEnabledComfyWorkflowRecordsByCategory("outpaint")) {
      const compiled = compileWorkflowToModel(rec.pkg, objectInfo);
      if (seen.has(compiled.id)) continue;
      const hidden = ModelManager.isModelHidden(compiled.id);
      if (!includeHidden && hidden) continue;
      seen.add(compiled.id);
      comfyOutpaintEntries.push({
        id: compiled.id,
        name: compiled.name,
        provider: compiled.provider,
        providerId: "comfyui",
        kind: "comfyui-workflow",
        isNativeOutpaint: false,
        isComfyUi: true,
        promptOptional: Boolean(
          compiled.capabilities?.promptOptionalEdit ??
            compiled.capabilities?.promptOptional,
        ),
        hidden,
        editModel: compiled,
      });
    }
  }

  const extOutpaintEntries: OutpaintSelectableModel[] = [];
  for (const entry of getExtensionModelsByKind("outpaint", { includeHidden })) {
    if (!isProviderAllowed(entry.providerId, enabledProviderIds)) continue;
    if (seen.has(entry.id)) continue;
    const hidden = ModelManager.isModelHidden(entry.id);
    if (!includeHidden && hidden) continue;
    seen.add(entry.id);
    extOutpaintEntries.push({
      id: entry.id,
      name: entry.name,
      provider: entry.providerName,
      providerId: entry.providerId,
      kind: "edit-model",
      isNativeOutpaint: false,
      isComfyUi: false,
      promptOptional: Boolean(
        entry.model.capabilities?.promptOptionalEdit ??
          entry.model.capabilities?.promptOptional,
      ),
      hidden,
      editModel: entry.model,
    });
  }

  const baseModels = enabledProviderIds
    ? ModelManager.getAllModels().filter((model) =>
        isProviderAllowed(
          model.providerId || model.provider,
          enabledProviderIds,
        ),
      )
    : ModelManager.getModelsForEnabledProviders();

  const editEntries: OutpaintSelectableModel[] = [];
  for (const model of baseModels) {
    if (seen.has(model.id)) continue;
    if (!isOutpaintEligibleEditModel(model)) continue;
    const hidden = ModelManager.isModelHidden(model.id);
    if (!includeHidden && hidden) continue;

    const comfy = isComfyModel(model);
    const providerId = (model.providerId || model.provider).toLowerCase();
    seen.add(model.id);
    editEntries.push({
      id: model.id,
      name: model.name,
      provider: model.provider,
      providerId,
      kind: comfy ? "comfyui-workflow" : "edit-model",
      isNativeOutpaint: false,
      isComfyUi: comfy,
      promptOptional: Boolean(
        model.capabilities?.promptOptionalEdit ??
          model.capabilities?.promptOptional,
      ),
      hidden,
      editModel: model,
    });
  }

  return [
    ...nativeEntries,
    ...comfyOutpaintEntries,
    ...extOutpaintEntries,
    ...editEntries,
  ];
}

export function findOutpaintSelectableModel(
  id: string,
  options?: ListOutpaintModelsOptions,
): OutpaintSelectableModel | undefined {
  return getOutpaintSelectableModels(options).find((item) => item.id === id);
}

export function getDefaultOutpaintModel(
  options?: ListOutpaintModelsOptions,
): OutpaintSelectableModel | undefined {
  return getOutpaintSelectableModels(options)[0];
}
