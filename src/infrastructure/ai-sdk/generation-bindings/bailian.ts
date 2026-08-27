import type { SdkGenerationBinding } from "./shared";
import { positiveInteger, requireString, stringArray } from "./shared";

export const BAILIAN_GENERATION_BINDINGS: readonly SdkGenerationBinding[] = [
  {
    legacyModelId: "bailian-qwen-image-3-0",
    sdkModelId: "bailian-qwen-image-3.0",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      bailianQwenImage30Variant: "standard",
      bailianQwenImage30AspectRatio: requireString(
        p._aspectRatio,
        "_aspectRatio",
      ),
      bailianQwenImage30Resolution: "1K",
      bailianQwenImage30Count: positiveInteger(p._count),
      uploadedFilePaths: stringArray(p._imagesToUpload, "_imagesToUpload"),
    }),
  },
  {
    legacyModelId: "bailian-z-image-turbo",
    sdkModelId: "bailian-z-image-turbo",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      bailianZImageTurboAspectRatio: requireString(
        p._aspectRatio,
        "_aspectRatio",
      ),
      bailianZImageTurboResolution: "1K",
      bailianZImageTurboPromptExtend: false,
    }),
  },
];
