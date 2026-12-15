import { beforeEach, describe, expect, it, vi } from "vitest";

const { localItems, secureItems, secureSetItem, secureGetItem, secureRemoveItem } =
  vi.hoisted(() => {
    const secureItems = new Map<string, Uint8Array>();
    return {
      localItems: new Map<string, string>(),
      secureItems,
      secureGetItem: vi.fn(async (key: string) => secureItems.get(key) ?? null),
      secureSetItem: vi.fn(async (key: string, value: Uint8Array) => {
        secureItems.set(key, value);
      }),
      secureRemoveItem: vi.fn(async (key: string) => {
        secureItems.delete(key);
      }),
    };
  });

vi.mock("../../globals", () => ({
  uxp: {
    storage: {
      localStorage: {
        getItem: (key: string) => localItems.get(key) ?? null,
        setItem: (key: string, value: string) => localItems.set(key, value),
        removeItem: (key: string) => localItems.delete(key),
      },
      secureStorage: {
        getItem: secureGetItem,
        setItem: secureSetItem,
        removeItem: secureRemoveItem,
      },
    },
  },
}));

import {
  getApiKey,
  getDefaultEditModel,
  getDefaultGenModel,
  getHiddenModels,
  getProviderConfig,
  getProviders,
  isProviderEnabled,
  saveApiKey,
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

  it("defaults both tabs to KIE GPT Image 2.5", () => {
    expect(getDefaultEditModel()).toBe("kie-gpt-image-2-5");
    expect(getDefaultGenModel()).toBe("kie-gpt-image-2-5");
  });

  it("preserves saved model choices when the initial default changes", () => {
    localItems.set("default_edit_model", "apimart-gpt-image-2");
    localItems.set("default_gen_model", "kie-gpt-image-2");
    expect(getDefaultEditModel()).toBe("apimart-gpt-image-2");
    expect(getDefaultGenModel()).toBe("kie-gpt-image-2");
  });

  it.each([
    ["kie-gpt-image-1.5", "kie-gpt-image-2"],
    ["kie-seedream-4-0", "kie-seedream-5-0-lite"],
    ["kie-seedream-4-5", "kie-seedream-5-0-lite"],
    ["grsai-gpt-image-15", "grsai-gpt-image-2"],
    ["modelscope-qwen-image-2512", "modelscope-z-image-turbo"],
    ["modelscope-qwen-image-edit-2511", "modelscope-z-image-turbo"],
    ["modelscope-firered-image-edit-1-1", "modelscope-z-image-turbo"],
    ["modelscope-hidream-o1-image", "modelscope-z-image-turbo"],
  ])("migrates retired default model %s to %s", (retiredId, replacementId) => {
    localItems.set("default_edit_model", retiredId);
    localItems.set("default_gen_model", retiredId);

    expect(getDefaultEditModel()).toBe(replacementId);
    expect(getDefaultGenModel()).toBe(replacementId);
    expect(localItems.get("default_edit_model")).toBe(replacementId);
    expect(localItems.get("default_gen_model")).toBe(replacementId);
  });

  it("removes every retired id from persisted hidden models", () => {
    localItems.set(
      "hidden_models",
      JSON.stringify([
        "kie-gpt-image-1.5",
        "kie-seedream-4-0",
        "kie-seedream-4-5",
        "grsai-gpt-image-15",
        "modelscope-qwen-image-2512",
        "modelscope-qwen-image-edit-2511",
        "modelscope-firered-image-edit-1-1",
        "modelscope-hidream-o1-image",
        "apimart-gpt-image-2",
      ]),
    );

    expect(getHiddenModels()).toEqual(["apimart-gpt-image-2"]);
    expect(localItems.get("hidden_models")).toBe(
      JSON.stringify(["apimart-gpt-image-2"]),
    );
  });

  it("defaults ModelScope off and the other public providers on", () => {
    expect(isProviderEnabled("modelscope")).toBe(false);
    expect(isProviderEnabled("kie")).toBe(true);
    expect(isProviderEnabled("grsai")).toBe(true);
    expect(isProviderEnabled("fal")).toBe(true);
  });

  it("persists public provider state and ignores unknown providers", () => {
    setProviderEnabled("modelscope", true);
    setProviderEnabled("kie", false);
    setProviderEnabled("unknown-provider", true);

    expect(isProviderEnabled("modelscope")).toBe(true);
    expect(isProviderEnabled("kie")).toBe(false);
    expect(isProviderEnabled("unknown-provider")).toBe(false);
    expect(localItems.has("provider_enabled_unknown-provider")).toBe(false);
  });

  it("propagates secureStorage write failures and redacts read errors without leaking keys", async () => {
    secureItems.clear();
    secureSetItem.mockRejectedValueOnce(new Error("secureStorage quota full"));
    await expect(saveApiKey("kie", "sk-secret-123456")).rejects.toThrow(
      "secureStorage quota full",
    );

    await saveApiKey("kie", "sk-secret-123456");
    expect(await getApiKey("kie")).toBe("sk-secret-123456");

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    secureGetItem.mockRejectedValueOnce(
      new Error("failed decoding Bearer sk-secret-123456"),
    );
    expect(await getApiKey("kie")).toBeNull();
    const logged = errorSpy.mock.calls.flat().map(String).join(" ");
    expect(logged).not.toContain("sk-secret-123456");
    errorSpy.mockRestore();
  });
});
