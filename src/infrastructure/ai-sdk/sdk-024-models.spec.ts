import { afterEach, describe, expect, it, vi } from "vitest";
import { SDK_024_ENTRIES } from "../../models/shared/sdk-024-models";
import { createPhotoshopGenerationClient } from "./application-profile";
import { SdkGenerationBridge } from "./generation-client";
import { getSdkGenerationBinding } from "./generation-registry";
import { SDK_LAYER_MODELS } from "./layer-decomposition-models";
import { getManifestEntryById } from "./model-manifest";
import { createUxpRuntimeContext } from "./runtime";
import {
  normalizeUpscaleParams,
  UPSCALE_MODELS,
  upscaleDefaults,
} from "./upscale-models";

const SEL_IMG = "https://images.fixture/selection.png";
const REF_IMG = "https://images.fixture/reference.png";

function hasUnderscoreKeys(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasUnderscoreKeys);
  return Object.entries(value as Record<string, unknown>).some(
    ([key, nested]) => key.startsWith("_") || hasUnderscoreKeys(nested),
  );
}

function containsImageOrder(body: unknown, expected: readonly string[]): boolean {
  const serialized = JSON.stringify(body);
  const firstIdx = serialized.indexOf(expected[0]);
  if (firstIdx < 0) return false;
  if (expected.length === 1) return true;
  const secondIdx = serialized.indexOf(expected[1]);
  return secondIdx > firstIdx;
}

describe("SDK 0.24.0 newly integrated 47 models (4.4)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("registers all 47 new generation/edit models with unique IDs and valid SDK builders for generate and edit modes", async () => {
    expect(SDK_024_ENTRIES).toHaveLength(47);
    expect(new Set(SDK_024_ENTRIES.map((e) => e.id)).size).toBe(47);

    for (const entry of SDK_024_ENTRIES) {
      const manifest = getManifestEntryById(entry.id);
      expect(manifest, `missing manifest entry for ${entry.id}`).toBeDefined();
      const builder = manifest!.sdkModel.request?.builder;
      expect(builder, `missing SDK builder for ${entry.id}`).toBeTypeOf("function");

      if (entry.model.capabilities.generate !== false) {
        const genPayload = entry.model.createPayload({
          prompt: "a studio product shot",
          width: 1024,
          height: 1024,
          isEditMode: false,
        });
        const sdkParams = await manifest!.toSdkParams(genPayload);
        const body = await builder!(sdkParams);
        expect(body).toBeDefined();
        expect(hasUnderscoreKeys(body)).toBe(false);
      }

      if (entry.model.capabilities.edit !== false) {
        const maxRef = entry.model.capabilities.maxRefImages ?? 0;
        const refs = maxRef > 0 ? [REF_IMG] : [];
        const editPayload = entry.model.createPayload({
          prompt: "replace background with marble",
          width: 1024,
          height: 1024,
          isEditMode: true,
          selectionImage: SEL_IMG,
          referenceImages: refs,
        });
        const sdkParams = await manifest!.toSdkParams(editPayload);
        const body = await builder!(sdkParams);
        expect(body).toBeDefined();
        expect(hasUnderscoreKeys(body)).toBe(false);
        expect(
          containsImageOrder(body, refs.length ? [SEL_IMG, REF_IMG] : [SEL_IMG]),
          `${entry.id} lost selection-first image order`,
        ).toBe(true);
      }
    }
  });

  it("locks non-bitmap modes to bitmap image generation on GPT Image 2.6 and Nano Banana 3", async () => {
    for (const id of [
      "apimart-gpt-image-2-6",
      "fal-gpt-image-2-6",
      "grsai-gpt-image-2-6",
      "kie-gpt-image-2-6",
    ]) {
      const entry = SDK_024_ENTRIES.find((item) => item.id === id)!;
      const params = await getSdkGenerationBinding(id)!.toSdkParams(
        entry.model.createPayload({
          prompt: "cube",
          width: 1024,
          height: 1024,
          isEditMode: false,
        }),
      );
      const outputKey = Object.keys(params).find((key) =>
        key.endsWith("Output"),
      )!;
      expect(params[outputKey]).toBe("image");
    }

    for (const [id, key] of [
      ["apimart-nano-banana-3", "apimartNanoBanana3Task"],
      ["fal-nano-banana-3", "falNanoBanana3Mode"],
      ["kie-nano-banana-3", "kieNanoBanana3Mode"],
    ] as const) {
      const entry = SDK_024_ENTRIES.find((item) => item.id === id)!;
      const params = await getSdkGenerationBinding(id)!.toSdkParams(
        entry.model.createPayload({
          prompt: "cube",
          width: 1024,
          height: 1024,
          isEditMode: false,
        }),
      );
      expect(params[key]).toBe("generate");
    }
  });

  it("resolves conditional ratios for APIMart and KIE GPT Image 2.6", async () => {
    const apimart = SDK_024_ENTRIES.find(
      (item) => item.id === "apimart-gpt-image-2-6",
    )!.model;
    expect(
      await apimart.resolveSupportedRatios!({
        prompt: "cube",
        width: 1024,
        height: 1024,
        isEditMode: false,
        gptChannel: "ext",
      }),
    ).not.toContain("3:1");
    expect(
      await apimart.resolveSupportedRatios!({
        prompt: "cube",
        width: 1024,
        height: 1024,
        isEditMode: false,
        gptChannel: "official",
      }),
    ).toContain("3:1");

    const kie = SDK_024_ENTRIES.find(
      (item) => item.id === "kie-gpt-image-2-6",
    )!.model;
    const economyRatios = await kie.resolveSupportedRatios!({
      prompt: "cube",
      width: 1024,
      height: 1024,
      isEditMode: false,
      gptVariant: "economy",
    });
    const flareRatios = await kie.resolveSupportedRatios!({
      prompt: "cube",
      width: 1024,
      height: 1024,
      isEditMode: false,
      gptVariant: "flare",
    });
    expect(economyRatios.length).toBeGreaterThan(0);
    expect(flareRatios.length).toBeGreaterThan(economyRatios.length);
  });

  it("discovers all 11 layer-decomposition models (9 structured + 2 flat-rgba) and builds layer-decomposition params cleanly", async () => {
    expect(SDK_LAYER_MODELS.map((item) => item.sdkModelId).sort()).toEqual([
      "apimart-seedream-5.0-pro",
      "apimart-seedream-5.5",
      "fal-ai-nano-banana-3",
      "fal-ai-seedream-5.5",
      "kie-nano-banana-3",
      "kie-seedream-5.0-flash",
      "kie-seedream-5.0-pro",
      "kie-seedream-5.5",
      "volcengine-seedream-5.0-flash",
      "volcengine-seedream-5.0-pro",
      "volcengine-seedream-5.5",
    ]);

    for (const legacyId of [
      "apimart-seedream-5-5",
      "fal-seedream-5-5",
      "fal-nano-banana-3",
      "kie-nano-banana-3",
      "kie-seedream-5-5",
      "kie-seedream-5-0-flash",
      "volcengine-seedream-5-5",
      "volcengine-seedream-5-0-flash",
    ]) {
      const entry = getManifestEntryById(legacyId)!;
      const sdkParams = await entry.toSdkParams({
        _layerDecomposition: true,
        prompt: "",
        size: "2K",
        _imagesToUpload: [SEL_IMG],
      });
      const body = await entry.sdkModel.request!.builder!(sdkParams);
      expect(body).toBeDefined();
      expect(hasUnderscoreKeys(body)).toBe(false);
    }
  });

  it("integrates Bria Exact and Kandinsky SR 2 upscale models with numeric dropdown normalization and Fal queue execution", async () => {
    expect(UPSCALE_MODELS.map((m) => m.id)).toEqual(
      expect.arrayContaining([
        "fal-ai-bria-upscale-exact",
        "fal-ai-kandinsky-image-sr-2",
      ]),
    );

    const briaNorm = normalizeUpscaleParams("fal-ai-bria-upscale-exact", {
      falBriaExactFactor: "2",
      falBriaExactSharpness: 0.8,
      falBriaExactPreserveAlpha: true,
    });
    expect(briaNorm).toEqual({
      falBriaExactFactor: "2",
      falBriaExactSharpness: 0.8,
      falBriaExactPreserveAlpha: true,
    });

    const kandinskyNorm = normalizeUpscaleParams(
      "fal-ai-kandinsky-image-sr-2",
      {
        falKandinskyImgSrFactor: 4,
        falKandinskyImgSrCreativity: 3,
      },
    );
    expect(kandinskyNorm).toEqual({
      falKandinskyImgSrFactor: 4,
      falKandinskyImgSrCreativity: 3,
    });

    for (const id of [
      "fal-ai-bria-upscale-exact",
      "fal-ai-kandinsky-image-sr-2",
    ]) {
      const manifest = getManifestEntryById(id)!;
      const sdkParams = await manifest.toSdkParams({
        upscaleParams: upscaleDefaults(id),
        _imagesToUpload: [SEL_IMG],
      });
      const body = await manifest.sdkModel.request!.builder!(sdkParams);
      expect(body).toBeDefined();
      expect(hasUnderscoreKeys(body)).toBe(false);
    }
  });

  it("supports continuePolling resume across newly added async provider models without resubmitting", async () => {
    vi.useFakeTimers();
    const cases = [
      {
        legacyModelId: "apimart-seedream-5-5",
        sdkModelId: "apimart-seedream-5.5",
        providerId: "apimart",
        taskId: "ap-55-resume",
        response: {
          data: {
            status: "completed",
            result: { images: [{ url: ["https://result.fixture/ap-55.png"] }] },
          },
        },
        expected: ["https://result.fixture/ap-55.png"],
      },
      {
        legacyModelId: "kie-seedream-5-5",
        sdkModelId: "kie-seedream-5.5",
        providerId: "kie",
        taskId: "kie-55-resume",
        response: {
          code: 200,
          data: {
            state: "success",
            resultJson: JSON.stringify({
              resultUrls: ["https://result.fixture/kie-55.png"],
            }),
          },
        },
        expected: ["https://result.fixture/kie-55.png"],
      },
      {
        legacyModelId: "grsai-nano-banana-3",
        sdkModelId: "grsai-nano-banana-3",
        providerId: "grsai",
        taskId: "grsai-nb3-resume",
        response: {
          id: "grsai-nb3-resume",
          status: "succeeded",
          results: [{ url: "https://result.fixture/grsai-nb3.png" }],
        },
        expected: ["https://result.fixture/grsai-nb3.png"],
      },
      {
        legacyModelId: "modelscope-qwen-image-2512",
        sdkModelId: "Qwen/Qwen-Image-2512",
        providerId: "modelscope",
        taskId: "ms-qwen-resume",
        response: {
          task_status: "SUCCEED",
          output_images: ["https://result.fixture/ms-qwen.png"],
        },
        expected: ["https://result.fixture/ms-qwen.png"],
      },
    ];

    for (const c of cases) {
      const calls: Array<{ url: string; method: string }> = [];
      const bridge = new SdkGenerationBridge({
        client: createPhotoshopGenerationClient(
          createUxpRuntimeContext({
            fetcher: async (url, init) => {
              calls.push({ url, method: init?.method ?? "GET" });
              return new Response(JSON.stringify(c.response), {
                headers: { "Content-Type": "application/json" },
              });
            },
            readGenerationCredential: async (pid) =>
              pid === c.providerId ? "fixture-key" : null,
            readEncodedMedia: async () => {
              throw new Error("resume must not read media");
            },
          }),
        ),
      });
      try {
        const pending = bridge.generate({
          legacyModelId: c.legacyModelId,
          payload: {},
          requestId: `resume-${c.taskId}`,
          resume: { sdkModelId: c.sdkModelId, taskId: c.taskId, params: {} },
        });
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(3_500);
        await expect(pending).resolves.toEqual(c.expected);
        expect(calls).toHaveLength(1);
        expect(calls[0].method).toBe("GET");
      } finally {
        bridge.dispose();
      }
    }
  });

  it("handles vector models mode-aware prompt/refs/sizes and prevents stale SVG state from hiding raster controls", async () => {
    const { getEffectiveModelSettings } = await import(
      "../../core/models/model-channel"
    );
    const { getVisibleModelUiControls } = await import(
      "../../core/models/model-ui-controls"
    );

    // Ideogram Vector: Edit mode is image-to-vector (prompt optional, no refs, no aspect_ratio)
    // Generate mode is text-to-vector (prompt required, up to 4 style refs)
    const ideogram = SDK_024_ENTRIES.find(
      (item) => item.id === "fal-ideogram-vector",
    )!.model;
    const editSettings = getEffectiveModelSettings(ideogram, undefined, true);
    const genSettings = getEffectiveModelSettings(ideogram, undefined, false);
    expect(editSettings.capabilities.promptOptional).toBe(true);
    expect(editSettings.refImagesEnabled).toBe(false);
    expect(genSettings.capabilities.promptOptional).toBe(false);
    expect(genSettings.refImagesEnabled).toBe(true);
    expect(genSettings.maxRefImages).toBe(4);
    expect(ideogram.capabilities.forceRatioLimit).toBe(false);

    const ideogramEditPayload = ideogram.createPayload({
      prompt: "",
      width: 1024,
      height: 1024,
      isEditMode: true,
      selectionImage: SEL_IMG,
    });
    expect(ideogramEditPayload._sdkParams?.falIdeogramVectorMode).toBe(
      "image-to-vector",
    );
    expect(
      ideogramEditPayload._sdkParams?.falIdeogramVectorAspectRatio,
    ).toBeUndefined();

    const ideogramGenPayload = ideogram.createPayload({
      prompt: "minimal logo",
      width: 1024,
      height: 1024,
      isEditMode: false,
      referenceImages: [REF_IMG],
    });
    expect(ideogramGenPayload._sdkParams?.falIdeogramVectorMode).toBe(
      "text-to-vector",
    );

    // Recraft V4.1 Vector respects explicit resolvedAspectRatio
    const recraftVec = SDK_024_ENTRIES.find(
      (item) => item.id === "fal-recraft-v4-1-vector",
    )!.model;
    const recraftPayload = recraftVec.createPayload({
      prompt: "badge",
      width: 1024,
      height: 1024,
      isEditMode: false,
      resolvedAspectRatio: "16:9",
    });
    expect(recraftPayload._sdkParams?.falRecraftV41VectorSize).toBe(
      "landscape_16_9",
    );

    // Recraft Vectorize Pro caps input capture to 4000px
    const recraftVecPro = SDK_024_ENTRIES.find(
      (item) => item.id === "fal-recraft-vectorize-pro",
    )!.model;
    expect(recraftVecPro.maxInputImageDimension).toBe(4000);

    // APIMart Nano Banana 3 hides nbOutput in ext channel and clamps task to generate
    const apimartNb3 = SDK_024_ENTRIES.find(
      (item) => item.id === "apimart-nano-banana-3",
    )!.model;
    const nb3ExtControls = getVisibleModelUiControls(
      apimartNb3,
      "advanced",
      { nbChannel: "ext", nbOutput: "svg", nbBackground: "auto" },
      { isEditMode: false, hasImageInputs: false },
    );
    expect(nb3ExtControls.map((c) => c.id)).not.toContain("nbOutput");
    expect(nb3ExtControls.map((c) => c.id)).toContain("nbBackground");
    const nb3ExtPayload = apimartNb3.createPayload({
      prompt: "icon",
      width: 1024,
      height: 1024,
      isEditMode: false,
      nbChannel: "ext",
      nbOutput: "svg",
    });
    expect(nb3ExtPayload._sdkParams?.apimartNanoBanana3Task).toBe("generate");

    // GPT Image 2.6: stale hidden gptOutput="svg" must NOT hide gptBackground in Edit mode
    const falGpt = SDK_024_ENTRIES.find(
      (item) => item.id === "fal-gpt-image-2-6",
    )!.model;
    const gptEditAdvanced = getVisibleModelUiControls(
      falGpt,
      "advanced",
      { gptOutput: "svg", gptBackground: "auto", gptCount: 1 },
      { isEditMode: true, hasImageInputs: true },
    );
    expect(gptEditAdvanced.map((c) => c.id)).toContain("gptBackground");
    expect(gptEditAdvanced.map((c) => c.id)).toContain("gptCount");
  });
});
