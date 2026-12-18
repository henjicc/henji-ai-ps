import { describe, expect, it } from "vitest";
import { MODELS } from "../../models";
import { initControls } from "../../core/models/init-controls";
import { estimateModelPrice, formatCurrencyAmount } from "./price-estimate";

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
