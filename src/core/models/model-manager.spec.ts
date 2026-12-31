import { beforeEach, describe, it, expect, vi } from "vitest";

const { localItems, secureItems } = vi.hoisted(() => ({
  localItems: new Map<string, string>(),
  secureItems: new Map<string, Uint8Array>(),
}));

vi.mock("../../globals", () => ({
  uxp: {
    storage: {
      localStorage: {
        getItem: (key: string) => localItems.get(key) ?? null,
        setItem: (key: string, value: string) => localItems.set(key, value),
        removeItem: (key: string) => localItems.delete(key),
      },
      secureStorage: {
        getItem: vi.fn(async (key: string) => secureItems.get(key) ?? null),
        setItem: vi.fn(async (key: string, value: Uint8Array) => {
          secureItems.set(key, value);
        }),
        removeItem: vi.fn(async (key: string) => {
          secureItems.delete(key);
        }),
      },
    },
  },
}));

import { ModelManager } from "./model-manager";
import {
  getComfyUiConfig,
  getComfyUiToken,
  getDefaultModel,
  getHiddenModels,
  getShownExtensionModels,
  isProviderEnabled,
  saveComfyUiConfig,
  saveComfyUiToken,
  setDefaultModel,
  setHiddenModels,
  setProviderEnabled,
  setShownExtensionModels,
} from "../../infrastructure/storage";
import type { Model } from "../types";

beforeEach(() => {
  localItems.clear();
  secureItems.clear();
  ModelManager.clearDynamicModels("comfyui");
});

describe("ModelManager.compareVersionDesc", () => {
  it("orders newer versions first", () => {
    expect(ModelManager.compareVersionDesc("5.0-lite", "4.5")).toBeLessThan(0);
    expect(ModelManager.compareVersionDesc("4.0", "4.5")).toBeGreaterThan(0);
    expect(ModelManager.compareVersionDesc("4.5", "4.5")).toBe(0);
  });
});

describe("ModelManager.sortModels", () => {
  it("uses the settings provider order in every model list", () => {
    const providerIds = [
      ...new Set(
        ModelManager.getAllModels().map(
          (model) => model.providerId || model.provider.toLowerCase(),
        ),
      ),
    ];

    expect(providerIds).toEqual([
      "apimart",
      "kie",
      "volcengine",
      "bailian",
      "fal",
      "grsai",
      "modelscope",
    ]);
  });

  it("keeps the KIE seedream family ordered newest-first", () => {
    const kieSeedream = ModelManager.getAllModels().filter(
      (m) => m.provider === "KIE" && m.sortFamily === "seedream",
    );
    expect(kieSeedream.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < kieSeedream.length; i++) {
      expect(
        ModelManager.compareVersionDesc(
          kieSeedream[i - 1].sortVersion,
          kieSeedream[i].sortVersion,
        ),
      ).toBeLessThanOrEqual(0);
    }
  });

  it("keeps provider groups contiguous", () => {
    const providers = ModelManager.getAllModels().map((m) => m.provider);
    const firstKie = providers.indexOf("KIE");
    const lastKie = providers.lastIndexOf("KIE");
    // every entry between first and last KIE is KIE
    for (let i = firstKie; i <= lastKie; i++) {
      expect(providers[i]).toBe("KIE");
    }
  });

  it("keeps dynamic extension providers contiguous in registration order and stable on re-registration", () => {
    const makeExtModel = (
      providerId: string,
      provider: string,
      suffix: string,
      name: string,
      sortFamily?: string,
    ): Model => ({
      id: `${providerId}:${suffix}`,
      name,
      provider,
      providerId,
      sortFamily,
      capabilities: { edit: true, generate: true, promptOptional: false },
      createPayload: () => ({}),
    });

    const alphaOther = makeExtModel("ext:alpha", "Alpha", "other", "Alpha Canvas");
    const alphaSeedream = makeExtModel(
      "ext:alpha",
      "Alpha",
      "seedream",
      "Seedream 5.0",
      "seedream",
    );
    const betaSeedream = makeExtModel(
      "ext:beta",
      "Beta",
      "seedream",
      "Seedream 5.5",
      "seedream",
    );
    const betaOther = makeExtModel("ext:beta", "Beta", "other", "Beta Studio");

    try {
      const builtInCount = ModelManager.getAllModels().length;
      // Intentionally put non-seedream before seedream in Alpha to verify in-provider sorting stays intact
      ModelManager.setDynamicModels("ext:alpha", [alphaOther, alphaSeedream]);
      ModelManager.setDynamicModels("ext:beta", [betaSeedream, betaOther]);

      const sorted = ModelManager.getAllModels();
      expect(sorted.slice(builtInCount).map((m) => m.id)).toEqual([
        "ext:alpha:seedream",
        "ext:alpha:other",
        "ext:beta:seedream",
        "ext:beta:other",
      ]);

      // Re-registering an existing extension must preserve its original position before Beta
      const alphaOtherV2 = makeExtModel(
        "ext:alpha",
        "Alpha",
        "other-v2",
        "Alpha Canvas 2",
      );
      ModelManager.setDynamicModels("ext:alpha", [alphaOtherV2, alphaSeedream]);

      const resorted = ModelManager.getAllModels();
      expect(resorted.slice(builtInCount).map((m) => m.id)).toEqual([
        "ext:alpha:seedream",
        "ext:alpha:other-v2",
        "ext:beta:seedream",
        "ext:beta:other",
      ]);
    } finally {
      ModelManager.clearDynamicModels("ext:alpha");
      ModelManager.clearDynamicModels("ext:beta");
    }
  });
});

describe("ModelManager provider availability", () => {
  it("defaults to the KIE GPT Image 2.6 model", () => {
    expect(ModelManager.getDefaultModel()?.id).toBe("kie-gpt-image-2-6");
  });

  it("hides superseded legacy versions by default and resets stale local hidden_models once", () => {
    localItems.set("hidden_models", JSON.stringify(["apimart-gpt-image-2-6"]));

    expect(ModelManager.isModelHidden("apimart-gpt-image-2-6")).toBe(false);
    expect(ModelManager.isModelHidden("kie-gpt-image-2")).toBe(true);
    expect(ModelManager.isModelHidden("apimart-nano-banana-2-lite")).toBe(true);
    expect(ModelManager.isModelHidden("kie-gpt-image-2-6")).toBe(false);

    // Subsequent user toggle persists cleanly without being reset again
    expect(ModelManager.toggleModelVisibility("apimart-nano-banana-2-lite")).toBe(
      true,
    );
    expect(ModelManager.isModelHidden("apimart-nano-banana-2-lite")).toBe(false);
    // Static defaultHidden classification remains unchanged when user toggles visibility
    expect(ModelManager.isModelDefaultHidden("apimart-nano-banana-2-lite")).toBe(
      true,
    );
    expect(ModelManager.isModelDefaultHidden("kie-gpt-image-2-6")).toBe(false);
  });

  it("scopes setProviderModelsVisibility atomically when modelIds subset is provided", () => {
    const kieModels = ModelManager.getAllModels().filter(
      (m) => (m.providerId || m.provider).toLowerCase() === "kie",
    );
    const primaryIds = kieModels
      .filter((m) => !ModelManager.isModelDefaultHidden(m.id))
      .map((m) => m.id);
    const legacyIds = kieModels
      .filter((m) => ModelManager.isModelDefaultHidden(m.id))
      .map((m) => m.id);
    expect(primaryIds.length).toBeGreaterThan(0);
    expect(legacyIds.length).toBeGreaterThan(0);

    // Disable only primary KIE models, then re-enable them: legacy models must stay hidden
    expect(ModelManager.setProviderModelsVisibility("kie", false, primaryIds)).toBe(
      true,
    );
    expect(primaryIds.every((id) => ModelManager.isModelHidden(id))).toBe(true);
    expect(legacyIds.every((id) => ModelManager.isModelHidden(id))).toBe(true);

    expect(ModelManager.setProviderModelsVisibility("kie", true, primaryIds)).toBe(
      true,
    );
    expect(primaryIds.every((id) => !ModelManager.isModelHidden(id))).toBe(true);
    expect(legacyIds.every((id) => ModelManager.isModelHidden(id))).toBe(true);

    // Empty subset or cross-provider IDs must be safe no-ops
    expect(ModelManager.setProviderModelsVisibility("kie", true, [])).toBe(false);
    expect(
      ModelManager.setProviderModelsVisibility("kie", true, [
        "apimart-nano-banana-2-lite",
      ]),
    ).toBe(false);
    expect(ModelManager.isModelHidden("apimart-nano-banana-2-lite")).toBe(true);
  });

  it("defaults ModelScope off", () => {
    expect(
      ModelManager.getVisibleModels().some(
        (model) => model.providerId === "modelscope",
      ),
    ).toBe(false);
  });

  it("falls back to an active visible model when stored default references an unknown or retired id", () => {
    const staleId = "retired-nonexistent-model";
    expect(ModelManager.getModel(staleId)).toBeUndefined();
    setDefaultModel(staleId);
    const fallback = ModelManager.getDefaultModel();
    expect(fallback).toBeDefined();
    expect(fallback?.id).toBe(ModelManager.getVisibleModels()[0]?.id);
    expect(fallback?.id).not.toBe(staleId);
  });

  it("restores per-model visibility after a provider is re-enabled", () => {
    setProviderEnabled("modelscope", true);
    setHiddenModels([]);
    expect(ModelManager.toggleModelVisibility("modelscope-z-image-turbo")).toBe(
      true,
    );

    setProviderEnabled("modelscope", false);
    ModelManager.handleProviderAvailabilityChange();
    setProviderEnabled("modelscope", true);
    ModelManager.handleProviderAvailabilityChange();

    expect(ModelManager.isModelHidden("modelscope-z-image-turbo")).toBe(true);
    expect(ModelManager.getModel("modelscope-z-image-turbo")).toBeUndefined();
    expect(
      ModelManager.getVisibleModels().some(
        (model) => model.id === "modelscope-z-image-turbo",
      ),
    ).toBe(false);
  });

  it("falls back from a disabled provider, blocks stale model ids, and restores preference on re-enable", () => {
    setProviderEnabled("modelscope", true);
    setDefaultModel("modelscope-firered-image-edit-1-1");
    expect(getDefaultModel()).toBe("modelscope-z-image-turbo");

    setProviderEnabled("fal", true);
    setDefaultModel("fal-z-image-turbo");

    setProviderEnabled("fal", false);
    setProviderEnabled("modelscope", false);
    ModelManager.handleProviderAvailabilityChange();

    expect(ModelManager.getDefaultModel()?.id).not.toContain("fal");
    expect(
      ModelManager.getModel("modelscope-firered-image-edit-1-1"),
    ).toBeUndefined();
    expect(ModelManager.getModel("fal-z-image-turbo")).toBeUndefined();

    setProviderEnabled("fal", true);
    ModelManager.handleProviderAvailabilityChange();
    expect(ModelManager.getDefaultModel()?.id).toBe("fal-z-image-turbo");
  });
});

describe("ModelManager.getSupportedParams / filterParams", () => {
  it("exposes ModelScope advanced params via capabilities", () => {
    const params = ModelManager.getSupportedParams("modelscope-z-image-turbo");
    expect(params.negativePrompt).toBeDefined();
    expect(params.steps).toBeDefined();
    expect(params.guidance).toBeUndefined();
    expect(params.maxSize).toBeDefined();
    expect(params.quality).toBeUndefined();
  });

  it("drops unsupported params", () => {
    const filtered = ModelManager.filterParams("modelscope-z-image-turbo", {
      prompt: "x",
      steps: 9,
      resolution: "2K",
    });
    expect(filtered).toHaveProperty("prompt");
    expect(filtered).toHaveProperty("steps");
    expect(filtered).not.toHaveProperty("resolution");
  });
});

describe("ModelManager dynamic ComfyUI models", () => {
  const sampleComfyModel: Model = {
    id: "comfyui:flux-edit",
    name: "Flux Edit",
    provider: "ComfyUI",
    providerId: "comfyui",
    sortFamily: "comfyui",
    capabilities: { edit: true, generate: false, promptOptional: false },
    createPayload: () => ({}),
  };

  it("gates ComfyUI dynamic models behind comfyui_config.enabled and appends them after static providers", () => {
    expect(isProviderEnabled("comfyui")).toBe(false);
    ModelManager.setDynamicModels("comfyui", [sampleComfyModel]);

    expect(ModelManager.getAllModels().at(-1)?.id).toBe("comfyui:flux-edit");
    expect(ModelManager.getModel("comfyui:flux-edit")).toBeUndefined();
    expect(
      ModelManager.getVisibleModels().some((m) => m.id === "comfyui:flux-edit"),
    ).toBe(false);

    saveComfyUiConfig({ enabled: true, baseUrl: "http://127.0.0.1:8188/" });
    expect(isProviderEnabled("comfyui")).toBe(true);
    expect(ModelManager.getModel("comfyui:flux-edit")?.name).toBe("Flux Edit");
    expect(
      ModelManager.getVisibleModels().some((m) => m.id === "comfyui:flux-edit"),
    ).toBe(true);

    expect(ModelManager.toggleModelVisibility("comfyui:flux-edit")).toBe(true);
    expect(ModelManager.getModel("comfyui:flux-edit")).toBeUndefined();

    ModelManager.clearDynamicModels("comfyui");
    expect(
      ModelManager.getAllModels().some((m) => m.id === "comfyui:flux-edit"),
    ).toBe(false);
  });

  it("validates ComfyUI server URLs and stores bearer tokens exclusively in secureStorage", async () => {
    expect(getComfyUiConfig()).toEqual({
      enabled: false,
      baseUrl: "http://127.0.0.1:8188",
    });

    expect(() =>
      saveComfyUiConfig({ baseUrl: "ftp://127.0.0.1:8188" }),
    ).toThrow(/Invalid ComfyUI server URL/i);
    expect(() =>
      saveComfyUiConfig({ baseUrl: "http://user:pass@127.0.0.1:8188" }),
    ).toThrow(/Invalid ComfyUI server URL/i);

    const saved = saveComfyUiConfig({
      enabled: true,
      baseUrl: "https://comfy.local/api/",
    });
    expect(saved).toEqual({
      enabled: true,
      baseUrl: "https://comfy.local/api",
    });

    await saveComfyUiToken("secret-comfy-token");
    expect(await getComfyUiToken()).toBe("secret-comfy-token");
    expect(localItems.get("comfyui_config")).not.toContain("secret-comfy-token");
    expect(secureItems.has("api_key_comfyui")).toBe(true);

    await saveComfyUiToken("");
    expect(await getComfyUiToken()).toBe("");
    expect(secureItems.has("api_key_comfyui")).toBe(false);
  });
});

describe("ModelManager extension defaultHidden visibility", () => {
  const makeExtModel = (
    id: string,
    name: string,
    defaultHidden?: boolean,
  ): Model => ({
    id,
    name,
    provider: "DemoExt",
    providerId: "ext:demo",
    ...(defaultHidden !== undefined ? { defaultHidden } : {}),
    capabilities: { edit: true, generate: true },
    createPayload: () => ({}),
  });

  it("hides defaultHidden extension models until explicitly shown, supports batch toggle, and falls back if selected model becomes hidden", () => {
    const newId = "ext:demo:model-v2";
    const oldId = "ext:demo:model-v1";
    const addedHiddenId = "ext:demo:model-v0";
    try {
      ModelManager.setDynamicModels("ext:demo", [
        makeExtModel(newId, "Model V2"),
        makeExtModel(oldId, "Model V1", true),
      ]);

      expect(ModelManager.isModelDefaultHidden(newId)).toBe(false);
      expect(ModelManager.isModelDefaultHidden(oldId)).toBe(true);
      expect(ModelManager.isModelHidden(newId)).toBe(false);
      expect(ModelManager.isModelHidden(oldId)).toBe(true);
      expect(ModelManager.getHiddenModelIds()).toContain(oldId);

      // Even if oldId was previously in hidden_models, toggling it on removes from hidden and adds to shown.
      setHiddenModels([oldId]);
      expect(ModelManager.toggleModelVisibility(oldId)).toBe(true);
      expect(ModelManager.isModelHidden(oldId)).toBe(false);
      expect(getHiddenModels([], false)).not.toContain(oldId);
      expect(getShownExtensionModels()).toContain(oldId);

      // Toggling defaultHidden model off removes it from shown without adding to hidden_models.
      expect(ModelManager.toggleModelVisibility(oldId)).toBe(true);
      expect(ModelManager.isModelHidden(oldId)).toBe(true);
      expect(getHiddenModels([], false)).not.toContain(oldId);
      expect(getShownExtensionModels()).not.toContain(oldId);

      // Batch toggle: off hides primary into hidden_models and keeps defaultHidden out of hidden_models.
      expect(
        ModelManager.setProviderModelsVisibility("ext:demo", false, [
          newId,
          oldId,
        ]),
      ).toBe(true);
      expect(getHiddenModels([], false)).toContain(newId);
      expect(getHiddenModels([], false)).not.toContain(oldId);

      // Batch toggle on: shows both, putting only defaultHidden into shown_extension_models.
      expect(
        ModelManager.setProviderModelsVisibility("ext:demo", true, [
          newId,
          oldId,
        ]),
      ).toBe(true);
      expect(getHiddenModels([], false)).not.toContain(newId);
      expect(getShownExtensionModels()).toEqual([oldId]);

      // Newly introduced defaultHidden model defaults hidden while user-opened oldId stays open.
      ModelManager.setDynamicModels("ext:demo", [
        makeExtModel(newId, "Model V2", true),
        makeExtModel(oldId, "Model V1", true),
        makeExtModel(addedHiddenId, "Model V0", true),
      ]);
      expect(ModelManager.isModelHidden(newId)).toBe(true);
      expect(ModelManager.isModelHidden(addedHiddenId)).toBe(true);
      expect(ModelManager.isModelHidden(oldId)).toBe(false);

      // Selected default model turning hidden safely falls back without throwing.
      setDefaultModel(newId);
      const fallback = ModelManager.getDefaultModel();
      expect(fallback).toBeDefined();
      expect(fallback?.id).not.toBe(newId);
      setShownExtensionModels([]);
    } finally {
      ModelManager.clearDynamicModels("ext:demo");
    }
  });
});
