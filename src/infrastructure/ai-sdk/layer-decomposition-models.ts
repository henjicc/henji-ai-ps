import type { GenPayload } from "../../core/types";
import { PHOTOSHOP_GENERATION_PACKS } from "./model-packs";
import type { SdkGenerationParams } from "./generation-bindings/shared";
import { uploadedFilePaths } from "./generation-bindings/shared";

export const SDK_LAYER_MODELS = PHOTOSHOP_GENERATION_PACKS.flatMap(
  (pack) => pack.models,
)
  .filter(
    (model) =>
      model.meta.type === "image" &&
      model.meta.tags?.includes("layer-decomposition") &&
      typeof model.response?.structuredOutput === "function",
  )
  .map((model) => {
    const mode = model.params.find(
      (param) => param.transferKey === "layer-decomposition-mode",
    );
    const size = model.params.find(
      (param) => param.transferKey === "layer-output-size",
    );
    if (!mode || !size || !("options" in size) || !Array.isArray(size.options))
      throw new Error(
        `Missing layer decomposition parameters: ${model.meta.id}`,
      );
    return {
      sdkModelId: model.meta.id,
      providerId: model.meta.provider,
      modeParam: mode.id,
      sizeParam: size.id,
      sizes: size.options.map((option) => String(option.value)),
    };
  });

export function layerDecompositionParams(
  sdkModelId: string,
  payload: GenPayload,
): SdkGenerationParams | undefined {
  if (payload._layerDecomposition !== true) return undefined;
  const model = SDK_LAYER_MODELS.find((item) => item.sdkModelId === sdkModelId);
  if (!model) throw new Error("Model does not support layer decomposition");
  const images = uploadedFilePaths(payload);
  if (images.length !== 1)
    throw new Error("Layer decomposition requires exactly one document image");
  if (typeof payload.prompt !== "string" || payload.prompt.length > 5000)
    throw new Error("Invalid layer decomposition prompt");
  if (typeof payload.size !== "string" || !model.sizes.includes(payload.size))
    throw new Error("Invalid layer output size");
  return {
    prompt: payload.prompt,
    [model.modeParam]: "layer-decomposition",
    [model.sizeParam]: payload.size,
    uploadedFilePaths: images,
  };
}
