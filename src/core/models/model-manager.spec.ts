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
  getDefaultEditModel,
  isProviderEnabled,
  saveComfyUiConfig,
  saveComfyUiToken,
  setDefaultEditModel,
  setHiddenModels,
  setProviderEnabled,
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

  it("keeps the KIE seedream family newest-first", () => {
    const all = ModelManager.getAllModels();
    const kieSeedream = all
      .filter((m) => m.provider === "KIE" && m.sortFamily === "seedream")
      .map((m) => m.id);
    expect(kieSeedream).toEqual([
      "kie-seedream-5-5",
      "kie-seedream-5-0-pro",
      "kie-seedream-5-0-lite",
      "kie-seedream-5-0-flash",
    ]);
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
});

describe("ModelManager provider availability", () => {
  it("defaults both tabs to the KIE GPT Image 2.6 model", () => {
    expect(ModelManager.getDefaultModelForTab("edit")?.id).toBe(
      "kie-gpt-image-2-6",
    );
    expect(ModelManager.getDefaultModelForTab("generate")?.id).toBe(
      "kie-gpt-image-2-6",
    );
  });

  it("hides superseded legacy versions by default and resets stale local hidden_models once", () => {
    localItems.set("hidden_models", JSON.stringify(["apimart-gpt-image-2-6"]));

    expect(ModelManager.isModelHidden("apimart-gpt-image-2-6")).toBe(false);
    for (const supersededId of [
      "kie-gpt-image-2",
      "kie-gpt-image-2-5",
      "apimart-nano-banana-2",
      "apimart-nano-banana-2-1",
      "apimart-nano-banana-2-lite",
      "apimart-nano-banana-pro",
      "kie-seedream-5-0-pro",
      "kie-seedream-5-0-lite",
      "bailian-qwen-image-2-1",
      "kie-qwen-image-2-1",
      "fal-flux-3",
      "apimart-mai-image-2-6",
    ]) {
      expect(ModelManager.isModelHidden(supersededId)).toBe(true);
    }
    for (const keptId of [
      "kie-gpt-image-2-6",
      "apimart-nano-banana-3",
      "kie-seedream-5-5",
      "kie-seedream-5-0-flash",
      "fal-flux-3-1",
      "apimart-mai-image-2-7",
      "bailian-qwen-image-3-0",
    ]) {
      expect(ModelManager.isModelHidden(keptId)).toBe(false);
    }

    // Subsequent user toggle persists cleanly without being reset again
    expect(ModelManager.toggleModelVisibility("apimart-nano-banana-2-lite")).toBe(
      true,
    );
    expect(ModelManager.isModelHidden("apimart-nano-banana-2-lite")).toBe(false);
  });

  it("defaults ModelScope off", () => {
    expect(
      ModelManager.getVisibleModels().some(
        (model) => model.providerId === "modelscope",
      ),
    ).toBe(false);
  });

  it("keeps only the Fal Z Image Turbo variant available in Edit", () => {
    const editableZImageIds = ModelManager.getAllModels()
      .filter(
        (model) =>
          model.name.toLowerCase().replaceAll("-", " ") === "z image turbo" &&
          model.capabilities.edit !== false,
      )
      .map((model) => model.id);

    expect(editableZImageIds).toEqual(["fal-z-image-turbo"]);
  });

  it("does not expose any retired model", () => {
    for (const retiredId of [
      "kie-gpt-image-1.5",
      "kie-seedream-4-0",
      "kie-seedream-4-5",
      "grsai-gpt-image-15",
      "modelscope-firered-image-edit-1-1",
      "modelscope-hidream-o1-image",
      "volcengine-seedream-5-0-lite",
    ]) {
      expect(
        ModelManager.getAllModels().some((model) => model.id === retiredId),
      ).toBe(false);
      expect(ModelManager.getModel(retiredId)).toBeUndefined();
    }
    setDefaultEditModel("volcengine-seedream-5-0-lite");
    const fallback = ModelManager.getDefaultModelForTab("edit");
    expect(fallback).toBeDefined();
    expect(fallback?.id).toBe(ModelManager.getVisibleModels()[0]?.id);
    expect(fallback?.id).not.toBe("volcengine-seedream-5-0-lite");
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
    setDefaultEditModel("modelscope-firered-image-edit-1-1");
    expect(getDefaultEditModel()).toBe("modelscope-z-image-turbo");

    setProviderEnabled("fal", true);
    setDefaultEditModel("fal-z-image-turbo");

    setProviderEnabled("fal", false);
    setProviderEnabled("modelscope", false);
    ModelManager.handleProviderAvailabilityChange();

    expect(ModelManager.getDefaultModelForTab("edit")?.id).not.toContain("fal");
    expect(
      ModelManager.getModel("modelscope-firered-image-edit-1-1"),
    ).toBeUndefined();
    expect(ModelManager.getModel("fal-z-image-turbo")).toBeUndefined();

    setProviderEnabled("fal", true);
    ModelManager.handleProviderAvailabilityChange();
    expect(ModelManager.getDefaultModelForTab("edit")?.id).toBe(
      "fal-z-image-turbo",
    );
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
