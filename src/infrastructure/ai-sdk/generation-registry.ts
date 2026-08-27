import { APIMART_GENERATION_BINDINGS } from "./generation-bindings/apimart";
import { ERASE_GENERATION_BINDINGS } from "./generation-bindings/erase";
import { FAL_GENERATION_BINDINGS } from "./generation-bindings/fal";
import { KIE_GENERATION_BINDINGS } from "./generation-bindings/kie";
import type { SdkGenerationBinding } from "./generation-bindings/shared";

export type {
  SdkGenerationBinding,
  SdkGenerationParams,
  SdkGenerationValue,
} from "./generation-bindings/shared";

const SDK_GENERATION_BINDINGS: readonly SdkGenerationBinding[] = [
  ...KIE_GENERATION_BINDINGS,
  ...APIMART_GENERATION_BINDINGS,
  ...FAL_GENERATION_BINDINGS,
  ...ERASE_GENERATION_BINDINGS,
];

const bindingByLegacyId = new Map(
  SDK_GENERATION_BINDINGS.map((binding) => [binding.legacyModelId, binding]),
);

export function getSdkGenerationBinding(
  legacyModelId: string,
): SdkGenerationBinding | undefined {
  return bindingByLegacyId.get(legacyModelId);
}

export function listSdkGenerationBindings(): readonly SdkGenerationBinding[] {
  return SDK_GENERATION_BINDINGS;
}
