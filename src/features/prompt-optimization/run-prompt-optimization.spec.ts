import { describe, expect, it, vi } from "vitest";
import { buildPromptOptimizationPlan } from "../../core/prompt-optimization";

vi.mock("../../globals", () => ({
  uxp: {
    storage: {
      localStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
      secureStorage: {
        getItem: vi.fn(async () => null),
        setItem: vi.fn(async () => {}),
        removeItem: vi.fn(async () => {}),
      },
    },
  },
}));

vi.mock("../../photoshop/queries/thumbnails", () => ({
  captureActiveCanvasThumbnail: vi.fn(async () => null),
}));

import { buildPromptOptimizationTargetContext } from "./run-prompt-optimization";

describe("buildPromptOptimizationTargetContext", () => {
  it("detects transparent background across background/gptBackground/nbBackground/seedreamBackground controls", async () => {
    const gptTransparent = await buildPromptOptimizationTargetContext({
      requestId: "r-gpt-bg",
      modelId: "apimart-gpt-image-2-6",
      prompt: "红色玻璃香水瓶",
      isEditMode: false,
      controls: {
        modelParams: { gptBackground: "transparent" },
      },
      referenceLabels: [],
      uiLanguage: "zh",
    });
    expect(gptTransparent.isTransparentOutput).toBe(true);
    expect(gptTransparent.isVectorOutput).toBe(false);

    const nbTransparent = await buildPromptOptimizationTargetContext({
      requestId: "r-nb-bg",
      modelId: "apimart-nano-banana-3",
      prompt: "陶瓷咖啡杯",
      isEditMode: false,
      controls: {
        modelParams: { nbBackground: "transparent" },
      },
      referenceLabels: [],
      uiLanguage: "zh",
    });
    expect(nbTransparent.isTransparentOutput).toBe(true);

    const seedreamTransparent = await buildPromptOptimizationTargetContext({
      requestId: "r-sd-bg",
      modelId: "apimart-seedream-5-5",
      prompt: "极简无线耳机",
      isEditMode: false,
      controls: {
        modelParams: { seedreamBackground: "transparent" },
      },
      referenceLabels: [],
      uiLanguage: "zh",
    });
    expect(seedreamTransparent.isTransparentOutput).toBe(true);
  });

  it("wires cloud builtin prompt enhancer, selectedVariant, and negative_prompt capability without flagging flux-3-klein", async () => {
    const ideogramTarget = await buildPromptOptimizationTargetContext({
      requestId: "r-ideo",
      modelId: "fal-ideogram-4-6",
      prompt: "夏日柠檬茶海报",
      isEditMode: false,
      referenceLabels: [],
      uiLanguage: "zh",
    });
    expect(ideogramTarget.hasBuiltinPromptEnhancer).toBe(true);
    expect(ideogramTarget.builtinEnhancerKind).toBe("ideogram-magic-prompt");
    expect(ideogramTarget.supportsNegativePrompt).toBe(false);
    const ideogramPlan = buildPromptOptimizationPlan(
      "夏日柠檬茶海报",
      ideogramTarget,
    );
    expect(ideogramPlan.profileId).toBe("ideogram-4-6");
    expect(ideogramPlan.rewriteStrength).toBe("structured_brief");

    const kieKleinTarget = await buildPromptOptimizationTargetContext({
      requestId: "r-klein",
      modelId: "kie-flux-3-klein",
      prompt: "雨夜咖啡馆",
      isEditMode: false,
      referenceLabels: [],
      uiLanguage: "zh",
    });
    expect(kieKleinTarget.hasBuiltinPromptEnhancer).toBe(false);
    const kieKleinPlan = buildPromptOptimizationPlan(
      "雨夜咖啡馆",
      kieKleinTarget,
    );
    expect(kieKleinPlan.profileId).toBe("flux-klein");
    expect(kieKleinPlan.rewriteStrength).toBe("guided_expansion");

    const apimartKleinTarget = await buildPromptOptimizationTargetContext({
      requestId: "r-am-klein",
      modelId: "apimart-flux-3-image",
      prompt: "雨夜咖啡馆",
      isEditMode: false,
      controls: { modelParams: { fluxVariant: "klein" } },
      referenceLabels: [],
      uiLanguage: "zh",
    });
    expect(apimartKleinTarget.selectedVariant).toBe("klein");
    expect(apimartKleinTarget.hasBuiltinPromptEnhancer).toBe(false);
    expect(
      buildPromptOptimizationPlan("雨夜咖啡馆", apimartKleinTarget).profileId,
    ).toBe("flux-klein");

    const qwen2512Target = await buildPromptOptimizationTargetContext({
      requestId: "r-qwen-neg",
      modelId: "modelscope-qwen-image-2512",
      prompt: "雪山木屋",
      isEditMode: false,
      referenceLabels: [],
      uiLanguage: "zh",
    });
    expect(qwen2512Target.supportsNegativePrompt).toBe(true);
  });

  it("keeps raster gpt-image-2-6 and nano-banana-3 out of image-vector unless SVG output is selected", async () => {
    const rasterTarget = await buildPromptOptimizationTargetContext({
      requestId: "r-gpt-raster",
      modelId: "apimart-gpt-image-2-6",
      prompt: "木桌上的冰美式咖啡",
      isEditMode: false,
      controls: { modelParams: { gptOutput: "image" } },
      referenceLabels: [],
      uiLanguage: "zh",
    });
    const rasterPlan = buildPromptOptimizationPlan(
      "木桌上的冰美式咖啡",
      rasterTarget,
    );
    expect(rasterPlan.taskGuide).toBe("image");
    expect(rasterPlan.profileId).toBe("modern-bilingual");

    const svgTarget = await buildPromptOptimizationTargetContext({
      requestId: "r-gpt-svg",
      modelId: "apimart-gpt-image-2-6",
      prompt: "极简咖啡豆图标",
      isEditMode: false,
      controls: { modelParams: { gptOutput: "svg" } },
      referenceLabels: [],
      uiLanguage: "zh",
    });
    const svgPlan = buildPromptOptimizationPlan("极简咖啡豆图标", svgTarget);
    expect(svgPlan.taskGuide).toBe("image-vector");
    expect(svgPlan.profileId).toBe("vector-svg");
  });
});
