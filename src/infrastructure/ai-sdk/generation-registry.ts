import { GPT_IMAGE_25_BINDINGS } from "./generation-bindings/gpt-image-25";
import { APIMART_GENERATION_BINDINGS } from "./generation-bindings/apimart";
import { ERASE_GENERATION_BINDINGS } from "./generation-bindings/erase";
import { FAL_GENERATION_BINDINGS } from "./generation-bindings/fal";
import { GRSAI_GENERATION_BINDINGS } from "./generation-bindings/grsai";
import { KIE_GENERATION_BINDINGS } from "./generation-bindings/kie";
import { MODELSCOPE_GENERATION_BINDINGS } from "./generation-bindings/modelscope";
import { BAILIAN_GENERATION_BINDINGS } from "./generation-bindings/bailian";
import { VOLCENGINE_GENERATION_BINDINGS } from "./generation-bindings/volcengine";
import type { SdkGenerationBinding } from "./generation-bindings/shared";
import { UPSCALE_GENERATION_BINDINGS } from "./generation-bindings/upscale";

export type {
  SdkGenerationBinding,
  SdkGenerationParams,
  SdkGenerationValue,
} from "./generation-bindings/shared";

const SDK_GENERATION_BINDINGS: readonly SdkGenerationBinding[] = [
  ...GPT_IMAGE_25_BINDINGS,
  ...KIE_GENERATION_BINDINGS,
  ...APIMART_GENERATION_BINDINGS,
  ...FAL_GENERATION_BINDINGS,
  ...GRSAI_GENERATION_BINDINGS,
  ...MODELSCOPE_GENERATION_BINDINGS,
  ...BAILIAN_GENERATION_BINDINGS,
  ...VOLCENGINE_GENERATION_BINDINGS,
  ...ERASE_GENERATION_BINDINGS,
  ...UPSCALE_GENERATION_BINDINGS,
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
