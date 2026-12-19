import { beforeEach, describe, expect, it, vi } from "vitest";

const { localItems } = vi.hoisted(() => ({
  localItems: new Map<string, string>(),
}));

vi.mock("../../../globals", () => ({
  uxp: {
    storage: {
      localStorage: {
        getItem: (key: string) => localItems.get(key) ?? null,
        setItem: (key: string, value: string) => localItems.set(key, value),
        removeItem: (key: string) => localItems.delete(key),
      },
      secureStorage: {
        getItem: vi.fn(),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
    },
  },
}));

import {
  getLayerDecompositionModel,
  getLayerDecompositionModels,
  LAYER_DECOMPOSITION_MODELS,
} from "./models";
import { setProviderEnabled } from "../../../infrastructure/storage";
import { getUpscaleModels } from "../../../infrastructure/ai-sdk/upscale-models";
import { SDK_LAYER_MODELS } from "../../../infrastructure/ai-sdk/layer-decomposition-models";

beforeEach(() => {
  localItems.clear();
});

describe("layer tool catalog", () => {
  it("includes every SDK layer-capable image model, including APIMart and official Volcengine", () => {
    expect(
      [...new Set(LAYER_DECOMPOSITION_MODELS.map((model) => model.providerId))].sort(),
    ).toEqual(["apimart", "fal", "kie", "volcengine"]);
    expect(SDK_LAYER_MODELS.map((model) => model.sdkModelId).sort()).toEqual([
      "apimart-seedream-5.0-pro",
      "apimart-seedream-5.5",
      "fal-ai-nano-banana-3",
      "fal-ai-seedream-5.5",
      "kie-nano-banana-3",
      "kie-seedream-5.0-flash",
      "kie-seedream-5.0-pro",
      "kie-seedream-5.5",
      "volcengine-seedream-5.0-flash",
      "volcengine-seedream-5.0-pro",
      "volcengine-seedream-5.5",
    ]);
    expect(LAYER_DECOMPOSITION_MODELS).toHaveLength(SDK_LAYER_MODELS.length);
    for (const model of LAYER_DECOMPOSITION_MODELS) {
      expect(model.sizes).toContain("auto");
      expect(model.sizes.length).toBeGreaterThanOrEqual(4);
    }
  });

  it("filters layer-decomposition and upscale models by provider switch and restores on re-enable", () => {
    expect(getLayerDecompositionModels()).toHaveLength(11);
    expect(getUpscaleModels().length).toBeGreaterThan(0);

    setProviderEnabled("apimart", false);
    setProviderEnabled("kie", false);
    setProviderEnabled("volcengine", false);
    setProviderEnabled("fal", false);

    expect(getLayerDecompositionModels()).toEqual([]);
    expect(getLayerDecompositionModel("apimart-seedream-5-0-pro")).toBeUndefined();
    expect(getUpscaleModels()).toEqual([]);

    setProviderEnabled("apimart", true);
    setProviderEnabled("fal", true);

    expect(
      [...new Set(getLayerDecompositionModels().map((m) => m.providerId))].sort(),
    ).toEqual(["apimart", "fal"]);
    expect(getUpscaleModels().length).toBeGreaterThan(0);
  });
});
