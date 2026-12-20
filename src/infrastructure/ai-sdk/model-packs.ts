import type { GenerationPack } from "@henjicc/ai-sdk/generation/core";
import { pack as grsaiGptImage25Pack } from "@henjicc/ai-sdk/models/grsai/gpt-image-2.5";
import { pack as falGptImage25Pack } from "@henjicc/ai-sdk/models/fal/gpt-image-2.5";
import { pack as apimartGptImage25Pack } from "@henjicc/ai-sdk/models/apimart/gpt-image-2.5";
import { pack as kieGptImage25Pack } from "@henjicc/ai-sdk/models/kie/gpt-image-2.5";
import { pack as apimartGptImage2Pack } from "@henjicc/ai-sdk/models/apimart/gpt-image-2";
import { pack as apimartGrokImagine20Pack } from "@henjicc/ai-sdk/models/apimart/grok-imagine-2.0";
import { pack as apimartMidjourneyPack } from "@henjicc/ai-sdk/models/apimart/midjourney";
import { pack as apimartNanoBanana2Pack } from "@henjicc/ai-sdk/models/apimart/nano-banana-2";
import { pack as apimartNanoBanana2LitePack } from "@henjicc/ai-sdk/models/apimart/nano-banana-2-lite";
import { pack as apimartNanoBananaProPack } from "@henjicc/ai-sdk/models/apimart/nano-banana-pro";
import { pack as apimartQwenImage30Pack } from "@henjicc/ai-sdk/models/apimart/qwen-image-3.0";
import { pack as apimartSeedream50LitePack } from "@henjicc/ai-sdk/models/apimart/seedream-5.0-lite";
import { pack as apimartSeedream50ProPack } from "@henjicc/ai-sdk/models/apimart/seedream-5.0-pro";
import { pack as apimartZImageTurboPack } from "@henjicc/ai-sdk/models/apimart/z-image-turbo";
import { pack as falGptImage2Pack } from "@henjicc/ai-sdk/models/fal/gpt-image-2";
import { pack as falGrokImagine20Pack } from "@henjicc/ai-sdk/models/fal/grok-imagine-2.0";
import { pack as falNanoBanana2Pack } from "@henjicc/ai-sdk/models/fal/nano-banana-2";
import { pack as falNanoBananaProPack } from "@henjicc/ai-sdk/models/fal/nano-banana-pro";
import { pack as falQwenImage30Pack } from "@henjicc/ai-sdk/models/fal/qwen-image-3.0";
import { pack as falSeedream50LitePack } from "@henjicc/ai-sdk/models/fal/seedream-5.0-lite";
import { pack as falSeedream50ProPack } from "@henjicc/ai-sdk/models/fal/seedream-5.0-pro";
import { pack as falZImageTurboPack } from "@henjicc/ai-sdk/models/fal/z-image-turbo";
import { pack as grsaiGptImage2Pack } from "@henjicc/ai-sdk/models/grsai/gpt-image-2";
import { pack as grsaiNanoBanana2Pack } from "@henjicc/ai-sdk/models/grsai/nano-banana-2";
import { pack as grsaiNanoBanana2LitePack } from "@henjicc/ai-sdk/models/grsai/nano-banana-2-lite";
import { pack as grsaiNanoBananaProPack } from "@henjicc/ai-sdk/models/grsai/nano-banana-pro";
import { pack as modelscopeZImageTurboPack } from "@henjicc/ai-sdk/models/modelscope/z-image-turbo";
import { pack as bailianQwenImage30Pack } from "@henjicc/ai-sdk/models/bailian/qwen-image-3.0";
import { pack as bailianZImageTurboPack } from "@henjicc/ai-sdk/models/bailian/z-image-turbo";
import { pack as volcengineSeedream50ProPack } from "@henjicc/ai-sdk/models/volcengine/seedream-5.0-pro";
import { pack as kieGptImage2Pack } from "@henjicc/ai-sdk/models/kie/gpt-image-2";
import { pack as kieGrokImagine20Pack } from "@henjicc/ai-sdk/models/kie/grok-imagine-2.0";
import { pack as kieNanoBanana2Pack } from "@henjicc/ai-sdk/models/kie/nano-banana-2";
import { pack as kieNanoBanana2LitePack } from "@henjicc/ai-sdk/models/kie/nano-banana-2-lite";
import { pack as kieNanoBananaProPack } from "@henjicc/ai-sdk/models/kie/nano-banana-pro";
import { pack as kieQwenImage30Pack } from "@henjicc/ai-sdk/models/kie/qwen-image-3.0";
import { pack as kieSeedream50LitePack } from "@henjicc/ai-sdk/models/kie/seedream-5.0-lite";
import { pack as kieSeedream50ProPack } from "@henjicc/ai-sdk/models/kie/seedream-5.0-pro";
import { pack as kieZImagePack } from "@henjicc/ai-sdk/models/kie/z-image";
import { pack as falBriaEraserPack } from "@henjicc/ai-sdk/tool-models/fal/bria-eraser";
import { pack as falFinegrainEraserPack } from "@henjicc/ai-sdk/tool-models/fal/finegrain-eraser";
import { pack as falFluxProErasePack } from "@henjicc/ai-sdk/tool-models/fal/flux-pro-erase";
import { PHOTOSHOP_UPSCALE_PACKS } from "./upscale-models";
import { SDK_024_GENERATION_PACKS } from "./sdk-024-packs";
import { falOutpaintPack } from "../../models/outpaint/fal-image-apps-v2-outpaint";

export const PHOTOSHOP_OUTPAINT_PACKS = [
  falOutpaintPack,
] as const satisfies readonly GenerationPack[];

/**
 * Single authoritative list of explicitly imported on-demand SDK packs.
 * Never imports `@henjicc/ai-sdk/catalog` or the root bundle so tree-shaking
 * and UXP safety gates remain strictly enforced.
 */
export const PHOTOSHOP_GENERATION_PACKS = [
  grsaiGptImage25Pack,
  falGptImage25Pack,
  apimartGptImage25Pack,
  kieGptImage25Pack,
  kieZImagePack,
  kieGptImage2Pack,
  kieGrokImagine20Pack,
  kieNanoBanana2LitePack,
  kieNanoBanana2Pack,
  kieNanoBananaProPack,
  kieQwenImage30Pack,
  kieSeedream50LitePack,
  kieSeedream50ProPack,
  apimartSeedream50ProPack,
  apimartSeedream50LitePack,
  apimartQwenImage30Pack,
  apimartZImageTurboPack,
  apimartGptImage2Pack,
  apimartNanoBanana2Pack,
  apimartNanoBanana2LitePack,
  apimartNanoBananaProPack,
  apimartMidjourneyPack,
  apimartGrokImagine20Pack,
  falSeedream50ProPack,
  falSeedream50LitePack,
  falQwenImage30Pack,
  falZImageTurboPack,
  falGptImage2Pack,
  falNanoBanana2Pack,
  falNanoBananaProPack,
  falGrokImagine20Pack,
  grsaiNanoBanana2Pack,
  grsaiNanoBanana2LitePack,
  grsaiNanoBananaProPack,
  grsaiGptImage2Pack,
  modelscopeZImageTurboPack,
  bailianQwenImage30Pack,
  bailianZImageTurboPack,
  volcengineSeedream50ProPack,
  ...SDK_024_GENERATION_PACKS,
] as const satisfies readonly GenerationPack[];

export const PHOTOSHOP_ERASE_PACKS = [
  falFluxProErasePack,
  falBriaEraserPack,
  falFinegrainEraserPack,
] as const satisfies readonly GenerationPack[];

export const PHOTOSHOP_SDK_PACKS = [
  ...PHOTOSHOP_GENERATION_PACKS,
  ...PHOTOSHOP_ERASE_PACKS,
  ...PHOTOSHOP_UPSCALE_PACKS,
  ...PHOTOSHOP_OUTPAINT_PACKS,
] as const satisfies readonly GenerationPack[];

const packBySdkModelId = new Map<string, GenerationPack>(
  PHOTOSHOP_SDK_PACKS.map((pack) => {
    if (pack.models.length !== 1) {
      throw new Error(
        `Photoshop SDK pack must expose exactly 1 model, got ${pack.models.length}`,
      );
    }
    return [pack.models[0].meta.id, pack];
  }),
);

export function getSdkPackByModelId(
  sdkModelId: string,
): GenerationPack | undefined {
  return packBySdkModelId.get(sdkModelId);
}
