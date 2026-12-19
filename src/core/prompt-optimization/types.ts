export const PROMPT_OPTIMIZATION_PROVIDER_IDS = [
  "auto",
  "volcengine",
  "bailian",
  "deepseek",
  "bigmodel",
  "siliconflow",
  "mimo",
  "minimax",
  "kimi",
  "google-ai-studio",
  "groq",
  "custom",
] as const;

export type PromptOptimizationProviderId =
  (typeof PROMPT_OPTIMIZATION_PROVIDER_IDS)[number];

export type ConcreteLlmProviderId = Exclude<
  PromptOptimizationProviderId,
  "auto"
>;

export interface PromptOptimizationConfig {
  providerId: PromptOptimizationProviderId;
  modelId: string;
  /** Optional override URL (required for `custom`, optional workspace URL for `bailian`). */
  baseUrl: string;
  /** Attach downscaled canvas / reference thumbnails when the active LLM supports vision. */
  includeVisualContext: boolean;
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
}
