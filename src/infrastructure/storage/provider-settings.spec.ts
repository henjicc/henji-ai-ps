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
      "kie",
      "apimart",
      "fal",
      "bailian",
      "volcengine",
      "modelscope",
      "grsai",
    ]);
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
