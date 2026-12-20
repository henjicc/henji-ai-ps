import type { GenerationPack } from "@henjicc/ai-sdk/generation/core";
import type { GenPayload } from "../../core/types";
import { GPT_IMAGE_25_BINDINGS } from "./generation-bindings/gpt-image-25";
import { APIMART_GENERATION_BINDINGS } from "./generation-bindings/apimart";
import { ERASE_GENERATION_BINDINGS } from "./generation-bindings/erase";
import { FAL_GENERATION_BINDINGS } from "./generation-bindings/fal";
import { GRSAI_GENERATION_BINDINGS } from "./generation-bindings/grsai";
import { KIE_GENERATION_BINDINGS } from "./generation-bindings/kie";
import { MODELSCOPE_GENERATION_BINDINGS } from "./generation-bindings/modelscope";
import { BAILIAN_GENERATION_BINDINGS } from "./generation-bindings/bailian";
import { VOLCENGINE_GENERATION_BINDINGS } from "./generation-bindings/volcengine";
import { UPSCALE_GENERATION_BINDINGS } from "./generation-bindings/upscale";
import { falOutpaintGenerationBinding } from "../../models/outpaint/fal-image-apps-v2-outpaint";
import { SDK_024_ENTRIES } from "../../models/shared/sdk-024-models";
import {
  uploadedFilePaths,
  type SdkGenerationBinding,
  type SdkGenerationParams,
  type SdkGenerationValue,
} from "./generation-bindings/shared";
import { layerDecompositionParams } from "./layer-decomposition-models";
import {
  getSdkPackByModelId,
  PHOTOSHOP_ERASE_PACKS,
  PHOTOSHOP_GENERATION_PACKS,
  PHOTOSHOP_OUTPAINT_PACKS,
  PHOTOSHOP_SDK_PACKS,
} from "./model-packs";
import { PHOTOSHOP_UPSCALE_PACKS } from "./upscale-models";

export type PhotoshopModelUsage =
  | "generation"
  | "erase"
  | "upscale"
  | "outpaint";
export type SdkCatalogModel = GenerationPack["models"][number];

export interface PhotoshopSdkManifestEntry {
  readonly id: string;
  readonly usage: PhotoshopModelUsage;
  readonly sdkModelId: string;
  readonly pack: GenerationPack;
  readonly sdkModel: SdkCatalogModel;
  readonly toSdkParams: SdkGenerationBinding["toSdkParams"];
}

/**
 * Direct pass-through binding for SDK-driven models that construct `_sdkParams`
 * directly in `createPayload`, eliminating intermediate fake provider shells.
 */
export function createDirectSdkParamsMapper(
  sdkModelId: string,
): SdkGenerationBinding["toSdkParams"] {
  return (payload: GenPayload): SdkGenerationParams => {
    const layers = layerDecompositionParams(sdkModelId, payload);
    if (layers) return layers;
    const raw = payload._sdkParams;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(
        `SDK direct payload is missing _sdkParams for ${sdkModelId}`,
      );
    }
    const params: SdkGenerationParams = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value !== undefined) {
        params[key] = value as SdkGenerationValue;
      }
    }
    if (payload._imagesToUpload !== undefined && !("uploadedFilePaths" in params)) {
      params.uploadedFilePaths = uploadedFilePaths(payload);
    }
    return params;
  };
}

export function createDirectSdkBinding(
  legacyModelId: string,
  pack: GenerationPack,
): SdkGenerationBinding {
  const sdkModelId = pack.models[0].meta.id;
  return {
    legacyModelId,
    sdkModelId,
    toSdkParams: createDirectSdkParamsMapper(sdkModelId),
  };
}

const generationSdkIds = new Set(
  PHOTOSHOP_GENERATION_PACKS.map((pack) => pack.models[0].meta.id),
);
const eraseSdkIds = new Set(
  PHOTOSHOP_ERASE_PACKS.map((pack) => pack.models[0].meta.id),
);
const upscaleSdkIds = new Set(
  PHOTOSHOP_UPSCALE_PACKS.map((pack) => pack.models[0].meta.id),
);
const outpaintSdkIds = new Set(
  PHOTOSHOP_OUTPAINT_PACKS.map((pack) => pack.models[0].meta.id),
);

function resolveUsage(sdkModelId: string): PhotoshopModelUsage {
  if (generationSdkIds.has(sdkModelId)) return "generation";
  if (eraseSdkIds.has(sdkModelId)) return "erase";
  if (upscaleSdkIds.has(sdkModelId)) return "upscale";
  if (outpaintSdkIds.has(sdkModelId)) return "outpaint";
  throw new Error(`SDK model is not assigned to a Photoshop usage: ${sdkModelId}`);
}

export function buildPhotoshopSdkManifest(
  bindings: readonly SdkGenerationBinding[],
  packs: readonly GenerationPack[] = PHOTOSHOP_SDK_PACKS,
): readonly PhotoshopSdkManifestEntry[] {
  const packIndex = new Map<string, GenerationPack>();
  for (const pack of packs) {
    if (pack.models.length !== 1) {
      throw new Error(
        `SDK pack must contain exactly 1 model, got ${pack.models.length}`,
      );
    }
    const sdkModelId = pack.models[0].meta.id;
    if (packIndex.has(sdkModelId)) {
      throw new Error(`Duplicate SDK pack registered: ${sdkModelId}`);
    }
    packIndex.set(sdkModelId, pack);
  }

  const seenLegacyIds = new Set<string>();
  const seenSdkIds = new Set<string>();
  const entries: PhotoshopSdkManifestEntry[] = [];

  for (const binding of bindings) {
    if (seenLegacyIds.has(binding.legacyModelId)) {
      throw new Error(
        `Duplicate Photoshop model ID in manifest: ${binding.legacyModelId}`,
      );
    }
    if (seenSdkIds.has(binding.sdkModelId)) {
      throw new Error(
        `Duplicate SDK model binding in manifest: ${binding.sdkModelId}`,
      );
    }
    const pack =
      packIndex.get(binding.sdkModelId) ??
      getSdkPackByModelId(binding.sdkModelId);
    if (!pack || !packIndex.has(binding.sdkModelId)) {
      throw new Error(
        `Manifest binding references unselected SDK model: ${binding.sdkModelId}`,
      );
    }
    seenLegacyIds.add(binding.legacyModelId);
    seenSdkIds.add(binding.sdkModelId);
    entries.push({
      id: binding.legacyModelId,
      usage: resolveUsage(binding.sdkModelId),
      sdkModelId: binding.sdkModelId,
      pack,
      sdkModel: pack.models[0],
      toSdkParams: binding.toSdkParams,
    });
  }

  for (const sdkModelId of packIndex.keys()) {
    if (!seenSdkIds.has(sdkModelId)) {
      throw new Error(`Selected SDK pack is missing a binding: ${sdkModelId}`);
    }
  }

  return entries;
}

const ALL_BINDINGS: readonly SdkGenerationBinding[] = [
  ...GPT_IMAGE_25_BINDINGS,
  ...KIE_GENERATION_BINDINGS,
  ...APIMART_GENERATION_BINDINGS,
  ...FAL_GENERATION_BINDINGS,
  ...GRSAI_GENERATION_BINDINGS,
  ...MODELSCOPE_GENERATION_BINDINGS,
  ...BAILIAN_GENERATION_BINDINGS,
  ...VOLCENGINE_GENERATION_BINDINGS,
  ...SDK_024_ENTRIES.map((entry) => createDirectSdkBinding(entry.id, entry.pack)),
  ...ERASE_GENERATION_BINDINGS,
  ...UPSCALE_GENERATION_BINDINGS,
  falOutpaintGenerationBinding,
];

/** Single validated source of truth connecting product IDs, SDK packs, usage, and parameter bindings. */
export const PHOTOSHOP_SDK_MANIFEST: readonly PhotoshopSdkManifestEntry[] =
  buildPhotoshopSdkManifest(ALL_BINDINGS, PHOTOSHOP_SDK_PACKS);

const entryByLegacyId = new Map<string, PhotoshopSdkManifestEntry>(
  PHOTOSHOP_SDK_MANIFEST.map((entry) => [entry.id, entry]),
);

export function getManifestEntryById(
  legacyModelId: string,
): PhotoshopSdkManifestEntry | undefined {
  return entryByLegacyId.get(legacyModelId);
}

export function getSdkModelByLegacyId(
  legacyModelId: string,
): SdkCatalogModel | undefined {
  return entryByLegacyId.get(legacyModelId)?.sdkModel;
}

export const PHOTOSHOP_MANIFEST_BINDINGS: readonly SdkGenerationBinding[] =
  PHOTOSHOP_SDK_MANIFEST.map((entry) => ({
    legacyModelId: entry.id,
    sdkModelId: entry.sdkModelId,
    toSdkParams: entry.toSdkParams,
  }));
