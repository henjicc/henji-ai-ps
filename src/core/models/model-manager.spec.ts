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
  it("defaults both tabs to the APIMart GPT Image 2 model", () => {
    expect(ModelManager.getDefaultModelForTab("edit")?.id).toBe(
      "apimart-gpt-image-2",
    );
    expect(ModelManager.getDefaultModelForTab("generate")?.id).toBe(
      "apimart-gpt-image-2",
    );
  });

  it("keeps PPIO out of public models and defaults ModelScope off", () => {
    expect(
      ModelManager.getAllModels().some(
        (model) =>
          (model.providerId || model.provider).toLowerCase() === "ppio",
      ),
    ).toBe(false);
    expect(
      ModelManager.getVisibleModels().some(
        (model) => model.providerId === "modelscope",
      ),
    ).toBe(false);
  });

  it("hides every GPT Image 1.5 model by default", () => {
    const gptImage15Ids = ModelManager.getAllModels()
      .filter(
        (model) =>
          (model.sortFamily || "").toLowerCase() === "gpt image" &&
          model.sortVersion === "1.5",
      )
      .map((model) => model.id);

    expect(gptImage15Ids).toEqual(["grsai-gpt-image-15"]);
    expect(gptImage15Ids.every((id) => ModelManager.isModelHidden(id))).toBe(
      true,
    );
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

  it("allows a default-hidden model to be enabled explicitly", () => {
    expect(ModelManager.isModelHidden("grsai-gpt-image-15")).toBe(true);

    expect(ModelManager.toggleModelVisibility("grsai-gpt-image-15")).toBe(true);

    expect(ModelManager.isModelHidden("grsai-gpt-image-15")).toBe(false);
    expect(ModelManager.getModel("grsai-gpt-image-15")).toBeDefined();
  });

  it("does not expose the three retired KIE models", () => {
    for (const retiredId of [
      "kie-gpt-image-1.5",
      "kie-seedream-4-0",
      "kie-seedream-4-5",
    ]) {
      expect(
        ModelManager.getAllModels().some((model) => model.id === retiredId),
      ).toBe(false);
      expect(ModelManager.getModel(retiredId)).toBeUndefined();
    }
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

  it("falls back from a disabled provider and blocks stale model ids", () => {
    setProviderEnabled("modelscope", true);
    setDefaultEditModel("modelscope-qwen-image-edit-2511");

    setProviderEnabled("modelscope", false);
    ModelManager.handleProviderAvailabilityChange();

    expect(getDefaultEditModel()).not.toContain("modelscope");
    expect(
      ModelManager.getModel("modelscope-qwen-image-edit-2511"),
    ).toBeUndefined();
  });
});

describe("ModelManager.getSupportedParams / filterParams", () => {
  it("exposes ModelScope advanced params via capabilities", () => {
    const params = ModelManager.getSupportedParams("modelscope-z-image-turbo");
    expect(params.negativePrompt).toBeDefined();
    expect(params.steps).toBeDefined();
    expect(params.guidance).toBeDefined();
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
