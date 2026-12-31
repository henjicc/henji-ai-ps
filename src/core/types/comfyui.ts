import type { SelectionBounds } from "../../photoshop/queries/selection";
import type { EraseRevealMask } from "../../tools/erase/geometry";
import type { DocumentTargetSnapshot } from "../../photoshop/queries/document-identity";

export const HENJI_BRIDGE_SCHEMA_VERSION = 1 as const;

export const HENJI_BRIDGE_HEADERS = {
  format: "X-Henjicc-Format",
  width: "X-Henjicc-Width",
  height: "X-Henjicc-Height",
  sha256: "X-Henjicc-Sha256",
  inputPath: "X-Henjicc-Input-Path",
} as const;

export type ComfyRawBlobFormat = "raw-rgba8" | "raw-rgb8" | "raw-gray8";

export type ComfyWorkflowCategory =
  | "edit"
  | "generate"
  | "erase"
  | "upscale"
  | "outpaint"
  | "layer_decomposition"
  | "tool";

export type ComfyOutputRole =
  | "edit_result"
  | "generated_layer"
  | "rgba_cutout"
  | "ps_mask"
  | "ps_selection"
  | "layer_stack"
  | "svg_vector";

export type ComfyBlendMode =
  | "normal"
  | "multiply"
  | "screen"
  | "overlay"
  | "softLight"
  | "hardLight"
  | "colorDodge"
  | "linearDodge"
  | "colorBurn"
  | "linearBurn"
  | "darken"
  | "lighten"
  | "difference"
  | "exclusion"
  | "hue"
  | "saturation"
  | "color"
  | "luminosity";

export type ComfyPostProcessMode =
  | "auto"
  | "align_and_blend"
  | "pixel_exact"
  | "raw";

export interface ComfyPromptNode {
  class_type: string;
  inputs: Record<string, unknown>;
  _meta?: {
    title?: string;
    cnr_id?: string;
    ver?: string;
    [key: string]: unknown;
  };
}

export type ComfyApiPrompt = Record<string, ComfyPromptNode>;

export interface ComfyPromptInputBinding {
  nodeId: string;
  field: string;
  kind: "text" | "super_loader";
  optional?: boolean;
}

export interface ComfyImageInputBinding {
  nodeId: string;
  field: string;
  kind: "load_image" | "super_loader";
  maxCount?: number;
}

export interface ComfyMaskInputBinding {
  nodeId: string;
  field: string;
  kind: "load_image_mask" | "load_image_alpha" | "super_loader";
  invert?: boolean;
}

export interface ComfyLayerInputBinding {
  id: string;
  nodeId: string;
  field: string;
  label: string;
  required: boolean;
}

export type ComfyResolutionTier = "auto" | "0.5K" | "1K" | "1.5K" | "2K" | "4K";

export interface ComfyReferenceSizeTarget {
  nodeId: string;
  field: string;
  kind: "megapixels" | "resolution_edge" | "largest_size";
}

export interface ComfySizeInputBinding {
  widthTarget?: { nodeId: string; field: string };
  heightTarget?: { nodeId: string; field: string };
  superLoaderNodeId?: string;
  resolutionBoardNodeId?: string;
  /** Optional edit/processing node target kept in sync with the chosen resolution tier. */
  referenceSizeTarget?: ComfyReferenceSizeTarget;
  multipleOf: number;
  minSide?: number;
  maxSide?: number;
  /** Optional minimum total megapixels floor (e.g. 4.0 MP for native 2K–4K models). */
  minMegapixels?: number;
  megapixels?: number;
  resolutionTiers?: ComfyResolutionTier[];
  defaultResolutionTier?: ComfyResolutionTier;
}

export interface ComfySeedInputBinding {
  nodeId: string;
  field: string;
  mode: "randomize" | "fixed";
}

export type ComfyParamControlType =
  | "picker"
  | "segments"
  | "slider"
  | "toggle"
  | "textfield"
  | "number"
  | "lora_stack";

export type ComfyLoraStackFormat = "comfy_group" | "rgthree";

export interface ComfyLoraStackItem {
  name: string;
  strength: number;
  enabled: boolean;
}

export interface ComfyParamBinding {
  id: string;
  nodeId: string;
  field: string;
  label: string;
  placement: "primary" | "advanced";
  type: ComfyParamControlType;
  format?: ComfyLoraStackFormat;
  defaultValue: string | number | boolean;
  min?: number;
  max?: number;
  step?: number;
  maxItems?: number;
  options?: Array<{ value: string; label?: string }>;
  dynamicEnum?: { classType: string; inputName: string };
}

export interface ComfyOutputBinding {
  nodeId: string;
  role: ComfyOutputRole;
  layerName?: string;
  blendMode?: ComfyBlendMode;
  opacity?: number;
  postProcess?: ComfyPostProcessMode;
}

export interface ComfyCropStitchConfig {
  enabled: boolean;
  contextPaddingRatio: number;
  minPaddingPx: number;
}

export interface ComfyWorkflowBinding {
  inputs: {
    prompt?: ComfyPromptInputBinding;
    negativePrompt?: { nodeId: string; field: string };
    sourceImage?: ComfyImageInputBinding;
    mask?: ComfyMaskInputBinding;
    referenceImages?: ComfyImageInputBinding[];
    layers?: ComfyLayerInputBinding[];
    size?: ComfySizeInputBinding;
    seeds?: ComfySeedInputBinding[];
  };
  params: ComfyParamBinding[];
  outputs: ComfyOutputBinding[];
  cropStitch?: ComfyCropStitchConfig;
}

export interface ComfyModelRef {
  classType: string;
  field: string;
  value: string;
}

export interface ComfyWorkflowRequirements {
  nodeClasses: string[];
  modelRefs: ComfyModelRef[];
}

export interface HenjiWorkflowPackage {
  schemaVersion: typeof HENJI_BRIDGE_SCHEMA_VERSION;
  id: string;
  name: string;
  revision: number;
  updatedAt: string;
  contentHash: string;
  category: ComfyWorkflowCategory;
  supportedModes?: ComfyWorkflowCategory[];
  bindingSource: "auto" | "custom" | "contract_nodes";
  prompt: ComfyApiPrompt;
  uiWorkflow?: Record<string, unknown> | null;
  binding: ComfyWorkflowBinding;
  requirements: ComfyWorkflowRequirements;
}

export interface ComfyWorkflowSummary {
  id: string;
  name: string;
  revision: number;
  updatedAt: string;
  contentHash: string;
  category: ComfyWorkflowCategory;
  supportedModes?: ComfyWorkflowCategory[];
  bindingSource: "auto" | "custom" | "contract_nodes";
}

export interface ComfyServerConfig {
  enabled: boolean;
  baseUrl: string;
  hasToken?: boolean;
}

export interface ComfyServerConfigState extends ComfyServerConfig {
  /** True once the user has explicitly toggled ComfyUI in the Photoshop UI. */
  enabledByUser?: boolean;
  /** Timestamp (ms) when the user explicitly toggled ComfyUI in the UI. */
  enabledUpdatedAt?: number;
  /** Timestamp (ms) when baseUrl was last updated locally or from shared sync. */
  endpointUpdatedAt?: number;
  /** Latest installer autoEnableAt timestamp (ms) already processed locally. */
  appliedAutoEnableAt?: number;
}

export interface ComfyCapabilities {
  bridgeAvailable: boolean;
  protocolVersion: number;
  nodeVersion?: string;
  comfyuiVersion?: string;
  rawBlobTransfer: boolean;
  workflowSync: boolean;
  preflight: boolean;
  rawOutputTransfer: boolean;
  svgOutput?: boolean;
  jobsApi: boolean;
  jobCancel?: boolean;
  telemetry?: boolean;
}

export interface ComfyPreflightMissingModel {
  classType: string;
  field: string;
  requested: string;
  normalizedMatch?: string | null;
  availableOptions?: string[];
}

export function comfyModelOverrideKey(
  classType: string,
  field: string,
  requested: string,
): string {
  return `${classType}::${field}::${requested}`;
}

export interface ComfyVramResolutionBudget {
  vramTotalBytes: number;
  vramReservedBytes?: number;
  ramTotalBytes?: number;
  unetBytes?: number;
  clipBytes?: number;
  usesCfg?: boolean;
  isMultiRef?: boolean;
  isLayered?: boolean;
  usesTiledVae?: boolean;
  safeMegapixels: number;
  maxSide: number;
}

export interface ComfyPreflightMissingNodesBySource {
  core: string[];
  henjicc: string[];
  thirdParty: string[];
}

export interface ComfyPreflightResult {
  ok: boolean;
  missingNodes: string[];
  missingNodesBySource?: ComfyPreflightMissingNodesBySource;
  comfyuiVersion?: string;
  missingModels: ComfyPreflightMissingModel[];
  pathRemaps: Record<string, string>;
  vramBudget?: ComfyVramResolutionBudget;
}

export interface CropStitchPlan {
  documentWidth: number;
  documentHeight: number;
  selectionBounds: SelectionBounds;
  cropBounds: SelectionBounds;
  modelInputSize: { width: number; height: number };
  featherRadius: number;
  maskExpandPixels: number;
  revealMask?: EraseRevealMask;
}

export interface ComfyOutputArtifact {
  nodeId: string;
  resultIndex: number;
  role: ComfyOutputRole;
  layerName?: string;
  blendMode?: ComfyBlendMode;
  opacity?: number;
  postProcess?: ComfyPostProcessMode;
  format?: "png" | "svg";
  hasAlpha?: boolean;
  width?: number;
  height?: number;
  /** Optional server-side temp/output coordinate for raw fast-path reads. */
  remoteFile?: {
    filename: string;
    subfolder: string;
    type: "temp" | "output" | "input";
  };
}

export interface ComfyToolTaskResult {
  kind: "comfyui-outputs";
  workflowId: string;
  workflowName: string;
  source: DocumentTargetSnapshot & { name?: string };
  cropPlan?: Omit<CropStitchPlan, "revealMask">;
  outputs: ComfyOutputArtifact[];
}

export type ComfyExecutionStage =
  | "uploading"
  | "queued"
  | "loading_model"
  | "preparing"
  | "sampling"
  | "decoding"
  | "executing"
  | "downloading";

export interface ComfyLiveTaskState {
  phase?: "uploading" | "queued" | "executing" | "downloading";
  stage?: ComfyExecutionStage;
  progress?: number;
  queuePosition?: number;
  currentNodeId?: string;
  currentNodeTitle?: string;
  step?: number;
  maxSteps?: number;
  previewUrl?: string;
}

/** Non-persisted live progress of a task: provider concurrency, batch counters, ComfyUI stage. */
export interface TaskLiveState extends ComfyLiveTaskState {
  providerId?: string;
  activeSlots?: number;
  queuedSlots?: number;
  completedCount?: number;
  failedCount?: number;
  targetCount?: number;
}

export interface ComfySystemTelemetry {
  gpuName?: string;
  gpuUtil?: number;
  gpuTemp?: number;
  vramUsedBytes?: number;
  vramTotalBytes?: number;
  vramReservedBytes?: number;
  ramUsedBytes?: number;
  ramTotalBytes?: number;
  cpuUtil?: number;
  queueRunning?: number;
  queuePending?: number;
  unifiedMemory?: boolean;
  vramDedicatedTotalBytes?: number;
  vramDedicatedUsedBytes?: number;
  vramSharedTotalBytes?: number;
  vramSharedUsedBytes?: number;
  physicalRamTotalBytes?: number;
  telemetrySource?: string;
}
