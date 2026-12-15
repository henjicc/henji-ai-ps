import type { Model } from "../core/types";
import { createGptImage25Model } from "./shared/gpt-image-25";

import zImageTurbo from "./modelscope/z_image_turbo";
import kieNanoBanana2 from "./kie/nano_banana_2";
import kieNanoBanana2Lite from "./kie/nano_banana_2_lite";
import nanoBananaPro from "./kie/nano_banana_pro";
import kieSeedream50Lite from "./kie/seedream_5_0_lite";
import kieSeedream50Pro from "./kie/seedream_5_0_pro";
import kieGptImage2 from "./kie/gpt_image_2";
import kieZImageTurbo from "./kie/z_image_turbo";
import grsaiNanoBanana2 from "./grsai/nano_banana_2";
import grsaiNanoBananaPro from "./grsai/nano_banana_pro";
import grsaiGptImage2 from "./grsai/gpt_image_2";
import grsaiNanoBanana2Lite from "./grsai/nano_banana_2_lite";
import kieQwenImage30 from "./kie/qwen_image_3_0";
import kieGrokImagine20 from "./kie/grok_imagine_2_0";
import { APIMART_MODELS } from "./apimart/catalog";
import { FAL_MODELS } from "./fal/catalog";
import { BAILIAN_MODELS } from "./bailian/catalog";
import { VOLCENGINE_MODELS } from "./volcengine/catalog";
import { SDK_024_MODELS } from "./shared/sdk-024-models";

export const MODELS: Model[] = [
  createGptImage25Model("grsai"),
  createGptImage25Model("fal"),
  createGptImage25Model("apimart"),
  createGptImage25Model("kie"),
  zImageTurbo,
  kieNanoBanana2,
  kieNanoBanana2Lite,
  nanoBananaPro,
  kieSeedream50Lite,
  kieSeedream50Pro,
  kieGptImage2,
  kieZImageTurbo,
  grsaiNanoBanana2,
  grsaiNanoBananaPro,
  grsaiGptImage2,
  grsaiNanoBanana2Lite,
  kieQwenImage30,
  kieGrokImagine20,
  ...APIMART_MODELS,
  ...FAL_MODELS,
  ...BAILIAN_MODELS,
  ...VOLCENGINE_MODELS,
  ...SDK_024_MODELS,
];
