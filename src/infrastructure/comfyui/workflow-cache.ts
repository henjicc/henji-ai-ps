import type { HenjiWorkflowPackage } from "../../core/types/comfyui";
import { getComfyUiConfig } from "../storage";
import type { ComfyWorkflowRecord } from "./workflow-repository";
import { extractComfyWorkflowId } from "./workflow-to-model";

/**
 * Leaf in-memory cache of synced/imported ComfyUI workflows and `/object_info`,
 * intentionally decoupled from `ModelManager` so tool registries (`upscale`,
 * `erase`, `outpaint`, `layer-decomposition`) can query local workflows without
 * creating circular imports through `MODELS` -> `model-packs`.
 */
export const comfyWorkflowCache: {
  records: ComfyWorkflowRecord[];
  objectInfo: Record<string, unknown>;
  catalogRevision: number;
} = {
  records: [],
  objectInfo: {},
  catalogRevision: 0,
};

export function bumpComfyCatalogRevision(): number {
  comfyWorkflowCache.catalogRevision += 1;
  return comfyWorkflowCache.catalogRevision;
}

export function getComfyCatalogRevision(): number {
  return comfyWorkflowCache.catalogRevision;
}

export function getComfyObjectInfoCache(): Record<string, unknown> {
  return comfyWorkflowCache.objectInfo;
}

export function getEnabledComfyWorkflowRecordsByCategory(
  category: HenjiWorkflowPackage["category"],
): ComfyWorkflowRecord[] {
  if (!getComfyUiConfig().enabled) return [];
  return comfyWorkflowCache.records.filter(
    (rec) =>
      rec.enabled &&
      !rec.hidden &&
      (rec.pkg.category === category ||
        Boolean(rec.pkg.supportedModes?.includes(category))),
  );
}

export function findComfyWorkflowRecordByModelId(
  modelId: string,
): ComfyWorkflowRecord | undefined {
  const workflowId = extractComfyWorkflowId(modelId);
  if (!workflowId) return undefined;
  return comfyWorkflowCache.records.find((rec) => rec.pkg.id === workflowId);
}
