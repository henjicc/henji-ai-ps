import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildPromptOptimizationPlan,
  classifyPromptIntent,
  detectActiveComfyPromptEnhancers,
  resolveRewriteStrength,
  type ComfyWorkflowEnhancerInput,
  type ComfyWorkflowNodeLike,
  type PromptOptimizationTargetContext,
} from "./index";

const TEMPLATES_DIR = path.resolve(
  __dirname,
  "../../../installer/assets/templates",
);

function loadTemplatePrompt(
  fileName: string,
): Record<string, ComfyWorkflowNodeLike> {
  const fullPath = path.join(TEMPLATES_DIR, fileName);
  return JSON.parse(readFileSync(fullPath, "utf8")) as Record<
    string,
    ComfyWorkflowNodeLike
  >;
}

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

describe("prompt intent classification and rewrite strength", () => {
  it("classifies brief abstract concepts as creative_concept with guided_expansion", () => {
    const target = makeTarget();
    for (const brief of ["赛博朋克猫", "夏日柠檬茶海报", "孤独的宇航员"]) {
      const plan = buildPromptOptimizationPlan(brief, target);
      expect(plan.intent).toBe("creative_concept");
      expect(plan.rewriteStrength).toBe("guided_expansion");
    }
  });

  it("downgrades creative_concept to structured_brief when a built-in prompt enhancer is active", () => {
    const target = makeTarget({
      modelId: "fal-ideogram-4-6",
      modelName: "Ideogram 4.6",
      canonicalModelId: "ideogram-4.6",
      seriesId: "ideogram",
      hasBuiltinPromptEnhancer: true,
      builtinEnhancerKind: "ideogram-magic-prompt",
    });
    const plan = buildPromptOptimizationPlan("夏日柠檬茶海报", target);
    expect(plan.intent).toBe("creative_concept");
    expect(plan.rewriteStrength).toBe("structured_brief");
    expect(plan.hasBuiltinPromptEnhancer).toBe(true);
    expect(plan.builtinEnhancerKind).toBe("ideogram-magic-prompt");
    expect(plan.systemPrompt).toContain("structured_brief");
  });

  it("classifies high-density specs, hex colors, multi-quotes, and JSON as precise_control with light_polish", () => {
    const target = makeTarget();

    const hexPrompt = "极简品牌主视觉，主色调 #0F172A，点缀色 #38BDF8，居中几何徽标";
    expect(classifyPromptIntent(hexPrompt, target)).toBe("precise_control");
    expect(
      resolveRewriteStrength("precise_control", {
        hasBuiltinPromptEnhancer: false,
      }),
    ).toBe("light_polish");

    const multiQuotePrompt =
      '竖版商业海报，主标题"夏夜回声"，底部副标题"2026.08.16 上海"，简洁留白';
    const quotePlan = buildPromptOptimizationPlan(multiQuotePrompt, target);
    expect(quotePlan.intent).toBe("precise_control");
    expect(quotePlan.rewriteStrength).toBe("light_polish");
    expect(quotePlan.systemPrompt).toContain("light_polish");

    const densePrompt =
      "一位穿着米白色亚麻风衣的年轻女性站在极简混凝土美术馆走廊左侧，采用 85mm 镜头中景平视构图，左侧落地窗柔和自然侧光照亮面部与衣褶，浅景深虚化背景，整体低饱和暖灰配色，保留真实皮肤肌理与自然织物纹理，不添加任何多余人物或文字。";
    const densePlan = buildPromptOptimizationPlan(densePrompt, target);
    expect(densePlan.intent).toBe("precise_control");
    expect(densePlan.rewriteStrength).toBe("light_polish");

    const jsonPrompt = JSON.stringify({
      canvas_settings: { width: 1024, height: 1024, background: "#0A192F" },
      layers: [{ type: "text", content: "SUMMER SALE" }],
    });
    expect(classifyPromptIntent(jsonPrompt, target)).toBe("precise_control");
  });

  it("classifies single-canvas edit (including trailing red-box full-canvas ref) as targeted_edit + minimal_diff", () => {
    const singleEdit = buildPromptOptimizationPlan(
      "把桌面上的咖啡杯换成陶瓷花瓶",
      makeTarget({
        isEditMode: true,
        hasCanvasSelection: true,
        includeFullCanvasRef: true,
        referenceLabels: ["@图1", "@图2"],
      }),
    );
    expect(singleEdit.intent).toBe("targeted_edit");
    expect(singleEdit.rewriteStrength).toBe("minimal_diff");
    expect(singleEdit.systemPrompt).toContain("@图1");
    expect(singleEdit.systemPrompt).toContain("@图2");

    // High-precision edit stacks strict preservation while staying minimal_diff.
    const preciseEdit = buildPromptOptimizationPlan(
      '仅修改 @图1 招牌主色为 #1E3A8A，主标题改为"咖啡工坊"，副标题改为"EST. 2026"，其余保持不变',
      makeTarget({
        isEditMode: true,
        referenceLabels: ["@图1"],
      }),
    );
    expect(preciseEdit.intent).toBe("targeted_edit");
    expect(preciseEdit.rewriteStrength).toBe("minimal_diff");
    expect(preciseEdit.systemPrompt).toContain("严禁擅自增删");
  });

  it("classifies multi-reference composition as multi_ref_composition + slot_bound", () => {
    const editMultiRef = buildPromptOptimizationPlan(
      "让 @图1 的人物穿上 @图2 的米色风衣并站在室内窗边",
      makeTarget({
        isEditMode: true,
        includeFullCanvasRef: true,
        referenceLabels: ["@图1", "@图2", "@图3"],
      }),
    );
    expect(editMultiRef.intent).toBe("multi_ref_composition");
    expect(editMultiRef.rewriteStrength).toBe("slot_bound");
    expect(editMultiRef.systemPrompt).toContain("slot_bound");

    const genMultiRef = buildPromptOptimizationPlan(
      "参考 @图1 的人物身份和 @图2 的机能夹克生成街头半身像",
      makeTarget({
        isEditMode: false,
        referenceLabels: ["@图1", "@图2"],
      }),
    );
    expect(genMultiRef.intent).toBe("multi_ref_composition");
    expect(genMultiRef.rewriteStrength).toBe("slot_bound");
  });
});

describe("detectActiveComfyPromptEnhancers", () => {
  it("detects Ideogram46MagicPrompt in 03-ideogram-4.6 and restores expansion when bypassed", () => {
    const prompt = loadTemplatePrompt("03-ideogram-4.6.api.json");
    const activePkg: ComfyWorkflowEnhancerInput = {
      prompt,
      binding: {
        inputs: {
          prompt: { nodeId: "1", field: "media", kind: "super_loader" },
        },
        outputs: [{ nodeId: "28" }],
      },
    };

    const detected = detectActiveComfyPromptEnhancers(activePkg);
    expect(detected.hasBuiltinPromptEnhancer).toBe(true);
    expect(detected.builtinEnhancerKind).toBe("ideogram-magic-prompt");
    expect(detected.activeRewriters).toEqual(["Ideogram46MagicPrompt"]);
    expect(detected.hasEffectiveNegativePrompt).toBe(false);

    const activePlan = buildPromptOptimizationPlan(
      "夏日柠檬茶促销海报",
      makeTarget({
        modelId: "comfyui:ideogram-4-6",
        modelName: "Ideogram 4.6",
        canonicalModelId: undefined,
        seriesId: undefined,
        isComfyWorkflow: true,
        comfyNodeClasses: detected.nodeClasses,
        comfyActiveRewriters: detected.activeRewriters,
        hasBuiltinPromptEnhancer: detected.hasBuiltinPromptEnhancer,
        builtinEnhancerKind: detected.builtinEnhancerKind,
        supportsNegativePrompt: detected.hasEffectiveNegativePrompt,
      }),
    );
    expect(activePlan.profileId).toBe("ideogram-4-6");
    expect(activePlan.hasBuiltinPromptEnhancer).toBe(true);
    expect(activePlan.builtinEnhancerKind).toBe("ideogram-magic-prompt");
    expect(activePlan.rewriteStrength).toBe("structured_brief");

    // Bypass node 9 (Ideogram46MagicPrompt) by wiring CLIPTextEncode (node 10) directly to SuperLoader slot 1.
    const bypassedPrompt = structuredClone(prompt);
    bypassedPrompt["10"].inputs = {
      ...bypassedPrompt["10"].inputs,
      text: ["1", 1],
    };
    const bypassed = detectActiveComfyPromptEnhancers({
      ...activePkg,
      prompt: bypassedPrompt,
    });
    expect(bypassed.hasBuiltinPromptEnhancer).toBe(false);
    expect(bypassed.builtinEnhancerKind).toBeUndefined();
    expect(bypassed.activeRewriters).toEqual([]);

    const bypassedPlan = buildPromptOptimizationPlan(
      "夏日柠檬茶促销海报",
      makeTarget({
        modelId: "comfyui:ideogram-4-6",
        modelName: "Ideogram 4.6",
        canonicalModelId: undefined,
        seriesId: undefined,
        isComfyWorkflow: true,
        comfyNodeClasses: bypassed.nodeClasses,
        comfyActiveRewriters: bypassed.activeRewriters,
        hasBuiltinPromptEnhancer: bypassed.hasBuiltinPromptEnhancer,
        builtinEnhancerKind: bypassed.builtinEnhancerKind,
        supportsNegativePrompt: bypassed.hasEffectiveNegativePrompt,
      }),
    );
    expect(bypassedPlan.hasBuiltinPromptEnhancer).toBe(false);
    expect(bypassedPlan.rewriteStrength).toBe("guided_expansion");
  });

  it("evaluates effective negative prompt accurately for Qwen 2.1 Turbo (CFG=1) vs MOSS Image (CFG=2.5/4.0)", () => {
    const qwenPrompt = loadTemplatePrompt("04-qwen-image-2.1-turbo.api.json");
    const qwenResult = detectActiveComfyPromptEnhancers({
      prompt: qwenPrompt,
      binding: {
        inputs: {
          prompt: { nodeId: "1", field: "media", kind: "super_loader" },
          negativePrompt: { nodeId: "13", field: "negative_prompt" },
        },
        outputs: [{ nodeId: "24" }],
      },
    });
    expect(qwenResult.hasBuiltinPromptEnhancer).toBe(false);
    expect(qwenResult.hasEffectiveNegativePrompt).toBe(false);

    const mossPrompt = loadTemplatePrompt("06-moss-image.api.json");
    const mossResult = detectActiveComfyPromptEnhancers({
      prompt: mossPrompt,
      binding: {
        inputs: {
          prompt: { nodeId: "1", field: "media", kind: "super_loader" },
          negativePrompt: { nodeId: "8", field: "text" },
        },
        outputs: [{ nodeId: "23" }],
      },
    });
    expect(mossResult.hasBuiltinPromptEnhancer).toBe(false);
    expect(mossResult.hasEffectiveNegativePrompt).toBe(true);
  });

  it("prunes static boolean ComfySwitchNode branches, isolates SuperLoader text slot, and detects layout/zeroed negative", () => {
    const buildGraph = (enableEnhancer: boolean): ComfyWorkflowEnhancerInput => ({
      prompt: {
        "1": {
          class_type: "HenjiccSuperLoader",
          inputs: { media: '{"version":1,"items":[],"prompt":[]}' },
        },
        // Decoy image branch on slot 0 should NEVER be treated as prompt path.
        "2": {
          class_type: "PromptEnhance",
          inputs: { image: ["1", 0] },
        },
        "3": {
          class_type: "TextGenerateV2",
          inputs: { prompt: ["1", 1] },
        },
        "4": {
          class_type: "ComfySwitchNode",
          inputs: {
            switch: enableEnhancer,
            on_false: ["1", 1],
            on_true: ["3", 0],
          },
        },
        "5": {
          class_type: "Flux3LayoutPrompt",
          inputs: { prompt: ["4", 0] },
        },
        "6": {
          class_type: "CLIPTextEncode",
          inputs: { text: ["5", 0] },
        },
        "7": {
          class_type: "CLIPTextEncode",
          inputs: { text: "blurry" },
        },
        "8": {
          class_type: "ConditioningZeroOut",
          inputs: { conditioning: ["7", 0] },
        },
        "9": {
          class_type: "KSampler",
          inputs: {
            positive: ["6", 0],
            negative: ["8", 0],
            image_ref: ["2", 0],
            cfg: 7,
          },
        },
        "10": {
          class_type: "HenjiccOutput",
          inputs: { images: ["9", 0] },
        },
      },
      binding: {
        inputs: {
          prompt: { nodeId: "1", field: "media", kind: "super_loader" },
          negativePrompt: { nodeId: "7", field: "text" },
        },
        outputs: [{ nodeId: "10" }],
      },
    });

    const disabled = detectActiveComfyPromptEnhancers(buildGraph(false));
    expect(disabled.hasBuiltinPromptEnhancer).toBe(false);
    expect(disabled.activeRewriters).toEqual([]);
    expect(disabled.activeLayoutNodes).toEqual(["Flux3LayoutPrompt"]);
    // Negative prompt passes through ConditioningZeroOut so it is inactive despite cfg=7.
    expect(disabled.hasEffectiveNegativePrompt).toBe(false);

    const enabled = detectActiveComfyPromptEnhancers(buildGraph(true));
    expect(enabled.hasBuiltinPromptEnhancer).toBe(true);
    expect(enabled.builtinEnhancerKind).toBe("generic-enhancer");
    expect(enabled.activeRewriters).toEqual(["TextGenerateV2"]);
    expect(enabled.activeLayoutNodes).toEqual(["Flux3LayoutPrompt"]);
  });
});
