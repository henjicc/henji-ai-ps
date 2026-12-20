import type {
  BuiltinPromptEnhancerKind,
  ModelPromptProfile,
  PromptOptimizationIntent,
  PromptOptimizationTargetContext,
  PromptRewriteStrength,
} from "./types";

export interface PromptIntentAnalysis {
  intent: PromptOptimizationIntent;
  isJsonInput: boolean;
  hasHighPrecision: boolean;
  effectiveContentRefLabels: string[];
  hasTrailingFullCanvasRef: boolean;
}

const HEX_COLOR_RE = /#[0-9a-fA-F]{6}\b/;
const EXACT_COORD_OR_RATIO_RE =
  /(?:\b\d{1,3}%\s*(?:宽|高|处|区域|占比|留白|width|height|from|top|left|right|bottom)\b|(?:x|y|left|top|width|height)\s*[:=]\s*\d+|\b\d+\s*[x×]\s*\d+\s*px\b|(?:上方|下方|左侧|右侧|顶部|底部)\s*\d{1,2}%)/i;
const QUOTED_TEXT_RE =
  /"[^"\n]{1,120}"|“[^”\n]{1,120}”|「[^」\n]{1,120}」|『[^』\n]{1,120}』/g;
const STRICT_BOUNDARY_RE =
  /(?:仅修改|只修改|仅替换|只替换|仅改动|只改动|严格按照|严格保持|严格遵循|不要改动|不要改变|其余(?:全部)?保持不变|保持其他.*不变|不得添加|禁止添加|strictly\s+follow|only\s+(?:change|modify|replace|edit)|keep\s+(?:everything|all)\s+else\s+(?:unchanged|identical)|do\s+not\s+(?:add|change|alter))/i;
const KEY_VALUE_LINE_RE =
  /^\s*(?:[-*•]\s*)?(?:[\u4e00-\u9fff]{2,8}|[a-zA-Z][a-zA-Z0-9_\s-]{1,20})\s*[:：]\s*\S+/;

const MULTI_REF_COMPOSITION_RE =
  /(?:融合|结合|合成|拼合|合体|跨图|参考图|两张图|多张图|穿上|换上|戴上|放到|放进|置入|移到|移入|移植|借用|沿用.*(?:画风|风格|服饰|背景|构图)|wear(?:ing)?\s+.*(?:from|in|@)|combine|merge|blend|fuse|composite|transfer|place\s+.*(?:into|onto|in)\s+@|(?:style|outfit|background)\s+(?:of|from)\s+@)/i;

const FULL_STYLE_REDRAW_RE =
  /(?:(?:整张图|整幅(?:图|画面)|全图)\s*(?:重绘成|转为|转成|转换成|变成|风格化为|改成).*(?:画风|风格|油画|水彩|动漫|漫画|插画|像素风|素描|赛博朋克|浮世绘|皮克斯|3D风格)|^(?:重绘成|转为|转成|转换成|风格化为)\s*[^\n，。,.]{2,20}(?:画风|风格|油画|水彩|动漫|插画)$|(?:restyle|redraw|transform|convert)\s+(?:the\s+)?(?:whole|entire)\s+image\s+(?:into|to|as))/i;

const LOCAL_EDIT_CUE_RE =
  /(?:局部|把.*(?:换成|改为|改成|变为)|去掉|移除|删除|新增|添加|改字|文字改为|重打光|换装|圈出|红框|箭头|涂鸦|replace|remove|delete|add\s+|relight|change\s+the\s+text|swap\s+)/i;

const VISUAL_DIMENSION_PATTERNS: readonly RegExp[] = [
  // 1. Subject / character / object identity
  /主体|人物|女性|男性|少女|模特|猫|狗|产品|瓶身|建筑|角色|手持|站立|坐姿|portrait|subject|character|woman|man|holding|standing|product|bottle/i,
  // 2. Material / surface texture
  /材质|纹理|质感|磨砂|金属|拉丝|玻璃|丝绸|亚麻|皮革|羊毛|陶瓷|木质|光泽|哑光|肌理|matte|glossy|metallic|glass|silk|linen|leather|ceramic|wooden|fabric|texture|brushed/i,
  // 3. Composition / camera / lens / angle
  /构图|景别|特写|中景|近景|远景|俯拍|仰拍|平视|居中|左侧|右侧|黄金分割|三分法|留白|镜头|焦段|\b\d{2,3}mm\b|f\/\d|浅景深|虚化|close-up|medium shot|wide shot|low angle|high angle|top-down|depth of field|composition|framing|bokeh|rule of thirds/i,
  // 4. Lighting / shadows
  /光影|光线|逆光|侧光|柔光|硬光|轮廓光|自然光|伦勃朗|棚拍|色温|\d{4}K|影调|投影|阴影|lighting|rim light|backlight|softbox|key light|sunlight|volumetric|shadow|studio light/i,
  // 5. Color palette
  /配色|色调|主色|辅色|点缀色|撞色|低饱和|高饱和|莫兰迪|暖色|冷色|色板|palette|color scheme|monochrome|pastel|warm tones|cool tones|muted|vibrant|#[0-9a-f]{6}/i,
  // 6. Style / medium / aesthetic
  /胶片|油画|水彩|扁平|极简|赛博|复古|日系|写实|商业摄影|平面设计|瑞士网格|3D渲染|版式|editorial|minimalist|bauhaus|vintage|film grain|Kodak|Leica|illustration|flat design|typography|photorealistic/i,
  // 7. Explicit text / layout / keep-or-exclude boundaries
  /标题|副标题|保持|不变|不要|避免|无背景|纯白背景|透明背景|无多余|headline|subtitle|keep|without|no extra|clean background|transparent background/i,
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isJsonPromptText(rawPrompt: string): boolean {
  const trimmed = rawPrompt.trim();
  if (!trimmed) return false;

  const fenced = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  if (
    !(
      (candidate.startsWith("{") && candidate.endsWith("}")) ||
      (candidate.startsWith("[") && candidate.endsWith("]"))
    )
  ) {
    return false;
  }

  try {
    const parsed: unknown = JSON.parse(candidate);
    if (typeof parsed === "object" && parsed !== null) {
      return true;
    }
  } catch {
    // Allow near-JSON structured payloads (e.g. trailing commas) when they clearly
    // carry multiple JSON key-value pairs or Ming Design canvas/layer keys.
    const keyMatches = candidate.match(/"[^"\n]{1,64}"\s*:/g) ?? [];
    if (
      keyMatches.length >= 2 ||
      (candidate.includes("canvas_settings") && candidate.includes("layers"))
    ) {
      return true;
    }
  }

  return false;
}

export function getEffectiveContentRefLabels(
  target: Pick<
    PromptOptimizationTargetContext,
    "isEditMode" | "includeFullCanvasRef" | "referenceLabels"
  >,
): { labels: string[]; hasTrailingFullCanvasRef: boolean } {
  const raw = [...(target.referenceLabels ?? [])];
  const hasTrailingFullCanvasRef = Boolean(
    target.isEditMode && target.includeFullCanvasRef && raw.length >= 2,
  );
  const labels = hasTrailingFullCanvasRef ? raw.slice(0, -1) : raw;
  return { labels, hasTrailingFullCanvasRef };
}

function countMentionedLabels(
  prompt: string,
  effectiveLabels: readonly string[],
): { totalDistinct: number; mentionsExtraRef: boolean } {
  const found = new Set<string>();
  let mentionsExtraRef = false;

  effectiveLabels.forEach((label, index) => {
    const pattern = new RegExp(escapeRegExp(label), "i");
    if (pattern.test(prompt)) {
      found.add(label.toLowerCase());
      if (index >= 1) mentionsExtraRef = true;
    }
  });

  // Also detect generic `@图N` / `@Image N` mentions in case labels differ slightly.
  const genericMatches = prompt.match(/@(?:图|Image\s*)\d+/gi) ?? [];
  for (const match of genericMatches) {
    const normalized = match.replace(/\s+/g, "").toLowerCase();
    found.add(normalized);
    const numMatch = normalized.match(/(\d+)$/);
    if (numMatch && Number(numMatch[1]) >= 2) {
      mentionsExtraRef = true;
    }
  }

  return { totalDistinct: found.size, mentionsExtraRef };
}

function hasStructuredKeyValueProtocol(prompt: string): boolean {
  const lines = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 3) return false;
  let kvCount = 0;
  for (const line of lines) {
    if (KEY_VALUE_LINE_RE.test(line)) kvCount += 1;
  }
  return kvCount >= 3;
}

function hasHighVisualDensity(prompt: string): boolean {
  const compact = prompt.replace(/\s+/g, "");
  const cjkChars = (compact.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const englishWords = (prompt.match(/[a-zA-Z0-9]+(?:[-'][a-zA-Z0-9]+)*/g) ?? [])
    .length;

  const isLongEnough =
    (cjkChars >= 25 && compact.length >= 65) || englishWords >= 45;
  if (!isLongEnough) return false;

  let dimensionCount = 0;
  for (const pattern of VISUAL_DIMENSION_PATTERNS) {
    if (pattern.test(prompt)) dimensionCount += 1;
  }
  return dimensionCount >= 3;
}

export function hasHighPrecisionControl(prompt: string): boolean {
  if (isJsonPromptText(prompt)) return true;
  if (hasStructuredKeyValueProtocol(prompt)) return true;
  if (HEX_COLOR_RE.test(prompt)) return true;
  if (EXACT_COORD_OR_RATIO_RE.test(prompt)) return true;

  const quotedMatches = prompt.match(QUOTED_TEXT_RE) ?? [];
  if (quotedMatches.length >= 2) return true;

  if (STRICT_BOUNDARY_RE.test(prompt)) return true;
  if (hasHighVisualDensity(prompt)) return true;

  return false;
}

export function analyzePromptIntent(
  rawPrompt: string,
  target: PromptOptimizationTargetContext,
): PromptIntentAnalysis {
  const prompt = rawPrompt.trim();
  const isJsonInput = isJsonPromptText(prompt);
  const hasHighPrecision = isJsonInput || hasHighPrecisionControl(prompt);
  const { labels: effectiveContentRefLabels, hasTrailingFullCanvasRef } =
    getEffectiveContentRefLabels(target);

  const { totalDistinct: mentionedRefCount, mentionsExtraRef } =
    countMentionedLabels(prompt, effectiveContentRefLabels);
  const hasCompositionCue = MULTI_REF_COMPOSITION_RE.test(prompt);

  // 1. Multi-reference composition: multiple content references (excluding trailing
  //    red-box full-canvas context ref) or generate-mode reference binding.
  const isMultiRefComposition = target.isEditMode
    ? effectiveContentRefLabels.length >= 2 &&
      (mentionedRefCount >= 2 || mentionsExtraRef || hasCompositionCue)
    : effectiveContentRefLabels.length >= 1 &&
      (mentionedRefCount >= 2 ||
        (effectiveContentRefLabels.length >= 2 &&
          (mentionedRefCount >= 1 || hasCompositionCue || !hasHighPrecision)) ||
        (effectiveContentRefLabels.length === 1 &&
          (mentionedRefCount >= 1 || hasCompositionCue)));

  if (isMultiRefComposition) {
    return {
      intent: "multi_ref_composition",
      isJsonInput,
      hasHighPrecision,
      effectiveContentRefLabels,
      hasTrailingFullCanvasRef,
    };
  }

  // 2. Targeted edit: edit-mode local modification, replacement, addition/removal,
  //    relighting, text edit, or doodle localization (excluding full-image stylization).
  if (target.isEditMode) {
    const isWholeImageStyleRedraw =
      !target.hasCanvasSelection &&
      FULL_STYLE_REDRAW_RE.test(prompt) &&
      !LOCAL_EDIT_CUE_RE.test(prompt);

    if (!isWholeImageStyleRedraw) {
      return {
        intent: "targeted_edit",
        isJsonInput,
        hasHighPrecision,
        effectiveContentRefLabels,
        hasTrailingFullCanvasRef,
      };
    }
  }

  // 3. Precise control: structured / high-density specifications that must not be embellished.
  if (hasHighPrecision) {
    return {
      intent: "precise_control",
      isJsonInput,
      hasHighPrecision,
      effectiveContentRefLabels,
      hasTrailingFullCanvasRef,
    };
  }

  // 4. Creative concept: brief or abstract inspiration ready for guided expansion.
  return {
    intent: "creative_concept",
    isJsonInput,
    hasHighPrecision,
    effectiveContentRefLabels,
    hasTrailingFullCanvasRef,
  };
}

export function classifyPromptIntent(
  rawPrompt: string,
  target: PromptOptimizationTargetContext,
): PromptOptimizationIntent {
  return analyzePromptIntent(rawPrompt, target).intent;
}

export function resolveRewriteStrength(
  intent: PromptOptimizationIntent,
  target: Pick<PromptOptimizationTargetContext, "hasBuiltinPromptEnhancer">,
  _profile?: Pick<ModelPromptProfile, "id">,
): PromptRewriteStrength {
  switch (intent) {
    case "multi_ref_composition":
      return "slot_bound";
    case "targeted_edit":
      return "minimal_diff";
    case "precise_control":
      return "light_polish";
    case "creative_concept":
      return target.hasBuiltinPromptEnhancer
        ? "structured_brief"
        : "guided_expansion";
  }
}

export function buildRewriteStrengthGuidance(
  analysis: PromptIntentAnalysis,
  rewriteStrength: PromptRewriteStrength,
  target: PromptOptimizationTargetContext,
  hasBuiltinPromptEnhancer: boolean,
  builtinEnhancerKind?: BuiltinPromptEnhancerKind,
): string {
  const lines: string[] = [];

  switch (rewriteStrength) {
    case "light_polish":
      lines.push("## 改写强度：高保真微调（light_polish）");
      lines.push(
        "- 用户输入已包含高确定性控制信息：必须 100% 保留所有具象细节、引号原文、Hex 色值、JSON/键值结构与 @图N 引用标记。",
      );
      lines.push(
        "- 严禁擅自脑补用户未提及的新物体、新背景、额外装饰文字，严禁强加“电影感”“赛博朋克”等滤镜词汇。",
      );
      lines.push(
        "- 仅做语序梳理、消除“或者/可能”等歧义表达，并按目标模型协议规范格式与清除无效权重/命令标志。",
      );
      break;

    case "guided_expansion":
      lines.push("## 改写强度：引导式视觉补全（guided_expansion）");
      lines.push(
        "- 用户输入偏概念或简短灵感：在不偏离核心主题的前提下，按目标模型协议补足可渲染的具象视觉骨架（主体形态、材质细节、环境空间、光源方向与镜头构图）。",
      );
      lines.push(
        "- 用具体视觉事实替代“高级感/大片感/8k超高清”等空洞评价词。",
      );
      break;

    case "structured_brief":
      lines.push("## 改写强度：精炼意图骨架（structured_brief · 防双重扩写）");
      lines.push(
        "- 当前目标模型/工作流内置了提示词增强重写节点：请只输出 1–3 句清晰、克制的自然描述，写清核心主体、构图意图、关键氛围与引号原文即可。",
      );
      lines.push(
        "- 严禁写成冗长散文、堆砌过多细碎修饰或自造 JSON 结构，把细粒度视觉展开留给内置增强节点完成，避免双重改写导致语义漂移或超出长度上限。",
      );
      break;

    case "minimal_diff": {
      const primaryRef = analysis.effectiveContentRefLabels[0] ?? "@图1";
      lines.push("## 改写强度：最小差异局部编辑（minimal_diff）");
      lines.push(
        `- 仅描述针对 ${primaryRef} 的具体改动内容、新旧替换的边界与透视光影融合方式，以及关键保持不变项；严禁重写原图未改动区域的背景或无关细节。`,
      );
      if (analysis.hasTrailingFullCanvasRef) {
        const fullRef = target.referenceLabels[target.referenceLabels.length - 1];
        lines.push(
          `- 已附带全图红框上下文参考（${fullRef}）：可借用全图光线方向与环境语境润色融合过渡，但生成范围必须严格锁定在 ${primaryRef} 局部区域内，绝不诱导模型缩回全图。`,
        );
      }
      if (analysis.hasHighPrecision) {
        lines.push(
          "- 高保真叠加约束：该编辑指令包含精确控制参数/多处引号/结构化规范，严禁擅自增删任何用户指定的细节、色值或文案原文。",
        );
      }
      break;
    }

    case "slot_bound": {
      const refHint =
        analysis.effectiveContentRefLabels.length > 0
          ? analysis.effectiveContentRefLabels.join("、")
          : "@图1、@图2";
      lines.push("## 改写强度：多图槽位绑定（slot_bound）");
      lines.push(
        `- 必须围绕可用内容参考（${refHint}）逐一明确每张图承担的具体视觉职责（如人物身份、服饰款式、产品本体、场景背景或画风笔触）及主体间的空间位置与遮挡交互。`,
      );
      lines.push(
        "- 严禁笼统写成“融合全部参考图”；所有引用标记必须原样保留 @ 前缀与编号。",
      );
      if (analysis.hasHighPrecision) {
        lines.push(
          "- 高保真叠加约束：保留用户输入中的全部精确参数、Hex 色值与引号原文，不额外编造无关物体。",
        );
      }
      break;
    }
  }

  // When a built-in prompt enhancer is active alongside non-concept intents, add a
  // concise anti-double-expansion guardrail without overriding slot/diff semantics.
  if (hasBuiltinPromptEnhancer && rewriteStrength !== "structured_brief") {
    const enhancerNote =
      builtinEnhancerKind === "ideogram-magic-prompt"
        ? "内置 Magic Prompt 协同约束：请保持输出简明紧凑（1–3 句自然描述，保留引号原文与 @图N 职责），严禁展开为长篇散文或伪造 JSON。"
        : "内置提示词增强协同约束：目标工作流/端点会自动扩写提示词，请保持表述紧凑明确，避免过度冗长的散文堆砌。";
    lines.push(`- ${enhancerNote}`);
  }

  return lines.join("\n");
}
