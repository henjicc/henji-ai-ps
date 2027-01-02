import { describe, expect, it, vi } from "vitest";

import {
  HENJI_BRIDGE_HEADERS,
  HENJI_BRIDGE_SCHEMA_VERSION,
} from "../../core/types/comfyui";
import { setLanguage, t } from "../../i18n";
import { buildComfyTelemetryCells } from "../../webview/components/ComfyTelemetryStrip";
import { encodeUtf8, sha256Hex } from "./hash";
import { encodePng } from "./png-encoder";
import {
  buildHeaders,
  classifyNetworkError,
  ComfyClientError,
  ComfyUiClient,
  normalizeComfyBaseUrl,
  parseBinaryPreviewFrame,
  type ComfyFetch,
  type ComfyWebSocketLike,
} from "./client";

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

class MockWebSocket implements ComfyWebSocketLike {
  static instances: MockWebSocket[] = [];
  readonly url: string;
  binaryType = "blob";
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  emitText(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }

  emitBinary(bytes: Uint8Array): void {
    const ab = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    );
    this.onmessage?.({ data: ab });
  }

  emitClose(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

describe("ComfyUiClient", () => {
  it("normalizes valid URLs and rejects invalid schemes or embedded credentials", () => {
    expect(normalizeComfyBaseUrl("http://127.0.0.1:8188///")).toBe(
      "http://127.0.0.1:8188",
    );
    expect(normalizeComfyBaseUrl("https://gpu.example.com/comfy/")).toBe(
      "https://gpu.example.com/comfy",
    );
    expect(() => normalizeComfyBaseUrl("file:///etc/passwd")).toThrow(
      ComfyClientError,
    );
    expect(() =>
      normalizeComfyBaseUrl("http://user:pass@127.0.0.1:8188"),
    ).toThrow(ComfyClientError);
    expect(buildHeaders(" secret-token ").Authorization).toBe(
      "Bearer secret-token",
    );
    expect(buildHeaders(undefined).Authorization).toBeUndefined();
  });

  it("classifies ATS / self-signed TLS / unreachable network errors", () => {
    const atsErr = classifyNetworkError(
      new Error("NSURLErrorAppTransportSecurityRequiresSecureConnection"),
      "http://remote-gpu.local:8188",
    );
    expect(atsErr.code).toBe("ats_or_tls_blocked");

    const tlsErr = classifyNetworkError(
      new Error("DEPTH_ZERO_SELF_SIGNED_CERT"),
      "https://remote-gpu.local:8188",
    );
    expect(tlsErr.code).toBe("ats_or_tls_blocked");

    const netErr = classifyNetworkError(
      new Error("connect ECONNREFUSED 127.0.0.1:8188"),
      "http://127.0.0.1:8188",
    );
    expect(netErr.code).toBe("unreachable");
    expect(netErr.message).toBe(t("comfy_error_disconnected"));
    expect((netErr.cause as Error)?.message).toContain("ECONNREFUSED");

    const deadlineErr = classifyNetworkError(
      new Error('Get "http://127.0.0.1:8188/history/x": context deadline exceeded'),
      "http://127.0.0.1:8188",
    );
    expect(deadlineErr.code).toBe("timeout");

    const timedOutErr = classifyNetworkError(
      new Error("Request timed out"),
      "http://127.0.0.1:8188",
    );
    expect(timedOutErr.code).toBe("timeout");
  });

  it("probes bridge capabilities and falls back to /system_stats on vanilla ComfyUI", async () => {
    const bridgeFetch = vi.fn<ComfyFetch>(async (url) => {
      if (String(url).endsWith("/henjicc/ps/capabilities")) {
        return jsonResponse({
          protocol_version: 1,
          comfyui_version: "0.3.18",
          raw_blob_transfer: true,
          workflow_sync: true,
          preflight: true,
          raw_output_transfer: true,
          jobs_api: true,
          job_cancel: true,
          svg_output: true,
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const bridgeClient = new ComfyUiClient({ fetchImpl: bridgeFetch });
    const bridgeCaps = await bridgeClient.probeCapabilities({
      baseUrl: "http://127.0.0.1:8188",
      token: "tok",
    });
    expect(bridgeCaps).toEqual({
      bridgeAvailable: true,
      protocolVersion: 1,
      comfyuiVersion: "0.3.18",
      rawBlobTransfer: true,
      workflowSync: true,
      preflight: true,
      rawOutputTransfer: true,
      jobsApi: true,
      jobCancel: true,
      svgOutput: true,
      telemetry: false,
    });

    const vanillaFetch = vi.fn<ComfyFetch>(async (url) => {
      if (String(url).endsWith("/henjicc/ps/capabilities")) {
        return new Response("Not Found", { status: 404 });
      }
      if (String(url).endsWith("/system_stats")) {
        return jsonResponse({ system: { comfyui_version: "0.3.10" } });
      }
      return new Response("Not Found", { status: 404 });
    });
    const vanillaClient = new ComfyUiClient({ fetchImpl: vanillaFetch });
    const vanillaCaps = await vanillaClient.probeCapabilities({
      baseUrl: "http://127.0.0.1:8188",
    });
    expect(vanillaCaps).toEqual({
      bridgeAvailable: false,
      protocolVersion: 0,
      comfyuiVersion: "0.3.10",
      rawBlobTransfer: false,
      workflowSync: false,
      preflight: false,
      rawOutputTransfer: false,
      jobsApi: false,
      svgOutput: false,
    });
  });

  it("settles stalled response bodies on timeout and cancellation even when the host ignores abort", async () => {
    const stalledFetch: ComfyFetch = async () =>
      new Response(
        new ReadableStream({
          start: (controller) => controller.enqueue(new Uint8Array([0x89])),
        }),
        { status: 200, headers: { "Content-Type": "image/png" } },
      );
    const client = new ComfyUiClient({ fetchImpl: stalledFetch });
    const config = { baseUrl: "http://127.0.0.1:8188" };
    const file = { filename: "stalled.png" };

    await expect(
      client.downloadOutput(config, file, { timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: "timeout" });

    let cancelled = false;
    const pending = client.downloadOutput(config, file, {
      isCancelled: () => cancelled,
    });
    setTimeout(() => {
      cancelled = true;
    }, 10);
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  });

  it("surfaces server-provided error reasons and hides proxy HTML pages", async () => {
    const config = { baseUrl: "http://127.0.0.1:8188" };
    const failWith = (body: string, status: number) =>
      new ComfyUiClient({
        fetchImpl: async () => new Response(body, { status }),
      }).getQueue(config);

    await expect(
      failWith(JSON.stringify({ error: "pixel limit exceeded" }), 400),
    ).rejects.toMatchObject({
      code: "http_error",
      status: 400,
      message: expect.stringContaining("pixel limit exceeded"),
    });
    await expect(failWith("token required", 403)).rejects.toMatchObject({
      code: "unauthorized",
      message: expect.stringContaining("token required"),
    });
    await expect(
      failWith("<html><body>Bad Gateway</body></html>", 502),
    ).rejects.toMatchObject({
      message: expect.not.stringContaining("Bad Gateway"),
    });
  });

  it("rejects incompatible bridge protocols and names the side to upgrade", async () => {
    const probe = (protocolVersion: number) =>
      new ComfyUiClient({
        fetchImpl: async () =>
          jsonResponse({ bridgeAvailable: true, protocolVersion }),
      }).probeCapabilities({ baseUrl: "http://127.0.0.1:8188" });

    await expect(probe(HENJI_BRIDGE_SCHEMA_VERSION + 1)).rejects.toMatchObject({
      code: "protocol_mismatch",
      message: t("comfy_error_plugin_outdated"),
    });
    await expect(probe(HENJI_BRIDGE_SCHEMA_VERSION - 1)).rejects.toMatchObject({
      code: "protocol_mismatch",
      message: t("comfy_error_node_outdated"),
    });
  });

  it("deduplicates bridge raw blob uploads via HEAD and falls back to multipart /upload/image on vanilla servers", async () => {
    const pixels = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]);
    const digest = sha256Hex(pixels);

    // 1. Bridge HEAD cache hit (0 bytes uploaded!)
    const hitFetch = vi.fn<ComfyFetch>(async (url, init) => {
      if (init?.method === "HEAD" && String(url).endsWith(`/henjicc/ps/blob/${digest}`)) {
        return new Response(null, {
          status: 200,
          headers: { [HENJI_BRIDGE_HEADERS.inputPath]: `henjicc/${digest}.png` },
        });
      }
      throw new Error(`Unexpected request ${init?.method} ${String(url)}`);
    });

    const bridgeClient = new ComfyUiClient({ fetchImpl: hitFetch });
    const hitResult = await bridgeClient.uploadMedia(
      { baseUrl: "http://127.0.0.1:8188", token: "abc" },
      { kind: "raw", pixels, width: 2, height: 1, channels: 4 },
      {
        bridgeAvailable: true,
        protocolVersion: 1,
        rawBlobTransfer: true,
        workflowSync: true,
        preflight: true,
        rawOutputTransfer: true,
        jobsApi: false,
      },
    );
    expect(hitResult).toEqual({
      inputPath: `henjicc/${digest}.png`,
      sha256: digest,
      deduplicated: true,
    });
    expect(hitFetch).toHaveBeenCalledTimes(1);

    // 2. Vanilla multipart /upload/image fallback encodes PNG cleanly
    let receivedFormData = false;
    const vanillaFetch = vi.fn<ComfyFetch>(async (url, init) => {
      expect(String(url)).toBe("http://127.0.0.1:8188/upload/image");
      expect(init?.method).toBe("POST");
      receivedFormData =
        init?.body instanceof FormData || init?.body instanceof ArrayBuffer;
      return jsonResponse({
        name: "henjicc_uploaded.png",
        subfolder: "",
        type: "input",
      });
    });

    const vanillaClient = new ComfyUiClient({ fetchImpl: vanillaFetch });
    const vanillaResult = await vanillaClient.uploadMedia(
      { baseUrl: "http://127.0.0.1:8188" },
      { kind: "raw", pixels, width: 2, height: 1, channels: 4 },
      {
        bridgeAvailable: false,
        protocolVersion: 0,
        rawBlobTransfer: false,
        workflowSync: false,
        preflight: false,
        rawOutputTransfer: false,
        jobsApi: false,
      },
    );
    expect(receivedFormData).toBe(true);
    expect(vanillaResult.inputPath).toBe("henjicc_uploaded.png");
    expect(vanillaResult.deduplicated).toBe(false);
  });

  it("cancels pending prompts via /queue delete, running prompts via /interrupt, and never interrupts unrelated jobs", async () => {
    const calls: Array<{ method: string; path: string; body?: string }> = [];
    let queueState = {
      queue_running: [[1, "other-user-job"]],
      queue_pending: [[2, "my-pending-job"]],
    };

    const fetchMock = vi.fn<ComfyFetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ method: init?.method ?? "GET", path, body });
      if (path === "/queue" && init?.method === "GET") {
        return jsonResponse(queueState);
      }
      return jsonResponse({});
    });

    const client = new ComfyUiClient({ fetchImpl: fetchMock });

    // Pending job -> POST /queue { delete: [...] }, NO /interrupt
    const r1 = await client.cancelPrompt(
      { baseUrl: "http://127.0.0.1:8188" },
      "my-pending-job",
    );
    expect(r1).toEqual({ cancelled: true, method: "queue_delete" });
    expect(calls.some((c) => c.path === "/interrupt")).toBe(false);

    // Unrelated job -> NOT in pending or running -> NO /interrupt!
    calls.length = 0;
    const r2 = await client.cancelPrompt(
      { baseUrl: "http://127.0.0.1:8188" },
      "missing-job",
    );
    expect(r2).toEqual({ cancelled: false, method: "not_found" });
    expect(calls.some((c) => c.path === "/interrupt")).toBe(false);

    // Active running job -> ONLY then calls POST /interrupt
    calls.length = 0;
    queueState = {
      queue_running: [[3, "my-running-job"]],
      queue_pending: [],
    };
    const r3 = await client.cancelPrompt(
      { baseUrl: "http://127.0.0.1:8188" },
      "my-running-job",
    );
    expect(r3).toEqual({ cancelled: true, method: "interrupt" });
    expect(calls.some((c) => c.path === "/interrupt")).toBe(true);
  });

  it("prioritizes bridge cancel, degrades on 404, parses JSON cancelled, and closes pending->running TOCTOU without killing other jobs", async () => {
    const bridgeCaps = {
      bridgeAvailable: true,
      protocolVersion: 1,
      rawBlobTransfer: true,
      workflowSync: true,
      preflight: true,
      rawOutputTransfer: true,
      jobsApi: true,
      jobCancel: true,
    };

    // 1. Bridge cancel priority + Bearer auth header + respects JSON `cancelled` boolean
    const authHeaders: string[] = [];
    let bridgeCancelledFlag = true;
    const bridgeClient = new ComfyUiClient({
      fetchImpl: vi.fn<ComfyFetch>(async (url, init) => {
        const path = new URL(String(url)).pathname;
        authHeaders.push(`${path}:${new Headers(init?.headers).get("Authorization") ?? ""}`);
        if (path === "/henjicc/ps/jobs/job-1/cancel") {
          return jsonResponse({ cancelled: bridgeCancelledFlag });
        }
        throw new Error(`Unexpected fallback call: ${path}`);
      }),
    });

    const b1 = await bridgeClient.cancelPrompt(
      { baseUrl: "http://127.0.0.1:8188", token: "bridge-tok" },
      "job-1",
      bridgeCaps,
    );
    expect(b1).toEqual({ cancelled: true, method: "bridge_cancel" });
    expect(authHeaders[0]).toBe("/henjicc/ps/jobs/job-1/cancel:Bearer bridge-tok");

    bridgeCancelledFlag = false;
    const b2 = await bridgeClient.cancelPrompt(
      { baseUrl: "http://127.0.0.1:8188", token: "bridge-tok" },
      "job-1",
      bridgeCaps,
    );
    expect(b2).toEqual({ cancelled: false, method: "bridge_cancel" });

    // 2. Bridge 404 -> degrades to /api/jobs/{id}/cancel and parses JSON `cancelled`
    const degradedPaths: string[] = [];
    const jobsFallbackClient = new ComfyUiClient({
      fetchImpl: vi.fn<ComfyFetch>(async (url) => {
        const path = new URL(String(url)).pathname;
        degradedPaths.push(path);
        if (path === "/henjicc/ps/jobs/job-2/cancel") {
          return new Response("Not Found", { status: 404 });
        }
        if (path === "/api/jobs/job-2/cancel") {
          return jsonResponse({ cancelled: false });
        }
        throw new Error(`Unexpected path: ${path}`);
      }),
    });
    const j1 = await jobsFallbackClient.cancelPrompt(
      { baseUrl: "http://127.0.0.1:8188" },
      "job-2",
      bridgeCaps,
    );
    expect(j1).toEqual({ cancelled: false, method: "jobs_api" });
    expect(degradedPaths).toEqual([
      "/henjicc/ps/jobs/job-2/cancel",
      "/api/jobs/job-2/cancel",
    ]);

    // 3. Bridge 404 + Jobs API 404 -> native /queue delete + TOCTOU re-check sees promotion to queue_running -> /interrupt
    const toctouCalls: Array<{ method: string; path: string; body?: string }> = [];
    let getQueueCount = 0;
    const toctouClient = new ComfyUiClient({
      fetchImpl: vi.fn<ComfyFetch>(async (url, init) => {
        const path = new URL(String(url)).pathname;
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : undefined;
        toctouCalls.push({ method, path, body });
        if (path === "/henjicc/ps/jobs/race-job/cancel" || path === "/api/jobs/race-job/cancel") {
          return new Response("Not Found", { status: 404 });
        }
        if (path === "/queue" && method === "GET") {
          getQueueCount += 1;
          if (getQueueCount === 1) {
            return jsonResponse({
              queue_running: [[1, "other-job"]],
              queue_pending: [[2, "race-job"]],
            });
          }
          // Between GET /queue and POST /queue delete, race-job got dequeued into queue_running!
          return jsonResponse({
            queue_running: [[2, "race-job"]],
            queue_pending: [],
          });
        }
        return jsonResponse({});
      }),
    });

    const t1 = await toctouClient.cancelPrompt(
      { baseUrl: "http://127.0.0.1:8188" },
      "race-job",
      bridgeCaps,
    );
    expect(t1).toEqual({ cancelled: true, method: "interrupt" });
    expect(toctouCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /henjicc/ps/jobs/race-job/cancel",
      "POST /api/jobs/race-job/cancel",
      "GET /queue",
      "POST /queue",
      "GET /queue",
      "POST /interrupt",
    ]);
    expect(toctouCalls[toctouCalls.length - 1].body).toBe(
      JSON.stringify({ prompt_id: "race-job" }),
    );
  });

  it("closes POST /prompt in-flight zombie window using server-confirmed prompt_id or pre-generated UUID fallback", async () => {
    const UUID_V4_RE =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    // Case A: Cancelled while POST /prompt is in flight -> waits for response, cancels server-confirmed prompt_id
    let cancelledA = false;
    let sentUuidA = "";
    const cancelledIdsA: string[] = [];
    const clientA = new ComfyUiClient({
      fetchImpl: vi.fn<ComfyFetch>(async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/prompt") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            prompt_id?: string;
          };
          sentUuidA = parsed.prompt_id ?? "";
          // Simulate user cancelling while POST /prompt is still in flight
          cancelledA = true;
          await new Promise((r) => setTimeout(r, 15));
          // Must NOT have aborted the request signal on cancel!
          expect(init?.signal?.aborted).toBe(false);
          return jsonResponse({ prompt_id: "server-confirmed-id-a", number: 1 });
        }
        if (path.startsWith("/henjicc/ps/jobs/") && path.endsWith("/cancel")) {
          const id = decodeURIComponent(
            path.replace("/henjicc/ps/jobs/", "").replace("/cancel", ""),
          );
          cancelledIdsA.push(id);
          return jsonResponse({ cancelled: true });
        }
        return new Response("Not Found", { status: 404 });
      }),
    });

    await expect(
      clientA.submitPrompt(
        { baseUrl: "http://127.0.0.1:8188" },
        { "1": { class_type: "SaveImage", inputs: {} } },
        "cli-a",
        {
          isCancelled: () => cancelledA,
          caps: {
            bridgeAvailable: true,
            protocolVersion: 1,
            rawBlobTransfer: true,
            workflowSync: true,
            preflight: true,
            rawOutputTransfer: true,
            jobsApi: false,
            jobCancel: true,
          },
        },
      ),
    ).rejects.toMatchObject({ code: "cancelled" });

    expect(sentUuidA).toMatch(UUID_V4_RE);
    expect(cancelledIdsA).toEqual(["server-confirmed-id-a"]);

    // Case B: Cancelled while POST /prompt fails/disconnects -> falls back to pre-generated UUID prompt_id
    let cancelledB = false;
    let sentUuidB = "";
    const cancelledIdsB: string[] = [];
    const clientB = new ComfyUiClient({
      fetchImpl: vi.fn<ComfyFetch>(async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/prompt") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            prompt_id?: string;
          };
          sentUuidB = parsed.prompt_id ?? "";
          cancelledB = true;
          throw new Error("socket hang up");
        }
        if (path.startsWith("/henjicc/ps/jobs/") && path.endsWith("/cancel")) {
          const id = decodeURIComponent(
            path.replace("/henjicc/ps/jobs/", "").replace("/cancel", ""),
          );
          cancelledIdsB.push(id);
          return jsonResponse({ cancelled: true });
        }
        return new Response("Not Found", { status: 404 });
      }),
    });

    await expect(
      clientB.submitPrompt(
        { baseUrl: "http://127.0.0.1:8188" },
        { "1": { class_type: "SaveImage", inputs: {} } },
        "cli-b",
        {
          isCancelled: () => cancelledB,
          caps: {
            bridgeAvailable: true,
            protocolVersion: 1,
            rawBlobTransfer: true,
            workflowSync: true,
            preflight: true,
            rawOutputTransfer: true,
            jobsApi: false,
            jobCancel: true,
          },
        },
      ),
    ).rejects.toMatchObject({ code: "cancelled" });

    expect(sentUuidB).toMatch(UUID_V4_RE);
    expect(cancelledIdsB).toEqual([sentUuidB]);
  });

  it("parses binary preview frames for event 1 (legacy) and event 4 (with metadata)", () => {
    const png = encodePng(new Uint8Array([10, 20, 30, 255]), 1, 1, 4);

    // Event 1: [1:u32be, 2(PNG):u32be, pngBytes]
    const ev1 = new Uint8Array(8 + png.byteLength);
    const v1 = new DataView(ev1.buffer);
    v1.setUint32(0, 1, false);
    v1.setUint32(4, 2, false);
    ev1.set(png, 8);
    const parsed1 = parseBinaryPreviewFrame(ev1);
    expect(parsed1?.eventType).toBe(1);
    expect(parsed1?.mimeType).toBe("image/png");
    expect(parsed1?.bytes).toEqual(png);

    // Event 4: [4:u32be, metaLen:u32be, metaJson, pngBytes]
    const metaBytes = encodeUtf8(
      JSON.stringify({ prompt_id: "p-42", image_type: "image/png", node_id: "7" }),
    );
    const ev4 = new Uint8Array(8 + metaBytes.byteLength + png.byteLength);
    const v4 = new DataView(ev4.buffer);
    v4.setUint32(0, 4, false);
    v4.setUint32(4, metaBytes.byteLength, false);
    ev4.set(metaBytes, 8);
    ev4.set(png, 8 + metaBytes.byteLength);
    const parsed4 = parseBinaryPreviewFrame(ev4);
    expect(parsed4?.eventType).toBe(4);
    expect(parsed4?.promptId).toBe("p-42");
    expect(parsed4?.nodeId).toBe("7");
    expect(parsed4?.bytes).toEqual(png);
  });

  it("streams WS progress + throttled previews and recovers completion via HTTP history poll after WS drop", async () => {
    MockWebSocket.instances = [];
    let historyReady = false;
    let fakeNow = 1000;

    const fetchMock = vi.fn<ComfyFetch>(async (url) => {
      if (String(url).includes("/history/prompt-99")) {
        if (!historyReady) return jsonResponse({});
        return jsonResponse({
          "prompt-99": {
            status: { completed: true, status_str: "success" },
            outputs: {
              "9": { images: [{ filename: "out.png", subfolder: "", type: "output" }] },
            },
          },
        });
      }
      return jsonResponse({});
    });

    const client = new ComfyUiClient({
      fetchImpl: fetchMock,
      WebSocketImpl: MockWebSocket,
      now: () => fakeNow,
      pollIntervalMs: 30,
    });

    const states: unknown[] = [];
    const previews: string[] = [];

    const watchPromise = client.watchExecution(
      { baseUrl: "http://127.0.0.1:8188" },
      "prompt-99",
      "client-1",
      {
        pollIntervalMs: 30,
        previewThrottleMs: 250,
        nodeTitles: { "7": "KSampler" },
        onState: (s) => states.push(s),
        onPreview: (p) => previews.push(p.dataUrl),
      },
    );

    const ws = MockWebSocket.instances[0];
    expect(ws).toBeDefined();

    ws.emitText({
      type: "executing",
      data: { prompt_id: "prompt-99", node: "7" },
    });
    ws.emitText({
      type: "progress",
      data: { prompt_id: "prompt-99", node: "7", value: 5, max: 20 },
    });

    // Send two binary previews within 100ms -> second should be throttled!
    const png = encodePng(new Uint8Array([1, 2, 3, 255]), 1, 1, 4);
    const frame = new Uint8Array(8 + png.byteLength);
    const view = new DataView(frame.buffer);
    view.setUint32(0, 1, false);
    view.setUint32(4, 2, false);
    frame.set(png, 8);

    ws.emitBinary(frame);
    fakeNow += 100;
    ws.emitBinary(frame);
    fakeNow += 300;
    ws.emitBinary(frame);

    expect(previews).toHaveLength(2);

    // Drop the WebSocket; HTTP history fallback should still resolve cleanly!
    ws.emitClose();
    historyReady = true;

    const history = await watchPromise;
    expect(history.outputs?.["9"]?.images?.[0]?.filename).toBe("out.png");
    expect(states.length).toBeGreaterThanOrEqual(3);
  });

  it("keeps waiting past the deadline while the server still lists the prompt", async () => {
    let state: "queued" | "gone" | "done" = "queued";
    const client = new ComfyUiClient({
      pollIntervalMs: 5,
      fetchImpl: async (url) => {
        if (String(url).endsWith("/queue")) {
          return jsonResponse({
            queue_running: [],
            queue_pending: state === "queued" ? [[1, "slow", {}]] : [],
          });
        }
        return jsonResponse(
          state === "done"
            ? { slow: { status: { completed: true, status_str: "success" }, outputs: {} } }
            : {},
        );
      },
    });
    const watch = () =>
      client.watchExecution({ baseUrl: "http://127.0.0.1:8188" }, "slow", "cli", {
        timeoutMs: 20,
      });

    const slow = watch();
    setTimeout(() => {
      state = "done";
    }, 120);
    await expect(slow).resolves.toMatchObject({ status: { completed: true } });

    state = "gone";
    await expect(watch()).rejects.toMatchObject({ code: "timeout" });
  });

  it("reports a server-side interruption instead of treating it as a plugin cancel", async () => {
    const client = new ComfyUiClient({
      pollIntervalMs: 5,
      fetchImpl: async () =>
        jsonResponse({
          stopped: {
            status: {
              completed: false,
              status_str: "error",
              messages: [["execution_interrupted", { prompt_id: "stopped" }]],
            },
            outputs: {},
          },
        }),
    });
    await expect(
      client.watchExecution({ baseUrl: "http://127.0.0.1:8188" }, "stopped", "cli"),
    ).rejects.toMatchObject({
      code: "interrupted",
      message: t("comfy_error_interrupted"),
    });
  });

  it("surfaces ComfyUI /prompt node_errors clearly", async () => {
    const fetchMock = vi.fn<ComfyFetch>(async () =>
      jsonResponse(
        {
          error: { message: "Prompt outputs failed validation" },
          node_errors: {
            "4": {
              class_type: "CheckpointLoaderSimple",
              errors: [{ message: "Value not in list", details: "missing.safetensors" }],
            },
          },
        },
        400,
      ),
    );

    const client = new ComfyUiClient({ fetchImpl: fetchMock });
    await expect(
      client.submitPrompt(
        { baseUrl: "http://127.0.0.1:8188" },
        { "4": { class_type: "CheckpointLoaderSimple", inputs: {} } },
        "cli-1",
      ),
    ).rejects.toMatchObject({
      code: "node_errors",
      message: expect.stringContaining("missing.safetensors"),
    });
  });

  it("reports real multi-stage progress from progress_state and fetches telemetry with fallback", async () => {
    MockWebSocket.instances = [];
    let historyReady = false;
    const fetchMock = vi.fn<ComfyFetch>(async (url) => {
      const s = String(url);
      if (s.endsWith("/henjicc/ps/telemetry")) {
        return jsonResponse({
          gpuName: "Test GPU 24GB",
          gpuUtil: 62,
          vramUsedBytes: 10 * 1024 ** 3,
          vramTotalBytes: 24 * 1024 ** 3,
          vramReservedBytes: 4 * 1024 ** 3,
          ramUsedBytes: 20 * 1024 ** 3,
          ramTotalBytes: 64 * 1024 ** 3,
        });
      }
      if (s.endsWith("/system_stats")) {
        return jsonResponse({
          system: { ram_total: 32 * 1024 ** 3, ram_free: 12 * 1024 ** 3 },
          devices: [
            {
              name: "cuda:0 Test Vanilla GPU : cudaMallocAsync",
              vram_total: 16 * 1024 ** 3,
              vram_free: 10 * 1024 ** 3,
            },
          ],
        });
      }
      if (s.includes("/history/prompt-stage")) {
        return jsonResponse(
          historyReady
            ? {
                "prompt-stage": {
                  status: { completed: true, status_str: "success" },
                  outputs: { "4": { images: [{ filename: "ok.png", subfolder: "", type: "temp" }] } },
                },
              }
            : {},
        );
      }
      return jsonResponse({});
    });

    const client = new ComfyUiClient({
      fetchImpl: fetchMock,
      WebSocketImpl: MockWebSocket as unknown as new (url: string) => ComfyWebSocketLike,
    });

    const bridgeTel = await client.fetchSystemTelemetry(
      { baseUrl: "http://127.0.0.1:8188" },
      {
        bridgeAvailable: true,
        protocolVersion: 1,
        rawBlobTransfer: true,
        workflowSync: true,
        preflight: true,
        rawOutputTransfer: true,
        jobsApi: true,
        telemetry: true,
      },
    );
    expect(bridgeTel).toMatchObject({
      gpuName: "Test GPU 24GB",
      gpuUtil: 62,
      vramTotalBytes: 24 * 1024 ** 3,
      vramReservedBytes: 4 * 1024 ** 3,
    });

    const vanillaTel = await client.fetchSystemTelemetry(
      { baseUrl: "http://127.0.0.1:8188" },
      null,
    );
    expect(vanillaTel).toMatchObject({
      gpuName: "Test Vanilla GPU",
      vramTotalBytes: 16 * 1024 ** 3,
      vramUsedBytes: 6 * 1024 ** 3,
    });

    const states: Array<{ stage?: string; progress?: number; step?: number; maxSteps?: number }> = [];
    const watchPromise = client.watchExecution(
      { baseUrl: "http://127.0.0.1:8188" },
      "prompt-stage",
      "cli-stage",
      {
        pollIntervalMs: 30,
        nodeClasses: {
          "1": "UNETLoader",
          "2": "KSampler",
          "3": "VAEDecode",
          "4": "HenjiccOutput",
        },
        onState: (s) => states.push({ stage: s.stage, progress: s.progress, step: s.step, maxSteps: s.maxSteps }),
      },
    );

    const ws = MockWebSocket.instances[0];
    ws.emitText({
      type: "progress_state",
      data: {
        prompt_id: "prompt-stage",
        nodes: {
          "1": { state: "finished", value: 1, max: 1 },
          "2": { state: "running", value: 4, max: 8 },
          "3": { state: "pending", value: 0, max: 1 },
          "4": { state: "pending", value: 0, max: 1 },
        },
      },
    });
    ws.emitText({
      type: "progress_state",
      data: {
        prompt_id: "prompt-stage",
        nodes: {
          "1": { state: "finished", value: 1, max: 1 },
          "2": { state: "finished", value: 8, max: 8 },
          "3": { state: "running", value: 0, max: 1 },
          "4": { state: "pending", value: 0, max: 1 },
        },
      },
    });
    historyReady = true;
    ws.emitText({ type: "executing", data: { prompt_id: "prompt-stage", node: null } });

    await watchPromise;
    const samplingState = states.find((s) => s.stage === "sampling");
    const decodingState = states.find((s) => s.stage === "decoding");
    expect(samplingState).toMatchObject({ step: 4, maxSteps: 8 });
    expect(decodingState?.progress).toBeGreaterThan(samplingState?.progress ?? 0);
  });

  it("passes through unified memory telemetry fields and cleans gpuName uniformly", async () => {
    const GIB = 1024 ** 3;
    const fetchMock = vi.fn<ComfyFetch>(async (url) => {
      if (String(url).endsWith("/henjicc/ps/telemetry")) {
        return jsonResponse({
          gpuName: "cuda:0 Test Unified GPU : cudaMallocAsync",
          gpuUtil: 47,
          vramUsedBytes: 20 * GIB,
          vramTotalBytes: 32 * GIB,
          vramDedicatedUsedBytes: 20 * GIB,
          vramDedicatedTotalBytes: 32 * GIB,
          vramSharedUsedBytes: 1.5 * GIB,
          vramSharedTotalBytes: 15.3 * GIB,
          ramUsedBytes: 20.2 * GIB,
          ramTotalBytes: 30.7 * GIB,
          physicalRamTotalBytes: 64 * GIB,
          unifiedMemory: true,
          telemetrySource: "dxgi+pdh",
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = new ComfyUiClient({ fetchImpl: fetchMock });
    const tel = await client.fetchSystemTelemetry(
      { baseUrl: "http://127.0.0.1:8188" },
      {
        bridgeAvailable: true,
        protocolVersion: 1,
        rawBlobTransfer: true,
        workflowSync: true,
        preflight: true,
        rawOutputTransfer: true,
        jobsApi: true,
        telemetry: true,
      },
    );

    expect(tel).toMatchObject({
      gpuName: "Test Unified GPU",
      gpuUtil: 47,
      unifiedMemory: true,
      vramDedicatedTotalBytes: 32 * GIB,
      vramDedicatedUsedBytes: 20 * GIB,
      vramSharedTotalBytes: 15.3 * GIB,
      vramSharedUsedBytes: 1.5 * GIB,
      physicalRamTotalBytes: 64 * GIB,
      telemetrySource: "dxgi+pdh",
    });
  });

  it("renders telemetry cells accurately across discrete, dedicated-UMA, shared-spill, and pure-shared unified layouts", () => {
    const GIB = 1024 ** 3;
    setLanguage("zh");

    // 1. Discrete GPU
    const discreteCells = buildComfyTelemetryCells({
      unifiedMemory: false,
      gpuUtil: 47,
      vramDedicatedTotalBytes: 24 * GIB,
      vramDedicatedUsedBytes: 12.4 * GIB,
      vramTotalBytes: 24 * GIB,
      vramUsedBytes: 12.4 * GIB,
      ramTotalBytes: 64 * GIB,
      ramUsedBytes: 18.2 * GIB,
    });
    expect(discreteCells.map((c) => [c.key, c.value, c.tone])).toEqual([
      ["gpu", "47%", "normal"],
      ["vram", "12.4/24G", "normal"],
      ["ram", "18.2/64G", "normal"],
    ]);

    // 2. Unified memory + dedicated VRAM carve-out (no double-counting; warns on >= 1 GiB shared spill)
    const umaCarveoutCalm = buildComfyTelemetryCells({
      unifiedMemory: true,
      gpuUtil: 47,
      vramDedicatedTotalBytes: 32 * GIB,
      vramDedicatedUsedBytes: 20 * GIB,
      vramTotalBytes: 32 * GIB,
      vramUsedBytes: 20 * GIB,
      vramSharedTotalBytes: 15.3 * GIB,
      vramSharedUsedBytes: 0.4 * GIB,
      ramTotalBytes: 30.7 * GIB,
      ramUsedBytes: 20.2 * GIB,
      physicalRamTotalBytes: 64 * GIB,
    });
    expect(umaCarveoutCalm.map((c) => [c.key, c.value, c.tone])).toEqual([
      ["gpu", "47%", "normal"],
      ["vram", "20.0/32G", "normal"],
      ["ram", "20.2/30.7G", "normal"],
    ]);

    const umaCarveoutSpill = buildComfyTelemetryCells({
      unifiedMemory: true,
      gpuUtil: 47,
      vramDedicatedTotalBytes: 32 * GIB,
      vramDedicatedUsedBytes: 20 * GIB,
      vramTotalBytes: 32 * GIB,
      vramUsedBytes: 20 * GIB,
      vramSharedTotalBytes: 15.3 * GIB,
      vramSharedUsedBytes: 1.5 * GIB,
      ramTotalBytes: 30.7 * GIB,
      ramUsedBytes: 20.2 * GIB,
    });
    expect(umaCarveoutSpill.find((c) => c.key === "vram")).toMatchObject({
      value: "20.0/32G",
      tone: "warn",
    });

    const umaCarveoutHeavySpill = buildComfyTelemetryCells({
      unifiedMemory: true,
      vramDedicatedTotalBytes: 32 * GIB,
      vramDedicatedUsedBytes: 22 * GIB,
      vramSharedTotalBytes: 16 * GIB,
      vramSharedUsedBytes: 9 * GIB,
      ramTotalBytes: 30.7 * GIB,
      ramUsedBytes: 24 * GIB,
    });
    expect(umaCarveoutHeavySpill.find((c) => c.key === "vram")?.tone).toBe(
      "danger",
    );

    // 3a. Unified memory pure shared pool (Apple Silicon MPS style: no dedicated partition)
    const mpsCells = buildComfyTelemetryCells({
      unifiedMemory: true,
      gpuUtil: 47,
      vramTotalBytes: 48 * GIB,
      vramUsedBytes: 12 * GIB,
      ramTotalBytes: 64 * GIB,
      ramUsedBytes: 20.2 * GIB,
    });
    expect(mpsCells.map((c) => [c.key, c.value])).toEqual([
      ["gpu", "47%"],
      ["unified", "20.2/64G"],
    ]);

    // 3b. Pure shared pool inferred from vramDedicatedTotalBytes === 0 & vramTotal ≈ ramTotal
    setLanguage("en");
    const zeroDedCells = buildComfyTelemetryCells({
      vramDedicatedTotalBytes: 0,
      vramTotalBytes: 64 * GIB,
      vramUsedBytes: 20.2 * GIB,
      ramTotalBytes: 64 * GIB,
      ramUsedBytes: 20.2 * GIB,
    });
    expect(zeroDedCells).toHaveLength(1);
    expect(zeroDedCells[0]).toMatchObject({
      key: "unified",
      label: "Unified",
      value: "20.2/64G",
    });
    setLanguage("zh");
  });

  it("rejects with localized disconnect error after 60s of continuous connection failures and deduplicates poll logs", async () => {
    vi.useFakeTimers();
    const globalWsSpy = vi.fn(() => {
      throw new Error("globalThis.WebSocket must not be used when WebSocketImpl is explicitly undefined");
    });
    vi.stubGlobal("WebSocket", globalWsSpy);
    try {
      setLanguage("zh");
      const warnSpy = vi.fn();
      const rawMsg =
        'Get "http://127.0.0.1:8188/history/p-down": dial tcp 127.0.0.1:8188: connectex: connection refused';
      const client = new ComfyUiClient({
        fetchImpl: async () => {
          throw new Error(rawMsg);
        },
        WebSocketImpl: undefined,
        logger: { info: vi.fn(), warn: warnSpy, error: vi.fn() },
        pollIntervalMs: 1_500,
      });

      const watch = client.watchExecution(
        { baseUrl: "http://127.0.0.1:8188" },
        "p-down",
        "cli-down",
      );
      let caught: unknown;
      watch.catch((err) => {
        caught = err;
      });

      // First failure at t=1500ms; by t=60000ms elapsed since first failure is 58500ms (< 60s).
      await vi.advanceTimersByTimeAsync(60_000);
      expect(caught).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[1]).toMatchObject({
        promptId: "p-down",
        code: "unreachable",
        cause: { message: expect.stringContaining("connection refused") },
      });

      // Next poll at t=61500ms reaches 60000ms since first failure -> gives up.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(caught).toBeInstanceOf(ComfyClientError);
      expect(caught).toMatchObject({
        code: "unreachable",
        message: t("comfy_error_disconnected"),
      });
      expect(((caught as ComfyClientError).cause as Error)?.message).toBe(rawMsg);

      // Only 2 warning logs across 41 failed polls: first failure + final give-up summary.
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy.mock.calls[1]?.[1]).toMatchObject({
        promptId: "p-down",
        attempts: 41,
        durationMs: 60_000,
        cause: { message: expect.stringContaining("connection refused") },
      });

      setLanguage("en");
      const enErr = classifyNetworkError(new Error(rawMsg), "http://127.0.0.1:8188");
      expect(enErr.message).toBe(t("comfy_error_disconnected"));
      expect(enErr.message).not.toContain("dial tcp");
      expect(globalWsSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      setLanguage("zh");
      vi.useRealTimers();
    }
  });

  it("resets the 60s disconnect timer upon HTTP recovery or WebSocket message and continues waiting", async () => {
    vi.useFakeTimers();
    try {
      MockWebSocket.instances = [];
      const warnSpy = vi.fn();
      let mode: "down" | "running" | "done" = "down";
      const client = new ComfyUiClient({
        fetchImpl: async (url) => {
          if (mode === "down") {
            throw new Error("connect ECONNREFUSED 127.0.0.1:8188");
          }
          if (String(url).endsWith("/queue")) {
            return jsonResponse({
              queue_running: [[1, "p-recover"]],
              queue_pending: [],
            });
          }
          return jsonResponse(
            mode === "done"
              ? {
                  "p-recover": {
                    status: { completed: true, status_str: "success" },
                    outputs: {},
                  },
                }
              : {},
          );
        },
        WebSocketImpl: MockWebSocket,
        logger: { info: vi.fn(), warn: warnSpy, error: vi.fn() },
        pollIntervalMs: 1_500,
      });

      const watch = client.watchExecution(
        { baseUrl: "http://127.0.0.1:8188" },
        "p-recover",
        "cli-recover",
      );
      let rejected: unknown;
      watch.catch((err) => {
        rejected = err;
      });

      // Down for 45s (< 60s).
      await vi.advanceTimersByTimeAsync(45_000);
      expect(rejected).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // Brief HTTP recovery clears disconnect timer and logs recovery summary once.
      mode = "running";
      await vi.advanceTimersByTimeAsync(1_500);
      expect(rejected).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy.mock.calls[1]?.[0]).toContain("recovered");
      expect(warnSpy.mock.calls[1]?.[1]).toMatchObject({
        promptId: "p-recover",
        via: "http",
      });

      // Down again for another 45s: total outage is 90s, but new streak is 45s (< 60s).
      mode = "down";
      await vi.advanceTimersByTimeAsync(45_000);
      expect(rejected).toBeUndefined();

      // WebSocket message also resets the disconnect timer.
      MockWebSocket.instances[0]?.emitText({
        type: "progress",
        data: { prompt_id: "p-recover", value: 10, max: 20 },
      });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(rejected).toBeUndefined();

      mode = "done";
      await vi.advanceTimersByTimeAsync(6_000);
      await expect(watch).resolves.toMatchObject({
        status: { completed: true },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not treat request timeouts as disconnects and avoids /queue polling when never disconnected", async () => {
    vi.useFakeTimers();
    try {
      let queueCalls = 0;
      let phase: "timeout" | "running" | "done" = "timeout";
      const warnSpy = vi.fn();
      const client = new ComfyUiClient({
        fetchImpl: async (url) => {
          if (String(url).endsWith("/queue")) {
            queueCalls += 1;
            return jsonResponse({ queue_running: [], queue_pending: [] });
          }
          if (phase === "timeout") {
            throw new Error(
              'Get "http://127.0.0.1:8188/history/p-slow": context deadline exceeded',
            );
          }
          return jsonResponse(
            phase === "done"
              ? {
                  "p-slow": {
                    status: { completed: true, status_str: "success" },
                    outputs: {},
                  },
                }
              : {},
          );
        },
        WebSocketImpl: undefined,
        logger: { info: vi.fn(), warn: warnSpy, error: vi.fn() },
        pollIntervalMs: 1_500,
      });

      const watch = client.watchExecution(
        { baseUrl: "http://127.0.0.1:8188" },
        "p-slow",
        "cli-slow",
      );
      let rejected: unknown;
      watch.catch((err) => {
        rejected = err;
      });

      // Exceed 60s with repeated request timeouts -> must NOT disconnect.
      await vi.advanceTimersByTimeAsync(90_000);
      expect(rejected).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // Server finishes loading model and responds normally -> still no /queue polls.
      phase = "running";
      await vi.advanceTimersByTimeAsync(6_000);
      expect(rejected).toBeUndefined();
      expect(queueCalls).toBe(0);

      phase = "done";
      await vi.advanceTimersByTimeAsync(1_500);
      await expect(watch).resolves.toMatchObject({
        status: { completed: true },
      });
      expect(queueCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("detects lost task after ComfyUI restart on two consecutive empty queue+history polls, ignoring /queue errors and completion races", async () => {
    vi.useFakeTimers();
    try {
      // Case A: WS closes -> server restarts -> 1st missing poll waits, /queue error resets streak, 2 consecutive missing polls reject.
      MockWebSocket.instances = [];
      let queueMode: "empty" | "error" = "empty";
      const clientA = new ComfyUiClient({
        fetchImpl: async (url) => {
          if (String(url).endsWith("/queue")) {
            if (queueMode === "error") {
              return new Response("Internal Error", { status: 500 });
            }
            return jsonResponse({ queue_running: [], queue_pending: [] });
          }
          return jsonResponse({});
        },
        WebSocketImpl: MockWebSocket,
        pollIntervalMs: 1_500,
      });

      const watchA = clientA.watchExecution(
        { baseUrl: "http://127.0.0.1:8188" },
        "p-lost",
        "cli-lost",
      );
      let caughtA: unknown;
      watchA.catch((err) => {
        caughtA = err;
      });

      MockWebSocket.instances[0]?.onopen?.({});
      MockWebSocket.instances[0]?.emitClose();

      // Poll #1: empty queue + empty history -> count = 1, not yet rejected.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(caughtA).toBeUndefined();

      // Poll #2: /queue fails -> not evidence, resets consecutive streak.
      queueMode = "error";
      await vi.advanceTimersByTimeAsync(1_500);
      expect(caughtA).toBeUndefined();

      // Poll #3: empty queue + empty history -> count = 1 again, still not rejected.
      queueMode = "empty";
      await vi.advanceTimersByTimeAsync(1_500);
      expect(caughtA).toBeUndefined();

      // Poll #4: second consecutive empty queue + empty history -> rejects with task_lost.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(caughtA).toBeInstanceOf(ComfyClientError);
      expect(caughtA).toMatchObject({
        code: "task_lost",
        message: t("comfy_error_task_lost"),
      });

      // Case B: Race where task leaves /queue just before /history is written -> resolves cleanly.
      MockWebSocket.instances = [];
      let historyChecks = 0;
      const clientB = new ComfyUiClient({
        fetchImpl: async (url) => {
          if (String(url).endsWith("/queue")) {
            return jsonResponse({ queue_running: [], queue_pending: [] });
          }
          historyChecks += 1;
          // 1st /history check is empty, task finishes before /queue, 2nd re-check finds history.
          if (historyChecks >= 2) {
            return jsonResponse({
              "p-race": {
                status: { completed: true, status_str: "success" },
                outputs: {},
              },
            });
          }
          return jsonResponse({});
        },
        WebSocketImpl: MockWebSocket,
        pollIntervalMs: 1_500,
      });

      const watchB = clientB.watchExecution(
        { baseUrl: "http://127.0.0.1:8188" },
        "p-race",
        "cli-race",
      );
      MockWebSocket.instances[0]?.onopen?.({});
      MockWebSocket.instances[0]?.emitClose();
      await vi.advanceTimersByTimeAsync(1_500);
      await expect(watchB).resolves.toMatchObject({
        status: { completed: true },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps waiting when post-disconnect /queue check still lists the prompt and stops extra /queue polling", async () => {
    vi.useFakeTimers();
    try {
      MockWebSocket.instances = [];
      let queueCalls = 0;
      let done = false;
      const client = new ComfyUiClient({
        fetchImpl: async (url) => {
          if (String(url).endsWith("/queue")) {
            queueCalls += 1;
            return jsonResponse({
              queue_running: [],
              queue_pending: [[1, "p-still-queued"]],
            });
          }
          return jsonResponse(
            done
              ? {
                  "p-still-queued": {
                    status: { completed: true, status_str: "success" },
                    outputs: {},
                  },
                }
              : {},
          );
        },
        WebSocketImpl: MockWebSocket,
        pollIntervalMs: 1_500,
      });

      const watch = client.watchExecution(
        { baseUrl: "http://127.0.0.1:8188" },
        "p-still-queued",
        "cli-still-queued",
      );
      let rejected: unknown;
      watch.catch((err) => {
        rejected = err;
      });

      MockWebSocket.instances[0]?.onopen?.({});
      MockWebSocket.instances[0]?.emitClose();

      // First poll checks /queue once, finds task pending -> clears post-disconnect check.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(rejected).toBeUndefined();
      expect(queueCalls).toBe(1);

      // Several subsequent polls do not repeat /queue requests while staying connected.
      await vi.advanceTimersByTimeAsync(6_000);
      expect(rejected).toBeUndefined();
      expect(queueCalls).toBe(1);

      done = true;
      await vi.advanceTimersByTimeAsync(1_500);
      await expect(watch).resolves.toMatchObject({
        status: { completed: true },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
