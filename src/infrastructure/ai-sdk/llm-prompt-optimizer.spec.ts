import { describe, expect, it, vi } from "vitest";
import {
  buildApiMartEndpoints,
  resetApiMartEndpointPreference,
} from "@henjicc/ai-sdk/providers";
import {
  cancelPromptOptimization,
  DEFAULT_PROMPT_OPT_REASONING,
  ensureStreamReadableResponse,
  fetchSseViaXhr,
  findRecommendedPromptOptCandidate,
  formatPromptOptimizationError,
  getPromptOptimizationProviderPresets,
  listManagedLlmProviders,
  optimizePromptWithLlm,
  resolveEffectivePromptOptimizationTarget,
} from "./llm-prompt-optimizer";
import { installUxpMultipartCompatibility } from "./uxp-multipart";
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
  it("never auto-enables when providerId is none even if API keys exist", async () => {
    const noneConfig: PromptOptimizationConfig = {
      providerId: "none",
      modelId: "",
      baseUrl: "",
      includeVisualContext: true,
      reasoningEffort: "medium",
    };

    const resolved = await resolveEffectivePromptOptimizationTarget(noneConfig, {
      readDedicatedLlmKey: async () => "ds-key",
      readMainApiKey: async () => "apimart-key",
      isMainProviderEnabled: () => true,
      isLlmProviderEnabled: () => true,
    });

    expect(resolved).toEqual({ ok: false, reason: "not_configured" });
  });

  it("reuses existing dual-provider main API keys in explicit auto mode (APIMart / Volcengine)", async () => {
    const autoConfig: PromptOptimizationConfig = {
      providerId: "auto",
      modelId: "",
      baseUrl: "",
      includeVisualContext: true,
      reasoningEffort: "medium",
    };

    const resolved = await resolveEffectivePromptOptimizationTarget(autoConfig, {
      readDedicatedLlmKey: async () => null,
      readMainApiKey: async (pid) =>
        pid === "apimart" ? "am-key-123" : pid === "volcengine" ? "vk-test-123" : null,
      isMainProviderEnabled: (pid) => pid === "apimart" || pid === "volcengine",
    });

    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.providerId).toBe("apimart");
      expect(resolved.modelId).toBe("deepseek-v4.1-flash");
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
      reasoningEffort: "medium",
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
        reasoningEffort: "medium",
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
        reasoningEffort: "medium",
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
      reasoningEffort: "medium",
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
      expect(resolved.modelId).toBe("glm-5.3-flashx");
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
        recommended: false,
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
    expect(presets.get("apimart")?.defaultModelId).toBe("deepseek-v4.1-flash");
    expect(presets.get("apimart")?.supportsKeyReuse).toBe(true);
    expect(presets.get("apimart")?.optionalBaseUrl).toBe(true);
    expect(
      presets
        .get("apimart")
        ?.recommendedModels.some((m) => m.id.startsWith("claude-")),
    ).toBe(false);
    expect(presets.get("kie")?.defaultModelId).toBe("deepseek-v4-1-flash");
    expect(presets.get("grsai")?.defaultModelId).toBe("gemini-3.5-flash-lite");
    expect(presets.get("grsai")?.supportsModelDiscovery).toBe(false);
    expect(presets.get("modelscope")?.defaultModelId).toBe(
      "deepseek-ai/DeepSeek-V4.1-Flash-1214",
    );
    expect(presets.get("fal")?.defaultModelId).toBe(
      "deepseek/deepseek-v4.1-flash",
    );
    expect(presets.get("fal")?.supportsModelDiscovery).toBe(false);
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

  it("recommends vision-capable Flash models ahead of text-only models", async () => {
    const list = await listManagedLlmProviders({
      readLlmCredential: async (pid) =>
        pid === "deepseek" || pid === "google-ai-studio"
          ? { apiKey: `${pid}-key`, source: "dedicated" }
          : { apiKey: null, source: "none" },
      isLlmProviderEnabled: () => true,
      readProviderBaseUrl: () => "",
      // Disable DeepSeek's vision Flash model so only text-only deepseek-v4-pro remains.
      readDisabledModels: () => ["deepseek::deepseek-flash"],
      readCustomModels: () => [],
    });

    const candidate = findRecommendedPromptOptCandidate(list);
    expect(candidate?.providerId).toBe("google-ai-studio");
    expect(candidate?.modelId).toBe("gemini-3.5-flash-lite");
    expect(candidate?.supportsVision).toBe(true);
    expect(candidate?.recommended).toBe(true);
  });

  it("prioritizes DeepSeek Flash ahead of higher-cost providers in auto mode", async () => {
    const resolved = await resolveEffectivePromptOptimizationTarget(
      {
        providerId: "auto",
        modelId: "",
        baseUrl: "",
        includeVisualContext: true,
        reasoningEffort: "medium",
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
          reasoningEffort: "medium",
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
          reasoningEffort: "medium",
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
          reasoningEffort: "medium",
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

  it("fails over APIMart LLM chat requests to reachable domestic mirror via SDK 0.26.1", async () => {
    resetApiMartEndpointPreference();
    const calledUrls: string[] = [];
    const fetcher = vi.fn(async (url: string) => {
      calledUrls.push(url);
      if (url.startsWith("https://api.apimart.ai")) {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: { code: "UND_ERR_CONNECT_TIMEOUT" },
        });
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Warm cinematic lighting portrait"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    });

    const res = await optimizePromptWithLlm(
      {
        requestId: "req-apimart-failover",
        prompt: "温暖电影感人像",
        target: SAMPLE_TARGET,
        configOverride: {
          providerId: "apimart",
          modelId: "deepseek-v4.1-flash",
          baseUrl: "",
          includeVisualContext: false,
          reasoningEffort: "high",
        },
      },
      {
        fetcher,
        readLlmCredential: async () => ({
          apiKey: "am-test-key",
          source: "reused",
        }),
      },
    );

    expect(res.optimizedPrompt).toBe("Warm cinematic lighting portrait");
    expect(calledUrls).toEqual([
      "https://api.apimart.ai/v1/chat/completions",
      "https://api.apib.ai/v1/chat/completions",
    ]);
    expect(buildApiMartEndpoints("/v1/images/generations")[0]).toBe(
      "https://api.apib.ai/v1/images/generations",
    );
    resetApiMartEndpointPreference();
  });

  it("serializes UXP multipart FormData when APIMart LLM uploads visual reference images", async () => {
    resetApiMartEndpointPreference();
    class FilenameDroppingFormData {
      private values = new Map<string, string | Blob>();
      append(name: string, value: string | Blob) {
        this.values.set(name, value);
      }
      get(name: string) {
        return this.values.get(name) ?? null;
      }
    }
    vi.stubGlobal("FormData", FilenameDroppingFormData);
    try {
      installUxpMultipartCompatibility();
      let uploadContentType = "";
      let uploadBody: BodyInit | null | undefined;
      let chatPayload: Record<string, unknown> | null = null;
      const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/v1/uploads/images")) {
          const headers = new Headers(init?.headers);
          uploadContentType = headers.get("content-type") ?? "";
          uploadBody = init?.body;
          return new Response(
            JSON.stringify({ url: "https://cdn.apimart.example/ref.png" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        chatPayload = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Clean wall without AC unit"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      });

      const res = await optimizePromptWithLlm(
        {
          requestId: "req-apimart-uxp-upload",
          prompt: "移除空调外机",
          target: SAMPLE_TARGET,
          visualImages: ["data:image/png;base64,iVBORw0KGgo="],
          configOverride: {
            providerId: "apimart",
            modelId: "deepseek-v4.1-flash",
            baseUrl: "",
            includeVisualContext: true,
            reasoningEffort: "medium",
          },
        },
        {
          fetcher,
          readLlmCredential: async () => ({
            apiKey: "am-test-key",
            source: "reused",
          }),
        },
      );

      expect(res.optimizedPrompt).toBe("Clean wall without AC unit");
      expect(res.usedVisualContext).toBe(true);
      expect(uploadContentType).toMatch(/^multipart\/form-data; boundary=/);
      expect(uploadBody).toBeInstanceOf(ArrayBuffer);
      const uploadBodyText = new TextDecoder().decode(
        uploadBody as ArrayBuffer,
      );
      expect(uploadBodyText).toMatch(/name="file"; filename="image_[^"]+\.png"/);
      expect(JSON.stringify(chatPayload)).toContain(
        "https://cdn.apimart.example/ref.png",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("formats serialized SDK provider_error JSON into a readable message", () => {
    const raw =
      '[provider_error]{"code":"upload_failed","category":"unknown","status":null,"retryable":false,"retryAfterMs":null,"providerId":"apimart","modelId":"deepseek-v4.1-flash","requestId":"r1","message":"模型供应商请求失败"}';
    expect(formatPromptOptimizationError(new Error(raw), "润色失败")).toBe(
      "模型供应商请求失败（upload_failed）",
    );
  });

  it("recovers complete prompt when SSE gateway emits data: [DONE] without finish_reason, while rejecting dropped streams", async () => {
    const reasoningUpdates: string[] = [];
    const contentUpdates: string[] = [];
    const doneWithoutFinish = await optimizePromptWithLlm(
      {
        requestId: "req-done-no-finish",
        prompt: "空调外机去掉",
        target: SAMPLE_TARGET,
        onReasoningToken: (_delta, acc) => reasoningUpdates.push(acc),
        onToken: (_delta, acc) => contentUpdates.push(acc),
        configOverride: {
          providerId: "apimart",
          modelId: "deepseek-v4.1-flash",
          baseUrl: "",
          includeVisualContext: false,
          reasoningEffort: "medium",
        },
      },
      {
        fetcher: vi.fn(async () =>
          makeSseResponse([
            'data: {"choices":[{"delta":{"reasoning_content":"先分析墙面纹理"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"Remove the outdoor AC unit cleanly"}}]}\n\n',
            "data: [DONE]\n",
          ]),
        ),
        readLlmCredential: async () => ({
          apiKey: "am-test-key",
          source: "reused",
        }),
      },
    );

    expect(doneWithoutFinish.optimizedPrompt).toBe(
      "Remove the outdoor AC unit cleanly",
    );
    expect(reasoningUpdates).toEqual(["先分析墙面纹理"]);
    expect(contentUpdates).toEqual(["Remove the outdoor AC unit cleanly"]);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        optimizePromptWithLlm(
          {
            requestId: "req-dropped-midstream",
            prompt: "空调外机去掉",
            target: SAMPLE_TARGET,
            configOverride: {
              providerId: "apimart",
              modelId: "deepseek-v4.1-flash",
              baseUrl: "",
              includeVisualContext: false,
              reasoningEffort: "medium",
            },
          },
          {
            fetcher: vi.fn(async () =>
              makeSseResponse([
                'data: {"choices":[{"delta":{"content":"Partial..."}}]}\n\n',
              ]),
            ),
            readLlmCredential: async () => ({
              apiKey: "am-test-key",
              source: "reused",
            }),
          },
        ),
      ).rejects.toThrow(/STREAM_INCOMPLETE/);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("streams incremental SSE chunks via XHR readyState 3 and flushes trailing separator on EOF", async () => {
    class MockStreamingXhr {
      readyState = 0;
      status = 0;
      statusText = "";
      responseText = "";
      onreadystatechange: (() => void) | null = null;
      onprogress: (() => void) | null = null;
      onerror: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      getAllResponseHeaders() {
        return "content-type: text/event-stream\r\n";
      }
      abort() {}
      send() {
        queueMicrotask(() => {
          this.status = 200;
          this.readyState = 2;
          this.onreadystatechange?.();
          this.readyState = 3;
          this.responseText = 'data: {"a":1}\n\n';
          this.onprogress?.();
          queueMicrotask(() => {
            this.responseText += 'data: [DONE]';
            this.readyState = 4;
            this.onreadystatechange?.();
          });
        });
      }
    }
    vi.stubGlobal("XMLHttpRequest", MockStreamingXhr);
    try {
      const resp = await fetchSseViaXhr("https://api.example/v1/chat", {
        method: "POST",
        headers: { Accept: "text/event-stream" },
      });
      const reader = resp.body!.getReader();
      const chunks: string[] = [];
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        chunks.push(new TextDecoder().decode(next.value));
      }
      expect(chunks.join("")).toBe('data: {"a":1}\n\ndata: [DONE]\n\n');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
