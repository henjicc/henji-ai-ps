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
