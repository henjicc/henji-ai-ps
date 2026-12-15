import { afterEach, describe, expect, it, vi } from "vitest";
import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";

import { createPhotoshopGenerationClient } from "./application-profile";
import { SdkGenerationBridge } from "./generation-client";
import {
  getSdkGenerationBinding,
  listSdkGenerationBindings,
} from "./generation-registry";
import { createUxpRuntimeContext, type UxpFetch } from "./runtime";

interface TransportCall {
  url: string;
  init?: RequestInit;
}

type TransportStep = (
  url: string,
  init?: RequestInit,
) => Promise<Response> | Response;

class ScriptedTransport {
  readonly calls: TransportCall[] = [];
  private readonly steps: TransportStep[];

  constructor(steps: TransportStep[]) {
    this.steps = [...steps];
  }

  readonly fetch: UxpFetch = async (url, init) => {
    this.calls.push({ url, init });
    const step = this.steps.shift();
    if (!step) throw new Error(`Unexpected SDK transport call: ${url}`);
    return await step(url, init);
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createFixture(
  steps: TransportStep[],
  options: {
    operationTimeoutMs?: number;
    cancelCheckIntervalMs?: number;
  } = {},
) {
  const transport = new ScriptedTransport(steps);
  const readCredential = vi.fn(async (providerId: string) =>
    providerId === "kie" ? "fixture-kie-key" : null,
  );
  const runtime = createUxpRuntimeContext({
    fetcher: transport.fetch,
    readGenerationCredential: readCredential,
    readEncodedMedia: async () => {
      throw new Error("media should not be read for KIE Z-Image");
    },
  });
  const bridge = new SdkGenerationBridge({
    client: createPhotoshopGenerationClient(runtime),
    operationTimeoutMs: options.operationTimeoutMs,
    cancelCheckIntervalMs: options.cancelCheckIntervalMs,
  });
  return { bridge, readCredential, transport };
}

function request(requestId = "plugin-task-1") {
  return {
    legacyModelId: "kie-z-image-turbo",
    payload: {
      model: "z-image",
      input: { prompt: "fixture prompt", aspect_ratio: "16:9" },
    },
    requestId,
  };
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SDK generation registry", () => {
  it("maps all ten SDK-covered KIE generation models", () => {
    expect(
      listSdkGenerationBindings().filter((binding) =>
        binding.legacyModelId.startsWith("kie-"),
      ),
    ).toHaveLength(10);
    const binding = getSdkGenerationBinding("kie-z-image-turbo");
    expect(binding?.sdkModelId).toBe("kie-z-image");
    expect(
      binding?.toSdkParams({
        input: { prompt: "hello", aspect_ratio: "4:3" },
      }),
    ).toEqual({ prompt: "hello", kieZImageAspectRatio: "4:3" });
    expect(getSdkGenerationBinding("kie-nano-banana-pro")?.sdkModelId).toBe(
      "kie-nano-banana-pro",
    );
    expect(getSdkGenerationBinding("kie-gpt-image-1.5")).toBeUndefined();
  });
});

describe("KIE Z-Image SDK generation bridge", () => {
  it("resumes an existing task with a fresh client without submitting or uploading", async () => {
    const fixture = createFixture([
      () =>
        jsonResponse({
          code: 200,
          data: {
            state: "success",
            resultJson: JSON.stringify({
              resultUrls: ["https://result.example/recovered.png"],
            }),
          },
        }),
    ]);
    const urls = await fixture.bridge.generate({
      ...request(),
      payload: {},
      resume: {
        sdkModelId: "kie-z-image",
        taskId: "remote-saved-task",
        params: { prompt: "fixture prompt" },
      },
    });
    expect(urls).toEqual(["https://result.example/recovered.png"]);
    expect(fixture.transport.calls).toHaveLength(1);
    expect(fixture.transport.calls[0].init?.method ?? "GET").toBe("GET");
    expect(fixture.transport.calls[0].url).toContain("remote-saved-task");
    fixture.bridge.dispose();
  });

  it("waits for the accepted task checkpoint before polling", async () => {
    let saved = false;
    const fixture = createFixture([
      () => jsonResponse({ code: 200, data: { taskId: "remote-task" } }),
      () => {
        expect(saved).toBe(true);
        return jsonResponse({
          code: 200,
          data: {
            state: "success",
            resultJson: JSON.stringify({
              resultUrls: ["https://result.example/image.png"],
            }),
          },
        });
      },
    ]);
    const onPending = vi.fn(async (checkpoint) => {
      expect(checkpoint.taskId).toBe("remote-task");
      expect(checkpoint.sdkModelId).toBe("kie-z-image");
      expect(checkpoint.params.prompt).toBeUndefined();
      expect(checkpoint.params.kieZImageAspectRatio).toBe("16:9");
      saved = true;
    });
    await fixture.bridge.generate({ ...request(), onPending });
    expect(onPending).toHaveBeenCalledOnce();
    fixture.bridge.dispose();
  });

  it("deduplicates a request and completes create -> waiting -> success", async () => {
    vi.useFakeTimers();
    const globalFetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("global network must stay disabled"));
    const fixture = createFixture([
      () => jsonResponse({ code: 200, data: { taskId: "kie-task-1" } }),
      () => jsonResponse({ code: 200, data: { state: "waiting" } }),
      () =>
        jsonResponse({
          code: 200,
          data: {
            state: "success",
            resultJson: JSON.stringify({
              resultUrls: ["https://result.example/z-image.png"],
            }),
          },
        }),
    ]);

    const first = fixture.bridge.generate(request());
    const duplicate = fixture.bridge.generate(request());
    expect(duplicate).toBe(first);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.advanceTimersByTimeAsync(3_000);

    await expect(first).resolves.toEqual([
      "https://result.example/z-image.png",
    ]);
    expect(fixture.transport.calls).toHaveLength(3);
    expect(
      fixture.transport.calls.map((call) => call.init?.method ?? "GET"),
    ).toEqual(["POST", "GET", "GET"]);
    expect(fixture.transport.calls[0].url).toBe(
      "https://api.kie.ai/api/v1/jobs/createTask",
    );
    expect(fixture.transport.calls[1].url).toBe(
      "https://api.kie.ai/api/v1/jobs/recordInfo?taskId=kie-task-1",
    );
    expect(JSON.parse(String(fixture.transport.calls[0].init?.body))).toEqual({
      model: "z-image",
      input: { prompt: "fixture prompt", aspect_ratio: "16:9" },
    });
    expect(fixture.readCredential).toHaveBeenCalledWith("kie");
    expect(globalFetch).not.toHaveBeenCalled();
    fixture.bridge.dispose();
  });

  it("returns an immediately completed KIE response without polling", async () => {
    const fixture = createFixture([
      () =>
        jsonResponse({
          code: 200,
          data: {
            state: "success",
            resultJson: JSON.stringify({
              resultUrls: ["https://result.example/immediate.png"],
            }),
          },
        }),
    ]);

    await expect(fixture.bridge.generate(request())).resolves.toEqual([
      "https://result.example/immediate.png",
    ]);
    expect(fixture.transport.calls).toHaveLength(1);
    fixture.bridge.dispose();
  });

  it("preserves the SDK provider failure classification", async () => {
    vi.useFakeTimers();
    const fixture = createFixture([
      () => jsonResponse({ code: 200, data: { taskId: "kie-failed" } }),
      () =>
        jsonResponse({
          code: 200,
          data: { state: "fail", failMsg: "fixture provider failure" },
        }),
    ]);

    const result = fixture.bridge.generate(request());
    const assertion = expect(result).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "provider_task_failed",
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_000);
    await assertion;
    expect(fixture.transport.calls).toHaveLength(2);
    fixture.bridge.dispose();
  });

  it("times out once and aborts the in-flight SDK transport", async () => {
    vi.useFakeTimers();
    let observedSignal: AbortSignal | undefined;
    const fixture = createFixture(
      [
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            observedSignal = init?.signal ?? undefined;
            observedSignal?.addEventListener(
              "abort",
              () => reject(new DOMException("aborted", "AbortError")),
              { once: true },
            );
          }),
      ],
      { operationTimeoutMs: 100 },
    );

    const result = fixture.bridge.generate(request("plugin-timeout"));
    const assertion = expect(result).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "sdk_generation_timeout",
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    expect(observedSignal?.aborted).toBe(true);
    expect(fixture.transport.calls).toHaveLength(1);
    fixture.bridge.dispose();
  });

  it("turns the task cancellation probe into an AbortSignal cancellation", async () => {
    vi.useFakeTimers();
    let cancelled = false;
    let observedSignal: AbortSignal | undefined;
    const fixture = createFixture(
      [
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            observedSignal = init?.signal ?? undefined;
            observedSignal?.addEventListener(
              "abort",
              () => reject(new DOMException("aborted", "AbortError")),
              { once: true },
            );
          }),
      ],
      { cancelCheckIntervalMs: 5 },
    );

    const result = fixture.bridge.generate({
      ...request("plugin-cancel"),
      isCancelled: () => cancelled,
    });
    const assertion = expect(result).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "cancelled",
    );
    await vi.advanceTimersByTimeAsync(0);
    cancelled = true;
    await vi.advanceTimersByTimeAsync(5);

    await assertion;
    expect(observedSignal?.aborted).toBe(true);
    expect(fixture.transport.calls).toHaveLength(1);
    fixture.bridge.dispose();
  });
});

function authHeader(init?: RequestInit): string {
  const headers = new Headers(init?.headers);
  return headers.get("authorization") ?? "";
}

describe("Task-scoped credential isolation and disabled-provider resume policy (1.3)", () => {
  it("isolates credentials across concurrent key rotation (A=old, B=new, C=new)", async () => {
    const keys = new Map<string, string | null>([["kie", "key-old"]]);
    let releaseTaskACreate!: () => void;
    const taskACreateStarted = new Promise<void>((resolve) => {
      releaseTaskACreate = resolve;
    });
    let allowTaskACreateFinish!: () => void;
    const waitTaskACreateFinish = new Promise<void>((resolve) => {
      allowTaskACreateFinish = resolve;
    });

    const recordedCalls: Array<{
      url: string;
      method: string;
      auth: string;
      body: string;
    }> = [];

    const bridge = new SdkGenerationBridge({
      runtimeDependencies: {
        fetcher: async (url, init) => {
          const method = init?.method ?? "GET";
          const auth = authHeader(init);
          const body = typeof init?.body === "string" ? init.body : "";
          recordedCalls.push({ url, method, auth, body });

          if (method === "POST" && body.includes("prompt-A")) {
            releaseTaskACreate();
            await waitTaskACreateFinish;
            return jsonResponse({ code: 200, data: { taskId: "remote-A" } });
          }
          if (method === "GET" && url.includes("remote-A")) {
            return jsonResponse({
              code: 200,
              data: {
                state: "success",
                resultJson: JSON.stringify({
                  resultUrls: ["https://result.example/a.png"],
                }),
              },
            });
          }
          if (method === "POST" && body.includes("prompt-B")) {
            return jsonResponse({
              code: 200,
              data: {
                state: "success",
                resultJson: JSON.stringify({
                  resultUrls: ["https://result.example/b.png"],
                }),
              },
            });
          }
          if (method === "POST" && body.includes("prompt-C")) {
            return jsonResponse({
              code: 200,
              data: {
                state: "success",
                resultJson: JSON.stringify({
                  resultUrls: ["https://result.example/c.png"],
                }),
              },
            });
          }
          throw new Error(`Unexpected request: ${method} ${url}`);
        },
        readGenerationCredential: async (providerId) =>
          keys.get(providerId) ?? null,
        readEncodedMedia: async () => {
          throw new Error("media not expected");
        },
      },
      isProviderEnabled: () => true,
    });

    try {
      const taskA = bridge.generate({
        ...request("task-A"),
        payload: {
          model: "z-image",
          input: { prompt: "prompt-A", aspect_ratio: "1:1" },
        },
      });
      await taskACreateStarted;

      // Rotate key while Task A is still in flight
      keys.set("kie", "key-new");

      // Submit Task B while Task A is still running -> must use key-new immediately
      const taskB = bridge.generate({
        ...request("task-B"),
        payload: {
          model: "z-image",
          input: { prompt: "prompt-B", aspect_ratio: "1:1" },
        },
      });
      await expect(taskB).resolves.toEqual(["https://result.example/b.png"]);

      // Finish Task A -> its poll must STILL use key-old (account consistency)
      allowTaskACreateFinish();
      await expect(taskA).resolves.toEqual(["https://result.example/a.png"]);

      // Submit Task C after Task A completes -> must use key-new
      const taskC = bridge.generate({
        ...request("task-C"),
        payload: {
          model: "z-image",
          input: { prompt: "prompt-C", aspect_ratio: "1:1" },
        },
      });
      await expect(taskC).resolves.toEqual(["https://result.example/c.png"]);

      const callACreate = recordedCalls.find(
        (c) => c.method === "POST" && c.body.includes("prompt-A"),
      );
      const callAPoll = recordedCalls.find(
        (c) => c.method === "GET" && c.url.includes("remote-A"),
      );
      const callB = recordedCalls.find(
        (c) => c.method === "POST" && c.body.includes("prompt-B"),
      );
      const callC = recordedCalls.find(
        (c) => c.method === "POST" && c.body.includes("prompt-C"),
      );

      expect(callACreate?.auth).toBe("Bearer key-old");
      expect(callAPoll?.auth).toBe("Bearer key-old");
      expect(callB?.auth).toBe("Bearer key-new");
      expect(callC?.auth).toBe("Bearer key-new");
    } finally {
      bridge.dispose();
    }
  });

  it("handles key deletion, storage read failure, and multi-provider concurrency safely", async () => {
    const keys = new Map<string, string | null>([
      ["kie", "kie-secret-1"],
      ["fal", "fal-secret-1"],
    ]);
    let failNextRead = false;
    const calls: Array<{ url: string; auth: string }> = [];

    const bridge = new SdkGenerationBridge({
      runtimeDependencies: {
        fetcher: async (url, init) => {
          calls.push({ url, auth: authHeader(init) });
          if (url.includes("api.kie.ai")) {
            return jsonResponse({
              code: 200,
              data: {
                state: "success",
                resultJson: JSON.stringify({
                  resultUrls: ["https://result.example/kie.png"],
                }),
              },
            });
          }
          if (url.endsWith("/status")) {
            return jsonResponse({
              status: "COMPLETED",
              response_url: "https://queue.fal.run/fal-ai/z-image/requests/fal-1",
            });
          }
          if (url.includes("/requests/fal-1")) {
            return jsonResponse({
              images: [{ url: "https://result.example/fal.png" }],
            });
          }
          return jsonResponse({
            request_id: "fal-1",
            status_url: "https://queue.fal.run/fal-ai/z-image/requests/fal-1/status",
            response_url: "https://queue.fal.run/fal-ai/z-image/requests/fal-1",
          });
        },
        readGenerationCredential: async (providerId) => {
          if (failNextRead) {
            failNextRead = false;
            throw new Error("secureStorage read failed");
          }
          return keys.get(providerId) ?? null;
        },
        readEncodedMedia: async () => {
          throw new Error("media not expected");
        },
      },
      isProviderEnabled: () => true,
    });

    try {
      // Storage read failure fails closed without poisoning subsequent reads
      failNextRead = true;
      await expect(bridge.generate(request("fail-read"))).rejects.toThrow(
        "secureStorage read failed",
      );
      expect(calls).toHaveLength(0);

      // Multi-provider concurrent requests use their respective keys
      const [kieUrls, falUrls] = await Promise.all([
        bridge.generate(request("multi-kie")),
        bridge.generate({
          legacyModelId: "fal-z-image-turbo",
          requestId: "multi-fal",
          payload: {
            prompt: "fal prompt",
            _aspectRatio: "1:1",
            image_size: "square_hd",
          },
        }),
      ]);
      expect(kieUrls).toEqual(["https://result.example/kie.png"]);
      expect(falUrls).toEqual(["https://result.example/fal.png"]);
      expect(calls.find((c) => c.url.includes("kie.ai"))?.auth).toBe(
        "Bearer kie-secret-1",
      );
      expect(calls.find((c) => c.url.includes("fal"))?.auth).toBe(
        "Key fal-secret-1",
      );

      // Delete KIE key -> new request blocked before any network call
      keys.set("kie", null);
      const beforeDeleteCount = calls.length;
      await expect(bridge.generate(request("deleted-key"))).rejects.toSatisfy(
        (error: unknown) => errorCode(error) === "api_key_missing",
      );
      expect(calls).toHaveLength(beforeDeleteCount);
    } finally {
      bridge.dispose();
    }
  });

  it("enforces Record 004: blocks new submit & auto-poll on disabled provider, allows manual same-account resume, blocks missing/mismatched key", async () => {
    const keys = new Map<string, string | null>([["kie", "sk-original-account"]]);
    const enabled = new Map<string, boolean>([["kie", true]]);
    const calls: Array<{ method: string; url: string; auth: string }> = [];
    let savedCheckpoint:
      | Parameters<NonNullable<Parameters<SdkGenerationBridge["generate"]>[0]["onPending"]>>[0]
      | undefined;

    const bridge = new SdkGenerationBridge({
      runtimeDependencies: {
        fetcher: async (url, init) => {
          const method = init?.method ?? "GET";
          calls.push({ method, url, auth: authHeader(init) });
          if (method === "POST") {
            return jsonResponse({ code: 200, data: { taskId: "paid-task-99" } });
          }
          return jsonResponse({
            code: 200,
            data: {
              state: "success",
              resultJson: JSON.stringify({
                resultUrls: ["https://result.example/paid.png"],
              }),
            },
          });
        },
        readGenerationCredential: async (providerId) =>
          keys.get(providerId) ?? null,
        readEncodedMedia: async () => {
          throw new Error("media not expected");
        },
      },
      isProviderEnabled: (providerId) => enabled.get(providerId) ?? false,
    });

    try {
      // 1. Task accepted, then provider is disabled inside onPending -> automatic polling stops, checkpoint is saved without raw key
      await expect(
        bridge.generate({
          ...request("paid-1"),
          onPending: async (checkpoint) => {
            savedCheckpoint = checkpoint;
            enabled.set("kie", false);
          },
        }),
      ).rejects.toSatisfy(
        (error: unknown) => errorCode(error) === "provider_disabled",
      );
      expect(savedCheckpoint).toBeDefined();
      expect(savedCheckpoint?.providerId).toBe("kie");
      expect(savedCheckpoint?.credentialFingerprint).toMatch(/^sha256:/);
      expect(JSON.stringify(savedCheckpoint)).not.toContain(
        "sk-original-account",
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].method).toBe("POST");

      // 2. New submission on disabled provider is blocked with 0 network calls
      await expect(bridge.generate(request("new-blocked"))).rejects.toSatisfy(
        (error: unknown) => errorCode(error) === "provider_disabled",
      );
      expect(calls).toHaveLength(1);

      // 3. Automatic resume on disabled provider is blocked with 0 network calls
      await expect(
        bridge.generate({
          ...request("auto-resume-blocked"),
          payload: {},
          resume: savedCheckpoint,
          resumeTrigger: "auto",
        }),
      ).rejects.toSatisfy(
        (error: unknown) => errorCode(error) === "provider_disabled",
      );
      expect(calls).toHaveLength(1);

      // 4. Manual resume with deleted key fails safely with 0 network calls
      keys.set("kie", null);
      await expect(
        bridge.generate({
          ...request("manual-missing-key"),
          payload: {},
          resume: savedCheckpoint,
          resumeTrigger: "manual",
        }),
      ).rejects.toSatisfy(
        (error: unknown) => errorCode(error) === "api_key_missing",
      );
      expect(calls).toHaveLength(1);

      // 5. Manual resume with different account key fails safely (never routes to another account)
      keys.set("kie", "sk-different-account");
      await expect(
        bridge.generate({
          ...request("manual-wrong-key"),
          payload: {},
          resume: savedCheckpoint,
          resumeTrigger: "manual",
        }),
      ).rejects.toSatisfy(
        (error: unknown) => errorCode(error) === "credential_mismatch",
      );
      expect(calls).toHaveLength(1);

      // 6. Manual resume without fingerprint fails safely (cannot verify original account)
      keys.set("kie", "sk-original-account");
      await expect(
        bridge.generate({
          ...request("manual-no-fp"),
          payload: {},
          resume: {
            sdkModelId: savedCheckpoint!.sdkModelId,
            taskId: savedCheckpoint!.taskId,
            params: savedCheckpoint!.params,
          },
          resumeTrigger: "manual",
        }),
      ).rejects.toSatisfy(
        (error: unknown) => errorCode(error) === "credential_mismatch",
      );
      expect(calls).toHaveLength(1);

      // 7. Manual resume with original key while provider is STILL disabled succeeds via GET only
      const urls = await bridge.generate({
        ...request("manual-ok"),
        payload: {},
        resume: savedCheckpoint,
        resumeTrigger: "manual",
      });
      expect(urls).toEqual(["https://result.example/paid.png"]);
      expect(calls).toHaveLength(2);
      expect(calls[1].method).toBe("GET");
      expect(calls[1].auth).toBe("Bearer sk-original-account");
    } finally {
      bridge.dispose();
    }
  });
});

describe("Cross-provider continuePolling baseline (2.1)", () => {
  it("resumes all five async providers with minimal params and zero POST/upload calls", async () => {
    vi.useFakeTimers();
    const globalFetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("global network must stay disabled"));

    const cases: Array<{
      label: string;
      legacyModelId: string;
      sdkModelId: string;
      providerId: string;
      taskId: string;
      params: Record<string, string | string[]>;
      expectedGets: number;
      expectedUrlPart: string;
      responses: Array<() => Response>;
      expectedUrls: string[];
    }> = [
      {
        label: "kie",
        legacyModelId: "kie-z-image-turbo",
        sdkModelId: "kie-z-image",
        providerId: "kie",
        taskId: "kie-saved-1",
        params: {},
        expectedGets: 1,
        expectedUrlPart: "recordInfo?taskId=kie-saved-1",
        responses: [
          () =>
            jsonResponse({
              code: 200,
              data: {
                state: "success",
                resultJson: JSON.stringify({
                  resultUrls: [
                    "https://result.example/kie-1.png",
                    "https://result.example/kie-2.png",
                  ],
                }),
              },
            }),
        ],
        expectedUrls: [
          "https://result.example/kie-1.png",
          "https://result.example/kie-2.png",
        ],
      },
      {
        label: "apimart",
        legacyModelId: "apimart-z-image-turbo",
        sdkModelId: "apimart-z-image-turbo",
        providerId: "apimart",
        taskId: "ap-saved-1",
        params: {},
        expectedGets: 1,
        expectedUrlPart: "/v1/tasks/ap-saved-1",
        responses: [
          () =>
            jsonResponse({
              data: {
                status: "completed",
                result: {
                  images: [
                    {
                      url: [
                        "https://result.example/ap-1.png",
                        "https://result.example/ap-2.png",
                      ],
                    },
                  ],
                },
              },
            }),
        ],
        expectedUrls: [
          "https://result.example/ap-1.png",
          "https://result.example/ap-2.png",
        ],
      },
      {
        label: "fal-status-url",
        legacyModelId: "fal-z-image-turbo",
        sdkModelId: "fal-ai-z-image-turbo",
        providerId: "fal",
        taskId:
          "https://queue.fal.run/fal-ai/z-image/turbo/requests/fal-saved-1/status",
        params: {},
        expectedGets: 2,
        expectedUrlPart: "fal-ai/z-image/turbo/requests/fal-saved-1/status",
        responses: [
          () =>
            jsonResponse({
              status: "COMPLETED",
              response_url:
                "https://queue.fal.run/fal-ai/z-image/turbo/requests/fal-saved-1",
            }),
          () =>
            jsonResponse({
              images: [
                { url: "https://result.example/fal-1.png" },
                { url: "https://result.example/fal-2.png" },
              ],
            }),
        ],
        expectedUrls: [
          "https://result.example/fal-1.png",
          "https://result.example/fal-2.png",
        ],
      },
      {
        label: "fal-bare-request-id",
        legacyModelId: "fal-z-image-turbo",
        sdkModelId: "fal-ai-z-image-turbo",
        providerId: "fal",
        taskId: "fal-bare-2",
        params: { uploadedFilePaths: ["sentinel"] },
        expectedGets: 2,
        expectedUrlPart: "fal-ai/z-image/requests/fal-bare-2/status",
        responses: [
          () =>
            jsonResponse({
              status: "COMPLETED",
              response_url:
                "https://queue.fal.run/fal-ai/z-image/requests/fal-bare-2",
            }),
          () =>
            jsonResponse({
              images: [{ url: "https://result.example/fal-edit.png" }],
            }),
        ],
        expectedUrls: ["https://result.example/fal-edit.png"],
      },
      {
        label: "grsai",
        legacyModelId: "grsai-nano-banana-2",
        sdkModelId: "grsai-nano-banana-2",
        providerId: "grsai",
        taskId: "grsai-saved-1",
        params: {},
        expectedGets: 1,
        expectedUrlPart: "/v1/api/result?id=grsai-saved-1",
        responses: [
          () =>
            jsonResponse({
              id: "grsai-saved-1",
              status: "succeeded",
              results: [
                { url: "https://result.example/grsai-1.png" },
                { url: "https://result.example/grsai-2.png" },
              ],
            }),
        ],
        expectedUrls: [
          "https://result.example/grsai-1.png",
          "https://result.example/grsai-2.png",
        ],
      },
      {
        label: "modelscope",
        legacyModelId: "modelscope-z-image-turbo",
        sdkModelId: "Tongyi-MAI/Z-Image-Turbo",
        providerId: "modelscope",
        taskId: "ms-saved-1",
        params: {},
        expectedGets: 1,
        expectedUrlPart: "/v1/tasks/ms-saved-1",
        responses: [
          () =>
            jsonResponse({
              task_status: "SUCCEED",
              output_images: [
                "https://result.example/ms-1.png",
                "https://result.example/ms-2.png",
              ],
            }),
        ],
        expectedUrls: [
          "https://result.example/ms-1.png",
          "https://result.example/ms-2.png",
        ],
      },
    ];

    for (const c of cases) {
      const transport = new ScriptedTransport(c.responses);
      const runtime = createUxpRuntimeContext({
        fetcher: transport.fetch,
        readGenerationCredential: async (pid) =>
          pid === c.providerId ? `key-${c.providerId}` : null,
        readEncodedMedia: async () => {
          throw new Error("resume must never read media");
        },
      });
      const bridge = new SdkGenerationBridge({
        client: createPhotoshopGenerationClient(runtime),
      });
      try {
        const pending = bridge.generate({
          legacyModelId: c.legacyModelId,
          payload: {},
          requestId: `resume-${c.label}`,
          resume: {
            sdkModelId: c.sdkModelId,
            taskId: c.taskId,
            params: c.params,
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(3_500);
        await expect(pending).resolves.toEqual(c.expectedUrls);
        expect(transport.calls).toHaveLength(c.expectedGets);
        expect(
          transport.calls.every((call) => (call.init?.method ?? "GET") === "GET"),
        ).toBe(true);
        expect(transport.calls[0].url).toContain(c.expectedUrlPart);
      } finally {
        bridge.dispose();
      }
    }

    expect(globalFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["bailian-z-image-turbo", "bailian-z-image-turbo", "bailian"],
    ["volcengine-seedream-5-0-pro", "volcengine-seedream-5.0-pro", "volcengine"],
  ])(
    "rejects continuePolling for synchronous provider %s with zero network calls",
    async (legacyModelId, sdkModelId, providerId) => {
      const transport = new ScriptedTransport([]);
      const runtime = createUxpRuntimeContext({
        fetcher: transport.fetch,
        readGenerationCredential: async (pid) =>
          pid === providerId ? `key-${providerId}` : null,
        readEncodedMedia: async () => {
          throw new Error("should not read media");
        },
      });
      const bridge = new SdkGenerationBridge({
        client: createPhotoshopGenerationClient(runtime),
      });
      try {
        await expect(
          bridge.generate({
            legacyModelId,
            payload: {},
            requestId: `sync-resume-${providerId}`,
            resume: { sdkModelId, taskId: "sync-id", params: {} },
          }),
        ).rejects.toSatisfy(
          (error: unknown) => errorCode(error) === "unsupported_provider",
        );
        expect(transport.calls).toHaveLength(0);
      } finally {
        bridge.dispose();
      }
    },
  );
});

describe("Checkpoint trimming and terminal execution guard (3.1)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("strips prompts and inline image bytes from checkpoints while keeping layer-decomposition mode and Fal bare-ID media sentinel", async () => {
    vi.useFakeTimers();
    const capturedCheckpoints: GenerationCheckpoint[] = [];

    // 1. KIE layer decomposition: strips base64 image & prompt, keeps kieSeedream50ProMode
    {
      const transport = new ScriptedTransport([
        () => jsonResponse({ data: { fileUrl: "https://upload.test/img.jpg" } }),
        () => jsonResponse({ code: 200, data: { taskId: "kie-ld-1" } }),
        () =>
          jsonResponse({
            code: 200,
            data: {
              state: "success",
              resultJson: JSON.stringify({
                resultUrls: ["https://result.example/layer.png"],
                resultObject: {
                  layers_data: [
                    {
                      z_index: 0,
                      size: "512x512",
                      output_format: "png",
                      url: "https://result.example/layer.png",
                    },
                  ],
                },
              }),
            },
          }),
      ]);
      const bridge = new SdkGenerationBridge({
        client: createPhotoshopGenerationClient(
          createUxpRuntimeContext({
            fetcher: transport.fetch,
            readGenerationCredential: async () => "kie-key",
            readEncodedMedia: async () => {
              throw new Error("unexpected media read");
            },
          }),
        ),
      });
      try {
        const pending = bridge.generateDetailed({
          legacyModelId: "kie-seedream-5-0-pro",
          payload: {
            _layerDecomposition: true,
            size: "2K",
            prompt: "secret user prompt",
            _imagesToUpload: ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="],
          },
          requestId: "cp-kie-ld",
          onPending: async (cp) => {
            capturedCheckpoints.push(cp);
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(6_000);
        await pending;
      } finally {
        bridge.dispose();
      }
      const cp = capturedCheckpoints[0];
      expect(JSON.stringify(cp)).not.toContain("data:image");
      expect(JSON.stringify(cp)).not.toContain("secret user prompt");
      expect(cp.params).toMatchObject({
        kieSeedream50ProMode: "layer-decomposition",
      });
    }

    // 2. Fal bare request_id fallback: strips raw base64, retains tiny media-present sentinel for route selector
    {
      const transport = new ScriptedTransport([
        () =>
          jsonResponse({
            upload_url: "https://put.fixture/1",
            file_url: "https://files.fixture/1.png",
          }),
        () => new Response(null, { status: 204 }),
        () => jsonResponse({ request_id: "fal-bare-9" }),
        () =>
          jsonResponse({
            status: "COMPLETED",
            response_url:
              "https://queue.fal.run/fal-ai/z-image/requests/fal-bare-9",
          }),
        () =>
          jsonResponse({
            images: [{ url: "https://result.example/fal-bare.png" }],
          }),
      ]);
      const bridge = new SdkGenerationBridge({
        client: createPhotoshopGenerationClient(
          createUxpRuntimeContext({
            fetcher: transport.fetch,
            readGenerationCredential: async () => "fal-key",
            readEncodedMedia: async () => {
              throw new Error("unexpected media read");
            },
          }),
        ),
      });
      try {
        const pending = bridge.generate({
          legacyModelId: "fal-z-image-turbo",
          payload: {
            prompt: "another prompt",
            _aspectRatio: "1:1",
            image_size: { width: 1024, height: 1024 },
            strength: 0.75,
            _endpoint: "fal-ai/z-image/turbo/image-to-image",
            _imagesToUpload: ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="],
          },
          requestId: "cp-fal-bare",
          onPending: async (cp) => {
            capturedCheckpoints.push(cp);
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(6_000);
        await pending;
      } finally {
        bridge.dispose();
      }
      const cp = capturedCheckpoints[1];
      expect(JSON.stringify(cp)).not.toContain("data:image");
      expect(JSON.stringify(cp)).not.toContain("another prompt");
      expect(cp.params.uploadedFilePaths).toEqual(["__media_present__"]);
    }
  });

  it.each(["timeout", "cancel", "dispose"] as const)(
    "never starts continuePolling when %s fires while onPending is blocked",
    async (mode) => {
      vi.useFakeTimers();
      let releaseOnPending: (() => void) | undefined;
      const transport = new ScriptedTransport([
        () => jsonResponse({ code: 200, data: { taskId: "kie-blocked-1" } }),
        () => {
          throw new Error("continuePolling must NOT be called after termination");
        },
      ]);
      let cancelled = false;
      const bridge = new SdkGenerationBridge({
        client: createPhotoshopGenerationClient(
          createUxpRuntimeContext({
            fetcher: transport.fetch,
            readGenerationCredential: async () => "kie-key",
            readEncodedMedia: async () => {
              throw new Error("no media");
            },
          }),
        ),
        operationTimeoutMs: mode === "timeout" ? 200 : 10_000,
        cancelCheckIntervalMs: 25,
      });

      try {
        const pending = bridge.generate({
          legacyModelId: "kie-z-image-turbo",
          payload: { input: { prompt: "block test", aspect_ratio: "1:1" } },
          requestId: `guard-${mode}`,
          isCancelled: () => cancelled,
          onPending: async () => {
            await new Promise<void>((resolve) => {
              releaseOnPending = resolve;
            });
          },
        });
        const expectedCode =
          mode === "timeout" ? "sdk_generation_timeout" : "cancelled";
        const assertion = expect(pending).rejects.toSatisfy(
          (err: unknown) => errorCode(err) === expectedCode,
        );

        await vi.advanceTimersByTimeAsync(0);
        expect(releaseOnPending).toBeTypeOf("function");

        if (mode === "timeout") {
          await vi.advanceTimersByTimeAsync(250);
        } else if (mode === "cancel") {
          cancelled = true;
          await vi.advanceTimersByTimeAsync(50);
        } else {
          bridge.dispose();
        }

        await assertion;

        // Release blocked onPending AFTER terminal state: must NOT start polling!
        releaseOnPending?.();
        await vi.advanceTimersByTimeAsync(5_000);

        expect(transport.calls).toHaveLength(1);
        expect(transport.calls[0].init?.method).toBe("POST");
      } finally {
        bridge.dispose();
      }
    },
  );
});
