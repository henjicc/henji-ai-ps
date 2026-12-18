import { describe, expect, it } from "vitest";
import { initControls } from "./init-controls";
import { MODELS } from "../../models";

describe("initControls", () => {
  it("populates default channel, resolution, quality, and modelParams for a model", () => {
    const model = MODELS.find((m) => m.channels && m.channels.length > 1) ?? MODELS[0];
    expect(model).toBeDefined();
    const editControls = initControls(model, true);
    expect(editControls.resolution).toBeTruthy();
    expect(editControls.quantity).toBeGreaterThanOrEqual(1);
    expect(editControls.modelParams).toBeTypeOf("object");
    if (model.channels && model.channels.length > 1) {
      expect(editControls.channel).toBeTruthy();
    }
  });
});
