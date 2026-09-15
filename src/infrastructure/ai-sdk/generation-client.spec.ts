import { afterEach, describe, expect, it, vi } from "vitest";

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
      expect(checkpoint.params.prompt).toBe("fixture prompt");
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
