import { describe, expect, it } from "vitest";
import { MODELS } from "../../models";
import { ERASE_MODELS } from "../../models/erase";
import { LAYER_DECOMPOSITION_MODELS } from "../../features/tools/layer-decomposition/models";
import { initControls } from "../../core/models/init-controls";
import { UPSCALE_MODELS, upscaleDefaults } from "./upscale-models";
import { getManifestEntryById } from "./model-manifest";
import {
  estimateErasePrice,
  estimateLayerDecompositionPrice,
  estimateModelPrice,
  estimateUpscalePrice,
  formatCurrencyAmount,
} from "./price-estimate";

describe("formatCurrencyAmount", () => {
  it("converts USD to CNY in zh and caps decimals to at most 2", () => {
    // $0.0085 * 6.77 = 0.057545 -> ¥0.06
    expect(formatCurrencyAmount(0.0085, "$", "zh")?.valueText).toBe("¥0.06");
    // $0.0085 in en -> $0.01
    expect(formatCurrencyAmount(0.0085, "$", "en")?.valueText).toBe("$0.01");
    // Sub-cent amount (< 0.005) never renders as 0
    expect(formatCurrencyAmount(0.002, "$", "en")?.valueText).toBe("< $0.01");
    // Trailing zeros trimmed to at most 2 decimals
    expect(formatCurrencyAmount(0.2, "¥", "zh")?.valueText).toBe("¥0.2");
    expect(formatCurrencyAmount(1, "$", "en")?.valueText).toBe("$1");
  });
});

describe("estimateModelPrice", () => {
  it("computes live SDK price estimates in CNY for zh and USD for en with <= 2 decimals", async () => {
    const gpt26 = MODELS.find((m) => m.id === "apimart-gpt-image-2-6");
    expect(gpt26).toBeDefined();

    const baseControls = initControls(gpt26!, true);
    const est1kZh = await estimateModelPrice({
      model: gpt26!,
      controls: { ...baseControls, resolution: "1K" },
      isEditMode: true,
      refImageCount: 0,
      language: "zh",
    });
    const est4kZh = await estimateModelPrice({
      model: gpt26!,
      controls: { ...baseControls, resolution: "4K" },
      isEditMode: true,
      refImageCount: 0,
      language: "zh",
    });
    const est1kEn = await estimateModelPrice({
      model: gpt26!,
      controls: { ...baseControls, resolution: "1K" },
      isEditMode: true,
      refImageCount: 0,
      language: "en",
    });

    expect(est1kZh?.text).toMatch(/^≈ ¥\d+(\.\d{1,2})?$/);
    expect(est4kZh?.text).toMatch(/^≈ ¥\d+(\.\d{1,2})?$/);
    expect(est1kEn?.text).toMatch(/^≈ \$\d+(\.\d{1,2})?$/);
    expect(est1kZh!.text).not.toBe(est4kZh!.text);
  });

  it("evaluates across all registered models without throwing or unhandled rejections", async () => {
    let pricedCount = 0;
    for (const model of MODELS) {
      const isEdit = model.capabilities.edit !== false;
      const controls = initControls(model, isEdit);
      const est = await estimateModelPrice({
        model,
        controls,
        isEditMode: isEdit,
        refImageCount: 0,
        language: "zh",
      });
      if (est) {
        expect(est.text.length).toBeGreaterThan(0);
        pricedCount += 1;
      }
    }
    expect(pricedCount).toBeGreaterThan(50);
  });

  it("multiplies single-path model price by count (clamped 1..6) without double-counting legacy quantity", async () => {
    const gpt2 = MODELS.find((m) => m.id === "apimart-gpt-image-2")!;
    expect(gpt2).toBeDefined();
    const baseControls = initControls(gpt2, true);
    const controlsWithOfficial = {
      ...baseControls,
      channel: "official",
      resolution: "1K",
      qualitySelect: "medium",
      quantity: 4,
    };

    const estLegacyQty1 = await estimateModelPrice({
      model: gpt2,
      controls: { ...controlsWithOfficial, quantity: 1 },
      isEditMode: true,
      refImageCount: 0,
      language: "en",
      count: 1,
    });
    const est1 = await estimateModelPrice({
      model: gpt2,
      controls: controlsWithOfficial,
      isEditMode: true,
      refImageCount: 0,
      language: "en",
      count: 1,
    });
    const estDefault = await estimateModelPrice({
      model: gpt2,
      controls: controlsWithOfficial,
      isEditMode: true,
      refImageCount: 0,
      language: "en",
    });
    const est4 = await estimateModelPrice({
      model: gpt2,
      controls: controlsWithOfficial,
      isEditMode: true,
      refImageCount: 0,
      language: "en",
      count: 4,
    });
    const est6 = await estimateModelPrice({
      model: gpt2,
      controls: controlsWithOfficial,
      isEditMode: true,
      refImageCount: 0,
      language: "en",
      count: 6,
    });
    const estClampedHigh = await estimateModelPrice({
      model: gpt2,
      controls: controlsWithOfficial,
      isEditMode: true,
      refImageCount: 0,
      language: "en",
      count: 12,
    });
    const estClampedLow = await estimateModelPrice({
      model: gpt2,
      controls: controlsWithOfficial,
      isEditMode: true,
      refImageCount: 0,
      language: "en",
      count: 0,
    });

    const entry = getManifestEntryById(gpt2.id)!;
    const singleSdkParams = await entry.toSdkParams(
      gpt2.createPayload({
        prompt: "preview",
        width: 1024,
        height: 1024,
        isEditMode: true,
        selectionImage: "https://estimate.local/selection.png",
        referenceImages: [],
        channel: "official",
        resolution: "1K",
        quality: "medium",
        quantity: 1,
      }),
    );
    const pricing = entry.sdkModel.pricing as {
      currency?: string;
      calculator: (params: Record<string, unknown>) => number;
    };
    const singleRaw = pricing.calculator(
      singleSdkParams as Record<string, unknown>,
    );

    expect(est1).not.toBeNull();
    expect(est1?.text).toBe(estLegacyQty1?.text);
    expect(estDefault?.text).toBe(est1!.text);
    expect(estClampedLow?.text).toBe(est1!.text);
    expect(estClampedHigh?.text).toBe(est6!.text);
    expect(est1!.text).toBe(
      `≈ ${formatCurrencyAmount(singleRaw, pricing.currency, "en")!.valueText}`,
    );
    expect(est4!.text).toBe(
      `≈ ${formatCurrencyAmount(singleRaw * 4, pricing.currency, "en")!.valueText}`,
    );
    expect(est6!.text).toBe(
      `≈ ${formatCurrencyAmount(singleRaw * 6, pricing.currency, "en")!.valueText}`,
    );
    expect(est4!.text).not.toMatch(/\/(张|image)/i);
  });

  it("returns null gracefully for non-SDK models", async () => {
    const fakeModel = {
      ...MODELS[0],
      id: "comfyui-custom-workflow-123",
    };
    await expect(
      estimateModelPrice({
        model: fakeModel,
        controls: {},
        isEditMode: true,
        refImageCount: 0,
        language: "zh",
      }),
    ).resolves.toBeNull();
  });
});

describe("tool model price estimates", () => {
  it("estimates every erase model and reflects mode changes", () => {
    for (const model of ERASE_MODELS) {
      const est = estimateErasePrice({ modelId: model.id, language: "zh" });
      expect(est?.text).toMatch(/^≈ ¥\d+(\.\d{1,2})?$/);
    }

    const express = estimateErasePrice({
      modelId: "fal-finegrain-eraser",
      options: { mode: "express" },
      language: "en",
    });
    const premium = estimateErasePrice({
      modelId: "fal-finegrain-eraser",
      options: { mode: "premium" },
      language: "en",
    });
    expect(express?.text).toBe("≈ $0.04");
    expect(premium?.text).toBe("≈ $0.22");

    // Erase price multiplies by count (clamped to 1..6)
    expect(
      estimateErasePrice({
        modelId: "fal-finegrain-eraser",
        options: { mode: "express" },
        language: "en",
        count: 4,
      })?.text,
    ).toBe("≈ $0.16");
    expect(
      estimateErasePrice({
        modelId: "fal-finegrain-eraser",
        options: { mode: "express" },
        language: "en",
        count: 6,
      })?.text,
    ).toBe("≈ $0.24");
    expect(
      estimateErasePrice({
        modelId: "fal-finegrain-eraser",
        options: { mode: "express" },
        language: "en",
        count: 20,
      })?.text,
    ).toBe("≈ $0.24");
    expect(
      estimateErasePrice({
        modelId: "fal-finegrain-eraser",
        options: { mode: "express" },
        language: "en",
        count: 0,
      })?.text,
    ).toBe("≈ $0.04");
  });

  it("estimates every upscale model using document megapixels", () => {
    for (const model of UPSCALE_MODELS) {
      const defaults = upscaleDefaults(model.id) as Record<
        string,
        string | number | boolean
      >;
      const est = estimateUpscalePrice({
        modelId: model.id,
        params: defaults,
        inputMegapixels: 2,
        language: "zh",
      });
      expect(est?.text).toBeTruthy();
      expect(est?.text).toMatch(/^(≈ |< )?¥\d+(\.\d{1,2})?$/);
    }
  });

  it("estimates every layer decomposition model including per-layer fallback for dynamic counts", () => {
    for (const model of LAYER_DECOMPOSITION_MODELS) {
      const estZh = estimateLayerDecompositionPrice({
        modelId: model.id,
        size: "auto",
        language: "zh",
      });
      const estEn = estimateLayerDecompositionPrice({
        modelId: model.id,
        size: "auto",
        language: "en",
      });
      expect(estZh?.text).toMatch(/^≈ ¥\d+(\.\d{1,2})?(\/层)?$/);
      expect(estEn?.text).toMatch(/^≈ \$\d+(\.\d{1,2})?(\/layer)?$/);
    }

    const seedream55Zh = estimateLayerDecompositionPrice({
      modelId: "kie-seedream-5-5",
      size: "auto",
      language: "zh",
    });
    const seedream55En = estimateLayerDecompositionPrice({
      modelId: "kie-seedream-5-5",
      size: "auto",
      language: "en",
    });
    expect(seedream55Zh?.text).toMatch(/^≈ ¥\d+(\.\d{1,2})?\/层$/);
    expect(seedream55En?.text).toMatch(/^≈ \$\d+(\.\d{1,2})?\/layer$/);
  });
});
