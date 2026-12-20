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
import {
  getUpscaleModels,
  UPSCALE_MODELS,
} from "../../../infrastructure/ai-sdk/upscale-models";
import { SDK_LAYER_MODELS } from "../../../infrastructure/ai-sdk/layer-decomposition-models";
import { getSdkGenerationBinding } from "../../../infrastructure/ai-sdk/generation-registry";

beforeEach(() => {
  localItems.clear();
});

describe("layer tool catalog", () => {
  it("aligns dynamically with every SDK layer-capable image model", () => {
    expect(SDK_LAYER_MODELS.length).toBeGreaterThan(0);
    expect(LAYER_DECOMPOSITION_MODELS).toHaveLength(SDK_LAYER_MODELS.length);
    expect(
      LAYER_DECOMPOSITION_MODELS.map(
        (model) => getSdkGenerationBinding(model.id)?.sdkModelId,
      ).sort(),
    ).toEqual(SDK_LAYER_MODELS.map((model) => model.sdkModelId).sort());

    for (const model of LAYER_DECOMPOSITION_MODELS) {
      expect(model.sizes).toContain("auto");
      expect(model.sizes.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("filters layer-decomposition and upscale models by provider switch and restores on re-enable", () => {
    const layerProviders = [
      ...new Set(LAYER_DECOMPOSITION_MODELS.map((m) => m.providerId)),
    ];
    const upscaleProviders = [
      ...new Set(UPSCALE_MODELS.map((m) => m.providerId)),
    ];

    expect(getLayerDecompositionModels()).toHaveLength(
      LAYER_DECOMPOSITION_MODELS.length,
    );
    expect(getUpscaleModels()).toHaveLength(UPSCALE_MODELS.length);

    for (const pid of new Set([...layerProviders, ...upscaleProviders])) {
      setProviderEnabled(pid, false);
    }

    expect(getLayerDecompositionModels()).toEqual([]);
    expect(
      getLayerDecompositionModel(LAYER_DECOMPOSITION_MODELS[0].id),
    ).toBeUndefined();
    expect(getUpscaleModels()).toEqual([]);

    const reEnabledProviders = new Set([
      ...layerProviders.slice(0, 1),
      ...upscaleProviders,
    ]);
    for (const pid of reEnabledProviders) {
      setProviderEnabled(pid, true);
    }

    expect(
      [...new Set(getLayerDecompositionModels().map((m) => m.providerId))].sort(),
    ).toEqual(layerProviders.filter((pid) => reEnabledProviders.has(pid)).sort());
    expect(getUpscaleModels()).toHaveLength(UPSCALE_MODELS.length);
  });
});
