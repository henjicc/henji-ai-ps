import type { GenerationClientResult } from "@henjicc/ai-sdk/generation/core";
import type { LayerStack } from "../../../core/types/layer-stack";
import { MODELS } from "../../../models";
import { SDK_LAYER_MODELS } from "../../../infrastructure/ai-sdk/layer-decomposition-models";
import { getSdkGenerationBinding } from "../../../infrastructure/ai-sdk/generation-registry";
import { isProviderEnabled } from "../../../infrastructure/storage";

export const LAYER_DECOMPOSITION_MODELS = MODELS.flatMap((model) => {
  const sdkId = getSdkGenerationBinding(model.id)?.sdkModelId;
  const capability = SDK_LAYER_MODELS.find((item) => item.sdkModelId === sdkId);
  return capability
    ? [
        {
          id: model.id,
          modelName: model.name,
          name: `${model.name} · ${model.provider}`,
          providerId: capability.providerId,
          providerName: model.provider,
          kind: capability.kind,
          sizes: capability.sizes,
        },
      ]
    : [];
});

export function getLayerDecompositionModels() {
  return LAYER_DECOMPOSITION_MODELS.filter((model) =>
    isProviderEnabled(model.providerId),
  );
}

export function getLayerDecompositionModel(id: string) {
  return getLayerDecompositionModels().find((model) => model.id === id);
}

export function resolveLayerStackFromResult(
  modelId: string,
  result: Pick<GenerationClientResult, "structuredOutput" | "urls">,
): LayerStack | null {
  if (result.structuredOutput?.kind === "layer-stack") {
    return result.structuredOutput;
  }
  const model = LAYER_DECOMPOSITION_MODELS.find((item) => item.id === modelId);
  const urls = (result.urls ?? []).map((url) => url.trim()).filter(Boolean);
  if (model?.kind === "flat-rgba" && urls.length > 0) {
    const outputs: LayerStack["outputs"] = urls.map((url, index) => ({
      version: 1,
      sourceOutputIndex: index,
      zIndex: index,
      role: index === 0 ? "base" : "content",
      name: index === 0 ? "底图" : `图层 ${index}`,
      url,
      width: 0,
      height: 0,
      format: "png",
      ...(index > 0 ? { boundingBox: { normalized: [0, 0, 1000, 1000] } } : {}),
    }));
    return {
      version: 1,
      kind: "layer-stack",
      primary: outputs[0],
      outputs,
      metadata: {
        colorSpace: "srgb",
        alphaMode: "straight",
        compositeOperation: "source-over",
        order: "bottom-to-top",
      },
    };
  }
  return null;
}
