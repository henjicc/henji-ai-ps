import { beforeEach, describe, expect, it, vi } from "vitest";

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

import {
  getDefaultEditModel,
  getDefaultGenModel,
  getHiddenModels,
  getProviderConfig,
  getProviders,
  isProviderEnabled,
  setProviderEnabled,
} from "./index";

describe("provider settings", () => {
  beforeEach(() => {
    localItems.clear();
  });

  it("only exposes user-manageable providers", () => {
    expect(getProviders().map((provider) => provider.id)).toEqual([
      "apimart",
      "kie",
      "volcengine",
      "bailian",
      "fal",
      "grsai",
      "modelscope",
    ]);
  });

  it("uses the configured APIMart and KIE registration links", () => {
    expect(getProviderConfig("apimart")?.apiKeyUrl).toBe(
      "https://apimart.ai/register?aff=cGPOZd",
    );
    expect(getProviderConfig("kie")?.apiKeyUrl).toBe(
      "https://kie.ai?ref=eef20ef0b0595cad227d45b29c635f6c",
    );
  });

  it("defaults both tabs to APIMart GPT Image 2", () => {
    expect(getDefaultEditModel()).toBe("apimart-gpt-image-2");
    expect(getDefaultGenModel()).toBe("apimart-gpt-image-2");
  });

  it.each([
    ["kie-gpt-image-1.5", "kie-gpt-image-2"],
    ["kie-seedream-4-0", "kie-seedream-5-0-lite"],
    ["kie-seedream-4-5", "kie-seedream-5-0-lite"],
  ])("migrates retired default model %s to %s", (retiredId, replacementId) => {
    localItems.set("default_edit_model", retiredId);
    localItems.set("default_gen_model", retiredId);

    expect(getDefaultEditModel()).toBe(replacementId);
    expect(getDefaultGenModel()).toBe(replacementId);
    expect(localItems.get("default_edit_model")).toBe(replacementId);
    expect(localItems.get("default_gen_model")).toBe(replacementId);
  });

  it("removes retired KIE ids from persisted hidden models", () => {
    localItems.set(
      "hidden_models",
      JSON.stringify([
        "kie-gpt-image-1.5",
        "kie-seedream-4-0",
        "kie-seedream-4-5",
        "grsai-gpt-image-15",
      ]),
    );

    expect(getHiddenModels()).toEqual(["grsai-gpt-image-15"]);
    expect(localItems.get("hidden_models")).toBe(
      JSON.stringify(["grsai-gpt-image-15"]),
    );
  });

  it("defaults ModelScope off and the other public providers on", () => {
    expect(isProviderEnabled("modelscope")).toBe(false);
    expect(isProviderEnabled("kie")).toBe(true);
    expect(isProviderEnabled("grsai")).toBe(true);
    expect(isProviderEnabled("fal")).toBe(true);
  });

  it("persists public provider state but never enables internal PPIO", () => {
    setProviderEnabled("modelscope", true);
    setProviderEnabled("kie", false);
    setProviderEnabled("ppio", true);

    expect(isProviderEnabled("modelscope")).toBe(true);
    expect(isProviderEnabled("kie")).toBe(false);
    expect(isProviderEnabled("ppio")).toBe(false);
    expect(localItems.has("provider_enabled_ppio")).toBe(false);
  });
});
