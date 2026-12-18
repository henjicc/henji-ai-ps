import type { Model } from "../../core/types";
import type { EditControls } from "../../features/edit/use-cases/run-edit-generation";
import { getEffectiveModelSettings } from "../../core/models/model-channel";
import { getManifestEntryById } from "./model-manifest";

export interface ModelPriceEstimate {
  text: string;
  title: string;
}

function formatAmount(amount: number, currency: string): string {
  if (!Number.isFinite(amount) || amount < 0) return "";
  if (amount === 0) return `${currency}0`;
  if (amount < 0.01) {
    const fixed = amount.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
    return `${currency}${fixed}`;
  }
  if (amount < 1) {
    const fixed = amount.toFixed(4).replace(/0+$/, "");
    const parts = fixed.split(".");
    const decimals = parts[1] ?? "";
    return `${currency}${decimals.length < 2 ? amount.toFixed(2) : fixed}`;
  }
  return `${currency}${amount.toFixed(2)}`;
}

/**
 * Compute an offline live price estimate for an SDK-backed model using the
 * exact `pricing.calculator` embedded in its `@henjicc/ai-sdk` pack.
 */
export async function estimateModelPrice(options: {
  model: Model;
  controls: EditControls;
  isEditMode: boolean;
  refImageCount: number;
}): Promise<ModelPriceEstimate | null> {
  const { model, controls, isEditMode, refImageCount } = options;
  const settings = getEffectiveModelSettings(
    model,
    controls.channel,
    isEditMode,
  );
  const entry = getManifestEntryById(model.id);
  const pricing = entry?.sdkModel.pricing;
  if (!entry || !pricing || typeof pricing.calculator !== "function") {
    return null;
  }

  try {
    const dummyRefCount = Math.max(
      0,
      Math.min(refImageCount, settings.maxRefImages ?? refImageCount),
    );
    const dummyRefs = Array.from(
      { length: dummyRefCount },
      (_, i) => `https://estimate.local/ref_${i}.png`,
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
      channel: settings.channel?.id,
      resolution: controls.resolution,
      qualityHigh: controls.qualityHigh,
      qualitySelect: controls.qualitySelect,
      quantity: controls.quantity,
      steps: controls.steps,
      maxSize: controls.maxSize,
      negativePrompt: controls.negativePrompt,
      autoSizeMode: controls.autoSizeMode,
      optimizePrompt: controls.optimizePrompt,
      googleSearch: controls.googleSearch,
      modelParams: controls.modelParams,
    });

    const sdkParams = await entry.toSdkParams(payload);
    const rawEstimate = pricing.calculator(
      sdkParams as Parameters<typeof pricing.calculator>[0],
    );
    if (
      typeof rawEstimate !== "number" ||
      !Number.isFinite(rawEstimate) ||
      rawEstimate < 0
    ) {
      return null;
    }

    const currency = pricing.currency || "$";
    const formatted = formatAmount(rawEstimate, currency);
    if (!formatted) return null;

    const unitSuffix =
      pricing.estimateMode === "unit" && pricing.estimateUnit
        ? `/${pricing.estimateUnit}`
        : "";
    const prefix = pricing.estimateKind === "upper-bound" ? "≤ " : "≈ ";
    const text = `${prefix}${formatted}${unitSuffix}`;
    const title = pricing.description
      ? `${text} · ${pricing.description}`
      : text;
    return { text, title };
  } catch {
    return null;
  }
}
