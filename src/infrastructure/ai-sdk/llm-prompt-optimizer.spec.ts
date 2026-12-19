import { describe, expect, it, vi } from "vitest";
import {
  cancelPromptOptimization,
  DEFAULT_PROMPT_OPT_REASONING,
  ensureStreamReadableResponse,
  getPromptOptimizationProviderPresets,
  listManagedLlmProviders,
  optimizePromptWithLlm,
  resolveEffectivePromptOptimizationTarget,
} from "./llm-prompt-optimizer";
import type {
  PromptOptimizationConfig,
  PromptOptimizationTargetContext,
} from "../../core/prompt-optimization";

const SAMPLE_TARGET: PromptOptimizationTargetContext = {
  modelId: "comfyui:krea-2-turbo",
  modelName: "Krea 2 Turbo",
  isEditMode: false,
  isComfyWorkflow: true,
  comfyModelRefs: ["krea2_turbo_int8_convrot.safetensors"],
  referenceLabels: [],
  uiLanguage: "zh",
};

function makeSseResponse(chunks: string[], omitReadableBody = false): Response {
  const payload = chunks.join("");
  const bytes = new TextEncoder().encode(payload);
  if (omitReadableBody) {
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "text/event-stream" }),
      body: null,
      async arrayBuffer() {
        return bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        );
      },
      async text() {
        return payload;
      },
    } as unknown as Response;
  }

  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    },
  );
}

describe("resolveEffectivePromptOptimizationTarget", () => {
  it("reuses existing Volcengine/Bailian main API keys automatically in auto mode", async () => {
    const autoConfig: PromptOptimizationConfig = {
      providerId: "auto",
      modelId: "",
      baseUrl: "",
      includeVisualContext: true,
    };

    const resolved = await resolveEffectivePromptOptimizationTarget(autoConfig, {
      readDedicatedLlmKey: async () => null,
      readMainApiKey: async (pid) => (pid === "volcengine" ? "vk-test-123" : null),
      isMainProviderEnabled: (pid) => pid === "volcengine",
    });

    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.providerId).toBe("volcengine");
      expect(resolved.modelId).toBe("doubao-seed-2-1-lite-260915");
      expect(resolved.keySource).toBe("reused");
      expect(resolved.supportsVision).toBe(true);
    }
  });

  it("prefers dedicated LLM keys over reused main keys in auto mode", async () => {
    const autoConfig: PromptOptimizationConfig = {
      providerId: "auto",
      modelId: "",
      baseUrl: "",
      includeVisualContext: true,
    };

    const resolved = await resolveEffectivePromptOptimizationTarget(autoConfig, {
      readDedicatedLlmKey: async (pid) => (pid === "deepseek" ? "ds-key" : null),
      readMainApiKey: async () => "vk-key",
      isMainProviderEnabled: () => true,
    });

    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.providerId).toBe("deepseek");
      expect(resolved.modelId).toBe("deepseek-flash");
      expect(resolved.keySource).toBe("dedicated");
    }
  });

  it("returns explicit validation codes for missing custom baseUrl/model/key", async () => {
    const missingBase = await resolveEffectivePromptOptimizationTarget(
      {
        providerId: "custom",
        modelId: "gpt-4o-mini",
        baseUrl: "",
        includeVisualContext: true,
      },
      {
        readLlmCredential: async () => ({ apiKey: "k", source: "dedicated" }),
      },
    );
    expect(missingBase).toEqual({
      ok: false,
      reason: "missing_base_url",
      providerId: "custom",
    });

    const missingModel = await resolveEffectivePromptOptimizationTarget(
      {
        providerId: "custom",
        modelId: "",
        baseUrl: "https://example.com/v1",
        includeVisualContext: true,
      },
      {
        readLlmCredential: async () => ({ apiKey: "k", source: "dedicated" }),
      },
    );
    expect(missingModel).toEqual({
      ok: false,
      reason: "missing_model",
      providerId: "custom",
    });
  });

  it("skips disabled LLM providers and disabled models in auto mode", async () => {
    const autoConfig: PromptOptimizationConfig = {
      providerId: "auto",
      modelId: "",
      baseUrl: "",
      includeVisualContext: true,
    };

    const resolved = await resolveEffectivePromptOptimizationTarget(autoConfig, {
      readDedicatedLlmKey: async (pid) =>
        pid === "deepseek" ? "ds-key" : pid === "bigmodel" ? "bm-key" : null,
      readMainApiKey: async () => null,
      isLlmProviderEnabled: (pid) => pid !== "deepseek",
      readDisabledModels: () => ["bigmodel::glm-5.3-flash"],
      readCustomModels: () => [],
      readProviderBaseUrl: () => "",
    });

    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.providerId).toBe("bigmodel");
      expect(resolved.modelId).toBe("glm-5v-turbo");
    }
  });

  it("marks providers without an API key as disabled and selects cost-efficient defaults", async () => {
    const list = await listManagedLlmProviders({
      readLlmCredential: async (pid) =>
        pid === "custom"
          ? { apiKey: "custom-key", source: "dedicated" }
          : { apiKey: null, source: "none" },
      isLlmProviderEnabled: (pid) => pid !== "groq",
      readProviderBaseUrl: (pid) =>
        pid === "custom" ? "https://example.com/v1" : "",
      readDisabledModels: () => ["deepseek::deepseek-v4-pro"],
      readCustomModels: (pid) =>
        pid === "custom"
          ? [{ id: "gpt-4o-mini", label: "GPT-4o Mini", supportsVision: true }]
          : [],
    });

    const custom = list.find((item) => item.id === "custom");
    expect(custom?.hasKey).toBe(true);
    expect(custom?.enabled).toBe(true);
    expect(custom?.baseUrl).toBe("https://example.com/v1");
    expect(custom?.models).toEqual([
      {
        id: "gpt-4o-mini",
        label: "GPT-4o Mini",
        supportsVision: true,
        enabled: true,
        removable: true,
      },
    ]);

    const deepseek = list.find((item) => item.id === "deepseek");
    expect(deepseek?.hasKey).toBe(false);
    expect(deepseek?.enabled).toBe(false);
    expect(
      deepseek?.models.find((m) => m.id === "deepseek-v4-pro")?.enabled,
    ).toBe(false);
    expect(list.find((item) => item.id === "groq")?.enabled).toBe(false);

    const presets = new Map(
      getPromptOptimizationProviderPresets().map((p) => [p.id, p]),
    );
    expect(presets.get("deepseek")?.defaultModelId).toBe("deepseek-flash");
    expect(presets.get("kimi")?.defaultModelId).toBe("kimi-k3");
    expect(presets.get("google-ai-studio")?.defaultModelId).toBe(
      "gemini-3.5-flash-lite",
    );
    expect(presets.get("bailian")?.defaultModelId).toBe("qwen3.8-flash");
    expect(presets.get("bigmodel")?.defaultModelId).toBe("glm-5.3-flash");
    expect(presets.get("mimo")?.defaultModelId).toBe("mimo-v2.6-flash");
    expect(presets.get("minimax")?.defaultModelId).toBe("MiniMax-M3.1-Flash");
  });

  it("prioritizes DeepSeek Flash ahead of higher-cost providers in auto mode", async () => {
    const resolved = await resolveEffectivePromptOptimizationTarget(
      {
        providerId: "auto",
        modelId: "",
        baseUrl: "",
        includeVisualContext: true,
      },
      {
        readDedicatedLlmKey: async (pid) =>
          pid === "kimi" || pid === "google-ai-studio" || pid === "deepseek"
            ? `${pid}-key`
            : null,
        readMainApiKey: async () => null,
        isLlmProviderEnabled: () => true,
        readDisabledModels: () => [],
        readCustomModels: () => [],
        readProviderBaseUrl: () => "",
      },
    );

    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.providerId).toBe("deepseek");
      expect(resolved.modelId).toBe("deepseek-flash");
    }
  });
});

describe("ensureStreamReadableResponse", () => {
  it("synthesizes a working getReader() body when host fetch omits response.body", async () => {
    const uxpLikeResponse = makeSseResponse(["data: hello\n\n"], true);
    const wrapped = ensureStreamReadableResponse(uxpLikeResponse);
    expect(wrapped.body).toBeTruthy();

    const reader = wrapped.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe("data: hello\n\n");
    const second = await reader.read();
    expect(second.done).toBe(true);
    reader.releaseLock();
  });
});

describe("optimizePromptWithLlm", () => {
  it("streams and cleans optimized prompt via SDK streaming path even without native ReadableStream", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return makeSseResponse(
        [
          'data: {"choices":[{"delta":{"content":"```text\\nOptimized Prompt: "},"finish_reason":null}]}\n\n',
          'data: {"choices":[{"delta":{"content":"Sunlit cafe window with a sleeping ginger cat\\n```"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ],
        true,
      );
    });

    const res = await optimizePromptWithLlm(
      {
        requestId: "req-1",
        prompt: "窗台晒太阳的橘猫",
        target: SAMPLE_TARGET,
        visualImages: ["data:image/jpeg;base64,/9j/4AAQ"],
        configOverride: {
          providerId: "siliconflow",
          modelId: "deepseek-ai/DeepSeek-V4.1-Flash",
          baseUrl: "",
          includeVisualContext: true,
        },
      },
      {
        fetcher,
        readLlmCredential: async () => ({
          apiKey: "sf-test-key",
          source: "dedicated",
        }),
      },
    );

    expect(res.optimizedPrompt).toBe(
      "Sunlit cafe window with a sleeping ginger cat",
    );
    expect(res.forceEnglish).toBe(true);
    expect(res.usedVisualContext).toBe(true);
    expect(capturedBodies).toHaveLength(1);
    expect(DEFAULT_PROMPT_OPT_REASONING).toEqual({
      enabled: true,
      effort: "medium",
    });
    expect(capturedBodies[0].enable_thinking).toBe(true);
    expect(capturedBodies[0].max_tokens).toBe(8192);
    const messages = capturedBodies[0].messages as Array<{
      role: string;
      content: unknown;
    }>;
    expect(Array.isArray(messages[1].content)).toBe(true);
  });

  it("retries text-only once when a custom endpoint rejects image_url content", async () => {
    let callCount = 0;
    const fetcher = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            error: { message: "Model does not support image_url content" },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Clean fallback prompt"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    });

    const res = await optimizePromptWithLlm(
      {
        requestId: "req-fallback",
        prompt: "把背景换成雪山",
        target: {
          ...SAMPLE_TARGET,
          modelId: "kie-nano-banana-3",
          modelName: "Nano Banana 3",
          isComfyWorkflow: false,
          comfyModelRefs: undefined,
        },
        visualImages: ["data:image/jpeg;base64,/9j/4AAQ"],
        configOverride: {
          providerId: "custom",
          modelId: "local-text-only-model",
          baseUrl: "https://example.com/v1",
          includeVisualContext: true,
        },
      },
      {
        fetcher,
        readLlmCredential: async () => ({
          apiKey: "custom-key",
          source: "dedicated",
        }),
      },
    );

    expect(callCount).toBe(2);
    expect(res.usedVisualContext).toBe(false);
    expect(res.optimizedPrompt).toBe("Clean fallback prompt");
  });

  it("aborts an in-flight optimization request when cancelled", async () => {
    const fetcher = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    );

    const promise = optimizePromptWithLlm(
      {
        requestId: "req-cancel",
        prompt: "雨夜街景",
        target: SAMPLE_TARGET,
        configOverride: {
          providerId: "siliconflow",
          modelId: "deepseek-ai/DeepSeek-V4.1-Flash",
          baseUrl: "",
          includeVisualContext: false,
        },
      },
      {
        fetcher,
        readLlmCredential: async () => ({
          apiKey: "sf-key",
          source: "dedicated",
        }),
      },
    );

    await new Promise((r) => setTimeout(r, 10));
    cancelPromptOptimization("req-cancel");

    await expect(promise).rejects.toThrow(/cancelled/i);
  });
});
