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

import { resetCredentialStoreCacheForTests } from "./credential-store";
import {
  addCustomLlmModels,
  getApiKey,
  getCustomLlmModels,
  getDefaultModel,
  getHiddenModels,
  getLlmApiKey,
  getLlmProviderBaseUrl,
  getMaskMode,
  getPromptOptimizationConfig,
  getPromptPresetClickAction,
  getProviderConfig,
  getProviders,
  getUnifiedProviderApiKey,
  isLlmModelEnabled,
  isLlmProviderEnabled,
  isProviderEnabled,
  normalizePromptPresetClickAction,
  removeCustomLlmModel,
  saveApiKey,
  saveLlmApiKey,
  savePromptOptimizationConfig,
  saveUnifiedProviderApiKey,
  setDefaultModel,
  setLlmModelEnabled,
  setLlmProviderBaseUrl,
  setPromptPresetClickAction,
  setLlmProviderEnabled,
  setMaskMode,
  setProviderEnabled,
} from "./index";

describe("provider settings", () => {
  beforeEach(() => {
    localItems.clear();
    resetCredentialStoreCacheForTests();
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
      "runninghub",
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

  it("defaults the unified model to KIE GPT Image 2.6 and persists mask mode", () => {
    expect(getDefaultModel()).toBe("kie-gpt-image-2-6");
    expect(getMaskMode()).toBe("auto");

    setMaskMode("selection");
    expect(getMaskMode()).toBe("selection");
    expect(localItems.get("create_mask_mode")).toBe("selection");

    setMaskMode("invalid-mode");
    expect(getMaskMode()).toBe("auto");
    expect(localItems.get("create_mask_mode")).toBe("auto");
  });

  it("preserves saved model choices when the initial default changes", () => {
    setDefaultModel("apimart-gpt-image-2");
    expect(getDefaultModel()).toBe("apimart-gpt-image-2");
    expect(localItems.get("default_model")).toBe("apimart-gpt-image-2");

    setDefaultModel(null);
    expect(localItems.has("default_model")).toBe(false);
    expect(getDefaultModel()).toBe("kie-gpt-image-2-6");
  });

  it.each([
    ["kie-gpt-image-1.5", "kie-gpt-image-2"],
    ["kie-seedream-4-0", "kie-seedream-5-0-lite"],
    ["kie-seedream-4-5", "kie-seedream-5-0-lite"],
    ["grsai-gpt-image-15", "grsai-gpt-image-2"],
    ["modelscope-firered-image-edit-1-1", "modelscope-z-image-turbo"],
    ["modelscope-hidream-o1-image", "modelscope-z-image-turbo"],
  ])("migrates retired default model %s to %s", (retiredId, replacementId) => {
    localItems.set("default_model", retiredId);

    expect(getDefaultModel()).toBe(replacementId);
    expect(localItems.get("default_model")).toBe(replacementId);
  });

  it("removes every retired id from persisted hidden models", () => {
    localItems.set(
      "hidden_models",
      JSON.stringify([
        "kie-gpt-image-1.5",
        "kie-seedream-4-0",
        "kie-seedream-4-5",
        "grsai-gpt-image-15",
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
    resetCredentialStoreCacheForTests();
    secureGetItem.mockRejectedValueOnce(
      new Error("failed decoding Bearer sk-secret-123456"),
    );
    expect(await getApiKey("kie")).toBeNull();
    const logged = errorSpy.mock.calls.flat().map(String).join(" ");
    expect(logged).not.toContain("sk-secret-123456");
    errorSpy.mockRestore();
  });

  it("unifies API keys and enabled state for dual image+LLM providers and manages custom LLM models", async () => {
    secureItems.clear();

    // Legacy dedicated LLM key migrates smoothly until overwritten via unified save
    await saveLlmApiKey("volcengine", "legacy-llm-key");
    expect(await getUnifiedProviderApiKey("volcengine")).toBe("legacy-llm-key");

    await saveUnifiedProviderApiKey("volcengine", "shared-ark-key");
    expect(await getApiKey("volcengine")).toBe("shared-ark-key");
    expect(await getLlmApiKey("volcengine")).toBeNull();
    expect(await getUnifiedProviderApiKey("volcengine")).toBe("shared-ark-key");

    // Dual provider toggle stays synchronized across image and LLM layers
    setLlmProviderEnabled("volcengine", false);
    expect(isProviderEnabled("volcengine")).toBe(false);
    expect(isLlmProviderEnabled("volcengine")).toBe(false);

    // APIMart also shares one unified key slot between image and LLM layers
    await saveUnifiedProviderApiKey("apimart", "shared-apimart-key");
    expect(await getApiKey("apimart")).toBe("shared-apimart-key");
    expect(await getLlmApiKey("apimart")).toBeNull();
    expect(await getUnifiedProviderApiKey("apimart")).toBe("shared-apimart-key");

    // Prompt optimization defaults to unconfigured (`none`) with medium reasoning effort
    expect(getPromptOptimizationConfig()).toEqual({
      providerId: "none",
      modelId: "",
      baseUrl: "",
      includeVisualContext: true,
      reasoningEffort: "medium",
    });
    expect(
      savePromptOptimizationConfig({
        providerId: "apimart",
        modelId: "deepseek-v4.1-flash",
        reasoningEffort: "high",
      }),
    ).toEqual({
      providerId: "apimart",
      modelId: "deepseek-v4.1-flash",
      baseUrl: "",
      includeVisualContext: true,
      reasoningEffort: "high",
    });

    // Pure LLM provider toggles, base URLs, and custom model list
    setLlmProviderEnabled("deepseek", false);
    expect(isLlmProviderEnabled("deepseek")).toBe(false);

    expect(setLlmProviderBaseUrl("custom", "https://example.com/v1/")).toBe(
      "https://example.com/v1",
    );
    expect(getLlmProviderBaseUrl("custom")).toBe("https://example.com/v1");
    expect(() => setLlmProviderBaseUrl("custom", "ftp://bad.host")).toThrow();

    addCustomLlmModels("custom", [
      { id: "gpt-4o-mini", label: "GPT-4o Mini", supportsVision: true },
    ]);
    expect(getCustomLlmModels("custom")).toHaveLength(1);
    setLlmModelEnabled("custom", "gpt-4o-mini", false);
    expect(isLlmModelEnabled("custom", "gpt-4o-mini")).toBe(false);
    removeCustomLlmModel("custom", "gpt-4o-mini");
    expect(getCustomLlmModels("custom")).toHaveLength(0);
  });

  it("defaults prompt preset click action to replace and normalizes invalid values", () => {
    expect(getPromptPresetClickAction()).toBe("replace");

    setPromptPresetClickAction("insert");
    expect(getPromptPresetClickAction()).toBe("insert");
    expect(localItems.get("prompt_preset_click_action")).toBe("insert");

    setPromptPresetClickAction("replace");
    expect(getPromptPresetClickAction()).toBe("replace");

    // Invalid stored value or setter input falls back to replace
    localItems.set("prompt_preset_click_action", "append");
    expect(getPromptPresetClickAction()).toBe("replace");

    setPromptPresetClickAction("invalid-mode");
    expect(localItems.get("prompt_preset_click_action")).toBe("replace");
    expect(normalizePromptPresetClickAction(null)).toBe("replace");
    expect(normalizePromptPresetClickAction(123)).toBe("replace");
    expect(normalizePromptPresetClickAction("INSERT")).toBe("replace");
  });
});
