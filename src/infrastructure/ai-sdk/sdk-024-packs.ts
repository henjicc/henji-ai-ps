import type { GenerationPack } from "@henjicc/ai-sdk/generation/core";

// APIMart (13)
import { pack as apimartGptImage26Pack } from "@henjicc/ai-sdk/models/apimart/gpt-image-2.6";
import { pack as apimartNanoBanana21Pack } from "@henjicc/ai-sdk/models/apimart/nano-banana-2.1";
import { pack as apimartNanoBanana3Pack } from "@henjicc/ai-sdk/models/apimart/nano-banana-3";
import { pack as apimartSeedream55Pack } from "@henjicc/ai-sdk/models/apimart/seedream-5.5";
import { pack as apimartSeedream50FlashPack } from "@henjicc/ai-sdk/models/apimart/seedream-5.0-flash";
import { pack as apimartKlingImage40Pack } from "@henjicc/ai-sdk/models/apimart/kling-image-4.0";
import { pack as apimartMinimaxH3ImagePack } from "@henjicc/ai-sdk/models/apimart/minimax-h3-image";
import { pack as apimartFlux3ImagePack } from "@henjicc/ai-sdk/models/apimart/flux-3-image";
import { pack as apimartMaiImage26Pack } from "@henjicc/ai-sdk/models/apimart/mai-image-2.6";
import { pack as apimartMaiImage27Pack } from "@henjicc/ai-sdk/models/apimart/mai-image-2.7";
import { pack as apimartWan27ImagePack } from "@henjicc/ai-sdk/models/apimart/wan-2.7-image";
import { pack as apimartHyImage35PreviewPack } from "@henjicc/ai-sdk/models/apimart/hy-image-3.5-preview";
import { pack as apimartMuseImagePack } from "@henjicc/ai-sdk/models/apimart/muse-image";

// Fal (16)
import { pack as falGptImage26Pack } from "@henjicc/ai-sdk/models/fal/gpt-image-2.6";
import { pack as falNanoBanana21Pack } from "@henjicc/ai-sdk/models/fal/nano-banana-2.1";
import { pack as falNanoBanana3Pack } from "@henjicc/ai-sdk/models/fal/nano-banana-3";
import { pack as falSeedream55Pack } from "@henjicc/ai-sdk/models/fal/seedream-5.5";
import { pack as falKlingImage40Pack } from "@henjicc/ai-sdk/models/fal/kling-image-4.0";
import { pack as falMinimaxH3ImagePack } from "@henjicc/ai-sdk/models/fal/minimax-h3-image";
import { pack as falFlux3Pack } from "@henjicc/ai-sdk/models/fal/flux-3";
import { pack as falFlux31Pack } from "@henjicc/ai-sdk/models/fal/flux-3.1";
import { pack as falMaiImage27Pack } from "@henjicc/ai-sdk/models/fal/mai-image-2.7";
import { pack as falIdeogram46Pack } from "@henjicc/ai-sdk/models/fal/ideogram-4.6";
import { pack as falKrea3Pack } from "@henjicc/ai-sdk/models/fal/krea-3";
import { pack as falRecraftV41FlashV2Pack } from "@henjicc/ai-sdk/models/fal/recraft-v4.1-flash-v2";
import { pack as falUnlimitedSvgPack } from "@henjicc/ai-sdk/models/fal/unlimited-svg";
import { pack as falRecraftVectorizeProPack } from "@henjicc/ai-sdk/models/fal/recraft-vectorize-pro";
import { pack as falRecraftV41VectorPack } from "@henjicc/ai-sdk/models/fal/recraft-v4.1-vector";
import { pack as falIdeogramVectorPack } from "@henjicc/ai-sdk/models/fal/ideogram-vector";

// Grsai (3)
import { pack as grsaiGptImage26Pack } from "@henjicc/ai-sdk/models/grsai/gpt-image-2.6";
import { pack as grsaiNanoBanana21Pack } from "@henjicc/ai-sdk/models/grsai/nano-banana-2.1";
import { pack as grsaiNanoBanana3Pack } from "@henjicc/ai-sdk/models/grsai/nano-banana-3";

// KIE (9)
import { pack as kieGptImage26Pack } from "@henjicc/ai-sdk/models/kie/gpt-image-2.6";
import { pack as kieNanoBanana21Pack } from "@henjicc/ai-sdk/models/kie/nano-banana-2.1";
import { pack as kieNanoBanana3Pack } from "@henjicc/ai-sdk/models/kie/nano-banana-3";
import { pack as kieSeedream55Pack } from "@henjicc/ai-sdk/models/kie/seedream-5.5";
import { pack as kieSeedream50FlashPack } from "@henjicc/ai-sdk/models/kie/seedream-5.0-flash";
import { pack as kieQwenImage21Pack } from "@henjicc/ai-sdk/models/kie/qwen-image-2.1";
import { pack as kieKlingImage40Pack } from "@henjicc/ai-sdk/models/kie/kling-image-4.0";
import { pack as kieMinimaxH3ImagePack } from "@henjicc/ai-sdk/models/kie/minimax-h3-image";
import { pack as kieFlux3KleinPack } from "@henjicc/ai-sdk/models/kie/flux-3-klein";

// Bailian (2)
import { pack as bailianKlingImage40Pack } from "@henjicc/ai-sdk/models/bailian/kling-image-4.0";
import { pack as bailianQwenImage21Pack } from "@henjicc/ai-sdk/models/bailian/qwen-image-2.1";

// Volcengine (2)
import { pack as volcengineSeedream55Pack } from "@henjicc/ai-sdk/models/volcengine/seedream-5.5";
import { pack as volcengineSeedream50FlashPack } from "@henjicc/ai-sdk/models/volcengine/seedream-5.0-flash";

// ModelScope (2)
import { pack as modelscopeQwenImage2512Pack } from "@henjicc/ai-sdk/models/modelscope/qwen-image-2512";
import { pack as modelscopeQwenImageEdit2511Pack } from "@henjicc/ai-sdk/models/modelscope/qwen-image-edit-2511";

export const SDK_024_PACK_MAP = {
  apimartGptImage26Pack,
  apimartNanoBanana21Pack,
  apimartNanoBanana3Pack,
  apimartSeedream55Pack,
  apimartSeedream50FlashPack,
  apimartKlingImage40Pack,
  apimartMinimaxH3ImagePack,
  apimartFlux3ImagePack,
  apimartMaiImage26Pack,
  apimartMaiImage27Pack,
  apimartWan27ImagePack,
  apimartHyImage35PreviewPack,
  apimartMuseImagePack,
  falGptImage26Pack,
  falNanoBanana21Pack,
  falNanoBanana3Pack,
  falSeedream55Pack,
  falKlingImage40Pack,
  falMinimaxH3ImagePack,
  falFlux3Pack,
  falFlux31Pack,
  falMaiImage27Pack,
  falIdeogram46Pack,
  falKrea3Pack,
  falRecraftV41FlashV2Pack,
  falUnlimitedSvgPack,
  falRecraftVectorizeProPack,
  falRecraftV41VectorPack,
  falIdeogramVectorPack,
  grsaiGptImage26Pack,
  grsaiNanoBanana21Pack,
  grsaiNanoBanana3Pack,
  kieGptImage26Pack,
  kieNanoBanana21Pack,
  kieNanoBanana3Pack,
  kieSeedream55Pack,
  kieSeedream50FlashPack,
  kieQwenImage21Pack,
  kieKlingImage40Pack,
  kieMinimaxH3ImagePack,
  kieFlux3KleinPack,
  bailianKlingImage40Pack,
  bailianQwenImage21Pack,
  volcengineSeedream55Pack,
  volcengineSeedream50FlashPack,
  modelscopeQwenImage2512Pack,
  modelscopeQwenImageEdit2511Pack,
} as const;

export const SDK_024_GENERATION_PACKS = [
  apimartGptImage26Pack,
  apimartNanoBanana21Pack,
  apimartNanoBanana3Pack,
  apimartSeedream55Pack,
  apimartSeedream50FlashPack,
  apimartKlingImage40Pack,
  apimartMinimaxH3ImagePack,
  apimartFlux3ImagePack,
  apimartMaiImage26Pack,
  apimartMaiImage27Pack,
  apimartWan27ImagePack,
  apimartHyImage35PreviewPack,
  apimartMuseImagePack,
  falGptImage26Pack,
  falNanoBanana21Pack,
  falNanoBanana3Pack,
  falSeedream55Pack,
  falKlingImage40Pack,
  falMinimaxH3ImagePack,
  falFlux3Pack,
  falFlux31Pack,
  falMaiImage27Pack,
  falIdeogram46Pack,
  falKrea3Pack,
  falRecraftV41FlashV2Pack,
  falUnlimitedSvgPack,
  falRecraftVectorizeProPack,
  falRecraftV41VectorPack,
  falIdeogramVectorPack,
  grsaiGptImage26Pack,
  grsaiNanoBanana21Pack,
  grsaiNanoBanana3Pack,
  kieGptImage26Pack,
  kieNanoBanana21Pack,
  kieNanoBanana3Pack,
  kieSeedream55Pack,
  kieSeedream50FlashPack,
  kieQwenImage21Pack,
  kieKlingImage40Pack,
  kieMinimaxH3ImagePack,
  kieFlux3KleinPack,
  bailianKlingImage40Pack,
  bailianQwenImage21Pack,
  volcengineSeedream55Pack,
  volcengineSeedream50FlashPack,
  modelscopeQwenImage2512Pack,
  modelscopeQwenImageEdit2511Pack,
] as const satisfies readonly GenerationPack[];
