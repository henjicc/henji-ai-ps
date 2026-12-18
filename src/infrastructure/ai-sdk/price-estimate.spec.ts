import { describe, expect, it } from "vitest";
import { MODELS } from "../../models";
import { initControls } from "../../core/models/init-controls";
import { estimateModelPrice } from "./price-estimate";

describe("estimateModelPrice", () => {
  it("computes live SDK price estimates that react to resolution changes", async () => {
    const gpt26 = MODELS.find((m) => m.id === "apimart-gpt-image-2-6");
    expect(gpt26).toBeDefined();

    const baseControls = initControls(gpt26!, true);
    const est1k = await estimateModelPrice({
      model: gpt26!,
      controls: { ...baseControls, resolution: "1K" },
      isEditMode: true,
      refImageCount: 0,
    });
    const est4k = await estimateModelPrice({
      model: gpt26!,
      controls: { ...baseControls, resolution: "4K" },
      isEditMode: true,
      refImageCount: 0,
    });

    expect(est1k).not.toBeNull();
    expect(est4k).not.toBeNull();
    expect(est1k!.text).toContain("$");
    expect(est4k!.text).toContain("$");
    expect(est1k!.text).not.toBe(est4k!.text);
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
      }),
    ).resolves.toBeNull();
  });
});
