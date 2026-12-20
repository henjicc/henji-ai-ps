import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getSelectionBounds,
  getSelectionCapture,
  getDocumentSize,
  setSelection,
  selectAll,
  clearSelection,
} = vi.hoisted(() => ({
  getSelectionBounds: vi.fn(),
  getSelectionCapture: vi.fn(),
  getDocumentSize: vi.fn(),
  setSelection: vi.fn(),
  selectAll: vi.fn(),
  clearSelection: vi.fn(),
}));

vi.mock("../../globals", () => ({
  uxp: {
    storage: {
      localStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
      secureStorage: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
      localFileSystem: {},
      formats: { binary: Symbol("binary"), utf8: Symbol("utf8") },
    },
  },
  photoshop: {},
}));

vi.mock("../../photoshop/queries/selection", () => ({
  getSelectionBounds,
  getSelectionCapture,
  getDocumentSize,
}));

vi.mock("../../photoshop/commands/selection", () => ({
  setSelection,
  selectAll,
  clearSelection,
}));

vi.mock("../../photoshop/queries/registration", () => ({
  captureActiveRegistrationReference: vi.fn(async () => null),
}));

import { MODELS } from "../../models";
import { getManifestEntryById } from "../../infrastructure/ai-sdk/model-manifest";
import {
  getAvailableModelChannels,
  getEffectiveModelSettings,
  resolveEffectiveResolution,
  validateReferenceImageCount,
} from "./model-channel";
import {
  collectModelOptions,
  resolveEffectiveRatios,
  runGeneration,
} from "../use-cases/run-generation";
import {
  initModelUiControlValues,
  isModelUiControlVisible,
  resolveModelUiControlOptions,
  type ModelUiControlValues,
} from "./model-ui-controls";
import { collectInputImages } from "../../models/shared/provider-model";
import { fitRatioSelectionBounds, parseRatio } from "../../shared/utils/size";
import type { SdkGenerationBridge } from "../../infrastructure/ai-sdk";
import type { GenerateOptions, Model } from "../types";

const PNG_URL = "https://images.fixture/sample.png";

function dimensionsForRatio(ratioStr: string): { width: number; height: number } {
  const parsed = parseRatio(ratioStr);
  if (!parsed) return { width: 1024, height: 1024 };
  const base = 1024;
  if (parsed.ratio >= 1) {
    return { width: Math.round(base * parsed.ratio), height: base };
  }
  return { width: base, height: Math.round(base / parsed.ratio) };
}

function enumerateUiControlSets(
  model: Model,
  isEditMode: boolean,
  hasImageInputs: boolean,
): ModelUiControlValues[] {
  const base = initModelUiControlValues(model, { isEditMode, hasImageInputs });
  const controls = model.uiControls ?? [];
  if (controls.length === 0) return [base];

  let sets: ModelUiControlValues[] = [base];
  for (const ctrl of controls) {
    if (ctrl.type !== "segments" && ctrl.type !== "picker") continue;
    const next: ModelUiControlValues[] = [];
    for (const current of sets) {
      if (
        !isModelUiControlVisible(ctrl, current, { isEditMode, hasImageInputs })
      ) {
        next.push(current);
        continue;
      }
      const opts = resolveModelUiControlOptions(ctrl, current, {
        isEditMode,
        hasImageInputs,
      });
      for (const opt of opts) {
        next.push({ ...current, [ctrl.id]: opt.value });
      }
    }
    sets = next;
  }
  return sets;
}

describe("full 86-model SDK parameter, conditional ratio, and reference-limit constraints (4.2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSelectionBounds.mockResolvedValue({
      top: 0,
      left: 0,
      right: 1024,
      bottom: 1024,
      width: 1024,
      height: 1024,
    });
    getDocumentSize.mockReturnValue({ width: 1024, height: 1024 });
    getSelectionCapture.mockResolvedValue({
      base64: "https://images.fixture/selection.png",
      registrationReference: null,
    });
  });

  it("validates every exposed (mode, hasRefs, channel, uiControls, resolution, quality, ratio) combination across all 86 models with 0 SDK rejections", async () => {
    expect(MODELS).toHaveLength(86);

    const failures: string[] = [];
    let totalValidCombinations = 0;

    for (const model of MODELS) {
      const entry = getManifestEntryById(model.id);
      expect(entry, `Missing manifest entry for ${model.id}`).toBeDefined();
      const builder = entry!.sdkModel.request?.builder;
      expect(builder, `Missing SDK builder for ${model.id}`).toBeTypeOf(
        "function",
      );

      const modes: boolean[] = [];
      if (model.capabilities.generate !== false) modes.push(false);
      if (model.capabilities.edit !== false) modes.push(true);

      for (const isEditMode of modes) {
        const channels = getAvailableModelChannels(model, isEditMode);
        const channelIds =
          channels.length > 0 ? channels.map((c) => c.id) : [undefined];

        for (const channelId of channelIds) {
          const settings = getEffectiveModelSettings(
            model,
            channelId,
            isEditMode,
          );
          const caps = settings.capabilities;
          const refVariants = isEditMode
            ? [false]
            : settings.refImagesEnabled
              ? [false, true]
              : [false];

          for (const hasRefs of refVariants) {
            const hasImageInputs = isEditMode || hasRefs;
            const uiSets = enumerateUiControlSets(
              model,
              isEditMode,
              hasImageInputs,
            );
            const resolutions =
              caps.resolution && settings.resolutionOptions?.length
                ? settings.resolutionOptions
                : [settings.defaultParams.resolution as string | undefined];
            const qualities =
              caps.quality_select &&
              !(settings.channel?.qualityTextOnly && hasImageInputs) &&
              settings.qualityOptions?.length
                ? settings.qualityOptions
                : [settings.defaultParams.quality as string | undefined];

            for (const modelParams of uiSets) {
              for (const resolution of resolutions) {
                for (const quality of qualities) {
                  const controls = {
                    channel: channelId,
                    resolution,
                    qualitySelect: quality,
                    modelParams,
                  };
                  const collected = collectModelOptions(
                    model,
                    controls,
                    isEditMode,
                    hasImageInputs,
                  );

                  const dynamicRatios = model.resolveSupportedRatios
                    ? await resolveEffectiveRatios(
                        model,
                        controls,
                        isEditMode,
                        hasImageInputs,
                      )
                    : undefined;
                  const candidateRatios =
                    dynamicRatios && dynamicRatios.length > 0
                      ? dynamicRatios
                      : settings.supportedRatios &&
                          settings.supportedRatios.length > 0
                        ? settings.supportedRatios
                        : ["1:1", "16:9", "9:16"];

                  for (const ratio of candidateRatios) {
                    totalValidCombinations += 1;
                    const dims = dimensionsForRatio(ratio);
                    const genOptions: GenerateOptions = {
                      prompt: "A clean studio product photo of a ceramic cup",
                      width: dims.width,
                      height: dims.height,
                      selectionImage: isEditMode ? PNG_URL : null,
                      referenceImages: hasRefs ? [PNG_URL] : [],
                      isEditMode,
                      quantity: 1,
                      quantityPrefix: "",
                      watermark: false,
                      ...collected,
                      ...(dynamicRatios ? { resolvedAspectRatio: ratio } : {}),
                    };
                    try {
                      const payload = model.createPayload(genOptions);
                      const sdkParams = await entry!.toSdkParams(payload);
                      await builder!(sdkParams);
                    } catch (err) {
                      failures.push(
                        `${model.id} [mode=${isEditMode ? "edit" : hasRefs ? "gen+ref" : "gen"} ch=${channelId ?? "-"} ui=${JSON.stringify(modelParams)} res=${resolution ?? "-"} q=${quality ?? "-"} ratio=${ratio}]: ${err instanceof Error ? err.message : String(err)}`,
                      );
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    console.log(
      `[4.2 Full Matrix] models=${MODELS.length}, validCombinations=${totalValidCombinations}, failures=${failures.length}`,
    );
    expect(totalValidCombinations).toBeGreaterThan(30_000);
    expect(failures).toEqual([]);
  });

  it("verifies all 14 historical invalid KIE GPT Image 2 combinations plus 1:1+4K in both modes", async () => {
    const model = MODELS.find((m) => m.id === "kie-gpt-image-2")!;
    const entry = getManifestEntryById("kie-gpt-image-2")!;
    const builder = entry.sdkModel.request!.builder!;

    // 1. Text-to-image 2K and 4K: 5:4, 4:5, 3:1, 1:3, 9:21 (10 cases) rejected by SDK and excluded by preflight.
    for (const resolution of ["2K", "4K"] as const) {
      const ratios = await resolveEffectiveRatios(
        model,
        { resolution },
        false,
        false,
      );
      expect(ratios).toBeDefined();
      for (const blocked of ["5:4", "4:5", "3:1", "1:3", "9:21"]) {
        expect(ratios).not.toContain(blocked);
        const rawPayload = model.createPayload({
          prompt: "test",
          width: 1024,
          height: 1024,
          isEditMode: false,
          resolution,
          resolvedAspectRatio: blocked,
        });
        const sdkParams = await entry.toSdkParams(rawPayload);
        await expect(
          (async () => builder(sdkParams))(),
        ).rejects.toThrow();
      }
      // 1:1 + 4K (and 2K) MUST be allowed in text-to-image with NO downgrade!
      expect(ratios).toContain("1:1");
      const squarePayload = model.createPayload({
        prompt: "square text-to-image",
        width: 1024,
        height: 1024,
        isEditMode: false,
        resolution,
        resolvedAspectRatio: "1:1",
      });
      expect(squarePayload.resolution).toBe(resolution);
      const body = (await builder(await entry.toSdkParams(squarePayload))) as {
        model: string;
        input: { aspect_ratio: string; resolution: string };
      };
      expect(body.model).toBe("gpt-image-2-text-to-image");
      expect(body.input.aspect_ratio).toBe("1:1");
      expect(body.input.resolution).toBe(resolution);
    }

    // 2. Image-to-image 2K and 4K: 5:4, 4:5 (4 cases) plus 1:1 at 4K rejected by SDK and excluded by preflight.
    for (const resolution of ["2K", "4K"] as const) {
      const ratios = await resolveEffectiveRatios(
        model,
        { resolution },
        true,
        true,
      );
      expect(ratios).toBeDefined();
      const expectedBlocked =
        resolution === "4K" ? ["5:4", "4:5", "1:1"] : ["5:4", "4:5"];
      for (const blocked of expectedBlocked) {
        expect(ratios).not.toContain(blocked);
        const rawPayload = model.createPayload({
          prompt: "edit test",
          width: 1024,
          height: 1024,
          isEditMode: true,
          resolution,
          selectionImage: PNG_URL,
          resolvedAspectRatio: blocked,
        });
        const sdkParams = await entry.toSdkParams(rawPayload);
        await expect(
          (async () => builder(sdkParams))(),
        ).rejects.toThrow();
      }
      // 3:1, 1:3, 9:21 remain supported in edit mode at 2K/4K
      for (const allowedEdit of ["3:1", "1:3", "9:21"]) {
        expect(ratios).toContain(allowedEdit);
      }
    }
  });

  it("aligns reference-image limits with SDK inputLimits across all 86 models", () => {
    const mismatches: string[] = [];
    for (const model of MODELS) {
      const entry = getManifestEntryById(model.id)!;
      const sdkLimits =
        typeof entry.sdkModel.inputLimits === "function"
          ? entry.sdkModel.inputLimits({})
          : entry.sdkModel.inputLimits;
      const sdkMax = sdkLimits?.images?.max ?? 0;
      const editSettings = getEffectiveModelSettings(model, undefined, true);
      const genSettings = getEffectiveModelSettings(model, undefined, false);
      const editTotal = editSettings.refImagesEnabled
        ? editSettings.maxRefImages + 1
        : model.capabilities.edit !== false
          ? 1
          : 0;
      const genTotal = genSettings.refImagesEnabled
        ? genSettings.maxRefImages
        : 0;

      if (sdkMax > 0 && editTotal > sdkMax) {
        mismatches.push(
          `${model.id}: edit total (${editTotal}) > sdkMax (${sdkMax})`,
        );
      }
      if (sdkMax > 0 && genTotal > sdkMax) {
        mismatches.push(
          `${model.id}: generate total (${genTotal}) > sdkMax (${sdkMax})`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("blocks over-limit reference images before capture/upload without silent truncation, preserves 10 images across switches, and enforces selection-first ordering in edit vs no selection in generate", async () => {
    const highLimit = MODELS.find((m) => m.id === "kie-gpt-image-2")!;
    const lowLimit = MODELS.find((m) => m.id === "kie-qwen-image-3-0")!;
    const tenSyntheticRefs = Array.from(
      { length: 10 },
      (_, idx) => `https://images.fixture/ref-${idx + 1}.png`,
    );

    // 1. Switching from high-limit (15 edit refs) -> KIE Qwen Image 3.0 (2 edit refs / 3 gen refs) -> back retains all 10
    expect(
      validateReferenceImageCount(highLimit, tenSyntheticRefs.length, true)
        .valid,
    ).toBe(true);
    const editOver = validateReferenceImageCount(
      lowLimit,
      tenSyntheticRefs.length,
      true,
    );
    expect(editOver).toEqual({
      valid: false,
      enabled: true,
      count: 10,
      maxAllowed: 2,
      excess: 8,
    });
    const genOver = validateReferenceImageCount(
      lowLimit,
      tenSyntheticRefs.length,
      false,
    );
    expect(genOver).toEqual({
      valid: false,
      enabled: true,
      count: 10,
      maxAllowed: 3,
      excess: 7,
    });
    // Switching back keeps all 10 valid again
    expect(
      validateReferenceImageCount(highLimit, tenSyntheticRefs.length, true)
        .valid,
    ).toBe(true);

    // 2. Over-limit submission is blocked BEFORE selection read, capture, or SDK call (never truncated to 3)
    const generateSpy = vi.fn(
      async (_input: { payload: Record<string, unknown> }) => [
        "https://result.fixture/out.png",
      ],
    );
    const mockBridge = {
      supports: () => true,
      assertCanSubmit: vi.fn(async () => undefined),
      generate: generateSpy,
      generateDetailed: vi.fn(),
      dispose: vi.fn(),
    } as unknown as SdkGenerationBridge;

    await expect(
      runGeneration({
        model: lowLimit,
        prompt: "keep subject",
        referenceImages: tenSyntheticRefs,
        isEditMode: true,
        snapRatio: false,
        sdkGenerationBridge: mockBridge,
      }),
    ).rejects.toThrow(/10.*2/);
    expect(getSelectionBounds).not.toHaveBeenCalled();
    expect(getSelectionCapture).not.toHaveBeenCalled();
    expect(generateSpy).not.toHaveBeenCalled();

    await expect(
      runGeneration({
        model: lowLimit,
        prompt: "keep subject",
        referenceImages: tenSyntheticRefs,
        isEditMode: false,
        snapRatio: false,
        sdkGenerationBridge: mockBridge,
      }),
    ).rejects.toThrow(/10.*3/);
    expect(getSelectionBounds).not.toHaveBeenCalled();
    expect(generateSpy).not.toHaveBeenCalled();

    // 3. Direct collectInputImages also refuses silent truncation
    expect(() =>
      collectInputImages(
        {
          prompt: "x",
          width: 1024,
          height: 1024,
          isEditMode: true,
          selectionImage: "https://images.fixture/selection.png",
          referenceImages: tenSyntheticRefs,
        },
        3,
      ),
    ).toThrow(/Too many input images/);

    // 4. After user trims to legal count:
    //    - Edit mode (2 refs): sends [selection, ref-1, ref-2] (count = 3, selection first)
    await runGeneration({
      model: lowLimit,
      prompt: "edit with 2 refs",
      referenceImages: tenSyntheticRefs.slice(0, 2),
      isEditMode: true,
      snapRatio: false,
      sdkGenerationBridge: mockBridge,
    });
    expect(generateSpy).toHaveBeenCalledTimes(1);
    expect(generateSpy.mock.calls[0][0].payload._imagesToUpload).toEqual([
      "https://images.fixture/selection.png",
      "https://images.fixture/ref-1.png",
      "https://images.fixture/ref-2.png",
    ]);

    //    - Generate mode (3 refs): sends [ref-1, ref-2, ref-3] (count = 3, NO selection image)
    generateSpy.mockClear();
    getSelectionCapture.mockClear();
    await runGeneration({
      model: lowLimit,
      prompt: "generate with 3 refs",
      referenceImages: tenSyntheticRefs.slice(0, 3),
      isEditMode: false,
      snapRatio: false,
      sdkGenerationBridge: mockBridge,
    });
    expect(getSelectionCapture).not.toHaveBeenCalled();
    expect(generateSpy).toHaveBeenCalledTimes(1);
    expect(generateSpy.mock.calls[0][0].payload._imagesToUpload).toEqual([
      "https://images.fixture/ref-1.png",
      "https://images.fixture/ref-2.png",
      "https://images.fixture/ref-3.png",
    ]);
  });

  it("keeps non-integer ratio selection fitting and submitted request ratio aligned (19.5:9)", async () => {
    const grok = MODELS.find((m) => m.id === "apimart-grok-imagine-2-0")!;
    const fitted = fitRatioSelectionBounds("19.5:9", 1000, 1000)!;
    getSelectionBounds.mockResolvedValue(fitted);
    getDocumentSize.mockReturnValue({ width: 1000, height: 1000 });

    const generateSpy = vi.fn(
      async (_input: { payload: Record<string, unknown> }) => [
        "https://result.fixture/grok.png",
      ],
    );
    await runGeneration({
      model: grok,
      prompt: "panoramic wallpaper",
      controls: { channel: "official", resolution: "2K" },
      isEditMode: false,
      snapRatio: false,
      sdkGenerationBridge: {
        supports: () => true,
        assertCanSubmit: vi.fn(async () => undefined),
        generate: generateSpy,
        generateDetailed: vi.fn(),
        dispose: vi.fn(),
      } as unknown as SdkGenerationBridge,
    });

    const payload = generateSpy.mock.calls[0][0].payload;
    expect(payload.aspect_ratio).toBe("19.5:9");
    expect(payload.resolution).toBe("2k");
  });

  it("coerces stale resolutions when switching channels or models", () => {
    const wan = MODELS.find((m) => m.id === "apimart-wan-2-7-image")!;
    const wanSettings = getEffectiveModelSettings(wan, undefined, false);
    expect(wanSettings.resolutionOptions).toEqual(["1K", "2K"]);
    expect(resolveEffectiveResolution(wanSettings, "4K")).toBe("2K");
    expect(
      collectModelOptions(wan, { resolution: "4K" }, false, false).resolution,
    ).toBe("2K");

    const grok = MODELS.find((m) => m.id === "apimart-grok-imagine-2-0")!;
    const extSettings = getEffectiveModelSettings(grok, "ext", false);
    const officialSettings = getEffectiveModelSettings(grok, "official", false);
    expect(extSettings.refImagesEnabled).toBe(false);
    expect(extSettings.maxRefImages).toBe(0);
    expect(officialSettings.refImagesEnabled).toBe(true);
    expect(officialSettings.maxRefImages).toBe(3);
  });
});
