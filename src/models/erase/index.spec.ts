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
import { getEraseModel, getEraseModels } from "./index";

describe("erase model provider filtering", () => {
  beforeEach(() => {
    localItems.clear();
  });

  it("exposes exactly the three SDK-backed Fal erase models", () => {
    expect(getEraseModels()).toHaveLength(3);
    expect(getEraseModels().map((model) => model.id)).toEqual([
      "fal-flux-pro-erase",
      "fal-bria-eraser",
      "fal-finegrain-eraser",
    ]);
    expect(getEraseModels().every((model) => !("submit" in model))).toBe(true);
  });

  it("hides every FAL erase model when FAL is disabled", () => {
    expect(getEraseModels().length).toBeGreaterThan(0);

    setProviderEnabled("fal", false);

    expect(getEraseModels()).toEqual([]);
    expect(getEraseModel("fal-flux-pro-erase")).toBeUndefined();
  });
});
