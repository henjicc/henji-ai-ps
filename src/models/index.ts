import type { Model } from "../core/types";

import zImageTurbo from "./modelscope/z_image_turbo";
import qwenImage2512 from "./modelscope/qwen_image_2512";
import qwenImageEdit2511 from "./modelscope/qwen_image_edit_2511";
import fireredImageEdit11 from "./modelscope/firered_image_edit_1_1";
import hidreamO1Image from "./modelscope/hidream_o1_image";
import kieNanoBanana2 from "./kie/nano_banana_2";
import kieNanoBanana2Lite from "./kie/nano_banana_2_lite";
import nanoBananaPro from "./kie/nano_banana_pro";
import kieSeedream40 from "./kie/seedream_4_0";
import kieSeedream45 from "./kie/seedream_4_5";
import kieSeedream50Lite from "./kie/seedream_5_0_lite";
import kieSeedream50Pro from "./kie/seedream_5_0_pro";
import kieGptImage2 from "./kie/gpt_image_2";
import kieGptImage15 from "./kie/gpt_image_1_5";
import kieZImageTurbo from "./kie/z_image_turbo";
import grsaiNanoBanana2 from "./grsai/nano_banana_2";
import grsaiNanoBananaPro from "./grsai/nano_banana_pro";
import grsaiGptImage2 from "./grsai/gpt_image_2";
import grsaiGptImage15 from "./grsai/gpt_image_15";
import grsaiNanoBanana2Lite from "./grsai/nano_banana_2_lite";
import kieQwenImage30 from "./kie/qwen_image_3_0";
import kieGrokImagine20 from "./kie/grok_imagine_2_0";
import { APIMART_MODELS } from "./apimart/catalog";
import { FAL_MODELS } from "./fal/catalog";
import { BAILIAN_MODELS } from "./bailian/catalog";
import { VOLCENGINE_MODELS } from "./volcengine/catalog";

export const MODELS: Model[] = [
  zImageTurbo,
  qwenImage2512,
  qwenImageEdit2511,
  fireredImageEdit11,
  hidreamO1Image,
  kieNanoBanana2,
  kieNanoBanana2Lite,
  nanoBananaPro,
  kieSeedream40,
  kieSeedream45,
  kieSeedream50Lite,
  kieSeedream50Pro,
  kieGptImage2,
  kieGptImage15,
  kieZImageTurbo,
  grsaiNanoBanana2,
  grsaiNanoBananaPro,
  grsaiGptImage2,
  grsaiGptImage15,
  grsaiNanoBanana2Lite,
  kieQwenImage30,
  kieGrokImagine20,
  ...APIMART_MODELS,
  ...FAL_MODELS,
  ...BAILIAN_MODELS,
  ...VOLCENGINE_MODELS,
];
