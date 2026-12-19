import type { GenPayload } from "../../core/types";
import { PHOTOSHOP_GENERATION_PACKS } from "./model-packs";
import type { SdkGenerationParams } from "./generation-bindings/shared";
import { uploadedFilePaths } from "./generation-bindings/shared";

export interface SdkLayerDecompositionModel {
  readonly sdkModelId: string;
  readonly providerId: string;
  readonly kind: "structured" | "flat-rgba";
  readonly modeParam: string;
  readonly sizeParam: string;
  readonly sizes: readonly string[];
  readonly numLayersParam?: string;
  readonly defaultNumLayers?: number;
  readonly aspectRatioParam?: string;
}

export const SDK_LAYER_MODELS: readonly SdkLayerDecompositionModel[] =
  PHOTOSHOP_GENERATION_PACKS.flatMap((pack) => pack.models)
    .filter(
      (model) =>
        model.meta.type === "image" &&
        model.meta.tags?.includes("layer-decomposition"),
    )
    .flatMap((model): SdkLayerDecompositionModel[] => {
      if (typeof model.response?.structuredOutput === "function") {
        const mode = model.params.find(
          (param) => param.transferKey === "layer-decomposition-mode",
        );
        const size = model.params.find(
          (param) => param.transferKey === "layer-output-size",
        );
        if (
          !mode ||
          !size ||
          !("options" in size) ||
          !Array.isArray(size.options)
        ) {
          throw new Error(
            `Missing layer decomposition parameters: ${model.meta.id}`,
          );
        }
        return [
          {
            sdkModelId: model.meta.id,
            providerId: model.meta.provider,
            kind: "structured",
            modeParam: mode.id,
            sizeParam: size.id,
            sizes: size.options.map((option) => String(option.value)),
          },
        ];
      }

      // Flat full-canvas RGBA layer stacks (e.g. Nano Banana 3 layer-decomposition)
      const mode = model.params.find(
        (param) =>
          "options" in param &&
          Array.isArray(param.options) &&
          param.options.some((opt) => opt.value === "layer-decomposition"),
      );
      const resolution = model.params.find(
        (param) =>
          /resolution/i.test(param.id) &&
          "options" in param &&
          Array.isArray(param.options),
      );
      const numLayers = model.params.find((param) =>
        /numlayers/i.test(param.id),
      );
      const aspectRatio = model.params.find((param) =>
        /aspectratio/i.test(param.id),
      );
      if (
        !mode ||
        !resolution ||
        !("options" in resolution) ||
        !Array.isArray(resolution.options)
      ) {
        return [];
      }
      const rawSizes = resolution.options.map((option) => String(option.value));
      return [
        {
          sdkModelId: model.meta.id,
          providerId: model.meta.provider,
          kind: "flat-rgba",
          modeParam: mode.id,
          sizeParam: resolution.id,
          sizes: rawSizes.includes("auto") ? rawSizes : ["auto", ...rawSizes],
          ...(numLayers
            ? {
                numLayersParam: numLayers.id,
                defaultNumLayers:
                  typeof numLayers.default === "number"
                    ? numLayers.default
                    : 4,
              }
            : {}),
          ...(aspectRatio ? { aspectRatioParam: aspectRatio.id } : {}),
        },
      ];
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

  if (model.kind === "flat-rgba") {
    const resolvedSize =
      payload.size === "auto"
        ? model.sizes.includes("2K")
          ? "2K"
          : (model.sizes.find((s) => s !== "auto") ?? "1K")
        : payload.size;
    return {
      prompt: payload.prompt,
      [model.modeParam]: "layer-decomposition",
      [model.sizeParam]: resolvedSize,
      ...(model.aspectRatioParam ? { [model.aspectRatioParam]: "smart" } : {}),
      ...(model.numLayersParam
        ? { [model.numLayersParam]: model.defaultNumLayers ?? 4 }
        : {}),
      uploadedFilePaths: images,
    };
  }

  return {
    prompt: payload.prompt,
    [model.modeParam]: "layer-decomposition",
    [model.sizeParam]: payload.size,
    uploadedFilePaths: images,
  };
}
