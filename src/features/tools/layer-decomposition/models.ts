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
          name: `${model.name} · ${model.provider}`,
          providerId: capability.providerId,
          providerName: model.provider,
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
