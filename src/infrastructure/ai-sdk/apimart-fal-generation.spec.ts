import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shared/utils/image", () => ({
  prepareOpaqueJpegBase64Image: vi.fn(
    async () => "data:image/jpeg;base64,/9j/",
  ),
}));

import type { GenerateOptions } from "../../core/types";
import {
  apimartGptImage2,
  apimartGrokImagine20,
  apimartMidjourney,
  apimartNanoBanana2,
  apimartNanoBanana2Lite,
  apimartNanoBananaPro,
  apimartQwenImage30,
  apimartSeedream50Lite,
  apimartSeedream50Pro,
  apimartZImageTurbo,
} from "../../models/apimart/catalog";
import { createPhotoshopGenerationClient } from "./application-profile";
import {
  FAL_FIXTURES,
  type GenerationFixture,
} from "./fal-generation-fixtures";
import { SdkGenerationBridge } from "./generation-client";
import {
  createScopedCredentialReader,
  createUxpRuntimeContext,
  type UxpFetch,
} from "./runtime";

const PNG_DATA_URI = "data:image/png;base64,iVBORw0KGgo=";
const AP_UPLOAD_URL =
  "https://api.apimart.ai/v1/uploads/images?retention_days=3";
const FAL_INITIATE_URL =
  "https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3";

const BASE_OPTIONS: GenerateOptions = {
  prompt: "fixture prompt",
  width: 1600,
  height: 900,
  isEditMode: false,
  referenceImages: [],
  selectionImage: null,
  resolution: "2K",
  quality: "medium",
  quantity: 1,
  quantityPrefix: "",
  watermark: false,
};

interface TransportCall {
  url: string;
  init?: RequestInit;
}

const APIMART_FIXTURES: readonly GenerationFixture[] = [
  {
    legacyModelId: "apimart-seedream-5-0-pro",
    model: apimartSeedream50Pro,
    textRoute: "/v1/images/generations",
    mediaOptions: { isEditMode: true },
    textBody: {
      model: "seedream-5-0-pro",
      prompt: "fixture prompt",
      size: "16:9",
      resolution: "2K",
      background: "opaque",
      nsfw_check: false,
    },
    mediaBody: {
      model: "seedream-5-0-pro",
      prompt: "fixture prompt",
      size: "16:9",
      resolution: "2K",
      background: "opaque",
      nsfw_check: false,
      image_urls: ["https://upload.fixture/input.png"],
    },
  },
  {
    legacyModelId: "apimart-seedream-5-0-lite",
    model: apimartSeedream50Lite,
    textRoute: "/v1/images/generations",
    mediaOptions: { isEditMode: true },
    textBody: {
      model: "seedream-5-0-lite",
      prompt: "fixture prompt",
      size: "16:9",
      resolution: "2K",
      n: 1,
      sequential_image_generation: "disabled",
      nsfw_check: false,
    },
    mediaBody: {
      model: "seedream-5-0-lite",
      prompt: "fixture prompt",
      size: "16:9",
      resolution: "2K",
      n: 1,
      sequential_image_generation: "disabled",
      nsfw_check: false,
      image_urls: ["https://upload.fixture/input.png"],
    },
  },
  {
    legacyModelId: "apimart-qwen-image-3-0",
    model: apimartQwenImage30,
    textRoute: "/v1/images/generations",
    mediaOptions: { isEditMode: true },
    textBody: {
      model: "qwen-image-3.0",
      prompt: "fixture prompt",
      size: "16:9",
      resolution: "2K",
      n: 1,
      prompt_extend: false,
      nsfw_check: false,
    },
    mediaBody: {
      model: "qwen-image-3.0",
      prompt: "fixture prompt",
      size: "16:9",
      resolution: "2K",
      n: 1,
      prompt_extend: false,
      nsfw_check: false,
      image_urls: ["https://upload.fixture/input.png"],
    },
  },
  {
    legacyModelId: "apimart-z-image-turbo",
    model: apimartZImageTurbo,
    textRoute: "/v1/images/generations",
    textBody: {
      model: "z-image-turbo",
      prompt: "fixture prompt",
      size: "16:9",
      resolution: "2K",
      prompt_extend: false,
      nsfw_check: false,
    },
  },
  {
    legacyModelId: "apimart-gpt-image-2",
    model: apimartGptImage2,
    textRoute: "/v1/images/generations",
    textBody: {
      model: "gpt-image-2",
      prompt: "fixture prompt",
      n: 1,
      size: "16:9",
      resolution: "2k",
      nsfw_check: false,
    },
    mediaOptions: { channel: "official", isEditMode: true },
    mediaBody: {
      model: "gpt-image-2-official",
      prompt: "fixture prompt",
      n: 1,
      size: "16:9",
      resolution: "2k",
      quality: "medium",
      background: "auto",
      nsfw_check: false,
      image_urls: ["https://upload.fixture/input.png"],
    },
  },
  {
    legacyModelId: "apimart-nano-banana-2",
    model: apimartNanoBanana2,
    textRoute: "/v1/images/generations",
    textBody: {
      model: "gemini-3.1-flash-image-preview",
      prompt: "fixture prompt",
      size: "16:9",
      resolution: "2K",
      google_search: false,
      google_image_search: false,
      nsfw_check: false,
    },
    mediaOptions: { channel: "official", isEditMode: true },
    mediaBody: {
      model: "gemini-3.1-flash-image-preview-official",
      prompt: "fixture prompt",
      size: "16:9",
      resolution: "2K",
      google_search: false,
      google_image_search: false,
      nsfw_check: false,
      image_urls: ["https://upload.fixture/input.png"],
    },
  },
  {
    legacyModelId: "apimart-nano-banana-2-lite",
    model: apimartNanoBanana2Lite,
    textRoute: "/v1/images/generations",
    textBody: {
      model: "gemini-3.1-flash-lite-image-ext",
      prompt: "fixture prompt",
      size: "16:9",
      n: 1,
      nsfw_check: false,
    },
    mediaOptions: { channel: "official", isEditMode: true },
    mediaBody: {
      model: "gemini-3.1-flash-lite-image",
      prompt: "fixture prompt",
      size: "16:9",
      n: 1,
      nsfw_check: false,
      image_urls: ["https://upload.fixture/input.png"],
    },
  },
  {
    legacyModelId: "apimart-nano-banana-pro",
    model: apimartNanoBananaPro,
    textRoute: "/v1/images/generations",
    textBody: {
      model: "gemini-3-pro-image-preview",
      prompt: "fixture prompt",
      size: "16:9",
      resolution: "2K",
      nsfw_check: false,
    },
    mediaOptions: { channel: "official", isEditMode: true },
    mediaBody: {
      model: "gemini-3-pro-image-preview-official",
      prompt: "fixture prompt",
      size: "16:9",
      resolution: "2K",
      nsfw_check: false,
      image_urls: ["https://upload.fixture/input.png"],
    },
  },
  {
    legacyModelId: "apimart-midjourney",
    model: apimartMidjourney,
    textRoute: "/v1/midjourney/generations",
    mediaRoute: "/v1/midjourney/generations/edits",
    mediaOptions: { isEditMode: true },
    textBody: {
      prompt: "fixture prompt",
      speed: "relax",
      quality: "1",
      stylize: 100,
      chaos: 0,
      weird: 0,
      nsfw_check: false,
      size: "16:9",
      version: "8.2",
      hd: true,
    },
    mediaBody: {
      prompt: "fixture prompt",
      speed: "relax",
      quality: "1",
      stylize: 100,
      chaos: 0,
      weird: 0,
      nsfw_check: false,
      size: "16:9",
      version: "8.2",
      image_urls: ["https://upload.fixture/input.png"],
      iw: 1,
      hd: true,
    },
  },
  {
    legacyModelId: "apimart-grok-imagine-2-0",
    model: apimartGrokImagine20,
    textRoute: "/v1/images/generations",
    textBody: {
      model: "grok-imagine-2.0-ext",
      prompt: "fixture prompt",
      n: 1,
      size: "16:9",
      nsfw_check: false,
    },
    mediaOptions: { channel: "official", isEditMode: true },
    mediaBody: {
      model: "grok-imagine-image-2.0",
      prompt: "fixture prompt",
      n: 1,
      aspect_ratio: "16:9",
      resolution: "2k",
      nsfw_check: false,
      image_urls: ["https://upload.fixture/input.png"],
    },
  },
];

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function createBridge(fetcher: UxpFetch) {
  const readCredential = vi.fn(async () => "fixture-key");
  const credentials = createScopedCredentialReader(readCredential);
  const readEncodedMedia = vi.fn(async () => {
    throw new Error("data URI must be decoded inside the SDK");
  });
  const runtime = createUxpRuntimeContext({
    fetcher,
    readGenerationCredential: credentials.read,
    readEncodedMedia,
  });
  return {
    bridge: new SdkGenerationBridge({
      client: createPhotoshopGenerationClient(runtime),
      onIdle: credentials.clear,
    }),
    readCredential,
    readEncodedMedia,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("APIMart SDK request builders", () => {
  it.each(APIMART_FIXTURES)(
    "$legacyModelId builds its text endpoint and body without legacy execution",
    async (fixture) => {
      const calls: TransportCall[] = [];
      const runtime = createBridge(async (url, init) => {
        calls.push({ url, init });
        return jsonResponse({
          data: { images: [{ url: "https://result.fixture/out.png" }] },
        });
      });
      await runtime.bridge.generate({
        legacyModelId: fixture.legacyModelId,
        payload: fixture.model.createPayload(BASE_OPTIONS),
        requestId: `${fixture.legacyModelId}-text`,
      });

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe(`https://api.apimart.ai${fixture.textRoute}`);
      expect(JSON.parse(String(calls[0].init?.body))).toEqual(fixture.textBody);
      expect("generate" in fixture.model).toBe(false);
      expect(runtime.readCredential).toHaveBeenCalledTimes(1);
      runtime.bridge.dispose();
    },
  );

  it.each(APIMART_FIXTURES.filter((fixture) => fixture.mediaBody))(
    "$legacyModelId uploads media and uses its image branch",
    async (fixture) => {
      const calls: TransportCall[] = [];
      const runtime = createBridge(async (url, init) => {
        calls.push({ url, init });
        if (url === AP_UPLOAD_URL) {
          return jsonResponse({ url: "https://upload.fixture/input.png" });
        }
        return jsonResponse({
          data: { images: [{ url: "https://result.fixture/out.png" }] },
        });
      });
      await runtime.bridge.generate({
        legacyModelId: fixture.legacyModelId,
        payload: fixture.model.createPayload({
          ...BASE_OPTIONS,
          ...fixture.mediaOptions,
          selectionImage: PNG_DATA_URI,
        }),
        requestId: `${fixture.legacyModelId}-media`,
      });

      expect(calls.map((call) => call.url)).toEqual([
        AP_UPLOAD_URL,
        `https://api.apimart.ai${fixture.mediaRoute ?? fixture.textRoute}`,
      ]);
      expect(calls[0].init?.body).toBeInstanceOf(FormData);
      expect(JSON.parse(String(calls[1].init?.body))).toEqual(
        fixture.mediaBody,
      );
      expect(runtime.readEncodedMedia).not.toHaveBeenCalled();
      expect(runtime.readCredential).toHaveBeenCalledTimes(1);
      runtime.bridge.dispose();
    },
  );

  it("forwards Midjourney controls and keeps Generate references on Imagine", async () => {
    const calls: TransportCall[] = [];
    const runtime = createBridge(async (url, init) => {
      calls.push({ url, init });
      if (url === AP_UPLOAD_URL) {
        return jsonResponse({ url: "https://upload.fixture/input.png" });
      }
      return jsonResponse({
        data: { images: [{ url: "https://result.fixture/out.png" }] },
      });
    });

    await runtime.bridge.generate({
      legacyModelId: "apimart-midjourney",
      payload: apimartMidjourney.createPayload({
        ...BASE_OPTIONS,
        referenceImages: [PNG_DATA_URI],
        midjourneyVersion: "niji7",
        midjourneySpeed: "fast",
        midjourneyQuality: "2",
        midjourneyStylize: 350,
        midjourneyChaos: 12,
        midjourneyWeird: 500,
        midjourneyImageWeight: 1.8,
        midjourneyRaw: true,
        midjourneyTile: true,
        midjourneyRepeat: 3,
      }),
      requestId: "apimart-midjourney-controls",
    });

    expect(calls.map((call) => call.url)).toEqual([
      AP_UPLOAD_URL,
      "https://api.apimart.ai/v1/midjourney/generations",
    ]);
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({
      prompt: "fixture prompt",
      speed: "fast",
      quality: "2",
      stylize: 350,
      chaos: 12,
      weird: 500,
      nsfw_check: false,
      size: "16:9",
      version: "7",
      niji: true,
      image_urls: ["https://upload.fixture/input.png"],
      iw: 1.8,
      tile: true,
      raw: true,
      repeat: 3,
    });
    runtime.bridge.dispose();
  });
});

describe("Fal SDK request builders", () => {
  it.each(FAL_FIXTURES)(
    "$legacyModelId builds text and uploaded-media queue branches",
    async (fixture) => {
      vi.useFakeTimers();
      const calls: TransportCall[] = [];
      let uploadCount = 0;
      const statusUrl = `https://queue.fal.run/${fixture.textRoute}/requests/task/status`;
      const responseUrl = `https://queue.fal.run/${fixture.textRoute}/requests/task`;
      const runtime = createBridge(async (url, init) => {
        calls.push({ url, init });
        if (url === FAL_INITIATE_URL) {
          uploadCount += 1;
          return jsonResponse({
            upload_url: `https://put.fixture/${uploadCount}`,
            file_url: `https://files.fixture/${uploadCount}.png`,
          });
        }
        if (url.startsWith("https://put.fixture/")) return new Response(null);
        if (url.startsWith("https://queue.fal.run/") && init?.method === "POST") {
          return jsonResponse({
            request_id: "task",
            status_url: statusUrl,
            response_url: responseUrl,
          });
        }
        if (url === statusUrl) {
          return jsonResponse({
            status: "COMPLETED",
            response_url: responseUrl,
          });
        }
        if (url === responseUrl) {
          return jsonResponse({
            image: { url: "https://result.fixture/out.png" },
          });
        }
        throw new Error(`Unexpected fixture URL: ${url}`);
      });

      const text = runtime.bridge.generate({
        legacyModelId: fixture.legacyModelId,
        payload: fixture.model.createPayload(BASE_OPTIONS),
        requestId: `${fixture.legacyModelId}-text`,
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(3_000);
      await text;
      expect(calls[0].url).toBe(`https://queue.fal.run/${fixture.textRoute}`);
      expect(JSON.parse(String(calls[0].init?.body))).toEqual(fixture.textBody);

      calls.length = 0;
      const media = runtime.bridge.generate({
        legacyModelId: fixture.legacyModelId,
        payload: fixture.model.createPayload({
          ...BASE_OPTIONS,
          isEditMode: true,
          selectionImage: PNG_DATA_URI,
        }),
        requestId: `${fixture.legacyModelId}-media`,
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(3_000);
      await media;
      expect(calls.map((call) => call.url)).toEqual([
        FAL_INITIATE_URL,
        "https://put.fixture/1",
        `https://queue.fal.run/${fixture.mediaRoute}`,
        statusUrl,
        responseUrl,
      ]);
      expect(JSON.parse(String(calls[2].init?.body))).toEqual(
        fixture.mediaBody ?? {
          ...fixture.textBody,
          image_urls: ["https://files.fixture/1.png"],
        },
      );
      expect(runtime.readCredential).toHaveBeenCalledTimes(2);
      expect("generate" in fixture.model).toBe(false);
      runtime.bridge.dispose();
    },
  );

  it("covers APIMart async submit -> poll, multi-image order, selection+reference order, and failure classification", async () => {
    vi.useFakeTimers();
    let uploadIndex = 0;
    const calls: TransportCall[] = [];
    const runtime = createBridge(async (url, init) => {
      calls.push({ url, init });
      if (url === AP_UPLOAD_URL) {
        uploadIndex += 1;
        return jsonResponse({
          url: `https://upload.fixture/ap-${uploadIndex}.png`,
        });
      }
      if ((init?.method ?? "GET") === "POST") {
        const body = JSON.parse(String(init?.body));
        if (body.prompt === "fail-me") {
          return jsonResponse({ data: [{ task_id: "ap-fail-1" }] });
        }
        return jsonResponse({ data: [{ task_id: "ap-async-1" }] });
      }
      if (url.includes("ap-fail-1")) {
        return jsonResponse({
          data: { status: "failed", error: { message: "provider rejected" } },
        });
      }
      return jsonResponse({
        data: {
          status: "completed",
          result: {
            images: [
              {
                url: [
                  "https://result.fixture/ap-first.png",
                  "https://result.fixture/ap-second.png",
                ],
              },
            ],
          },
        },
      });
    });

    const pending = runtime.bridge.generate({
      legacyModelId: "apimart-seedream-5-0-pro",
      payload: apimartSeedream50Pro.createPayload({
        ...BASE_OPTIONS,
        isEditMode: true,
        selectionImage: PNG_DATA_URI,
        referenceImages: [PNG_DATA_URI],
      }),
      requestId: "ap-async-edit",
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_500);
    await expect(pending).resolves.toEqual([
      "https://result.fixture/ap-first.png",
      "https://result.fixture/ap-second.png",
    ]);

    const postBody = JSON.parse(String(calls[2].init?.body));
    expect(postBody.image_urls).toEqual([
      "https://upload.fixture/ap-1.png",
      "https://upload.fixture/ap-2.png",
    ]);
    expect(String(calls[2].init?.body)).not.toContain("_imagesToUpload");
    expect(calls[3].url).toContain("/v1/tasks/ap-async-1");

    const failed = runtime.bridge.generate({
      legacyModelId: "apimart-seedream-5-0-pro",
      payload: apimartSeedream50Pro.createPayload({
        ...BASE_OPTIONS,
        prompt: "fail-me",
      }),
      requestId: "ap-async-fail",
    });
    const assertion = expect(failed).rejects.toMatchObject({
      code: "provider_task_failed",
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_500);
    await assertion;
    runtime.bridge.dispose();
  });

  it("covers Fal selection+reference order, multi-image order, and helper non-leakage", async () => {
    vi.useFakeTimers();
    let uploadIndex = 0;
    const calls: TransportCall[] = [];
    const statusUrl =
      "https://queue.fal.run/fal-ai/bytedance/seedream/v5/pro/edit/requests/fal-1/status";
    const responseUrl =
      "https://queue.fal.run/fal-ai/bytedance/seedream/v5/pro/edit/requests/fal-1";
    const runtime = createBridge(async (url, init) => {
      calls.push({ url, init });
      if (url === FAL_INITIATE_URL) {
        uploadIndex += 1;
        return jsonResponse({
          upload_url: `https://put.fixture/${uploadIndex}`,
          file_url: `https://files.fixture/${uploadIndex}.png`,
        });
      }
      if (url.startsWith("https://put.fixture/")) return new Response(null);
      if ((init?.method ?? "GET") === "POST") {
        return jsonResponse({
          request_id: "fal-1",
          status_url: statusUrl,
          response_url: responseUrl,
        });
      }
      if (url === statusUrl) {
        return jsonResponse({ status: "COMPLETED", response_url: responseUrl });
      }
      if (url === responseUrl) {
        return jsonResponse({
          images: [
            { url: "https://result.fixture/fal-1.png" },
            { url: "https://result.fixture/fal-2.png" },
          ],
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const fixture = FAL_FIXTURES.find(
      (f) => f.legacyModelId === "fal-seedream-5-0-pro",
    )!;
    const pending = runtime.bridge.generate({
      legacyModelId: fixture.legacyModelId,
      payload: fixture.model.createPayload({
        ...BASE_OPTIONS,
        isEditMode: true,
        selectionImage: PNG_DATA_URI,
        referenceImages: [PNG_DATA_URI],
      }),
      requestId: "fal-edit-order",
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_500);
    await expect(pending).resolves.toEqual([
      "https://result.fixture/fal-1.png",
      "https://result.fixture/fal-2.png",
    ]);
    const queuePost = calls.find(
      (c) => c.url.includes("queue.fal.run") && c.init?.method === "POST",
    );
    const sentBody = JSON.parse(String(queuePost?.init?.body));
    expect(sentBody.image_urls).toEqual([
      "https://files.fixture/1.png",
      "https://files.fixture/2.png",
    ]);
    expect(String(queuePost?.init?.body)).not.toContain("_imagesToUpload");
    runtime.bridge.dispose();
  });

  it("rejects Fal queue status_url without an app prefix or outside queue.fal.run", async () => {
    const fixture = FAL_FIXTURES[0]!;
    for (const badStatusUrl of [
      "https://queue.fal.run/requests/task/status",
      "https://evil.example/fal-ai/app/requests/task/status",
    ]) {
      const runtime = createBridge(async (_url, init) => {
        if ((init?.method ?? "GET") === "POST") {
          return jsonResponse({
            request_id: "task",
            status_url: badStatusUrl,
          });
        }
        throw new Error("poll must not be called for invalid status_url");
      });
      try {
        await expect(
          runtime.bridge.generate({
            legacyModelId: fixture.legacyModelId,
            payload: fixture.model.createPayload(BASE_OPTIONS),
            requestId: "fal-invalid-status-url",
          }),
        ).rejects.toMatchObject({ code: "invalid_endpoint" });
      } finally {
        runtime.bridge.dispose();
      }
    }
  });
});
