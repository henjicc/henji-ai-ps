import type {
  ModelPromptProfile,
  PromptGuideId,
  PromptModelProfileId,
  PromptOptimizationTargetContext,
} from "./types";

const PURE_VECTOR_MODEL_TOKENS = [
  "recraft-v4.1-vector",
  "recraft-v4-1-vector",
  "recraft-vectorize-pro",
  "ideogram-vector",
  "unlimited-svg",
] as const;

const TRANSPARENT_PROMPT_CUE_RE =
  /透明背景|透明底|透底|带透明通道|4通道\s*rgba|免抠|抠图素材|\b(?:transparent\s+background|alpha\s+channel|rgba)\b/i;

export function collectNormalizedTokens(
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

export function hasAnyToken(
  tokens: readonly string[],
  needles: readonly string[],
): boolean {
  return tokens.some((token) =>
    needles.some((needle) => token.includes(needle)),
  );
}

function hasAnyNodeClass(
  nodeClasses: readonly string[] | undefined,
  targets: readonly string[],
): boolean {
  if (!nodeClasses || nodeClasses.length === 0) return false;
  const set = new Set(nodeClasses);
  return targets.some((name) => set.has(name));
}

export function isEraseTarget(
  target: PromptOptimizationTargetContext,
  tokens: readonly string[],
): boolean {
  if (target.comfyCategory === "erase") return true;
  return hasAnyToken(tokens, ["erase", "eraser"]);
}

export function isUpscaleOrRelightTarget(
  target: PromptOptimizationTargetContext,
  tokens: readonly string[],
): boolean {
  const tags = new Set(target.tags ?? []);
  return (
    Boolean(target.isUpscaleOrRelight) ||
    target.comfyCategory === "upscale" ||
    tags.has("relighting") ||
    (tags.has("upscaling") &&
      !tags.has("text-to-image") &&
      !tags.has("image-to-image")) ||
    hasAnyToken(tokens, [
      "upscaler",
      "upscale",
      "relight",
      "esrgan",
      "seedvr2",
      "kandinsky-image-sr",
    ])
  );
}

/**
 * Only treat models as pure vector/SVG when explicitly requested (`isVectorOutput`
 * or `svg_vector` output role), tagged exclusively for vector (without raster
 * T2I/I2I tags), or matched against known pure-vector model IDs. This prevents
 * multimodal raster models that also list `"vector-image"` in SDK capability tags
 * (such as `gpt-image-2.6` and `nano-banana-3`) from being misrouted to vector.
 */
export function isPureVectorTarget(
  target: PromptOptimizationTargetContext,
  tokens: readonly string[],
): boolean {
  const tags = new Set(target.tags ?? []);
  const comfyRoles = new Set(target.comfyOutputRoles ?? []);

  if (target.isVectorOutput || comfyRoles.has("svg_vector")) {
    return true;
  }
  if (
    tags.has("vector-image") &&
    !tags.has("text-to-image") &&
    !tags.has("image-to-image")
  ) {
    return true;
  }
  return hasAnyToken(tokens, PURE_VECTOR_MODEL_TOKENS);
}

export function isTransparentTarget(
  target: PromptOptimizationTargetContext,
  tokens: readonly string[],
): boolean {
  const tags = new Set(target.tags ?? []);
  const comfyRoles = new Set(target.comfyOutputRoles ?? []);
  return (
    Boolean(target.isTransparentOutput) ||
    comfyRoles.has("rgba_cutout") ||
    comfyRoles.has("layer_stack") ||
    (tags.has("transparent-background") &&
      !tags.has("text-to-image") &&
      !tags.has("image-to-image")) ||
    hasAnyToken(tokens, [
      "background-removal",
      "background removal",
      "layered",
      "rmbg",
      "birefnet",
    ])
  );
}

export const MODEL_PROMPT_PROFILES: Record<
  PromptModelProfileId,
  ModelPromptProfile
> = {
  "ideogram-4-6": {
    id: "ideogram-4-6",
    legacyStyleGuide: "style-design-typography",
    forceEnglish: false,
    supportsNegativePromptDefault: false,
    forbiddenSyntax: [
      "(weight:1.3) 权重括号",
      "命令行标志（--ar/--v/--no）",
      "内置增强启用时严禁长篇散文与伪造 JSON",
    ],
    guidanceLines: [
      "突出商业平面设计与文字排版规范：明确视觉焦点、主副标题与品牌标识的版面分区、字体气质（粗体无衬线、优雅衬线、手写体等）、色彩搭配与呼吸留白。",
      "所有画面文案原文用引号严格包裹、一字不改；编辑模式下精准描述文字或版式局部修改并保持其余版面稳定。",
    ],
    builtinEnhancerGuidance: [
      "目标工作流/端点已启用 Ideogram 4.6 内置 Magic Prompt 扩写：请仅输出 1–3 句精炼清晰的自然意图描述，写明核心主体、版面层级、引号原文与 @图N 角色即可。",
      "严禁输出长篇多段散文或伪造 JSON 结构，避免触发 max_length 截断或双重改写导致语义漂移。",
    ],
  },

  "krea-photo": {
    id: "krea-photo",
    legacyStyleGuide: "style-english-natural",
    forceEnglish: true,
    supportsNegativePromptDefault: false,
    maxPromptWords: 350,
    maxPromptTokens: 500,
    forbiddenSyntax: [
      "(weight:1.3) 权重括号",
      "逗号 Tag 词表堆砌（masterpiece, best quality, 8k）",
      "JSON 格式",
      "负向词/否定句堆砌",
      "中文正文（画面引号文字除外）",
    ],
    guidanceLines: [
      "使用地道、自然的英文摄影/美术散文描述，将核心主体、关键动作与主要构图放在句首。",
      "全部采用正向具象表述（无负向提示词通道），重点刻画真实光线方向、镜头焦段、材质细节与自然影调。",
      "严格控制在 350 词 / 500 tokens 以内，防止触及 507 tokens 静默截断阈值。",
    ],
  },

  "z-image-turbo": {
    id: "z-image-turbo",
    legacyStyleGuide: "style-natural-instruction",
    forceEnglish: false,
    supportsNegativePromptDefault: false,
    maxPromptWords: 280,
    maxPromptTokens: 504,
    forbiddenSyntax: [
      "JSON 格式与项目符号/编号列表",
      "(weight:1.3) 权重括号",
      "否定词/不要句（CFG=1 反而会把否定对象画出来）",
      "模糊不确定词（如“或者/可能/各种/大约”）",
    ],
    guidanceLines: [
      "中英双语保留用户原始语言，单段紧凑纯文本散文，画面内文字统一使用标准英文双引号 \"...\" 包裹。",
      "按「画幅与视角 → 主体属性 → 近景到远景空间定位 → 光线与氛围」顺序稳定具象组织，消除“或/可能/各种”等歧义词。",
      "严格控制在 280 词 / 504 tokens 内（云端端点建议保持在约 800 字符内以免截断），全正向描述，绝不使用否定句。",
    ],
  },

  "anima-anime": {
    id: "anima-anime",
    legacyStyleGuide: "style-anima-anime",
    forceEnglish: true,
    supportsNegativePromptDefault: false,
    forbiddenSyntax: [
      "长段小说式散文（容易导致坏手与景别漂移）",
      "中文输出",
      "空洞质量词串（masterpiece, best quality, absurdres, 8k）",
      "否定句",
    ],
    guidanceLines: [
      "严格按英文结构化 Danbooru 标签顺序用英文逗号组织：人数/角色主体（如 1girl）→ 外貌发色瞳色 → 服饰配饰 → 动作表情与精确景别（如 cowboy shot, upper body, portrait）→ 环境背景与光影 → 可选画风媒介或 @artist。",
      "标签末尾至多附 1–2 句精炼英文氛围短语，禁止长篇小说散文，也不堆砌空洞质量词串。",
    ],
  },

  "ming-design": {
    id: "ming-design",
    legacyStyleGuide: "style-design-typography",
    forceEnglish: false,
    supportsNegativePromptDefault: false,
    forbiddenSyntax: [
      "(weight:1.3) 权重括号（底层编码器 disable_weights=True）",
      "透明底任务中叠加多个透明前缀或描写白色/棋盘格背景",
      "编辑模式下硬套全画布 JSON",
    ],
    guidanceLines: [
      "Ming Image 0.2 Design 采用直通双语 VLM 编码器（无内置 JSON 解析器）：常规平面设计、海报或 UI 文生图请输出清晰的双语排版指令，明确双引号精确文案、版面空间层级、字体气质与 Hex 色板。",
      "编辑模式（存在 @图1）始终使用简洁清晰的图文编辑指令，明确改哪里与保持哪里，不硬套全画布 JSON。",
    ],
  },

  "qwen-image": {
    id: "qwen-image",
    legacyStyleGuide: "style-natural-instruction",
    forceEnglish: false,
    supportsNegativePromptDefault: false,
    forbiddenSyntax: ["(weight:1.3) 权重括号", "命令行标志（--ar/--v/--no）"],
    guidanceLines: [
      "原生强支持中英双语：保留用户原始语言与引号内精确文案，擅长中文/英文商业文字排版、多图主体参照与局部精确指令编辑。",
      "当负向提示词未启用（如 Turbo CFG=1）时全部采用正向表述，避免堆砌否定词。",
    ],
  },

  "moss-image": {
    id: "moss-image",
    legacyStyleGuide: "style-natural-instruction",
    forceEnglish: false,
    supportsNegativePromptDefault: true,
    forbiddenSyntax: ["(weight:1.3) 权重括号", "命令行标志（--ar/--v/--no）"],
    guidanceLines: [
      "使用清晰连贯的中英双语自然语言指令，明确复杂场景空间关系与局部修改边界。",
      "多参考图场景逐一绑定 @图1..@图N 各自提供的视觉要素，写明前景与背景融合过渡。",
    ],
  },

  "minimax-h3": {
    id: "minimax-h3",
    legacyStyleGuide: "style-natural-instruction",
    forceEnglish: false,
    supportsNegativePromptDefault: false,
    forbiddenSyntax: [
      "(weight:1.3) 权重括号",
      "负向词/否定句堆砌",
      "命令行标志",
    ],
    guidanceLines: [
      "采用清晰的中英双语自然语言指令，强化多参考图（最多 16 图）逐一职责绑定、空间透视遮挡与主体互动细节。",
      "无负向提示词通道，全部采用正向具象描述。",
    ],
    builtinEnhancerGuidance: [
      "云端 MiniMax H3 端点已开启 PromptExpansion：请保持表述结构清晰、精炼不过度冗长，完整保留每张 @图N 的职责绑定、引号文案与空间透视关系。",
    ],
  },

  "flux-klein": {
    id: "flux-klein",
    legacyStyleGuide: "style-natural-instruction",
    forceEnglish: false,
    supportsNegativePromptDefault: false,
    forbiddenSyntax: [
      "干瘪关键词词表堆砌",
      "(weight:1.3) 权重括号",
      "负向词/否定句堆砌",
      "命令行标志",
    ],
    guidanceLines: [
      "FLUX.2 [klein] 官方无内置 prompt upsampling：面对简短概念输入必须展开为细节充实的自然语言叙事散文（完整刻画主体、动作、环境、光线方向与镜头视角），禁止只给干瘪关键词。",
      "核心主体与关键动作词序前移；涉及精确品牌或材质色彩时鼓励显式绑定 Hex 色值（如 color #0047AB）；全部正向表述，不用负向词。",
    ],
  },

  "flux-modern": {
    id: "flux-modern",
    legacyStyleGuide: "style-natural-instruction",
    forceEnglish: false,
    supportsNegativePromptDefault: false,
    forbiddenSyntax: [
      "(weight:1.3) 权重括号",
      "负向词/否定句堆砌",
      "命令行标志",
    ],
    guidanceLines: [
      "全正向自然语言表达（无负向提示词通道），将最重要主体与动作放在最前面，再展开环境、光线与风格细节。",
      "需要精确色彩控制时直接绑定 Hex 色值（如 #0047AB），不使用权重括号。",
    ],
  },

  midjourney: {
    id: "midjourney",
    legacyStyleGuide: "style-midjourney",
    forceEnglish: false,
    supportsNegativePromptDefault: false,
    forbiddenSyntax: ["--ar、--v、--s、--stylize、--no 等命令行标志"],
    guidanceLines: [
      "采用高信息密度的精炼视觉意象短语组织主体、构图、绘画或胶片媒介、色调与光线，减少冗长因果连接词。",
      "严禁在结尾附加任何 --ar、--v、--s、--no 命令行参数。",
    ],
  },

  sdxl: {
    id: "sdxl",
    legacyStyleGuide: "style-sdxl",
    forceEnglish: false,
    supportsNegativePromptDefault: true,
    forbiddenSyntax: ["冗长嵌套逻辑从句", "空洞质量词堆砌"],
    guidanceLines: [
      "将核心主体、动作、画风媒介与镜头景别放在最前面，随后用简洁逗号短语补充环境、光线与材质。",
      "聚焦清晰视觉焦点，避免多重嵌套遮挡与长串否定句。",
    ],
  },

  "vector-svg": {
    id: "vector-svg",
    forceEnglish: false,
    supportsNegativePromptDefault: false,
    forbiddenSyntax: [
      "写实摄影、浅景深、胶片颗粒、次表面散射、体积雾、复杂毛发等位图摄影词汇",
      "(weight:1.3) 权重括号",
    ],
    guidanceLines: [
      "按平面设计与矢量路径规范写作：明确图形形态（品牌图标、扁平插画、徽章、线框图）、清晰几何结构、统一线宽、闭合轮廓与正负形留白。",
      "限定 2–5 种协调主辅色（平涂或简洁渐变），交代干净纯色或透明背景及前景/背景层级。",
    ],
  },

  "relight-upscale": {
    id: "relight-upscale",
    forceEnglish: false,
    supportsNegativePromptDefault: false,
    forbiddenSyntax: [
      "重新构图或改变镜头视角",
      "凭空新增原图不存在的物体或人物",
    ],
    guidanceLines: [
      "严格锚定原图构图、主体身份、姿态与物体排布不变，仅描述目标光影改造或真实材质微细节增强。",
      "重打光写清光源方向、色温、软硬与环境反射；放大增强写清皮肤纹理、织物经纬、金属拉丝与清晰边缘。",
    ],
  },

  "modern-bilingual": {
    id: "modern-bilingual",
    legacyStyleGuide: "style-natural-instruction",
    forceEnglish: false,
    supportsNegativePromptDefault: false,
    forbiddenSyntax: ["(weight:1.3) 权重括号", "命令行标志（--ar/--v/--no）"],
    guidanceLines: [
      "使用清晰、准确、连贯的自然语言描述空间位置、人物朝向、材质光影与局部编辑边界。",
      "多图或编辑场景准确对应每个参考标记的职责；局部编辑只写改动与保持项，不重写无关区域。",
    ],
  },
};

export function resolveModelPromptProfile(
  target: PromptOptimizationTargetContext,
  taskGuide?: PromptGuideId,
  precomputedTokens?: readonly string[],
): ModelPromptProfile {
  const tokens = precomputedTokens ?? collectNormalizedTokens(target);
  const nodeClasses = target.comfyNodeClasses;

  // 1. Tool / specialized output redlines first to prevent family misrouting
  //    (e.g. `fal-ai-ideogram-upscale` must not hit `ideogram-4-6`;
  //     `fal-flux-pro-erase` must not hit `flux-*`;
  //     `fal-ideogram-vector` must hit `vector-svg` before `ideogram-4-6`).
  if (taskGuide === "image-vector" || isPureVectorTarget(target, tokens)) {
    return MODEL_PROMPT_PROFILES["vector-svg"];
  }

  if (
    taskGuide === "image-relight-upscale" ||
    isUpscaleOrRelightTarget(target, tokens)
  ) {
    return MODEL_PROMPT_PROFILES["relight-upscale"];
  }

  if (isEraseTarget(target, tokens)) {
    return MODEL_PROMPT_PROFILES["modern-bilingual"];
  }

  // 2. Strong protocol / language-constrained model families.
  if (
    hasAnyToken(tokens, ["anima", "illustrious", "noobai", "pony"]) ||
    hasAnyNodeClass(nodeClasses, ["AnimaLLLiteApply"])
  ) {
    return MODEL_PROMPT_PROFILES["anima-anime"];
  }

  if (hasAnyToken(tokens, ["krea"])) {
    return MODEL_PROMPT_PROFILES["krea-photo"];
  }

  if (
    hasAnyToken(tokens, ["ideogram"]) ||
    hasAnyNodeClass(nodeClasses, [
      "Ideogram46MagicPrompt",
      "Ideogram4Scheduler",
      "Ideogram46Snapback",
      "BuildJsonPromptIdeogram",
    ])
  ) {
    return MODEL_PROMPT_PROFILES["ideogram-4-6"];
  }

  if (
    hasAnyToken(tokens, ["ming-image", "ming_image", "ming image"]) ||
    hasAnyNodeClass(nodeClasses, ["TextEncodeMingImageEdit"])
  ) {
    return MODEL_PROMPT_PROFILES["ming-design"];
  }

  if (hasAnyToken(tokens, ["z-image", "z_image", "z image"])) {
    return MODEL_PROMPT_PROFILES["z-image-turbo"];
  }

  if (
    hasAnyToken(tokens, ["qwen-image", "qwen_image", "qwen image"]) ||
    hasAnyNodeClass(nodeClasses, [
      "TextEncodeQwenImage21",
      "TextEncodeQwenImageEdit",
      "TextEncodeQwenImageEditPlus",
      "QwenImage21Cache",
    ])
  ) {
    return MODEL_PROMPT_PROFILES["qwen-image"];
  }

  if (
    hasAnyToken(tokens, ["moss-image", "moss_image", "moss image"]) ||
    hasAnyNodeClass(nodeClasses, [
      "TextEncodeMOSSImageEdit",
      "MOSSImageLayoutPrompt",
    ])
  ) {
    return MODEL_PROMPT_PROFILES["moss-image"];
  }

  if (
    hasAnyToken(tokens, [
      "minimax-h3",
      "minimax_h3",
      "minimax h3",
      "minimax-image",
    ]) ||
    hasAnyNodeClass(nodeClasses, ["MiniMaxH3ImageConditioning"])
  ) {
    return MODEL_PROMPT_PROFILES["minimax-h3"];
  }

  const normalizedVariant = target.selectedVariant?.trim().toLowerCase() ?? "";
  if (
    hasAnyToken(tokens, [
      "flux-3-klein",
      "flux_3_klein",
      "flux-klein",
      "flux_klein",
      "flux2-klein",
      "flux2_klein",
      "flux.2 klein",
    ]) ||
    (hasAnyToken(tokens, ["flux"]) && normalizedVariant === "klein")
  ) {
    return MODEL_PROMPT_PROFILES["flux-klein"];
  }

  if (
    hasAnyToken(tokens, ["flux"]) ||
    hasAnyNodeClass(nodeClasses, ["Flux3LayoutPrompt"])
  ) {
    return MODEL_PROMPT_PROFILES["flux-modern"];
  }

  if (hasAnyToken(tokens, ["midjourney"])) {
    return MODEL_PROMPT_PROFILES.midjourney;
  }

  if (hasAnyToken(tokens, ["sdxl", "majicmix"])) {
    return MODEL_PROMPT_PROFILES.sdxl;
  }

  // 3. Modern bilingual flagship fallback (GPT Image, Nano Banana, Seedream, Kling,
  //    Wan, Hunyuan, MAI, Muse, Grok, Recraft raster, etc.).
  return MODEL_PROMPT_PROFILES["modern-bilingual"];
}

export function profileForbidsJson(
  profile: ModelPromptProfile,
  hasBuiltinPromptEnhancer: boolean,
): boolean {
  if (
    profile.id === "krea-photo" ||
    profile.id === "z-image-turbo" ||
    profile.id === "anima-anime"
  ) {
    return true;
  }
  if (profile.id === "ideogram-4-6" && hasBuiltinPromptEnhancer) {
    return true;
  }
  return false;
}

export function formatModelProfileGuidance(
  profile: ModelPromptProfile,
  context: {
    target: PromptOptimizationTargetContext;
    prompt: string;
    forceEnglish: boolean;
    hasBuiltinPromptEnhancer: boolean;
    expectJson: boolean;
  },
): string {
  const { target, prompt, forceEnglish, hasBuiltinPromptEnhancer, expectJson } =
    context;
  const lines: string[] = [`## 目标模型协议：${profile.id}`];

  const activeGuidance =
    hasBuiltinPromptEnhancer && profile.builtinEnhancerGuidance?.length
      ? profile.builtinEnhancerGuidance
      : profile.guidanceLines;

  for (const line of activeGuidance) {
    lines.push(`- ${line}`);
  }

  // Ming Image 0.2 Design specialized transparent-alpha & JSON preservation rules.
  if (profile.id === "ming-design") {
    const wantsTransparent =
      Boolean(target.isTransparentOutput) ||
      TRANSPARENT_PROMPT_CUE_RE.test(prompt);
    if (wantsTransparent) {
      const hasCjk = /[\u4e00-\u9fff]/.test(prompt);
      const useEnglishPrefix = forceEnglish || (!hasCjk && /[a-zA-Z]/.test(prompt));
      const officialPrefix = useEnglishPrefix
        ? "RGBA, 4-channel, transparent background"
        : "带透明通道，4通道RGBA图像";
      lines.push(
        `- 透明底官方固定前缀：必须在开头仅放置一个官方透明前缀「${officialPrefix}」，严禁叠加多个透明前缀，严禁描写白色背景或棋盘格背景。`,
      );
    }
    if (expectJson) {
      lines.push(
        "- JSON 原样保真：用户输入已提供 canvas_settings / layers 结构化 JSON，请仅做必要纠错与字段规范化并原样输出合法 JSON，严禁改写成散文或破坏字段结构。",
      );
    }
  }

  if (
    target.comfyActiveLayoutNodes &&
    target.comfyActiveLayoutNodes.length > 0
  ) {
    lines.push(
      `- 活跃布局节点协同（${target.comfyActiveLayoutNodes.join("、")}）：清晰交代主要区域的画面内容与空间关系即可，无需手写底层布局节点代码。`,
    );
  }

  if (profile.forbiddenSyntax.length > 0) {
    lines.push(`- 禁用语法：${profile.forbiddenSyntax.join("；")}。`);
  }

  return lines.join("\n");
}
