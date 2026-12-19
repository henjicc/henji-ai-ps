import {
  COMMON_PROMPT_RULES,
  STYLE_GUIDE_TEXTS,
  TASK_GUIDE_TEXTS,
} from "./guides";
import type {
  PromptGuideId,
  PromptModelStyleId,
  PromptOptimizationPlan,
  PromptOptimizationTargetContext,
} from "./types";

const POSTER_CUE_RE =
  /[“"「『]|文字|标题|文案|标语|海报|封面|字体|排版|logo|\b(?:poster|banner|typography|headline|title|text|cover|flyer|lettering)\b/i;
const PRODUCT_CUE_RE =
  /商品|产品|电商|白底|包装|详情页|瓶身|礼盒|\b(?:product|e-?commerce|packaging|white background|studio shot|bottle)\b/i;
const CHARACTER_SHEET_CUE_RE =
  /三视图|组图|角色设定|设定图|表情表|多视图|正侧背|\b(?:character sheet|turnaround|three[- ]view|multi[- ]view|expression sheet)\b/i;
const LOCATION_CUE_RE =
  /标记|圈出|框选|箭头|涂鸦|红框|绿框|画圈|\b(?:circled|marked|arrow|red box|doodle|annotation)\b/i;

const NATURAL_INSTRUCTION_FAMILIES = [
  "nano-banana",
  "gpt-image",
  "seedream",
  "flux",
  "qwen-image",
  "qwen_image",
  "qwen image",
  "kling-image",
  "kling_image",
  "minimax-h3",
  "minimax_h3",
  "minimax-image",
  "moss-image",
  "moss_image",
  "moss image",
  "wan-2",
  "wan2",
  "hy-image",
  "mai-image",
  "grok-imagine",
  "muse-image",
  "z-image",
  "z_image",
  "recraft",
];

function collectNormalizedTokens(
  target: PromptOptimizationTargetContext,
): string[] {
  return [
    target.seriesId,
    target.canonicalModelId,
    target.modelId,
    target.modelName,
    ...(target.comfyModelRefs ?? []),
  ]
    .map((item) => item?.trim().toLowerCase() ?? "")
    .filter(Boolean);
}

function hasAnyToken(
  tokens: readonly string[],
  needles: readonly string[],
): boolean {
  return tokens.some((token) =>
    needles.some((needle) => token.includes(needle)),
  );
}

function resolveTaskGuide(
  target: PromptOptimizationTargetContext,
  tokens: readonly string[],
): PromptGuideId {
  const tags = new Set(target.tags ?? []);
  const comfyRoles = new Set(target.comfyOutputRoles ?? []);

  if (
    target.isVectorOutput ||
    comfyRoles.has("svg_vector") ||
    tags.has("vector-image") ||
    hasAnyToken(tokens, ["vector", "unlimited-svg"])
  ) {
    return "image-vector";
  }

  if (
    target.isUpscaleOrRelight ||
    target.comfyCategory === "upscale" ||
    tags.has("relighting") ||
    (tags.has("upscaling") && !tags.has("text-to-image")) ||
    hasAnyToken(tokens, ["upscaler", "upscale", "relight", "esrgan"])
  ) {
    return "image-relight-upscale";
  }

  if (
    target.isTransparentOutput ||
    comfyRoles.has("rgba_cutout") ||
    comfyRoles.has("layer_stack") ||
    (tags.has("transparent-background") && !tags.has("text-to-image")) ||
    hasAnyToken(tokens, [
      "background-removal",
      "background removal",
      "layered",
      "rmbg",
      "birefnet",
    ])
  ) {
    return "image-transparent-layer";
  }

  if (target.isEditMode) {
    return "image-edit";
  }

  if (target.referenceLabels.length > 0) {
    return "image-reference";
  }

  return "image";
}

function resolveExtraGuides(
  taskGuide: PromptGuideId,
  prompt: string,
): PromptGuideId[] {
  if (
    taskGuide === "image-relight-upscale" ||
    taskGuide === "image-transparent-layer"
  ) {
    return [];
  }
  const extras: PromptGuideId[] = [];
  if (POSTER_CUE_RE.test(prompt)) extras.push("poster");
  if (taskGuide !== "image-vector" && PRODUCT_CUE_RE.test(prompt)) {
    extras.push("product");
  }
  if (CHARACTER_SHEET_CUE_RE.test(prompt)) extras.push("character-sheet");
  if (LOCATION_CUE_RE.test(prompt)) extras.push("image-location");
  return extras.slice(0, 2);
}

function resolveStyleAndLanguage(
  target: PromptOptimizationTargetContext,
  taskGuide: PromptGuideId,
  tokens: readonly string[],
): { styleGuide?: PromptModelStyleId; forceEnglish: boolean } {
  const explicitEnglish = target.promptLanguage === "en";

  // Dedicated anime checkpoints (Anima 1.2 Turbo, Illustrious, Pony, NoobAI)
  if (hasAnyToken(tokens, ["anima", "illustrious", "noobai", "pony"])) {
    return { styleGuide: "style-anima-anime", forceEnglish: true };
  }

  // English-only aesthetic / photography models (Krea 2 Turbo / Krea 3)
  if (hasAnyToken(tokens, ["krea"])) {
    return { styleGuide: "style-english-natural", forceEnglish: true };
  }

  // Midjourney compact visual phrases
  if (hasAnyToken(tokens, ["midjourney"])) {
    return { styleGuide: "style-midjourney", forceEnglish: explicitEnglish };
  }

  // Graphic design & typography specialists (Ideogram 4.6 / Ming Image 0.2 Design)
  if (hasAnyToken(tokens, ["ideogram", "ming-image", "ming_image", "ming image"])) {
    const skipStyle =
      taskGuide === "image-vector" ||
      taskGuide === "image-relight-upscale" ||
      taskGuide === "image-transparent-layer";
    return {
      styleGuide: skipStyle ? undefined : "style-design-typography",
      forceEnglish: explicitEnglish,
    };
  }

  // Classic SDXL checkpoints
  if (hasAnyToken(tokens, ["sdxl", "majicmix"])) {
    return { styleGuide: "style-sdxl", forceEnglish: explicitEnglish };
  }

  // Modern natural-language instruction models
  const isSpecializedNonNaturalTask =
    taskGuide === "image-vector" ||
    taskGuide === "image-relight-upscale" ||
    taskGuide === "image-transparent-layer";

  if (explicitEnglish) {
    return {
      styleGuide: isSpecializedNonNaturalTask
        ? undefined
        : "style-english-natural",
      forceEnglish: true,
    };
  }

  if (hasAnyToken(tokens, NATURAL_INSTRUCTION_FAMILIES)) {
    return {
      styleGuide: isSpecializedNonNaturalTask
        ? undefined
        : "style-natural-instruction",
      forceEnglish: false,
    };
  }

  return { styleGuide: undefined, forceEnglish: false };
}

function buildReferenceSummary(
  target: PromptOptimizationTargetContext,
): string {
  if (target.referenceLabels.length === 0) {
    return "无参考图片";
  }
  const hasTrailingFullCanvas = Boolean(
    target.isEditMode &&
      target.includeFullCanvasRef &&
      target.referenceLabels.length >= 2,
  );
  const lastIdx = target.referenceLabels.length - 1;
  const items = target.referenceLabels.map((label, index) => {
    if (target.isEditMode && index === 0) {
      const scope = target.hasCanvasSelection
        ? "当前 Photoshop 选区画布"
        : "当前 Photoshop 画布";
      return `${label}（${scope}）`;
    }
    if (hasTrailingFullCanvas && index === lastIdx) {
      return `${label}（全图参考，红框标注了图1在全图中的位置）`;
    }
    const refIndex = target.isEditMode ? index : index + 1;
    return `${label}（参考图 ${refIndex}）`;
  });
  return `${target.referenceLabels.length} 张可用画面：${items.join("、")}`;
}

export function buildPromptOptimizationPlan(
  rawPrompt: string,
  target: PromptOptimizationTargetContext,
  options?: { attachedImageCount?: number },
): PromptOptimizationPlan {
  const prompt = rawPrompt.trim();
  const tokens = collectNormalizedTokens(target);
  const taskGuide = resolveTaskGuide(target, tokens);
  const extraGuides = resolveExtraGuides(taskGuide, prompt);
  const { styleGuide, forceEnglish } = resolveStyleAndLanguage(
    target,
    taskGuide,
    tokens,
  );

  const languageRule = forceEnglish
    ? "输出语言硬性要求：目标模型仅支持英文提示词，必须将用户意图精准转化为地道英文提示词输出，不得残留中文（除非用户在引号中明确要求画面内显示特定中文标题文字）。"
    : "输出语言要求：使用与用户原始提示词相同的语言（用户输入中文则输出中文，输入英文则输出英文）；画面内引号包裹的指定文字保持原样不变。";

  const referenceRule =
    target.referenceLabels.length > 0
      ? `引用标记要求：当前编辑器支持的引用标记为 ${target.referenceLabels.join("、")}。当提示词提及对应画面时，请直接使用并保留这些带 @ 前缀的精确标记（例如 ${target.referenceLabels[0]}），绝不要改写为其他编号格式。`
      : "";

  const visualRule =
    (options?.attachedImageCount ?? 0) > 0
      ? "视觉辅助要求：本次消息附带了当前画布/参考图的缩略图（按上述引用标记顺序排列）。请结合图片里实际可见的主体、构图、服饰与光线条件进行精准润色，不要凭空编造与画面矛盾的细节。"
      : "";

  const fullCanvasRule =
    target.isEditMode &&
    target.includeFullCanvasRef &&
    target.referenceLabels.length >= 2
      ? `全图参考规则：最后一张画面（${target.referenceLabels[target.referenceLabels.length - 1]}）是带红框定位标记的整幅原图参考，红框表示 ${target.referenceLabels[0]} 在全图中的位置。请结合全图的整体光线方向、环境色温、透视与服饰/背景上下文来润色局部编辑指令，使修改结果与周围画面自然衔接；但编辑对象和构图范围必须严格限定在 ${target.referenceLabels[0]} 局部区域内，切勿诱导模型缩回全图或重绘红框以外区域（插件发送时会自动附带防缩图技术说明，无需重复冗长的系统格式套话）。`
      : "";

  const systemParts = [
    "你是 Photoshop AI 图像插件的提示词优化专家。请严格遵循下面的写作指南与目标模型偏好，将用户的原始想法改写为可直接提交给目标图像模型的最终提示词。",
    "保留用户明确指定的主体、数量、动作、文字、风格、参考标记和修改范围，不擅自改变原意；输入简短时按指南补足具象细节，不要向用户提问。",
    "输出格式硬性要求：只输出最终提示词正文，不要任何解释、前言、标题、Markdown 代码块、编号列表或多个候选方案，也不要给整段正文套外层引号。",
    languageRule,
    referenceRule,
    fullCanvasRule,
    visualRule,
    COMMON_PROMPT_RULES,
    TASK_GUIDE_TEXTS[taskGuide],
    ...extraGuides.map((id) => TASK_GUIDE_TEXTS[id]),
    styleGuide ? STYLE_GUIDE_TEXTS[styleGuide] : "",
  ];

  const modeLabel = target.isEditMode ? "图片编辑（Edit）" : "图像生成（Generate）";
  const userLines = [
    `目标模型：${target.modelName}${target.isComfyWorkflow ? "（本地 ComfyUI 工作流）" : ""}`,
    `当前模式：${modeLabel}`,
    target.activeControlSummary ? `当前参数：${target.activeControlSummary}` : "",
    `可用画面：${buildReferenceSummary(target)}`,
    forceEnglish ? "语言提示：该模型仅支持英文提示词，请输出英文。" : "",
    "",
    "请将以下原始提示词优化为最终可直接提交的提示词：",
    prompt,
  ].filter((line, index, arr) => {
    if (line !== "") return true;
    return index > 0 && arr[index - 1] !== "";
  });

  return {
    taskGuide,
    extraGuides,
    styleGuide,
    forceEnglish,
    systemPrompt: systemParts.filter((part) => part.trim().length > 0).join("\n\n"),
    userPrompt: userLines.join("\n"),
  };
}

const LEADING_LABEL_RE =
  /^(?:优化后的提示词|最终提示词|润色后的提示词|提示词|Optimized\s+Prompt|Final\s+Prompt|Prompt)\s*[:：]\s*/i;

/**
 * Strip accidental wrappers (code fences, leading labels, full-string outer quotes)
 * while preserving legitimate inline quoted text inside the prompt.
 */
export function cleanOptimizedPromptOutput(raw: string): string {
  let text = raw.trim();
  if (!text) return "";

  const fenced = text.match(/^```(?:[a-z0-9_-]+)?\s*\n([\s\S]*?)\n```$/i);
  if (fenced) {
    text = fenced[1].trim();
  }

  text = text.replace(LEADING_LABEL_RE, "").trim();

  // Strip a single matching pair of outer quotes ONLY if the same quote char
  // does not appear inside the string (so inner poster copy quotes remain safe).
  const quotePairs: ReadonlyArray<[string, string]> = [
    ['"', '"'],
    ["“", "”"],
    ["「", "」"],
  ];
  for (const [open, close] of quotePairs) {
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
      const inner = text.slice(open.length, -close.length);
      if (!inner.includes(open) && !inner.includes(close)) {
        text = inner.trim();
        break;
      }
    }
  }

  return text;
}
