import type { SdkGenerationBinding } from "./generation-bindings/shared";
import {
  getManifestEntryById,
  PHOTOSHOP_MANIFEST_BINDINGS,
} from "./model-manifest";

export type {
  SdkGenerationBinding,
  SdkGenerationParams,
  SdkGenerationValue,
} from "./generation-bindings/shared";

export function getSdkGenerationBinding(
  legacyModelId: string,
): SdkGenerationBinding | undefined {
  const entry = getManifestEntryById(legacyModelId);
  if (!entry) return undefined;
  return {
    legacyModelId: entry.id,
    sdkModelId: entry.sdkModelId,
    toSdkParams: entry.toSdkParams,
  };
}

export function listSdkGenerationBindings(): readonly SdkGenerationBinding[] {
  return PHOTOSHOP_MANIFEST_BINDINGS;
}
