import { afterEach, describe, expect, it, vi } from "vitest";
import { createPhotoshopGenerationClient } from "./application-profile";
import { SdkGenerationBridge } from "./generation-client";
import { createUxpRuntimeContext, type UxpFetch } from "./runtime";

const png = "data:image/png;base64,iVBORw0KGgo=";
const imageUrl = "https://files.fixture/image.png";
const fixtures = [
  {
    id: "fal-ai-seedvr2-image-upscale",
    endpoint: "fal-ai/seedvr/upscale/image",
    params: { falSeedvr2UpscaleFactor: 4 },
    body: {
      image_url: imageUrl,
      upscale_mode: "factor",
      upscale_factor: 4,
      noise_scale: 0.1,
    },
  },
  {
    id: "fal-ai-topaz-image-upscale",
    endpoint: "topaz/upscale/image/precision",
    params: {},
    body: {
      image_url: imageUrl,
      upscale_factor: 2,
      crop_to_fill: false,
      model: "High Fidelity V3",
      face_enhancement: false,
    },
  },
  {
    id: "fal-ai-topaz-transparent-upscale",
    endpoint: "topaz/upscale/image/transparent",
    params: {},
    body: { image_url: imageUrl },
  },
  {
    id: "fal-ai-bria-creative-upscale",
    endpoint: "bria/upscale/creative",
    params: {},
    body: { image_url: imageUrl, preserve_alpha: true },
  },
  {
    id: "fal-ai-ideogram-upscale",
    endpoint: "fal-ai/ideogram/upscale",
    params: { falIdeogramUpscaleDetail: 70 },
    body: { image_url: imageUrl, resemblance: 50, detail: 70 },
  },
  {
    id: "fal-ai-topaz-image-upscale",
    endpoint: "topaz/upscale/image/creative",
    params: {
      falTopazUpscaleMode: "creative",
      falTopazCreativeModel: "Bloom 2",
      falTopazCreativeStrength: 7,
    },
    body: {
      image_url: imageUrl,
      upscale_factor: 2,
      crop_to_fill: false,
      model: "Bloom 2",
      creativity: 7,
      color_preservation: true,
    },
  },
  {
    id: "fal-ai-topaz-image-upscale",
    endpoint: "topaz/upscale/image/generative",
    params: {
      falTopazUpscaleMode: "generative",
      falTopazEnhancementStrength: "high",
    },
    body: {
      image_url: imageUrl,
      upscale_factor: 2,
      crop_to_fill: false,
      model: "Wonder 3.5",
      face_enhancement: false,
      enhancement_strength: "high",
    },
  },
];
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });
afterEach(() => vi.useRealTimers());

describe("upscale through the pinned SDK and UXP transport", () => {
  it.each(fixtures)(
    "$endpoint uploads PNG and sends the expected provider body",
    async (fixture) => {
      vi.useFakeTimers();
      const calls: { url: string; init?: RequestInit }[] = [];
      const base = `https://queue.fal.run/${fixture.endpoint}`;
      const responseUrl = `${base}/requests/fixture`;
      const fetcher: UxpFetch = async (url, init) => {
        calls.push({ url, init });
        if (url.startsWith("https://rest.fal.ai/storage/upload/initiate"))
          return json({
            upload_url: "https://upload.fixture/image",
            file_url: imageUrl,
          });
        if (url === "https://upload.fixture/image") return new Response(null);
        if (url === base)
          return json({
            request_id: "fixture",
            status_url: `${responseUrl}/status`,
            response_url: responseUrl,
          });
        if (url === `${responseUrl}/status`)
          return json({ status: "COMPLETED", response_url: responseUrl });
        if (url === responseUrl)
          return json({
            image: {
              url: "https://result.fixture/upscaled.png",
              width: 4000,
              height: 4000,
            },
          });
        throw new Error(`Unexpected URL ${url}`);
      };
      const bridge = new SdkGenerationBridge({
        client: createPhotoshopGenerationClient(
          createUxpRuntimeContext({
            fetcher,
            readGenerationCredential: async () => "fixture-key",
            readEncodedMedia: async () => {
              throw new Error("must use PNG data URI");
            },
          }),
        ),
      });
      try {
        const result = bridge.generate({
          legacyModelId: fixture.id,
          payload: { upscaleParams: fixture.params, _imagesToUpload: [png] },
          requestId: fixture.endpoint,
        });
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(3000);
        expect(await result).toEqual(["https://result.fixture/upscaled.png"]);
        expect(
          JSON.parse(
            String(calls.find((call) => call.url === base)?.init?.body),
          ),
        ).toEqual(fixture.body);
        expect(
          calls.find((call) => call.url === "https://upload.fixture/image")
            ?.init?.body,
        ).toBeInstanceOf(ArrayBuffer);
      } finally {
        bridge.dispose();
      }
    },
  );

  it("resumes Topaz upscale via continuePolling with full status_url and bare request_id without uploading or resubmitting", async () => {
    vi.useFakeTimers();
    const endpoint = "topaz/upscale/image/creative";
    const statusUrl = `https://queue.fal.run/${endpoint}/requests/up-1/status`;
    const responseUrl = `https://queue.fal.run/${endpoint}/requests/up-1`;
    const bareStatusUrl = "https://queue.fal.run/topaz/upscale/requests/up-1/status";
    const bareResponseUrl = "https://queue.fal.run/topaz/upscale/requests/up-1";

    const variants: Array<{
      label: string;
      taskId: string;
      params: Record<string, string>;
      expectedStatusUrl: string;
      expectedResponseUrl: string;
    }> = [
      {
        label: "status-url",
        taskId: statusUrl,
        params: {},
        expectedStatusUrl: statusUrl,
        expectedResponseUrl: responseUrl,
      },
      {
        label: "bare-id",
        taskId: "up-1",
        params: { falTopazUpscaleMode: "creative" },
        expectedStatusUrl: bareStatusUrl,
        expectedResponseUrl: bareResponseUrl,
      },
    ];

    for (const variant of variants) {
      const calls: { url: string; init?: RequestInit }[] = [];
      const bridge = new SdkGenerationBridge({
        client: createPhotoshopGenerationClient(
          createUxpRuntimeContext({
            fetcher: async (url, init) => {
              calls.push({ url, init });
              if (url === variant.expectedStatusUrl) {
                return json({
                  status: "COMPLETED",
                  response_url: variant.expectedResponseUrl,
                });
              }
              if (url === variant.expectedResponseUrl) {
                return json({
                  image: { url: "https://result.fixture/upscaled-resume.png" },
                });
              }
              throw new Error(`Unexpected URL ${url}`);
            },
            readGenerationCredential: async () => "fixture-key",
            readEncodedMedia: async () => {
              throw new Error("resume must not read media");
            },
          }),
        ),
      });
      try {
        const pending = bridge.generate({
          legacyModelId: "fal-ai-topaz-image-upscale",
          payload: {},
          requestId: `upscale-resume-${variant.label}`,
          resume: {
            sdkModelId: "fal-ai-topaz-image-upscale",
            taskId: variant.taskId,
            params: variant.params,
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(3_500);
        await expect(pending).resolves.toEqual([
          "https://result.fixture/upscaled-resume.png",
        ]);
        expect(calls).toHaveLength(2);
        expect(
          calls.every((call) => (call.init?.method ?? "GET") === "GET"),
        ).toBe(true);
      } finally {
        bridge.dispose();
      }
    }
  });
});
