import {
  requireString,
  uploadedFilePaths,
  positiveInteger,
  type SdkGenerationBinding,
  type SdkGenerationParams,
} from "./shared";

export const GPT_IMAGE_25_BINDINGS: readonly SdkGenerationBinding[] = [
  "kie",
  "apimart",
  "fal",
  "grsai",
].map((provider) => ({
  legacyModelId: `${provider}-gpt-image-2-5`,
  sdkModelId: `${provider === "fal" ? "fal-ai" : provider}-gpt-image-2.5`,
  toSdkParams(payload) {
    if (provider === "grsai") {
      return {
        prompt: requireString(payload.prompt, "prompt"),
        gpt25Variant: "standard",
        gpt25AspectRatio: requireString(payload.aspectRatio, "aspectRatio"),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    }
    const params: SdkGenerationParams = {
      prompt: requireString(payload.prompt, "prompt"),
      gpt25Variant: requireString(payload.variant, "variant"),
      gpt25AspectRatio: requireString(payload.aspectRatio, "aspectRatio"),
      gpt25Resolution: requireString(payload.resolution, "resolution"),
      uploadedFilePaths: uploadedFilePaths(payload),
    };
    if (provider === "apimart")
      params.gpt25Channel = requireString(payload.channel, "channel");
    if (provider !== "kie")
      params.gpt25Quality = requireString(payload.quality, "quality");
    params.gpt25Background = requireString(payload.background, "background");
    if (provider === "apimart" || provider === "fal")
      params.gpt25Count = positiveInteger(payload.count);
    return params;
  },
}));
