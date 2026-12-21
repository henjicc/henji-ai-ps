import { version as PLUGIN_VERSION } from "../../package.json";
import { os, uxp } from "../globals";
import { app, fs, formats } from "../photoshop/host";
import {
  createRatioSelection,
  restoreSelection,
} from "../photoshop/commands/selection";
import {
  applySelectionAdjustment,
  deleteLayerIfExists,
} from "../photoshop/commands/erase-mask";
import {
  isLayerVisible,
  setLayerVisibility,
  type MaskMode,
} from "../photoshop/commands/layer";
import type { UpscaleDestination } from "../photoshop/commands/upscale-result";
import { quickExportLayersToPngBase64 } from "../photoshop/queries/layer_export";
import { listDocumentLayers } from "../photoshop/queries/comfy-capture";
import {
  captureActiveCanvasThumbnail,
  captureArtboardAsDataUrl,
  listDocumentLayersWithThumbnails,
} from "../photoshop/queries/thumbnails";
import {
  queryArtboardContext,
  resolveActiveScopeBounds,
} from "../photoshop/queries/artboards";
import { ModelManager } from "../core/models/model-manager";
import {
  getAvailableModelChannels,
  getEffectiveModelSettings,
  resolveEffectiveResolution,
  validateReferenceImageCount,
} from "../core/models/model-channel";
import {
  getVisibleModelUiControls,
  initModelUiControlValues,
  isModelUiControlDisabled,
  normalizeModelUiControlValues,
  resolveModelUiControlOptions,
} from "../core/models/model-ui-controls";
import {
  clampBatchCount,
  isComfyWorkflowBatchCountSupported,
  psCaptureMutex,
  resolveEffectiveRatios,
} from "../core/use-cases/run-generation";
import type { AsyncMutex } from "../core/scheduler/provider-concurrency";
import {
  computeExpansionFromCropDescriptor,
  computeExpansionFromPreset,
  makeOutpaintRect,
  planOutpaintExecution,
  type CropExpansionErrorReason,
  type OutpaintAnchor,
  type OutpaintExpansion,
  type OutpaintMode,
  type OutpaintPresetId,
} from "../core/outpaint";
import { getEraseModels } from "../models/erase";
import {
  getOutpaintSelectableModels,
  isNativeOutpaintModelId,
} from "../models/outpaint";
import {
  cancelOutpaintCropSession,
  queryOutpaintCanvasContext,
  startOutpaintCropSession,
  type OutpaintCropCommittedEvent,
} from "../photoshop/commands/outpaint-crop";
import {
  getUpscaleModels,
  upscaleDefaults,
  visibleUpscaleParams,
} from "../infrastructure/ai-sdk/upscale-models";
import { sanitizeLogValue } from "../infrastructure/ai-sdk/logger";
import { copyText } from "../infrastructure/clipboard";
import {
  formatDiagnosticReport,
  getDiagnosticCount,
  type DiagnosticDocumentSummary,
} from "../infrastructure/diagnostics/ring-buffer";
import { warmProviderEndpointIfConfigured } from "../infrastructure/ai-sdk/endpoint-warmup";
import {
  estimateErasePrice,
  estimateLayerDecompositionPrice,
  estimateModelPrice,
  estimateOutpaintPrice,
  estimateUpscalePrice,
} from "../infrastructure/ai-sdk/price-estimate";
import {
  discoverPromptOptimizationModels,
  findRecommendedPromptOptCandidate,
  getPromptOptimizationProviderPresets,
  listManagedLlmProviders,
  resolveEffectivePromptOptimizationTarget,
} from "../infrastructure/ai-sdk/llm-prompt-optimizer";
import {
  PROMPT_OPTIMIZATION_PROVIDER_IDS,
  type ConcreteLlmProviderId,
} from "../core/prompt-optimization";
import {
  deleteComfyWorkflow,
  extractComfyWorkflowId,
  fetchComfyUiTelemetry,
  freeComfyUiMemory,
  getCachedComfyCapabilities,
  getComfyWorkflowPackage,
  isComfyModelId,
  listComfyWorkflowRecords,
  openAndImportLocalComfyWorkflowJson,
  runComfyWorkflowPreflight,
  saveComfyWorkflowModelOverrides,
  syncComfyConfigFromSharedFile,
  syncComfyModelsToManager,
  syncRemoteComfyWorkflows,
  syncRemoteComfyWorkflowsIfChanged,
  testComfyUiConnection,
  toggleComfyWorkflowEnabled,
  writeSharedComfyEndpoint,
  type ComfyWorkflowRecord,
} from "../infrastructure/comfyui";
import { getLastComfyTelemetrySnapshot } from "../infrastructure/comfyui/runtime";
import {
  SILENT_CHECK_INTERVAL_MS,
  SITE_BASE_URL,
  SITE_DOWNLOAD_URL,
  checkForPluginAndNodeUpdates,
  type UpdateCheckResult,
} from "../infrastructure/updater";
import {
  addCustomLlmModels,
  getApiKey,
  getAutoAlignmentEnabled,
  getColorCorrectionEnabled,
  getComfyUiConfig,
  getComfyUiConfigState,
  getComfyUiToken,
  getDefaultModel,
  getDefaultPresets,
  getEraseModelId,
  getIgnoredUpdateVersion,
  getLastUpdateCheckAt,
  getLlmApiKey,
  getMaskMode,
  getPromptOptimizationConfig,
  getProviderConfig,
  getProviders,
  getRatioPresets,
  getShowPriceEstimate,
  getTaskHistoryCacheLimitMb,
  getTaskHistoryPersistenceEnabled,
  getTaskHistoryRetentionHours,
  getToolParams,
  getUnifiedProviderApiKey,
  isAdjustRatioEnabled,
  isOnboardingDismissed,
  isProviderEnabled,
  KEY_REUSABLE_LLM_PROVIDERS,
  removeCustomLlmModel,
  saveApiKey,
  saveComfyUiConfigState,
  saveComfyUiToken,
  saveLlmApiKey,
  savePromptOptimizationConfig,
  saveRatioPresets,
  saveToolParams,
  saveUnifiedProviderApiKey,
  setAdjustRatioEnabled,
  setAutoAlignmentEnabled,
  setColorCorrectionEnabled,
  setDefaultModel,
  setEraseModelId,
  setIgnoredUpdateVersion,
  setLastUpdateCheckAt,
  setLlmModelEnabled,
  setLlmProviderBaseUrl,
  setLlmProviderEnabled,
  setMaskMode,
  setOnboardingDismissed,
  setProviderEnabled,
  setSavedLanguage,
  setShowPriceEstimate,
  setTaskHistoryCacheLimitMb,
  setTaskHistoryPersistenceEnabled,
  setTaskHistoryRetentionHours,
} from "../infrastructure/storage";
import { t, type LangCode } from "../i18n";
import { arrayBufferToBase64 } from "../shared/utils";
import { isSvgBytes, isSvgUrlHint } from "../core/media/svg-sanitize";
import { prepareMediaBytesForPlacement } from "../core/media/image-inspection";
import {
  decodeImageToRgba,
  registerWebViewImageDecoder,
} from "../core/media/in-memory-frame";
import type { DecodedRgbaImage } from "../core/media/png-decoder";
import {
  base64ToUint8Array,
  uint8ArrayToBase64,
} from "../infrastructure/comfyui/png-encoder";
import { useAppStore } from "../store/app-store";
import { useEraseStore } from "../store/erase-store";
import { useOutpaintStore } from "../store/outpaint-store";
import { useHistoryHealth } from "../store/history-health";
import {
  activateDocument,
  getCurrentDocumentContext,
  getTasksSorted,
  initializeTaskHistoryPersistence,
  isTaskCancellationRequested,
  TAB_CREATE,
  TAB_OUTPAINT,
  TASK_STATUS_CANCELLED,
  TASK_STATUS_RUNNING,
  useTaskStore,
  type StoredTaskReferenceImage,
  type Task,
} from "../store/task-store";
import { useTaskLiveStore } from "../store/task-live-store";
import { persistTaskHistoryImmediately } from "../store/task-persistence";
import { useUpscaleStore } from "../store/upscale-store";
import { ToolManager } from "../tools";
import { initControls } from "../core/models/init-controls";
import type { Model } from "../core/types";
import {
  resolveEffectiveEditMode,
  runCreateGeneration,
  type CreateControls,
} from "../features/create/use-cases/run-create-generation";
import {
  isArtboardCompatibleComfyTask,
  placeResultForTask,
  placeResultToNewArtboard,
  setArtboardPsdWarningListener,
  spreadAllResultsToArtboards,
} from "../features/task-center/place-result";
import { placeToolTaskResult } from "../features/task-center/place-tool-result";
import { resumeGenerationTask } from "../features/task-center/generation-lifecycle";
import { ensureTaskAssets } from "../features/task-center/task-assets";
import {
  copyTaskParameters,
  saveTaskResult,
} from "../features/task-center/result-actions";
import { runGenerationTask } from "../features/task-center/run-generation-task";
import { runToolTask } from "../features/task-center/run-tool-task";
import {
  cancelErase,
  cancelSelectionAdjustment,
  confirmErase,
  confirmSelectionAdjustment,
  enterEraseDrawing,
  startSelectionAdjustment,
} from "../features/tools/erase/use-cases/run-image-erase";
import { runUpscale } from "../features/tools/upscale/use-cases/run-upscale";
import { getLayerDecompositionModels } from "../features/tools/layer-decomposition/models";
import {
  runLayerDecomposition,
  type DecompositionResult,
} from "../features/tools/layer-decomposition/use-cases/run-layer-decomposition";
import {
  computeFalNativeOutpaintSizing,
  resolveOutpaintModelSpec,
  runOutpaintGeneration,
} from "../features/outpaint/use-cases/run-outpaint";
import {
  cancelPromptOptimizationRequest,
  runPromptOptimization,
} from "../features/prompt-optimization/run-prompt-optimization";
import type {
  CancelManyTasksRpcArgs,
  CancelManyTasksRpcResult,
  CreateRunRpcArgs,
  CreateRunRpcResult,
  CrossArtboardRefSlot,
  DiscoverLlmModelsRpcResult,
  EraseConfirmDrawingRpcArgs,
  EraseConfirmRpcResult,
  EraseConfirmSelectionRpcArgs,
  HostSnapshot,
  HostToWebViewMessage,
  LayerDecompRunArgs,
  LayerDecompRunRpcResult,
  OptimizePromptRpcArgs,
  OutpaintCancelCropResult,
  OutpaintPlanPreview,
  OutpaintPlanRpcArgs,
  OutpaintRunRpcArgs,
  OutpaintRunRpcResult,
  OutpaintStartCropResult,
  OutpaintStateResult,
  PanelId,
  PlaceToolResultArgs,
  PromptOptSettingsStateResult,
  PsThemeName,
  PsThemePayload,
  ResolvedModelUiState,
  ResolveModelUiArgs,
  SerializedComfyWorkflowRecord,
  SerializedModelSummary,
  SerializedOutpaintModelSummary,
  SerializedOutpaintStoreState,
  SerializedTask,
  SerializedTaskReferenceImage,
  SerializedUpscaleParam,
  TaskReferenceImageMeta,
  ToastTone,
  ToolPriceEstimateArgs,
  UnifiedSettingsStateResult,
  UpscaleRunArgs,
  UpscaleRunRpcResult,
  WebViewToHostMessage,
} from "./protocol";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface UxpWebViewElement extends HTMLElement {
  postMessage: (message: unknown) => void;
}

export interface WebViewHostCallbacks {
  onReady?: () => void;
  onLoadError?: (reason?: string) => void;
}

let latestUpdateResult: UpdateCheckResult | null = null;
let lastKnownComfyNodeVersion: string | null = null;

const MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  bmp: "image/bmp",
  tiff: "image/tiff",
  tif: "image/tiff",
  gif: "image/gif",
};

const VECTOR_ONLY_MODEL_IDS = new Set([
  "fal-unlimited-svg",
  "fal-recraft-vectorize-pro",
  "fal-recraft-v4-1-vector",
  "fal-ideogram-vector",
]);

function isTaskResultSvg(
  task: Task,
  index: number,
  previewUrl: string,
): boolean {
  if (isSvgUrlHint(previewUrl) || isSvgUrlHint(task.resultUrls[index] ?? "")) {
    return true;
  }
  if (task.toolResult?.kind === "comfyui-outputs") {
    const matched = task.toolResult.outputs.some(
      (output) =>
        output.resultIndex === index &&
        (output.role === "svg_vector" || output.format === "svg"),
    );
    if (matched) return true;
  }
  // Trust inspected raster bytes over model option hints once resolved to a concrete non-SVG data URL.
  if (/^data:image\/(?!svg\+xml(?:[;,]|$))/i.test(previewUrl.trim())) {
    return false;
  }
  if (VECTOR_ONLY_MODEL_IDS.has(task.modelId)) {
    return true;
  }
  const modelParams = (
    task.generationOptions as
      | { modelParams?: Record<string, unknown> }
      | undefined
  )?.modelParams;
  if (!modelParams) return false;
  const isEdit = Boolean(task.attachCanvas);
  switch (task.modelId) {
    case "apimart-gpt-image-2-6":
      return (
        !isEdit &&
        modelParams.gptChannel === "official" &&
        modelParams.gptOutput === "svg"
      );
    case "fal-gpt-image-2-6":
      return !isEdit && modelParams.gptOutput === "svg";
    case "kie-gpt-image-2-6":
      return (
        modelParams.gptVariant !== "economy" && modelParams.gptOutput === "svg"
      );
    case "grsai-gpt-image-2-6":
      return (
        (modelParams.gptChannel === undefined ||
          modelParams.gptChannel === "standard") &&
        modelParams.gptOutput === "svg"
      );
    case "apimart-nano-banana-3":
      return modelParams.nbChannel !== "ext" && modelParams.nbOutput === "svg";
    case "fal-nano-banana-3":
      return modelParams.nbOutput === "svg-layering";
    default:
      return false;
  }
}

const isDevBuild = ["dev", "build"].includes(
  import.meta.env.VITE_BOLT_MODE || "",
);

const connectedWebViews = new Map<PanelId, UxpWebViewElement>();
const readyWebViews = new Set<PanelId>();
const webViewCallbacks = new Map<
  PanelId,
  { webview: UxpWebViewElement; callbacks: WebViewHostCallbacks }
>();
const detachedWebViewSources = new WeakSet<object>();
const blobUrlDataCache = new Map<string, string>();
const handledRpcIds = new Set<string>();

interface PendingImageDecode {
  panelId: PanelId;
  resolve: (value: DecodedRgbaImage | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_WEBVIEW_IMAGE_DECODE_TIMEOUT_MS = 2500;
const MAX_WEBVIEW_IMAGE_DECODE_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_WEBVIEW_IMAGE_DECODE_OUTPUT_BYTES = 144 * 1024 * 1024;
const pendingImageDecodes = new Map<string, PendingImageDecode>();
let imageDecodeCounter = 0;

function cancelPendingImageDecodesForPanel(panelId: PanelId): void {
  for (const [id, pending] of pendingImageDecodes) {
    if (pending.panelId !== panelId) continue;
    clearTimeout(pending.timer);
    pendingImageDecodes.delete(id);
    pending.resolve(null);
  }
}

export { decodeImageToRgba };
export type { DecodedRgbaImage };

/** Whether the target WebView panel is connected and has completed its handshake. */
export function isWebViewImageDecoderReady(
  panelId: PanelId = "ai-gen-panel",
): boolean {
  return connectedWebViews.has(panelId) && readyWebViews.has(panelId);
}

/**
 * Ask the attached WebView to decode (and optionally downscale) an encoded
 * raster image via browser-native `createImageBitmap` + 2D Canvas.
 * Resolves to `null` safely when the WebView is not ready, errors, or times out.
 */
export function decodeImageFrameInWebView(
  bytes: Uint8Array,
  mimeType: string,
  maxEdge?: number,
  timeoutMs = DEFAULT_WEBVIEW_IMAGE_DECODE_TIMEOUT_MS,
): Promise<DecodedRgbaImage | null> {
  const panelId: PanelId = "ai-gen-panel";
  const webview = connectedWebViews.get(panelId);
  if (
    !webview ||
    !readyWebViews.has(panelId) ||
    !bytes ||
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_WEBVIEW_IMAGE_DECODE_INPUT_BYTES
  ) {
    return Promise.resolve(null);
  }

  let dataBase64: string;
  try {
    dataBase64 = uint8ArrayToBase64(bytes);
  } catch {
    return Promise.resolve(null);
  }

  const id = `imgdec_${++imageDecodeCounter}_${Date.now()}`;
  const effectiveTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_WEBVIEW_IMAGE_DECODE_TIMEOUT_MS;

  return new Promise<DecodedRgbaImage | null>((resolve) => {
    const timer = setTimeout(() => {
      pendingImageDecodes.delete(id);
      resolve(null);
    }, effectiveTimeoutMs);

    pendingImageDecodes.set(id, { panelId, resolve, timer });

    try {
      webview.postMessage({
        kind: "host-decode-image-req",
        id,
        mimeType: mimeType || "image/png",
        dataBase64,
        ...(typeof maxEdge === "number" &&
        Number.isFinite(maxEdge) &&
        maxEdge > 0
          ? { maxEdge: Math.round(maxEdge) }
          : {}),
      } satisfies HostToWebViewMessage);
    } catch {
      clearTimeout(timer);
      pendingImageDecodes.delete(id);
      resolve(null);
    }
  });
}

registerWebViewImageDecoder({
  isReady: () => isWebViewImageDecoderReady("ai-gen-panel"),
  decode: decodeImageFrameInWebView,
});
let pushScheduled = false;
let subscribersBound = false;
let boundWindow: Window | null = null;

let lastLayerResult: (DecompositionResult & { taskId: string }) | null = null;
let applyTaskSeq = 0;
let canvasRevision = 0;
let canvasRevisionTimer: ReturnType<typeof setTimeout> | null = null;

function isCancellationError(
  error: unknown,
  options: {
    flag?: boolean;
    taskId?: string | null;
  } = {},
): boolean {
  if (options.flag) return true;
  if (options.taskId) {
    if (isTaskCancellationRequested(options.taskId)) return true;
    const task = useTaskStore.getState().tasks[options.taskId];
    if (task?.status === TASK_STATUS_CANCELLED) return true;
  }
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (code === "cancelled") return true;
    const message = (error as { message?: unknown }).message;
    if (message === "Cancelled") return true;
  }
  return false;
}

/** Trailing debounce telling visible WebView panels to refresh canvas preview. */
export function notifyCanvasStateChanged(): void {
  if (canvasRevisionTimer !== null) {
    clearTimeout(canvasRevisionTimer);
  }
  canvasRevisionTimer = setTimeout(() => {
    canvasRevisionTimer = null;
    canvasRevision += 1;
    scheduleSnapshotBroadcast();
  }, 220);
}

function emitToast(
  message: string,
  tone: ToastTone = "info",
  targetPanelId?: PanelId,
): void {
  const msg: HostToWebViewMessage = { kind: "toast", tone, message };
  if (targetPanelId) {
    const target = connectedWebViews.get(targetPanelId);
    if (target) {
      sendTo(target, msg);
      return;
    }
  }
  broadcast(msg);
}

function broadcast(message: HostToWebViewMessage): void {
  for (const [, webview] of connectedWebViews) {
    try {
      webview.postMessage(message);
    } catch (error) {
      console.warn("[WebViewBridge] postMessage failed:", error);
    }
  }
}

function sendTo(webview: UxpWebViewElement, message: HostToWebViewMessage): void {
  try {
    webview.postMessage(message);
  } catch (error) {
    console.warn("[WebViewBridge] postMessage failed:", error);
  }
}

function parseRgbLuminance(color: string): number | null {
  const hex = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (hex) {
    const n = parseInt(hex[1], 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }
  const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(color);
  if (rgb) {
    return (
      0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3])
    );
  }
  return null;
}

function detectThemeName(bgColor: string): PsThemeName {
  try {
    const raw = (document as any).theme?.getCurrent?.();
    if (typeof raw === "string") {
      const lower = raw.toLowerCase();
      if (lower.includes("darkest")) return "darkest";
      if (lower.includes("dark")) return "dark";
      if (lower.includes("lightest") || lower.includes("light")) return "light";
      if (lower.includes("medium")) return "medium";
    }
  } catch {
    // Fall back to background luminance below.
  }
  const lum = parseRgbLuminance(bgColor);
  if (lum === null) return "dark";
  if (lum < 60) return "darkest";
  if (lum < 120) return "dark";
  if (lum < 210) return "medium";
  return "light";
}

export function readHostThemePayload(): PsThemePayload {
  const styles = getComputedStyle(document.documentElement);
  const bodyStyles = getComputedStyle(document.body);
  const readVar = (name: string, fallback: string) =>
    styles.getPropertyValue(name).trim() ||
    bodyStyles.getPropertyValue(name).trim() ||
    fallback;

  const background = readVar("--uxp-host-background-color", "#535353");
  const theme = detectThemeName(background);
  return {
    theme,
    tokens: {
      background,
      backgroundHover: readVar("--uxp-host-background-color-hover", ""),
      backgroundGroup: readVar("--uxp-host-background-color-group", ""),
      widgetBackground: readVar("--uxp-host-widget-background-color", ""),
      text: readVar("--uxp-host-text-color", ""),
      textSecondary: readVar("--uxp-host-text-color-secondary", ""),
      border: readVar("--uxp-host-border-color", ""),
    },
  };
}

async function resolvePreviewUrl(url: string): Promise<string> {
  if (!url || !url.startsWith("blob:")) return url;
  const cached = blobUrlDataCache.get(url);
  if (cached) return cached;
  try {
    const response = await fetch(url);
    const buffer = await response.arrayBuffer();
    const headerMime = response.headers.get("content-type")?.split(";")[0]?.trim();
    const { bytes: safeBytes, media } = prepareMediaBytesForPlacement(
      new Uint8Array(buffer),
      headerMime,
    );
    const mime =
      media.format !== "unknown" && media.mimeType.startsWith("image/")
        ? media.mimeType
        : headerMime && headerMime.startsWith("image/")
          ? headerMime
          : "image/png";
    const dataUrl = `data:${mime};base64,${uint8ArrayToBase64(safeBytes)}`;
    if (blobUrlDataCache.size >= 60) {
      const firstKey = blobUrlDataCache.keys().next().value;
      if (firstKey) blobUrlDataCache.delete(firstKey);
    }
    blobUrlDataCache.set(url, dataUrl);
    return dataUrl;
  } catch {
    return "";
  }
}

async function serializeTask(task: Task): Promise<SerializedTask> {
  const previewUrls = await Promise.all(
    task.resultUrls.map((url) => resolvePreviewUrl(url)),
  );
  const resultIsSvg = previewUrls.map((previewUrl, index) =>
    isTaskResultSvg(task, index, previewUrl),
  );
  const selectedIndex = task.currentSelectedUrl
    ? task.resultUrls.indexOf(task.currentSelectedUrl)
    : -1;
  const rawLive =
    task.status === TASK_STATUS_RUNNING
      ? useTaskLiveStore.getState().byTaskId[task.taskId]
      : undefined;
  const liveState = rawLive
    ? {
        ...(rawLive.phase ? { phase: rawLive.phase } : {}),
        ...(rawLive.stage ? { stage: rawLive.stage } : {}),
        ...(typeof rawLive.progress === "number"
          ? { progress: rawLive.progress }
          : {}),
        ...(typeof rawLive.queuePosition === "number"
          ? { queuePosition: rawLive.queuePosition }
          : {}),
        ...(rawLive.currentNodeTitle
          ? { currentNodeTitle: rawLive.currentNodeTitle }
          : {}),
        ...(typeof rawLive.step === "number" ? { step: rawLive.step } : {}),
        ...(typeof rawLive.maxSteps === "number"
          ? { maxSteps: rawLive.maxSteps }
          : {}),
        ...(rawLive.providerId ? { providerId: rawLive.providerId } : {}),
        ...(typeof rawLive.activeSlots === "number"
          ? { activeSlots: rawLive.activeSlots }
          : {}),
        ...(typeof rawLive.queuedSlots === "number"
          ? { queuedSlots: rawLive.queuedSlots }
          : {}),
        ...(typeof rawLive.completedCount === "number"
          ? { completedCount: rawLive.completedCount }
          : {}),
        ...(typeof rawLive.failedCount === "number"
          ? { failedCount: rawLive.failedCount }
          : {}),
        ...(typeof rawLive.targetCount === "number"
          ? { targetCount: rawLive.targetCount }
          : {}),
      }
    : undefined;
  return {
    taskId: task.taskId,
    documentId: task.documentId,
    documentName: task.documentName,
    tabType: task.tabType,
    ...(typeof task.attachCanvas === "boolean"
      ? { attachCanvas: task.attachCanvas }
      : {}),
    modelId: task.modelId,
    prompt: task.prompt,
    status: task.status,
    stage: task.stage,
    progress: task.progress,
    ...(liveState ? { liveState } : {}),
    estimatedSeconds: task.estimatedSeconds,
    createdAt: task.createdAt,
    completedAt: task.completedAt,
    errorMessage: task.errorMessage,
    resultUrls: previewUrls,
    resultIsSvg,
    currentSelectedIndex: selectedIndex,
    hasPlacedLayer: task.lastPlacedLayerId != null,
    hasPendingPlacement: task.hasPendingPlacement,
    isOpen: task.isOpen,
    deferredHistory: Boolean(task.deferredHistory),
    interrupted: Boolean(task.interrupted),
    hasCheckpoint: Boolean(task.checkpoint),
    toolResultKind: task.toolResult?.kind ?? null,
    canPlaceToArtboard:
      task.tabType !== "erase" &&
      task.tabType !== TAB_OUTPAINT &&
      (task.toolResult?.kind == null || isArtboardCompatibleComfyTask(task)),
    targetCount: task.targetCount ?? 1,
    failedSubtasks: task.failedSubtasks ?? 0,
  };
}

function serializeComfyRecords(
  records: ComfyWorkflowRecord[],
): SerializedComfyWorkflowRecord[] {
  return records.map((r) => ({
    id: r.pkg.id,
    name: r.pkg.name,
    category: r.pkg.category,
    source: r.source,
    enabled: r.enabled,
  }));
}

function toPlainUpscaleParams(
  raw: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "boolean"
    ) {
      out[k] = v;
    }
  }
  return out;
}

function buildUpscaleVisibleParams(
  modelId: string,
  params: Record<string, string | number | boolean>,
): SerializedUpscaleParam[] {
  const result: SerializedUpscaleParam[] = [];
  for (const param of visibleUpscaleParams(modelId, params)) {
    if (
      param.type !== "dropdown" &&
      param.type !== "number" &&
      param.type !== "switch"
    ) {
      continue;
    }
    const paramKey = param.transferKey ?? param.id;
    const label = t(`upscale_param_${paramKey}`);
    const isFactorParam =
      param.transferKey === "upscaleFactor" ||
      param.id === "falBriaExactFactor" ||
      param.id === "falKandinskyImgSrFactor";
    const isNumericDropdown =
      param.type === "dropdown" &&
      (param.valueType === "number" || typeof param.default === "number");
    result.push({
      id: param.id,
      label,
      type: param.type,
      value: params[param.id],
      ...(param.type === "number"
        ? { min: param.min, max: param.max, step: param.step }
        : {}),
      isNumericDropdown,
      options:
        param.type === "dropdown"
          ? param.options
              .filter((o) => !o.disabled)
              .map((o) => {
                const translated = t(`upscale_option_${o.value}`);
                return {
                  value: o.value,
                  label:
                    isFactorParam && String(o.value) !== "auto"
                      ? `${o.value}×`
                      : translated === `upscale_option_${o.value}`
                        ? String(o.value)
                        : translated,
                };
              })
          : undefined,
    });
  }
  return result;
}

function serializeModelSummary(
  m: Model,
  providerLabelById: Map<string, string>,
  normalizeProviderId = false,
): SerializedModelSummary {
  const rawProviderId = m.providerId || m.provider;
  const providerId = normalizeProviderId
    ? rawProviderId.toLowerCase()
    : rawProviderId;
  const caps = m.capabilities;
  const refImagesEnabled = Boolean(caps.ref_images);
  const refImagesGenerateEnabled = Boolean(
    caps.ref_images_generate !== undefined
      ? caps.ref_images_generate
      : caps.ref_images,
  );
  const rawMaxRef = caps.maxRefImages;
  const rawMaxRefGen = caps.maxRefImagesGenerate ?? caps.maxRefImages;
  return {
    id: m.id,
    name: m.name,
    provider: providerLabelById.get(providerId) || m.provider,
    providerId,
    hidden: ModelManager.isModelHidden(m.id),
    defaultHidden: ModelManager.isModelDefaultHidden(m.id),
    editEnabled: caps.edit !== false,
    generateEnabled: caps.generate !== false,
    refImagesEnabled,
    refImagesGenerateEnabled,
    maxRefImages: refImagesEnabled
      ? Math.max(0, typeof rawMaxRef === "number" ? rawMaxRef : 8)
      : 0,
    maxRefImagesGenerate: refImagesGenerateEnabled
      ? Math.max(0, typeof rawMaxRefGen === "number" ? rawMaxRefGen : 8)
      : 0,
    promptOptional: Boolean(caps.promptOptional),
    hasChannels: Boolean(m.channels && m.channels.length > 1),
  };
}

export async function buildHostSnapshot(): Promise<HostSnapshot> {
  const language = useAppStore.getState().language;
  const taskState = useTaskStore.getState();
  const eraseState = useEraseStore.getState();
  const outpaintState = useOutpaintStore.getState();
  const upscaleResult = useUpscaleStore.getState().result;
  const historyHealth = useHistoryHealth.getState();

  const rawProviders = getProviders();
  const providerHasKeyEntries = await Promise.all(
    rawProviders.map(async (p) => {
      const key = await getUnifiedProviderApiKey(p.id);
      return [p.id, Boolean(key.trim())] as const;
    }),
  );
  const providerHasKey = new Map<string, boolean>(providerHasKeyEntries);
  const providers = rawProviders.map((p) => {
    const hasKey = providerHasKey.get(p.id) ?? false;
    return {
      id: p.id,
      labelKey: p.labelKey,
      apiKeyUrl: p.apiKeyUrl,
      hasKey,
      enabled: hasKey && isProviderEnabled(p.id),
    };
  });
  const providerLabelById = new Map(
    providers.map((p) => [p.id, t(p.labelKey)]),
  );

  const comfyCfg = getComfyUiConfig();
  const enabledProviderIds = new Set(
    providers.filter((p) => p.enabled).map((p) => p.id),
  );
  if (comfyCfg.enabled) {
    enabledProviderIds.add("comfyui");
  }

  const allModels = ModelManager.getModelsForEnabledProviders()
    .filter((m) => {
      const pid = (m.providerId || m.provider).toLowerCase();
      return enabledProviderIds.has(pid);
    })
    .map((m) => serializeModelSummary(m, providerLabelById));
  const visibleModels = allModels.filter((m) => !m.hidden);

  const maskMode = getMaskMode();
  const preferredModel = ModelManager.getDefaultModel();
  const savedDefaultModel = getDefaultModel();
  const defaultModelId: string | null =
    savedDefaultModel && visibleModels.some((m) => m.id === savedDefaultModel)
      ? savedDefaultModel
      : preferredModel && visibleModels.some((m) => m.id === preferredModel.id)
        ? preferredModel.id
        : (visibleModels[0]?.id ?? null);

  const sortedTasks = getTasksSorted(taskState.tasks);
  const serializedTasks = await Promise.all(sortedTasks.map(serializeTask));

  // Filter dev-only lab tools out of WebView tools list if not needed; keep
  // all user-facing tools cleanly serialized.
  const tools = ToolManager.getTools()
    .filter(
      (tool) =>
        tool.id !== "registration-lab" && tool.id !== "auto-mask-lab",
    )
    .map((tool) => ({
      id: tool.id,
      name: tool.name,
      custom: Boolean(tool.custom),
      hideRunButton: Boolean(tool.hideRunButton),
      parameters: tool.parameters,
    }));

  const promptOptCfg = getPromptOptimizationConfig();
  const [promptOptResolved, managedLlmProviders] = await Promise.all([
    resolveEffectivePromptOptimizationTarget(promptOptCfg).catch(() => ({
      ok: false as const,
      reason: "not_configured" as const,
    })),
    listManagedLlmProviders().catch(() => []),
  ]);
  const promptOptRecommended =
    findRecommendedPromptOptCandidate(managedLlmProviders);

  const ignoredVersion = getIgnoredUpdateVersion();
  const hasUpdate = Boolean(latestUpdateResult?.hasUpdate);
  const hasActiveUpdate = Boolean(
    hasUpdate &&
      latestUpdateResult?.latestVersion &&
      latestUpdateResult.latestVersion !== ignoredVersion,
  );

  const hasAnyConfiguredEngine =
    providers.some((p) => p.hasKey) || Boolean(comfyCfg.enabled);

  return {
    isDev: isDevBuild,
    pluginVersion: PLUGIN_VERSION,
    onboardingDismissed: isOnboardingDismissed(),
    hasAnyConfiguredEngine,
    updateState: {
      currentVersion: PLUGIN_VERSION,
      latestVersion: latestUpdateResult?.latestVersion ?? null,
      hasUpdate,
      hasActiveUpdate,
      ignoredVersion,
      notes: latestUpdateResult?.notes ?? "",
      downloadUrl: latestUpdateResult?.downloadUrl ?? SITE_DOWNLOAD_URL,
      releaseUrl: latestUpdateResult?.releaseUrl ?? `${SITE_BASE_URL}/`,
      checkedAt: latestUpdateResult?.checkedAt ?? (getLastUpdateCheckAt() || null),
      comfyNode: latestUpdateResult?.comfyNode ?? null,
    },
    settings: {
      language,
      adjustRatio: isAdjustRatioEnabled(),
      autoAlignment: getAutoAlignmentEnabled(),
      colorCorrection: getColorCorrectionEnabled(),
      showPriceEstimate: getShowPriceEstimate(),
      persistTaskHistory: getTaskHistoryPersistenceEnabled(),
      taskHistoryRetentionHours: getTaskHistoryRetentionHours(),
      taskHistoryCacheLimitMb: getTaskHistoryCacheLimitMb(),
      ratioPresets: getRatioPresets(),
      maskMode,
      defaultModelId,
      eraseModelId: getEraseModelId(),
      comfyConfig: {
        enabled: comfyCfg.enabled,
        baseUrl: comfyCfg.baseUrl,
      },
      promptOptimization: {
        config: promptOptCfg,
        ready: promptOptResolved.ok,
        ...(promptOptResolved.ok
          ? {
              effectiveProviderName: promptOptResolved.providerName,
              effectiveModelId: promptOptResolved.modelId,
            }
          : {}),
        recommendedCandidate: promptOptRecommended,
      },
    },
    providers,
    allModels,
    visibleModels,
    tasks: serializedTasks,
    activeDocumentId: taskState.activeDocumentId,
    canvasRevision,
    historyHealth: {
      issue: historyHealth.issue,
      cacheBytes: historyHealth.cacheBytes,
    },
    eraseState: {
      active: eraseState.active,
      adjustingSelection: eraseState.adjustingSelection,
      busy: eraseState.busy,
    },
    outpaintState: {
      isCropSessionActive: outpaintState.isCropSessionActive,
      cropSessionDocId: outpaintState.cropSessionDocId,
      cropCommitted: outpaintState.cropCommitted,
      cropError: outpaintState.cropError,
      detectedExpansion: outpaintState.detectedExpansion,
      busy: outpaintState.busy,
    },
    upscaleLastResult: upscaleResult
      ? {
          taskId: upscaleResult.taskId,
          sourceName: upscaleResult.source.name,
        }
      : null,
    tools,
    upscaleModels: getUpscaleModels()
      .filter((m) => enabledProviderIds.has(m.providerId.toLowerCase()))
      .map((m) => {
        const providerId = m.providerId.toLowerCase();
        return {
          id: m.id,
          name: m.name,
          provider: providerLabelById.get(providerId) || m.providerId,
          providerId,
        };
      }),
    eraseModels: getEraseModels()
      .filter((m) =>
        enabledProviderIds.has((m.providerId || m.provider).toLowerCase()),
      )
      .map((m) => {
        const providerId = (m.providerId || m.provider).toLowerCase();
        return {
          id: m.id,
          name: m.name,
          provider: providerLabelById.get(providerId) || m.provider,
          providerId,
          options: (m.options ?? []).map((opt) => ({
            id: opt.id,
            labelKey: opt.labelKey,
            default: opt.default,
            choices: opt.choices.map((c) => ({
              value: c.value,
              labelKey: c.labelKey,
            })),
          })),
        };
      }),
    layerModels: (() => {
      const modelOrderById = new Map(allModels.map((m, idx) => [m.id, idx]));
      const providerOrderById = new Map(providers.map((p, idx) => [p.id, idx]));
      return [...getLayerDecompositionModels()]
        .filter((m) => enabledProviderIds.has(m.providerId.toLowerCase()))
        .sort((a, b) => {
          const pa = providerOrderById.get(a.providerId) ?? 999;
          const pb = providerOrderById.get(b.providerId) ?? 999;
          if (pa !== pb) return pa - pb;
          return (
            (modelOrderById.get(a.id) ?? 9999) -
            (modelOrderById.get(b.id) ?? 9999)
          );
        })
        .map((m) => ({
          id: m.id,
          name: m.modelName,
          provider: providerLabelById.get(m.providerId) || m.providerName,
          providerId: m.providerId,
          sizes: [...m.sizes],
        }));
    })(),
  };
}

export function scheduleSnapshotBroadcast(): void {
  if (pushScheduled || connectedWebViews.size === 0) return;
  pushScheduled = true;
  setTimeout(() => {
    pushScheduled = false;
    if (connectedWebViews.size === 0) return;
    void buildHostSnapshot()
      .then((snapshot) => broadcast({ kind: "snapshot", payload: snapshot }))
      .catch((error) =>
        console.warn("[WebViewBridge] snapshot build failed:", error),
      );
  }, 24);
}

function ensureStoreSubscriptions(): void {
  if (subscribersBound) return;
  subscribersBound = true;

  useAppStore.subscribe(() => scheduleSnapshotBroadcast());
  useTaskStore.subscribe(() => scheduleSnapshotBroadcast());
  useTaskLiveStore.subscribe(() => scheduleSnapshotBroadcast());
  useEraseStore.subscribe(() => scheduleSnapshotBroadcast());
  useOutpaintStore.subscribe(() => scheduleSnapshotBroadcast());
  useUpscaleStore.subscribe(() => scheduleSnapshotBroadcast());
  useHistoryHealth.subscribe(() => scheduleSnapshotBroadcast());
  ModelManager.addListener(() => scheduleSnapshotBroadcast());

  try {
    (document as any).theme?.onUpdated?.addListener?.(() => {
      broadcast({ kind: "theme", payload: readHostThemePayload() });
    });
  } catch {
    // Host theme listener optional on older builds.
  }
}

function resolveModelSupportsBatchCount(model: Model): boolean {
  const isComfy =
    (model.providerId || model.provider).toLowerCase() === "comfyui" ||
    isComfyModelId(model.id);
  if (!isComfy) return true;
  const workflowId = extractComfyWorkflowId(model.id);
  const pkg = workflowId ? getComfyWorkflowPackage(workflowId) : undefined;
  return isComfyWorkflowBatchCountSupported(pkg);
}

async function resolveModelUiStateRpc(
  args: ResolveModelUiArgs,
): Promise<ResolvedModelUiState | null> {
  const model = ModelManager.getModel(args.modelId);
  if (!model) return null;

  const settings = getEffectiveModelSettings(
    model,
    args.controls.channel,
    args.isEditMode,
    args.hasImageInputs,
  );
  const channels = getAvailableModelChannels(
    model,
    args.isEditMode,
    args.hasImageInputs,
  ).map((ch) => ({
    id: ch.id,
    label: t(ch.labelKey),
    tooltip: ch.tooltipKey ? t(ch.tooltipKey) : undefined,
  }));

  const context = {
    isEditMode: args.isEditMode,
    hasImageInputs: args.hasImageInputs,
  };
  const normalizedModelParams = normalizeModelUiControlValues(
    model,
    args.controls.modelParams || initModelUiControlValues(model, context),
    context,
  );

  const mapControls = (placement: "primary" | "advanced") =>
    getVisibleModelUiControls(
      model,
      placement,
      normalizedModelParams,
      context,
    ).map((control) => {
      const value = normalizedModelParams[control.id] ?? control.defaultValue;
      const options = resolveModelUiControlOptions(
        control,
        normalizedModelParams,
        context,
      ).map((opt) => ({
        value: opt.value,
        label: opt.labelKey ? t(opt.labelKey) : opt.label || opt.value,
        tooltip: opt.tooltipKey ? t(opt.tooltipKey) : opt.tooltip,
      }));
      const disabled = isModelUiControlDisabled(
        control,
        normalizedModelParams,
        context,
      );
      return {
        id: control.id,
        label: control.label || t(control.labelKey),
        tooltip: control.tooltipKey ? t(control.tooltipKey) : control.tooltip,
        type: control.type,
        placement: control.placement,
        value,
        options,
        min: control.min,
        max: control.max,
        step: control.step,
        disabled,
        disabledHint:
          disabled && control.disabledHintKey
            ? t(control.disabledHintKey)
            : undefined,
      };
    });

  let supportedRatios: string[] = [];
  if (model.resolveSupportedRatios) {
    try {
      const dynamic = await resolveEffectiveRatios(
        model,
        { ...args.controls, modelParams: normalizedModelParams },
        args.isEditMode,
        args.hasImageInputs,
      );
      if (dynamic && dynamic.length > 0) {
        supportedRatios = [...dynamic];
      }
    } catch {
      // Fall through to static ratios.
    }
  }
  if (supportedRatios.length === 0) {
    if (settings.supportedRatios && settings.supportedRatios.length > 0) {
      supportedRatios = [...settings.supportedRatios];
    } else if (
      !args.isEditMode ||
      (model.providerId || model.provider).toLowerCase() === "comfyui"
    ) {
      supportedRatios = getRatioPresets();
    }
  }

  const caps = settings.capabilities;
  const supportsBatchCount = resolveModelSupportsBatchCount(model);
  const effectiveCapabilities = {
    ...caps,
    multi_image: false,
  };
  const resolutionOptions = [...(settings.resolutionOptions || ["1K", "2K", "4K"])];
  const effectiveResolution =
    resolveEffectiveResolution(settings, args.controls.resolution) ||
    resolutionOptions[0] ||
    "1K";
  const qualityOptions = [
    ...(settings.qualityOptions || ["auto", "low", "medium", "high"]),
  ];
  const showQualitySelect = Boolean(
    caps.quality_select &&
      !(settings.channel?.qualityTextOnly && args.hasImageInputs),
  );

  const effectivePriceCount = supportsBatchCount
    ? clampBatchCount(args.count)
    : 1;
  const priceEstimate = getShowPriceEstimate()
    ? await estimateModelPrice({
        model,
        controls: {
          ...args.controls,
          channel: settings.channel?.id,
          resolution: effectiveResolution as CreateControls["resolution"],
          modelParams: normalizedModelParams,
        },
        isEditMode: args.isEditMode,
        refImageCount: args.refImageCount ?? (args.hasImageInputs && !args.isEditMode ? 1 : 0),
        language: useAppStore.getState().language,
        count: effectivePriceCount,
      })
    : null;

  return {
    modelId: model.id,
    refImagesEnabled: Boolean(settings.refImagesEnabled),
    maxRefImages: settings.maxRefImages ?? 0,
    promptOptional: Boolean(caps.promptOptional),
    capabilities: effectiveCapabilities,
    supportsBatchCount,
    paramLimits: model.paramLimits || {},
    channels,
    activeChannelId: settings.channel?.id,
    activeChannelTooltip: settings.channel?.tooltipKey
      ? t(settings.channel.tooltipKey)
      : undefined,
    resolutionOptions,
    effectiveResolution,
    qualityOptions,
    showQualitySelect,
    supportedRatios,
    primaryControls: mapControls("primary"),
    advancedControls: mapControls("advanced"),
    normalizedModelParams,
    priceEstimate,
  };
}

const STATIC_ALLOWED_EXTERNAL_HOSTS = new Set([
  "henjihenji.com",
  "www.henjihenji.com",
  "henjicc.com",
  "www.henjicc.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "cnb.cool",
  "space.bilibili.com",
]);

export function isAllowedExternalUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    STATIC_ALLOWED_EXTERNAL_HOSTS.has(host) ||
    host.endsWith(".henjihenji.com") ||
    host.endsWith(".henjicc.com") ||
    host.endsWith(".github.com") ||
    host.endsWith(".cnb.cool")
  ) {
    return parsed.toString();
  }
  // Allow HTTPS console/API-key URLs declared by registered image & LLM providers.
  const allowedHosts = new Set<string>();
  for (const p of getProviders()) {
    if (p.apiKeyUrl) {
      try {
        allowedHosts.add(new URL(p.apiKeyUrl).hostname.toLowerCase());
      } catch {
        // ignore invalid provider metadata
      }
    }
  }
  for (const llm of getPromptOptimizationProviderPresets()) {
    if (llm.apiKeyUrl) {
      try {
        allowedHosts.add(new URL(llm.apiKeyUrl).hostname.toLowerCase());
      } catch {
        // ignore
      }
    }
  }
  return allowedHosts.has(host) ? parsed.toString() : null;
}

async function syncComfySharedConfigBeforeRead(options?: {
  force?: boolean;
  triggerBackgroundWorkflowSync?: boolean;
}): Promise<{
  enabledChanged: boolean;
  endpointChanged: boolean;
  enabled: boolean;
}> {
  const res = await syncComfyConfigFromSharedFile({ force: options?.force });
  if (res.enabledChanged || res.endpointChanged) {
    syncComfyModelsToManager();
    ModelManager.handleProviderAvailabilityChange();
    scheduleSnapshotBroadcast();
    if (
      options?.triggerBackgroundWorkflowSync &&
      (res.autoEnabled || (res.endpointChanged && res.config.enabled))
    ) {
      void syncRemoteComfyWorkflowsIfChanged(undefined, { force: true }).catch(
        () => {},
      );
    }
  }
  return {
    enabledChanged: res.enabledChanged,
    endpointChanged: res.endpointChanged,
    enabled: res.config.enabled,
  };
}

function saveComfyConfigFromHost(
  patch: { enabled?: boolean; baseUrl?: string },
  options?: { byUser?: boolean },
): { enabled: boolean; baseUrl: string } {
  const prev = getComfyUiConfigState();
  const now = Date.now();
  const saved = saveComfyUiConfigState(patch, {
    byUser: options?.byUser,
    now,
  });
  if (patch.baseUrl !== undefined && saved.baseUrl !== prev.baseUrl) {
    void writeSharedComfyEndpoint(
      saved.baseUrl,
      saved.endpointUpdatedAt ?? now,
    );
  }
  return {
    enabled: saved.enabled,
    baseUrl: saved.baseUrl,
  };
}

function buildStoredTaskReferenceImages(
  urls: readonly string[],
  metaList?: readonly TaskReferenceImageMeta[],
  artboardRefs?: readonly CrossArtboardRefSlot[],
): StoredTaskReferenceImage[] {
  return urls.map((url, idx) => {
    const meta = metaList?.[idx];
    const artboardSlot = artboardRefs?.find((slot) => slot.index === idx);
    const artboardId = meta?.artboardId ?? artboardSlot?.artboardId;
    const artboardDocumentId =
      meta?.artboardDocumentId ?? artboardSlot?.artboardDocumentId;
    return {
      url,
      ...(meta?.name ? { name: meta.name } : {}),
      ...(meta?.layerId != null ? { layerId: meta.layerId } : {}),
      ...(artboardId != null ? { artboardId } : {}),
      ...(artboardDocumentId != null ? { artboardDocumentId } : {}),
    };
  });
}

function serializeOutpaintStoreState(): SerializedOutpaintStoreState {
  const s = useOutpaintStore.getState();
  return {
    sizingMode: s.sizingMode,
    executionMode: s.executionMode,
    presetId: s.presetId,
    anchor: s.anchor,
    manualExpansion: { ...s.manualExpansion },
    modelId: s.modelId,
    prompt: s.prompt,
    isCropSessionActive: s.isCropSessionActive,
    cropSessionDocId: s.cropSessionDocId,
    cropBaseline: s.cropBaseline ? { ...s.cropBaseline } : null,
    cropCommitted: s.cropCommitted,
    cropError: s.cropError,
    detectedExpansion: s.detectedExpansion ? { ...s.detectedExpansion } : null,
    busy: s.busy,
  };
}

async function listSerializedOutpaintModels(): Promise<
  SerializedOutpaintModelSummary[]
> {
  const rawProviders = getProviders();
  const keyFlags = await Promise.all(
    rawProviders.map(async (p) => {
      const key = await getUnifiedProviderApiKey(p.id);
      return [p.id, Boolean(key.trim())] as const;
    }),
  );
  const enabledProviderIds = new Set<string>();
  const providerLabelById = new Map<string, string>();
  for (let i = 0; i < rawProviders.length; i += 1) {
    const p = rawProviders[i];
    const hasKey = keyFlags[i][1];
    providerLabelById.set(p.id, t(p.labelKey));
    if (hasKey && isProviderEnabled(p.id)) {
      enabledProviderIds.add(p.id);
    }
  }
  if (getComfyUiConfig().enabled) {
    enabledProviderIds.add("comfyui");
    providerLabelById.set("comfyui", "ComfyUI");
  }

  return getOutpaintSelectableModels({ enabledProviderIds }).map((item) => {
    const spec = resolveOutpaintModelSpec(item);
    return {
      id: item.id,
      name: item.name,
      provider: providerLabelById.get(item.providerId) || item.provider,
      providerId: item.providerId,
      kind: item.kind,
      isNativeOutpaint: item.isNativeOutpaint,
      isComfyUi: item.isComfyUi,
      promptOptional: item.promptOptional,
      maxEdge: spec.maxEdge,
      minRatio: spec.minRatio,
      maxRatio: spec.maxRatio,
      ...(spec.maxSideExpand !== undefined
        ? { maxSideExpand: spec.maxSideExpand }
        : {}),
      supportsFullCanvasRef: spec.supportsFullCanvasRef,
      hasChannels: spec.hasChannels,
    };
  });
}

async function buildOutpaintStateResult(
  documentId?: number,
): Promise<OutpaintStateResult> {
  const [canvas, models] = await Promise.all([
    queryOutpaintCanvasContext(documentId).catch(() => null),
    listSerializedOutpaintModels(),
  ]);
  const savedModelId = getToolParams("outpaint").modelId;
  const storeModelId = useOutpaintStore.getState().modelId;
  const defaultModelId =
    typeof savedModelId === "string" &&
    models.some((m) => m.id === savedModelId)
      ? savedModelId
      : storeModelId && models.some((m) => m.id === storeModelId)
        ? storeModelId
        : (models[0]?.id ?? null);

  return {
    canvas,
    models,
    defaultModelId,
    state: serializeOutpaintStoreState(),
  };
}

function formatOutpaintCropError(
  reason: CropExpansionErrorReason,
  language: LangCode,
): string {
  const isEn = language === "en";
  switch (reason) {
    case "rotated_crop_unsupported":
      return isEn
        ? "Rotated crop expansion is not supported. Undo and drag outward at 0°."
        : "暂不支持带旋转角度的裁剪扩图，请撤销后保持 0° 水平拉出画布";
    case "no_expansion":
      return isEn
        ? "No outward expansion detected. Drag the crop box outside the canvas border and confirm."
        : "未检测到向外扩展区域，请将裁剪框拖出原画布边界后再确认";
    case "unsupported_unit":
    case "invalid_input":
    default:
      return isEn
        ? "Could not read crop expansion bounds. Retry or switch to preset/manual expansion."
        : "无法解析裁剪扩展范围，请重试或改用预设/手动数值扩图";
  }
}

function inferOriginalOffsetFromLayers(
  documentId: number,
  prevWidth: number,
  prevHeight: number,
  dw: number,
  dh: number,
): { left: number; top: number } | null {
  try {
    const doc =
      app.documents.find((candidate: any) => candidate?.id === documentId) ??
      app.activeDocument;
    if (!doc) return null;

    const readLayerRect = (layer: any) => {
      const b = layer?.bounds;
      if (!b || typeof b !== "object") return null;
      const left = Number(b.left ?? b._left);
      const top = Number(b.top ?? b._top);
      const right =
        b.right !== undefined || b._right !== undefined
          ? Number(b.right ?? b._right)
          : left + Number(b.width);
      const bottom =
        b.bottom !== undefined || b._bottom !== undefined
          ? Number(b.bottom ?? b._bottom)
          : top + Number(b.height);
      if (
        !Number.isFinite(left) ||
        !Number.isFinite(top) ||
        !Number.isFinite(right) ||
        !Number.isFinite(bottom)
      ) {
        return null;
      }
      return { left, top, width: right - left, height: bottom - top };
    };

    const candidates: any[] = [];
    const activeLayers = (doc as any).activeLayers;
    if (activeLayers && typeof activeLayers.length === "number") {
      for (let i = 0; i < activeLayers.length; i += 1) {
        if (activeLayers[i]) candidates.push(activeLayers[i]);
      }
    }
    const allLayers = (doc as any).layers;
    if (allLayers && typeof allLayers.length === "number") {
      for (let i = 0; i < allLayers.length; i += 1) {
        const layer = allLayers[i];
        if (layer && !candidates.includes(layer)) {
          candidates.push(layer);
        }
      }
    }

    for (const layer of candidates) {
      const rect = readLayerRect(layer);
      if (!rect) continue;
      if (
        Math.abs(rect.width - prevWidth) <= 2 &&
        Math.abs(rect.height - prevHeight) <= 2 &&
        rect.left >= -2 &&
        rect.top >= -2 &&
        rect.left <= dw + 2 &&
        rect.top <= dh + 2
      ) {
        return {
          left: Math.max(0, Math.min(dw, Math.round(rect.left))),
          top: Math.max(0, Math.min(dh, Math.round(rect.top))),
        };
      }
    }
  } catch {
    // Fall back to centered offset if host layer bounds cannot be read.
  }
  return null;
}

async function handleOutpaintCropCommitted(
  event: OutpaintCropCommittedEvent,
): Promise<void> {
  const lang = useAppStore.getState().language;
  const store = useOutpaintStore.getState();

  if (event.to) {
    const parsed = computeExpansionFromCropDescriptor(
      event.prevWidth,
      event.prevHeight,
      event.resolution,
      event.to,
      event.angleDeg,
    );
    if (parsed.ok) {
      store.recordCropCommitted({
        ...parsed.expansion,
        source: "crop",
        originalRect: parsed.originalRectInTarget,
        keptSourceRect: parsed.keptSourceRect,
        hasCrop: parsed.hasCrop,
      });
    } else {
      store.setCropError(formatOutpaintCropError(parsed.reason, lang));
    }
  } else if (
    typeof event.angleDeg === "number" &&
    Math.abs(event.angleDeg) > 0.01
  ) {
    store.setCropError(
      formatOutpaintCropError("rotated_crop_unsupported", lang),
    );
  } else {
    const dw = Math.max(0, Math.round(event.nextWidth - event.prevWidth));
    const dh = Math.max(0, Math.round(event.nextHeight - event.prevHeight));
    if (dw <= 0 && dh <= 0) {
      store.setCropError(formatOutpaintCropError("no_expansion", lang));
    } else {
      // Prefer inferring true original-canvas offset from matching layer bounds
      // before falling back to symmetric 50/50 centering when descriptor.to is omitted.
      const inferredOffset = inferOriginalOffsetFromLayers(
        event.documentId,
        event.prevWidth,
        event.prevHeight,
        dw,
        dh,
      );
      const left = inferredOffset ? inferredOffset.left : Math.floor(dw / 2);
      const right = Math.max(0, dw - left);
      const top = inferredOffset ? inferredOffset.top : Math.floor(dh / 2);
      const bottom = Math.max(0, dh - top);
      store.recordCropCommitted({
        top,
        right,
        bottom,
        left,
        source: "crop",
        originalRect: makeOutpaintRect(
          left,
          top,
          left + event.prevWidth,
          top + event.prevHeight,
        ),
        keptSourceRect: makeOutpaintRect(0, 0, event.prevWidth, event.prevHeight),
        hasCrop: false,
      });
    }
  }

  notifyCanvasStateChanged();
  scheduleSnapshotBroadcast();
  const payload = await buildOutpaintStateResult(event.documentId).catch(
    () => null,
  );
  if (payload) {
    broadcast({ kind: "outpaint-state-changed", payload });
  }
}

async function handleRpc(method: string, args: any): Promise<unknown> {
  switch (method) {
    case "app.openExternal": {
      if (typeof args?.url === "string" && args.url) {
        const safeUrl = isAllowedExternalUrl(args.url);
        if (safeUrl) {
          uxp.shell.openExternal(safeUrl, "");
        } else {
          console.warn("[WebViewBridge] Blocked disallowed external URL");
        }
      }
      return null;
    }
    case "app.showAlert": {
      await app.showAlert(String(args?.message ?? ""));
      return null;
    }
    case "app.setLanguage": {
      const lang = args?.lang as LangCode;
      useAppStore.getState().setLanguage(lang);
      setSavedLanguage(lang);
      return null;
    }
    case "update.check": {
      const silent = Boolean(args?.silent);
      const force = Boolean(args?.force);
      const now = Date.now();
      if (silent && !force) {
        const lastAt = getLastUpdateCheckAt();
        if (
          latestUpdateResult !== null &&
          lastAt > 0 &&
          now - lastAt < SILENT_CHECK_INTERVAL_MS
        ) {
          return latestUpdateResult;
        }
      }
      try {
        const res = await checkForPluginAndNodeUpdates({
          currentVersion: PLUGIN_VERSION,
          installedNodeVersion: lastKnownComfyNodeVersion,
        });
        latestUpdateResult = res;
        setLastUpdateCheckAt(res.checkedAt);
        scheduleSnapshotBroadcast();
        return res;
      } catch (error) {
        if (silent) return null;
        throw error;
      }
    }
    case "onboarding.dismiss": {
      setOnboardingDismissed(true);
      scheduleSnapshotBroadcast();
      return null;
    }
    case "onboarding.reset": {
      setOnboardingDismissed(false);
      scheduleSnapshotBroadcast();
      return null;
    }
    case "canvas.getArtboardContext": {
      return queryArtboardContext().catch(() => ({
        isArtboardDocument: false,
        artboards: [],
        activeArtboard: null,
      }));
    }
    case "update.ignoreVersion": {
      const ver =
        typeof args?.version === "string" && args.version.trim()
          ? args.version.trim()
          : null;
      setIgnoredUpdateVersion(ver);
      scheduleSnapshotBroadcast();
      return null;
    }

    case "models.initControls": {
      const model = ModelManager.getModel(String(args?.modelId ?? ""));
      const isEditMode = Boolean(args?.isEditMode);
      const hasImageInputs =
        args?.hasImageInputs !== undefined
          ? Boolean(args.hasImageInputs)
          : isEditMode;
      return model ? initControls(model, isEditMode, hasImageInputs) : {};
    }
    case "models.resolveUiState": {
      return resolveModelUiStateRpc(args as ResolveModelUiArgs);
    }
    case "models.listDocumentLayers": {
      return listDocumentLayers().catch(() => []);
    }
    case "models.listDocumentLayersWithThumbnails": {
      return listDocumentLayersWithThumbnails().catch(() => []);
    }
    case "canvas.getPreview": {
      if (!app.activeDocument) return null;
      const requested = Number(args?.maxEdge);
      const maxEdge = Number.isFinite(requested)
        ? Math.max(64, Math.min(1600, Math.round(requested)))
        : 160;
      const includeFullCanvasPreview = Boolean(args?.includeFullCanvasPreview);
      const fullCanvasOnly = Boolean(args?.fullCanvasOnly);
      return captureActiveCanvasThumbnail(maxEdge, {
        includeFullCanvasPreview,
        fullCanvasOnly,
      });
    }
    case "models.toggleVisibility": {
      const ok = ModelManager.toggleModelVisibility(String(args?.modelId ?? ""));
      scheduleSnapshotBroadcast();
      return { ok };
    }
    case "models.setProviderModelsVisibility": {
      const modelIds = Array.isArray(args?.modelIds)
        ? args.modelIds.filter(
            (id: unknown): id is string => typeof id === "string",
          )
        : undefined;
      const ok = ModelManager.setProviderModelsVisibility(
        String(args?.providerId ?? ""),
        Boolean(args?.visible),
        modelIds,
      );
      scheduleSnapshotBroadcast();
      return { ok };
    }
    case "models.setDefault": {
      const rawModelId =
        typeof args?.modelId === "string" && args.modelId.trim()
          ? args.modelId.trim()
          : null;
      setDefaultModel(rawModelId);
      scheduleSnapshotBroadcast();
      return null;
    }
    case "models.setProviderEnabled": {
      const pid = String(args?.providerId ?? "").trim().toLowerCase();
      const enabled = Boolean(args?.enabled);
      if (enabled && pid !== "comfyui") {
        const key = await getUnifiedProviderApiKey(pid);
        if (!key.trim()) return null;
      }
      setProviderEnabled(pid, enabled);
      ModelManager.handleProviderAvailabilityChange();
      scheduleSnapshotBroadcast();
      if (enabled) {
        void warmProviderEndpointIfConfigured(pid);
      }
      return null;
    }

    case "settings.setMaskMode": {
      setMaskMode(String(args?.mode ?? "auto"));
      scheduleSnapshotBroadcast();
      return null;
    }
    case "create.createRatioSelection": {
      try {
        await createRatioSelection(String(args?.ratio ?? ""));
      } catch (e) {
        console.warn("[CreatePanel] Failed to create ratio selection:", e);
      }
      return null;
    }
    case "create.run": {
      const input = args as CreateRunRpcArgs;
      const model = ModelManager.getModel(input.modelId);
      if (!model) return null;
      const effectiveIsEditMode = resolveEffectiveEditMode(
        model,
        Boolean(input.attachCanvas),
      );
      const rawRefImages = Array.isArray(input.referenceImages)
        ? input.referenceImages
        : [];
      const hasImageInputs = effectiveIsEditMode || rawRefImages.length > 0;
      const settings = getEffectiveModelSettings(
        model,
        input.controls.channel,
        effectiveIsEditMode,
        hasImageInputs,
      );
      if (settings.refImagesEnabled) {
        if (rawRefImages.some((url) => isSvgUrlHint(url))) {
          emitToast(t("toast_svg_ref_not_supported"), "error", "ai-gen-panel");
          return null;
        }
        const refCheck = validateReferenceImageCount(
          model,
          rawRefImages.length,
          effectiveIsEditMode,
          input.controls.channel,
        );
        if (!refCheck.valid) {
          emitToast(
            t("error_too_many_ref_images", {
              count: refCheck.count,
              max: refCheck.maxAllowed,
            }),
            "error",
            "ai-gen-panel",
          );
          return null;
        }
      }
      const pinnedDoc = getCurrentDocumentContext();
      const refreshedRefs = [...rawRefImages];
      const artboardCtx = await psCaptureMutex.runExclusive(async () => {
        if (
          settings.refImagesEnabled &&
          Array.isArray(input.artboardRefs) &&
          input.artboardRefs.length > 0
        ) {
          const docId = pinnedDoc?.documentId ?? app.activeDocument?.id;
          for (const slot of input.artboardRefs) {
            if (
              typeof slot?.index === "number" &&
              slot.index >= 0 &&
              slot.index < refreshedRefs.length &&
              Number.isFinite(slot.artboardId) &&
              (slot.artboardDocumentId == null ||
                slot.artboardDocumentId === docId)
            ) {
              const fresh = await captureArtboardAsDataUrl(
                slot.artboardId,
                2048,
                docId,
              ).catch(() => null);
              if (fresh?.url) {
                refreshedRefs[slot.index] = fresh.url;
              }
            }
          }
        }
        return queryArtboardContext(pinnedDoc?.documentId).catch(() => null);
      });
      const storedRefs = settings.refImagesEnabled
        ? buildStoredTaskReferenceImages(
            refreshedRefs,
            input.referenceImageMeta,
            input.artboardRefs,
          )
        : [];
      const resolvedMaskMode: MaskMode =
        input.maskMode &&
        (["auto", "selection", "hidden", "none"] as const).includes(
          input.maskMode,
        )
          ? input.maskMode
          : getMaskMode();
      const resolvedFeather = Number.isFinite(input.feather)
        ? Math.max(0, Number(input.feather))
        : 0;
      const resolvedControls: CreateControls = {
        ...input.controls,
        ...(settings.channel ? { channel: settings.channel.id } : {}),
      };
      const targetCount = resolveModelSupportsBatchCount(model)
        ? clampBatchCount(input.count)
        : 1;

      let createdTaskId: string | null = null;
      let readySettled = false;
      let resolveReady!: (value: CreateRunRpcResult | null) => void;
      const readyPromise = new Promise<CreateRunRpcResult | null>((resolve) => {
        resolveReady = (value) => {
          if (readySettled) return;
          readySettled = true;
          resolve(value);
        };
      });

      const detachedTask = runGenerationTask({
        tabType: TAB_CREATE,
        attachCanvas: effectiveIsEditMode,
        modelId: model.id,
        prompt: input.prompt,
        generationOptions: { ...resolvedControls },
        feather: resolvedFeather,
        maskMode: resolvedMaskMode,
        targetCount,
        outputDestination: input.outputDestination,
        outputAspectRatio: input.outputAspectRatio,
        sourceArtboardId: artboardCtx?.activeArtboard?.id ?? null,
        includeFullCanvasRef: effectiveIsEditMode
          ? Boolean(input.includeFullCanvasRef)
          : false,
        followSelection: effectiveIsEditMode
          ? false
          : Boolean(input.followSelection),
        referenceImages: storedRefs,
        documentContext: pinnedDoc ?? undefined,
        registrationQuality: effectiveIsEditMode ? "precise" : undefined,
        onTaskCreated: (taskId) => {
          createdTaskId = taskId;
        },
        onCaptureComplete: () => {
          if (createdTaskId) {
            resolveReady({ taskId: createdTaskId });
          }
        },
        execute: (context) => {
          const onPrepared = Object.assign(
            (
              bounds: Parameters<typeof context.onPrepared>[0],
              reference: Parameters<typeof context.onPrepared>[1],
              eraseMask?: Parameters<typeof context.onPrepared>[2],
            ) => {
              context.onPrepared(bounds, reference, eraseMask);
              notifyCanvasStateChanged();
            },
            { onSelectionSnapshot: context.onSelectionSnapshot },
          );
          return runCreateGeneration({
            model,
            prompt: input.prompt,
            attachCanvas: effectiveIsEditMode,
            referenceImages: settings.refImagesEnabled ? refreshedRefs : [],
            controls: resolvedControls,
            count: targetCount,
            captureMutex: psCaptureMutex,
            feather: resolvedFeather,
            includeFullCanvasRef: effectiveIsEditMode
              ? Boolean(input.includeFullCanvasRef)
              : false,
            followSelection: effectiveIsEditMode
              ? false
              : Boolean(input.followSelection),
            outputDestination: input.outputDestination,
            outputAspectRatio: input.outputAspectRatio,
            requestId: context.taskId,
            onPrepared,
            onSelectionSnapshot: context.onSelectionSnapshot,
            onPending: context.onPending,
            onToolResult: context.onToolResult,
            onCaptureComplete: context.onCaptureComplete,
            onSubtaskResult: context.onSubtaskResult,
            onSubtaskError: context.onSubtaskError,
            targetDocumentId: context.targetDocument.documentId,
            targetDocumentSize:
              context.targetDocument.width !== undefined &&
              context.targetDocument.height !== undefined
                ? {
                    width: context.targetDocument.width,
                    height: context.targetDocument.height,
                  }
                : undefined,
            registrationQuality: effectiveIsEditMode ? "precise" : undefined,
            isCancelled: context.isCancelled,
          });
        },
        onNoDocument: async () => {
          emitToast(t("error_no_doc"), "error", "ai-gen-panel");
        },
        onGenerationError: async (msg) => {
          emitToast(`${t("error_generate_failed")}: ${msg}`, "error");
        },
        onPlacementError: async (msg) => {
          emitToast(`${t("error_place_failed")}: ${msg}`, "error");
        },
      });

      void detachedTask
        .then((outcome) => {
          resolveReady(outcome.taskId ? { taskId: outcome.taskId } : null);
        })
        .catch((error) => {
          const msg = error instanceof Error ? error.message : String(error);
          console.error(
            "[Create]",
            sanitizeLogValue({ modelId: model.id, taskId: createdTaskId, error }),
          );
          if (createdTaskId) {
            useTaskStore.getState().failTask(createdTaskId, msg);
          }
          emitToast(`${t("error_generate_failed")}: ${msg}`, "error");
          resolveReady(createdTaskId ? { taskId: createdTaskId } : null);
        })
        .finally(() => {
          notifyCanvasStateChanged();
        });

      return await readyPromise;
    }

    case "refImages.pickFiles": {
      const remaining = Math.max(0, Number(args?.remaining ?? 0));
      if (remaining <= 0) return [];
      const picked = await fs.getFileForOpening({ allowMultiple: true });
      if (!picked) return [];
      const arr = Array.isArray(picked) ? picked : [picked];
      const results: string[] = [];
      let rejectedSvg = false;
      for (const file of arr) {
        if (results.length >= remaining) break;
        try {
          const ext =
            (file as any).name.split(".").pop()?.toLowerCase() || "png";
          if (ext === "svg") {
            rejectedSvg = true;
            continue;
          }
          const data: any = await (file as any).read({
            format: formats.binary,
          });
          const raw = data.binary_data || data;
          const bytes =
            raw instanceof Uint8Array
              ? raw
              : raw instanceof ArrayBuffer
                ? new Uint8Array(raw)
                : null;
          if (bytes && isSvgBytes(bytes)) {
            rejectedSvg = true;
            continue;
          }
          const base64 = arrayBufferToBase64(raw);
          const mime = MIME_TYPES[ext] || "image/png";
          results.push(`data:${mime};base64,${base64}`);
        } catch (e) {
          console.error(`[RefImage] read failed: ${(file as any).name}`, e);
        }
      }
      if (rejectedSvg) {
        emitToast(t("toast_svg_ref_not_supported"), "error", "ai-gen-panel");
      }
      return results;
    }
    case "refImages.exportArtboardById": {
      const artboardId = Number(args?.artboardId);
      const sourceDoc = app.activeDocument;
      if (!sourceDoc || !Number.isFinite(artboardId)) {
        emitToast(t("error_no_doc"), "error", "ai-gen-panel");
        return null;
      }
      try {
        const captured = await captureArtboardAsDataUrl(
          artboardId,
          2048,
          sourceDoc.id,
        );
        if (!captured?.url) {
          emitToast(t("error_export_layer_failed"), "error", "ai-gen-panel");
          return null;
        }
        return captured;
      } catch (e) {
        console.error("[RefImage] exportArtboardById failed:", e);
        emitToast(t("error_export_layer_failed"), "error", "ai-gen-panel");
        return null;
      }
    }
    case "refImages.exportLayerById": {
      const layerId = Number(args?.layerId);
      const sourceDoc = app.activeDocument;
      if (!sourceDoc || !Number.isFinite(layerId)) {
        emitToast(t("error_no_doc"), "error", "ai-gen-panel");
        return null;
      }
      const targetDoc = {
        documentId: sourceDoc.id,
        width: sourceDoc.width,
        height: sourceDoc.height,
      };
      try {
        const exported = await quickExportLayersToPngBase64(
          [layerId],
          targetDoc,
        );
        const first = exported.find((b64): b64 is string => Boolean(b64));
        if (!first) {
          emitToast(t("error_export_layer_failed"), "error", "ai-gen-panel");
          return null;
        }
        return { url: first, layerId };
      } catch (e) {
        console.error("[RefImage] exportLayerById failed:", e);
        emitToast(t("error_export_layer_failed"), "error", "ai-gen-panel");
        return null;
      }
    }

    case "settings.getApiKeys": {
      const keys: Record<string, string> = {};
      for (const p of getProviders()) {
        keys[p.id] = (await getApiKey(p.id)) || "";
      }
      return keys;
    }
    case "settings.saveApiKey": {
      const pid = String(args?.providerId ?? "").trim().toLowerCase();
      const value = String(args?.value ?? "");
      const hadKeyBefore = Boolean((await getUnifiedProviderApiKey(pid)).trim());
      await saveApiKey(pid, value);
      const hasKeyNow = Boolean(value.trim());
      if (hasKeyNow && !hadKeyBefore && getProviderConfig(pid)) {
        setProviderEnabled(pid, true);
        ModelManager.handleProviderAvailabilityChange();
      } else if (!hasKeyNow && hadKeyBefore && getProviderConfig(pid)) {
        ModelManager.handleProviderAvailabilityChange();
      }
      scheduleSnapshotBroadcast();
      if (hasKeyNow) {
        void warmProviderEndpointIfConfigured(pid);
      }
      return null;
    }

    case "settings.getUnifiedState": {
      await syncComfySharedConfigBeforeRead({
        triggerBackgroundWorkflowSync: true,
      });
      const imageProviders = getProviders();
      const providerLabelById = new Map(
        imageProviders.map((p) => [p.id, t(p.labelKey)]),
      );
      const [llmProviders, comfyToken, comfyRecords] = await Promise.all([
        listManagedLlmProviders(),
        getComfyUiToken(),
        listComfyWorkflowRecords(),
      ]);

      const allProviderIds = new Set<string>([
        ...imageProviders.map((p) => p.id),
        ...llmProviders.map((p) => p.id),
      ]);
      const providerKeys: Record<string, string> = {};
      await Promise.all(
        [...allProviderIds].map(async (pid) => {
          providerKeys[pid] = await getUnifiedProviderApiKey(pid);
        }),
      );

      const allImageModels = ModelManager.getAllModels()
        .filter((m) => (m.providerId || m.provider).toLowerCase() !== "comfyui")
        .map((m) => serializeModelSummary(m, providerLabelById, true));

      const promptOptConfig = getPromptOptimizationConfig();
      const resolved = await resolveEffectivePromptOptimizationTarget(
        promptOptConfig,
      );
      const promptOptRecommended =
        findRecommendedPromptOptCandidate(llmProviders);

      const result: UnifiedSettingsStateResult = {
        providerKeys,
        allImageModels,
        comfyToken,
        comfyRecords: serializeComfyRecords(comfyRecords),
        llmProviders,
        promptOptConfig,
        promptOptRecommended,
        promptOptResolved: {
          ready: resolved.ok,
          ...(resolved.ok
            ? {
                providerId: resolved.providerId,
                providerName: resolved.providerName,
                modelId: resolved.modelId,
                keySource: resolved.keySource,
              }
            : {}),
        },
      };
      return result;
    }
    case "settings.saveProviderApiKey": {
      const pid = String(args?.providerId ?? "").trim().toLowerCase();
      const value = String(args?.value ?? "");
      const hadKeyBefore = Boolean((await getUnifiedProviderApiKey(pid)).trim());
      await saveUnifiedProviderApiKey(pid, value);
      const hasKeyNow = Boolean(value.trim());
      const isConcreteLlm =
        pid !== "none" &&
        pid !== "auto" &&
        (PROMPT_OPTIMIZATION_PROVIDER_IDS as readonly string[]).includes(pid);
      if (hasKeyNow && !hadKeyBefore) {
        if (getProviderConfig(pid)) {
          setProviderEnabled(pid, true);
          ModelManager.handleProviderAvailabilityChange();
        } else if (isConcreteLlm) {
          setLlmProviderEnabled(pid as ConcreteLlmProviderId, true);
        }
      } else if (!hasKeyNow && hadKeyBefore && getProviderConfig(pid)) {
        ModelManager.handleProviderAvailabilityChange();
      }
      scheduleSnapshotBroadcast();
      if (hasKeyNow) {
        void warmProviderEndpointIfConfigured(pid);
      }
      return null;
    }
    case "settings.setLlmProviderEnabled": {
      const pid = String(args?.providerId ?? "").trim().toLowerCase() as ConcreteLlmProviderId;
      const enabled = Boolean(args?.enabled);
      if (enabled) {
        const key = await getUnifiedProviderApiKey(pid);
        if (!key.trim()) return null;
      }
      setLlmProviderEnabled(pid, enabled);
      if (KEY_REUSABLE_LLM_PROVIDERS.has(pid)) {
        ModelManager.handleProviderAvailabilityChange();
      }
      scheduleSnapshotBroadcast();
      if (enabled) {
        void warmProviderEndpointIfConfigured(pid);
      }
      return null;
    }
    case "settings.saveLlmProviderBaseUrl": {
      const pid = String(args?.providerId ?? "") as ConcreteLlmProviderId;
      const saved = setLlmProviderBaseUrl(pid, String(args?.baseUrl ?? ""));
      scheduleSnapshotBroadcast();
      return { baseUrl: saved };
    }
    case "settings.setLlmModelEnabled": {
      setLlmModelEnabled(
        String(args?.providerId ?? "") as ConcreteLlmProviderId,
        String(args?.modelId ?? ""),
        Boolean(args?.enabled),
      );
      scheduleSnapshotBroadcast();
      return null;
    }
    case "settings.addLlmModels": {
      const pid = String(args?.providerId ?? "") as ConcreteLlmProviderId;
      const rawModels: unknown[] = Array.isArray(args?.models)
        ? (args.models as unknown[])
        : [];
      const sanitized = rawModels
        .filter(
          (
            item: unknown,
          ): item is { id: string; label?: string; supportsVision?: boolean } =>
            typeof item === "object" &&
            item !== null &&
            typeof (item as { id?: unknown }).id === "string",
        )
        .map((item) => ({
          id: item.id,
          label: item.label ?? item.id,
          supportsVision: item.supportsVision,
        }));
      const saved = addCustomLlmModels(pid, sanitized);
      scheduleSnapshotBroadcast();
      return saved;
    }
    case "settings.removeLlmModel": {
      const pid = String(args?.providerId ?? "") as ConcreteLlmProviderId;
      const saved = removeCustomLlmModel(pid, String(args?.modelId ?? ""));
      scheduleSnapshotBroadcast();
      return saved;
    }

    case "promptOpt.getState": {
      const config = getPromptOptimizationConfig();
      const presets = getPromptOptimizationProviderPresets();
      const dedicatedKeys: Record<string, string> = {};
      await Promise.all(
        presets.map(async (preset) => {
          dedicatedKeys[preset.id] = (await getLlmApiKey(preset.id)) || "";
        }),
      );
      const reusableMainKeyProviders: ConcreteLlmProviderId[] = [];
      for (const providerId of KEY_REUSABLE_LLM_PROVIDERS) {
        const key = (await getApiKey(providerId))?.trim();
        if (key) reusableMainKeyProviders.push(providerId);
      }
      const resolved = await resolveEffectivePromptOptimizationTarget(config);
      const result: PromptOptSettingsStateResult = {
        config,
        presets,
        dedicatedKeys,
        reusableMainKeyProviders,
        ready: resolved.ok,
        ...(resolved.ok
          ? {
              effectiveProviderId: resolved.providerId,
              effectiveProviderName: resolved.providerName,
              effectiveModelId: resolved.modelId,
              effectiveKeySource: resolved.keySource,
            }
          : {}),
      };
      return result;
    }
    case "promptOpt.saveConfig": {
      const saved = savePromptOptimizationConfig(args ?? {});
      scheduleSnapshotBroadcast();
      return saved;
    }
    case "promptOpt.saveApiKey": {
      const pid = String(args?.providerId ?? "").trim().toLowerCase();
      const value = String(args?.value ?? "");
      const hadKeyBefore = Boolean((await getUnifiedProviderApiKey(pid)).trim());
      await saveLlmApiKey(pid, value);
      const hasKeyNow = Boolean(value.trim());
      const isConcreteLlm =
        pid !== "none" &&
        pid !== "auto" &&
        (PROMPT_OPTIMIZATION_PROVIDER_IDS as readonly string[]).includes(pid);
      if (hasKeyNow && !hadKeyBefore && isConcreteLlm) {
        setLlmProviderEnabled(pid as ConcreteLlmProviderId, true);
      }
      scheduleSnapshotBroadcast();
      if (hasKeyNow) {
        void warmProviderEndpointIfConfigured(pid);
      }
      return null;
    }
    case "promptOpt.discoverModels": {
      const providerId = String(args?.providerId ?? "") as ConcreteLlmProviderId;
      const baseUrl =
        typeof args?.baseUrl === "string" ? args.baseUrl : undefined;
      const apiKeyOverride =
        typeof args?.apiKey === "string" ? args.apiKey : undefined;
      const items = await discoverPromptOptimizationModels({
        providerId,
        baseUrl,
        apiKeyOverride,
      });
      const result: DiscoverLlmModelsRpcResult = {
        models: items.map((item) => ({
          id: item.modelId,
          label:
            item.displayName && item.displayName !== item.modelId
              ? `${item.displayName} (${item.modelId})`
              : item.modelId,
        })),
      };
      return result;
    }
    case "promptOpt.optimize": {
      const input = args as OptimizePromptRpcArgs;
      const requestId = String(input?.requestId ?? `po_${Date.now()}`);
      const uiLanguage =
        useAppStore.getState().language === "en" ? "en" : "zh";
      let lastPushAt = 0;
      let trailingTimer: ReturnType<typeof setTimeout> | null = null;
      let latestState = { reasoning: "", content: "" };

      const pushDelta = () => {
        lastPushAt = Date.now();
        broadcast({
          kind: "prompt-opt-stream",
          payload: {
            requestId,
            phase: "delta",
            reasoning: latestState.reasoning,
            content: latestState.content,
          },
        });
      };

      broadcast({
        kind: "prompt-opt-stream",
        payload: {
          requestId,
          phase: "started",
          reasoning: "",
          content: "",
        },
      });

      try {
        return await runPromptOptimization({
          requestId,
          modelId: String(input?.modelId ?? ""),
          prompt: String(input?.prompt ?? ""),
          isEditMode: Boolean(input?.isEditMode),
          isLayerDecomposition: Boolean(input?.isLayerDecomposition),
          controls: input?.controls,
          referenceLabels: Array.isArray(input?.referenceLabels)
            ? input.referenceLabels.filter(
                (item): item is string => typeof item === "string",
              )
            : [],
          referenceImages: Array.isArray(input?.referenceImages)
            ? input.referenceImages.filter(
                (item): item is string => typeof item === "string",
              )
            : undefined,
          hasCanvasSelection: Boolean(input?.hasCanvasSelection),
          includeFullCanvasRef: Boolean(input?.includeFullCanvasRef),
          uiLanguage,
          onStream: (state) => {
            latestState = state;
            const elapsed = Date.now() - lastPushAt;
            if (elapsed >= 40) {
              if (trailingTimer !== null) {
                clearTimeout(trailingTimer);
                trailingTimer = null;
              }
              pushDelta();
            } else if (trailingTimer === null) {
              trailingTimer = setTimeout(() => {
                trailingTimer = null;
                pushDelta();
              }, 40 - elapsed);
            }
          },
        });
      } finally {
        if (trailingTimer !== null) {
          clearTimeout(trailingTimer);
          trailingTimer = null;
        }
        broadcast({
          kind: "prompt-opt-stream",
          payload: {
            requestId,
            phase: "done",
            reasoning: latestState.reasoning,
            content: latestState.content,
          },
        });
      }
    }
    case "promptOpt.cancel": {
      const requestId = String(args?.requestId ?? "");
      if (requestId) cancelPromptOptimizationRequest(requestId);
      return null;
    }
    case "settings.setAdjustRatio": {
      setAdjustRatioEnabled(Boolean(args?.enabled));
      scheduleSnapshotBroadcast();
      return null;
    }
    case "settings.setAutoAlignment": {
      setAutoAlignmentEnabled(Boolean(args?.enabled));
      scheduleSnapshotBroadcast();
      return null;
    }
    case "settings.setColorCorrection": {
      setColorCorrectionEnabled(Boolean(args?.enabled));
      scheduleSnapshotBroadcast();
      return null;
    }
    case "settings.setShowPriceEstimate": {
      setShowPriceEstimate(Boolean(args?.enabled));
      scheduleSnapshotBroadcast();
      return null;
    }
    case "settings.setTaskHistoryCacheLimitMb": {
      setTaskHistoryCacheLimitMb(Number(args?.mb));
      useTaskStore.getState().applyTaskHistoryPersistenceSettings();
      scheduleSnapshotBroadcast();
      return null;
    }
    case "settings.setTaskHistoryPersistence": {
      setTaskHistoryPersistenceEnabled(Boolean(args?.enabled));
      useTaskStore.getState().applyTaskHistoryPersistenceSettings();
      scheduleSnapshotBroadcast();
      return null;
    }
    case "settings.setTaskHistoryRetentionHours": {
      setTaskHistoryRetentionHours(Number(args?.hours));
      useTaskStore.getState().applyTaskHistoryPersistenceSettings(true);
      scheduleSnapshotBroadcast();
      return null;
    }
    case "settings.saveRatioPresets": {
      saveRatioPresets(Array.isArray(args?.presets) ? args.presets : []);
      scheduleSnapshotBroadcast();
      return null;
    }
    case "settings.resetRatioPresets": {
      const def = getDefaultPresets();
      saveRatioPresets(def);
      scheduleSnapshotBroadcast();
      return def;
    }

    case "comfy.getState": {
      await syncComfySharedConfigBeforeRead({
        triggerBackgroundWorkflowSync: true,
      });
      const [token, records] = await Promise.all([
        getComfyUiToken(),
        listComfyWorkflowRecords(),
      ]);
      return { token, records: serializeComfyRecords(records) };
    }
    case "comfy.saveConfig": {
      const patch: { enabled?: boolean; baseUrl?: string } = {};
      if (args && typeof args === "object") {
        if ("enabled" in args && args.enabled !== undefined) {
          patch.enabled = Boolean(args.enabled);
        }
        if ("baseUrl" in args && typeof args.baseUrl === "string") {
          patch.baseUrl = args.baseUrl;
        }
      }
      const saved = saveComfyConfigFromHost(patch, {
        byUser: Boolean(args?.byUser),
      });
      if ("enabled" in patch) {
        syncComfyModelsToManager();
      }
      scheduleSnapshotBroadcast();
      return saved;
    }
    case "comfy.saveToken": {
      await saveComfyUiToken(String(args?.token ?? ""));
      return null;
    }
    case "comfy.testConnection": {
      const saved = saveComfyConfigFromHost({
        baseUrl: String(args?.baseUrl ?? ""),
      });
      const caps = await testComfyUiConnection({
        baseUrl: saved.baseUrl,
        token: String(args?.token ?? "").trim() || undefined,
      });
      if (caps.nodeVersion && caps.nodeVersion !== "unknown") {
        lastKnownComfyNodeVersion = caps.nodeVersion;
      }
      scheduleSnapshotBroadcast();
      return {
        bridgeAvailable: caps.bridgeAvailable,
        nodeVersion: caps.nodeVersion,
        comfyuiVersion: caps.comfyuiVersion,
      };
    }
    case "comfy.syncWorkflows": {
      const saved = saveComfyConfigFromHost({
        baseUrl: String(args?.baseUrl ?? ""),
      });
      const { records, syncedCount } = await syncRemoteComfyWorkflows({
        baseUrl: saved.baseUrl,
        token: String(args?.token ?? "").trim() || undefined,
      });
      const cachedCaps = getCachedComfyCapabilities(saved.baseUrl);
      if (cachedCaps?.nodeVersion && cachedCaps.nodeVersion !== "unknown") {
        lastKnownComfyNodeVersion = cachedCaps.nodeVersion;
      }
      scheduleSnapshotBroadcast();
      return { records: serializeComfyRecords(records), syncedCount };
    }
    case "comfy.freeMemory": {
      const rawUrl = typeof args?.baseUrl === "string" ? args.baseUrl.trim() : "";
      const rawToken = typeof args?.token === "string" ? args.token.trim() : "";
      if (rawUrl) {
        const saved = saveComfyConfigFromHost({ baseUrl: rawUrl });
        await freeComfyUiMemory({
          baseUrl: saved.baseUrl,
          token: rawToken || undefined,
        });
      } else {
        await freeComfyUiMemory();
      }
      return { ok: true };
    }
    case "comfy.getTelemetry": {
      return fetchComfyUiTelemetry();
    }
    case "comfy.autoSync": {
      const force = Boolean(args?.force);
      const shared = await syncComfySharedConfigBeforeRead({ force });
      const res = await syncRemoteComfyWorkflowsIfChanged(undefined, {
        force: force || shared.enabledChanged || shared.endpointChanged,
      });
      const cachedCaps = getCachedComfyCapabilities(getComfyUiConfig().baseUrl);
      if (cachedCaps?.nodeVersion && cachedCaps.nodeVersion !== "unknown") {
        lastKnownComfyNodeVersion = cachedCaps.nodeVersion;
      }
      if (res.changed || shared.enabledChanged || shared.endpointChanged) {
        scheduleSnapshotBroadcast();
      }
      return {
        changed: res.changed || shared.enabledChanged || shared.endpointChanged,
        records: serializeComfyRecords(res.records),
        syncedCount: res.syncedCount,
      };
    }
    case "comfy.importJson": {
      const imported = await openAndImportLocalComfyWorkflowJson();
      const records = await listComfyWorkflowRecords();
      scheduleSnapshotBroadcast();
      return {
        records: serializeComfyRecords(records),
        importedName: imported?.pkg.name,
      };
    }
    case "comfy.toggleWorkflow": {
      const records = await toggleComfyWorkflowEnabled(
        String(args?.workflowId ?? ""),
        Boolean(args?.enabled),
      );
      scheduleSnapshotBroadcast();
      return serializeComfyRecords(records);
    }
    case "comfy.preflight": {
      const rawUrl = typeof args?.baseUrl === "string" ? args.baseUrl.trim() : "";
      const rawToken = typeof args?.token === "string" ? args.token.trim() : "";
      if (rawUrl) {
        const saved = saveComfyConfigFromHost({ baseUrl: rawUrl });
        return runComfyWorkflowPreflight(String(args?.workflowId ?? ""), {
          baseUrl: saved.baseUrl,
          token: rawToken || undefined,
        });
      }
      return runComfyWorkflowPreflight(String(args?.workflowId ?? ""));
    }
    case "comfy.saveModelOverrides": {
      const rawOverrides =
        args?.overrides && typeof args.overrides === "object"
          ? (args.overrides as Record<string, string>)
          : {};
      await saveComfyWorkflowModelOverrides(
        String(args?.workflowId ?? ""),
        rawOverrides,
      );
      scheduleSnapshotBroadcast();
      return { ok: true };
    }
    case "comfy.deleteWorkflow": {
      const records = await deleteComfyWorkflow(String(args?.workflowId ?? ""));
      scheduleSnapshotBroadcast();
      return serializeComfyRecords(records);
    }

    case "tasks.placeToNewArtboard": {
      const taskId = String(args?.taskId ?? "");
      if (!taskId || !useTaskStore.getState().tasks[taskId]) return null;
      await ensureTaskAssets(taskId);
      const task = useTaskStore.getState().tasks[taskId];
      if (!task) return null;
      const idx = Number(args?.urlIndex ?? 0);
      const url = task.resultUrls[idx];
      if (!url) return null;
      try {
        const placed = await placeResultToNewArtboard(
          task,
          url,
          useTaskStore.getState().updatePlacement,
        );
        if (placed.exceedsPsdWarning) {
          emitToast(t("toast_artboard_psd_limit_warn"), "info", "ai-gen-panel");
        }
        return {
          artboardId: placed.artboardId,
          artboardName: placed.artboardName,
          exceedsPsdWarning: placed.exceedsPsdWarning,
        };
      } finally {
        notifyCanvasStateChanged();
      }
    }
    case "tasks.spreadToArtboards": {
      const taskId = String(args?.taskId ?? "");
      if (!taskId || !useTaskStore.getState().tasks[taskId]) return null;
      await ensureTaskAssets(taskId);
      const task = useTaskStore.getState().tasks[taskId];
      if (!task) return null;
      try {
        const placedList = await spreadAllResultsToArtboards(
          task,
          useTaskStore.getState().updatePlacement,
        );
        const anyWarning = placedList.some((p) => p.exceedsPsdWarning);
        if (anyWarning) {
          emitToast(t("toast_artboard_psd_limit_warn"), "info", "ai-gen-panel");
        } else if (placedList.length > 0) {
          emitToast(
            t("toast_artboard_spread_done", { count: placedList.length }),
            "success",
            "ai-gen-panel",
          );
        }
        return { count: placedList.length, exceedsPsdWarning: anyWarning };
      } finally {
        notifyCanvasStateChanged();
      }
    }
    case "tasks.placeResult": {
      const taskId = String(args?.taskId ?? "");
      if (!taskId || !useTaskStore.getState().tasks[taskId]) return null;
      await ensureTaskAssets(taskId);
      const task = useTaskStore.getState().tasks[taskId];
      if (!task) return null;
      const idx = Number(args?.urlIndex ?? 0);
      const url = task.resultUrls[idx];
      if (!url) return null;
      try {
        await placeResultForTask(
          task,
          url,
          useTaskStore.getState().updatePlacement,
        );
        return null;
      } finally {
        notifyCanvasStateChanged();
      }
    }
    case "tasks.placeToolResult": {
      const input = (args ?? {}) as Partial<PlaceToolResultArgs>;
      const taskId = String(input.taskId ?? "");
      const destination = input.destination as UpscaleDestination | undefined;
      const urlIndex =
        typeof input.urlIndex === "number" &&
        Number.isInteger(input.urlIndex) &&
        input.urlIndex >= 0
          ? input.urlIndex
          : undefined;
      try {
        await placeToolTaskResult(taskId, {
          ...(destination ? { destination } : {}),
          ...(urlIndex !== undefined ? { urlIndex } : {}),
        });
        return null;
      } finally {
        notifyCanvasStateChanged();
      }
    }
    case "tasks.saveResult": {
      await saveTaskResult(String(args?.taskId ?? ""), Number(args?.index ?? 0));
      return null;
    }
    case "tasks.copyParameters": {
      await copyTaskParameters(String(args?.taskId ?? ""));
      emitToast(t("toast_parameters_copied"), "success", "ai-gen-panel");
      return null;
    }
    case "tasks.applyParameters": {
      const taskId = String(args?.taskId ?? "");
      let task = useTaskStore.getState().tasks[taskId];
      if (!task || task.tabType !== TAB_CREATE) {
        return { applied: false, selectionRestored: false, layerHidden: false };
      }
      const model = ModelManager.getModel(task.modelId);
      if (!model) {
        emitToast(t("toast_model_unavailable"), "error", "ai-gen-panel");
        return { applied: false, selectionRestored: false, layerHidden: false };
      }
      const aiGenWebView = connectedWebViews.get("ai-gen-panel");
      if (!aiGenWebView) {
        return { applied: false, selectionRestored: false, layerHidden: false };
      }

      if (task.deferredHistory) {
        try {
          task = await ensureTaskAssets(taskId);
        } catch (error) {
          console.warn(
            "[WebViewBridge] Failed to load deferred task assets on apply:",
            error,
          );
          task = useTaskStore.getState().tasks[taskId] ?? task;
        }
      }

      let selectionRestored = false;
      let layerHidden = false;
      const targetDoc = task.isOpen
        ? (app.documents.find((candidate) => candidate.id === task.documentId) ??
            null)
        : null;
      if (targetDoc) {
        const allowArtboardGrowth =
          task.outputDestination === "new-artboard" ||
          task.sourceArtboardId != null;
        const expectedSize =
          !allowArtboardGrowth &&
          task.documentWidth !== undefined &&
          task.documentHeight !== undefined
            ? { width: task.documentWidth, height: task.documentHeight }
            : undefined;
        const sizeMatches =
          !expectedSize ||
          (targetDoc.width === expectedSize.width &&
            targetDoc.height === expectedSize.height);

        if (sizeMatches) {
          if (app.activeDocument?.id !== targetDoc.id) {
            try {
              await activateDocument(targetDoc.id);
              useTaskStore.getState().refreshActiveDocument();
            } catch (error) {
              console.warn(
                "[WebViewBridge] Failed to activate target document on apply:",
                error,
              );
            }
          }

          const restoreBounds =
            task.originalSelectionBounds ?? task.selectionBounds;
          if (task.hadUserSelection && restoreBounds) {
            try {
              await restoreSelection(
                restoreBounds,
                task.selectionMask ?? null,
                targetDoc.id,
                expectedSize,
              );
              selectionRestored = true;
            } catch (error) {
              console.warn(
                "[WebViewBridge] Failed to restore selection on apply:",
                error,
              );
            }
          }

          // Anti-stacking: temporarily hide visible current-canvas result layer (never delete)
          // so Reference Slot 1 refreshes to the clean original canvas selection.
          if (
            task.lastPlacedLayerId != null &&
            task.outputDestination !== "new-artboard" &&
            task.lastPlacedArtboardId == null &&
            isLayerVisible(task.lastPlacedLayerId, targetDoc.id)
          ) {
            try {
              layerHidden = await setLayerVisibility(
                task.lastPlacedLayerId,
                false,
                targetDoc.id,
              );
            } catch (error) {
              console.warn(
                "[WebViewBridge] Failed to hide result layer on apply:",
                error,
              );
            }
          }

          if (selectionRestored || layerHidden) {
            notifyCanvasStateChanged();
          }
        }
      }

      let resolvedRefImages: SerializedTaskReferenceImage[] | undefined;
      if (Array.isArray(task.referenceImages)) {
        const resolved = await Promise.all(
          task.referenceImages.map(async (ref) => {
            const url = await resolvePreviewUrl(ref.url);
            if (!url) return null;
            return {
              url,
              ...(ref.name ? { name: ref.name } : {}),
              ...(ref.layerId != null ? { layerId: ref.layerId } : {}),
              ...(ref.artboardId != null ? { artboardId: ref.artboardId } : {}),
              ...(ref.artboardDocumentId != null
                ? { artboardDocumentId: ref.artboardDocumentId }
                : {}),
            };
          }),
        );
        resolvedRefImages = resolved.filter(
          (item): item is SerializedTaskReferenceImage => item !== null,
        );
      }

      sendTo(aiGenWebView, {
        kind: "apply-task-params",
        payload: {
          seq: ++applyTaskSeq,
          tabType: TAB_CREATE,
          attachCanvas: Boolean(task.attachCanvas),
          modelId: task.modelId,
          prompt: task.prompt,
          controls: (task.generationOptions ?? {}) as CreateControls,
          maskMode: task.maskMode,
          feather: task.feather,
          outputAspectRatio: task.outputAspectRatio,
          outputDestination: task.outputDestination,
          followSelection: task.followSelection,
          includeFullCanvasRef: task.includeFullCanvasRef,
          ...(resolvedRefImages !== undefined
            ? { referenceImages: resolvedRefImages }
            : {}),
          ...(targetDoc ? { targetDocumentId: targetDoc.id } : {}),
        },
      });

      const toastKey =
        selectionRestored && layerHidden
          ? "toast_parameters_selection_hidden_applied"
          : selectionRestored
            ? "toast_parameters_selection_applied"
            : layerHidden
              ? "toast_parameters_hidden_applied"
              : "toast_parameters_applied";
      emitToast(t(toastKey), "success");
      return { applied: true, selectionRestored, layerHidden };
    }
    case "tasks.resume": {
      await resumeGenerationTask(String(args?.taskId ?? ""));
      return null;
    }
    case "tasks.bindToCurrent": {
      const activeDocId = useTaskStore.getState().activeDocumentId;
      if (activeDocId == null) return null;
      useTaskStore
        .getState()
        .bindTaskToDocument(String(args?.taskId ?? ""), activeDocId);
      return null;
    }
    case "tasks.loadAssets": {
      await ensureTaskAssets(String(args?.taskId ?? ""));
      return null;
    }
    case "tasks.switchDocument": {
      await activateDocument(Number(args?.documentId));
      return null;
    }
    case "tasks.clearFinished": {
      const state = useTaskStore.getState();
      const finished = Object.values(state.tasks).filter(
        (task) => task.status !== TASK_STATUS_RUNNING,
      );
      for (const task of finished) {
        if (task.tabType === "erase" && task.eraseStencilLayerId != null) {
          deleteLayerIfExists(task.eraseStencilLayerId, task.documentId).catch(
            () => {},
          );
        }
        state.clearTask(task.taskId);
      }
      return null;
    }
    case "tasks.cancelMany": {
      const input = (args ?? {}) as Partial<CancelManyTasksRpcArgs>;
      const rawIds = Array.isArray(input.taskIds) ? input.taskIds : [];
      const uniqueIds = new Set(
        rawIds.filter(
          (id): id is string => typeof id === "string" && id.trim().length > 0,
        ),
      );
      const state = useTaskStore.getState();
      let cancelledCount = 0;
      for (const taskId of uniqueIds) {
        const task = state.tasks[taskId];
        if (!task || task.status !== TASK_STATUS_RUNNING) continue;
        state.cancelTask(taskId);
        cancelledCount += 1;
        if (task.tabType === "erase" && task.eraseStencilLayerId != null) {
          deleteLayerIfExists(task.eraseStencilLayerId, task.documentId).catch(
            () => {},
          );
        }
      }
      const result: CancelManyTasksRpcResult = { cancelledCount };
      return result;
    }
    case "tasks.dismiss": {
      const state = useTaskStore.getState();
      const task = state.tasks[String(args?.taskId ?? "")];
      if (!task) return null;
      const discardEraseStencil = () => {
        if (task.tabType === "erase" && task.eraseStencilLayerId != null) {
          deleteLayerIfExists(task.eraseStencilLayerId, task.documentId).catch(
            () => {},
          );
        }
      };
      if (task.status === TASK_STATUS_RUNNING) {
        state.cancelTask(task.taskId);
        discardEraseStencil();
      } else {
        discardEraseStencil();
        state.clearTask(task.taskId);
      }
      return null;
    }
    case "tasks.retryHistory": {
      const issue = useHistoryHealth.getState().issue;
      if (issue === "restore") {
        await initializeTaskHistoryPersistence();
      } else {
        await persistTaskHistoryImmediately(useTaskStore.getState().tasks);
      }
      return null;
    }

    case "tools.getParams": {
      const toolId = String(args?.toolId ?? "");
      const tool = ToolManager.getTool(toolId);
      const saved = getToolParams(toolId);
      const merged: Record<string, unknown> = { ...saved };
      tool?.parameters.forEach((p) => {
        if (merged[p.id] === undefined) merged[p.id] = p.default;
      });
      return merged;
    }
    case "tools.saveParams": {
      saveToolParams(String(args?.toolId ?? ""), args?.params ?? {});
      return null;
    }
    case "tools.run": {
      const tool = ToolManager.getTool(String(args?.toolId ?? ""));
      if (!tool) return null;
      const result = await tool.execute(args?.params ?? {});
      return result ?? null;
    }
    case "tools.pickFolder": {
      try {
        const folder: any = await (fs as any).getFolder();
        if (!folder) return null;
        const token = await fs.createPersistentToken(folder);
        return {
          name: folder.name,
          nativePath: folder.nativePath,
          token,
        };
      } catch {
        return null;
      }
    }

    case "tools.estimatePrice": {
      if (!getShowPriceEstimate()) return null;
      const input = args as ToolPriceEstimateArgs | undefined;
      if (!input || !input.modelId) return null;
      const language = useAppStore.getState().language;
      if (input.kind === "erase") {
        return estimateErasePrice({
          modelId: input.modelId,
          options: input.options,
          count: input.count,
          language,
        });
      }
      if (input.kind === "layer-decomposition") {
        return estimateLayerDecompositionPrice({
          modelId: input.modelId,
          size: input.size,
          language,
        });
      }
      if (input.kind === "upscale") {
        let inputMegapixels: number | undefined;
        try {
          const doc = app.activeDocument;
          if (doc && typeof doc.width === "number" && typeof doc.height === "number") {
            const scope = await resolveActiveScopeBounds(doc.id).catch(() => null);
            const scopeW = scope?.bounds.width ?? doc.width;
            const scopeH = scope?.bounds.height ?? doc.height;
            const mp = (scopeW * scopeH) / 1_000_000;
            if (Number.isFinite(mp) && mp > 0) inputMegapixels = mp;
          }
        } catch {
          // Ignore unavailable active document; estimateUpscalePrice falls back to 1 MP.
        }
        return estimateUpscalePrice({
          modelId: input.modelId,
          params: input.params,
          language,
          inputMegapixels,
        });
      }
      if (input.kind === "outpaint") {
        return estimateOutpaintPrice({
          modelId: input.modelId,
          targetWidth: input.targetWidth,
          targetHeight: input.targetHeight,
          totalCalls: input.totalCalls,
          controls: input.controls,
          language,
        });
      }
      return null;
    }

    case "upscale.getInit": {
      const models = getUpscaleModels();
      const saved = getToolParams("image-upscale");
      const savedModel =
        typeof saved.modelId === "string" &&
        models.some((m) => m.id === saved.modelId)
          ? saved.modelId
          : (models[0]?.id ?? "");
      const destination: UpscaleDestination =
        saved.destination === "fit-original" ||
        saved.destination === "new-artboard"
          ? saved.destination
          : "new-document";
      const params = savedModel
        ? toPlainUpscaleParams(upscaleDefaults(savedModel))
        : {};
      return {
        modelId: savedModel,
        destination,
        params,
        visibleParams: savedModel
          ? buildUpscaleVisibleParams(savedModel, params)
          : [],
      };
    }
    case "upscale.resolveParams": {
      const modelId = String(args?.modelId ?? "");
      const params = (args?.params ?? {}) as Record<
        string,
        string | number | boolean
      >;
      return modelId ? buildUpscaleVisibleParams(modelId, params) : [];
    }
    case "upscale.selectModel": {
      const modelId = String(args?.modelId ?? "");
      saveToolParams("image-upscale", {
        ...getToolParams("image-upscale"),
        modelId,
      });
      const params = modelId
        ? toPlainUpscaleParams(upscaleDefaults(modelId))
        : {};
      return {
        modelId,
        params,
        visibleParams: modelId
          ? buildUpscaleVisibleParams(modelId, params)
          : [],
      };
    }
    case "upscale.setDestination": {
      const destination: UpscaleDestination =
        args?.destination === "fit-original" ||
        args?.destination === "new-artboard"
          ? args.destination
          : "new-document";
      saveToolParams("image-upscale", {
        ...getToolParams("image-upscale"),
        destination,
      });
      return null;
    }
    case "upscale.run": {
      const input = args as UpscaleRunArgs;
      const existing = useUpscaleStore.getState().result;
      if (input.reuse) {
        if (!existing?.taskId) {
          const empty: UpscaleRunRpcResult = { taskId: null, message: "" };
          return empty;
        }
        try {
          const placed = await placeToolTaskResult(existing.taskId, {
            destination: input.destination,
            isCancelled: () => isTaskCancellationRequested(existing.taskId!),
          });
          const message =
            placed?.kind === "upscale"
              ? t(
                  input.destination === "new-document"
                    ? "upscale_done_new"
                    : input.destination === "new-artboard"
                      ? "upscale_done_artboard"
                      : "upscale_done_fit",
                  {
                    width: String(placed.width),
                    height: String(placed.height),
                  },
                )
              : "";
          const res: UpscaleRunRpcResult = { taskId: existing.taskId, message };
          return res;
        } finally {
          notifyCanvasStateChanged();
        }
      }

      const model = getUpscaleModels().find((m) => m.id === input.modelId);
      if (!model) {
        const empty: UpscaleRunRpcResult = { taskId: null, message: "" };
        return empty;
      }

      let createdTaskId: string | null = null;
      let activeStage: "capture" | "generate" | "import" = "capture";
      let readySettled = false;
      let resolveReady!: (value: UpscaleRunRpcResult) => void;
      const readyPromise = new Promise<UpscaleRunRpcResult>((resolve) => {
        resolveReady = (value) => {
          if (readySettled) return;
          readySettled = true;
          resolve(value);
        };
      });

      const detachedUpscale = runToolTask({
        kind: "upscale",
        parameters: { ...input.params, destination: input.destination },
        modelId: model.id,
        providerId: model.providerId,
        prompt: model.name,
        captureMutex: psCaptureMutex,
        onTaskCreated: (taskId) => {
          createdTaskId = taskId;
        },
        onReadyToDetach: (taskId) => {
          createdTaskId = taskId;
          resolveReady({ taskId });
        },
        generate: (context) =>
          runUpscale({
            modelId: model.id,
            params: input.params,
            requestId: context.requestId,
            targetDocument: context.targetDocument,
            isCancelled: context.isCancelled,
            onPending: context.onPending,
            onStage: (stage) => {
              activeStage = stage;
            },
            onCaptured: (source) =>
              context.onCaptured({
                kind: "upscale",
                source,
                destination: input.destination,
                name: model.name,
              }),
          }),
        result: (out) => ({
          urls: [out.url],
          metadata: {
            kind: "upscale",
            source: out.source,
            name: out.name,
            destination: input.destination,
          },
        }),
      });

      void detachedUpscale
        .then(async (output) => {
          useUpscaleStore.getState().setResult(output);
          if (!output.taskId) throw new Error("Missing upscale task ID");
          resolveReady({ taskId: output.taskId });
          activeStage = "import";
          const placed = await placeToolTaskResult(output.taskId, {
            destination: input.destination,
            isCancelled: () => isTaskCancellationRequested(output.taskId),
          });
          if (placed?.kind === "upscale") {
            const doneMsg = t(
              input.destination === "new-document"
                ? "upscale_done_new"
                : input.destination === "new-artboard"
                  ? "upscale_done_artboard"
                  : "upscale_done_fit",
              { width: String(placed.width), height: String(placed.height) },
            );
            emitToast(doneMsg, "success");
          }
        })
        .catch((error) => {
          const cancelled = isCancellationError(error, {
            taskId: createdTaskId,
          });
          if (!cancelled) {
            console.error(
              "[Upscale]",
              sanitizeLogValue({
                modelId: input.modelId,
                taskId: createdTaskId,
                stage: activeStage,
                error,
              }),
            );
            const errMsg = `${t(`upscale_failed_${activeStage}`)} ${
              error instanceof Error ? error.message : String(error)
            }`;
            emitToast(errMsg, "error");
            resolveReady({ taskId: createdTaskId, message: errMsg });
            return;
          }
          resolveReady({
            taskId: createdTaskId,
            message: t("upscale_cancelled"),
          });
        })
        .finally(() => {
          notifyCanvasStateChanged();
        });

      return await readyPromise;
    }

    case "erase.setModelId": {
      setEraseModelId(String(args?.modelId ?? ""));
      scheduleSnapshotBroadcast();
      return null;
    }
    case "erase.startDrawing": {
      await enterEraseDrawing(
        String(args?.modelId ?? ""),
        (args?.options ?? {}) as Record<string, string>,
      );
      return null;
    }
    case "erase.startSelectionAdjust": {
      await startSelectionAdjustment(
        String(args?.modelId ?? ""),
        (args?.options ?? {}) as Record<string, string>,
      );
      return null;
    }
    case "erase.adjustSelection": {
      const s = useEraseStore.getState();
      if (s.baseStencilLayerId == null || s.documentId == null) return null;
      const target =
        s.documentWidth != null && s.documentHeight != null
          ? {
              documentId: s.documentId,
              width: s.documentWidth,
              height: s.documentHeight,
            }
          : s.documentId;
      await applySelectionAdjustment(
        s.baseStencilLayerId,
        Number(args?.size ?? 0),
        Number(args?.smooth ?? 0),
        target,
      );
      return null;
    }
    case "erase.confirmDrawing": {
      const input = (args ?? {}) as EraseConfirmDrawingRpcArgs;
      let createdTaskId: string | null = null;
      let readySettled = false;
      let resolveReady!: (value: EraseConfirmRpcResult) => void;
      let rejectReady!: (reason?: unknown) => void;
      const readyPromise = new Promise<EraseConfirmRpcResult>(
        (resolve, reject) => {
          resolveReady = (value) => {
            if (readySettled) return;
            readySettled = true;
            resolve(value);
          };
          rejectReady = (reason) => {
            if (readySettled) return;
            readySettled = true;
            reject(reason);
          };
        },
      );

      const detachedErase = confirmErase({
        count: input.count,
        captureMutex: psCaptureMutex,
        onTaskCreated: (taskId) => {
          createdTaskId = taskId;
        },
        onCaptureComplete: () => {
          resolveReady({ taskId: createdTaskId });
        },
        onGenerationError: (msg) => {
          emitToast(`${t("error_erase_failed")}: ${msg}`, "error");
        },
        onPlacementError: (msg) => {
          emitToast(`${t("error_place_failed")}: ${msg}`, "error");
        },
      });

      void detachedErase
        .then(() => {
          resolveReady({ taskId: createdTaskId });
        })
        .catch((error) => {
          if (!readySettled) {
            rejectReady(error);
            return;
          }
          const msg = error instanceof Error ? error.message : String(error);
          console.error(
            "[Erase]",
            sanitizeLogValue({ taskId: createdTaskId, error }),
          );
          if (createdTaskId) {
            useTaskStore.getState().failTask(createdTaskId, msg);
          }
          emitToast(`${t("error_erase_failed")}: ${msg}`, "error");
        })
        .finally(() => {
          notifyCanvasStateChanged();
        });

      return await readyPromise;
    }
    case "erase.cancelDrawing": {
      await cancelErase();
      return null;
    }
    case "erase.confirmSelectionAdjust": {
      const input = (args ?? {}) as EraseConfirmSelectionRpcArgs;
      let createdTaskId: string | null = null;
      let readySettled = false;
      let resolveReady!: (value: EraseConfirmRpcResult) => void;
      let rejectReady!: (reason?: unknown) => void;
      const readyPromise = new Promise<EraseConfirmRpcResult>(
        (resolve, reject) => {
          resolveReady = (value) => {
            if (readySettled) return;
            readySettled = true;
            resolve(value);
          };
          rejectReady = (reason) => {
            if (readySettled) return;
            readySettled = true;
            reject(reason);
          };
        },
      );

      const detachedErase = confirmSelectionAdjustment({
        count: input.count,
        captureMutex: psCaptureMutex,
        onTaskCreated: (taskId) => {
          createdTaskId = taskId;
        },
        onCaptureComplete: () => {
          resolveReady({ taskId: createdTaskId });
        },
        onGenerationError: (msg) => {
          emitToast(`${t("error_erase_failed")}: ${msg}`, "error");
        },
        onPlacementError: (msg) => {
          emitToast(`${t("error_place_failed")}: ${msg}`, "error");
        },
      });

      void detachedErase
        .then(() => {
          resolveReady({ taskId: createdTaskId });
        })
        .catch((error) => {
          if (!readySettled) {
            rejectReady(error);
            return;
          }
          const msg = error instanceof Error ? error.message : String(error);
          console.error(
            "[Erase]",
            sanitizeLogValue({ taskId: createdTaskId, error }),
          );
          if (createdTaskId) {
            useTaskStore.getState().failTask(createdTaskId, msg);
          }
          emitToast(`${t("error_erase_failed")}: ${msg}`, "error");
        })
        .finally(() => {
          notifyCanvasStateChanged();
        });

      return await readyPromise;
    }
    case "erase.cancelSelectionAdjust": {
      await cancelSelectionAdjustment();
      return null;
    }

    case "outpaint.getState": {
      const docId =
        typeof args?.documentId === "number" ? args.documentId : undefined;
      return buildOutpaintStateResult(docId);
    }
    case "outpaint.plan": {
      const input = (args ?? {}) as OutpaintPlanRpcArgs;
      const canvas = await queryOutpaintCanvasContext(
        typeof input.documentId === "number" ? input.documentId : undefined,
      ).catch(() => null);
      const store = useOutpaintStore.getState();

      let origW =
        typeof input.origWidth === "number" &&
        Number.isFinite(input.origWidth) &&
        input.origWidth > 0
          ? Math.round(input.origWidth)
          : 0;
      let origH =
        typeof input.origHeight === "number" &&
        Number.isFinite(input.origHeight) &&
        input.origHeight > 0
          ? Math.round(input.origHeight)
          : 0;

      if (
        (origW <= 0 || origH <= 0) &&
        !input.presetId &&
        store.cropCommitted &&
        store.detectedExpansion?.source === "crop" &&
        store.detectedExpansion.originalRect &&
        (!canvas || store.cropSessionDocId === canvas.documentId)
      ) {
        origW = store.detectedExpansion.originalRect.width;
        origH = store.detectedExpansion.originalRect.height;
      } else if ((origW <= 0 || origH <= 0) && canvas) {
        origW = canvas.workingWidth;
        origH = canvas.workingHeight;
      }

      if (origW <= 0 || origH <= 0) {
        return null;
      }

      let expansion: OutpaintExpansion;
      if (input.presetId) {
        expansion = computeExpansionFromPreset(
          origW,
          origH,
          input.presetId as OutpaintPresetId,
          (input.anchor ?? "center") as OutpaintAnchor,
        );
      } else if (input.expansion) {
        const clean = (v: unknown) => {
          const n = Number(v);
          return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
        };
        expansion = {
          top: clean(input.expansion.top),
          right: clean(input.expansion.right),
          bottom: clean(input.expansion.bottom),
          left: clean(input.expansion.left),
        };
      } else if (store.detectedExpansion) {
        expansion = {
          top: store.detectedExpansion.top,
          right: store.detectedExpansion.right,
          bottom: store.detectedExpansion.bottom,
          left: store.detectedExpansion.left,
        };
      } else {
        expansion = { top: 0, right: 0, bottom: 0, left: 0 };
      }

      const modelId = String(input.modelId ?? "");
      const selectable = getOutpaintSelectableModels({ includeHidden: true }).find(
        (m) => m.id === modelId,
      );
      const spec = selectable
        ? resolveOutpaintModelSpec(selectable, input.controls)
        : undefined;
      const requestedMode: OutpaintMode = selectable?.isNativeOutpaint
        ? "whole"
        : (input.mode ?? "auto");

      const plan = planOutpaintExecution({
        origW,
        origH,
        expansion,
        mode: requestedMode,
        modelMaxEdge: spec?.maxEdge,
        modelMinRatio: spec?.minRatio,
        modelMaxRatio: spec?.maxRatio,
      });

      const language = useAppStore.getState().language;
      const nativeSizing =
        selectable?.isNativeOutpaint || isNativeOutpaintModelId(modelId)
          ? computeFalNativeOutpaintSizing(origW, origH, expansion)
          : null;
      const priceTargetWidth = nativeSizing
        ? nativeSizing.sentWidth +
          nativeSizing.expandLeft +
          nativeSizing.expandRight
        : plan.targetWidth;
      const priceTargetHeight = nativeSizing
        ? nativeSizing.sentHeight +
          nativeSizing.expandTop +
          nativeSizing.expandBottom
        : plan.targetHeight;

      const priceEstimate =
        getShowPriceEstimate() && modelId && plan.totalCalls > 0
          ? await estimateOutpaintPrice({
              modelId,
              targetWidth: priceTargetWidth,
              targetHeight: priceTargetHeight,
              totalCalls: plan.totalCalls,
              controls: input.controls,
              model: selectable?.editModel,
              language,
            })
          : null;

      const willScaleForNativeLimit = nativeSizing
        ? nativeSizing.scaledForLimit
        : undefined;

      const preview: OutpaintPlanPreview = {
        origWidth: origW,
        origHeight: origH,
        targetWidth: plan.targetWidth,
        targetHeight: plan.targetHeight,
        effectiveMode: plan.effectiveMode,
        totalCalls: plan.totalCalls,
        stageCount: plan.stages.length,
        estimatedUpscaleFactor: Number(plan.estimatedUpscaleFactor.toFixed(2)),
        priceEstimate,
        priceEstimateText: priceEstimate?.text ?? null,
        expansion,
        originalRectInTarget: plan.originalRectInTarget,
        reason: plan.reason,
        ...(willScaleForNativeLimit !== undefined
          ? { willScaleForNativeLimit }
          : {}),
      };
      return preview;
    }
    case "outpaint.startCrop": {
      const docId =
        typeof args?.documentId === "number" ? args.documentId : undefined;
      const handle = await startOutpaintCropSession(
        handleOutpaintCropCommitted,
        { documentId: docId },
      );
      useOutpaintStore.getState().startCropSession({
        documentId: handle.documentId,
        baseline: {
          width: handle.prevWidth,
          height: handle.prevHeight,
          resolution: handle.resolution,
          isArtboard: handle.isArtboard,
          artboardId: handle.activeArtboardId ?? undefined,
          artboardRect: handle.activeArtboardRect,
          historyCount: handle.historyCount,
          prevToolId: handle.prevToolId,
        },
      });
      scheduleSnapshotBroadcast();
      const latest = await buildOutpaintStateResult(handle.documentId).catch(
        () => null,
      );
      if (latest) {
        broadcast({ kind: "outpaint-state-changed", payload: latest });
      }
      const result: OutpaintStartCropResult = {
        documentId: handle.documentId,
        prevWidth: handle.prevWidth,
        prevHeight: handle.prevHeight,
        resolution: handle.resolution,
        isArtboard: handle.isArtboard,
        activeArtboardId: handle.activeArtboardId,
        activeArtboardRect: handle.activeArtboardRect,
      };
      return result;
    }
    case "outpaint.cancelCrop": {
      const store = useOutpaintStore.getState();
      const prevToolId = store.cropBaseline?.prevToolId ?? null;
      store.setBusy(true);
      try {
        const { revertedHistory } = await cancelOutpaintCropSession({
          revertCropHistory: Boolean(args?.revertCropHistory),
          prevToolId,
        });
        useOutpaintStore.getState().cancelCropSession();
        notifyCanvasStateChanged();
        scheduleSnapshotBroadcast();
        const latest = await buildOutpaintStateResult().catch(() => null);
        if (latest) {
          broadcast({ kind: "outpaint-state-changed", payload: latest });
        }
        const result: OutpaintCancelCropResult = { revertedHistory };
        return result;
      } finally {
        useOutpaintStore.getState().setBusy(false);
      }
    }
    case "outpaint.run": {
      const input = args as OutpaintRunRpcArgs;
      if (input?.modelId) {
        saveToolParams("outpaint", {
          ...getToolParams("outpaint"),
          modelId: input.modelId,
        });
        useOutpaintStore.getState().setModelId(input.modelId);
      }

      type OutpaintCreatedInfo =
        | string
        | {
            taskId: string;
            effectiveMode: "whole" | "strip";
            totalCalls: number;
          };
      type OutpaintRunCompatInput = Omit<
        Parameters<typeof runOutpaintGeneration>[0],
        "onTaskCreated"
      > & {
        captureMutex?: AsyncMutex;
        onTaskCreated?: (info: OutpaintCreatedInfo) => void;
      };

      useOutpaintStore.getState().setBusy(true);
      let createdTaskId: string | null = null;
      let readySettled = false;
      let resolveReady!: (value: OutpaintRunRpcResult) => void;
      const readyPromise = new Promise<OutpaintRunRpcResult>((resolve) => {
        resolveReady = (value) => {
          if (readySettled) return;
          readySettled = true;
          resolve(value);
        };
      });

      const outpaintInput: OutpaintRunCompatInput = {
        modelId: String(input?.modelId ?? ""),
        mode: input?.mode,
        expansion: input?.expansion ?? { top: 0, right: 0, bottom: 0, left: 0 },
        originalRect: input?.originalRect,
        alreadyExpandedByCrop: Boolean(input?.alreadyExpandedByCrop),
        prompt: input?.prompt,
        controls: input?.controls,
        documentId: input?.documentId,
        featherWidth: input?.featherWidth,
        language: useAppStore.getState().language === "en" ? "en" : "zh",
        captureMutex: psCaptureMutex,
        onTaskCreated: (info: OutpaintCreatedInfo) => {
          const normalized =
            typeof info === "string"
              ? {
                  taskId: info,
                  effectiveMode: "whole" as const,
                  totalCalls: 1,
                }
              : info;
          createdTaskId = normalized.taskId;
          useOutpaintStore.getState().setBusy(false);
          scheduleSnapshotBroadcast();
          resolveReady({
            taskId: normalized.taskId,
            status: "running",
            placedLayerIds: [],
            effectiveMode: normalized.effectiveMode,
            totalCalls: normalized.totalCalls,
          });
        },
      };

      const detachedOutpaint = runOutpaintGeneration(
        outpaintInput as Parameters<typeof runOutpaintGeneration>[0],
      );

      void detachedOutpaint
        .then((runRes) => {
          useOutpaintStore.getState().setBusy(false);
          resolveReady({
            taskId: runRes.taskId,
            status: runRes.status,
            placedLayerIds: runRes.placedLayerIds,
            effectiveMode: runRes.plan.effectiveMode,
            totalCalls: runRes.plan.totalCalls,
            ...(runRes.errorMessage
              ? { errorMessage: runRes.errorMessage }
              : {}),
          });
        })
        .catch((error) => {
          useOutpaintStore.getState().setBusy(false);
          if (isCancellationError(error, { taskId: createdTaskId })) {
            resolveReady({
              taskId: createdTaskId,
              status: "cancelled",
              placedLayerIds: [],
              effectiveMode: "whole",
              totalCalls: 0,
            });
            return;
          }
          const msg = error instanceof Error ? error.message : String(error);
          console.error(
            "[Outpaint]",
            sanitizeLogValue({
              modelId: input?.modelId,
              taskId: createdTaskId,
              error,
            }),
          );
          if (createdTaskId) {
            useTaskStore.getState().failTask(createdTaskId, msg);
          }
          emitToast(`${t("error_generate_failed")}: ${msg}`, "error");
          resolveReady({
            taskId: createdTaskId,
            status: "failed",
            placedLayerIds: [],
            effectiveMode: "whole",
            totalCalls: 0,
            errorMessage: msg,
          });
        })
        .finally(() => {
          useOutpaintStore.getState().setBusy(false);
          notifyCanvasStateChanged();
          scheduleSnapshotBroadcast();
        });

      return await readyPromise;
    }

    case "layerDecomp.getInit": {
      const models = getLayerDecompositionModels();
      const saved = getToolParams("layer-decomposition").modelId;
      const modelId =
        typeof saved === "string" && models.some((m) => m.id === saved)
          ? saved
          : (models[0]?.id ?? "");
      return { modelId, hasRetry: Boolean(lastLayerResult) };
    }
    case "layerDecomp.selectModel": {
      const modelId = String(args?.modelId ?? "");
      saveToolParams("layer-decomposition", {
        ...getToolParams("layer-decomposition"),
        modelId,
      });
      return null;
    }
    case "layerDecomp.run": {
      const input = args as LayerDecompRunArgs;
      if (input.retry) {
        const retryTarget = lastLayerResult;
        if (!retryTarget?.taskId) {
          const empty: LayerDecompRunRpcResult = {
            taskId: null,
            message: "",
            hasRetry: false,
          };
          return empty;
        }
        try {
          const placed = await placeToolTaskResult(retryTarget.taskId, {
            isCancelled: () => isTaskCancellationRequested(retryTarget.taskId),
          });
          lastLayerResult = null;
          const count =
            placed?.kind === "layer-decomposition"
              ? placed.count
              : retryTarget.stack.outputs.length;
          const res: LayerDecompRunRpcResult = {
            taskId: retryTarget.taskId,
            message: t("layer_decomposition_done", { count: String(count) }),
            hasRetry: false,
          };
          return res;
        } finally {
          notifyCanvasStateChanged();
        }
      }

      const model = getLayerDecompositionModels().find(
        (m) => m.id === input.modelId,
      );
      if (!model) {
        const empty: LayerDecompRunRpcResult = {
          taskId: null,
          message: "",
          hasRetry: Boolean(lastLayerResult),
        };
        return empty;
      }

      lastLayerResult = null;
      let createdTaskId: string | null = null;
      let activeStage: "capture" | "generate" | "import" = "capture";
      let readySettled = false;
      let resolveReady!: (value: LayerDecompRunRpcResult) => void;
      const readyPromise = new Promise<LayerDecompRunRpcResult>((resolve) => {
        resolveReady = (value) => {
          if (readySettled) return;
          readySettled = true;
          resolve(value);
        };
      });

      const detachedLayer = runToolTask({
        kind: "layer-decomposition",
        parameters: { size: input.size },
        modelId: model.id,
        providerId: model.providerId,
        prompt: input.prompt || t("tool_layer_decomposition"),
        captureMutex: psCaptureMutex,
        onTaskCreated: (taskId) => {
          createdTaskId = taskId;
        },
        onReadyToDetach: (taskId) => {
          createdTaskId = taskId;
          resolveReady({ taskId, hasRetry: false });
        },
        generate: (context) =>
          runLayerDecomposition({
            modelId: model.id,
            size: input.size,
            prompt: input.prompt,
            requestId: context.requestId,
            targetDocument: context.targetDocument,
            isCancelled: context.isCancelled,
            onPending: context.onPending,
            onStage: (stage) => {
              activeStage = stage;
            },
            onCaptured: (source) =>
              context.onCaptured({
                kind: "layer-decomposition",
                source,
              }),
          }),
        result: (out) => ({
          urls: out.stack.outputs.map((layer) => layer.url),
          metadata: { kind: "layer-decomposition", ...out },
        }),
      });

      void detachedLayer
        .then(async (output) => {
          lastLayerResult = output;
          resolveReady({ taskId: output.taskId, hasRetry: false });
          activeStage = "import";
          const placed = await placeToolTaskResult(output.taskId, {
            isCancelled: () => isTaskCancellationRequested(output.taskId),
          });
          lastLayerResult = null;
          const count =
            placed?.kind === "layer-decomposition"
              ? placed.count
              : output.stack.outputs.length;
          emitToast(
            t("layer_decomposition_done", { count: String(count) }),
            "success",
          );
        })
        .catch((error) => {
          const cancelled = isCancellationError(error, {
            taskId: createdTaskId,
          });
          if (!cancelled) {
            console.error(
              "[LayerDecomposition]",
              sanitizeLogValue({
                modelId: input.modelId,
                taskId: createdTaskId,
                stage: activeStage,
                error,
              }),
            );
            const errMsg =
              error instanceof Error
                ? `${t(`layer_decomposition_failed_${activeStage}`)} ${error.message}`
                : String(error);
            emitToast(errMsg, "error");
            resolveReady({
              taskId: createdTaskId,
              message: errMsg,
              hasRetry: Boolean(lastLayerResult),
            });
            return;
          }
          resolveReady({
            taskId: createdTaskId,
            message: t("layer_decomposition_cancelled"),
            hasRetry: Boolean(lastLayerResult),
          });
        })
        .finally(() => {
          notifyCanvasStateChanged();
        });

      return await readyPromise;
    }

    case "diagnostics.copyLog": {
      const safeRead = (fn: () => unknown): string => {
        try {
          const val = fn();
          return val != null && String(val).trim() ? String(val).trim() : "unknown";
        } catch {
          return "unknown";
        }
      };
      const psVersion = safeRead(() => uxp?.host?.version);
      const uxpVersion = safeRead(() => uxp?.versions?.uxp);
      const platform = safeRead(() =>
        typeof os?.platform === "function" ? os.platform() : undefined,
      );
      const arch = safeRead(() =>
        typeof os?.arch === "function" ? os.arch() : undefined,
      );
      const activeDoc = app?.activeDocument ?? null;
      let docSummary: DiagnosticDocumentSummary = { open: false };
      if (activeDoc) {
        const abCtx = await queryArtboardContext(activeDoc.id).catch(() => null);
        docSummary = {
          open: true,
          width:
            typeof activeDoc.width === "number" ? activeDoc.width : undefined,
          height:
            typeof activeDoc.height === "number" ? activeDoc.height : undefined,
          mode:
            (activeDoc as any).mode != null
              ? String((activeDoc as any).mode)
              : undefined,
          bitsPerChannel:
            (activeDoc as any).bitsPerChannel != null
              ? String((activeDoc as any).bitsPerChannel)
              : undefined,
          isArtboard: Boolean(abCtx?.isArtboardDocument),
          artboardCount: abCtx?.artboards?.length ?? 0,
        };
      }
      const maskMode = getMaskMode();
      let comfySnapshot = getLastComfyTelemetrySnapshot();
      if (comfySnapshot.enabled && !comfySnapshot.telemetry) {
        let probeTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            fetchComfyUiTelemetry(undefined, { timeoutMs: 1_200 }).catch(
              () => null,
            ),
            new Promise<null>((resolve) => {
              probeTimer = setTimeout(() => resolve(null), 1_200);
            }),
          ]);
          comfySnapshot = getLastComfyTelemetrySnapshot();
        } catch {
          // Best-effort short probe; never block or fail diagnostic log copy.
        } finally {
          if (probeTimer !== undefined) clearTimeout(probeTimer);
        }
      }
      const count = getDiagnosticCount();
      const report = formatDiagnosticReport({
        pluginVersion: PLUGIN_VERSION,
        psVersion,
        uxpVersion,
        platform,
        arch,
        settings: {
          autoAlignment: getAutoAlignmentEnabled(),
          colorCorrection: getColorCorrectionEnabled(),
          editMaskMode: maskMode,
          adjustRatio: isAdjustRatioEnabled(),
        },
        document: docSummary,
        comfyui: comfySnapshot,
      });
      await copyText(report);
      return { count };
    }

    default:
      throw new Error(`Unknown host RPC method: ${method}`);
  }
}

function pushInitialStateTo(webview: UxpWebViewElement): void {
  sendTo(webview, { kind: "theme", payload: readHostThemePayload() });
  void buildHostSnapshot()
    .then((snapshot) => sendTo(webview, { kind: "snapshot", payload: snapshot }))
    .catch((error) =>
      console.warn("[WebViewBridge] initial snapshot failed:", error),
    );
}

function extractLoadErrorReason(event: unknown): string | undefined {
  if (typeof event === "string") {
    const trimmed = event.trim();
    return trimmed || undefined;
  }
  if (!event || typeof event !== "object") return undefined;
  const record = event as Record<string, unknown>;
  for (const key of ["message", "error", "reason", "description"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  if (typeof record.code === "number" || typeof record.code === "string") {
    return `code ${record.code}`;
  }
  return undefined;
}

function dispatchWebViewMessage(
  fallbackPanelId: PanelId | null,
  rawMsg: unknown,
): void {
  const msg = rawMsg as WebViewToHostMessage | undefined;
  if (!msg || typeof msg !== "object" || !("kind" in msg)) return;

  const targetPanelId =
    "panelId" in msg && msg.panelId ? msg.panelId : fallbackPanelId;
  const webview = targetPanelId ? connectedWebViews.get(targetPanelId) : null;
  if (!webview) return;

  if (msg.kind === "ready") {
    if (targetPanelId) {
      readyWebViews.add(targetPanelId);
    }
    const entry = targetPanelId ? webViewCallbacks.get(targetPanelId) : null;
    if (entry && entry.webview === webview) {
      entry.callbacks.onReady?.();
    }
    pushInitialStateTo(webview);
    return;
  }

  if (msg.kind === "host-decode-image-res") {
    const pending = pendingImageDecodes.get(msg.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingImageDecodes.delete(msg.id);
    if (
      !msg.ok ||
      typeof msg.width !== "number" ||
      typeof msg.height !== "number" ||
      msg.width <= 0 ||
      msg.height <= 0 ||
      typeof msg.rgbaBase64 !== "string"
    ) {
      pending.resolve(null);
      return;
    }
    try {
      const expectedBytes = msg.width * msg.height * 4;
      if (expectedBytes > MAX_WEBVIEW_IMAGE_DECODE_OUTPUT_BYTES) {
        pending.resolve(null);
        return;
      }
      const rgba = base64ToUint8Array(msg.rgbaBase64, expectedBytes);
      if (rgba.byteLength !== expectedBytes) {
        pending.resolve(null);
        return;
      }
      const sourceWidth =
        typeof msg.sourceWidth === "number" && msg.sourceWidth > 0
          ? msg.sourceWidth
          : msg.width;
      const sourceHeight =
        typeof msg.sourceHeight === "number" && msg.sourceHeight > 0
          ? msg.sourceHeight
          : msg.height;
      pending.resolve({
        width: msg.width,
        height: msg.height,
        rgba,
        sourceWidth,
        sourceHeight,
      });
    } catch {
      pending.resolve(null);
    }
    return;
  }

  if (msg.kind === "rpc-req") {
    if (handledRpcIds.has(msg.id)) return;
    handledRpcIds.add(msg.id);
    if (handledRpcIds.size > 500) {
      const oldest = handledRpcIds.values().next().value;
      if (oldest) handledRpcIds.delete(oldest);
    }
    void handleRpc(msg.method, msg.args)
      .then((result) => {
        sendTo(webview, { kind: "rpc-res", id: msg.id, ok: true, result });
      })
      .catch((error) => {
        sendTo(webview, {
          kind: "rpc-res",
          id: msg.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
}

function ensureWindowMessageListener(): void {
  if (typeof window === "undefined" || boundWindow === window) return;
  boundWindow = window;
  window.addEventListener("message", (event: any) => {
    // Ignore zombie messages emitted by an already detached/replaced WebView.
    if (
      event?.source != null &&
      typeof event.source === "object" &&
      detachedWebViewSources.has(event.source)
    ) {
      return;
    }
    // Allow messages directly from a registered local WebView handle; otherwise reject
    // explicit remote HTTP(S) origins while keeping UXP's varied local origins
    // (empty, "null", plugin:, uxp:, file:, or plugin-id virtual hosts) compatible across OSes.
    const isRegisteredSource =
      event?.source != null &&
      Array.from(connectedWebViews.values()).some(
        (wv) => wv === event.source || (wv as any)?.contentWindow === event.source,
      );
    if (!isRegisteredSource) {
      const origin =
        typeof event?.origin === "string" ? event.origin.trim().toLowerCase() : "";
      if (origin.startsWith("http://") || origin.startsWith("https://")) {
        return;
      }
    }
    dispatchWebViewMessage(null, event?.message ?? event?.data);
  });
}

/**
 * Attach a UXP `<webview>` element to the typed host bridge.
 * Listens on BOTH the `<webview>` element and `window` so messages from
 * `window.uxpHost.postMessage` are received across all UXP runtime versions.
 */
export function attachWebViewHost(
  panelId: PanelId,
  webview: UxpWebViewElement,
  callbacks?: WebViewHostCallbacks,
): () => void {
  ensureStoreSubscriptions();
  ensureWindowMessageListener();
  setArtboardPsdWarningListener(() => {
    emitToast(t("toast_artboard_psd_limit_warn"), "info", "ai-gen-panel");
  });
  detachedWebViewSources.delete(webview);
  const initialContentWin = (webview as any)?.contentWindow;
  if (initialContentWin && typeof initialContentWin === "object") {
    detachedWebViewSources.delete(initialContentWin);
  }
  if (connectedWebViews.get(panelId) && connectedWebViews.get(panelId) !== webview) {
    readyWebViews.delete(panelId);
    cancelPendingImageDecodesForPanel(panelId);
  }
  connectedWebViews.set(panelId, webview);
  if (callbacks) {
    webViewCallbacks.set(panelId, { webview, callbacks });
  } else {
    webViewCallbacks.delete(panelId);
  }

  let detached = false;

  const onLoadStop = () => {
    if (detached || connectedWebViews.get(panelId) !== webview) return;
    console.log(`[WebViewBridge] loadstop: ${panelId}`);
    pushInitialStateTo(webview);
  };
  const onLoadError = (event: any) => {
    if (detached || connectedWebViews.get(panelId) !== webview) return;
    console.error(`[WebViewBridge] loaderror (${panelId}):`, event);
    callbacks?.onLoadError?.(extractLoadErrorReason(event));
  };
  const handleMessage = (event: any) => {
    if (detached || connectedWebViews.get(panelId) !== webview) return;
    dispatchWebViewMessage(panelId, event?.message ?? event?.data);
  };

  webview.addEventListener("message", handleMessage);
  webview.addEventListener("loadstop", onLoadStop);
  webview.addEventListener("loaderror", onLoadError);

  // Also attempt an initial push in case the static <webview> finished loading
  // before the host script attached.
  const initialPushTimer = setTimeout(() => {
    if (detached || connectedWebViews.get(panelId) !== webview) return;
    pushInitialStateTo(webview);
  }, 150);

  return () => {
    if (detached) return;
    detached = true;
    clearTimeout(initialPushTimer);
    webview.removeEventListener("message", handleMessage);
    webview.removeEventListener("loadstop", onLoadStop);
    webview.removeEventListener("loaderror", onLoadError);
    detachedWebViewSources.add(webview);
    const contentWin = (webview as any)?.contentWindow;
    if (contentWin && typeof contentWin === "object") {
      detachedWebViewSources.add(contentWin);
    }
    if (connectedWebViews.get(panelId) === webview) {
      connectedWebViews.delete(panelId);
      readyWebViews.delete(panelId);
      cancelPendingImageDecodesForPanel(panelId);
    }
    if (webViewCallbacks.get(panelId)?.webview === webview) {
      webViewCallbacks.delete(panelId);
    }
  };
}
