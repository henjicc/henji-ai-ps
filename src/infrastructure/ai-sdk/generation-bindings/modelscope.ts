import type { SdkGenerationBinding } from "./shared";
import { requireString } from "./shared";

export const MODELSCOPE_GENERATION_BINDINGS: readonly SdkGenerationBinding[] = [
  {
    legacyModelId: "modelscope-z-image-turbo",
    sdkModelId: "Tongyi-MAI/Z-Image-Turbo",
    toSdkParams: (payload) => ({
      prompt: requireString(payload.prompt, "prompt"),
      size: requireString(payload.size, "size"),
      modelscopeSteps: Number(payload.steps),
      modelscopeNegativePrompt:
        typeof payload.negative_prompt === "string"
          ? payload.negative_prompt
          : "",
    }),
  },
];
