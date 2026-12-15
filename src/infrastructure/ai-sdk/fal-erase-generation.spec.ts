import { afterEach, describe, expect, it, vi } from "vitest";

import falBriaEraser from "../../models/erase/fal-bria-eraser";
import falFinegrainEraser from "../../models/erase/fal-finegrain-eraser";
import falFluxProErase from "../../models/erase/fal-flux-pro-erase";
import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";
import { createPhotoshopGenerationClient } from "./application-profile";
import { SdkGenerationBridge } from "./generation-client";
import { getSdkGenerationBinding } from "./generation-registry";
import {
  createScopedCredentialReader,
  createUxpRuntimeContext,
  type UxpFetch,
} from "./runtime";

const PNG_DATA_URI = "data:image/png;base64,iVBORw0KGgo=";
const INITIATE_URL =
  "https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3";

interface TransportCall {
  url: string;
  init?: RequestInit;
}

interface EraseFixture {
  legacyModelId: string;
  endpoint: string;
  payload: Record<string, unknown>;
  expectedBody: Record<string, unknown>;
  resultBody: Record<string, unknown>;
  resultUrl: string;
}

const FIXTURES: readonly EraseFixture[] = [
  {
    legacyModelId: "fal-flux-pro-erase",
    endpoint: "fal-ai/flux-pro/v1/erase",
    payload: { _image: PNG_DATA_URI, _mask: PNG_DATA_URI },
    expectedBody: {
      image_url: "https://files.fixture/image.png",
      mask_url: "https://files.fixture/mask.png",
      dilate_pixels: 10,
    },
    resultBody: { images: [{ url: "https://result.fixture/flux.jpeg" }] },
    resultUrl: "https://result.fixture/flux.jpeg",
  },
  {
    legacyModelId: "fal-bria-eraser",
    endpoint: "fal-ai/bria/eraser",
    payload: {
      _image: PNG_DATA_URI,
      _mask: PNG_DATA_URI,
      mask_type: "manual",
    },
    expectedBody: {
      image_url: "https://files.fixture/image.png",
      mask_url: "https://files.fixture/mask.png",
      mask_type: "manual",
    },
    resultBody: { image: { url: "https://result.fixture/bria.png" } },
    resultUrl: "https://result.fixture/bria.png",
  },
  {
    legacyModelId: "fal-finegrain-eraser",
    endpoint: "fal-ai/finegrain-eraser/mask",
    payload: {
      _image: PNG_DATA_URI,
      _mask: PNG_DATA_URI,
      mode: "premium",
    },
    expectedBody: {
      image_url: "https://files.fixture/image.png",
      mask_url: "https://files.fixture/mask.png",
      mode: "premium",
    },
    resultBody: { image: { url: "https://result.fixture/finegrain.jpeg" } },
    resultUrl: "https://result.fixture/finegrain.jpeg",
  },
];

const ERASE_MODELS = [falFluxProErase, falBriaEraser, falFinegrainEraser];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createFixture(
  fixture: EraseFixture,
  options: { statusBody?: Record<string, unknown> } = {},
) {
  const calls: TransportCall[] = [];
  let uploadIndex = 0;
  const statusUrl = `https://queue.fal.run/${fixture.endpoint}/requests/task/status`;
  const responseUrl = `https://queue.fal.run/${fixture.endpoint}/requests/task`;
  const fetcher: UxpFetch = async (url, init) => {
    calls.push({ url, init });
    if (url === INITIATE_URL) {
      uploadIndex += 1;
      const name = uploadIndex === 1 ? "image" : "mask";
      return jsonResponse({
        upload_url: `https://upload.fixture/${name}`,
        file_url: `https://files.fixture/${name}.png`,
      });
    }
    if (url.startsWith("https://upload.fixture/")) return new Response(null);
    if (url === `https://queue.fal.run/${fixture.endpoint}`) {
      return jsonResponse({
        request_id: "task",
        status_url: statusUrl,
        response_url: responseUrl,
      });
    }
    if (url === statusUrl) {
      return jsonResponse(
        options.statusBody ?? {
          status: "COMPLETED",
          response_url: responseUrl,
        },
      );
    }
    if (url === responseUrl) return jsonResponse(fixture.resultBody);
    throw new Error(`Unexpected fixture URL: ${url}`);
  };
  const readCredential = vi.fn(async () => "fixture-fal-key");
  const credentials = createScopedCredentialReader(readCredential);
  const readEncodedMedia = vi.fn(async () => {
    throw new Error("data URI must be decoded by the SDK");
  });
  const runtime = createUxpRuntimeContext({
    fetcher,
    readGenerationCredential: credentials.read,
    readEncodedMedia,
  });
  const bridge = new SdkGenerationBridge({
    client: createPhotoshopGenerationClient(runtime),
    onIdle: credentials.clear,
  });
  return { bridge, calls, readCredential, readEncodedMedia };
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

describe("Fal SDK erase tools", () => {
  it.each(FIXTURES)(
    "$legacyModelId uploads image and mask then completes the seven-call queue flow",
    async (fixture) => {
      vi.useFakeTimers();
      const runtime = createFixture(fixture);
      const model = ERASE_MODELS.find(
        (candidate) => candidate.id === fixture.legacyModelId,
      );
      if (!model)
        throw new Error(`missing erase model ${fixture.legacyModelId}`);
      const result = runtime.bridge.generate({
        legacyModelId: fixture.legacyModelId,
        payload: fixture.payload,
        requestId: `${fixture.legacyModelId}-fixture`,
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2_000);

      await expect(result).resolves.toEqual([fixture.resultUrl]);
      expect(runtime.calls.map((call) => call.url)).toEqual([
        INITIATE_URL,
        "https://upload.fixture/image",
        INITIATE_URL,
        "https://upload.fixture/mask",
        `https://queue.fal.run/${fixture.endpoint}`,
        `https://queue.fal.run/${fixture.endpoint}/requests/task/status`,
        `https://queue.fal.run/${fixture.endpoint}/requests/task`,
      ]);
      expect(JSON.parse(String(runtime.calls[4].init?.body))).toEqual(
        fixture.expectedBody,
      );
      expect(runtime.calls[1].init?.body).toBeInstanceOf(ArrayBuffer);
      expect(runtime.calls[3].init?.body).toBeInstanceOf(ArrayBuffer);
      expect(runtime.readCredential).toHaveBeenCalledWith("fal");
      expect(runtime.readCredential).toHaveBeenCalledTimes(1);
      expect(runtime.readEncodedMedia).not.toHaveBeenCalled();
      expect("submit" in model).toBe(false);
      runtime.bridge.dispose();
    },
  );

  it("classifies a Fal erase failure and skips the result request", async () => {
    vi.useFakeTimers();
    const runtime = createFixture(FIXTURES[1], {
      statusBody: { status: "FAILED", error: "fixture failure" },
    });
    const result = runtime.bridge.generate({
      legacyModelId: "fal-bria-eraser",
      payload: FIXTURES[1].payload,
      requestId: "fal-erase-failure",
    });
    const assertion = expect(result).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "provider_task_failed",
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);
    await assertion;
    expect(runtime.calls).toHaveLength(6);
    runtime.bridge.dispose();
  });

  it("aborts a Fal erase during media upload", async () => {
    vi.useFakeTimers();
    let cancelled = false;
    let observedSignal: AbortSignal | undefined;
    const calls: TransportCall[] = [];
    const runtime = createUxpRuntimeContext({
      fetcher: async (url, init) => {
        calls.push({ url, init });
        observedSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_resolve, reject) => {
          observedSignal?.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          );
        });
      },
      readGenerationCredential: async () => "fixture-fal-key",
      readEncodedMedia: async () => {
        throw new Error("data URI must be decoded by the SDK");
      },
    });
    const bridge = new SdkGenerationBridge({
      client: createPhotoshopGenerationClient(runtime),
      cancelCheckIntervalMs: 5,
    });
    const result = bridge.generate({
      legacyModelId: "fal-flux-pro-erase",
      payload: FIXTURES[0].payload,
      requestId: "fal-erase-cancel",
      isCancelled: () => cancelled,
    });
    const assertion = expect(result).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "cancelled",
    );
    await vi.advanceTimersByTimeAsync(0);
    cancelled = true;
    await vi.advanceTimersByTimeAsync(5);
    await assertion;
    expect(calls.map((call) => call.url)).toEqual([INITIATE_URL]);
    expect(observedSignal?.aborted).toBe(true);
    bridge.dispose();
  });

  it.each(FIXTURES)(
    "$legacyModelId preserves a minimal checkpoint on onPending and resumes via continuePolling with 0 uploads, 0 POSTs, and 2 GETs (3.3)",
    async (fixture) => {
      vi.useFakeTimers();
      const firstRuntime = createFixture(fixture);
      const checkpoints: GenerationCheckpoint[] = [];
      const initial = firstRuntime.bridge.generate({
        legacyModelId: fixture.legacyModelId,
        payload: fixture.payload,
        requestId: `${fixture.legacyModelId}-pending`,
        onPending: async (cp) => {
          checkpoints.push(cp);
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(initial).resolves.toEqual([fixture.resultUrl]);
      expect(checkpoints).toHaveLength(1);
      expect(checkpoints[0].sdkModelId).toBe(
        getSdkGenerationBinding(fixture.legacyModelId)!.sdkModelId,
      );
      expect(checkpoints[0].taskId).toBe(
        `https://queue.fal.run/${fixture.endpoint}/requests/task/status`,
      );
      expect(JSON.stringify(checkpoints[0].params)).not.toContain("data:image");
      firstRuntime.bridge.dispose();

      // Resume in a fresh runtime using only the persisted checkpoint: 0 uploads, 0 POSTs, 2 GETs.
      const resumedRuntime = createFixture(fixture);
      const resumed = resumedRuntime.bridge.generate({
        legacyModelId: fixture.legacyModelId,
        payload: {},
        requestId: `${fixture.legacyModelId}-resume`,
        resume: checkpoints[0],
        resumeTrigger: "manual",
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2_500);
      await expect(resumed).resolves.toEqual([fixture.resultUrl]);
      expect(resumedRuntime.calls).toHaveLength(2);
      expect(
        resumedRuntime.calls.every(
          (call) => (call.init?.method ?? "GET") === "GET",
        ),
      ).toBe(true);
      resumedRuntime.bridge.dispose();
    },
  );
});
