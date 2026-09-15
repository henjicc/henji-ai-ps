import type { SdkGenerationBinding } from "./shared";
import { layerDecompositionParams } from "../layer-decomposition-models";
import { positiveInteger, requireString, stringArray } from "./shared";

export const VOLCENGINE_GENERATION_BINDINGS: readonly SdkGenerationBinding[] = [
  {
    legacyModelId: "volcengine-seedream-5-0-pro",
    sdkModelId: "volcengine-seedream-5.0-pro",
    toSdkParams: (p) =>
      layerDecompositionParams("volcengine-seedream-5.0-pro", p) ?? {
        prompt: requireString(p.prompt, "prompt"),
        volcengineSeedream50ProMode: "generate",
        volcengineSeedream50ProAspectRatio: requireString(
          p._aspectRatio,
          "_aspectRatio",
        ),
        volcengineSeedream50ProResolution: requireString(
          p._resolution,
          "_resolution",
        ),
        volcengineSeedream50ProBackground: "opaque",
        uploadedFilePaths: stringArray(p._imagesToUpload, "_imagesToUpload"),
      },
  },
  {
    legacyModelId: "volcengine-seedream-5-0-lite",
    sdkModelId: "volcengine-seedream-5.0-lite",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      volcengineSeedream50LiteAspectRatio: requireString(
        p._aspectRatio,
        "_aspectRatio",
      ),
      volcengineSeedream50LiteResolution: requireString(
        p._resolution,
        "_resolution",
      ),
      volcengineSeedream50LiteCount: positiveInteger(p._count),
      uploadedFilePaths: stringArray(p._imagesToUpload, "_imagesToUpload"),
    }),
  },
];
