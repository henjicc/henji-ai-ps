import type {
  ModelCapabilities,
  ModelUiControl,
  ModelUiControlValue,
  ParamLimit,
} from "../core/types";
import type { ToolParamDef } from "../core/types/tool";
import type {
  ComfyExecutionStage,
  ComfyPreflightResult,
  ComfySystemTelemetry,
} from "../core/types/comfyui";
import type {
  ConcreteLlmProviderId,
  PromptOptimizationConfig,
} from "../core/prompt-optimization";
import type { PromptPresetClickAction } from "../infrastructure/storage";
import type {
  RunningHubBalanceResult,
  RunningHubEntrySummary,
  RunningHubSite,
  RunningHubStateResult,
} from "../infrastructure/runninghub";
import type { LangCode } from "../i18n";
import type { MaskMode } from "../photoshop/commands/layer";
import type { UpscaleDestination } from "../photoshop/commands/upscale-result";
import type { DocumentLayerSummary } from "../photoshop/queries/comfy-capture";
import type {
  ActiveCanvasPreview,
  DocumentLayerWithThumbnail,
} from "../photoshop/queries/thumbnails";
import type { TaskStatus, TabType } from "../store/task-store";
import type { TaskDiagnosticRecord } from "../core/types/task-diagnostic";
import type {
  DiagnosticComfySummary,
  DiagnosticEntry,
} from "../infrastructure/diagnostics/ring-buffer";
import type { CreateControls } from "../features/create/use-cases/run-create-generation";
import type {
  ArtboardDocumentContext,
  OutputDestination,
} from "../core/types/artboard";
import type {
  CropExpansionErrorReason,
  OutpaintAnchor,
  OutpaintExpansion,
  OutpaintMode,
  OutpaintPresetId,
  OutpaintRect,
} from "../core/outpaint";
import type { OutpaintCanvasContext } from "../photoshop/commands/outpaint-crop";
import type {
  OutpaintCropBaseline,
  OutpaintDetectedExpansion,
  OutpaintSizingMode,
} from "../store/outpaint-store";

export type {
  CreateControls,
  CropExpansionErrorReason,
  MaskMode,
  OutpaintAnchor,
  OutpaintCanvasContext,
  OutpaintCropBaseline,
  OutpaintDetectedExpansion,
  OutpaintExpansion,
  OutpaintMode,
  OutpaintPresetId,
  OutpaintRect,
  OutpaintSizingMode,
  RunningHubBalanceResult,
  RunningHubEntrySummary,
  RunningHubSite,
  RunningHubStateResult,
};

export type PanelId = "ai-gen-panel";

export type PsThemeName = "darkest" | "dark" | "medium" | "light";

export interface PsThemePayload {
  theme: PsThemeName;
  tokens: {
    background: string;
    backgroundHover: string;
    backgroundGroup: string;
    widgetBackground: string;
    text: string;
    textSecondary: string;
    border: string;
  };
}

export interface SerializedModelSummary {
  id: string;
  name: string;
  provider: string;
  providerId: string;
  hidden: boolean;
  defaultHidden?: boolean;
  editEnabled: boolean;
  generateEnabled: boolean;
  refImagesEnabled: boolean;
  refImagesGenerateEnabled: boolean;
  maxRefImages: number;
  maxRefImagesGenerate: number;
  promptOptional: boolean;
  hasChannels: boolean;
}

export interface SerializedProviderInfo {
  id: string;
  labelKey: string;
  apiKeyUrl: string;
  enabled: boolean;
  hasKey: boolean;
}

export interface ResolvedUiControlOption {
  value: string;
  label: string;
  tooltip?: string;
  missing?: boolean;
}

export interface ResolvedUiControl {
  id: string;
  label: string;
  tooltip?: string;
  type: ModelUiControl["type"];
  placement: ModelUiControl["placement"];
  value: ModelUiControlValue;
  options: ResolvedUiControlOption[];
  min?: number;
  max?: number;
  step?: number;
  maxItems?: number;
  disabled: boolean;
  disabledHint?: string;
}

export interface ResolvedModelPriceEstimate {
  text: string;
  title: string;
}

export interface ResolvedModelUiState {
  modelId: string;
  refImagesEnabled: boolean;
  maxRefImages: number;
  promptOptional: boolean;
  capabilities: ModelCapabilities;
  /** Unified 1..6 multi-image fan-out support (false for multi-semantic ComfyUI workflows). */
  supportsBatchCount: boolean;
  paramLimits: Record<string, ParamLimit>;
  channels: Array<{ id: string; label: string; tooltip?: string }>;
  activeChannelId?: string;
  activeChannelTooltip?: string;
  resolutionOptions: string[];
  effectiveResolution: string;
  qualityOptions: string[];
  showQualitySelect: boolean;
  supportedRatios: string[];
  primaryControls: ResolvedUiControl[];
  advancedControls: ResolvedUiControl[];
  normalizedModelParams: Record<string, ModelUiControlValue>;
  priceEstimate: ResolvedModelPriceEstimate | null;
}

export type ModelUiStateResult = ResolvedModelUiState;

export interface SerializedTaskLiveState {
  phase?: "uploading" | "queued" | "executing" | "downloading";
  stage?: ComfyExecutionStage;
  progress?: number;
  queuePosition?: number;
  currentNodeTitle?: string;
  step?: number;
  maxSteps?: number;
  providerId?: string;
  activeSlots?: number;
  queuedSlots?: number;
  completedCount?: number;
  failedCount?: number;
  targetCount?: number;
}

export interface SerializedTask {
  taskId: string;
  documentId: number;
  documentName: string;
  tabType: TabType;
  attachCanvas?: boolean;
  modelId: string;
  prompt: string;
  status: TaskStatus;
  stage?: "capture" | "generate";
  progress: number;
  liveState?: SerializedTaskLiveState;
  estimatedSeconds: number;
  createdAt: number;
  completedAt: number | null;
  errorMessage: string;
  /** Preview-safe thumbnail URLs (blob: URLs resolved to data: URLs on UXP, or lightweight 256px thumbs on Companion). */
  resultUrls: string[];
  /** Full-resolution preview URLs for Lightbox / "Use as reference" when `resultUrls` carries downscaled thumbnails. */
  fullResultUrls?: string[];
  /** True when deferred local history thumbnails can render immediately without hydrating full binary assets. */
  thumbnailsReady?: boolean;
  /** Per-result SVG flag resolved on host (covers opaque remote URLs and restored blobs). */
  resultIsSvg?: boolean[];
  currentSelectedIndex: number;
  hasPlacedLayer: boolean;
  hasPendingPlacement: boolean;
  isOpen: boolean;
  /** Results can be placed: source document is open, or they go to their own new document. */
  canPlace: boolean;
  deferredHistory: boolean;
  interrupted: boolean;
  hasCheckpoint: boolean;
  toolResultKind: "upscale" | "layer-decomposition" | "comfyui-outputs" | null;
  /** True when the task's outputs can be placed or spread directly onto Photoshop Artboards. */
  canPlaceToArtboard?: boolean;
  /** Target output count for unified 1..6 multi-image tasks (default 1). */
  targetCount?: number;
  /** Failed subtask count within a multi-image fan-out task. */
  failedSubtasks?: number;
}

export interface SerializedToolDef {
  id: string;
  name: string;
  custom: boolean;
  hideRunButton: boolean;
  parameters: ToolParamDef[];
}

export interface SerializedUpscaleParamOption {
  value: string | number;
  label: string;
}

export interface SerializedUpscaleParam {
  id: string;
  label: string;
  type: "dropdown" | "number" | "switch" | "text";
  value: string | number | boolean;
  min?: number;
  max?: number;
  step?: number;
  isNumericDropdown?: boolean;
  options?: SerializedUpscaleParamOption[];
}

export interface SerializedUpscaleModel {
  id: string;
  name: string;
  provider: string;
  providerId: string;
}

export interface SerializedEraseModel {
  id: string;
  name: string;
  provider: string;
  providerId: string;
  options: Array<{
    id: string;
    labelKey: string;
    default: string;
    choices: Array<{ value: string; labelKey: string }>;
  }>;
}

export interface SerializedLayerModel {
  id: string;
  name: string;
  provider: string;
  providerId: string;
  sizes: string[];
}

export interface SerializedComfyWorkflowRecord {
  id: string;
  name: string;
  category: string;
  supportedModes?: string[];
  source: "synced" | "imported";
  enabled: boolean;
}

export interface HostSettingsSnapshot {
  language: LangCode;
  adjustRatio: boolean;
  autoAlignment: boolean;
  colorCorrection: boolean;
  showPriceEstimate: boolean;
  promptPresetClickAction: PromptPresetClickAction;
  showComfyTelemetry: boolean;
  persistTaskHistory: boolean;
  taskHistoryRetentionHours: number;
  taskHistoryCacheLimitMb: number;
  ratioPresets: string[];
  maskMode: MaskMode;
  defaultModelId: string | null;
  eraseModelId: string | null;
  comfyConfig: {
    enabled: boolean;
    baseUrl: string;
  };
  promptOptimization: {
    config: PromptOptimizationConfig;
    ready: boolean;
    effectiveProviderName?: string;
    effectiveModelId?: string;
    recommendedCandidate?: SerializedRecommendedPromptOptCandidate | null;
  };
}

export interface SerializedUpdateState {
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  hasActiveUpdate: boolean;
  ignoredVersion: string | null;
  notes: string;
  downloadUrl: string;
  releaseUrl: string;
  checkedAt: number | null;
  comfyNode: {
    installedVersion: string | null;
    latestVersion: string;
    hasUpdate: boolean;
    releaseUrl: string;
  } | null;
}

export interface HostSnapshot {
  isDev: boolean;
  pluginVersion: string;
  onboardingDismissed: boolean;
  hasAnyConfiguredEngine: boolean;
  updateState: SerializedUpdateState;
  settings: HostSettingsSnapshot;
  providers: SerializedProviderInfo[];
  allModels: SerializedModelSummary[];
  visibleModels: SerializedModelSummary[];
  tasks: SerializedTask[];
  activeDocumentId: number | null;
  canvasRevision: number;
  comfyCatalogRevision?: number;
  historyHealth: {
    issue: "save" | "restore" | "partial" | null;
    cacheBytes: number;
  };
  eraseState: {
    active: boolean;
    adjustingSelection: boolean;
    busy: boolean;
  };
  outpaintState: {
    isCropSessionActive: boolean;
    cropSessionDocId: number | null;
    cropCommitted: boolean;
    cropError: string | null;
    detectedExpansion: OutpaintDetectedExpansion | null;
    busy: boolean;
  };
  upscaleLastResult: {
    taskId?: string;
    sourceName: string;
  } | null;
  layerDecompHasRetry?: boolean;
  tools: SerializedToolDef[];
  upscaleModels: SerializedUpscaleModel[];
  eraseModels: SerializedEraseModel[];
  layerModels: SerializedLayerModel[];
}

export type ToastTone = "info" | "success" | "error";

export interface TaskReferenceImageMeta {
  name?: string;
  layerId?: number;
  artboardId?: number;
  artboardDocumentId?: number;
}

export interface SerializedTaskReferenceImage extends TaskReferenceImageMeta {
  url: string;
}

export interface ApplyTaskParamsPayload {
  seq: number;
  tabType: "create";
  attachCanvas: boolean;
  modelId: string;
  prompt: string;
  controls: CreateControls;
  maskMode?: MaskMode;
  feather?: number;
  outputAspectRatio?: string;
  outputDestination?: OutputDestination;
  followSelection?: boolean;
  includeFullCanvasRef?: boolean;
  referenceImages?: SerializedTaskReferenceImage[];
  targetDocumentId?: number;
}

export interface HostDecodeImageRequestPayload {
  mimeType: string;
  /** Base64-encoded raw image bytes (PNG/JPEG/WebP/AVIF/GIF). */
  dataBase64: string;
  maxEdge?: number;
}

export interface HostDecodeImageSuccessPayload {
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  /** Base64-encoded chunky 8-bit RGBA (`width * height * 4` bytes). */
  rgbaBase64: string;
}

export type WebViewToHostMessage =
  | { kind: "ready"; panelId: PanelId }
  | { kind: "rpc-req"; panelId: PanelId; id: string; method: string; args?: unknown }
  | ({
      kind: "host-decode-image-res";
      panelId: PanelId;
      id: string;
      ok: true;
    } & HostDecodeImageSuccessPayload)
  | {
      kind: "host-decode-image-res";
      panelId: PanelId;
      id: string;
      ok: false;
      error: string;
    };

export interface PromptOptStreamPayload {
  requestId: string;
  phase: "started" | "delta" | "done";
  reasoning: string;
  content: string;
}

export type HostToWebViewMessage =
  | { kind: "theme"; payload: PsThemePayload }
  | { kind: "snapshot"; payload: HostSnapshot }
  | { kind: "rpc-res"; id: string; ok: true; result?: unknown }
  | { kind: "rpc-res"; id: string; ok: false; error: string }
  | { kind: "toast"; tone: ToastTone; message: string }
  | { kind: "apply-task-params"; payload: ApplyTaskParamsPayload }
  | { kind: "prompt-opt-stream"; payload: PromptOptStreamPayload }
  | { kind: "outpaint-state-changed"; payload: OutpaintStateResult }
  | ({
      kind: "host-decode-image-req";
      id: string;
    } & HostDecodeImageRequestPayload);

export interface CrossArtboardRefSlot {
  index: number;
  artboardId: number;
  artboardDocumentId?: number;
}

export interface CreateRunRpcArgs {
  modelId: string;
  prompt: string;
  attachCanvas: boolean;
  referenceImages: string[];
  referenceImageMeta?: TaskReferenceImageMeta[];
  artboardRefs?: CrossArtboardRefSlot[];
  controls: CreateControls;
  /** Number of independent generations to fan out (1..6, default 1). */
  count?: number;
  maskMode?: MaskMode;
  feather?: number;
  followSelection?: boolean;
  includeFullCanvasRef?: boolean;
  outputDestination?: OutputDestination;
  outputAspectRatio?: string;
}

export interface CreateRunRpcResult {
  taskId: string;
}

export interface EraseConfirmDrawingRpcArgs {
  /** Number of independent erase calls to fan out (1..6, default 1). */
  count?: number;
}

export interface EraseConfirmSelectionRpcArgs {
  /** Number of independent erase calls to fan out (1..6, default 1). */
  count?: number;
}

export interface EraseConfirmRpcResult {
  taskId: string | null;
}

export interface PlaceToolResultArgs {
  taskId: string;
  destination?: UpscaleDestination;
  /** Optional 0-based index into `task.resultUrls` for ComfyUI batch replacement. */
  urlIndex?: number;
}

export interface CancelManyTasksRpcArgs {
  taskIds: string[];
}

export interface CancelManyTasksRpcResult {
  cancelledCount: number;
}

export type ArtboardContextResult = ArtboardDocumentContext;

export interface InitModelControlsArgs {
  modelId: string;
  isEditMode: boolean;
  hasImageInputs?: boolean;
}

export interface ResolveModelUiArgs {
  modelId: string;
  controls: CreateControls;
  isEditMode: boolean;
  hasImageInputs: boolean;
  refImageCount?: number;
  /** Number of outputs for live price estimate multiplication (1..6, default 1). */
  count?: number;
}

export type ComfyTelemetryResult = ComfySystemTelemetry | null;

export interface ComfyTestResult {
  bridgeAvailable: boolean;
  nodeVersion?: string;
  comfyuiVersion?: string;
}

export interface ComfySyncResult {
  records: SerializedComfyWorkflowRecord[];
  syncedCount: number;
}

export interface ComfyImportResult {
  records: SerializedComfyWorkflowRecord[];
  importedName?: string;
}

export type LayerListResult = DocumentLayerSummary[];
export type LayerThumbnailListResult = DocumentLayerWithThumbnail[];
export type ActiveCanvasPreviewResult = ActiveCanvasPreview | null;
export type PreflightRpcResult = ComfyPreflightResult;
export type UpscaleRunArgs = {
  modelId: string;
  params: Record<string, string | number | boolean>;
  destination: UpscaleDestination;
  reuse: boolean;
};
export interface UpscaleRunRpcResult {
  taskId: string | null;
  message?: string;
}
export type LayerDecompRunArgs = {
  modelId: string;
  size: string;
  prompt: string;
  retry: boolean;
};
export interface LayerDecompRunRpcResult {
  taskId: string | null;
  message?: string;
  hasRetry?: boolean;
}

export type ToolPriceEstimateArgs =
  | {
      kind: "erase";
      modelId: string;
      options?: Record<string, string>;
      count?: number;
    }
  | {
      kind: "upscale";
      modelId: string;
      params?: Record<string, string | number | boolean>;
    }
  | {
      kind: "layer-decomposition";
      modelId: string;
      size: string;
    }
  | {
      kind: "outpaint";
      modelId: string;
      targetWidth?: number;
      targetHeight?: number;
      totalCalls?: number;
      controls?: CreateControls;
    };

export interface SerializedOutpaintModelSummary {
  id: string;
  name: string;
  provider: string;
  providerId: string;
  kind: "native-outpaint" | "edit-model" | "comfyui-workflow";
  isNativeOutpaint: boolean;
  isComfyUi: boolean;
  promptOptional: boolean;
  maxEdge: number;
  minRatio: number;
  maxRatio: number;
  maxSideExpand?: number;
  supportsFullCanvasRef: boolean;
  hasChannels: boolean;
}

export interface SerializedOutpaintStoreState {
  sizingMode: OutpaintSizingMode;
  executionMode: OutpaintMode;
  presetId: OutpaintPresetId | null;
  anchor: OutpaintAnchor;
  manualExpansion: OutpaintExpansion;
  modelId: string | null;
  prompt: string;
  isCropSessionActive: boolean;
  cropSessionDocId: number | null;
  cropBaseline: OutpaintCropBaseline | null;
  cropCommitted: boolean;
  cropError: string | null;
  detectedExpansion: OutpaintDetectedExpansion | null;
  busy: boolean;
}

export interface OutpaintGetStateRpcArgs {
  documentId?: number;
}

export interface OutpaintStateResult {
  canvas: OutpaintCanvasContext | null;
  models: SerializedOutpaintModelSummary[];
  defaultModelId: string | null;
  state: SerializedOutpaintStoreState;
}

export interface OutpaintPlanRpcArgs {
  mode?: OutpaintMode;
  presetId?: OutpaintPresetId | null;
  anchor?: OutpaintAnchor;
  expansion?: Partial<OutpaintExpansion> | null;
  modelId: string;
  controls?: CreateControls;
  origWidth?: number;
  origHeight?: number;
  documentId?: number;
}

export interface OutpaintPlanPreview {
  origWidth: number;
  origHeight: number;
  targetWidth: number;
  targetHeight: number;
  effectiveMode: "whole" | "strip";
  totalCalls: number;
  stageCount: number;
  estimatedUpscaleFactor: number;
  priceEstimate: ResolvedModelPriceEstimate | null;
  priceEstimateText: string | null;
  expansion: OutpaintExpansion;
  originalRectInTarget: OutpaintRect;
  reason: string;
  willScaleForNativeLimit?: boolean;
}

export interface OutpaintStartCropRpcArgs {
  documentId?: number;
}

export interface OutpaintStartCropResult {
  documentId: number;
  prevWidth: number;
  prevHeight: number;
  resolution: number;
  isArtboard: boolean;
  activeArtboardId: number | null;
  activeArtboardRect: OutpaintRect | null;
}

export interface OutpaintCancelCropRpcArgs {
  revertCropHistory?: boolean;
}

export interface OutpaintCancelCropResult {
  revertedHistory: boolean;
}

export interface OutpaintRunRpcArgs {
  modelId: string;
  mode?: OutpaintMode;
  expansion: OutpaintExpansion;
  originalRect?: OutpaintRect | null;
  alreadyExpandedByCrop?: boolean;
  prompt?: string;
  controls?: CreateControls;
  documentId?: number;
  featherWidth?: number;
}

export interface OutpaintRunRpcResult {
  taskId: string | null;
  status: "running" | "completed" | "failed" | "cancelled";
  placedLayerIds: number[];
  effectiveMode: "whole" | "strip";
  totalCalls: number;
  errorMessage?: string;
}

export interface SerializedPromptOptProviderPreset {
  id: ConcreteLlmProviderId;
  displayName: string;
  defaultModelId: string;
  recommendedModels: Array<{
    id: string;
    label: string;
    supportsVision: boolean;
    recommended?: boolean;
  }>;
  apiKeyUrl: string;
  baseUrlPlaceholder: string;
  supportsKeyReuse: boolean;
  requiresBaseUrl: boolean;
  optionalBaseUrl: boolean;
  supportsModelDiscovery: boolean;
}

export interface PromptOptSettingsStateResult {
  config: PromptOptimizationConfig;
  presets: SerializedPromptOptProviderPreset[];
  dedicatedKeys: Record<string, string>;
  reusableMainKeyProviders: ConcreteLlmProviderId[];
  ready: boolean;
  effectiveProviderId?: ConcreteLlmProviderId;
  effectiveProviderName?: string;
  effectiveModelId?: string;
  effectiveKeySource?: "dedicated" | "reused";
}

export interface OptimizePromptRpcArgs {
  requestId: string;
  modelId: string;
  prompt: string;
  isEditMode: boolean;
  isLayerDecomposition?: boolean;
  controls?: CreateControls;
  referenceLabels: string[];
  referenceImages?: string[];
  hasCanvasSelection?: boolean;
  includeFullCanvasRef?: boolean;
}

export type OptimizePromptRpcResult =
  | {
      ok: true;
      optimizedPrompt: string;
      providerName: string;
      modelId: string;
      usedVisualContext: boolean;
      forceEnglish: boolean;
    }
  | {
      ok: false;
      code:
        | "not_configured"
        | "missing_api_key"
        | "missing_base_url"
        | "missing_model"
        | "cancelled"
        | "empty_prompt"
        | "error";
      message: string;
    };

export interface DiscoverLlmModelsRpcResult {
  models: Array<{
    id: string;
    label: string;
  }>;
}

export interface SerializedManagedLlmModel {
  id: string;
  label: string;
  supportsVision: boolean;
  recommended: boolean;
  enabled: boolean;
  removable: boolean;
}

export interface SerializedManagedLlmProvider {
  id: ConcreteLlmProviderId;
  displayName: string;
  enabled: boolean;
  hasKey: boolean;
  keySource: "dedicated" | "reused" | "none";
  baseUrl: string;
  baseUrlPlaceholder: string;
  requiresBaseUrl: boolean;
  optionalBaseUrl: boolean;
  supportsModelDiscovery: boolean;
  apiKeyUrl: string;
  isDual: boolean;
  models: SerializedManagedLlmModel[];
}

export interface SerializedRecommendedPromptOptCandidate {
  providerId: ConcreteLlmProviderId;
  providerName: string;
  modelId: string;
  modelLabel: string;
  supportsVision: boolean;
  recommended: boolean;
  baseUrl: string;
}

export interface TaskDiagnosticContextResult {
  taskId: string;
  tabType: TabType;
  attachCanvas?: boolean;
  modelId: string;
  modelName?: string;
  providerId: string;
  providerName?: string;
  status: TaskStatus;
  stage?: string;
  progress: number;
  createdAt: number;
  completedAt: number | null;
  interrupted?: boolean;
  hasCheckpoint: boolean;
  checkpointEngine?: "sdk" | "comfyui" | "runninghub";
  targetCount: number;
  failedSubtasks: number;
  resultCount: number;
  promptChars: number;
  negativePromptChars?: number;
  safeParams: Record<string, string | number | boolean>;
  liveState?: SerializedTaskLiveState;
  toolResultKind?: string;
  errorMessage: string;
  documentWidth?: number;
  documentHeight?: number;
  selectionWidth?: number;
  selectionHeight?: number;
  outputDestination?: string;
  outputAspectRatio?: string;
  maskMode?: string;
  feather?: number;
  hasTrace: boolean;
  diagnostics?: TaskDiagnosticRecord;
  comfySummary?: DiagnosticComfySummary;
  ringEntries?: DiagnosticEntry[];
}

export interface UnifiedSettingsStateResult {
  providerKeys: Record<string, string>;
  allImageModels: SerializedModelSummary[];
  comfyToken: string;
  comfyRecords: SerializedComfyWorkflowRecord[];
  llmProviders: SerializedManagedLlmProvider[];
  promptOptConfig: PromptOptimizationConfig;
  promptOptRecommended: SerializedRecommendedPromptOptCandidate | null;
  promptOptResolved: {
    ready: boolean;
    providerId?: ConcreteLlmProviderId;
    providerName?: string;
    modelId?: string;
    keySource?: "dedicated" | "reused";
  };
}
