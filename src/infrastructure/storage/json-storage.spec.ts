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
  getDefaultPresets,
  getHiddenModels,
  getRatioPresets,
  getShownExtensionModels,
  getToolParams,
  setShownExtensionModels,
} from "./index";

describe("JSON storage validation", () => {
  beforeEach(() => {
    localItems.clear();
  });

  it.each(["{", "null", "{}", '["16:9", 1]'])(
    "clears invalid ratio presets and uses defaults for %s",
    (stored) => {
      localItems.set("ratio_presets", stored);

      expect(getRatioPresets()).toEqual(getDefaultPresets());
      expect(localItems.has("ratio_presets")).toBe(false);
    },
  );

  it.each(["{", "null", "{}", '["model-a", null]'])(
    "clears invalid hidden models and uses caller defaults for %s",
    (stored) => {
      localItems.set("hidden_models", stored);

      expect(getHiddenModels(["default-model"])).toEqual(["default-model"]);
      expect(localItems.has("hidden_models")).toBe(false);
    },
  );

  it.each(["{", "null", "[]", '"text"'])(
    "clears invalid tool parameters and uses an empty object for %s",
    (stored) => {
      localItems.set("tool_params_quick-save", stored);

      expect(getToolParams("quick-save")).toEqual({});
      expect(localItems.has("tool_params_quick-save")).toBe(false);
    },
  );

  it.each(["{", "null", "{}", '["ext:a:m1", 1]'])(
    "clears invalid shown extension models and returns empty array for %s",
    (stored) => {
      localItems.set("shown_extension_models", stored);

      expect(getShownExtensionModels()).toEqual([]);
      expect(localItems.has("shown_extension_models")).toBe(false);
    },
  );

  it("keeps valid JSON values", () => {
    localItems.set("ratio_presets", '["2:1"]');
    localItems.set("hidden_models", '["model-a"]');
    localItems.set("tool_params_quick-save", '{"quality":10}');
    setShownExtensionModels(["ext:demo:m1"]);

    expect(getRatioPresets()).toEqual(["2:1"]);
    expect(getHiddenModels()).toEqual(["model-a"]);
    expect(getShownExtensionModels()).toEqual(["ext:demo:m1"]);
    expect(getToolParams("quick-save")).toEqual({ quality: 10 });
  });
});
