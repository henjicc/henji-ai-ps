import type { SdkGenerationBinding } from "./shared";
import { optionalString, requireString } from "./shared";

export const ERASE_GENERATION_BINDINGS: readonly SdkGenerationBinding[] = [
  {
    legacyModelId: "fal-flux-pro-erase",
    sdkModelId: "fal-flux-pro-erase",
    toSdkParams: (payload) => ({
      image: [requireString(payload._image, "_image")],
      mask: [requireString(payload._mask, "_mask")],
    }),
  },
  {
    legacyModelId: "fal-bria-eraser",
    sdkModelId: "fal-bria-eraser",
    toSdkParams: (payload) => ({
      image: [requireString(payload._image, "_image")],
      mask: [requireString(payload._mask, "_mask")],
    }),
  },
  {
    legacyModelId: "fal-finegrain-eraser",
    sdkModelId: "fal-finegrain-eraser",
    toSdkParams: (payload) => ({
      image: [requireString(payload._image, "_image")],
      mask: [requireString(payload._mask, "_mask")],
      mode: optionalString(payload.mode, "standard"),
    }),
  },
];
