import { pack as seedvr2 } from "@henjicc/ai-sdk/models/fal/seedvr2-image-upscale";
import { pack as topaz } from "@henjicc/ai-sdk/models/fal/topaz-image-upscale";
import { pack as transparent } from "@henjicc/ai-sdk/models/fal/topaz-transparent-upscale";
import { pack as bria } from "@henjicc/ai-sdk/models/fal/bria-creative-upscale";
import { pack as ideogram } from "@henjicc/ai-sdk/models/fal/ideogram-upscale";
import { pack as briaExact } from "@henjicc/ai-sdk/models/fal/bria-upscale-exact";
import { pack as kandinskySr2 } from "@henjicc/ai-sdk/models/fal/kandinsky-image-sr-2";
import type { ModelUiControl, ModelUiControlValue } from "../../core/types";
import {
  findComfyWorkflowRecordByModelId,
  getComfyObjectInfoCache,
  getEnabledComfyWorkflowRecordsByCategory,
} from "../comfyui/workflow-cache";
import type { ComfyWorkflowRecord } from "../comfyui/workflow-repository";
import {
  compileWorkflowToModel,
  isComfyModelId,
  toComfyModelId,
} from "../comfyui/workflow-to-model";
import {
  findExtensionModelById,
  getExtensionModelsByKind,
  isExtensionModelId,
  type ExtensionRegisteredModel,
} from "../extensions/runtime";
import { isProviderEnabled } from "../storage";
import type { SdkGenerationParams } from "./generation-bindings/shared";

export const PHOTOSHOP_UPSCALE_PACKS = [
  seedvr2,
  topaz,
  transparent,
  bria,
  ideogram,
  briaExact,
  kandinskySr2,
];
const names = [
  "SeedVR2",
  "Topaz",
  "Topaz Transparent",
  "Bria Creative",
  "Ideogram",
  "Bria Exact",
  "Kandinsky SR 2",
];

export interface UpscaleParamDescriptor {
  id: string;
  transferKey?: string;
  label?: string;
  type: "dropdown" | "number" | "switch" | "text";
  default: string | number | boolean;
  order: number;
  min?: number;
  max?: number;
  step?: number;
  valueType?: "string" | "number";
  options?: ReadonlyArray<{ value: string | number; label?: string; disabled?: boolean }>;
  visible?: { condition: (values: SdkGenerationParams) => boolean };
}

export interface UpscaleModelDescriptor {
  id: string;
  name: string;
  providerId: string;
  params: ReadonlyArray<UpscaleParamDescriptor>;
}

export const UPSCALE_MODELS: UpscaleModelDescriptor[] = PHOTOSHOP_UPSCALE_PACKS.map((pack, index) => {
  const model = pack.models[0];
  return {
    id: model.meta.id,
    name: names[index],
    providerId: model.meta.provider.toLowerCase(),
    params: model.params as unknown as ReadonlyArray<UpscaleParamDescriptor>,
  };
});

function mapUiControlsToUpscaleParams(
  uiControls: readonly ModelUiControl[] | undefined,
): UpscaleParamDescriptor[] {
  const params: UpscaleParamDescriptor[] = [];
  let order = 0;
  for (const ctrl of uiControls ?? []) {
    if (ctrl.type === "layer" || ctrl.type === "lora_stack") continue;
    const visible = ctrl.visibleWhen
      ? {
          condition: (values: SdkGenerationParams) =>
            ctrl.visibleWhen!(
              values as Record<string, ModelUiControlValue>,
              { isEditMode: true, hasImageInputs: true },
            ),
        }
      : undefined;
    order += 1;
    if (ctrl.type === "picker" || ctrl.type === "segments") {
      const rawOptions = Array.isArray(ctrl.options) ? ctrl.options : [];
      const opts = rawOptions.map((o) => ({
        value: String(o.value),
        label: o.label ?? String(o.value),
      }));
      if (opts.length === 0) continue;
      params.push({
        id: ctrl.id,
        label: ctrl.label || ctrl.id,
        type: "dropdown",
        default: String(ctrl.defaultValue ?? opts[0].value),
        order,
        options: opts,
        ...(visible ? { visible } : {}),
      });
    } else if (ctrl.type === "slider" || ctrl.type === "number") {
      const def = Number(ctrl.defaultValue);
      params.push({
        id: ctrl.id,
        label: ctrl.label || ctrl.id,
        type: "number",
        default: Number.isFinite(def) ? def : 0,
        order,
        ...(ctrl.min !== undefined ? { min: ctrl.min } : {}),
        ...(ctrl.max !== undefined ? { max: ctrl.max } : {}),
        ...(ctrl.step !== undefined ? { step: ctrl.step } : {}),
        ...(visible ? { visible } : {}),
      });
    } else if (ctrl.type === "toggle") {
      params.push({
        id: ctrl.id,
        label: ctrl.label || ctrl.id,
        type: "switch",
        default: Boolean(ctrl.defaultValue),
        order,
        ...(visible ? { visible } : {}),
      });
    } else if (ctrl.type === "textfield") {
      params.push({
        id: ctrl.id,
        label: ctrl.label || ctrl.id,
        type: "text",
        default: String(ctrl.defaultValue ?? ""),
        order,
        ...(visible ? { visible } : {}),
      });
    }
  }
  return params;
}

function compileComfyUpscaleRecord(
  rec: ComfyWorkflowRecord,
): UpscaleModelDescriptor {
  const compiled = compileWorkflowToModel(rec.pkg, getComfyObjectInfoCache());
  return {
    id: toComfyModelId(rec.pkg.id),
    name: rec.pkg.name,
    providerId: "comfyui",
    params: mapUiControlsToUpscaleParams(compiled.uiControls),
  };
}

function compileExtensionUpscaleModel(
  entry: ExtensionRegisteredModel,
): UpscaleModelDescriptor {
  return {
    id: entry.id,
    name: entry.name,
    providerId: entry.providerId,
    params: mapUiControlsToUpscaleParams(entry.model.uiControls),
  };
}

export function getUpscaleModels(): UpscaleModelDescriptor[] {
  const cloud = UPSCALE_MODELS.filter((item) =>
    isProviderEnabled(item.providerId),
  );
  const comfy = getEnabledComfyWorkflowRecordsByCategory("upscale").map(
    compileComfyUpscaleRecord,
  );
  const ext = getExtensionModelsByKind("upscale").map(
    compileExtensionUpscaleModel,
  );
  return [...cloud, ...comfy, ...ext];
}

export function getEnabledUpscaleModel(id: string) {
  return getUpscaleModels().find((item) => item.id === id);
}

export function getUpscaleModel(id: string): UpscaleModelDescriptor {
  const model = UPSCALE_MODELS.find((item) => item.id === id);
  if (model) return model;
  if (isComfyModelId(id)) {
    const rec = findComfyWorkflowRecordByModelId(id);
    if (rec) return compileComfyUpscaleRecord(rec);
  }
  if (isExtensionModelId(id)) {
    const ext = findExtensionModelById(id, {
      kind: "upscale",
      includeHidden: true,
    });
    if (ext) return compileExtensionUpscaleModel(ext);
  }
  throw new Error("Unknown upscale model");
}

export function upscaleDefaults(id: string): SdkGenerationParams {
  return Object.fromEntries(
    getUpscaleModel(id).params.map((p) => [p.id, p.default]),
  );
}

export function visibleUpscaleParams(id: string, values: SdkGenerationParams) {
  return getUpscaleModel(id)
    .params.filter((param) => {
      if (!param.visible) return true;
      // All conditions in the pinned upscale packs are functions. Fail on SDK contract drift.
      if (typeof param.visible.condition !== "function")
        throw new Error(
          `Unsupported upscale visibility condition: ${param.id}`,
        );
      return param.visible.condition(values);
    })
    .sort((a, b) => a.order - b.order);
}

export function normalizeUpscaleParams(
  id: string,
  input: Record<string, unknown>,
): SdkGenerationParams {
  const result: SdkGenerationParams = {};
  for (const param of getUpscaleModel(id).params) {
    const value = input[param.id] ?? param.default;
    if (param.type === "dropdown") {
      if (
        !(param.options ?? []).some(
          (option) => !option.disabled && option.value === value,
        )
      )
        throw new Error(`Invalid upscale option: ${param.id}`);
    } else if (param.type === "switch") {
      if (typeof value !== "boolean")
        throw new Error(`Invalid upscale switch: ${param.id}`);
    } else if (param.type === "number") {
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < (param.min ?? -Infinity) ||
        value > (param.max ?? Infinity)
      )
        throw new Error(`Invalid upscale number: ${param.id}`);
    } else if (param.type === "text") {
      if (typeof value !== "string")
        throw new Error(`Invalid upscale text: ${param.id}`);
    } else throw new Error(`Unsupported upscale parameter: ${param.id}`);
    if (
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    )
      throw new Error(`Invalid upscale value: ${param.id}`);
    result[param.id] = value;
  }
  return result;
}
