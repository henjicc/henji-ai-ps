import { beforeEach, describe, it, expect, vi } from "vitest";

const { localItems } = vi.hoisted(() => ({
  localItems: new Map<string, string>(),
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
        getItem: vi.fn(),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
    },
  },
}));

import { ModelManager } from "./model-manager";
import {
  getDefaultEditModel,
  setDefaultEditModel,
  setHiddenModels,
  setProviderEnabled,
} from "../../infrastructure/storage";

beforeEach(() => {
  localItems.clear();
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
      "kie-seedream-5-0-pro",
      "kie-seedream-5-0-lite",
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
  it("defaults both tabs to the KIE GPT Image 2.5 model", () => {
    expect(ModelManager.getDefaultModelForTab("edit")?.id).toBe(
      "kie-gpt-image-2-5",
    );
    expect(ModelManager.getDefaultModelForTab("generate")?.id).toBe(
      "kie-gpt-image-2-5",
    );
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
      "modelscope-qwen-image-2512",
      "modelscope-qwen-image-edit-2511",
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
    setDefaultEditModel("modelscope-qwen-image-edit-2511");
    expect(getDefaultEditModel()).toBe("modelscope-z-image-turbo");

    setProviderEnabled("fal", true);
    setDefaultEditModel("fal-z-image-turbo");

    setProviderEnabled("fal", false);
    setProviderEnabled("modelscope", false);
    ModelManager.handleProviderAvailabilityChange();

    expect(ModelManager.getDefaultModelForTab("edit")?.id).not.toContain("fal");
    expect(
      ModelManager.getModel("modelscope-qwen-image-edit-2511"),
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
