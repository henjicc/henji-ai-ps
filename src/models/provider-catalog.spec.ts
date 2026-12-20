import { describe, expect, it } from "vitest";
import { MODELS } from "./index";
import { listSdkGenerationBindings } from "../infrastructure/ai-sdk";
import { findClosestRatio } from "../shared/utils/size";

describe("provider model catalog", () => {
  it("registers unique active models with a 1:1 SDK binding and no legacy executors", () => {
    const activeIds = MODELS.map((model) => model.id);
    expect(activeIds.length).toBeGreaterThan(0);
    expect(new Set(activeIds).size).toBe(activeIds.length);

    const activeIdSet = new Set(activeIds);
    const generationBindingIds = listSdkGenerationBindings()
      .map((binding) => binding.legacyModelId)
      .filter((modelId) => activeIdSet.has(modelId));

    expect(new Set(generationBindingIds).size).toBe(activeIdSet.size);
    expect(MODELS.every((model) => !("generate" in model))).toBe(true);
  });

  it("uses model ratios for every forced-ratio Edit model", () => {
    const affectedModels = MODELS.filter(
      (model) =>
        model.capabilities?.forceRatioLimit === true &&
        model.capabilities.edit !== false &&
        Boolean(model.supportedRatios?.length),
    );

    expect(
      affectedModels
        .filter((model) => model.capabilities?.useModelRatios !== true)
        .map((model) => model.id),
    ).toEqual([]);

    const seedream = MODELS.find(
      (model) => model.id === "kie-seedream-5-0-pro",
    )!;
    const snapped = findClosestRatio(1, 8, seedream.supportedRatios || []);
    expect(snapped?.ratioStr).toBe("9:16");

    const payload = seedream.createPayload({
      prompt: "replace the subject",
      width: snapped?.w || 9,
      height: snapped?.h || 16,
      isEditMode: true,
      selectionImage: "data:image/png;base64,c2VsZWN0aW9u",
      referenceImages: ["data:image/png;base64,cmVm"],
      resolution: "2K",
    });
    expect(payload.input).toMatchObject({ aspect_ratio: snapped?.ratioStr });
  });
});
