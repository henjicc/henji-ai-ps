import { COMMON_PROMPT_RULES, TASK_GUIDE_TEXTS } from "./guides";
import {
  analyzePromptIntent,
  buildRewriteStrengthGuidance,
  resolveRewriteStrength,
} from "./intent";
import {
  collectNormalizedTokens,
  formatModelProfileGuidance,
  isPureVectorTarget,
  isTransparentTarget,
  isUpscaleOrRelightTarget,
  profileForbidsJson,
  resolveModelPromptProfile,
} from "./profiles";
import type {
  BuiltinPromptEnhancerKind,
  ModelPromptProfile,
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

function resolveTaskGuide(
  target: PromptOptimizationTargetContext,
  tokens: readonly string[],
): PromptGuideId {
  if (isPureVectorTarget(target, tokens)) {
    return "image-vector";
  }

  if (isUpscaleOrRelightTarget(target, tokens)) {
    return "image-relight-upscale";
  }

  if (isTransparentTarget(target, tokens)) {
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

function resolveLegacyStyleGuide(
  profile: ModelPromptProfile,
  taskGuide: PromptGuideId,
  forceEnglish: boolean,
): PromptModelStyleId | undefined {
  if (
    taskGuide === "image-vector" ||
    taskGuide === "image-relight-upscale" ||
    taskGuide === "image-transparent-layer"
  ) {
    return undefined;
  }
  if (
    forceEnglish &&
    !profile.forceEnglish &&
    profile.id === "modern-bilingual"
  ) {
    return "style-english-natural";
  }
  return profile.legacyStyleGuide;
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

function buildLengthBudgetRule(
  maxPromptWords?: number,
  maxPromptTokens?: number,
): string {
  if (maxPromptWords !== undefined && maxPromptTokens !== undefined) {
    return `篇幅上限约束：目标模型存在长度窗口限制，请将最终提示词严格控制在约 ${maxPromptWords} 词 / ${maxPromptTokens} tokens 以内，避免超出窗口被静默截断。`;
  }
  if (maxPromptWords !== undefined) {
    return `篇幅上限约束：请将最终提示词严格控制在约 ${maxPromptWords} 词以内，避免超出窗口被静默截断。`;
  }
  if (maxPromptTokens !== undefined) {
    return `篇幅上限约束：请将最终提示词严格控制在约 ${maxPromptTokens} tokens 以内，避免超出窗口被静默截断。`;
  }
  return "";
}

export function buildPromptOptimizationPlan(
  rawPrompt: string,
  target: PromptOptimizationTargetContext,
  options?: { attachedImageCount?: number },
): PromptOptimizationPlan {
  const prompt = rawPrompt.trim();
  const tokens = collectNormalizedTokens(target);
  const taskGuide = resolveTaskGuide(target, tokens);
  const profile = resolveModelPromptProfile(target, taskGuide, tokens);
  const forceEnglish = profile.forceEnglish || target.promptLanguage === "en";
  const hasBuiltinPromptEnhancer = Boolean(target.hasBuiltinPromptEnhancer);
  const builtinEnhancerKind: BuiltinPromptEnhancerKind | undefined =
    hasBuiltinPromptEnhancer
      ? (target.builtinEnhancerKind ?? "generic-enhancer")
      : undefined;
  const supportsNegativePrompt =
    target.supportsNegativePrompt ?? profile.supportsNegativePromptDefault;
  const maxPromptWords = target.maxPromptWords ?? profile.maxPromptWords;
  const maxPromptTokens = target.maxPromptTokens ?? profile.maxPromptTokens;

  const intentAnalysis = analyzePromptIntent(prompt, target);
  const rewriteStrength = resolveRewriteStrength(
    intentAnalysis.intent,
    { hasBuiltinPromptEnhancer },
    profile,
  );
  const expectJson = Boolean(
    intentAnalysis.isJsonInput &&
      !target.isEditMode &&
      !profileForbidsJson(profile, hasBuiltinPromptEnhancer),
  );
  const extraGuides = resolveExtraGuides(taskGuide, prompt);
  const styleGuide = resolveLegacyStyleGuide(profile, taskGuide, forceEnglish);

  const outputFormatRule = expectJson
    ? "输出格式硬性要求：用户输入已是结构化 JSON 协议，请直接输出单个合法 JSON 对象/数组正文，不要任何解释、前言、后语或 Markdown 代码块围栏。"
    : "输出格式硬性要求：只输出最终提示词正文，不要任何解释、前言、标题、Markdown 代码块、编号列表或多个候选方案，也不要给整段正文套外层引号。";

  const languageRule = forceEnglish
    ? "输出语言硬性要求：目标模型仅支持英文提示词，必须将用户意图精准转化为地道英文提示词输出，不得残留中文（除非用户在引号中明确要求画面内显示特定中文标题文字）。"
    : "输出语言要求：使用与用户原始提示词相同的语言（用户输入中文则输出中文，输入英文则输出英文）；画面内引号包裹的指定文字保持原样不变。";

  const referenceRule =
    target.referenceLabels.length > 0
      ? `引用标记要求：当前编辑器支持的引用标记为 ${target.referenceLabels.join("、")}。当提示词提及对应画面时，请直接使用并保留这些带 @ 前缀的精确标记（例如 ${target.referenceLabels[0]}），绝不要改写为其他编号格式。`
      : "";

  const fullCanvasRule =
    target.isEditMode &&
    target.includeFullCanvasRef &&
    target.referenceLabels.length >= 2
      ? `全图参考规则：最后一张画面（${target.referenceLabels[target.referenceLabels.length - 1]}）是带红框定位标记的整幅原图参考，红框表示 ${target.referenceLabels[0]} 在全图中的位置。请结合全图的整体光线方向、环境色温、透视与服饰/背景上下文来润色局部编辑指令，使修改结果与周围画面自然衔接；但编辑对象和构图范围必须严格限定在 ${target.referenceLabels[0]} 局部区域内，切勿诱导模型缩回全图或重绘红框以外区域（插件发送时会自动附带防缩图技术说明，无需重复冗长的系统格式套话）。`
      : "";

  const visualRule =
    (options?.attachedImageCount ?? 0) > 0
      ? "视觉辅助要求：本次消息附带了当前画布/参考图的缩略图（按上述引用标记顺序排列）。请结合图片里实际可见的主体、构图、服饰与光线条件进行精准润色，不要凭空编造与画面矛盾的细节。"
      : "";

  const negativePromptRule = !supportsNegativePrompt
    ? "正向表述硬性约束：当前目标模型/工作流未启用负向提示词通道，请全部用正向语言描述画面中应呈现或保持的内容，禁止在正文或结尾堆砌“不要……/无……/no ...”否定词清单。"
    : "";

  const lengthBudgetRule = buildLengthBudgetRule(
    maxPromptWords,
    maxPromptTokens,
  );

  const rewriteGuidance = buildRewriteStrengthGuidance(
    intentAnalysis,
    rewriteStrength,
    target,
    hasBuiltinPromptEnhancer,
    builtinEnhancerKind,
  );

  const profileGuidance = formatModelProfileGuidance(profile, {
    target,
    prompt,
    forceEnglish,
    hasBuiltinPromptEnhancer,
    expectJson,
  });

  const systemParts = [
    "你是 Photoshop AI 图像插件的提示词优化专家。请严格遵循下面的改写强度、写作指南与目标模型协议，将用户的原始输入优化为可直接提交给目标图像模型的最终提示词。",
    "严格尊重用户的核心意图与控制精度：不擅自篡改主体、数量、动作、引号原文、Hex 色值、参考标记或修改范围，不要向用户提问。",
    outputFormatRule,
    languageRule,
    referenceRule,
    fullCanvasRule,
    visualRule,
    negativePromptRule,
    lengthBudgetRule,
    rewriteGuidance,
    COMMON_PROMPT_RULES,
    TASK_GUIDE_TEXTS[taskGuide],
    ...extraGuides.map((id) => TASK_GUIDE_TEXTS[id]),
    profileGuidance,
  ];

  const modeLabel = target.isEditMode
    ? "图片编辑（Edit）"
    : "图像生成（Generate）";
  const modelDisplay = [
    target.modelName,
    target.selectedVariant ? `(${target.selectedVariant})` : "",
    target.isComfyWorkflow ? "（本地 ComfyUI 工作流）" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const userLines = [
    `目标模型：${modelDisplay}`,
    `当前模式：${modeLabel}`,
    target.activeControlSummary ? `当前参数：${target.activeControlSummary}` : "",
    `可用画面：${buildReferenceSummary(target)}`,
    forceEnglish ? "语言提示：该模型仅支持英文提示词，请输出英文。" : "",
    hasBuiltinPromptEnhancer
      ? "内置增强提示：目标模型/工作流内置提示词扩写能力，请保持精炼结构化，避免过度展开或伪造 JSON。"
      : "",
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
    systemPrompt: systemParts
      .filter((part) => part.trim().length > 0)
      .join("\n\n"),
    userPrompt: userLines.join("\n"),
    intent: intentAnalysis.intent,
    rewriteStrength,
    profileId: profile.id,
    hasBuiltinPromptEnhancer,
    builtinEnhancerKind,
    supportsNegativePrompt,
    maxPromptWords,
    maxPromptTokens,
    expectJson,
  };
}

const LEADING_LABEL_RE =
  /^(?:优化后的提示词|最终提示词|润色后的提示词|提示词|Optimized\s+Prompt|Final\s+Prompt|Prompt)\s*[:：]\s*/i;

function tryParseJsonObjectOrArray(candidate: string): string | null {
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null) {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

function extractBalancedJson(text: string): string | null {
  for (let start = 0; start < text.length; start += 1) {
    const open = text[start];
    if (open !== "{" && open !== "[") continue;

    const stack: string[] = [open === "{" ? "}" : "]"];
    let inString = false;
    let escaped = false;

    for (let i = start + 1; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        stack.push("}");
      } else if (ch === "[") {
        stack.push("]");
      } else if (ch === "}" || ch === "]") {
        if (stack[stack.length - 1] !== ch) break;
        stack.pop();
        if (stack.length === 0) {
          const slice = text.slice(start, i + 1);
          const valid = tryParseJsonObjectOrArray(slice);
          if (valid) return valid;
          break;
        }
      }
    }
  }
  return null;
}

/**
 * Strip accidental wrappers (code fences, leading labels, full-string outer quotes)
 * while preserving legitimate inline quoted text inside the prompt.
 * When `options.expectJson` is true, extract and return valid JSON cleanly even if
 * wrapped in markdown fences or brief explanatory prose.
 */
export function cleanOptimizedPromptOutput(
  raw: string,
  options?: { expectJson?: boolean },
): string {
  let text = raw.trim();
  if (!text) return "";

  if (options?.expectJson) {
    const direct = tryParseJsonObjectOrArray(text);
    if (direct) return direct;

    const fencedBlock = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
    if (fencedBlock) {
      const fromFence =
        tryParseJsonObjectOrArray(fencedBlock[1]) ??
        extractBalancedJson(fencedBlock[1]);
      if (fromFence) return fromFence;
    }

    const strippedLabel = text.replace(LEADING_LABEL_RE, "").trim();
    const afterLabel = tryParseJsonObjectOrArray(strippedLabel);
    if (afterLabel) return afterLabel;

    const balanced = extractBalancedJson(strippedLabel);
    if (balanced) return balanced;
  }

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
