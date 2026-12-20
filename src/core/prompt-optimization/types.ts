export const PROMPT_OPTIMIZATION_PROVIDER_IDS = [
  "none",
  "auto",
  "apimart",
  "kie",
  "volcengine",
  "bailian",
  "fal",
  "grsai",
  "modelscope",
  "deepseek",
  "google-ai-studio",
  "bigmodel",
  "siliconflow",
  "mimo",
  "minimax",
  "kimi",
  "groq",
  "custom",
] as const;

export type PromptOptimizationProviderId =
  (typeof PROMPT_OPTIMIZATION_PROVIDER_IDS)[number];

export type ConcreteLlmProviderId = Exclude<
  PromptOptimizationProviderId,
  "none" | "auto"
>;

export const PROMPT_OPTIMIZATION_REASONING_EFFORTS = [
  "off",
  "low",
  "medium",
  "high",
] as const;

export type PromptOptimizationReasoningEffort =
  (typeof PROMPT_OPTIMIZATION_REASONING_EFFORTS)[number];

export interface PromptOptimizationConfig {
  providerId: PromptOptimizationProviderId;
  modelId: string;
  /** Optional override URL (required for `custom`, optional for `bailian` / `apimart` / `grsai`). */
  baseUrl: string;
  /** Attach downscaled canvas / reference thumbnails when the active LLM supports vision. */
  includeVisualContext: boolean;
  /** Reasoning effort sent to thinking-capable LLMs (`medium` by default). */
  reasoningEffort: PromptOptimizationReasoningEffort;
}

export type PromptGuideId =
  | "image"
  | "image-reference"
  | "image-edit"
  | "image-vector"
  | "image-transparent-layer"
  | "image-relight-upscale"
  | "poster"
  | "product"
  | "character-sheet"
  | "image-location";

export type PromptModelStyleId =
  | "style-natural-instruction"
  | "style-english-natural"
  | "style-anima-anime"
  | "style-design-typography"
  | "style-midjourney"
  | "style-sdxl";

export type PromptOptimizationIntent =
  | "precise_control"
  | "creative_concept"
  | "targeted_edit"
  | "multi_ref_composition";

export type PromptRewriteStrength =
  | "light_polish"
  | "guided_expansion"
  | "structured_brief"
  | "minimal_diff"
  | "slot_bound";

export type BuiltinPromptEnhancerKind =
  | "ideogram-magic-prompt"
  | "generic-enhancer";

export type PromptModelProfileId =
  | "ideogram-4-6"
  | "krea-photo"
  | "z-image-turbo"
  | "anima-anime"
  | "ming-design"
  | "qwen-image"
  | "moss-image"
  | "minimax-h3"
  | "flux-klein"
  | "flux-modern"
  | "midjourney"
  | "sdxl"
  | "vector-svg"
  | "relight-upscale"
  | "modern-bilingual";

export interface ModelPromptProfile {
  id: PromptModelProfileId;
  legacyStyleGuide?: PromptModelStyleId;
  forceEnglish: boolean;
  supportsNegativePromptDefault: boolean;
  maxPromptWords?: number;
  maxPromptTokens?: number;
  forbiddenSyntax: readonly string[];
  guidanceLines: readonly string[];
  builtinEnhancerGuidance?: readonly string[];
}

export interface PromptOptimizationTargetContext {
  modelId: string;
  modelName: string;
  providerId?: string;
  canonicalModelId?: string;
  seriesId?: string;
  tags?: readonly string[];
  promptLanguage?: "en";
  isEditMode: boolean;
  isComfyWorkflow?: boolean;
  comfyCategory?: string;
  comfyOutputRoles?: readonly string[];
  comfyModelRefs?: readonly string[];
  comfyNodeClasses?: readonly string[];
  comfyActiveRewriters?: readonly string[];
  comfyActiveLayoutNodes?: readonly string[];
  hasBuiltinPromptEnhancer?: boolean;
  builtinEnhancerKind?: BuiltinPromptEnhancerKind;
  supportsNegativePrompt?: boolean;
  maxPromptWords?: number;
  maxPromptTokens?: number;
  selectedVariant?: string;
  activeControlSummary?: string;
  isVectorOutput?: boolean;
  isTransparentOutput?: boolean;
  isUpscaleOrRelight?: boolean;
  /** Ordered mention tokens currently available in the prompt editor, e.g. `["@图1", "@图2"]`. */
  referenceLabels: readonly string[];
  hasCanvasSelection?: boolean;
  /** True when the trailing reference label is an auto-attached red-box full-canvas context reference. */
  includeFullCanvasRef?: boolean;
  uiLanguage: "zh" | "en";
}

export interface PromptOptimizationPlan {
  taskGuide: PromptGuideId;
  extraGuides: PromptGuideId[];
  styleGuide?: PromptModelStyleId;
  forceEnglish: boolean;
  systemPrompt: string;
  userPrompt: string;
  intent: PromptOptimizationIntent;
  rewriteStrength: PromptRewriteStrength;
  profileId: PromptModelProfileId;
  hasBuiltinPromptEnhancer: boolean;
  builtinEnhancerKind?: BuiltinPromptEnhancerKind;
  supportsNegativePrompt: boolean;
  maxPromptWords?: number;
  maxPromptTokens?: number;
  expectJson: boolean;
}
