import type { EraseModel, EraseModelOption } from "../../core/types/erase";
import {
  findComfyWorkflowRecordByModelId,
  getComfyObjectInfoCache,
  getEnabledComfyWorkflowRecordsByCategory,
} from "../../infrastructure/comfyui/workflow-cache";
import type { ComfyWorkflowRecord } from "../../infrastructure/comfyui/workflow-repository";
import {
  compileWorkflowToModel,
  isComfyModelId,
  toComfyModelId,
} from "../../infrastructure/comfyui/workflow-to-model";
import { isProviderEnabled } from "../../infrastructure/storage";
import falFluxProErase from "./fal-flux-pro-erase";
import falBriaEraser from "./fal-bria-eraser";
import falFinegrainEraser from "./fal-finegrain-eraser";

// Registry of available image-erase models. Order determines dropdown order.
export const ERASE_MODELS: readonly EraseModel[] = [
  falFluxProErase,
  falBriaEraser,
  falFinegrainEraser,
];

function compileComfyEraseRecord(rec: ComfyWorkflowRecord): EraseModel {
  const compiled = compileWorkflowToModel(rec.pkg, getComfyObjectInfoCache());
  const options: EraseModelOption[] = [];
  for (const ctrl of compiled.uiControls ?? []) {
    if (ctrl.type !== "picker" && ctrl.type !== "segments") continue;
    const rawOptions = Array.isArray(ctrl.options) ? ctrl.options : [];
    const choices = rawOptions.map((opt) => ({
      value: String(opt.value),
      labelKey: opt.label || String(opt.value),
    }));
    if (choices.length === 0) continue;
    options.push({
      id: ctrl.id,
      labelKey: ctrl.label || ctrl.id,
      type: "select",
      choices,
      default: String(ctrl.defaultValue ?? choices[0].value),
    });
  }

  return {
    id: toComfyModelId(rec.pkg.id),
    name: rec.pkg.name,
    provider: "ComfyUI",
    providerId: "comfyui",
    defaultOutputFormat: "png",
    ...(options.length > 0 ? { options } : {}),
    createPayload(input) {
      const comfyParams: Record<string, string | number | boolean> = {};
      for (const param of rec.pkg.binding.params) {
        const chosen = input.options?.[param.id];
        comfyParams[param.id] =
          chosen !== undefined ? chosen : param.defaultValue;
      }
      return {
        _comfyWorkflowId: rec.pkg.id,
        _comfyIsEditMode: true,
        _comfyTaskMode: "erase",
        _comfyParams: comfyParams,
        prompt: input.prompt ?? "",
      };
    },
  };
}

export function getEraseModels(): EraseModel[] {
  const cloud = ERASE_MODELS.filter((model) =>
    isProviderEnabled(model.providerId || model.provider),
  );
  const comfy = getEnabledComfyWorkflowRecordsByCategory("erase").map(
    compileComfyEraseRecord,
  );
  return [...cloud, ...comfy];
}

export function findEraseModelById(id: string): EraseModel | undefined {
  const cloud = ERASE_MODELS.find((m) => m.id === id);
  if (cloud) return cloud;
  if (isComfyModelId(id)) {
    const rec = findComfyWorkflowRecordByModelId(id);
    if (rec) return compileComfyEraseRecord(rec);
  }
  return undefined;
}

export function getEraseModel(id: string): EraseModel | undefined {
  return getEraseModels().find((m) => m.id === id);
}

export function getDefaultEraseModel(): EraseModel | undefined {
  return getEraseModels()[0];
}
