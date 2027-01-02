// Core domain types shared across models, providers, and use-cases.

/** Cancellation probe threaded panel → model → provider during long polls. */
export type CancelCheck = () => boolean;

/**
 * Normalized model generation payload passed from `model.createPayload` into
 * the SDK generation binding layer. Internal helper fields (prefixed `_`) are
 * consumed by the host/binding layer and never leaked into outbound provider
 * request bodies.
 */
export interface GenPayload {
  prompt?: string;
  aspectRatio?: string;
  resolution?: string;
  size?: string;
  quality?: string;
  channel?: string;
  variant?: string;
  background?: string;
  count?: number;
  googleSearch?: boolean;
  negativePrompt?: string;
  steps?: number;
  _imagesToUpload?: string[];
  _layerDecomposition?: boolean;
  _sdkParams?: Record<string, unknown>;
  // Legacy / model-specific extension fields preserved for heterogeneous models.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
}

/** Standard options passed from the panel layer into `model.createPayload`. */
export interface GenerateOptions {
  prompt: string;
  width: number;
  height: number;
  isEditMode: boolean;

  // Image inputs
  selectionImage?: string | null;
  referenceImages?: string[];

  // Common optional params
  watermark?: boolean;
  optimizePrompt?: string;
  quantity?: number;
  quantityPrefix?: string;

  // ModelScope-style advanced params
  negativePrompt?: string;
  steps?: number;
  maxSize?: number;

  // KIE / resolution + quality
  resolution?: string;
  quality?: string;
  googleSearch?: boolean;
  channel?: string;
  /** Preflight-selected ratio shared by selection fitting and payload creation. */
  resolvedAspectRatio?: string;

  [key: string]: unknown;
}

/**
 * Capability flags drive which UI controls are shown/enabled in both tabs.
 * See docs/rules/architecture.md for the meaning of each flag.
 */
export interface ModelCapabilities {
  auto_size?: boolean;
  multi_image?: boolean;
  feather?: boolean;
  optimize_prompt?: boolean;
  ref_images?: boolean;
  ref_images_generate?: boolean;
  maxRefImages?: number;
  maxRefImagesGenerate?: number;
  maxImages?: number;
  maxMultiImage?: number;
  quality?: boolean;
  quality_ui?: boolean;
  quality_select?: boolean;
  resolution?: boolean;
  negative_prompt?: boolean;
  steps?: boolean;
  max_size_input?: boolean;
  /** Explicit `false` hides built-in aspect ratio selector when the model has no mappable size/ratio. */
  aspect_ratio?: boolean;
  forceRatioLimit?: boolean;
  useModelRatios?: boolean;
  google_search?: boolean;
  edit?: boolean;
  generate?: boolean;
  /** When true, submitting with an empty prompt is permitted (e.g. ComfyUI workflows without prompt inputs). */
  promptOptional?: boolean;
  /** Mode-specific overrides for `promptOptional` resolved by `getEffectiveModelSettings`. */
  promptOptionalEdit?: boolean;
  promptOptionalGenerate?: boolean;
  [key: string]: boolean | number | undefined;
}

/** Numeric parameter bounds exposed for UI (ModelScope-style controls). */
export interface ParamLimit {
  min: number;
  max: number;
  default: number;
}

export type ModelUiControlValue = string | number | boolean;

export interface ModelUiControlContext {
  isEditMode: boolean;
  hasImageInputs: boolean;
}

export interface ModelUiControlOption {
  value: string;
  label?: string;
  labelKey?: string;
  tooltip?: string;
  tooltipKey?: string;
  missing?: boolean;
}

/** Data-driven model-specific control rendered by both generation panels. */
export interface ModelUiControl {
  id: string;
  labelKey: string;
  /** Explicit display label for dynamic workflows where no static i18n key exists. */
  label?: string;
  tooltip?: string;
  tooltipKey?: string;
  type:
    | "picker"
    | "segments"
    | "slider"
    | "toggle"
    | "textfield"
    | "number"
    | "layer"
    | "lora_stack";
  placement: "primary" | "advanced";
  defaultValue: ModelUiControlValue;
  options?:
    | readonly ModelUiControlOption[]
    | ((
        values: Record<string, ModelUiControlValue>,
        context: ModelUiControlContext,
      ) => readonly ModelUiControlOption[]);
  min?: number;
  max?: number;
  step?: number;
  maxItems?: number;
  /** Preserve a selected string value even if absent from current options (e.g. missing LoRA). */
  preserveUnknownValue?: boolean;
  /** Layer binding metadata used when type === "layer". */
  layerRequired?: boolean;
  visibleWhen?: (
    values: Record<string, ModelUiControlValue>,
    context: ModelUiControlContext,
  ) => boolean;
  disabledWhen?: (
    values: Record<string, ModelUiControlValue>,
    context: ModelUiControlContext,
  ) => boolean;
  disabledHintKey?: string;
}

/** A provider route whose capabilities and request model differ at runtime. */
export interface ModelChannel {
  id: string;
  labelKey: string;
  tooltipKey?: string;
  apiModelId?: string;
  capabilities?: ModelCapabilities;
  defaultParams?: Record<string, unknown>;
  supportedRatios?: string[];
  resolutionOptions?: string[];
  qualityOptions?: string[];
  qualityTextOnly?: boolean;
}

/** A registered model. Identity + capabilities + payload/request behavior. */
export interface Model {
  id: string;
  name: string;
  provider: string;
  providerId?: string;
  apiModelId?: string;
  sortFamily?: string;
  sortVersion?: string;
  defaultHidden?: boolean;

  capabilities: ModelCapabilities;
  defaultParams?: Record<string, unknown>;
  paramLimits?: Record<string, ParamLimit>;
  supportedRatios?: string[];
  resolutionOptions?: string[];
  qualityOptions?: string[];
  channels?: ModelChannel[];
  defaultChannel?: string;
  uiControls?: readonly ModelUiControl[];
  normalizeUiControlValues?: (
    values: Record<string, ModelUiControlValue>,
    context: ModelUiControlContext,
  ) => Record<string, ModelUiControlValue>;

  /** Max pixel edge for the selection capture image sent to the provider. */
  maxInputImageDimension?: number;

  createPayload: (options: GenerateOptions) => GenPayload;
  resolveSupportedRatios?: (options: GenerateOptions) => Promise<string[]>;
}
