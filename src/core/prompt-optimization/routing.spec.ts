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
    expect(t2i.profileId).toBe("modern-bilingual");
    expect(t2i.forceEnglish).toBe(false);

    const ref = buildPromptOptimizationPlan(
      "让 @图1 穿上 @图2 的大衣",
      makeTarget({ referenceLabels: ["@图1", "@图2"] }),
    );
    expect(ref.taskGuide).toBe("image-reference");
    expect(ref.intent).toBe("multi_ref_composition");
    expect(ref.rewriteStrength).toBe("slot_bound");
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
    expect(edit.intent).toBe("targeted_edit");
    expect(edit.rewriteStrength).toBe("minimal_diff");
    expect(edit.userPrompt).toContain("@图1");
    expect(edit.systemPrompt.length).toBeGreaterThan(t2i.systemPrompt.length);
  });

  it("forces English Danbooru ordering for Anima 1.2 Turbo workflows", () => {
    const plan = buildPromptOptimizationPlan(
      "银发红瞳少女站在樱花树下回眸微笑",
      makeTarget({
        modelId: "comfyui:anima-1-2-turbo",
        modelName: "Anima 1.2 Turbo",
        canonicalModelId: undefined,
        seriesId: undefined,
        isComfyWorkflow: true,
        comfyModelRefs: ["anima-turbo-v1.2.safetensors"],
        comfyNodeClasses: ["AnimaLLLiteApply", "CLIPTextEncode"],
      }),
    );

    expect(plan.taskGuide).toBe("image");
    expect(plan.profileId).toBe("anima-anime");
    expect(plan.styleGuide).toBe("style-anima-anime");
    expect(plan.forceEnglish).toBe(true);
    expect(plan.supportsNegativePrompt).toBe(false);
    expect(plan.systemPrompt).toContain("Danbooru");
  });

  it("forces English natural photography with 350w/500t budget for Krea 2 Turbo and Krea 3", () => {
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
    expect(localKrea.profileId).toBe("krea-photo");
    expect(localKrea.styleGuide).toBe("style-english-natural");
    expect(localKrea.forceEnglish).toBe(true);
    expect(localKrea.supportsNegativePrompt).toBe(false);
    expect(localKrea.maxPromptWords).toBe(350);
    expect(localKrea.maxPromptTokens).toBe(500);
    expect(localKrea.systemPrompt).toContain("500");
    expect(localKrea.systemPrompt).toContain("权重括号");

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
    expect(cloudKrea.profileId).toBe("krea-photo");
    expect(cloudKrea.styleGuide).toBe("style-english-natural");
    expect(cloudKrea.forceEnglish).toBe(true);
    expect(cloudKrea.maxPromptWords).toBe(350);
    expect(cloudKrea.maxPromptTokens).toBe(500);
  });

  it("applies Z-Image Turbo positive-only and 504-token window constraints", () => {
    const plan = buildPromptOptimizationPlan(
      "上海雨后清晨的老弄堂街拍",
      makeTarget({
        modelId: "comfyui:z-image-turbo",
        modelName: "Z-Image Turbo",
        canonicalModelId: undefined,
        seriesId: undefined,
        isComfyWorkflow: true,
        comfyModelRefs: ["z_image_turbo_int8_convrot.safetensors"],
      }),
    );

    expect(plan.profileId).toBe("z-image-turbo");
    expect(plan.forceEnglish).toBe(false);
    expect(plan.supportsNegativePrompt).toBe(false);
    expect(plan.maxPromptWords).toBe(280);
    expect(plan.maxPromptTokens).toBe(504);
    expect(plan.systemPrompt).toContain("504");
    expect(plan.systemPrompt).toContain("否定");
  });

  it("handles Ming Image 0.2 Design typography, single transparent prefix, JSON preservation, and edit mode", () => {
    const posterPlan = buildPromptOptimizationPlan(
      '做一个音乐节海报，主标题"夏夜回声"',
      makeTarget({
        modelId: "comfyui:ming-image-0-2-design",
        modelName: "Ming Image 0.2 Design",
        canonicalModelId: undefined,
        seriesId: undefined,
        isComfyWorkflow: true,
        comfyNodeClasses: ["TextEncodeMingImageEdit"],
      }),
    );
    expect(posterPlan.profileId).toBe("ming-design");
    expect(posterPlan.styleGuide).toBe("style-design-typography");
    expect(posterPlan.extraGuides).toContain("poster");
    expect(posterPlan.expectJson).toBe(false);

    const transparentPlan = buildPromptOptimizationPlan(
      "透明背景的红色复古漆皮手提包贴纸素材",
      makeTarget({
        modelId: "comfyui:ming-image-0-2-design",
        modelName: "Ming Image 0.2 Design",
        canonicalModelId: undefined,
        seriesId: undefined,
        isComfyWorkflow: true,
        isTransparentOutput: true,
      }),
    );
    expect(transparentPlan.profileId).toBe("ming-design");
    expect(transparentPlan.systemPrompt).toContain("带透明通道，4通道RGBA图像");

    const jsonInput = JSON.stringify({
      canvas_settings: { width: 1024, height: 1024 },
      layers: [{ type: "text", content: "SUMMER" }],
    });
    const jsonPlan = buildPromptOptimizationPlan(
      jsonInput,
      makeTarget({
        modelId: "comfyui:ming-image-0-2-design",
        modelName: "Ming Image 0.2 Design",
        canonicalModelId: undefined,
        seriesId: undefined,
        isComfyWorkflow: true,
      }),
    );
    expect(jsonPlan.profileId).toBe("ming-design");
    expect(jsonPlan.intent).toBe("precise_control");
    expect(jsonPlan.rewriteStrength).toBe("light_polish");
    expect(jsonPlan.expectJson).toBe(true);

    const editPlan = buildPromptOptimizationPlan(
      jsonInput,
      makeTarget({
        modelId: "comfyui:ming-image-0-2-design",
        modelName: "Ming Image 0.2 Design",
        canonicalModelId: undefined,
        seriesId: undefined,
        isComfyWorkflow: true,
        isEditMode: true,
        referenceLabels: ["@图1"],
      }),
    );
    expect(editPlan.expectJson).toBe(false);
    expect(editPlan.intent).toBe("targeted_edit");
  });

  it("routes FLUX.2 [klein] to narrative expansion without built-in enhancer suppression", () => {
    const kieKlein = buildPromptOptimizationPlan(
      "雨夜霓虹咖啡馆",
      makeTarget({
        modelId: "kie-flux-3-klein",
        modelName: "FLUX 3 Klein",
        canonicalModelId: "flux-3-klein",
        seriesId: "flux",
        hasBuiltinPromptEnhancer: false,
      }),
    );
    expect(kieKlein.profileId).toBe("flux-klein");
    expect(kieKlein.hasBuiltinPromptEnhancer).toBe(false);
    expect(kieKlein.rewriteStrength).toBe("guided_expansion");
    expect(kieKlein.supportsNegativePrompt).toBe(false);
    expect(kieKlein.systemPrompt).toContain("叙事散文");

    const apimartKlein = buildPromptOptimizationPlan(
      "雨夜霓虹咖啡馆",
      makeTarget({
        modelId: "apimart-flux-3-image",
        modelName: "FLUX 3",
        canonicalModelId: "flux-3",
        seriesId: "flux",
        selectedVariant: "klein",
      }),
    );
    expect(apimartKlein.profileId).toBe("flux-klein");

    const apimartStandard = buildPromptOptimizationPlan(
      "雨夜霓虹咖啡馆",
      makeTarget({
        modelId: "apimart-flux-3-image",
        modelName: "FLUX 3",
        canonicalModelId: "flux-3",
        seriesId: "flux",
        selectedVariant: "standard",
      }),
    );
    expect(apimartStandard.profileId).toBe("flux-modern");
  });

  it("prevents vector/upscale/erase misrouting for multimodal raster and specialized tools", () => {
    // Regression: multimodal raster models carrying `"vector-image"` in SDK tags must NOT route to image-vector.
    const gptRaster = buildPromptOptimizationPlan(
      "木桌上的冰美式咖啡写真",
      makeTarget({
        modelId: "apimart-gpt-image-2-6",
        modelName: "GPT Image 2.6",
        canonicalModelId: "gpt-image-2.6",
        seriesId: "gpt-image",
        tags: [
          "text-to-image",
          "image-to-image",
          "transparent-background",
          "vector-image",
        ],
      }),
    );
    expect(gptRaster.taskGuide).toBe("image");
    expect(gptRaster.profileId).toBe("modern-bilingual");

    const nbRaster = buildPromptOptimizationPlan(
      "极简客厅日光摄影",
      makeTarget({
        modelId: "fal-nano-banana-3",
        modelName: "Nano Banana 3",
        canonicalModelId: "nano-banana-3",
        seriesId: "nano-banana",
        tags: [
          "text-to-image",
          "image-to-image",
          "transparent-background",
          "upscaling",
          "vector-image",
        ],
      }),
    );
    expect(nbRaster.taskGuide).toBe("image");
    expect(nbRaster.profileId).toBe("modern-bilingual");

    // Explicit SVG output still routes to image-vector.
    const nbSvg = buildPromptOptimizationPlan(
      "极简几何山峰图标",
      makeTarget({
        modelId: "fal-nano-banana-3",
        modelName: "Nano Banana 3",
        canonicalModelId: "nano-banana-3",
        seriesId: "nano-banana",
        tags: ["text-to-image", "image-to-image", "vector-image"],
        isVectorOutput: true,
      }),
    );
    expect(nbSvg.taskGuide).toBe("image-vector");
    expect(nbSvg.profileId).toBe("vector-svg");

    // Recraft raster stays raster, while Recraft vector and Ideogram vector route to vector-svg.
    const recraftRaster = buildPromptOptimizationPlan(
      "极简木质家具展厅",
      makeTarget({
        modelId: "fal-recraft-v4-1-flash-v2",
        modelName: "Recraft V4.1 Flash V2",
        canonicalModelId: "recraft-v4.1-flash-v2",
        seriesId: "recraft",
        tags: ["text-to-image"],
      }),
    );
    expect(recraftRaster.taskGuide).toBe("image");
    expect(recraftRaster.profileId).toBe("modern-bilingual");

    const recraftVector = buildPromptOptimizationPlan(
      "咖啡品牌徽标",
      makeTarget({
        modelId: "fal-recraft-v4-1-vector",
        modelName: "Recraft V4.1 Vector",
        canonicalModelId: "recraft-v4.1-vector",
        seriesId: "recraft",
        tags: ["text-to-image", "vector-image"],
      }),
    );
    expect(recraftVector.taskGuide).toBe("image-vector");
    expect(recraftVector.profileId).toBe("vector-svg");

    const ideogramVector = buildPromptOptimizationPlan(
      "极简火箭图标",
      makeTarget({
        modelId: "fal-ideogram-vector",
        modelName: "Ideogram Vector",
        canonicalModelId: "ideogram-vector",
        seriesId: "ideogram",
        tags: ["text-to-image", "image-to-image", "vector-image"],
      }),
    );
    expect(ideogramVector.taskGuide).toBe("image-vector");
    expect(ideogramVector.profileId).toBe("vector-svg");

    // Erase tool must NOT route to flux-* profile.
    const fluxErase = buildPromptOptimizationPlan(
      "移除背景电线杆",
      makeTarget({
        modelId: "fal-flux-pro-erase",
        modelName: "Flux Pro Erase",
        canonicalModelId: "flux-pro-erase",
        seriesId: undefined,
        isEditMode: true,
        referenceLabels: ["@图1"],
      }),
    );
    expect(fluxErase.profileId).not.toBe("flux-modern");
    expect(fluxErase.profileId).not.toBe("flux-klein");
    expect(fluxErase.profileId).toBe("modern-bilingual");

    // Ideogram Upscale must NOT route to ideogram-4-6 profile.
    const ideogramUpscale = buildPromptOptimizationPlan(
      "增强织物与皮肤纹理",
      makeTarget({
        modelId: "fal-ai-ideogram-upscale",
        modelName: "Ideogram",
        canonicalModelId: "ideogram-upscale",
        seriesId: undefined,
        tags: ["upscaling"],
        isEditMode: true,
        referenceLabels: ["@图1"],
      }),
    );
    expect(ideogramUpscale.taskGuide).toBe("image-relight-upscale");
    expect(ideogramUpscale.profileId).toBe("relight-upscale");
    expect(ideogramUpscale.styleGuide).toBeUndefined();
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
    expect(vector.profileId).toBe("vector-svg");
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
    expect(layered.profileId).toBe("qwen-image");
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
    expect(upscale.profileId).toBe("relight-upscale");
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
    expect(mj.profileId).toBe("midjourney");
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
    expect(sdxl.profileId).toBe("sdxl");
    expect(sdxl.styleGuide).toBe("style-sdxl");
    expect(sdxl.supportsNegativePrompt).toBe(true);
  });

  it("adds trailing full-canvas reference context and anti-zoom-out lock in edit mode when enabled", () => {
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

    expect(withFull.intent).toBe("targeted_edit");
    expect(withFull.rewriteStrength).toBe("minimal_diff");
    expect(withFull.userPrompt).toContain("@图1");
    expect(withFull.userPrompt).toContain("@图2");
    expect(withFull.userPrompt).toContain("@图3");
    expect(withFull.systemPrompt).toContain("@图3");
    expect(withFull.systemPrompt).toContain("锁定");
    expect(withFull.systemPrompt.length).toBeGreaterThan(
      withoutFull.systemPrompt.length,
    );
  });
});

describe("cleanOptimizedPromptOutput", () => {
  it("strips code fences, label prefixes, and full-string wrapper quotes", () => {
    expect(
      cleanOptimizedPromptOutput(
        "```text\n优化后的提示词：一只橘猫在窗台晒太阳\n```",
      ),
    ).toBe("一只橘猫在窗台晒太阳");

    expect(
      cleanOptimizedPromptOutput("“编辑 @图1：把黑色外套换成浅灰羊毛大衣”"),
    ).toBe("编辑 @图1：把黑色外套换成浅灰羊毛大衣");
  });

  it("preserves legitimate inner quotes used for poster text", () => {
    const poster =
      '竖版音乐节海报，上方粗体标题“夏夜回声”，下方小字“2026.08.16”';
    expect(cleanOptimizedPromptOutput(poster)).toBe(poster);
  });

  it("cleanly extracts valid JSON from fences or surrounding prose when expectJson is true", () => {
    const fencedJson =
      '以下为规范化后的 JSON：\n```json\n{"canvas_settings":{"width":1024},"layers":[{"text":"夏夜 \\"回声\\""}]}\n```\n请直接使用。';
    expect(cleanOptimizedPromptOutput(fencedJson, { expectJson: true })).toBe(
      '{"canvas_settings":{"width":1024},"layers":[{"text":"夏夜 \\"回声\\""}]}',
    );

    const proseWrappedJson =
      '最终提示词：{"canvas_settings":{"bg":"#0A192F"},"layers":[{"note":"brace {ok}"}]} 以上完成';
    expect(
      cleanOptimizedPromptOutput(proseWrappedJson, { expectJson: true }),
    ).toBe(
      '{"canvas_settings":{"bg":"#0A192F"},"layers":[{"note":"brace {ok}"}]}',
    );
  });
});
