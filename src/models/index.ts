import type { Model } from "../core/types";

import ppioNanoBanana2 from "./ppio/nano_banana_2";
import seedream50Lite from "./ppio/seedream_5_0_lite";
import seedream45 from "./ppio/seedream_4_5";
import seedream40 from "./ppio/seedream_4_0";
import ppioZImageTurbo from "./ppio/z_image_turbo";
import zImageTurbo from "./modelscope/z_image_turbo";
import qwenImage2512 from "./modelscope/qwen_image_2512";
import qwenImageEdit2511 from "./modelscope/qwen_image_edit_2511";
import fireredImageEdit11 from "./modelscope/firered_image_edit_1_1";
import hidreamO1Image from "./modelscope/hidream_o1_image";
import kieNanoBanana2 from "./kie/nano_banana_2";
import nanoBananaPro from "./kie/nano_banana_pro";
import kieSeedream40 from "./kie/seedream_4_0";
import kieSeedream45 from "./kie/seedream_4_5";
import kieSeedream50Lite from "./kie/seedream_5_0_lite";
import kieGptImage2 from "./kie/gpt_image_2";
import kieGptImage15 from "./kie/gpt_image_1_5";
import kieZImageTurbo from "./kie/z_image_turbo";
import grsaiNanoBanana2 from "./grsai/nano_banana_2";
import grsaiNanoBananaPro from "./grsai/nano_banana_pro";
import grsaiGptImage2 from "./grsai/gpt_image_2";
import grsaiGptImage15 from "./grsai/gpt_image_15";

export const MODELS: Model[] = [
  ppioNanoBanana2,
  seedream50Lite,
  seedream45,
  seedream40,
  ppioZImageTurbo,
  zImageTurbo,
  qwenImage2512,
  qwenImageEdit2511,
  fireredImageEdit11,
  hidreamO1Image,
  kieNanoBanana2,
  nanoBananaPro,
  kieSeedream40,
  kieSeedream45,
  kieSeedream50Lite,
  kieGptImage2,
  kieGptImage15,
  kieZImageTurbo,
  grsaiNanoBanana2,
  grsaiNanoBananaPro,
  grsaiGptImage2,
  grsaiGptImage15,
];
