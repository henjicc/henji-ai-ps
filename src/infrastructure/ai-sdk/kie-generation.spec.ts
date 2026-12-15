import { describe, expect, it, vi } from "vitest";

import type { GenerateOptions, GenPayload } from "../../core/types";
import { MODELS } from "../../models";
import { createPhotoshopGenerationClient } from "./application-profile";
import { SdkGenerationBridge } from "./generation-client";
import { listSdkGenerationBindings } from "./generation-registry";
import { createUxpRuntimeContext, type UxpFetch } from "./runtime";

const PNG_DATA_URI = "data:image/png;base64,iVBORw0KGgo=";
const JPEG_DATA_URI = "data:image/jpeg;base64,/9j/";
const CREATE_URL = "https://api.kie.ai/api/v1/jobs/createTask";
const UPLOAD_URL = "https://kieai.redpandaai.co/api/file-stream-upload";

interface TransportCall {
  url: string;
  init?: RequestInit;
}

interface ModelFixture {
  legacyModelId: string;
  sdkModelId: string;
  textBody: Record<string, unknown>;
  imageModel?: string;
  imageField?: "input_urls" | "image_urls" | "image_input";
}

const FIXTURES: readonly ModelFixture[] = [
  {
    legacyModelId: "kie-gpt-image-2-5",
    sdkModelId: "kie-gpt-image-2.5",
    textBody: {
      model: "gpt-image-2-5-flare-text-to-image",
      input: {
        prompt: "fixture prompt",
        aspect_ratio: "16:9",
        resolution: "2K",
        background: "auto",
      },
    },
    imageModel: "gpt-image-2-5-flare-image-to-image",
    imageField: "input_urls",
  },
  {
    legacyModelId: "kie-z-image-turbo",
    sdkModelId: "kie-z-image",
    textBody: {
      model: "z-image",
      input: { prompt: "fixture prompt", aspect_ratio: "16:9" },
    },
  },
  {
    legacyModelId: "kie-gpt-image-2",
    sdkModelId: "kie-gpt-image-2",
    textBody: {
      model: "gpt-image-2-text-to-image",
      input: {
        prompt: "fixture prompt",
        aspect_ratio: "16:9",
        resolution: "2K",
      },
    },
    imageModel: "gpt-image-2-image-to-image",
    imageField: "input_urls",
  },
  {
    legacyModelId: "kie-grok-imagine-2-0",
    sdkModelId: "kie-grok-imagine-2.0",
    textBody: {
      model: "grok-imagine-image-2-0/text-to-image",
      input: { prompt: "fixture prompt", aspect_ratio: "16:9" },
    },
    imageModel: "grok-imagine-image-2-0/image-edit",
    imageField: "image_urls",
  },
  {
    legacyModelId: "kie-nano-banana-2-lite",
    sdkModelId: "kie-nano-banana-2-lite",
    textBody: {
      model: "nano-banana-2-lite",
      input: { prompt: "fixture prompt", aspect_ratio: "16:9" },
    },
    imageModel: "nano-banana-2-lite",
    imageField: "image_urls",
  },
  {
    legacyModelId: "kie-nano-banana-2",
    sdkModelId: "kie-nano-banana-2",
    textBody: {
      model: "nano-banana-2",
      input: {
        prompt: "fixture prompt",
        aspect_ratio: "16:9",
        resolution: "2K",
      },
    },
    imageModel: "nano-banana-2",
    imageField: "image_input",
  },
  {
    legacyModelId: "kie-nano-banana-pro",
    sdkModelId: "kie-nano-banana-pro",
    textBody: {
      model: "nano-banana-pro",
      input: {
        prompt: "fixture prompt",
        aspect_ratio: "16:9",
        resolution: "2K",
      },
    },
    imageModel: "nano-banana-pro",
    imageField: "image_input",
  },
  {
    legacyModelId: "kie-qwen-image-3-0",
    sdkModelId: "kie-qwen-image-3.0",
    textBody: {
      model: "qwen3/text-to-image",
      input: {
        prompt: "fixture prompt",
        image_size: "16:9",
        resolution: "2K",
        prompt_extend: true,
      },
    },
    imageModel: "qwen3/image-to-image",
    imageField: "image_urls",
  },
  {
    legacyModelId: "kie-seedream-5-0-lite",
    sdkModelId: "kie-seedream-5.0-lite",
    textBody: {
      model: "seedream/5-lite-text-to-image",
      input: {
        prompt: "fixture prompt",
        aspect_ratio: "16:9",
        quality: "basic",
      },
    },
    imageModel: "seedream/5-lite-image-to-image",
    imageField: "image_urls",
  },
  {
    legacyModelId: "kie-seedream-5-0-pro",
    sdkModelId: "kie-seedream-5.0-pro",
    textBody: {
      model: "seedream/5-pro-text-to-image",
      input: {
        prompt: "fixture prompt",
        aspect_ratio: "16:9",
        quality: "high",
      },
    },
    imageModel: "seedream/5-pro-image-to-image",
    imageField: "image_urls",
  },
];

const BASE_OPTIONS: GenerateOptions = {
  prompt: "fixture prompt",
  width: 1600,
  height: 900,
  referenceImages: [],
  selectionImage: null,
  isEditMode: false,
  resolution: "2K",
  quality: "high",
  quantity: 1,
  quantityPrefix: "",
  watermark: false,
};

function modelFor(id: string) {
  const model = MODELS.find((candidate) => candidate.id === id);
  if (!model) throw new Error(`Missing model fixture: ${id}`);
  return model;
}

function createFixture() {
  const calls: TransportCall[] = [];
  let uploadCount = 0;
  const fetcher: UxpFetch = async (url, init) => {
    calls.push({ url, init });
    if (url === UPLOAD_URL) {
      uploadCount += 1;
      return new Response(
        JSON.stringify({
          data: { fileUrl: `https://upload.fixture/${uploadCount}.png` },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === CREATE_URL) {
      return new Response(
        JSON.stringify({
          code: 200,
          data: {
            state: "success",
            resultJson: JSON.stringify({
              resultUrls: ["https://result.fixture/output.png"],
            }),
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected fixture URL: ${url}`);
  };
  const readCredential = vi.fn(async () => "fixture-kie-key");
  const readEncodedMedia = vi.fn(async () => {
    throw new Error("data URI media must be decoded inside the SDK");
  });
  const runtime = createUxpRuntimeContext({
    fetcher,
    readGenerationCredential: readCredential,
    readEncodedMedia,
  });
  const bridge = new SdkGenerationBridge({
    client: createPhotoshopGenerationClient(runtime),
  });
  return { bridge, calls, readCredential, readEncodedMedia };
}

function requestFor(
  fixture: ModelFixture,
  options: GenerateOptions,
  suffix: string,
) {
  const payload: GenPayload = modelFor(fixture.legacyModelId).createPayload(
    options,
  );
  return {
    legacyModelId: fixture.legacyModelId,
    payload,
    requestId: `${fixture.legacyModelId}-${suffix}`,
  };
}

describe("KIE SDK catalog request builders", () => {
  it("keeps the exact 19-model KIE registry including SDK 0.24.0 additions", () => {
    expect(
      listSdkGenerationBindings()
        .filter((binding) => binding.legacyModelId.startsWith("kie-"))
        .map(({ legacyModelId, sdkModelId }) => ({
          legacyModelId,
          sdkModelId,
        })),
    ).toEqual([
      ...FIXTURES.map(({ legacyModelId, sdkModelId }) => ({
        legacyModelId,
        sdkModelId,
      })),
      { legacyModelId: "kie-gpt-image-2-6", sdkModelId: "kie-gpt-image-2.6" },
      { legacyModelId: "kie-nano-banana-2-1", sdkModelId: "kie-nano-banana-2.1" },
      { legacyModelId: "kie-nano-banana-3", sdkModelId: "kie-nano-banana-3" },
      { legacyModelId: "kie-seedream-5-5", sdkModelId: "kie-seedream-5.5" },
      {
        legacyModelId: "kie-seedream-5-0-flash",
        sdkModelId: "kie-seedream-5.0-flash",
      },
      { legacyModelId: "kie-qwen-image-2-1", sdkModelId: "kie-qwen-image-2.1" },
      { legacyModelId: "kie-kling-image-4-0", sdkModelId: "kie-kling-image-4.0" },
      {
        legacyModelId: "kie-minimax-h3-image",
        sdkModelId: "kie-minimax-h3-image",
      },
      { legacyModelId: "kie-flux-3-klein", sdkModelId: "kie-flux-3-klein" },
    ]);
    for (const retiredId of [
      "kie-gpt-image-1.5",
      "kie-seedream-4-0",
      "kie-seedream-4-5",
    ]) {
      expect(
        listSdkGenerationBindings().some(
          (binding) => binding.legacyModelId === retiredId,
        ),
      ).toBe(false);
      expect(MODELS.some((model) => model.id === retiredId)).toBe(false);
    }
  });

  it.each(FIXTURES)(
    "$legacyModelId builds the exact text generation endpoint/body",
    async (fixture) => {
      const runtime = createFixture();
      await expect(
        runtime.bridge.generate(requestFor(fixture, BASE_OPTIONS, "text")),
      ).resolves.toEqual(["https://result.fixture/output.png"]);

      expect(runtime.calls).toHaveLength(1);
      expect(runtime.calls[0].url).toBe(CREATE_URL);
      expect(JSON.parse(String(runtime.calls[0].init?.body))).toEqual(
        fixture.textBody,
      );
      expect(runtime.readCredential).toHaveBeenCalledWith("kie");
      expect(runtime.readEncodedMedia).not.toHaveBeenCalled();
      runtime.bridge.dispose();
    },
  );

  it.each(FIXTURES.filter((fixture) => fixture.imageModel))(
    "$legacyModelId uploads encoded media and builds the exact image endpoint/body",
    async (fixture) => {
      const runtime = createFixture();
      await runtime.bridge.generate(
        requestFor(
          fixture,
          {
            ...BASE_OPTIONS,
            isEditMode: true,
            selectionImage: PNG_DATA_URI,
            referenceImages: [JPEG_DATA_URI],
          },
          "image",
        ),
      );

      expect(runtime.calls.map((call) => call.url)).toEqual([
        UPLOAD_URL,
        UPLOAD_URL,
        CREATE_URL,
      ]);
      const body = JSON.parse(String(runtime.calls[2].init?.body)) as {
        model: string;
        input: Record<string, unknown>;
      };
      expect(body).toEqual({
        ...fixture.textBody,
        model: fixture.imageModel,
        input: {
          ...(fixture.textBody.input as Record<string, unknown>),
          [fixture.imageField!]: [
            "https://upload.fixture/1.png",
            "https://upload.fixture/2.png",
          ],
        },
      });
      expect(runtime.calls[0].init?.body).toBeInstanceOf(FormData);
      expect(runtime.readEncodedMedia).not.toHaveBeenCalled();
      runtime.bridge.dispose();
    },
  );

  it("preserves multi-image result order, classifies createTask errors, and never leaks helper fields", async () => {
    const calls: TransportCall[] = [];
    const makeJson = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const bridge = new SdkGenerationBridge({
      client: createPhotoshopGenerationClient(
        createUxpRuntimeContext({
          fetcher: async (url, init) => {
            calls.push({ url, init });
            const body = JSON.parse(String(init?.body));
            if (body.input?.prompt === "trigger-fail") {
              return makeJson({ code: 400, msg: "invalid request" });
            }
            return makeJson({
              code: 200,
              data: {
                state: "success",
                resultJson: JSON.stringify({
                  resultUrls: [
                    "https://result.fixture/order-1.png",
                    "https://result.fixture/order-2.png",
                  ],
                }),
              },
            });
          },
          readGenerationCredential: async () => "fixture-kie-key",
          readEncodedMedia: async () => {
            throw new Error("media reader not expected");
          },
        }),
      ),
    });
    try {
      const urls = await bridge.generate(requestFor(FIXTURES[0], BASE_OPTIONS, "multi"));
      expect(urls).toEqual([
        "https://result.fixture/order-1.png",
        "https://result.fixture/order-2.png",
      ]);
      expect(String(calls[0].init?.body)).not.toContain("_imagesToUpload");
      expect(String(calls[0].init?.body)).not.toContain("_uploadTargetField");

      await expect(
        bridge.generate(
          requestFor(FIXTURES[0], { ...BASE_OPTIONS, prompt: "trigger-fail" }, "fail"),
        ),
      ).rejects.toMatchObject({ code: "provider_task_failed" });
    } finally {
      bridge.dispose();
    }
  });
});
