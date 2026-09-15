import { UPSCALE_MODELS, normalizeUpscaleParams } from "../upscale-models";
import {
  requireObject,
  uploadedFilePaths,
  type SdkGenerationBinding,
} from "./shared";

export const UPSCALE_GENERATION_BINDINGS: readonly SdkGenerationBinding[] =
  UPSCALE_MODELS.map((model) => ({
    legacyModelId: model.id,
    sdkModelId: model.id,
    toSdkParams(payload) {
      const images = uploadedFilePaths(payload);
      if (images.length !== 1)
        throw new Error("Upscale requires exactly one image");
      return {
        ...normalizeUpscaleParams(
          model.id,
          requireObject(payload.upscaleParams, "upscaleParams"),
        ),
        uploadedFilePaths: images,
      };
    },
  }));
