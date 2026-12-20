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

import { setProviderEnabled } from "../../infrastructure/storage";
import { ERASE_MODELS, getEraseModel, getEraseModels } from "./index";

describe("erase model provider filtering", () => {
  beforeEach(() => {
    localItems.clear();
  });

  it("exposes every registered SDK-backed erase model with unique ids and no legacy submit", () => {
    const models = getEraseModels();
    expect(models.length).toBeGreaterThan(0);
    expect(models.map((m) => m.id)).toEqual(ERASE_MODELS.map((m) => m.id));
    expect(new Set(models.map((m) => m.id)).size).toBe(models.length);
    expect(models.every((model) => !("submit" in model))).toBe(true);
  });

  it("hides erase models when their providers are disabled and restores on re-enable", () => {
    const providerIds = [
      ...new Set(ERASE_MODELS.map((m) => m.providerId || m.provider)),
    ];
    for (const pid of providerIds) {
      setProviderEnabled(pid, false);
    }

    expect(getEraseModels()).toEqual([]);
    expect(getEraseModel(ERASE_MODELS[0].id)).toBeUndefined();

    for (const pid of providerIds) {
      setProviderEnabled(pid, true);
    }
    expect(getEraseModels()).toHaveLength(ERASE_MODELS.length);
  });
});
