import type {
  GenPayload,
  GenerateOptions,
  Model,
  ModelCapabilities,
  ModelUiControl,
  ModelUiControlOption,
  ModelUiControlValue,
} from "../../core/types";
import type {
  ComfyParamBinding,
  HenjiWorkflowPackage,
} from "../../core/types/comfyui";
import { extractObjectInfoFieldSpec } from "./graph-analyzer";
import { deriveComfyResolutionTiers } from "./vram-budget";

export const COMFY_MODEL_ID_PREFIX = "comfyui:";
export const COMFY_LAYER_CONTROL_PREFIX = "__layer__";

export function toComfyModelId(workflowId: string): string {
  return `${COMFY_MODEL_ID_PREFIX}${workflowId}`;
}

export function isComfyModelId(modelId: string): boolean {
  return modelId.startsWith(COMFY_MODEL_ID_PREFIX);
}

export function extractComfyWorkflowId(modelId: string): string | null {
  if (!isComfyModelId(modelId)) return null;
  const id = modelId.slice(COMFY_MODEL_ID_PREFIX.length).trim();
  return id.length > 0 ? id : null;
}

const FIXED_TASK_ROLES = new Set(["rgba_cutout", "ps_mask", "ps_selection"]);

function hasBuiltInPrompt(pkg: HenjiWorkflowPackage): boolean {
  const target = pkg.binding.inputs.prompt;
  const value = target && pkg.prompt[target.nodeId]?.inputs[target.field];
  if (typeof value !== "string") return false;
  if (target?.field !== "media") return value.trim().length > 0;
  try {
    const parts = (JSON.parse(value) as { prompt?: unknown } | null)?.prompt;
    return (
      Array.isArray(parts) &&
      parts.some((part) => typeof part === "string" && part.trim().length > 0)
    );
  } catch {
    return false;
  }
}

/**
 * Upscale, cutout and mask workflows carry the instruction that makes them work;
 * forcing the user to type a prompt would replace it.
 */
function canUseBuiltInPrompt(pkg: HenjiWorkflowPackage): boolean {
  const { outputs } = pkg.binding;
  const isFixedTask =
    pkg.category === "upscale" ||
    pkg.category === "layer_decomposition" ||
    (outputs.length > 0 &&
      outputs.every((output) => FIXED_TASK_ROLES.has(output.role)));
  return isFixedTask && hasBuiltInPrompt(pkg);
}

/**
 * Dedicated tool-only workflows (`upscale`, `erase`, `outpaint`, `layer_decomposition`)
 * route into their respective Tools panels rather than cluttering the Create tab dropdown,
 * unless they explicitly opt into `edit` / `generate` / `tool` via `supportedModes`.
 */
export function isCreateTabComfyWorkflow(pkg: HenjiWorkflowPackage): boolean {
  const modes =
    pkg.supportedModes && pkg.supportedModes.length > 0
      ? pkg.supportedModes
      : [pkg.category];
  return (
    modes.includes("edit") ||
    modes.includes("generate") ||
    modes.includes("tool")
  );
}

function resolveParamOptions(
  param: ComfyParamBinding,
  objectInfo?: Record<string, unknown>,
): readonly ModelUiControlOption[] | undefined {
  const seen = new Set<string>();
  const options: ModelUiControlOption[] = [];

  const addOption = (value: string, label?: string, missing?: boolean) => {
    if (seen.has(value)) return;
    seen.add(value);
    options.push({
      value,
      label: label ?? value,
      ...(missing ? { missing: true } : {}),
    });
  };

  let hasServerCombo = false;
  if (param.dynamicEnum && objectInfo) {
    const spec = extractObjectInfoFieldSpec(
      objectInfo,
      param.dynamicEnum.classType,
      param.dynamicEnum.inputName,
    );
    if (spec?.kind === "combo") {
      hasServerCombo = true;
      for (const item of spec.options ?? []) {
        addOption(item, item);
      }
    }
  }

  for (const staticOpt of param.options ?? []) {
    addOption(
      staticOpt.value,
      staticOpt.label ?? staticOpt.value,
      hasServerCombo,
    );
  }

  // Always preserve the workflow's default value for single-value pickers/segments,
  // marking it missing when ComfyUI returned a live list that does not contain it.
  if (
    param.type !== "lora_stack" &&
    (param.type === "picker" || param.type === "segments" || param.dynamicEnum) &&
    typeof param.defaultValue === "string" &&
    param.defaultValue.length > 0
  ) {
    addOption(param.defaultValue, param.defaultValue, hasServerCombo);
  }

  return options.length > 0 ? options : undefined;
}

function coerceControlValue(
  param: ComfyParamBinding,
  raw: unknown,
): ModelUiControlValue {
  if (raw === undefined || raw === null) return param.defaultValue;
  if (param.type === "toggle") {
    return Boolean(raw);
  }
  if (param.type === "slider" || param.type === "number") {
    const num = Number(raw);
    if (!Number.isFinite(num)) return param.defaultValue;
    let clamped = num;
    if (param.min !== undefined) clamped = Math.max(param.min, clamped);
    if (param.max !== undefined) clamped = Math.min(param.max, clamped);
    return clamped;
  }
  return String(raw);
}

/**
 * Compiles a dynamic ComfyUI workflow package into a first-class plugin `Model`
 * rendered via the standard `uiControls` and `capabilities` pipeline.
 */
export function compileWorkflowToModel(
  pkg: HenjiWorkflowPackage,
  objectInfo?: Record<string, unknown>,
): Model {
  const refBindings = pkg.binding.inputs.referenceImages ?? [];
  const totalMaxRefs = refBindings.reduce(
    (sum, binding) => sum + Math.max(1, binding.maxCount ?? 1),
    0,
  );
  const modes =
    pkg.supportedModes && pkg.supportedModes.length > 0
      ? pkg.supportedModes
      : [pkg.category];
  const supportsEdit =
    modes.includes("edit") ||
    modes.includes("erase") ||
    modes.includes("upscale") ||
    modes.includes("outpaint") ||
    modes.includes("layer_decomposition") ||
    (modes.includes("tool") && Boolean(pkg.binding.inputs.sourceImage));
  const supportsGenerate =
    modes.includes("generate") ||
    (modes.includes("tool") && !pkg.binding.inputs.sourceImage);

  const resolutionConfig = deriveComfyResolutionTiers(pkg);
  const capabilities: ModelCapabilities = {
    edit: supportsEdit,
    generate: supportsGenerate,
    resolution: Boolean(resolutionConfig && resolutionConfig.tiers.length > 0),
    promptOptional:
      !pkg.binding.inputs.prompt ||
      Boolean(pkg.binding.inputs.prompt.optional) ||
      canUseBuiltInPrompt(pkg),
    negative_prompt: Boolean(pkg.binding.inputs.negativePrompt),
    ref_images: totalMaxRefs > 0,
    ref_images_generate: totalMaxRefs > 0 && supportsGenerate,
    ...(totalMaxRefs > 0 ? { maxRefImages: totalMaxRefs } : {}),
    ...(totalMaxRefs > 0 && supportsGenerate
      ? { maxRefImagesGenerate: totalMaxRefs }
      : {}),
    feather: modes.includes("edit") || modes.includes("erase"),
    auto_size: false,
    multi_image: false,
  };

  const layerControls: ModelUiControl[] = (pkg.binding.inputs.layers ?? []).map(
    (layer) => ({
      id: `${COMFY_LAYER_CONTROL_PREFIX}${layer.id}`,
      labelKey: "",
      label: layer.label,
      type: "layer",
      placement: "primary",
      defaultValue: "",
      layerRequired: layer.required,
    }),
  );

  const paramControls: ModelUiControl[] = pkg.binding.params.map((param) => {
    const options = resolveParamOptions(param, objectInfo);
    return {
      id: param.id,
      labelKey: "",
      label: param.label,
      type: param.type,
      placement: param.placement,
      defaultValue: param.defaultValue,
      ...(param.min !== undefined ? { min: param.min } : {}),
      ...(param.max !== undefined ? { max: param.max } : {}),
      ...(param.step !== undefined ? { step: param.step } : {}),
      ...(param.maxItems !== undefined ? { maxItems: param.maxItems } : {}),
      ...(param.type === "picker" && param.dynamicEnum
        ? { preserveUnknownValue: true }
        : {}),
      ...(options ? { options } : {}),
    };
  });

  const uiControls: readonly ModelUiControl[] = [
    ...layerControls,
    ...paramControls,
  ];

  const defaultParams: Record<string, unknown> = {
    ...(resolutionConfig ? { resolution: resolutionConfig.defaultTier } : {}),
    ...Object.fromEntries(
      uiControls.map((ctrl) => [ctrl.id, ctrl.defaultValue]),
    ),
  };

  return {
    id: toComfyModelId(pkg.id),
    name: pkg.name,
    provider: "ComfyUI",
    providerId: "comfyui",
    sortFamily: "comfyui",
    capabilities,
    ...(resolutionConfig ? { resolutionOptions: resolutionConfig.tiers } : {}),
    defaultParams,
    uiControls,
    createPayload(options: GenerateOptions): GenPayload {
      const comfyParams: Record<string, ModelUiControlValue> = {};
      for (const param of pkg.binding.params) {
        comfyParams[param.id] = coerceControlValue(param, options[param.id]);
      }

      const comfyLayerBindings: Record<string, string> = {};
      for (const layer of pkg.binding.inputs.layers ?? []) {
        const key = `${COMFY_LAYER_CONTROL_PREFIX}${layer.id}`;
        const rawVal = options[key];
        if (typeof rawVal === "string" && rawVal.trim().length > 0) {
          comfyLayerBindings[layer.id] = rawVal.trim();
        }
      }

      const payload: GenPayload = {
        _comfyWorkflowId: pkg.id,
        _comfyIsEditMode: Boolean(options.isEditMode),
        _comfyParams: comfyParams,
        _comfyLayerBindings: comfyLayerBindings,
        prompt: options.prompt ?? "",
        width: options.width,
        height: options.height,
        ...(options.negativePrompt !== undefined
          ? { negativePrompt: options.negativePrompt }
          : {}),
        ...(options.selectionImage
          ? { selectionImage: options.selectionImage }
          : {}),
        ...(options.referenceImages && options.referenceImages.length > 0
          ? { referenceImages: options.referenceImages }
          : {}),
      };

      return payload;
    },
  };
}
