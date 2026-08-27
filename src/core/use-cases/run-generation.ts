import type { CancelCheck, GenerateOptions, Model } from "../types";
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
import { getApiKey, isProviderEnabled } from "../../infrastructure/storage";
import { t } from "../../i18n";
import { captureActiveRegistrationReference } from "../../photoshop/queries/registration";
import {
  resolveRegistrationQuality,
  type RegistrationFrame,
  type RegistrationQuality,
} from "../registration";
import { getEffectiveModelSettings } from "../models/model-channel";
import {
  getDefaultSdkGenerationBridge,
  getSdkGenerationBinding,
  type SdkGenerationBridge,
} from "../../infrastructure/ai-sdk";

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
  guidance?: number;
  maxSize?: number;
  googleSearch?: boolean;
  grsaiModel?: string;
  grsaiResolution?: string;
  grsaiGptVersion?: string;
  quantity?: number;
}

export interface RunGenerationInput {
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
  if (caps.guidance) out.guidance = Number(controls.guidance ?? 3.5);
  if (caps.max_size_input) out.maxSize = Number(controls.maxSize ?? 2048);
  if (caps.resolution)
    out.resolution =
      controls.resolution || (defaults.resolution as string) || "2K";
  if (caps.quality) out.quality = controls.qualityHigh ? "high" : "basic";
  if (caps.quality_select) out.quality = controls.qualitySelect || "auto";
  if (caps.google_search) out.googleSearch = Boolean(controls.googleSearch);
  if (caps.grsai_model_selector)
    out.grsaiModel =
      controls.grsaiModel ||
      (defaults.grsaiModel as string) ||
      "nano-banana-pro";
  if (caps.grsai_resolution)
    out.grsaiResolution =
      controls.grsaiResolution || (defaults.grsaiResolution as string) || "2K";
  if (caps.grsai_gpt_version)
    out.grsaiGptVersion = controls.grsaiGptVersion || "gpt-image-1.5";

  return out;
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

  let bounds = await getSelectionBounds();
  let isAutoSelectAll = false;
  if (!bounds) {
    await selectAll();
    bounds = await getSelectionBounds();
    isAutoSelectAll = true;
    if (!bounds) {
      throw new Error(t("error_no_selection"));
    }
  }

  let width = Math.round(bounds.width / 8) * 8;
  let height = Math.round(bounds.height / 8) * 8;

  if (snapRatio) {
    // Edit gates model-specific ratios behind `useModelRatios`; Generate (text-to-image)
    // always prefers the model's own ratio list when present (matches original generate_tab.js).
    const useSupportedRatios = isEditMode
      ? caps.useModelRatios === true
      : true;
    const ratioList =
      useSupportedRatios &&
      Array.isArray(settings.supportedRatios) &&
      settings.supportedRatios.length > 0
        ? settings.supportedRatios
        : null;
    const closest = findClosestRatio(width, height, ratioList);
    if (closest) {
      const expanded = expandToRatio(width, height, closest.ratio);
      const centerX = bounds.left + bounds.width / 2;
      const centerY = bounds.top + bounds.height / 2;
      let newLeft = Math.round(centerX - expanded.width / 2);
      let newTop = Math.round(centerY - expanded.height / 2);

      // Clamp to document bounds by shifting (not cropping) the expanded
      // selection. Only skip clamping when the expanded size itself exceeds
      // the document dimension — that means it's effectively a full-canvas
      // selection and centering is intentional.
      const docSize = getDocumentSize();
      if (docSize) {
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
      }

      try {
        await setSelection(
          newTop,
          newLeft,
          newTop + expanded.height,
          newLeft + expanded.width,
        );
        const reread = await getSelectionBounds();
        if (reread) {
          bounds = reread;
          width = Math.round(bounds.width);
          height = Math.round(bounds.height);
        }
      } catch (e) {
        console.warn("Auto adjust selection failed:", e);
      }
    }
  }

  let selectionImage: string | null = null;
  let registrationReference: RegistrationFrame | null = null;
  if (isEditMode) {
    const registrationProfile = resolveRegistrationQuality(
      input.registrationQuality,
    );
    try {
      const capture = await getSelectionCapture(
        model.maxInputImageDimension,
        registrationProfile.frameMaxEdge,
      );
      selectionImage = capture.base64;
      registrationReference = capture.registrationReference;
    } catch (selErr) {
      console.warn("Selection capture warning:", selErr);
    }
    if (!registrationReference) {
      registrationReference = await captureActiveRegistrationReference(
        bounds,
        registrationProfile.frameMaxEdge,
      );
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

  if (isAutoSelectAll) {
    try {
      await clearSelection();
    } catch (e) {
      console.warn("[Generate] Failed to clear auto-created selection:", e);
    }
  }

  const standardOptions: GenerateOptions = {
    prompt,
    width: adapted.width,
    height: adapted.height,
    selectionImage,
    referenceImages: input.referenceImages || [],
    isEditMode,
    quantity,
    quantityPrefix,
    watermark: false,
  };

  const payload = model.createPayload({
    ...standardOptions,
    ...collectModelOptions(model, controls, isEditMode),
  });

  const sdkBridge =
    input.sdkGenerationBridge ??
    (getSdkGenerationBinding(model.id)
      ? getDefaultSdkGenerationBridge()
      : undefined);
  let resultUrls: string[];
  if (sdkBridge?.supports(model.id)) {
    resultUrls = await sdkBridge.generate({
      legacyModelId: model.id,
      payload,
      requestId:
        input.requestId?.trim() || `${model.id}-${Date.now().toString(36)}`,
      isCancelled,
    });
  } else {
    const apiKey = await getApiKey(providerKey);
    if (!apiKey) {
      throw new Error(t("error_no_api_key") + ` (${model.provider})`);
    }
    resultUrls = await model.generate(payload, apiKey, isCancelled);
  }
  if (!resultUrls || resultUrls.length === 0) {
    throw new Error(t("error_no_images"));
  }

  return { resultUrls, bounds, prompt, registrationReference };
}
