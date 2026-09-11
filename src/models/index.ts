import grsaiGptImage25 from "./grsai/gpt_image_2_5";
import falGptImage25 from "./fal/gpt_image_2_5";
import apimartGptImage25 from "./apimart/gpt_image_2_5";
import kieGptImage25 from "./kie/gpt_image_2_5";
import type { Model } from "../core/types";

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

export const MODELS: Model[] = [
  grsaiGptImage25,
  falGptImage25,
  apimartGptImage25,
  kieGptImage25,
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
];
