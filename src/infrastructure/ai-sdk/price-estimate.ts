import type { Model } from "../../core/types";
import type { LangCode } from "../../i18n";
import { ModelManager } from "../../core/models/model-manager";
import { initControls } from "../../core/models/init-controls";
import { getEffectiveModelSettings } from "../../core/models/model-channel";
import {
  collectModelOptions,
  type GenControls,
} from "../../core/models/model-ui-controls";
import {
  layerDecompositionParams,
  SDK_LAYER_MODELS,
} from "./layer-decomposition-models";
import { getManifestEntryById } from "./model-manifest";
import { getSdkPackByModelId } from "./model-packs";
import { upscaleDefaults } from "./upscale-models";

/** Matches Henji-AI's default USD -> CNY display conversion rate. */
export const DEFAULT_USD_TO_CNY_RATE = 6.77;

export interface ModelPriceEstimate {
  text: string;
  title: string;
}

export interface ModelPriceEstimateInput {
  model: Model;
  controls: GenControls;
  isEditMode: boolean;
  refImageCount: number;
  language?: LangCode;
  count?: number;
}

export interface ErasePriceEstimateInput {
  modelId: string;
  options?: Record<string, string>;
  language?: LangCode;
  count?: number;
}

const MIN_ESTIMATE_COUNT = 1;
const MAX_ESTIMATE_COUNT = 6;
const PER_IMAGE_UNIT_PATTERN = /^(张|images?|img)$/i;

function clampEstimateCount(count: number | undefined): number {
  if (typeof count !== "number" || !Number.isFinite(count)) {
    return MIN_ESTIMATE_COUNT;
  }
  return Math.max(
    MIN_ESTIMATE_COUNT,
    Math.min(MAX_ESTIMATE_COUNT, Math.round(count)),
  );
}

function resolveMultiCountFormatOptions(
  pricing: PricingMetadataLike,
  count: number,
): { unitSuffixOverride?: string } | undefined {
  if (count <= 1) return undefined;
  if (
    pricing.estimateMode === "unit" &&
    pricing.estimateUnit &&
    PER_IMAGE_UNIT_PATTERN.test(pricing.estimateUnit.trim())
  ) {
    return { unitSuffixOverride: "" };
  }
  return undefined;
}

function roundToTwoDecimals(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const abs = Math.abs(value);
  if (abs < 0.005) return 0;
  const rounded =
    abs < 1e15
      ? Number(`${Math.round(Number(`${abs}e2`))}e-2`)
      : Math.round(abs * 100) / 100;
  return value < 0 ? -rounded : rounded;
}

/**
 * Format a numeric amount in the target currency with at most 2 decimal places
 * (e.g. `¥0.06`, `¥0.2`, `$0.01`, or `< ¥0.01` for positive sub-cent values).
 */
export function formatCurrencyAmount(
  amount: number,
  sourceCurrency: string | undefined,
  language: LangCode,
  usdToCnyRate = DEFAULT_USD_TO_CNY_RATE,
): { symbol: string; valueText: string; isSubCent: boolean } | null {
  if (!Number.isFinite(amount) || amount < 0) return null;

  const isSourceCny = sourceCurrency === "¥";
  const isSourceUsd = !sourceCurrency || sourceCurrency === "$";
  const wantCny = language === "zh";

  let converted = amount;
  let symbol = sourceCurrency || "$";

  if (isSourceCny || isSourceUsd) {
    if (wantCny) {
      symbol = "¥";
      if (isSourceUsd) converted = amount * usdToCnyRate;
    } else {
      symbol = "$";
      if (isSourceCny) converted = amount / usdToCnyRate;
    }
  }

  if (converted === 0) {
    return { symbol, valueText: `${symbol}0`, isSubCent: false };
  }

  const rounded = roundToTwoDecimals(converted);
  if (rounded === 0) {
    return { symbol, valueText: `< ${symbol}0.01`, isSubCent: true };
  }

  const compact = String(Number(rounded.toFixed(2)));
  return { symbol, valueText: `${symbol}${compact}`, isSubCent: false };
}

interface PricingMetadataLike {
  currency?: string;
  estimateMode?: string;
  estimateUnit?: string;
  estimateKind?: string;
  description?: string;
  fixed?: number;
  calculator?: (params: Record<string, unknown>) => number;
  mediaContext?: ReadonlyArray<{
    targetParam: string;
    metric?: string;
    multiplier?:
      | { kind: "fixed"; value: number; exponent?: number }
      | {
          kind: "parameter";
          paramId: string;
          fallback: number;
          exponent?: number;
        };
  }>;
}

function formatPricingEstimate(
  rawEstimate: number,
  pricing: PricingMetadataLike,
  language: LangCode,
  options?: { unitSuffixOverride?: string },
): ModelPriceEstimate | null {
  if (
    typeof rawEstimate !== "number" ||
    !Number.isFinite(rawEstimate) ||
    rawEstimate < 0
  ) {
    return null;
  }

  const formatted = formatCurrencyAmount(
    rawEstimate,
    pricing.currency,
    language,
  );
  if (!formatted) return null;

  const unitSuffix =
    options?.unitSuffixOverride ??
    (pricing.estimateMode === "unit" && pricing.estimateUnit
      ? `/${pricing.estimateUnit}`
      : "");
  const prefix = formatted.isSubCent
    ? ""
    : pricing.estimateKind === "upper-bound"
      ? "≤ "
      : "≈ ";
  const text = `${prefix}${formatted.valueText}${unitSuffix}`;
  const title = pricing.description
    ? `${text} · ${pricing.description}`
    : text;
  return { text, title };
}

function readPricingFixedOrCalc(
  pricing: PricingMetadataLike | undefined,
): { hasCalculator: boolean; hasFixed: boolean } {
  const hasCalculator = typeof pricing?.calculator === "function";
  const hasFixed =
    typeof pricing?.fixed === "number" &&
    Number.isFinite(pricing.fixed) &&
    pricing.fixed >= 0;
  return { hasCalculator, hasFixed };
}

function applyMegapixelMediaContext(
  calcParams: Record<string, unknown>,
  pricing: PricingMetadataLike,
  inputMegapixels: number,
): void {
  if (!Array.isArray(pricing.mediaContext)) return;
  for (const ctx of pricing.mediaContext) {
    if (ctx.metric !== "megapixels" || !ctx.targetParam) continue;
    let factor = 1;
    if (ctx.multiplier?.kind === "fixed") {
      factor = ctx.multiplier.value;
    } else if (ctx.multiplier?.kind === "parameter") {
      const rawVal = calcParams[ctx.multiplier.paramId];
      const numeric =
        typeof rawVal === "number"
          ? rawVal
          : typeof rawVal === "string"
            ? Number(rawVal.replace(/x$/i, ""))
            : Number.NaN;
      factor =
        Number.isFinite(numeric) && numeric > 0
          ? numeric
          : ctx.multiplier.fallback;
    }
    const exponent = ctx.multiplier?.exponent ?? 1;
    calcParams[ctx.targetParam] = inputMegapixels * Math.pow(factor, exponent);
  }
}

async function computeRawModelPrice(options: {
  model: Model;
  controls: GenControls;
  isEditMode: boolean;
  refImageCount: number;
}): Promise<{ rawEstimate: number; pricing: PricingMetadataLike } | null> {
  const { model, controls, isEditMode, refImageCount } = options;
  const settings = getEffectiveModelSettings(
    model,
    controls.channel,
    isEditMode,
    isEditMode || refImageCount > 0,
  );
  const entry = getManifestEntryById(model.id);
  const pricing = entry?.sdkModel.pricing as PricingMetadataLike | undefined;
  const { hasCalculator, hasFixed } = readPricingFixedOrCalc(pricing);
  if (!entry || !pricing || (!hasCalculator && !hasFixed)) {
    return null;
  }

  try {
    let rawEstimate: number;
    if (hasCalculator) {
      const dummyRefCount = Math.max(
        0,
        Math.min(refImageCount, settings.maxRefImages ?? refImageCount),
      );
      const dummyRefs = Array.from(
        { length: dummyRefCount },
        (_, i) => `https://estimate.local/ref_${i}.png`,
      );
      const collected = collectModelOptions(
        model,
        controls,
        isEditMode,
        isEditMode || dummyRefCount > 0,
      );
      const payload = model.createPayload({
        prompt: "preview",
        width: 1024,
        height: 1024,
        isEditMode,
        selectionImage: isEditMode
          ? "https://estimate.local/selection.png"
          : undefined,
        referenceImages: dummyRefs,
        ...collected,
        quantity: 1,
      });

      const sdkParams = await entry.toSdkParams(payload);
      rawEstimate = pricing.calculator!(sdkParams as Record<string, unknown>);
    } else {
      rawEstimate = pricing.fixed!;
    }
    return { rawEstimate, pricing };
  } catch {
    return null;
  }
}

/**
 * Compute an offline live price estimate for an SDK-backed model using the
 * exact `pricing.calculator` embedded in its `@henjicc/ai-sdk` pack.
 * Displays CNY (`¥`) in Chinese UI and USD (`$`) in English UI, at most 2 decimals.
 */
export async function estimateModelPrice(
  options: ModelPriceEstimateInput,
): Promise<ModelPriceEstimate | null> {
  const { language = "zh", count, ...rest } = options;
  const effectiveCount = clampEstimateCount(count);
  const computed = await computeRawModelPrice(rest);
  if (!computed) return null;
  return formatPricingEstimate(
    computed.rawEstimate * effectiveCount,
    computed.pricing,
    language,
    resolveMultiCountFormatOptions(computed.pricing, effectiveCount),
  );
}

/**
 * Compute an offline live price estimate for Outpaint:
 * - Native outpaint models (e.g. `fal-image-apps-v2-outpaint`): target megapixels × `$0.035/MP` (× calls).
 * - General cloud edit models: single edit-mode estimate × `totalCalls`.
 * - Local ComfyUI workflows or zero-call plans: returns `null`.
 */
export async function estimateOutpaintPrice(options: {
  modelId: string;
  targetWidth?: number;
  targetHeight?: number;
  totalCalls?: number;
  controls?: GenControls;
  model?: Model;
  language?: LangCode;
}): Promise<ModelPriceEstimate | null> {
  const {
    modelId,
    targetWidth,
    targetHeight,
    totalCalls,
    controls,
    language = "zh",
  } = options;
  if (totalCalls !== undefined && totalCalls <= 0) {
    return null;
  }
  const calls =
    typeof totalCalls === "number" && Number.isFinite(totalCalls)
      ? Math.max(1, Math.round(totalCalls))
      : 1;

  const entry = getManifestEntryById(modelId);
  if (entry?.usage === "outpaint") {
    const pricing = entry.sdkModel.pricing as PricingMetadataLike | undefined;
    const { hasCalculator, hasFixed } = readPricingFixedOrCalc(pricing);
    if (!pricing || (!hasCalculator && !hasFixed)) return null;
    try {
      const unitRate = hasCalculator ? pricing.calculator!({}) : pricing.fixed!;
      const hasTargetDims =
        typeof targetWidth === "number" &&
        typeof targetHeight === "number" &&
        Number.isFinite(targetWidth) &&
        Number.isFinite(targetHeight) &&
        targetWidth > 0 &&
        targetHeight > 0;
      if (hasTargetDims) {
        const targetMp = (targetWidth * targetHeight) / 1_000_000;
        return formatPricingEstimate(
          unitRate * targetMp * calls,
          pricing,
          language,
          { unitSuffixOverride: "" },
        );
      }
      return formatPricingEstimate(unitRate * calls, pricing, language);
    } catch {
      return null;
    }
  }

  const model =
    options.model ??
    ModelManager.getModel(modelId) ??
    ModelManager.getAllModels().find((m) => m.id === modelId);
  if (!model) return null;
  if ((model.providerId || model.provider).toLowerCase() === "comfyui") {
    return null;
  }

  const defaultControls = initControls(model, true, true);
  const effectiveControls: GenControls = {
    ...defaultControls,
    ...(controls ?? {}),
  };
  const computed = await computeRawModelPrice({
    model,
    controls: effectiveControls,
    isEditMode: true,
    refImageCount: 0,
  });
  if (!computed) return null;
  return formatPricingEstimate(
    computed.rawEstimate * calls,
    computed.pricing,
    language,
    { unitSuffixOverride: "" },
  );
}

/** Compute an offline live price estimate for an AI Erase tool model. */
export function estimateErasePrice(
  options: ErasePriceEstimateInput,
): ModelPriceEstimate | null {
  const {
    modelId,
    options: eraseOptions,
    language = "zh",
    count,
  } = options;
  const effectiveCount = clampEstimateCount(count);
  const pack = getSdkPackByModelId(modelId);
  const pricing = pack?.models[0]?.pricing as PricingMetadataLike | undefined;
  const { hasCalculator, hasFixed } = readPricingFixedOrCalc(pricing);
  if (!pricing || (!hasCalculator && !hasFixed)) return null;

  try {
    const singleRawEstimate = hasCalculator
      ? pricing.calculator!({ ...(eraseOptions ?? {}) })
      : pricing.fixed!;
    return formatPricingEstimate(
      singleRawEstimate * effectiveCount,
      pricing,
      language,
      resolveMultiCountFormatOptions(pricing, effectiveCount),
    );
  } catch {
    return null;
  }
}

/**
 * Compute an offline live price estimate for an AI Upscale tool model.
 * Uses the active document megapixels when available (defaulting to 1 MP).
 */
export function estimateUpscalePrice(options: {
  modelId: string;
  params?: Record<string, string | number | boolean>;
  language?: LangCode;
  inputMegapixels?: number;
}): ModelPriceEstimate | null {
  const {
    modelId,
    params,
    language = "zh",
    inputMegapixels,
  } = options;
  const pack = getSdkPackByModelId(modelId);
  const pricing = pack?.models[0]?.pricing as PricingMetadataLike | undefined;
  const { hasCalculator, hasFixed } = readPricingFixedOrCalc(pricing);
  if (!pricing || (!hasCalculator && !hasFixed)) return null;

  try {
    let rawEstimate: number;
    if (hasCalculator) {
      let defaults: Record<string, unknown> = {};
      try {
        defaults = { ...upscaleDefaults(modelId) };
      } catch {
        defaults = {};
      }
      const calcParams: Record<string, unknown> = {
        ...defaults,
        ...(params ?? {}),
      };
      const baseMp =
        typeof inputMegapixels === "number" &&
        Number.isFinite(inputMegapixels) &&
        inputMegapixels > 0
          ? inputMegapixels
          : 1;
      applyMegapixelMediaContext(calcParams, pricing, baseMp);
      rawEstimate = pricing.calculator!(calcParams);
    } else {
      rawEstimate = pricing.fixed!;
    }
    return formatPricingEstimate(rawEstimate, pricing, language);
  } catch {
    return null;
  }
}

/**
 * Compute an offline live price estimate for a Layer Decomposition model.
 * For dynamic-layer-count models whose SDK calculator returns NaN for total
 * cost, derives the exact per-layer unit price from the same SDK calculator.
 */
export function estimateLayerDecompositionPrice(options: {
  modelId: string;
  size: string;
  language?: LangCode;
}): ModelPriceEstimate | null {
  const { modelId, size, language = "zh" } = options;
  const entry = getManifestEntryById(modelId);
  const pricing = entry?.sdkModel.pricing as PricingMetadataLike | undefined;
  const { hasCalculator, hasFixed } = readPricingFixedOrCalc(pricing);
  if (!entry || !pricing || (!hasCalculator && !hasFixed)) return null;

  const layerModel = SDK_LAYER_MODELS.find(
    (item) => item.sdkModelId === entry.sdkModelId,
  );
  if (!layerModel) return null;

  const effectiveSize = layerModel.sizes.includes(size)
    ? size
    : (layerModel.sizes[0] ?? "auto");

  try {
    if (hasCalculator) {
      const sdkParams = layerDecompositionParams(entry.sdkModelId, {
        _layerDecomposition: true,
        prompt: "preview",
        size: effectiveSize,
        _imagesToUpload: ["https://estimate.local/doc.png"],
      });
      if (sdkParams) {
        const direct = pricing.calculator!(sdkParams as Record<string, unknown>);
        const directFormatted = formatPricingEstimate(
          direct,
          pricing,
          language,
        );
        if (directFormatted) return directFormatted;
      }

      // Dynamic-layer-count structured models (e.g. Seedream 5.5) return NaN
      // for total cost; derive exact per-layer unit cost via the same SDK pricing table.
      const resParam = entry.sdkModel.params.find(
        (param) =>
          /resolution/i.test(param.id) &&
          "options" in param &&
          Array.isArray(param.options),
      );
      const fallbackRes =
        effectiveSize === "auto" ? "2K" : effectiveSize;
      const resOptions =
        resParam && "options" in resParam && Array.isArray(resParam.options)
          ? resParam.options.map((opt) => String(opt.value))
          : [];
      const resolvedRes =
        resOptions.includes(fallbackRes)
          ? fallbackRes
          : typeof resParam?.default === "string"
            ? resParam.default
            : fallbackRes;
      const perLayerRaw = pricing.calculator!({
        [layerModel.modeParam]: "generate",
        ...(resParam ? { [resParam.id]: resolvedRes } : {}),
      });
      return formatPricingEstimate(perLayerRaw, pricing, language, {
        unitSuffixOverride: language === "zh" ? "/层" : "/layer",
      });
    }

    return formatPricingEstimate(pricing.fixed!, pricing, language);
  } catch {
    return null;
  }
}
