import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";
import { setLanguage } from "../../i18n";
import { encodePng } from "../comfyui/png-encoder";
import {
  clearDiagnostics,
  getDiagnosticEntries,
} from "../diagnostics/ring-buffer";
import {
  compileRunningHubEntryToModel,
  RUNNINGHUB_INSTANCE_TYPE_CONTROL_ID,
  RunningHubClient,
  RunningHubError,
  RunningHubGenerationBridge,
  type RunningHubStoredEntry,
} from "./index";

function jsonResponse(body: unknown, status = 200): Response {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
  } as unknown as Response;
}

function pngResponse(bytes: Uint8Array, status = 200): Response {
  const exact = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "image/png" }),
    text: async () => "",
    arrayBuffer: async () => exact,
  } as unknown as Response;
}

const SAMPLE_APP_ENTRY: RunningHubStoredEntry = {
  key: "app:1877265245566922800",
  kind: "app",
  id: "1877265245566922800",
  name: "Sample Text App",
  enabled: true,
  appNodeInfoList: [
    {
      nodeId: "52",
      nodeName: "RH_Translator",
      fieldName: "prompt",
      fieldValue: "default prompt",
      fieldType: "STRING",
      description: "提示词",
    },
  ],
};

describe("RunningHubGenerationBridge: submit safety, cancel, download, and site-pinned resume", () => {
  beforeEach(() => {
    setLanguage("zh");
  });

  it("never retries uncertain submit errors and warns user task may have been billed", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("socket hang up");
    });
    const bridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({ fetchImpl }),
      sleep: async () => {},
    });

    await expect(
      bridge.execute({
        entry: SAMPLE_APP_ENTRY,
        payload: { prompt: "sunset" },
        site: "cn",
        apiKey: "rh-cn-key-1234",
        requestId: "task-uncertain",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(RunningHubError);
      expect((err as RunningHubError).kind).toBe("submit_uncertain");
      expect((err as RunningHubError).message).toContain("可能已提交并扣费");
      return true;
    });

    // Exactly one submit attempt — never blindly resubmitted.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("allows bounded wait-retry only on explicit 421/415, tolerates transient poll failures, and downloads without API key", async () => {
    const samplePng = encodePng(new Uint8Array([255, 0, 0, 255]), 1, 1, 4);
    let submitCalls = 0;
    let pollCalls = 0;
    let downloadCalls = 0;
    const downloadAuthHeaders: Array<string | null> = [];

    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/task/openapi/ai-app/run")) {
        submitCalls += 1;
        if (submitCalls === 1) {
          return jsonResponse({ code: 421, msg: "TASK_QUEUE_MAXED", data: null });
        }
        return jsonResponse(
          '{"code":0,"msg":"success","data":{"taskId":2009191190196789249,"taskStatus":"QUEUED"}}',
        );
      }
      if (url.endsWith("/openapi/v2/query")) {
        pollCalls += 1;
        if (pollCalls === 1) {
          throw new Error("temporary network blip");
        }
        if (pollCalls === 2) {
          return jsonResponse({
            taskId: "2009191190196789249",
            status: "RUNNING",
            errorCode: "",
            errorMessage: "",
            results: null,
          });
        }
        return jsonResponse({
          taskId: "2009191190196789249",
          status: "SUCCESS",
          errorCode: "",
          errorMessage: "",
          results: [
            {
              url: "https://rh-images.xiaoyaoyou.com/out/result.png",
              outputType: "png",
            },
          ],
        });
      }
      if (url === "https://rh-images.xiaoyaoyou.com/out/result.png") {
        downloadCalls += 1;
        const headers = new Headers(init?.headers);
        downloadAuthHeaders.push(headers.get("authorization"));
        if (downloadCalls === 1) {
          return pngResponse(new Uint8Array(), 502);
        }
        return pngResponse(samplePng, 200);
      }
      return jsonResponse({ code: 500, msg: "unexpected" });
    });

    const checkpoints: GenerationCheckpoint[] = [];
    const bridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({ fetchImpl }),
      pollIntervalMs: 0,
      submitQueueRetryDelaysMs: [0, 0],
      downloadRetryDelaysMs: [0],
      sleep: async () => {},
    });

    const result = await bridge.execute({
      entry: SAMPLE_APP_ENTRY,
      payload: { prompt: "cat" },
      site: "cn",
      apiKey: "rh-cn-secret-xyz",
      requestId: "task-happy",
      onPending: async (cp) => {
        checkpoints.push(cp);
      },
    });

    expect(submitCalls).toBe(2);
    expect(pollCalls).toBe(3);
    // Download retried once without resubmitting!
    expect(downloadCalls).toBe(2);
    expect(downloadAuthHeaders).toEqual([null, null]);
    expect(result.taskId).toBe("2009191190196789249");
    expect(result.resultUrls[0]).toMatch(/^data:image\/png;base64,/);

    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({
      engine: "runninghub",
      taskId: "2009191190196789249",
      providerId: "runninghub",
      params: { site: "cn", kind: "app", entryId: "1877265245566922800" },
    });
  });

  it("resumes strictly using the submission site and its key regardless of current site setting", async () => {
    const samplePng = encodePng(new Uint8Array([0, 255, 0, 255]), 1, 1, 4);
    const seenRequests: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenRequests.push({ url, auth: headers.get("authorization") });
      if (url === "https://www.runninghub.ai/task/openapi/ai-app/run") {
        return jsonResponse({
          code: 0,
          msg: "success",
          data: { taskId: "2009191190196789249", taskStatus: "QUEUED" },
        });
      }
      if (url === "https://www.runninghub.ai/openapi/v2/query") {
        return jsonResponse({
          taskId: "2009191190196789249",
          status: "SUCCESS",
          errorCode: "",
          errorMessage: "",
          results: [
            {
              url: "https://rh-hk-images.xiaoyaoyou.com/out/intl.png",
              outputType: "png",
            },
          ],
        });
      }
      if (url === "https://rh-hk-images.xiaoyaoyou.com/out/intl.png") {
        return pngResponse(samplePng, 200);
      }
      throw new Error(`Unexpected URL called: ${url}`);
    });

    const bridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({ fetchImpl }),
      pollIntervalMs: 0,
      sleep: async () => {},
    });

    let savedCheckpoint: GenerationCheckpoint | undefined;
    await bridge.execute({
      entry: SAMPLE_APP_ENTRY,
      payload: { prompt: "intl art" },
      site: "intl",
      apiKey: "rh-intl-key-only",
      requestId: "task-intl-1",
      onPending: async (cp) => {
        savedCheckpoint = cp;
      },
    });
    expect(savedCheckpoint?.params.site).toBe("intl");

    // Simulate restart where user has switched active site to "cn" with a different CN key.
    seenRequests.length = 0;
    const keyLookupSites: string[] = [];
    const resumed = await bridge.resume({
      checkpoint: savedCheckpoint!,
      readApiKeyForSite: async (site) => {
        keyLookupSites.push(site);
        return site === "intl" ? "rh-intl-key-only" : "rh-cn-other-key";
      },
      requestId: "task-intl-1",
    });

    expect(keyLookupSites).toEqual(["intl"]);
    expect(seenRequests).toEqual([
      {
        url: "https://www.runninghub.ai/openapi/v2/query",
        auth: "Bearer rh-intl-key-only",
      },
      {
        url: "https://rh-hk-images.xiaoyaoyou.com/out/intl.png",
        auth: null,
      },
    ]);
    // Never resubmits to /ai-app/run or /create during resume.
    expect(
      seenRequests.some(
        (r) => r.url.includes("/ai-app/run") || r.url.includes("/create"),
      ),
    ).toBe(false);
    expect(resumed.resultUrls[0]).toMatch(/^data:image\/png;base64,/);
  });

  it("calls /task/openapi/cancel when cancelled during polling and reports non-image outputs clearly", async () => {
    let cancelled = false;
    const cancelCalls: string[] = [];

    const cancelFetch = vi.fn(async (url: string) => {
      if (url.endsWith("/task/openapi/ai-app/run")) {
        return jsonResponse({
          code: 0,
          msg: "success",
          data: { taskId: "2009194900306137089", taskStatus: "RUNNING" },
        });
      }
      if (url.endsWith("/openapi/v2/query")) {
        cancelled = true;
        return jsonResponse({
          taskId: "2009194900306137089",
          status: "RUNNING",
          errorCode: "",
          errorMessage: "",
          results: null,
        });
      }
      if (url.endsWith("/task/openapi/cancel")) {
        cancelCalls.push(url);
        return jsonResponse({ code: 0, msg: "success", data: null });
      }
      return jsonResponse({ code: 500, msg: "unexpected" });
    });

    const cancelBridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({ fetchImpl: cancelFetch }),
      pollIntervalMs: 0,
      sleep: async () => {},
    });

    await expect(
      cancelBridge.execute({
        entry: SAMPLE_APP_ENTRY,
        payload: { prompt: "slow job" },
        site: "cn",
        apiKey: "rh-cn-key",
        requestId: "task-cancel",
        isCancelled: () => cancelled,
      }),
    ).rejects.toMatchObject({ kind: "cancelled" });
    expect(cancelCalls).toEqual([
      "https://www.runninghub.cn/task/openapi/cancel",
    ]);

    // Video-only outputs produce clear non-image error.
    const videoFetch = vi.fn(async (url: string) => {
      if (url.endsWith("/task/openapi/ai-app/run")) {
        return jsonResponse({
          code: 0,
          msg: "success",
          data: { taskId: "2009194900306137090", taskStatus: "RUNNING" },
        });
      }
      return jsonResponse({
        taskId: "2009194900306137090",
        status: "SUCCESS",
        errorCode: "",
        errorMessage: "",
        results: [
          {
            url: "https://rh-images.xiaoyaoyou.com/out/clip.mp4",
            outputType: "mp4",
          },
        ],
      });
    });

    const videoBridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({ fetchImpl: videoFetch }),
      pollIntervalMs: 0,
      sleep: async () => {},
    });

    await expect(
      videoBridge.execute({
        entry: SAMPLE_APP_ENTRY,
        payload: { prompt: "video" },
        site: "cn",
        apiKey: "rh-cn-key",
        requestId: "task-video",
      }),
    ).rejects.toMatchObject({ kind: "non_image_output" });
  });

  it("stops before submit when cancelled early, and awaits in-flight submit to cancel remote task or record diagnostic on timeout", async () => {
    clearDiagnostics();

    // 1. Pre-submit cancel never fires fetch.
    const preCancelFetch = vi.fn();
    const preCancelBridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({ fetchImpl: preCancelFetch }),
      sleep: async () => {},
    });
    await expect(
      preCancelBridge.execute({
        entry: SAMPLE_APP_ENTRY,
        payload: { prompt: "cancel before submit" },
        site: "cn",
        apiKey: "rh-cn-key",
        requestId: "task-pre-cancel",
        isCancelled: () => true,
      }),
    ).rejects.toMatchObject({ kind: "cancelled" });
    expect(preCancelFetch).not.toHaveBeenCalled();

    // 2. Cancel during in-flight submit waits for server response, does not abort submit, and cancels remote taskId.
    let cancelled = false;
    let submitSignalAborted = false;
    const cancelTaskIds: string[] = [];
    let resolveSubmit!: (resp: Response) => void;
    const submitDeferred = new Promise<Response>((resolve) => {
      resolveSubmit = resolve;
    });

    const inFlightFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/task/openapi/ai-app/run")) {
        init?.signal?.addEventListener("abort", () => {
          submitSignalAborted = true;
        });
        return submitDeferred;
      }
      if (url.endsWith("/task/openapi/cancel")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          taskId?: string;
        };
        if (parsed.taskId) cancelTaskIds.push(parsed.taskId);
        return jsonResponse({ code: 0, msg: "success", data: null });
      }
      return jsonResponse({ code: 500, msg: "unexpected" });
    });

    const onPending = vi.fn(async () => {});
    const inFlightBridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({
        fetchImpl: inFlightFetch,
        defaultTimeoutMs: 5_000,
      }),
      sleep: async () => {},
    });

    const execPromise = inFlightBridge.execute({
      entry: SAMPLE_APP_ENTRY,
      payload: { prompt: "in flight" },
      site: "cn",
      apiKey: "rh-cn-key",
      requestId: "task-inflight-cancel",
      isCancelled: () => cancelled,
      onPending,
    });

    await Promise.resolve();
    cancelled = true;
    await new Promise((r) => setTimeout(r, 130));
    expect(submitSignalAborted).toBe(false);

    resolveSubmit(
      jsonResponse({
        code: 0,
        msg: "success",
        data: { taskId: "2009194900306137099", taskStatus: "QUEUED" },
      }),
    );

    await expect(execPromise).rejects.toMatchObject({ kind: "cancelled" });
    expect(cancelTaskIds).toEqual(["2009194900306137099"]);
    expect(onPending).not.toHaveBeenCalled();

    // 3. Submit timeout after cancel ends as cancelled and records diagnostic.
    let timeoutCancelled = false;
    const hangingFetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted by timeout"));
          });
        }),
    );
    const timeoutBridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({
        fetchImpl: hangingFetch,
        defaultTimeoutMs: 50,
      }),
      sleep: async () => {},
    });
    const timeoutPromise = timeoutBridge.execute({
      entry: SAMPLE_APP_ENTRY,
      payload: { prompt: "hanging submit" },
      site: "cn",
      apiKey: "rh-cn-key",
      requestId: "task-submit-timeout-cancel",
      isCancelled: () => timeoutCancelled,
    });
    timeoutCancelled = true;
    await expect(timeoutPromise).rejects.toMatchObject({ kind: "cancelled" });
    expect(
      getDiagnosticEntries().some(
        (ev) => ev.event === "runninghub_submit_cancelled_uncertain",
      ),
    ).toBe(true);
  });

  it("handles query 804/813 as running/queued, tolerates transient codes with ~2m backoff while failing FAILED immediately", async () => {
    const samplePng = encodePng(new Uint8Array([0, 0, 255, 255]), 1, 1, 4);
    const phases: string[] = [];
    const sleepLog: number[] = [];
    let clock = 0;
    let pollStep = 0;

    const queryResponses = [
      jsonResponse({ code: 813, msg: "APIKEY_TASK_IS_QUEUED" }),
      jsonResponse({ taskId: "2009194900306137100", status: "", errorCode: "804", errorMessage: "APIKEY_TASK_IS_RUNNING", results: null }),
      jsonResponse({ taskId: "2009194900306137100", status: "", errorCode: "1003", errorMessage: "Rate limit exceeded", results: null }),
      jsonResponse({ code: 1011, msg: "System is currently busy" }),
      jsonResponse({ taskId: "2009194900306137100", status: "RUNNING", errorCode: "1005", errorMessage: "Internal server error", results: null }),
      jsonResponse({ taskId: "2009194900306137100", status: "RUNNING", errorCode: "1010", errorMessage: "Service unavailable", results: null }),
      jsonResponse({ code: 500, msg: "UNKNOWN_ERROR" }),
      jsonResponse({ taskId: "2009194900306137100", status: "", errorCode: "1000", errorMessage: "Unknown error", results: null }),
      jsonResponse({
        taskId: "2009194900306137100",
        status: "SUCCESS",
        errorCode: "",
        errorMessage: "",
        results: [{ url: "https://rh-images.xiaoyaoyou.com/out/ok.png", outputType: "png" }],
      }),
    ];

    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/task/openapi/ai-app/run")) {
        return jsonResponse({
          code: 0,
          msg: "success",
          data: { taskId: "2009194900306137100", taskStatus: "QUEUED" },
        });
      }
      if (url.endsWith("/openapi/v2/query")) {
        return queryResponses[pollStep++];
      }
      return pngResponse(samplePng, 200);
    });

    const bridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({ fetchImpl }),
      pollIntervalMs: 2_000,
      now: () => clock,
      sleep: async (ms) => {
        sleepLog.push(ms);
        clock += ms;
      },
    });

    const result = await bridge.execute({
      entry: SAMPLE_APP_ENTRY,
      payload: { prompt: "resilient poll" },
      site: "cn",
      apiKey: "rh-cn-key",
      requestId: "task-poll-resilient",
      onLiveUpdate: (p) => {
        if (p.phase) phases.push(p.phase);
      },
    });
    expect(result.resultUrls).toHaveLength(1);
    expect(phases).toContain("queued");
    expect(phases).toContain("executing");
    // Transient errors used escalating backoff delays (2s, 4s, 8s, 15s, 20s, 20s).
    expect(sleepLog).toContain(4_000);
    expect(sleepLog).toContain(15_000);

    // status === "FAILED" with errorCode=1000 fails immediately without retry.
    let failedPolls = 0;
    const failedFetch = vi.fn(async (url: string) => {
      if (url.endsWith("/task/openapi/ai-app/run")) {
        return jsonResponse({
          code: 0,
          msg: "success",
          data: { taskId: "2009194900306137101", taskStatus: "RUNNING" },
        });
      }
      failedPolls += 1;
      return jsonResponse({
        taskId: "2009194900306137101",
        status: "FAILED",
        errorCode: "1000",
        errorMessage: "unknown error",
        results: null,
      });
    });
    const failedBridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({ fetchImpl: failedFetch }),
      sleep: async () => {},
    });
    await expect(
      failedBridge.execute({
        entry: SAMPLE_APP_ENTRY,
        payload: { prompt: "fail fast" },
        site: "cn",
        apiKey: "rh-cn-key",
        requestId: "task-failed-1000",
      }),
    ).rejects.toMatchObject({ kind: "api_error", apiCode: "1000" });
    expect(failedPolls).toBe(1);

    // Continuous transient failures abandon after ~2 minutes with resumable hint while keeping checkpoint.
    let abandonClock = 0;
    const savedCheckpoints: GenerationCheckpoint[] = [];
    const alwaysRateLimitedFetch = vi.fn(async (url: string) => {
      if (url.endsWith("/task/openapi/ai-app/run")) {
        return jsonResponse({
          code: 0,
          msg: "success",
          data: { taskId: "2009194900306137102", taskStatus: "RUNNING" },
        });
      }
      return jsonResponse({ code: 1003, msg: "Rate limit exceeded" });
    });
    const abandonBridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({ fetchImpl: alwaysRateLimitedFetch }),
      now: () => abandonClock,
      sleep: async (ms) => {
        abandonClock += ms;
      },
    });
    await expect(
      abandonBridge.execute({
        entry: SAMPLE_APP_ENTRY,
        payload: { prompt: "always 1003" },
        site: "cn",
        apiKey: "rh-cn-key",
        requestId: "task-poll-abandon",
        onPending: async (cp) => {
          savedCheckpoints.push(cp);
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(RunningHubError);
      expect((err as RunningHubError).kind).toBe("poll_interrupted");
      expect((err as RunningHubError).message).toContain("可能仍在运行");
      return true;
    });
    expect(abandonClock).toBeGreaterThanOrEqual(120_000);
    expect(savedCheckpoints).toHaveLength(1);
  });

  it("retries 421/415 with backoff up to ~10 minutes, stays cancellable while queued, and keeps 1520 non-retryable", async () => {
    let clock = 0;
    let attempts = 0;
    const phases: string[] = [];
    const alwaysFullFetch = vi.fn(async () => {
      attempts += 1;
      return jsonResponse({
        code: attempts % 2 === 1 ? 421 : 415,
        msg: "TASK_QUEUE_MAXED",
        data: null,
      });
    });

    const queueBridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({ fetchImpl: alwaysFullFetch }),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    await expect(
      queueBridge.execute({
        entry: SAMPLE_APP_ENTRY,
        payload: { prompt: "wait 10m" },
        site: "cn",
        apiKey: "rh-cn-key",
        requestId: "task-queue-10m",
        onLiveUpdate: (p) => {
          if (p.phase) phases.push(p.phase);
        },
      }),
    ).rejects.toMatchObject({ kind: "concurrency_limit" });
    expect(clock).toBeGreaterThanOrEqual(600_000);
    expect(attempts).toBeGreaterThan(10);
    expect(phases).toContain("queued");

    // Cancel during 421 queue wait aborts immediately.
    let cancelQueued = false;
    let cancelAttempts = 0;
    const cancelQueueFetch = vi.fn(async () => {
      cancelAttempts += 1;
      return jsonResponse({ code: 421, msg: "TASK_QUEUE_MAXED", data: null });
    });
    const cancelQueueBridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({ fetchImpl: cancelQueueFetch }),
      sleep: async (_ms, isCancelled) => {
        cancelQueued = true;
        if (isCancelled?.()) {
          throw new RunningHubError("cancelled", "Cancelled");
        }
      },
    });
    await expect(
      cancelQueueBridge.execute({
        entry: SAMPLE_APP_ENTRY,
        payload: { prompt: "cancel while queued" },
        site: "cn",
        apiKey: "rh-cn-key",
        requestId: "task-queue-cancel",
        isCancelled: () => cancelQueued,
      }),
    ).rejects.toMatchObject({ kind: "cancelled" });
    expect(cancelAttempts).toBe(1);

    // 1520 does not blindly retry.
    let attempts1520 = 0;
    const fetch1520 = vi.fn(async () => {
      attempts1520 += 1;
      return jsonResponse({ code: 1520, msg: "Concurrency limit reached" });
    });
    const bridge1520 = new RunningHubGenerationBridge({
      client: new RunningHubClient({ fetchImpl: fetch1520 }),
      sleep: async () => {},
    });
    await expect(
      bridge1520.execute({
        entry: SAMPLE_APP_ENTRY,
        payload: { prompt: "1520" },
        site: "cn",
        apiKey: "rh-cn-key",
        requestId: "task-1520",
      }),
    ).rejects.toMatchObject({ kind: "concurrency_limit", retryableSubmit: false });
    expect(attempts1520).toBe(1);
  });

  it("omits instanceType for default 24G and passes plus/ultra for both app and workflow submits", async () => {
    const samplePng = encodePng(new Uint8Array([1, 2, 3, 255]), 1, 1, 4);
    const submitBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/task/openapi/ai-app/run") || url.endsWith("/task/openapi/create")) {
        submitBodies.push({
          url,
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return jsonResponse({
          code: 0,
          msg: "success",
          data: { taskId: "2009194900306137200", taskStatus: "RUNNING" },
        });
      }
      if (url.endsWith("/openapi/v2/query")) {
        return jsonResponse({
          taskId: "2009194900306137200",
          status: "SUCCESS",
          errorCode: "",
          errorMessage: "",
          results: [{ url: "https://rh-images.xiaoyaoyou.com/out/r.png", outputType: "png" }],
        });
      }
      return pngResponse(samplePng, 200);
    });

    const bridge = new RunningHubGenerationBridge({
      client: new RunningHubClient({ fetchImpl }),
      pollIntervalMs: 0,
      sleep: async () => {},
    });

    const wfEntry: RunningHubStoredEntry = {
      key: "workflow:1904136902449209346",
      kind: "workflow",
      id: "1904136902449209346",
      name: "WF",
      enabled: true,
      workflowPrompt: {
        "6": { class_type: "CLIPTextEncode", inputs: { text: "hi" } },
      },
    };

    const appModel = compileRunningHubEntryToModel(SAMPLE_APP_ENTRY);
    const wfModel = compileRunningHubEntryToModel(wfEntry);

    await bridge.execute({
      entry: SAMPLE_APP_ENTRY,
      payload: appModel.createPayload({
        prompt: "a",
        width: 512,
        height: 512,
        isEditMode: false,
        [RUNNINGHUB_INSTANCE_TYPE_CONTROL_ID]: "default",
      }),
      site: "cn",
      apiKey: "rh-cn-key",
      requestId: "task-inst-1",
    });
    await bridge.execute({
      entry: SAMPLE_APP_ENTRY,
      payload: appModel.createPayload({
        prompt: "a",
        width: 512,
        height: 512,
        isEditMode: false,
        [RUNNINGHUB_INSTANCE_TYPE_CONTROL_ID]: "ultra",
      }),
      site: "cn",
      apiKey: "rh-cn-key",
      requestId: "task-inst-2",
    });
    await bridge.execute({
      entry: wfEntry,
      payload: wfModel.createPayload({
        prompt: "b",
        width: 512,
        height: 512,
        isEditMode: false,
        [RUNNINGHUB_INSTANCE_TYPE_CONTROL_ID]: "plus",
      }),
      site: "cn",
      apiKey: "rh-cn-key",
      requestId: "task-inst-3",
    });

    expect("instanceType" in submitBodies[0].body).toBe(false);
    expect(submitBodies[1].url).toContain("/task/openapi/ai-app/run");
    expect(submitBodies[1].body.instanceType).toBe("ultra");
    expect(submitBodies[2].url).toContain("/task/openapi/create");
    expect(submitBodies[2].body.instanceType).toBe("plus");
  });
});
