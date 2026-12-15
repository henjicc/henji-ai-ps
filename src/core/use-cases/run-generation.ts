import type { CancelCheck, GenerateOptions, Model } from "../types";
import type { GenerationCheckpoint } from "../types/generation-checkpoint";
import {
  getSelectionBounds,
  getSelectionCapture,
  getDocumentSize,
  type SelectionBounds,
} from "../../photoshop/queries/selection";
import {
  setSelection,
  selectAll,
  clearSelection,
} from "../../photoshop/commands/selection";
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
  resolveEffectiveResolution,
  validateReferenceImageCount,
} from "../models/model-channel";
import {
  getDefaultSdkGenerationBridge,
  getSdkGenerationBinding,
  type SdkGenerationBridge,
} from "../../infrastructure/ai-sdk";
import {
  initModelUiControlValues,
  normalizeModelUiControlValues,
  type ModelUiControlValues,
} from "../models/model-ui-controls";

/** Capability-driven control values collected from the panel UI. */
export interface GenControls {
  channel?: string;
  optimizePrompt?: string;
  autoSizeMode?: "2K" | "4K" | null;
  resolution?: string;
  qualityHigh?: boolean;
  qualitySelect?: string;
  negativePrompt?: string;
  steps?: number;
  maxSize?: number;
  googleSearch?: boolean;
  quantity?: number;
  modelParams?: ModelUiControlValues;
}

export interface RunGenerationInput {
  onPrepared?: (
    bounds: SelectionBounds,
    reference: RegistrationFrame | null,
  ) => void;
  onPending?: (checkpoint: GenerationCheckpoint) => Promise<void>;
  model: Model;
  prompt: string;
  referenceImages?: string[];
  controls?: GenControls;
  isCancelled?: CancelCheck;
  /** Edit captures the selection as input image; Generate does not. */
  isEditMode: boolean;
  /** Whether to coerce the selection to the nearest ratio before capture. */
  snapRatio: boolean;
  registrationQuality?: RegistrationQuality;
  /** Stable task identity used by the SDK for deduplication and cancellation. */
  requestId?: string;
  /** Document captured when the task starts; generation must not follow a later tab switch. */
  targetDocumentId?: number;
  /** Optional document size snapshot captured at task start to detect mid-flight resizes. */
  targetDocumentSize?: { width: number; height: number };
  /** Test/host lifecycle seam; production uses the module-level SDK bridge. */
  sdkGenerationBridge?: SdkGenerationBridge;
}

export interface GenerationResult {
  resultUrls: string[];
  bounds: SelectionBounds;
  prompt: string;
  registrationReference: RegistrationFrame | null;
}

/** Build model-specific options from capabilities + UI control values. */
export function collectModelOptions(
  model: Model,
  controls: GenControls,
  isEditMode = false,
  hasImageInputs = isEditMode,
): Partial<GenerateOptions> {
  const settings = getEffectiveModelSettings(
    model,
    controls.channel,
    isEditMode,
  );
  const caps = settings.capabilities;
  const defaults = settings.defaultParams;
  const out: Partial<GenerateOptions> = {};

  if (settings.channel) out.channel = settings.channel.id;

  if (caps.optimize_prompt)
    out.optimizePrompt = controls.optimizePrompt || "disabled";
  if (caps.negative_prompt) out.negativePrompt = controls.negativePrompt || "";
  if (caps.steps) out.steps = Number(controls.steps ?? 30);
  if (caps.max_size_input) out.maxSize = Number(controls.maxSize ?? 2048);
  if (caps.resolution) {
    out.resolution =
      resolveEffectiveResolution(settings, controls.resolution) ||
      (defaults.resolution as string) ||
      "2K";
  }
  if (caps.quality) out.quality = controls.qualityHigh ? "high" : "basic";
  if (caps.quality_select) {
    const requestedQuality = controls.qualitySelect;
    const validQuality =
      requestedQuality &&
      (!settings.qualityOptions?.length ||
        settings.qualityOptions.includes(requestedQuality))
        ? requestedQuality
        : (defaults.quality as string) ||
          settings.qualityOptions?.[0] ||
          "auto";
    out.quality = validQuality;
  }
  if (caps.google_search) out.googleSearch = Boolean(controls.googleSearch);

  if (model.uiControls?.length) {
    const context = { isEditMode, hasImageInputs };
    Object.assign(
      out,
      normalizeModelUiControlValues(
        model,
        controls.modelParams || initModelUiControlValues(model, context),
        context,
      ),
    );
  }

  return out;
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
  const settings = getEffectiveModelSettings(model, controls.channel, isEditMode);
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

/**
 * Shared generation orchestration for Edit and Generate (no DOM / React).
 * selection → 8px round → optional ratio coercion → (Edit) capture → size
 * adapt → payload → generate. Returns result URLs + bounds for placement.
 */
export async function runGeneration(
  input: RunGenerationInput,
): Promise<GenerationResult> {
  const { model, isCancelled, isEditMode, snapRatio } = input;
  const controls = input.controls || {};
  const settings = getEffectiveModelSettings(
    model,
    controls.channel,
    isEditMode,
  );
  const caps = settings.capabilities;
  const providerKey = model.providerId || model.provider;

  if (!isProviderEnabled(providerKey)) {
    throw new Error(t("error_provider_disabled") + ` (${model.provider})`);
  }

  const prompt = input.prompt;
  if (!prompt.trim()) {
    throw new Error(t("error_no_prompt"));
  }

  const refImages = input.referenceImages || [];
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

  const sdkBridge =
    input.sdkGenerationBridge ?? getDefaultSdkGenerationBridge();
  if (!getSdkGenerationBinding(model.id) || !sdkBridge.supports(model.id)) {
    throw new AiRuntimeError(
      "sdk_binding_missing",
      `Registered Photoshop model has no SDK binding: ${model.id}`,
    );
  }
  await sdkBridge.assertCanSubmit?.(model.id);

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

  const targetDocumentId = input.targetDocumentId;
  const targetDocumentSize = input.targetDocumentSize;
  const readBounds = () =>
    targetDocumentSize
      ? getSelectionBounds(targetDocumentId, targetDocumentSize)
      : getSelectionBounds(targetDocumentId);
  let bounds = await readBounds();
  let isAutoSelectAll = false;
  const clearAutoSelection = async () => {
    if (!isAutoSelectAll) return;
    isAutoSelectAll = false;
    try {
      await clearSelection(targetDocumentId);
    } catch (error) {
      console.warn("[Generate] Failed to clear auto-created selection:", error);
    }
  };
  if (!bounds) {
    isAutoSelectAll = true;
    try {
      if (targetDocumentSize) {
        await selectAll(targetDocumentId, targetDocumentSize);
      } else {
        await selectAll(targetDocumentId);
      }
      bounds = await readBounds();
      if (!bounds) {
        throw new Error(t("error_no_selection"));
      }
    } catch (error) {
      await clearAutoSelection();
      throw error;
    }
  }

  const rawWidth = Math.max(1, bounds.width);
  const rawHeight = Math.max(1, bounds.height);
  let width = Math.max(8, Math.round(bounds.width / 8) * 8);
  let height = Math.max(8, Math.round(bounds.height / 8) * 8);
  let resolvedAspectRatio = preflightRatios
    ? findClosestRatio(rawWidth, rawHeight, preflightRatios)?.ratioStr
    : undefined;

  let selectionImage: string | null = null;
  let registrationReference: RegistrationFrame | null = null;

  try {
    if (snapRatio) {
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
        if (expanded.width <= docSize.width) {
          if (newLeft < 0) newLeft = 0;
          else if (newLeft + expanded.width > docSize.width)
            newLeft = docSize.width - expanded.width;
        }
        if (expanded.height <= docSize.height) {
          if (newTop < 0) newTop = 0;
          else if (newTop + expanded.height > docSize.height)
            newTop = docSize.height - expanded.height;
        }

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
        const reread = await readBounds();
        if (!reread) {
          throw new Error(t("error_capture_selection_failed"));
        }
        bounds = reread;
        width = Math.round(bounds.width);
        height = Math.round(bounds.height);
      }
    }

    if (isEditMode) {
      const registrationProfile = resolveRegistrationQuality(
        input.registrationQuality,
      );
      try {
        const capture = targetDocumentSize
          ? await getSelectionCapture(
              model.maxInputImageDimension,
              registrationProfile.frameMaxEdge,
              targetDocumentId,
              targetDocumentSize,
            )
          : await getSelectionCapture(
              model.maxInputImageDimension,
              registrationProfile.frameMaxEdge,
              targetDocumentId,
            );
        selectionImage = capture.base64;
        registrationReference = capture.registrationReference;
        if (!selectionImage) {
          throw new Error(t("error_capture_selection_failed"));
        }
      } catch (selErr) {
        console.error("Selection capture failed:", selErr);
        throw new Error(t("error_capture_selection_failed"));
      }
      if (!registrationReference) {
        registrationReference = await captureActiveRegistrationReference(
          bounds,
          registrationProfile.frameMaxEdge,
          targetDocumentId,
        );
      }
    }
  } catch (error) {
    await clearAutoSelection();
    throw error;
  }

  await clearAutoSelection();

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

  let quantity = 1;
  let quantityPrefix = "";
  if (caps.multi_image) {
    const maxQuantity = Number(caps.maxImages || caps.maxMultiImage || 4);
    quantity = Math.min(
      maxQuantity,
      Math.max(1, Number(controls.quantity ?? 1)),
    );
    if (quantity > 1) {
      quantityPrefix = t("prompt_generate_x_images").replace(
        "{0}",
        String(quantity),
      );
    }
  }

  const standardOptions: GenerateOptions = {
    prompt,
    width: adapted.width,
    height: adapted.height,
    selectionImage,
    referenceImages: refImages,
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
      Boolean(selectionImage || refImages.length > 0),
    ),
    ...(resolvedAspectRatio ? { resolvedAspectRatio } : {}),
  });

  if (!isProviderEnabled(providerKey)) {
    throw new Error(t("error_provider_disabled") + ` (${model.provider})`);
  }
  input.onPrepared?.(bounds, registrationReference);
  const resultUrls = await sdkBridge.generate({
    legacyModelId: model.id,
    payload,
    requestId:
      input.requestId?.trim() || `${model.id}-${Date.now().toString(36)}`,
    isCancelled,
    onPending: input.onPending,
  });
  if (!resultUrls || resultUrls.length === 0) {
    throw new Error(t("error_no_images"));
  }

  return { resultUrls, bounds, prompt, registrationReference };
}
