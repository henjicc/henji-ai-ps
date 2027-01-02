import type { CancelCheck, GenerateOptions, Model } from "../types";
import type {
  ComfyOutputArtifact,
  ComfyToolTaskResult,
  CropStitchPlan,
  HenjiWorkflowPackage,
  TaskLiveState,
} from "../types/comfyui";
import type { GenerationCheckpoint } from "../types/generation-checkpoint";
import {
  AsyncMutex,
  normalizeProviderConcurrencyKey,
  providerConcurrencyScheduler,
  type ProviderConcurrencyScheduler,
  type TaskConcurrencySnapshot,
} from "../scheduler/provider-concurrency";
import type { ToolTaskResult } from "../types/tool-task-result";
import type { EraseRevealMask } from "../../tools/erase/geometry";
import * as selectionQueries from "../../photoshop/queries/selection";
import {
  getSelectionBounds,
  getSelectionCapture,
  getDocumentSize,
  type SelectionBounds,
  type SelectionMask,
  type SelectionSnapshot,
} from "../../photoshop/queries/selection";
import { captureFullCanvasReference } from "../../photoshop/queries/full-canvas-reference";
import {
  resolveActiveScopeBounds,
  resolveScopeBoundsForSelection,
} from "../../photoshop/queries/artboards";
import {
  computeAspectRatioDimensions,
  EDIT_RATIO_SAME,
  type OutputDestination,
  NO_DOCUMENT_BASE_SIZE,
  NO_DOCUMENT_ID,
  parseAspectRatioValue,
} from "../types/artboard";
import {
  appendFullCanvasContextPrompt,
  isPartialSelectionBounds,
} from "../media/full-canvas-reference";
import { isStrictPartialSelection } from "../mask-mode";
import { getManifestEntryById } from "../../infrastructure/ai-sdk/model-manifest";
import {
  captureComfyCanvasAndMask,
  captureComfyLayer,
  computeComfyModelSize,
} from "../../photoshop/queries/comfy-capture";
import { setSelection } from "../../photoshop/commands/selection";
import { adaptSizeForApi } from "../../shared/utils";
import {
  findClosestRatio,
  expandToRatio,
  calculateAutoSizeDimensions,
} from "../../shared/utils/size";
import { isProviderEnabled } from "../../infrastructure/storage";
import { AiRuntimeError } from "@henjicc/ai-sdk/runtime";
import { t } from "../../i18n";
import { captureActiveRegistrationReference } from "../../photoshop/queries/registration";
import {
  resolveRegistrationQuality,
  type RegistrationFrame,
  type RegistrationQuality,
} from "../registration";
import {
  getEffectiveModelSettings,
  validateReferenceImageCount,
} from "../models/model-channel";
import {
  getDefaultSdkGenerationBridge,
  getSdkGenerationBinding,
  type SdkGenerationBridge,
} from "../../infrastructure/ai-sdk";
import {
  COMFY_LAYER_CONTROL_PREFIX,
  ComfyClientError,
  extractComfyWorkflowId,
  formatPreflightBlockMessage,
  getCachedComfyCapabilities,
  getComfyConnectionConfig,
  getComfyWorkflowModelOverrides,
  getDefaultComfyUiGenerationBridge,
  isComfyModelId,
  resolveComfyPreCaptureContext,
  resolveComfyWorkflowPackage,
  resolveEffectiveComfySizeConstraint,
  type ComfyUiGenerationBridge,
  type ComfyUploadMedia,
} from "../../infrastructure/comfyui";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import {
  executeExtensionImageGeneration,
  isExtensionModelId,
  isExtensionProviderEnabled,
} from "../../infrastructure/extensions/runtime";
import {
  buildRunningHubSubmitPlan,
  getDefaultRunningHubGenerationBridge,
  isRunningHubModelId,
  resolveRunningHubEntryByModelId,
  RunningHubError,
  type RunningHubGenerationBridge,
  type RunningHubSite,
} from "../../infrastructure/runninghub";
import * as storage from "../../infrastructure/storage";
import {
  collectModelOptions,
  type GenControls,
} from "../models/model-ui-controls";
export { collectModelOptions, type GenControls };

export const MIN_BATCH_COUNT = 1;
export const MAX_BATCH_COUNT = 6;

/**
 * Global FIFO mutex serializing short Photoshop capture critical sections
 * (selection bounds, pixel capture, stencil/mask reads) across concurrent tasks
 * so rapid submissions never contend for `executeAsModal`.
 */
export const psCaptureMutex = new AsyncMutex();

export function clampBatchCount(count?: number): number {
  if (typeof count !== "number" || !Number.isFinite(count)) {
    return MIN_BATCH_COUNT;
  }
  return Math.max(
    MIN_BATCH_COUNT,
    Math.min(MAX_BATCH_COUNT, Math.round(count)),
  );
}

const COMFY_MULTI_SEMANTIC_ROLES = new Set([
  "layer_stack",
  "ps_mask",
  "ps_selection",
]);

/**
 * Only single-visual-output ComfyUI workflows support unified 1..6 batch fan-out.
 * Workflows declaring `layer_stack`, `ps_mask`, or `ps_selection` stay single-run.
 */
export function isComfyWorkflowBatchCountSupported(
  pkg: Pick<HenjiWorkflowPackage, "binding"> | undefined,
): boolean {
  if (!pkg) return false;
  const outputs = pkg.binding?.outputs;
  if (!Array.isArray(outputs) || outputs.length === 0) return true;
  return !outputs.some((item) => COMFY_MULTI_SEMANTIC_ROLES.has(item.role));
}

export interface SubtaskResultInfo {
  slotIndex: number;
  urls: string[];
  comfyOutputs?: ComfyOutputArtifact[];
  comfyPromptId?: string;
}

export interface SubtaskErrorInfo {
  slotIndex: number;
  error: unknown;
}

export interface RunGenerationInput {
  onPrepared?: (
    bounds: SelectionBounds,
    reference: RegistrationFrame | null,
    eraseMask?: EraseRevealMask | null,
  ) => void;
  onSelectionSnapshot?: (snapshot: SelectionSnapshot) => void;
  onPending?: (checkpoint: GenerationCheckpoint) => Promise<void>;
  onToolResult?: (result: ToolTaskResult) => void;
  /** Invoked once PS capture has finished and immutable input snapshots are frozen. */
  onCaptureComplete?: () => void;
  /** Invoked incrementally as each fan-out subtask yields results. */
  onSubtaskResult?: (info: SubtaskResultInfo) => void;
  /** Invoked when a fan-out subtask fails (non-cancellation). */
  onSubtaskError?: (info: SubtaskErrorInfo) => void;
  /** Invoked with live progress patches; the caller owns where they are stored. */
  onLiveState?: (patch: Partial<TaskLiveState>) => void;
  /** Number of independent generation calls to fan out (1..6, default 1). */
  count?: number;
  /** Shared mutex protecting PS capture; defaults to module-level `psCaptureMutex`. */
  captureMutex?: AsyncMutex;
  /** Optional concurrency scheduler override; defaults to `providerConcurrencyScheduler`. */
  concurrencyScheduler?: ProviderConcurrencyScheduler;
  model: Model;
  prompt: string;
  referenceImages?: string[];
  controls?: GenControls;
  isCancelled?: CancelCheck;
  /** Edit captures the selection as input image; Generate does not. */
  isEditMode: boolean;
  /** Whether to coerce the selection to the nearest ratio before capture. */
  snapRatio: boolean;
  /** Mask feather radius (used by ComfyUI Crop & Stitch capture plan). */
  feather?: number;
  /** When true in Edit mode with a partial selection, attach red-box full canvas as last reference image. */
  includeFullCanvasRef?: boolean;
  registrationQuality?: RegistrationQuality;
  /** Stable task identity used by the SDK for deduplication and cancellation. */
  requestId?: string;
  /** Document captured when the task starts; generation must not follow a later tab switch. */
  targetDocumentId?: number;
  /** Optional document size snapshot captured at task start to detect mid-flight resizes. */
  targetDocumentSize?: { width: number; height: number };
  /** Target placement destination ("current" canvas/artboard vs "new-artboard"). */
  outputDestination?: OutputDestination;
  /** Explicit output aspect ratio (e.g. "16:9") when targeting a new artboard or cross-ratio edit. */
  outputAspectRatio?: string;
  /** Test/host lifecycle seam; production uses the module-level SDK bridge. */
  sdkGenerationBridge?: SdkGenerationBridge;
  /** Test/host lifecycle seam; production uses the module-level ComfyUI bridge. */
  comfyUiGenerationBridge?: ComfyUiGenerationBridge;
  /** Test/host lifecycle seam; production uses the module-level RunningHub bridge. */
  runningHubGenerationBridge?: RunningHubGenerationBridge;
}

export interface GenerationResult {
  resultUrls: string[];
  bounds: SelectionBounds;
  prompt: string;
  registrationReference: RegistrationFrame | null;
  comfyToolResult?: ComfyToolTaskResult;
  revealMask?: EraseRevealMask | null;
  selectionSnapshot?: SelectionSnapshot;
}

function throwIfCancelled(isCancelled?: CancelCheck): void {
  if (isCancelled?.()) {
    throw new Error("Cancelled");
  }
}

function isCancelledError(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.message === "Cancelled" || error.message === "cancelled") {
      return true;
    }
  }
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (code === "cancelled") return true;
  }
  return false;
}

function emitSelectionSnapshot(
  input: RunGenerationInput,
  snapshot: SelectionSnapshot,
): void {
  if (input.onSelectionSnapshot) {
    input.onSelectionSnapshot(snapshot);
    return;
  }
  const attached = (
    input.onPrepared as
      | (RunGenerationInput["onPrepared"] & {
          onSelectionSnapshot?: (s: SelectionSnapshot) => void;
        })
      | undefined
  )?.onSelectionSnapshot;
  attached?.(snapshot);
}

async function tryCaptureSelectionMaskSnapshot(
  bounds: SelectionBounds,
  documentId?: number,
  expectedSize?: { width: number; height: number },
): Promise<SelectionMask | null> {
  let fn: typeof selectionQueries.captureSelectionMaskSnapshot | undefined;
  try {
    fn = selectionQueries.captureSelectionMaskSnapshot;
  } catch {
    return null;
  }
  if (typeof fn !== "function") return null;
  return fn(bounds, documentId, expectedSize).catch(() => null);
}

function trySelectionMaskFromGrayscaleMask(
  source: Parameters<typeof selectionQueries.selectionMaskFromGrayscaleMask>[0],
  requestedBounds?: SelectionBounds,
): SelectionMask | null {
  let fn: typeof selectionQueries.selectionMaskFromGrayscaleMask | undefined;
  try {
    fn = selectionQueries.selectionMaskFromGrayscaleMask;
  } catch {
    return null;
  }
  return typeof fn === "function" ? fn(source, requestedBounds) : null;
}

/**
 * Shared effective ratio resolver used by both Generate UI and pre-submit
 * validation so ratio options stay aligned with mode, channel, resolution,
 * model-specific controls, and image inputs.
 */
export async function resolveEffectiveRatios(
  model: Model,
  controls: GenControls,
  isEditMode: boolean,
  hasImageInputs: boolean,
): Promise<string[] | undefined> {
  const settings = getEffectiveModelSettings(
    model,
    controls.channel,
    isEditMode,
    hasImageInputs,
  );
  if (!model.resolveSupportedRatios) {
    return settings.supportedRatios;
  }
  return model.resolveSupportedRatios({
    prompt: "ratio-preflight",
    width: 1024,
    height: 1024,
    isEditMode,
    selectionImage: isEditMode ? "https://preflight.local/selection.png" : null,
    referenceImages:
      !isEditMode && hasImageInputs ? ["https://preflight.local/ref.png"] : [],
    ...collectModelOptions(model, controls, isEditMode, hasImageInputs),
  });
}

function resolveExplicitOutputRatio(ratio?: string): string | null {
  const trimmed = ratio?.trim();
  if (!trimmed || trimmed === EDIT_RATIO_SAME || trimmed === "follow") {
    return null;
  }
  return trimmed;
}

function isPartialSelectionInScope(
  bounds: SelectionBounds,
  scope: { left?: number; top?: number; width: number; height: number } | null | undefined,
): boolean {
  if (!scope) return false;
  const offsetX = scope.left ?? 0;
  const offsetY = scope.top ?? 0;
  return isPartialSelectionBounds(
    {
      left: bounds.left - offsetX,
      top: bounds.top - offsetY,
      right: bounds.right - offsetX,
      bottom: bounds.bottom - offsetY,
      width: bounds.width,
      height: bounds.height,
    },
    { width: scope.width, height: scope.height },
  );
}

const NO_DOCUMENT_BOUNDS: SelectionBounds = {
  left: 0,
  top: 0,
  right: NO_DOCUMENT_BASE_SIZE.width,
  bottom: NO_DOCUMENT_BASE_SIZE.height,
  ...NO_DOCUMENT_BASE_SIZE,
};

/**
 * Shared generation orchestration for Edit and Generate (no DOM / React).
 * selection → 8px round → optional ratio coercion → (Edit) capture → size
 * adapt → payload → generate. Returns result URLs + bounds for placement.
 */
export async function runGeneration(
  input: RunGenerationInput,
): Promise<GenerationResult> {
  const { model, isCancelled, isEditMode, snapRatio } = input;
  const isDetachedTarget =
    input.outputDestination === "new-artboard" ||
    input.outputDestination === "new-document";
  const hasNoDocument = input.targetDocumentId === NO_DOCUMENT_ID;
  if (hasNoDocument && isEditMode) throw new Error(t("error_no_doc"));
  const explicitOutputRatio = resolveExplicitOutputRatio(
    input.outputAspectRatio,
  );
  const controls = input.controls || {};
  const refImages = input.referenceImages || [];
  const hasImageInputs = isEditMode || refImages.length > 0;
  const settings = getEffectiveModelSettings(
    model,
    controls.channel,
    isEditMode,
    hasImageInputs,
  );
  const caps = settings.capabilities;
  const providerKey = model.providerId || model.provider;

  if (!isProviderEnabled(providerKey) && !isExtensionProviderEnabled(providerKey)) {
    throw new Error(t("error_provider_disabled") + ` (${model.provider})`);
  }

  const prompt = input.prompt;
  if (!prompt.trim() && caps.promptOptional !== true) {
    throw new Error(t("error_no_prompt"));
  }

  const refValidation = validateReferenceImageCount(
    model,
    refImages.length,
    isEditMode,
    controls.channel,
  );
  if (!refValidation.valid) {
    throw new Error(
      t("error_too_many_ref_images", {
        count: refValidation.count,
        max: refValidation.maxAllowed,
      }),
    );
  }

  if (model.providerId === "comfyui" || isComfyModelId(model.id)) {
    return runComfyUiGeneration(input, prompt, refImages, controls, providerKey);
  }

  if (model.providerId === "runninghub" || isRunningHubModelId(model.id)) {
    return runRunningHubGeneration(input, prompt, refImages, controls, providerKey);
  }

  const isExtensionModel = isExtensionModelId(model.id);
  const sdkBridge = isExtensionModel
    ? null
    : (input.sdkGenerationBridge ?? getDefaultSdkGenerationBridge());
  if (!isExtensionModel) {
    if (!getSdkGenerationBinding(model.id) || !sdkBridge!.supports(model.id)) {
      throw new AiRuntimeError(
        "sdk_binding_missing",
        `Registered Photoshop model has no SDK binding: ${model.id}`,
      );
    }
    throwIfCancelled(isCancelled);
    await sdkBridge!.assertCanSubmit?.(model.id);
  }
  throwIfCancelled(isCancelled);

  const preflightRatios = await model.resolveSupportedRatios?.({
    prompt,
    width: 1,
    height: 1,
    isEditMode,
    selectionImage: isEditMode ? "https://preflight.local/selection.png" : null,
    referenceImages: refImages,
    ...collectModelOptions(
      model,
      controls,
      isEditMode,
      isEditMode || refImages.length > 0,
    ),
  });
  throwIfCancelled(isCancelled);

  const targetDocumentId = input.targetDocumentId;
  const targetDocumentSize = input.targetDocumentSize;
  const captureLock = input.captureMutex ?? psCaptureMutex;
  const captured = await captureLock.runExclusive(async () => {
    throwIfCancelled(isCancelled);
    if (hasNoDocument) {
      return {
        bounds: { ...NO_DOCUMENT_BOUNDS },
        hasUserSelection: false,
        activeArtboardBounds: null,
        selectionSnapshot: {
          hadUserSelection: false,
          isPartialSelection: false,
          originalSelectionBounds: null,
          selectionMask: null,
        } satisfies SelectionSnapshot,
        width: NO_DOCUMENT_BOUNDS.width,
        height: NO_DOCUMENT_BOUNDS.height,
        resolvedAspectRatio: preflightRatios
          ? findClosestRatio(
              NO_DOCUMENT_BOUNDS.width,
              NO_DOCUMENT_BOUNDS.height,
              preflightRatios,
            )?.ratioStr
          : undefined,
        selectionImage: null,
        registrationReference: null,
        effectivePrompt: prompt,
        effectiveRefImages: refImages,
      };
    }
    const readBounds = () =>
      targetDocumentSize
        ? getSelectionBounds(targetDocumentId, targetDocumentSize)
        : getSelectionBounds(targetDocumentId);
    let bounds = await readBounds();
    throwIfCancelled(isCancelled);
    const hasUserSelection = bounds !== null;
    // Capture the original user selection mask/bounds BEFORE snapRatio modifies the selection.
    const originalSelectionBounds =
      hasUserSelection && bounds ? { ...bounds } : null;
    const selectionMask: SelectionMask | null =
      isEditMode && hasUserSelection && bounds
        ? await tryCaptureSelectionMaskSnapshot(
            bounds,
            targetDocumentId,
            targetDocumentSize,
          )
        : null;
    throwIfCancelled(isCancelled);
    const scopeInfo = await (
      hasUserSelection
        ? resolveScopeBoundsForSelection(targetDocumentId, bounds)
        : resolveActiveScopeBounds(targetDocumentId)
    ).catch(() => null);
    throwIfCancelled(isCancelled);
    const activeArtboardBounds =
      scopeInfo?.isArtboardDocument && scopeInfo.activeArtboard
        ? scopeInfo.bounds
        : null;
    let docSizeForScope: { width: number; height: number } | null = null;
    if (!bounds) {
      const docSize = getDocumentSize(targetDocumentId);
      if (!docSize) {
        throw new Error(
          targetDocumentId ? "Target document is not open" : t("error_no_doc"),
        );
      }
      if (
        targetDocumentSize &&
        (docSize.width !== targetDocumentSize.width ||
          docSize.height !== targetDocumentSize.height)
      ) {
        throw new Error("Target document dimensions changed");
      }
      docSizeForScope = docSize;
      bounds = activeArtboardBounds ?? {
        left: 0,
        top: 0,
        right: docSize.width,
        bottom: docSize.height,
        width: docSize.width,
        height: docSize.height,
      };
    } else if (!activeArtboardBounds) {
      docSizeForScope =
        getDocumentSize(targetDocumentId) ?? targetDocumentSize ?? null;
    }
    const containerBounds = activeArtboardBounds
      ? activeArtboardBounds
      : docSizeForScope
        ? {
            left: 0,
            top: 0,
            right: docSizeForScope.width,
            bottom: docSizeForScope.height,
          }
        : null;
    const isPartialSelection = isStrictPartialSelection(
      hasUserSelection,
      originalSelectionBounds,
      containerBounds,
    );
    const selectionSnapshot: SelectionSnapshot = {
      hadUserSelection: hasUserSelection,
      isPartialSelection,
      originalSelectionBounds,
      selectionMask,
    };

    const rawWidth = Math.max(1, bounds.width);
    const rawHeight = Math.max(1, bounds.height);
    let width = Math.max(8, Math.round(bounds.width / 8) * 8);
    let height = Math.max(8, Math.round(bounds.height / 8) * 8);
    let resolvedAspectRatio = preflightRatios
      ? findClosestRatio(rawWidth, rawHeight, preflightRatios)?.ratioStr
      : undefined;

    let selectionImage: string | null = null;
    let registrationReference: RegistrationFrame | null = null;

    if (snapRatio && !isDetachedTarget && !explicitOutputRatio) {
      // Edit gates model-specific ratios behind `useModelRatios`; Generate (text-to-image)
      // always prefers the model's own ratio list when present (matches original generate_tab.js).
      const useSupportedRatios = isEditMode
        ? caps.useModelRatios === true
        : true;
      const ratioList =
        preflightRatios ||
        (useSupportedRatios &&
        Array.isArray(settings.supportedRatios) &&
        settings.supportedRatios.length > 0
          ? settings.supportedRatios
          : null);
      const closest = findClosestRatio(rawWidth, rawHeight, ratioList);
      if (closest) {
        if (preflightRatios) {
          resolvedAspectRatio = closest.ratioStr;
        }
        const expanded = expandToRatio(width, height, closest.ratio);
        const centerX = bounds.left + bounds.width / 2;
        const centerY = bounds.top + bounds.height / 2;
        let newLeft = Math.round(centerX - expanded.width / 2);
        let newTop = Math.round(centerY - expanded.height / 2);

        const docSize = getDocumentSize(targetDocumentId);
        if (!docSize) {
          throw new Error(
            targetDocumentId ? "Target document is not open" : t("error_no_doc"),
          );
        }
        if (
          targetDocumentSize &&
          (docSize.width !== targetDocumentSize.width ||
            docSize.height !== targetDocumentSize.height)
        ) {
          throw new Error("Target document dimensions changed");
        }
        const clampMinX = activeArtboardBounds ? activeArtboardBounds.left : 0;
        const clampMinY = activeArtboardBounds ? activeArtboardBounds.top : 0;
        const clampMaxX = activeArtboardBounds
          ? activeArtboardBounds.right
          : docSize.width;
        const clampMaxY = activeArtboardBounds
          ? activeArtboardBounds.bottom
          : docSize.height;
        const clampW = Math.max(1, clampMaxX - clampMinX);
        const clampH = Math.max(1, clampMaxY - clampMinY);

        if (expanded.width <= clampW) {
          if (newLeft < clampMinX) newLeft = clampMinX;
          else if (newLeft + expanded.width > clampMaxX)
            newLeft = clampMaxX - expanded.width;
        }
        if (expanded.height <= clampH) {
          if (newTop < clampMinY) newTop = clampMinY;
          else if (newTop + expanded.height > clampMaxY)
            newTop = clampMaxY - expanded.height;
        }

        if (hasUserSelection) {
          throwIfCancelled(isCancelled);
          if (targetDocumentSize) {
            await setSelection(
              newTop,
              newLeft,
              newTop + expanded.height,
              newLeft + expanded.width,
              targetDocumentId,
              targetDocumentSize,
            );
          } else {
            await setSelection(
              newTop,
              newLeft,
              newTop + expanded.height,
              newLeft + expanded.width,
              targetDocumentId,
            );
          }
          throwIfCancelled(isCancelled);
          const reread = await readBounds();
          throwIfCancelled(isCancelled);
          if (!reread) {
            throw new Error(t("error_capture_selection_failed"));
          }
          bounds = reread;
        } else {
          const clampedLeft = Math.max(clampMinX, newLeft);
          const clampedTop = Math.max(clampMinY, newTop);
          const clampedRight = Math.min(clampMaxX, newLeft + expanded.width);
          const clampedBottom = Math.min(clampMaxY, newTop + expanded.height);
          if (clampedRight <= clampedLeft || clampedBottom <= clampedTop) {
            throw new Error(t("error_capture_selection_failed"));
          }
          bounds = {
            left: clampedLeft,
            top: clampedTop,
            right: clampedRight,
            bottom: clampedBottom,
            width: clampedRight - clampedLeft,
            height: clampedBottom - clampedTop,
          };
        }
        width = Math.round(bounds.width);
        height = Math.round(bounds.height);
      }
    }

    if (isEditMode) {
      throwIfCancelled(isCancelled);
      const registrationProfile = resolveRegistrationQuality(
        input.registrationQuality,
      );
      try {
        const capture = await getSelectionCapture(
          model.maxInputImageDimension,
          registrationProfile.frameMaxEdge,
          targetDocumentId,
          targetDocumentSize,
          bounds,
        );
        selectionImage = capture.base64;
        registrationReference = isDetachedTarget
          ? null
          : capture.registrationReference;
        if (!selectionImage) {
          throw new Error(t("error_capture_selection_failed"));
        }
      } catch (selErr) {
        throwIfCancelled(isCancelled);
        console.error("Selection capture failed:", selErr);
        throw new Error(t("error_capture_selection_failed"));
      }
      throwIfCancelled(isCancelled);
      if (!isDetachedTarget && !registrationReference) {
        registrationReference = await captureActiveRegistrationReference(
          bounds,
          registrationProfile.frameMaxEdge,
          targetDocumentId,
        );
        throwIfCancelled(isCancelled);
      }
    }

    let effectivePrompt = prompt;
    let effectiveRefImages = refImages;
    if (
      isEditMode &&
      input.includeFullCanvasRef &&
      settings.refImagesEnabled &&
      refImages.length < settings.maxRefImages
    ) {
      const docSizeForFull =
        getDocumentSize(targetDocumentId) ?? targetDocumentSize ?? null;
      const fullScope =
        activeArtboardBounds ??
        (docSizeForFull
          ? {
              left: 0,
              top: 0,
              right: docSizeForFull.width,
              bottom: docSizeForFull.height,
              width: docSizeForFull.width,
              height: docSizeForFull.height,
            }
          : null);
      if (
        docSizeForFull &&
        fullScope &&
        isPartialSelectionInScope(bounds, fullScope)
      ) {
        throwIfCancelled(isCancelled);
        const fullMaxEdge = model.maxInputImageDimension
          ? Math.min(1536, model.maxInputImageDimension)
          : 1536;
        const fullCanvasDataUrl = activeArtboardBounds
          ? await captureFullCanvasReference(
              bounds,
              docSizeForFull,
              fullMaxEdge,
              targetDocumentId,
              targetDocumentSize,
              activeArtboardBounds,
            )
          : await captureFullCanvasReference(
              bounds,
              docSizeForFull,
              fullMaxEdge,
              targetDocumentId,
              targetDocumentSize,
            );
        throwIfCancelled(isCancelled);
        if (fullCanvasDataUrl) {
          effectiveRefImages = [...refImages, fullCanvasDataUrl];
          const fullCanvasImageIndex = effectiveRefImages.length + 1;
          const forceEnglish =
            !isExtensionModel &&
            getManifestEntryById(model.id)?.sdkModel.meta?.promptLanguage ===
              "en";
          effectivePrompt = appendFullCanvasContextPrompt(
            prompt,
            fullCanvasImageIndex,
            { forceEnglish },
          );
        }
      }
    }

    return {
      bounds,
      hasUserSelection,
      activeArtboardBounds,
      selectionSnapshot,
      width,
      height,
      resolvedAspectRatio,
      selectionImage,
      registrationReference,
      effectivePrompt,
      effectiveRefImages,
    };
  });

  const {
    bounds,
    hasUserSelection,
    activeArtboardBounds,
    selectionSnapshot,
    selectionImage,
    registrationReference,
    effectivePrompt,
    effectiveRefImages,
  } = captured;
  let { width, height, resolvedAspectRatio } = captured;

  if (explicitOutputRatio) {
    const targetDims = computeAspectRatioDimensions(
      explicitOutputRatio,
      width,
      height,
    );
    if (targetDims) {
      width = targetDims.width;
      height = targetDims.height;
    }
    const candidateRatios =
      preflightRatios ??
      (Array.isArray(settings.supportedRatios) &&
      settings.supportedRatios.length > 0
        ? settings.supportedRatios
        : null);
    if (candidateRatios?.includes(explicitOutputRatio)) {
      resolvedAspectRatio = explicitOutputRatio;
    } else if (candidateRatios) {
      resolvedAspectRatio =
        findClosestRatio(width, height, candidateRatios)?.ratioStr ??
        explicitOutputRatio;
    } else {
      resolvedAspectRatio = explicitOutputRatio;
    }
  }

  if (caps.auto_size && controls.autoSizeMode) {
    const dims = calculateAutoSizeDimensions(
      width,
      height,
      controls.autoSizeMode,
    );
    width = dims.width;
    height = dims.height;
  }

  const adapted = adaptSizeForApi(width, height);

  // Unified 1..6 multi-image batching fans out independent single-image calls.
  const quantity = 1;
  const quantityPrefix = "";

  const standardOptions: GenerateOptions = {
    prompt: effectivePrompt,
    width: adapted.width,
    height: adapted.height,
    selectionImage,
    referenceImages: effectiveRefImages,
    isEditMode,
    quantity,
    quantityPrefix,
    watermark: false,
  };

  // Match exact un-quantized bounds against model ratios so decimal ratios
  // (e.g. "19.5:9") do not drift when dimensions are rounded to multiples of 8.
  const exactRatioSource = preflightRatios
    ? null
    : Array.isArray(settings.supportedRatios) &&
        settings.supportedRatios.length > 0
      ? settings.supportedRatios
      : null;
  if (!resolvedAspectRatio && exactRatioSource) {
    resolvedAspectRatio = findClosestRatio(
      Math.max(1, bounds.width),
      Math.max(1, bounds.height),
      exactRatioSource,
    )?.ratioStr;
  }

  const payload = model.createPayload({
    ...standardOptions,
    ...collectModelOptions(
      model,
      controls,
      isEditMode,
      Boolean(selectionImage || effectiveRefImages.length > 0),
    ),
    ...(resolvedAspectRatio ? { resolvedAspectRatio } : {}),
  });

  if (!isProviderEnabled(providerKey) && !isExtensionProviderEnabled(providerKey)) {
    throw new Error(t("error_provider_disabled") + ` (${model.provider})`);
  }
  throwIfCancelled(isCancelled);
  recordDiagnostic("capture", "generation_prepared", {
    mode: isEditMode ? "edit" : "generate",
    modelId: model.id,
    destination: input.outputDestination ?? "current",
    hasSelection: hasUserSelection,
    artboard: Boolean(activeArtboardBounds),
    bounds: `${bounds.left},${bounds.top},${bounds.width}x${bounds.height}`,
    refSize: registrationReference
      ? `${registrationReference.width}x${registrationReference.height}`
      : null,
  });
  emitSelectionSnapshot(input, selectionSnapshot);
  input.onPrepared?.(bounds, registrationReference);
  input.onCaptureComplete?.();

  const effectiveCount = clampBatchCount(input.count);
  const scheduler = input.concurrencyScheduler ?? providerConcurrencyScheduler;
  const baseRequestId =
    input.requestId?.trim() || `${model.id}-${Date.now().toString(36)}`;
  const liveTaskId = input.requestId?.trim();
  const normalizedProviderId = normalizeProviderConcurrencyKey(providerKey);

  let completedCount = 0;
  let failedCount = 0;
  let lastConcurrency: TaskConcurrencySnapshot = {
    providerId: normalizedProviderId,
    activeSlots: 0,
    queuedSlots: 0,
  };
  const collectedUrls: string[] = [];
  const seenUrls = new Set<string>();
  let firstError: unknown = null;

  const syncLiveState = () => {
    if (isCancelled?.()) return;
    const phase =
      lastConcurrency.activeSlots > 0
        ? ("executing" as const)
        : lastConcurrency.queuedSlots > 0
          ? ("queued" as const)
          : undefined;
    input.onLiveState?.({
      providerId: lastConcurrency.providerId,
      activeSlots: lastConcurrency.activeSlots,
      queuedSlots: lastConcurrency.queuedSlots,
      queuePosition: lastConcurrency.queuePosition,
      completedCount,
      failedCount,
      targetCount: effectiveCount,
      ...(phase ? { phase } : {}),
    });
  };

  const slotTasks = Array.from({ length: effectiveCount }, (_, slotIndex) =>
    scheduler
      .schedule({
        providerId: normalizedProviderId,
        taskId: liveTaskId ?? baseRequestId,
        slotIndex,
        isCancelled,
        onStateChange: (snapshot) => {
          lastConcurrency = snapshot;
          syncLiveState();
        },
        run: async () => {
          throwIfCancelled(isCancelled);
          const urls = isExtensionModel
            ? await executeExtensionImageGeneration(
                model.id,
                {
                  ...payload,
                  ...(Array.isArray(payload._imagesToUpload)
                    ? { _imagesToUpload: [...payload._imagesToUpload] }
                    : {}),
                  ...(payload._extRawOptions &&
                  typeof payload._extRawOptions === "object" &&
                  !Array.isArray(payload._extRawOptions)
                    ? {
                        _extRawOptions: {
                          ...(payload._extRawOptions as Record<
                            string,
                            unknown
                          >),
                        },
                      }
                    : {}),
                },
                {
                  requestId: `${baseRequestId}#${slotIndex}`,
                  isCancelled,
                },
              )
            : await sdkBridge!.generate({
                legacyModelId: model.id,
                payload: { ...payload },
                requestId: `${baseRequestId}#${slotIndex}`,
                isCancelled,
                onPending: slotIndex === 0 ? input.onPending : undefined,
              });
          const validUrls = (urls ?? [])
            .map((u) => (typeof u === "string" ? u.trim() : ""))
            .filter(Boolean);
          if (validUrls.length === 0) {
            throw new Error(t("error_no_images"));
          }
          return validUrls;
        },
      })
      .then((urls) => {
        if (isCancelled?.()) return;
        completedCount += 1;
        const freshUrls: string[] = [];
        for (const url of urls) {
          if (!seenUrls.has(url)) {
            seenUrls.add(url);
            collectedUrls.push(url);
            freshUrls.push(url);
          }
        }
        syncLiveState();
        if (freshUrls.length > 0) {
          input.onSubtaskResult?.({ slotIndex, urls: freshUrls });
        }
      })
      .catch((error) => {
        if (isCancelled?.() || isCancelledError(error)) {
          return;
        }
        failedCount += 1;
        if (firstError === null) firstError = error;
        syncLiveState();
        input.onSubtaskError?.({ slotIndex, error });
      }),
  );

  await Promise.allSettled(slotTasks);

  if (isCancelled?.()) {
    throw new Error("Cancelled");
  }
  if (collectedUrls.length === 0) {
    throw firstError ?? new Error(t("error_no_images"));
  }

  return {
    resultUrls: collectedUrls,
    bounds,
    prompt,
    registrationReference,
    selectionSnapshot,
  };
}

export { resolveEffectiveComfySizeConstraint };

async function runComfyUiGeneration(
  input: RunGenerationInput,
  prompt: string,
  refImages: string[],
  controls: GenControls,
  providerKey: string,
): Promise<GenerationResult> {
  const { model, isEditMode, isCancelled } = input;
  throwIfCancelled(isCancelled);
  const isDetachedTarget =
    input.outputDestination === "new-artboard" ||
    input.outputDestination === "new-document";
  const hasNoDocument = input.targetDocumentId === NO_DOCUMENT_ID;
  const explicitOutputRatio = resolveExplicitOutputRatio(
    input.outputAspectRatio,
  );
  const workflowId = extractComfyWorkflowId(model.id);
  const pkg = workflowId
    ? await resolveComfyWorkflowPackage(workflowId)
    : undefined;
  throwIfCancelled(isCancelled);
  if (!pkg) {
    throw new Error(t("comfy_error_workflow_not_found"));
  }

  const connConfig = await getComfyConnectionConfig();
  throwIfCancelled(isCancelled);
  const collectedPreCapture = collectModelOptions(
    model,
    controls,
    isEditMode,
    isEditMode || refImages.length > 0,
  );

  for (const layerSpec of pkg.binding.inputs.layers ?? []) {
    if (!layerSpec.required) continue;
    const rawVal =
      collectedPreCapture[`${COMFY_LAYER_CONTROL_PREFIX}${layerSpec.id}`];
    if (typeof rawVal !== "string" || !rawVal.trim()) {
      throw new Error(
        t("comfy_error_missing_required_layer", { label: layerSpec.label }),
      );
    }
  }

  const supportsGenerateMode =
    pkg.category === "generate" ||
    Boolean(pkg.supportedModes?.includes("generate"));
  const needsCanvasCapture =
    isEditMode ||
    (!supportsGenerateMode &&
      (Boolean(pkg.binding.inputs.sourceImage) ||
        Boolean(pkg.binding.inputs.mask)));
  if (hasNoDocument && needsCanvasCapture) throw new Error(t("error_no_doc"));

  const modelOverrides = getComfyWorkflowModelOverrides(pkg.id);
  const preCaptureUserParams: Record<string, unknown> = {};
  for (const param of pkg.binding.params) {
    if (collectedPreCapture[param.id] !== undefined) {
      preCaptureUserParams[param.id] = collectedPreCapture[param.id];
    }
  }
  throwIfCancelled(isCancelled);
  const preCaptureContext =
    pkg.category !== "upscale" && !input.comfyUiGenerationBridge
      ? await resolveComfyPreCaptureContext(pkg, connConfig, {
          isCancelled,
          modelOverrides,
          userParams: preCaptureUserParams,
        })
      : { preflight: undefined, telemetry: null };
  throwIfCancelled(isCancelled);
  if (preCaptureContext.preflight && !preCaptureContext.preflight.ok) {
    throw new ComfyClientError(
      "preflight_failed",
      formatPreflightBlockMessage(preCaptureContext.preflight),
    );
  }

  const effectiveSizeConstraint = resolveEffectiveComfySizeConstraint(pkg, {
    telemetry: preCaptureContext.telemetry,
    preflightBudget: preCaptureContext.preflight?.vramBudget,
    isEditMode,
    selectedTier: controls.resolution,
  });

  const captureLock = input.captureMutex ?? psCaptureMutex;
  const captured = await captureLock.runExclusive(async () => {
    throwIfCancelled(isCancelled);
    const scopeInfo = hasNoDocument
      ? null
      : await resolveActiveScopeBounds(input.targetDocumentId).catch(
          () => null,
        );
    throwIfCancelled(isCancelled);
    const activeArtboardBounds =
      scopeInfo?.isArtboardDocument && scopeInfo.activeArtboard
        ? scopeInfo.bounds
        : null;

    let bounds: SelectionBounds;
    let cropPlan: CropStitchPlan;
    let registrationReference: RegistrationFrame | null = null;
    let revealMask: EraseRevealMask | null = null;
    let hadUserSelection = false;
    let originalSelectionBounds: SelectionBounds | null = null;
    let selectionMask: SelectionMask | null = null;
    let sourceMedia: ComfyUploadMedia | undefined;
    let maskMedia: ComfyUploadMedia | undefined;

    if (needsCanvasCapture) {
      throwIfCancelled(isCancelled);
      const registrationProfile = resolveRegistrationQuality(
        input.registrationQuality,
      );
      const capture = await captureComfyCanvasAndMask({
        documentId: input.targetDocumentId,
        expectedSize: input.targetDocumentSize,
        cropStitch: pkg.binding.cropStitch,
        sizeConstraint: effectiveSizeConstraint,
        captureMask: Boolean(pkg.binding.inputs.mask),
        captureRegistration: isEditMode && !isDetachedTarget,
        registrationMaxEdge: registrationProfile.frameMaxEdge,
        featherRadius: input.feather ?? 0,
        scopeBounds: activeArtboardBounds ?? undefined,
      });
      throwIfCancelled(isCancelled);
      bounds = capture.cropPlan.cropBounds;
      cropPlan = capture.cropPlan;
      if (explicitOutputRatio) {
        const ratioDims = computeAspectRatioDimensions(
          explicitOutputRatio,
          bounds.width,
          bounds.height,
        );
        if (ratioDims) {
          cropPlan = {
            ...cropPlan,
            modelInputSize: computeComfyModelSize(
              ratioDims,
              effectiveSizeConstraint,
            ),
          };
        }
      }
      registrationReference = isDetachedTarget
        ? null
        : capture.registrationReference;
      revealMask = capture.cropPlan.revealMask ?? null;
      hadUserSelection = Boolean(capture.cropPlan.revealMask);
      originalSelectionBounds = hadUserSelection
        ? { ...capture.cropPlan.selectionBounds }
        : null;
      selectionMask =
        hadUserSelection && capture.cropPlan.revealMask
          ? trySelectionMaskFromGrayscaleMask(
              capture.cropPlan.revealMask,
              capture.cropPlan.selectionBounds,
            )
          : null;
      sourceMedia = {
        kind: "raw",
        pixels: capture.image.data,
        width: capture.image.width,
        height: capture.image.height,
        channels: capture.image.channels,
      };
      if (capture.mask) {
        maskMedia = {
          kind: "raw",
          pixels: capture.mask.data,
          width: capture.mask.width,
          height: capture.mask.height,
          channels: capture.mask.channels,
        };
      }
    } else {
      const targetDocumentId = input.targetDocumentId;
      const targetDocumentSize = input.targetDocumentSize;
      const selectionBounds = hasNoDocument
        ? null
        : targetDocumentSize
          ? await getSelectionBounds(targetDocumentId, targetDocumentSize)
          : await getSelectionBounds(targetDocumentId);
      throwIfCancelled(isCancelled);
      hadUserSelection = selectionBounds !== null;
      originalSelectionBounds = selectionBounds ? { ...selectionBounds } : null;
      selectionMask =
        isEditMode && selectionBounds
          ? await tryCaptureSelectionMaskSnapshot(
              selectionBounds,
              targetDocumentId,
              targetDocumentSize,
            )
          : null;
      throwIfCancelled(isCancelled);
      const docSize = hasNoDocument
        ? NO_DOCUMENT_BASE_SIZE
        : (getDocumentSize(targetDocumentId) ?? targetDocumentSize);
      if (!docSize) {
        throw new Error(
          targetDocumentId ? "Target document is not open" : t("error_no_doc"),
        );
      }
      if (
        targetDocumentSize &&
        (docSize.width !== targetDocumentSize.width ||
          docSize.height !== targetDocumentSize.height)
      ) {
        throw new Error("Target document dimensions changed");
      }
      bounds = selectionBounds ??
        activeArtboardBounds ?? {
          left: 0,
          top: 0,
          right: docSize.width,
          bottom: docSize.height,
          width: docSize.width,
          height: docSize.height,
        };
      const sizeBasis =
        (explicitOutputRatio
          ? computeAspectRatioDimensions(
              explicitOutputRatio,
              bounds.width,
              bounds.height,
            )
          : null) ?? bounds;
      const modelInputSize = computeComfyModelSize(
        sizeBasis,
        effectiveSizeConstraint,
      );
      cropPlan = {
        documentWidth: docSize.width,
        documentHeight: docSize.height,
        selectionBounds: bounds,
        cropBounds: bounds,
        modelInputSize,
        featherRadius: 0,
        maskExpandPixels: 0,
      };
    }

    const comfySelectionScope =
      hadUserSelection && originalSelectionBounds && scopeInfo?.isArtboardDocument
        ? (
            await resolveScopeBoundsForSelection(
              input.targetDocumentId,
              originalSelectionBounds,
            ).catch(() => null)
          )?.bounds ?? activeArtboardBounds
        : activeArtboardBounds;
    throwIfCancelled(isCancelled);
    const comfyContainerBounds = comfySelectionScope ?? {
      left: 0,
      top: 0,
      right: cropPlan.documentWidth,
      bottom: cropPlan.documentHeight,
    };
    const isPartialSelection = isStrictPartialSelection(
      hadUserSelection,
      originalSelectionBounds,
      comfyContainerBounds,
    );

    let effectiveComfyPrompt = prompt;
    let effectiveComfyRefImages = refImages;
    const comfySettings = getEffectiveModelSettings(
      model,
      controls.channel,
      isEditMode,
      isEditMode || refImages.length > 0,
    );
    if (
      isEditMode &&
      input.includeFullCanvasRef &&
      comfySettings.refImagesEnabled &&
      refImages.length < comfySettings.maxRefImages
    ) {
      const fullCanvasScope = comfySelectionScope;
      if (
        isPartialSelectionInScope(
          bounds,
          fullCanvasScope ?? {
            width: cropPlan.documentWidth,
            height: cropPlan.documentHeight,
          },
        )
      ) {
        throwIfCancelled(isCancelled);
        const fullCanvasDataUrl = fullCanvasScope
          ? await captureFullCanvasReference(
              bounds,
              { width: cropPlan.documentWidth, height: cropPlan.documentHeight },
              1536,
              input.targetDocumentId,
              input.targetDocumentSize,
              fullCanvasScope,
            )
          : await captureFullCanvasReference(
              bounds,
              { width: cropPlan.documentWidth, height: cropPlan.documentHeight },
              1536,
              input.targetDocumentId,
              input.targetDocumentSize,
            );
        throwIfCancelled(isCancelled);
        if (fullCanvasDataUrl) {
          effectiveComfyRefImages = [...refImages, fullCanvasDataUrl];
          const fullCanvasImageIndex = effectiveComfyRefImages.length + 1;
          effectiveComfyPrompt = appendFullCanvasContextPrompt(
            prompt,
            fullCanvasImageIndex,
          );
        }
      }
    }

    const payload = model.createPayload({
      prompt: effectiveComfyPrompt,
      width: cropPlan.modelInputSize.width,
      height: cropPlan.modelInputSize.height,
      selectionImage: null,
      referenceImages: effectiveComfyRefImages,
      isEditMode,
      watermark: false,
      ...collectModelOptions(
        model,
        controls,
        isEditMode,
        Boolean(sourceMedia || effectiveComfyRefImages.length > 0),
      ),
    });

    const layerMedia: Record<string, ComfyUploadMedia> = {};
    const layerBindings =
      payload._comfyLayerBindings &&
      typeof payload._comfyLayerBindings === "object"
        ? (payload._comfyLayerBindings as Record<string, string>)
        : {};
    for (const layerSpec of pkg.binding.inputs.layers ?? []) {
      throwIfCancelled(isCancelled);
      const rawId = layerBindings[layerSpec.id];
      if (!rawId || hasNoDocument) continue;
      const parsedLayerId = Number(rawId);
      if (!Number.isFinite(parsedLayerId)) continue;
      const capturedLayer = await captureComfyLayer({
        documentId: input.targetDocumentId,
        layerId: parsedLayerId,
        cropBounds: bounds,
        targetSize: cropPlan.modelInputSize,
      });
      throwIfCancelled(isCancelled);
      if (!capturedLayer) {
        if (layerSpec.required) {
          throw new Error(
            t("comfy_error_missing_required_layer", { label: layerSpec.label }),
          );
        }
        continue;
      }
      layerMedia[layerSpec.id] = {
        kind: "raw",
        pixels: capturedLayer.data,
        width: capturedLayer.width,
        height: capturedLayer.height,
        channels: capturedLayer.channels,
      };
    }

    return {
      activeArtboardBounds,
      bounds,
      cropPlan,
      registrationReference,
      revealMask,
      hadUserSelection,
      isPartialSelection,
      originalSelectionBounds,
      selectionMask,
      sourceMedia,
      maskMedia,
      layerMedia,
      payload,
    };
  });

  const {
    activeArtboardBounds,
    bounds,
    cropPlan,
    registrationReference,
    revealMask,
    hadUserSelection,
    isPartialSelection,
    originalSelectionBounds,
    selectionMask,
    sourceMedia,
    maskMedia,
    layerMedia,
    payload,
  } = captured;

  throwIfCancelled(isCancelled);
  if (!isProviderEnabled(providerKey) && !isExtensionProviderEnabled(providerKey)) {
    throw new Error(t("error_provider_disabled") + ` (${model.provider})`);
  }

  recordDiagnostic("capture", "comfy_prepared", {
    mode: isEditMode ? "edit" : "generate",
    modelId: model.id,
    destination: input.outputDestination ?? "current",
    artboard: Boolean(activeArtboardBounds),
    bounds: `${bounds.left},${bounds.top},${bounds.width}x${bounds.height}`,
    refSize: registrationReference
      ? `${registrationReference.width}x${registrationReference.height}`
      : null,
  });
  const selectionSnapshot: SelectionSnapshot = {
    hadUserSelection,
    isPartialSelection,
    originalSelectionBounds,
    selectionMask,
  };
  emitSelectionSnapshot(input, selectionSnapshot);
  input.onPrepared?.(bounds, registrationReference, revealMask);

  const { revealMask: _omitReveal, ...serializableCropPlan } = cropPlan;
  const baseToolResult: ComfyToolTaskResult = {
    kind: "comfyui-outputs",
    workflowId: pkg.id,
    workflowName: pkg.name,
    source: {
      documentId: input.targetDocumentId ?? 0,
      width: cropPlan.documentWidth,
      height: cropPlan.documentHeight,
    },
    cropPlan: serializableCropPlan,
    outputs: [],
  };
  input.onToolResult?.(baseToolResult);
  input.onCaptureComplete?.();

  const comfyBridge =
    input.comfyUiGenerationBridge ?? getDefaultComfyUiGenerationBridge();
  const baseRequestId =
    input.requestId?.trim() || `${model.id}-${Date.now().toString(36)}`;
  const liveTaskId = input.requestId?.trim();
  const batchSupported = isComfyWorkflowBatchCountSupported(pkg);
  const effectiveCount = batchSupported ? clampBatchCount(input.count) : 1;
  const scheduler = input.concurrencyScheduler ?? providerConcurrencyScheduler;

  let completedCount = 0;
  let failedCount = 0;
  let lastConcurrency: TaskConcurrencySnapshot = {
    providerId: "comfyui",
    activeSlots: 0,
    queuedSlots: 0,
  };
  const collectedUrls: string[] = [];
  const seenUrls = new Set<string>();
  const collectedOutputs: ComfyOutputArtifact[] = [];
  let firstError: unknown = null;

  const syncConcurrencyLiveState = () => {
    if (isCancelled?.()) return;
    input.onLiveState?.({
      providerId: lastConcurrency.providerId,
      activeSlots: lastConcurrency.activeSlots,
      queuedSlots: lastConcurrency.queuedSlots,
      queuePosition: lastConcurrency.queuePosition,
      completedCount,
      failedCount,
      targetCount: effectiveCount,
      ...(lastConcurrency.activeSlots === 0 && lastConcurrency.queuedSlots > 0
        ? { phase: "queued" as const }
        : {}),
    });
  };

  const normalizeComfyOutputs = (
    outputs: ComfyOutputArtifact[],
  ): ComfyOutputArtifact[] =>
    !isEditMode && supportsGenerateMode
      ? outputs.map((out) =>
          out.role === "edit_result"
            ? {
                ...out,
                role: "generated_layer" as const,
                postProcess:
                  out.postProcess === "align_and_blend"
                    ? ("raw" as const)
                    : out.postProcess,
              }
            : out,
        )
      : outputs;

  const slotTasks = Array.from({ length: effectiveCount }, (_, slotIndex) =>
    scheduler
      .schedule({
        providerId: "comfyui",
        taskId: liveTaskId ?? baseRequestId,
        slotIndex,
        isCancelled,
        onStateChange: (snapshot) => {
          lastConcurrency = snapshot;
          syncConcurrencyLiveState();
        },
        run: async () => {
          throwIfCancelled(isCancelled);
          const executed = await comfyBridge.execute({
            workflow: pkg,
            payload: { ...payload },
            requestId: `${baseRequestId}#${slotIndex}`,
            config: connConfig,
            sourceMedia,
            maskMedia,
            layerMedia:
              Object.keys(layerMedia).length > 0 ? layerMedia : undefined,
            modelOverrides,
            preflight: preCaptureContext.preflight,
            runPreflight: !preCaptureContext.preflight,
            capabilities:
              getCachedComfyCapabilities(connConfig.baseUrl) ?? undefined,
            isCancelled,
            onPending: slotIndex === 0 ? input.onPending : undefined,
            onLiveUpdate: (liveState) => {
              if (!isCancelled?.()) {
                input.onLiveState?.({
                  ...liveState,
                  providerId: lastConcurrency.providerId,
                  activeSlots: lastConcurrency.activeSlots,
                  queuedSlots: lastConcurrency.queuedSlots,
                  ...(lastConcurrency.queuePosition !== undefined
                    ? { queuePosition: lastConcurrency.queuePosition }
                    : {}),
                  completedCount,
                  failedCount,
                  targetCount: effectiveCount,
                });
              }
            },
          });
          if (!executed.resultUrls || executed.resultUrls.length === 0) {
            throw new Error(t("error_no_images"));
          }
          return executed;
        },
      })
      .then((executed) => {
        if (isCancelled?.()) return;
        completedCount += 1;
        const normalizedOutputs = normalizeComfyOutputs(executed.outputs);
        const baseOffset = collectedUrls.length;
        const incomingToGlobal = new Map<number, number>();
        const freshUrls: string[] = [];

        executed.resultUrls.forEach((rawUrl, incomingIdx) => {
          const normalized = typeof rawUrl === "string" ? rawUrl.trim() : "";
          if (!normalized) return;
          if (!seenUrls.has(normalized)) {
            const globalIdx = collectedUrls.length;
            seenUrls.add(normalized);
            collectedUrls.push(normalized);
            freshUrls.push(normalized);
            incomingToGlobal.set(incomingIdx, globalIdx);
          } else {
            const existingIdx = collectedUrls.indexOf(normalized);
            incomingToGlobal.set(incomingIdx, existingIdx);
          }
        });

        normalizedOutputs.forEach((artifact, artifactIdx) => {
          const mappedIndex =
            incomingToGlobal.get(artifact.resultIndex) ??
            baseOffset + artifactIdx;
          collectedOutputs.push({
            ...artifact,
            resultIndex: mappedIndex,
          });
        });

        syncConcurrencyLiveState();
        if (freshUrls.length > 0) {
          input.onSubtaskResult?.({
            slotIndex,
            urls: freshUrls,
            comfyOutputs: normalizedOutputs,
            comfyPromptId: executed.promptId,
          });
        }
      })
      .catch((error) => {
        if (isCancelled?.() || isCancelledError(error)) {
          return;
        }
        failedCount += 1;
        if (firstError === null) firstError = error;
        syncConcurrencyLiveState();
        input.onSubtaskError?.({ slotIndex, error });
      }),
  );

  await Promise.allSettled(slotTasks);

  if (isCancelled?.()) {
    throw new Error("Cancelled");
  }
  if (collectedUrls.length === 0) {
    throw firstError ?? new Error(t("error_no_images"));
  }

  const comfyToolResult: ComfyToolTaskResult = {
    ...baseToolResult,
    outputs: collectedOutputs,
  };

  return {
    resultUrls: collectedUrls,
    bounds,
    prompt,
    registrationReference,
    comfyToolResult,
    revealMask,
    selectionSnapshot,
  };
}

async function runRunningHubGeneration(
  input: RunGenerationInput,
  prompt: string,
  refImages: string[],
  controls: GenControls,
  providerKey: string,
): Promise<GenerationResult> {
  const { model, isEditMode, isCancelled } = input;
  throwIfCancelled(isCancelled);

  const isDetachedTarget =
    input.outputDestination === "new-artboard" ||
    input.outputDestination === "new-document";
  const hasNoDocument = input.targetDocumentId === NO_DOCUMENT_ID;
  if (hasNoDocument && isEditMode) throw new Error(t("error_no_doc"));

  const entry = await resolveRunningHubEntryByModelId(model.id);
  throwIfCancelled(isCancelled);
  if (!entry) {
    throw new RunningHubError("entry_not_found", t("rh_error_entry_not_found"));
  }

  const site: RunningHubSite = storage.getRunningHubSite();
  const apiKey = (await storage.getRunningHubApiKey(site)).trim();
  throwIfCancelled(isCancelled);
  if (!apiKey) {
    throw new RunningHubError("missing_key", t("rh_error_missing_key"), {
      site,
    });
  }

  const targetDocumentId = input.targetDocumentId;
  const targetDocumentSize = input.targetDocumentSize;
  const captureLock = input.captureMutex ?? psCaptureMutex;
  const captured = await captureLock.runExclusive(async () => {
    throwIfCancelled(isCancelled);
    if (hasNoDocument) {
      return {
        bounds: { ...NO_DOCUMENT_BOUNDS },
        hasUserSelection: false,
        activeArtboardBounds: null,
        selectionSnapshot: {
          hadUserSelection: false,
          isPartialSelection: false,
          originalSelectionBounds: null,
          selectionMask: null,
        } satisfies SelectionSnapshot,
        width: NO_DOCUMENT_BOUNDS.width,
        height: NO_DOCUMENT_BOUNDS.height,
        selectionImage: null,
        registrationReference: null,
        effectivePrompt: prompt,
        effectiveRefImages: refImages,
      };
    }

    const readBounds = () =>
      targetDocumentSize
        ? getSelectionBounds(targetDocumentId, targetDocumentSize)
        : getSelectionBounds(targetDocumentId);
    let bounds = await readBounds();
    throwIfCancelled(isCancelled);
    const hasUserSelection = bounds !== null;
    const originalSelectionBounds =
      hasUserSelection && bounds ? { ...bounds } : null;
    const selectionMask: SelectionMask | null =
      isEditMode && hasUserSelection && bounds
        ? await tryCaptureSelectionMaskSnapshot(
            bounds,
            targetDocumentId,
            targetDocumentSize,
          )
        : null;
    throwIfCancelled(isCancelled);

    const scopeInfo = await (
      hasUserSelection
        ? resolveScopeBoundsForSelection(targetDocumentId, bounds)
        : resolveActiveScopeBounds(targetDocumentId)
    ).catch(() => null);
    throwIfCancelled(isCancelled);
    const activeArtboardBounds =
      scopeInfo?.isArtboardDocument && scopeInfo.activeArtboard
        ? scopeInfo.bounds
        : null;

    let docSizeForScope: { width: number; height: number } | null = null;
    if (!bounds) {
      const docSize = getDocumentSize(targetDocumentId);
      if (!docSize) {
        throw new Error(
          targetDocumentId ? "Target document is not open" : t("error_no_doc"),
        );
      }
      if (
        targetDocumentSize &&
        (docSize.width !== targetDocumentSize.width ||
          docSize.height !== targetDocumentSize.height)
      ) {
        throw new Error("Target document dimensions changed");
      }
      docSizeForScope = docSize;
      bounds = activeArtboardBounds ?? {
        left: 0,
        top: 0,
        right: docSize.width,
        bottom: docSize.height,
        width: docSize.width,
        height: docSize.height,
      };
    } else if (!activeArtboardBounds) {
      docSizeForScope =
        getDocumentSize(targetDocumentId) ?? targetDocumentSize ?? null;
    }

    const containerBounds = activeArtboardBounds
      ? activeArtboardBounds
      : docSizeForScope
        ? {
            left: 0,
            top: 0,
            right: docSizeForScope.width,
            bottom: docSizeForScope.height,
          }
        : null;
    const isPartialSelection = isStrictPartialSelection(
      hasUserSelection,
      originalSelectionBounds,
      containerBounds,
    );
    const selectionSnapshot: SelectionSnapshot = {
      hadUserSelection: hasUserSelection,
      isPartialSelection,
      originalSelectionBounds,
      selectionMask,
    };

    const width = Math.max(8, Math.round(bounds.width / 8) * 8);
    const height = Math.max(8, Math.round(bounds.height / 8) * 8);

    let selectionImage: string | null = null;
    let registrationReference: RegistrationFrame | null = null;

    if (isEditMode) {
      throwIfCancelled(isCancelled);
      const registrationProfile = resolveRegistrationQuality(
        input.registrationQuality,
      );
      try {
        const capture = await getSelectionCapture(
          model.maxInputImageDimension,
          registrationProfile.frameMaxEdge,
          targetDocumentId,
          targetDocumentSize,
          bounds,
        );
        selectionImage = capture.base64;
        registrationReference = isDetachedTarget
          ? null
          : capture.registrationReference;
        if (!selectionImage) {
          throw new Error(t("error_capture_selection_failed"));
        }
      } catch (selErr) {
        throwIfCancelled(isCancelled);
        console.error("Selection capture failed:", selErr);
        throw new Error(t("error_capture_selection_failed"));
      }
      throwIfCancelled(isCancelled);
      if (!isDetachedTarget && !registrationReference) {
        registrationReference = await captureActiveRegistrationReference(
          bounds,
          registrationProfile.frameMaxEdge,
          targetDocumentId,
        );
        throwIfCancelled(isCancelled);
      }
    }

    let effectivePrompt = prompt;
    let effectiveRefImages = refImages;
    const rhSettings = getEffectiveModelSettings(
      model,
      controls.channel,
      isEditMode,
      isEditMode || refImages.length > 0,
    );
    if (
      isEditMode &&
      input.includeFullCanvasRef &&
      rhSettings.refImagesEnabled &&
      refImages.length < rhSettings.maxRefImages
    ) {
      const docSizeForFull =
        getDocumentSize(targetDocumentId) ?? targetDocumentSize ?? null;
      const fullScope =
        activeArtboardBounds ??
        (docSizeForFull
          ? {
              left: 0,
              top: 0,
              right: docSizeForFull.width,
              bottom: docSizeForFull.height,
              width: docSizeForFull.width,
              height: docSizeForFull.height,
            }
          : null);
      if (
        docSizeForFull &&
        fullScope &&
        isPartialSelectionInScope(bounds, fullScope)
      ) {
        throwIfCancelled(isCancelled);
        const fullMaxEdge = model.maxInputImageDimension
          ? Math.min(1536, model.maxInputImageDimension)
          : 1536;
        const fullCanvasDataUrl = activeArtboardBounds
          ? await captureFullCanvasReference(
              bounds,
              docSizeForFull,
              fullMaxEdge,
              targetDocumentId,
              targetDocumentSize,
              activeArtboardBounds,
            )
          : await captureFullCanvasReference(
              bounds,
              docSizeForFull,
              fullMaxEdge,
              targetDocumentId,
              targetDocumentSize,
            );
        throwIfCancelled(isCancelled);
        if (fullCanvasDataUrl) {
          effectiveRefImages = [...refImages, fullCanvasDataUrl];
          const fullCanvasImageIndex = effectiveRefImages.length + 1;
          effectivePrompt = appendFullCanvasContextPrompt(
            prompt,
            fullCanvasImageIndex,
          );
        }
      }
    }

    return {
      bounds,
      hasUserSelection,
      activeArtboardBounds,
      selectionSnapshot,
      width,
      height,
      selectionImage,
      registrationReference,
      effectivePrompt,
      effectiveRefImages,
    };
  });

  const {
    bounds,
    hasUserSelection,
    activeArtboardBounds,
    selectionSnapshot,
    width,
    height,
    selectionImage,
    registrationReference,
    effectivePrompt,
    effectiveRefImages,
  } = captured;

  const explicitOutputRatio =
    parseAspectRatioValue(input.outputAspectRatio) !== null
      ? input.outputAspectRatio!.trim()
      : undefined;
  const resolvedAspectRatio =
    explicitOutputRatio ??
    (!isEditMode &&
    input.snapRatio &&
    hasUserSelection &&
    bounds.width > 0 &&
    bounds.height > 0
      ? `${bounds.width}:${bounds.height}`
      : undefined);

  const payload = model.createPayload({
    prompt: effectivePrompt,
    width: bounds.width > 0 ? bounds.width : width,
    height: bounds.height > 0 ? bounds.height : height,
    selectionImage,
    referenceImages: effectiveRefImages,
    isEditMode,
    quantity: 1,
    quantityPrefix: "",
    watermark: false,
    ...(resolvedAspectRatio ? { resolvedAspectRatio } : {}),
    ...collectModelOptions(
      model,
      controls,
      isEditMode,
      Boolean(selectionImage || effectiveRefImages.length > 0),
    ),
  });

  // Fail fast before scheduling/submitting if required image inputs are missing.
  buildRunningHubSubmitPlan(entry, payload);

  if (!isProviderEnabled(providerKey)) {
    throw new Error(t("error_provider_disabled") + ` (${model.provider})`);
  }
  throwIfCancelled(isCancelled);

  recordDiagnostic("capture", "runninghub_prepared", {
    mode: isEditMode ? "edit" : "generate",
    modelId: model.id,
    site,
    destination: input.outputDestination ?? "current",
    hasSelection: hasUserSelection,
    artboard: Boolean(activeArtboardBounds),
    bounds: `${bounds.left},${bounds.top},${bounds.width}x${bounds.height}`,
  });
  emitSelectionSnapshot(input, selectionSnapshot);
  input.onPrepared?.(bounds, registrationReference);
  input.onCaptureComplete?.();

  const rhBridge =
    input.runningHubGenerationBridge ?? getDefaultRunningHubGenerationBridge();
  const effectiveCount = clampBatchCount(input.count);
  const scheduler = input.concurrencyScheduler ?? providerConcurrencyScheduler;
  const baseRequestId =
    input.requestId?.trim() || `${model.id}-${Date.now().toString(36)}`;
  const liveTaskId = input.requestId?.trim();

  let completedCount = 0;
  let failedCount = 0;
  let lastConcurrency: TaskConcurrencySnapshot = {
    providerId: "runninghub",
    activeSlots: 0,
    queuedSlots: 0,
  };
  const collectedUrls: string[] = [];
  const seenUrls = new Set<string>();
  let firstError: unknown = null;

  const syncLiveState = (extra?: Partial<TaskLiveState>) => {
    if (isCancelled?.()) return;
    const defaultPhase =
      lastConcurrency.activeSlots > 0
        ? ("executing" as const)
        : lastConcurrency.queuedSlots > 0
          ? ("queued" as const)
          : undefined;
    input.onLiveState?.({
      providerId: lastConcurrency.providerId,
      activeSlots: lastConcurrency.activeSlots,
      queuedSlots: lastConcurrency.queuedSlots,
      ...(lastConcurrency.queuePosition !== undefined
        ? { queuePosition: lastConcurrency.queuePosition }
        : {}),
      completedCount,
      failedCount,
      targetCount: effectiveCount,
      ...(defaultPhase ? { phase: defaultPhase } : {}),
      ...extra,
    });
  };

  const slotTasks = Array.from({ length: effectiveCount }, (_, slotIndex) =>
    scheduler
      .schedule({
        providerId: "runninghub",
        taskId: liveTaskId ?? baseRequestId,
        slotIndex,
        isCancelled,
        onStateChange: (snapshot) => {
          lastConcurrency = snapshot;
          syncLiveState();
        },
        run: async () => {
          throwIfCancelled(isCancelled);
          const executed = await rhBridge.execute({
            entry,
            payload: {
              ...payload,
              ...(Array.isArray(payload._imagesToUpload)
                ? { _imagesToUpload: [...payload._imagesToUpload] }
                : {}),
            },
            site,
            apiKey,
            requestId: `${baseRequestId}#${slotIndex}`,
            isCancelled,
            onPending: slotIndex === 0 ? input.onPending : undefined,
            onLiveUpdate: (patch) => {
              syncLiveState(patch);
            },
          });
          const validUrls = (executed.resultUrls ?? [])
            .map((u) => (typeof u === "string" ? u.trim() : ""))
            .filter(Boolean);
          if (validUrls.length === 0) {
            throw new Error(t("error_no_images"));
          }
          return validUrls;
        },
      })
      .then((urls) => {
        if (isCancelled?.()) return;
        completedCount += 1;
        const freshUrls: string[] = [];
        for (const url of urls) {
          if (!seenUrls.has(url)) {
            seenUrls.add(url);
            collectedUrls.push(url);
            freshUrls.push(url);
          }
        }
        syncLiveState();
        if (freshUrls.length > 0) {
          input.onSubtaskResult?.({ slotIndex, urls: freshUrls });
        }
      })
      .catch((error) => {
        if (isCancelled?.() || isCancelledError(error)) {
          return;
        }
        failedCount += 1;
        if (firstError === null) firstError = error;
        syncLiveState();
        input.onSubtaskError?.({ slotIndex, error });
      }),
  );

  await Promise.allSettled(slotTasks);

  if (isCancelled?.()) {
    throw new Error("Cancelled");
  }
  if (collectedUrls.length === 0) {
    throw firstError ?? new Error(t("error_no_images"));
  }

  return {
    resultUrls: collectedUrls,
    bounds,
    prompt,
    registrationReference,
    selectionSnapshot,
  };
}
