import { afterEach, describe, expect, it, vi } from "vitest";

import type { GenerateOptions } from "../../core/types";
import { MODELS } from "../../models";
import {
  createPhotoshopGenerationClient,
  PHOTOSHOP_SDK_PACKS,
} from "./application-profile";
import { SdkGenerationBridge } from "./generation-client";
import { getSdkGenerationBinding } from "./generation-registry";
import { createUxpRuntimeContext, type UxpFetch } from "./runtime";

const SELECTION = "data:image/png;base64,c2VsZWN0aW9u";
const REFERENCE = "data:image/png;base64,cmVmZXJlbmNl";

const BASE_OPTIONS: GenerateOptions = {
  prompt: "fixture prompt",
  width: 1600,
  height: 900,
  isEditMode: true,
  selectionImage: SELECTION,
  referenceImages: [REFERENCE],
  resolution: "2K",
  steps: 12,
  negativePrompt: "blur",
  maxSize: 2048,
};

interface BuilderFixture {
  legacyModelId: string;
  sdkModelId: string;
  route: string;
  options?: Partial<GenerateOptions>;
  expectedBody: unknown;
}

const FIXTURES: readonly BuilderFixture[] = [
  {
    legacyModelId: "grsai-nano-banana-2",
    sdkModelId: "grsai-nano-banana-2",
    route: "/v1/api/generate",
    expectedBody: {
      model: "nano-banana-2",
      prompt: "fixture prompt",
      aspectRatio: "16:9",
      imageSize: "2K",
      images: [SELECTION, REFERENCE],
    },
  },
  {
    legacyModelId: "grsai-nano-banana-2-lite",
    sdkModelId: "grsai-nano-banana-2-lite",
    route: "/v1/api/generate",
    expectedBody: {
      model: "nano-banana-2-lite",
      prompt: "fixture prompt",
      aspectRatio: "16:9",
      images: [SELECTION, REFERENCE],
    },
  },
  {
    legacyModelId: "grsai-nano-banana-pro",
    sdkModelId: "grsai-nano-banana-pro",
    route: "/v1/api/generate",
    expectedBody: {
      model: "nano-banana-pro",
      prompt: "fixture prompt",
      aspectRatio: "16:9",
      imageSize: "2K",
      images: [SELECTION, REFERENCE],
    },
  },
  {
    legacyModelId: "grsai-gpt-image-2",
    sdkModelId: "grsai-gpt-image-2",
    route: "/v1/api/generate",
    options: { channel: "vip", resolution: "2K" },
    expectedBody: {
      model: "gpt-image-2-vip",
      prompt: "fixture prompt",
      aspectRatio: "2048x1152",
      images: [SELECTION, REFERENCE],
    },
  },
  {
    legacyModelId: "modelscope-z-image-turbo",
    sdkModelId: "Tongyi-MAI/Z-Image-Turbo",
    route: "/v1/images/generations",
    expectedBody: {
      model: "Tongyi-MAI/Z-Image-Turbo",
      prompt: "fixture prompt",
      size: "1600x900",
      steps: 12,
      negative_prompt: "blur",
    },
  },
  {
    legacyModelId: "bailian-qwen-image-3-0",
    sdkModelId: "bailian-qwen-image-3.0",
    route: "/api/v1/services/aigc/multimodal-generation/generation",
    expectedBody: {
      model: "qwen-image-3.0",
      input: {
        messages: [
          {
            role: "user",
            content: [
              { image: SELECTION },
              { image: REFERENCE },
              { text: "fixture prompt" },
            ],
          },
        ],
      },
      parameters: {
        prompt_extend: true,
        prompt_extend_mode: "direct",
        enable_thinking: false,
        n: 1,
        size: "1368*768",
        watermark: false,
      },
    },
  },
  {
    legacyModelId: "bailian-z-image-turbo",
    sdkModelId: "bailian-z-image-turbo",
    route: "/api/v1/services/aigc/multimodal-generation/generation",
    expectedBody: {
      model: "z-image-turbo",
      input: {
        messages: [
          {
            role: "user",
            content: [{ text: "fixture prompt" }],
          },
        ],
      },
      parameters: {
        size: "1368*768",
        prompt_extend: false,
        watermark: false,
      },
    },
  },
  {
    legacyModelId: "volcengine-seedream-5-0-pro",
    sdkModelId: "volcengine-seedream-5.0-pro",
    route: "/api/v3/images/generations",
    expectedBody: {
      model: "doubao-seedream-5-0-pro-260628",
      prompt: "fixture prompt",
      size: "2736x1536",
      background: "opaque",
      response_format: "url",
      watermark: false,
      image: [SELECTION, REFERENCE],
    },
  },
  {
    legacyModelId: "volcengine-seedream-5-0-lite",
    sdkModelId: "volcengine-seedream-5.0-lite",
    route: "/api/v3/images/generations",
    expectedBody: {
      model: "doubao-seedream-5-0-260128",
      prompt: "fixture prompt",
      size: "2848x1600",
      sequential_image_generation: "disabled",
      stream: false,
      response_format: "url",
      watermark: false,
      image: [SELECTION, REFERENCE],
    },
  },
];

function findSdkModel(sdkModelId: string) {
  const model = PHOTOSHOP_SDK_PACKS.flatMap((pack) => pack.models).find(
    (candidate) => candidate.meta.id === sdkModelId,
  );
  if (!model) throw new Error(`Missing SDK model fixture: ${sdkModelId}`);
  return model;
}

describe("final provider SDK request builders", () => {
  it.each(FIXTURES)(
    "$legacyModelId selects $sdkModelId and builds the official body",
    async (fixture) => {
      const model = MODELS.find(
        (candidate) => candidate.id === fixture.legacyModelId,
      );
      const binding = getSdkGenerationBinding(fixture.legacyModelId);
      expect(model).toBeDefined();
      expect(binding?.sdkModelId).toBe(fixture.sdkModelId);
      expect("generate" in model!).toBe(false);

      const payload = model!.createPayload({
        ...BASE_OPTIONS,
        ...fixture.options,
      });
      const sdkModel = findSdkModel(fixture.sdkModelId);
      expect(sdkModel.endpoints).toBe(fixture.route);
      const builder = sdkModel.request?.builder;
      if (!builder)
        throw new Error(`Missing SDK builder: ${fixture.sdkModelId}`);
      expect(builder(await binding!.toSdkParams(payload))).toEqual(
        fixture.expectedBody,
      );
    },
  );

  it("does not expose or send the unsupported ModelScope guidance field", async () => {
    const model = MODELS.find(
      (candidate) => candidate.id === "modelscope-z-image-turbo",
    );
    const binding = getSdkGenerationBinding("modelscope-z-image-turbo");
    const payload = model!.createPayload({
      ...BASE_OPTIONS,
      guidance: 9,
    } as GenerateOptions);
    const sdkModel = findSdkModel(binding!.sdkModelId);
    const builder = sdkModel.request?.builder;
    if (!builder)
      throw new Error(`Missing SDK builder: ${binding!.sdkModelId}`);
    const body = builder(await binding!.toSdkParams(payload));

    expect(model?.capabilities).not.toHaveProperty("guidance");
    expect(payload).not.toHaveProperty("guidance");
    expect(body).not.toHaveProperty("guidance");
  });

  it("uses the channel-fixed resolution for Grsai routes without a selector", async () => {
    const cases = [
      {
        legacyModelId: "grsai-nano-banana-2",
        channel: "cl-2k",
        expectedModel: "nano-banana-2-2k-cl",
        expectedResolution: "2K",
      },
      {
        legacyModelId: "grsai-nano-banana-pro",
        channel: "4k-vip",
        expectedModel: "nano-banana-pro-4k-vip",
        expectedResolution: "4K",
      },
    ];

    for (const fixture of cases) {
      const model = MODELS.find(
        (candidate) => candidate.id === fixture.legacyModelId,
      );
      const binding = getSdkGenerationBinding(fixture.legacyModelId);
      const payload = model!.createPayload({
        ...BASE_OPTIONS,
        channel: fixture.channel,
        resolution: "1K",
      });
      const sdkModel = findSdkModel(binding!.sdkModelId);
      const builder = sdkModel.request?.builder;
      if (!builder)
        throw new Error(`Missing SDK builder: ${binding!.sdkModelId}`);
      const body = builder(await binding!.toSdkParams(payload));

      expect(body).toMatchObject({
        model: fixture.expectedModel,
        imageSize: fixture.expectedResolution,
      });
    }
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function hasUnderscoreKeys(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasUnderscoreKeys);
  return Object.entries(value as Record<string, unknown>).some(
    ([key, nested]) => key.startsWith("_") || hasUnderscoreKeys(nested),
  );
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

describe("final providers end-to-end mock transport baseline (2.1)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("executes Grsai edit with selection+reference order, async polling, and failure classification", async () => {
    vi.useFakeTimers();
    const globalFetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("global network disabled"));
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher: UxpFetch = async (url, init) => {
      calls.push({ url, init });
      if ((init?.method ?? "GET") === "POST") {
        return jsonResponse({ id: "grsai-job-1", status: "running" });
      }
      return jsonResponse({
        id: "grsai-job-1",
        status: "succeeded",
        results: [
          { url: "https://result.fixture/grsai-a.png" },
          { url: "https://result.fixture/grsai-b.png" },
        ],
      });
    };
    const bridge = new SdkGenerationBridge({
      client: createPhotoshopGenerationClient(
        createUxpRuntimeContext({
          fetcher,
          readGenerationCredential: async (pid) =>
            pid === "grsai" ? "fixture-grsai-key" : null,
          readEncodedMedia: async () => {
            throw new Error("media reader not expected");
          },
        }),
      ),
    });
    try {
      const model = MODELS.find((m) => m.id === "grsai-nano-banana-2")!;
      const payload = model.createPayload(BASE_OPTIONS);
      const pending = bridge.generate({
        legacyModelId: model.id,
        payload,
        requestId: "grsai-e2e-1",
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(3_500);
      await expect(pending).resolves.toEqual([
        "https://result.fixture/grsai-a.png",
        "https://result.fixture/grsai-b.png",
      ]);

      expect(calls).toHaveLength(2);
      const sentBody = JSON.parse(String(calls[0].init?.body));
      expect(sentBody.images).toEqual([SELECTION, REFERENCE]);
      expect(sentBody.replyType).toBe("async");
      expect(hasUnderscoreKeys(sentBody)).toBe(false);
      expect(calls[1].url).toContain("/v1/api/result?id=grsai-job-1");
    } finally {
      bridge.dispose();
    }

    // Failure classification
    const failBridge = new SdkGenerationBridge({
      client: createPhotoshopGenerationClient(
        createUxpRuntimeContext({
          fetcher: async (_url, init) => {
            if ((init?.method ?? "GET") === "POST") {
              return jsonResponse({ id: "grsai-fail-1", status: "running" });
            }
            return jsonResponse({
              id: "grsai-fail-1",
              status: "violation",
              error: "policy violation",
            });
          },
          readGenerationCredential: async () => "fixture-grsai-key",
          readEncodedMedia: async () => {
            throw new Error("media reader not expected");
          },
        }),
      ),
    });
    try {
      const model = MODELS.find((m) => m.id === "grsai-gpt-image-2-5")!;
      const pending = failBridge.generate({
        legacyModelId: model.id,
        payload: model.createPayload({ ...BASE_OPTIONS, isEditMode: false, selectionImage: null, referenceImages: [] }),
        requestId: "grsai-fail-e2e",
      });
      const assertion = expect(pending).rejects.toSatisfy(
        (e: unknown) => errorCode(e) === "provider_task_failed",
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(3_500);
      await assertion;
    } finally {
      failBridge.dispose();
    }
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("executes ModelScope async submit -> task poll with required headers and failure classification", async () => {
    vi.useFakeTimers();
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const bridge = new SdkGenerationBridge({
      client: createPhotoshopGenerationClient(
        createUxpRuntimeContext({
          fetcher: async (url, init) => {
            calls.push({ url, init });
            if ((init?.method ?? "GET") === "POST") {
              return jsonResponse({ task_id: "ms-job-1" });
            }
            return jsonResponse({
              task_status: "SUCCEED",
              output_images: [
                "https://result.fixture/ms-1.png",
                "https://result.fixture/ms-2.png",
              ],
            });
          },
          readGenerationCredential: async (pid) =>
            pid === "modelscope" ? "fixture-ms-key" : null,
          readEncodedMedia: async () => {
            throw new Error("media reader not expected");
          },
        }),
      ),
    });
    try {
      const model = MODELS.find((m) => m.id === "modelscope-z-image-turbo")!;
      const pending = bridge.generate({
        legacyModelId: model.id,
        payload: model.createPayload({
          ...BASE_OPTIONS,
          isEditMode: false,
          selectionImage: null,
          referenceImages: [],
        }),
        requestId: "ms-e2e-1",
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(3_500);
      await expect(pending).resolves.toEqual([
        "https://result.fixture/ms-1.png",
        "https://result.fixture/ms-2.png",
      ]);

      expect(calls).toHaveLength(2);
      expect(new Headers(calls[0].init?.headers).get("X-ModelScope-Async-Mode")).toBe("true");
      expect(new Headers(calls[1].init?.headers).get("X-ModelScope-Task-Type")).toBe("image_generation");
      expect(calls[1].url).toContain("/v1/tasks/ms-job-1");
      expect(hasUnderscoreKeys(JSON.parse(String(calls[0].init?.body)))).toBe(false);
    } finally {
      bridge.dispose();
    }
  });

  it("executes Bailian sync edit/text generation with image order, multi-image result, and error classification", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const bridge = new SdkGenerationBridge({
      client: createPhotoshopGenerationClient(
        createUxpRuntimeContext({
          fetcher: async (url, init) => {
            calls.push({ url, init });
            const body = JSON.parse(String(init?.body));
            if (body.model === "z-image-turbo") {
              return jsonResponse({ code: "InvalidParameter", message: "bad size" });
            }
            return jsonResponse({
              output: {
                choices: [
                  {
                    message: {
                      content: [
                        { image: "https://result.fixture/bailian-1.png" },
                        { image: "https://result.fixture/bailian-2.png" },
                      ],
                    },
                  },
                ],
              },
            });
          },
          readGenerationCredential: async (pid) =>
            pid === "bailian" ? "fixture-bailian-key" : null,
          readEncodedMedia: async () => {
            throw new Error("media reader not expected");
          },
        }),
      ),
    });
    try {
      const qwen = MODELS.find((m) => m.id === "bailian-qwen-image-3-0")!;
      await expect(
        bridge.generate({
          legacyModelId: qwen.id,
          payload: qwen.createPayload(BASE_OPTIONS),
          requestId: "bailian-edit-1",
        }),
      ).resolves.toEqual([
        "https://result.fixture/bailian-1.png",
        "https://result.fixture/bailian-2.png",
      ]);
      const sent = JSON.parse(String(calls[0].init?.body));
      expect(sent.input.messages[0].content.slice(0, 2)).toEqual([
        { image: SELECTION },
        { image: REFERENCE },
      ]);
      expect(hasUnderscoreKeys(sent)).toBe(false);

      const zImage = MODELS.find((m) => m.id === "bailian-z-image-turbo")!;
      await expect(
        bridge.generate({
          legacyModelId: zImage.id,
          payload: zImage.createPayload({
            ...BASE_OPTIONS,
            isEditMode: false,
            selectionImage: null,
            referenceImages: [],
          }),
          requestId: "bailian-err-1",
        }),
      ).rejects.toSatisfy(
        (e: unknown) => errorCode(e) === "provider_task_failed",
      );
    } finally {
      bridge.dispose();
    }
  });

  it("executes Volcengine sync generation with multi-image output and error classification", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const bridge = new SdkGenerationBridge({
      client: createPhotoshopGenerationClient(
        createUxpRuntimeContext({
          fetcher: async (url, init) => {
            calls.push({ url, init });
            const body = JSON.parse(String(init?.body));
            if (body.prompt === "trigger-error") {
              return jsonResponse({ error: { code: "InvalidParam", message: "bad input" } });
            }
            return jsonResponse({
              data: [
                { url: "https://result.fixture/volc-1.png" },
                { url: "https://result.fixture/volc-2.png" },
              ],
            });
          },
          readGenerationCredential: async (pid) =>
            pid === "volcengine" ? "fixture-volc-key" : null,
          readEncodedMedia: async () => {
            throw new Error("media reader not expected");
          },
        }),
      ),
    });
    try {
      const pro = MODELS.find((m) => m.id === "volcengine-seedream-5-0-pro")!;
      await expect(
        bridge.generate({
          legacyModelId: pro.id,
          payload: pro.createPayload(BASE_OPTIONS),
          requestId: "volc-pro-1",
        }),
      ).resolves.toEqual([
        "https://result.fixture/volc-1.png",
        "https://result.fixture/volc-2.png",
      ]);
      const sent = JSON.parse(String(calls[0].init?.body));
      expect(sent.image).toEqual([SELECTION, REFERENCE]);
      expect(hasUnderscoreKeys(sent)).toBe(false);

      await expect(
        bridge.generate({
          legacyModelId: pro.id,
          payload: pro.createPayload({ ...BASE_OPTIONS, prompt: "trigger-error" }),
          requestId: "volc-err-1",
        }),
      ).rejects.toSatisfy(
        (e: unknown) => errorCode(e) === "provider_task_failed",
      );
    } finally {
      bridge.dispose();
    }
  });
});
