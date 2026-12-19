import type { Model } from "../../core/types";
import type { LangCode } from "../../i18n";
import type { EditControls } from "../../features/edit/use-cases/run-edit-generation";
import { getEffectiveModelSettings } from "../../core/models/model-channel";
import { collectModelOptions } from "../../core/models/model-ui-controls";
import { getManifestEntryById } from "./model-manifest";

/** Matches Henji-AI's default USD -> CNY display conversion rate. */
export const DEFAULT_USD_TO_CNY_RATE = 6.77;

export interface ModelPriceEstimate {
  text: string;
  title: string;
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

/**
 * Compute an offline live price estimate for an SDK-backed model using the
 * exact `pricing.calculator` embedded in its `@henjicc/ai-sdk` pack.
 * Displays CNY (`¥`) in Chinese UI and USD (`$`) in English UI, at most 2 decimals.
 */
export async function estimateModelPrice(options: {
  model: Model;
  controls: EditControls;
  isEditMode: boolean;
  refImageCount: number;
  language?: LangCode;
}): Promise<ModelPriceEstimate | null> {
  const {
    model,
    controls,
    isEditMode,
    refImageCount,
    language = "zh",
  } = options;
  const settings = getEffectiveModelSettings(
    model,
    controls.channel,
    isEditMode,
  );
  const entry = getManifestEntryById(model.id);
  const pricing = entry?.sdkModel.pricing;
  const hasCalculator = typeof pricing?.calculator === "function";
  const hasFixed =
    typeof pricing?.fixed === "number" &&
    Number.isFinite(pricing.fixed) &&
    pricing.fixed >= 0;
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
      });

      const sdkParams = await entry.toSdkParams(payload);
      rawEstimate = pricing.calculator!(
        sdkParams as Parameters<NonNullable<typeof pricing.calculator>>[0],
      );
    } else {
      rawEstimate = pricing.fixed!;
    }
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
      pricing.estimateMode === "unit" && pricing.estimateUnit
        ? `/${pricing.estimateUnit}`
        : "";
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
  } catch {
    return null;
  }
}
