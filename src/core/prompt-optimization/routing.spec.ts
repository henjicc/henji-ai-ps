import { describe, expect, it } from "vitest";
import {
  buildPromptOptimizationPlan,
  cleanOptimizedPromptOutput,
  type PromptOptimizationTargetContext,
} from "./index";

function makeTarget(
  overrides: Partial<PromptOptimizationTargetContext> = {},
): PromptOptimizationTargetContext {
  return {
    modelId: "kie-nano-banana-3",
    modelName: "Nano Banana 3",
    canonicalModelId: "nano-banana-3",
    seriesId: "nano-banana",
    isEditMode: false,
    referenceLabels: [],
    uiLanguage: "zh",
    ...overrides,
  };
}

describe("prompt optimization routing", () => {
  it("routes text-to-image, reference generation, and edit tasks deterministically", () => {
    const t2i = buildPromptOptimizationPlan("清晨咖啡馆里的猫", makeTarget());
    expect(t2i.taskGuide).toBe("image");
    expect(t2i.styleGuide).toBe("style-natural-instruction");
    expect(t2i.forceEnglish).toBe(false);

    const ref = buildPromptOptimizationPlan(
      "让 @图1 穿上 @图2 的大衣",
      makeTarget({ referenceLabels: ["@图1", "@图2"] }),
    );
    expect(ref.taskGuide).toBe("image-reference");
    expect(ref.systemPrompt).toContain("@图1");
    expect(ref.systemPrompt).toContain("@图2");

    const edit = buildPromptOptimizationPlan(
      "把背景换成海边日落",
      makeTarget({
        isEditMode: true,
        referenceLabels: ["@图1"],
        hasCanvasSelection: true,
      }),
      { attachedImageCount: 1 },
    );
    expect(edit.taskGuide).toBe("image-edit");
    expect(edit.userPrompt).toContain("@图1");
    expect(edit.systemPrompt.length).toBeGreaterThan(t2i.systemPrompt.length);
  });

  it("forces English anime style for Anima 1.2 Turbo workflows", () => {
    const plan = buildPromptOptimizationPlan(
      "银发红瞳少女站在樱花树下回眸微笑",
      makeTarget({
        modelId: "comfyui:anima-1-2-turbo",
        modelName: "Anima 1.2 Turbo",
        canonicalModelId: undefined,
        seriesId: undefined,
        isComfyWorkflow: true,
        comfyModelRefs: ["anima-turbo-v1.2.safetensors"],
      }),
    );

    expect(plan.taskGuide).toBe("image");
    expect(plan.styleGuide).toBe("style-anima-anime");
    expect(plan.forceEnglish).toBe(true);
    expect(plan.systemPrompt.length).toBeGreaterThan(0);
  });

  it("forces English natural photography style for Krea 2 Turbo and Krea 3", () => {
    const localKrea = buildPromptOptimizationPlan(
      "雨夜霓虹东京街头人像摄影",
      makeTarget({
        modelId: "comfyui:krea-2-turbo",
        modelName: "Krea 2 Turbo",
        canonicalModelId: undefined,
        seriesId: undefined,
        isComfyWorkflow: true,
        comfyModelRefs: ["krea2_turbo_int8_convrot.safetensors"],
      }),
    );
    expect(localKrea.styleGuide).toBe("style-english-natural");
    expect(localKrea.forceEnglish).toBe(true);

    const cloudKrea = buildPromptOptimizationPlan(
      "森林薄雾中的木屋",
      makeTarget({
        modelId: "fal-krea-3",
        modelName: "Krea 3",
        canonicalModelId: "krea-3",
        seriesId: "krea",
        promptLanguage: "en",
      }),
    );
    expect(cloudKrea.styleGuide).toBe("style-english-natural");
    expect(cloudKrea.forceEnglish).toBe(true);
  });

  it("routes Ideogram 4.6 and Ming Image 0.2 Design to typography style and detects poster cues", () => {
    const plan = buildPromptOptimizationPlan(
      '做一个音乐节海报，主标题"夏夜回声"',
      makeTarget({
        modelId: "comfyui:ming-image-0-2-design",
        modelName: "Ming Image 0.2 Design",
        canonicalModelId: undefined,
        seriesId: undefined,
        isComfyWorkflow: true,
      }),
    );

    expect(plan.styleGuide).toBe("style-design-typography");
    expect(plan.extraGuides).toContain("poster");
  });

  it("routes vector, transparent layer/cutout, and upscaler models without conflicting styles", () => {
    const vector = buildPromptOptimizationPlan(
      "极简狐狸商品图标",
      makeTarget({
        modelId: "fal-unlimited-svg",
        modelName: "Unlimited SVG",
        canonicalModelId: "unlimited-svg",
        tags: ["vector-image"],
      }),
    );
    expect(vector.taskGuide).toBe("image-vector");
    expect(vector.extraGuides).not.toContain("product");
    expect(vector.styleGuide).toBeUndefined();

    const layered = buildPromptOptimizationPlan(
      "把桌面咖啡杯拆分成独立透明层",
      makeTarget({
        modelId: "comfyui:qwen-image-layered",
        modelName: "Qwen Image Layered",
        isEditMode: true,
        isComfyWorkflow: true,
        comfyOutputRoles: ["layer_stack"],
      }),
    );
    expect(layered.taskGuide).toBe("image-transparent-layer");
    expect(layered.styleGuide).toBeUndefined();

    const upscale = buildPromptOptimizationPlan(
      "增强皮肤和布料细节",
      makeTarget({
        modelId: "comfyui:z-image-turbo-2k-upscaler",
        modelName: "Z-Image Turbo 2K Upscaler",
        isEditMode: true,
        isComfyWorkflow: true,
        comfyCategory: "upscale",
      }),
    );
    expect(upscale.taskGuide).toBe("image-relight-upscale");
    expect(upscale.styleGuide).toBeUndefined();
  });

  it("routes Midjourney and SDXL models to their dedicated style cards", () => {
    const mj = buildPromptOptimizationPlan(
      "赛博朋克雨夜少女",
      makeTarget({
        modelId: "apimart-midjourney",
        modelName: "Midjourney",
        canonicalModelId: "midjourney",
        seriesId: "midjourney",
      }),
    );
    expect(mj.styleGuide).toBe("style-midjourney");

    const sdxl = buildPromptOptimizationPlan(
      "阳光草地上的柴犬",
      makeTarget({
        modelId: "comfyui:custom-sdxl",
        modelName: "My SDXL Workflow",
        canonicalModelId: undefined,
        seriesId: undefined,
        isComfyWorkflow: true,
        comfyModelRefs: ["juggernaut_sdxl_v9.safetensors"],
      }),
    );
    expect(sdxl.styleGuide).toBe("style-sdxl");
  });

  it("adds trailing full-canvas reference context in edit mode when enabled", () => {
    const withoutFull = buildPromptOptimizationPlan(
      "把桌面上的杯子换成陶瓷花瓶",
      makeTarget({
        isEditMode: true,
        hasCanvasSelection: true,
        includeFullCanvasRef: false,
        referenceLabels: ["@图1", "@图2"],
      }),
      { attachedImageCount: 2 },
    );
    const withFull = buildPromptOptimizationPlan(
      "把桌面上的杯子换成陶瓷花瓶",
      makeTarget({
        isEditMode: true,
        hasCanvasSelection: true,
        includeFullCanvasRef: true,
        referenceLabels: ["@图1", "@图2", "@图3"],
      }),
      { attachedImageCount: 3 },
    );

    expect(withFull.userPrompt).toContain("@图1");
    expect(withFull.userPrompt).toContain("@图2");
    expect(withFull.userPrompt).toContain("@图3");
    expect(withFull.systemPrompt).toContain("@图3");
    expect(withFull.systemPrompt.length).toBeGreaterThan(
      withoutFull.systemPrompt.length,
    );
  });
});

describe("cleanOptimizedPromptOutput", () => {
  it("strips code fences, label prefixes, and full-string wrapper quotes", () => {
    expect(
      cleanOptimizedPromptOutput("```text\n优化后的提示词：一只橘猫在窗台晒太阳\n```"),
    ).toBe("一只橘猫在窗台晒太阳");

    expect(
      cleanOptimizedPromptOutput('“编辑 @图1：把黑色外套换成浅灰羊毛大衣”'),
    ).toBe("编辑 @图1：把黑色外套换成浅灰羊毛大衣");
  });

  it("preserves legitimate inner quotes used for poster text", () => {
    const poster =
      '竖版音乐节海报，上方粗体标题“夏夜回声”，下方小字“2026.08.16”';
    expect(cleanOptimizedPromptOutput(poster)).toBe(poster);
  });
});
