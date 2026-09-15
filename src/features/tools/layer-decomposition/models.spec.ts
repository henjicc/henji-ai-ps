import { describe, expect, it } from "vitest";
import { LAYER_DECOMPOSITION_MODELS } from "./models";
import { SDK_LAYER_MODELS } from "../../../infrastructure/ai-sdk/layer-decomposition-models";
import { PHOTOSHOP_GENERATION_CAPABILITIES } from "../../../infrastructure/ai-sdk/application-profile";

describe("layer tool catalog", () => {
  it("includes every SDK layer-capable image model, including APIMart and official Volcengine", () => {
    expect(
      LAYER_DECOMPOSITION_MODELS.map((model) => model.providerId).sort(),
    ).toEqual(["apimart", "kie", "volcengine"]);
    expect(SDK_LAYER_MODELS.map((model) => model.sdkModelId).sort()).toEqual(
      PHOTOSHOP_GENERATION_CAPABILITIES.filter((item) =>
        item.profile.features.includes("supports-layer-decomposition"),
      )
        .map((item) => item.id)
        .sort(),
    );
    expect(LAYER_DECOMPOSITION_MODELS).toHaveLength(SDK_LAYER_MODELS.length);
    for (const model of LAYER_DECOMPOSITION_MODELS)
      expect(model.sizes).toEqual(["auto", "1K", "1.5K", "2K"]);
  });
});
