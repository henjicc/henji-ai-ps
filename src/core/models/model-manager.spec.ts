import { describe, it, expect } from "vitest";
import { ModelManager } from "./model-manager";

describe("ModelManager.compareVersionDesc", () => {
  it("orders newer versions first", () => {
    expect(ModelManager.compareVersionDesc("5.0-lite", "4.5")).toBeLessThan(0);
    expect(ModelManager.compareVersionDesc("4.0", "4.5")).toBeGreaterThan(0);
    expect(ModelManager.compareVersionDesc("4.5", "4.5")).toBe(0);
  });
});

describe("ModelManager.sortModels", () => {
  it("keeps the seedream family newest-first within PPIO", () => {
    const all = ModelManager.getAllModels();
    const ppioSeedream = all
      .filter((m) => m.provider === "PPIO" && m.sortFamily === "seedream")
      .map((m) => m.id);
    expect(ppioSeedream).toEqual([
      "seedream-5.0-lite",
      "seedream-4.5",
      "seedream-4.0",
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
