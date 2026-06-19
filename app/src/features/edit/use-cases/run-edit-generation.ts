import type { CancelCheck, GenerateOptions, Model } from "../../../core/types";
import {
  getSelectionBounds,
  getSelectionBase64,
  type SelectionBounds,
} from "../../../photoshop/queries/selection";
import {
  setSelection,
  selectAll,
  clearSelection,
} from "../../../photoshop/commands/selection";
import { adaptSizeForApi } from "../../../shared/utils";
import {
  findClosestRatio,
  expandToRatio,
  calculateAutoSizeDimensions,
} from "../../../shared/utils/size";
import { getApiKey, isAdjustRatioEnabled } from "../../../infrastructure/storage";
import { t } from "../../../i18n";

/**
 * Capability-driven control values collected from the panel UI. Only the values
 * relevant to the selected model's capabilities are consumed (mirrors the
 * original generate.js mapping, moved into the use-case layer).
 */
export interface EditControls {
  optimizePrompt?: string;
  autoSizeMode?: "2K" | "4K" | null;
  resolution?: "1K" | "2K" | "4K";
  /** capabilities.quality: 2K→basic, 4K→high (UI passes the 4K toggle here). */
  qualityHigh?: boolean;
  qualitySelect?: string;
  negativePrompt?: string;
  steps?: number;
  guidance?: number;
  maxSize?: number;
  googleSearch?: boolean;
  grsaiModel?: string;
  grsaiResolution?: "1K" | "2K" | "4K";
  grsaiGptVersion?: string;
  quantity?: number;
}

export interface EditGenerationInput {
  model: Model;
  prompt: string;
  referenceImages?: string[];
  controls?: EditControls;
  isCancelled?: CancelCheck;
}

export interface EditGenerationResult {
  resultUrls: string[];
  /** Selection bounds at generation time (used to place results back). */
  bounds: SelectionBounds;
  prompt: string;
}

/** Build model-specific options from capabilities + UI control values. */
function collectModelOptions(
  model: Model,
  controls: EditControls,
): Partial<GenerateOptions> {
  const caps = model.capabilities;
  const out: Partial<GenerateOptions> = {};

  if (caps.optimize_prompt) {
    out.optimizePrompt = controls.optimizePrompt || "disabled";
  }
  if (caps.negative_prompt) {
    out.negativePrompt = controls.negativePrompt || "";
  }
  if (caps.steps) {
    out.steps = Number(controls.steps ?? 30);
  }
  if (caps.guidance) {
    out.guidance = Number(controls.guidance ?? 3.5);
  }
  if (caps.max_size_input) {
    out.maxSize = Number(controls.maxSize ?? 2048);
  }
  if (caps.resolution) {
    out.resolution = controls.resolution || "2K";
  }
  if (caps.quality) {
    // Reuses resolution row: 2K→basic, 4K→high
    out.quality = controls.qualityHigh ? "high" : "basic";
  }
  if (caps.quality_select) {
    out.quality = controls.qualitySelect || "auto";
  }
  if (caps.google_search) {
    out.googleSearch = Boolean(controls.googleSearch);
  }
  if (caps.grsai_model_selector) {
    out.grsaiModel = controls.grsaiModel || "nano-banana-pro";
  }
  if (caps.grsai_resolution) {
    out.grsaiResolution = controls.grsaiResolution || "2K";
  }
  if (caps.grsai_gpt_version) {
    out.grsaiGptVersion = controls.grsaiGptVersion || "gpt-image-1.5";
  }

  return out;
}

/**
 * Edit Tab generation orchestration (no DOM / React).
 *
 * selection → 8px round → ratio coercion → selection capture → size adapt →
 * payload → generate. Returns result URLs + the bounds to place them back into.
 * Placement itself happens on the UI (thumbnail click), as in the original.
 */
export async function runEditGeneration(
  input: EditGenerationInput,
): Promise<EditGenerationResult> {
  const { model, isCancelled } = input;
  const controls = input.controls || {};

  const prompt = input.prompt;
  if (!prompt.trim()) {
    throw new Error(t("error_no_prompt"));
  }

  // 1. Selection bounds (auto select-all fallback)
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

  // 2. Ratio coercion (forced by model, or user-enabled)
  const forceRatio = model.capabilities?.forceRatioLimit === true;
  const adjustRatioEnabled = forceRatio || isAdjustRatioEnabled();

  if (adjustRatioEnabled) {
    const ratioList =
      model.capabilities?.useModelRatios === true &&
      Array.isArray(model.supportedRatios) &&
      model.supportedRatios.length > 0
        ? model.supportedRatios
        : null;
    const closest = findClosestRatio(width, height, ratioList);
    if (closest) {
      const expanded = expandToRatio(width, height, closest.ratio);
      const centerX = bounds.left + bounds.width / 2;
      const centerY = bounds.top + bounds.height / 2;
      const newLeft = Math.round(centerX - expanded.width / 2);
      const newTop = Math.round(centerY - expanded.height / 2);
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

  // 3. Capture the selection image
  let selectionImage: string | null = null;
  try {
    selectionImage = await getSelectionBase64();
  } catch (selErr) {
    console.warn("Selection capture warning:", selErr);
  }

  // 4. API key
  const providerKey = model.providerId || model.provider;
  const apiKey = await getApiKey(providerKey);
  if (!apiKey) {
    throw new Error(t("error_no_api_key") + ` (${model.provider})`);
  }

  // 5. Auto-size scaling (2K/4K)
  if (model.capabilities.auto_size && controls.autoSizeMode) {
    const dims = calculateAutoSizeDimensions(
      width,
      height,
      controls.autoSizeMode,
    );
    width = dims.width;
    height = dims.height;
  }

  const adapted = adaptSizeForApi(width, height);

  // 6. Quantity (multi-image models)
  let quantity = 1;
  let quantityPrefix = "";
  if (model.capabilities.multi_image) {
    quantity = Number(controls.quantity ?? 1);
    if (quantity > 1) {
      quantityPrefix = t("prompt_generate_x_images").replace(
        "{0}",
        String(quantity),
      );
    }
  }

  // Clear the auto-created select-all before generation, like the original.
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
    isEditMode: true,
    quantity,
    quantityPrefix,
    watermark: false,
  };

  const payload = model.createPayload({
    ...standardOptions,
    ...collectModelOptions(model, controls),
  });

  const resultUrls = await model.generate(payload, apiKey, isCancelled);

  if (!resultUrls || resultUrls.length === 0) {
    throw new Error(t("error_no_images"));
  }

  return { resultUrls, bounds, prompt };
}
