import { describe, expect, it } from "vitest";
import { pack as kieGptImage2Pack } from "@henjicc/ai-sdk/models/kie/gpt-image-2";
import { MODELS } from "../../models";
import { createSdkImageModel } from "../../models/shared/sdk-image-model";
import {
  buildPhotoshopSdkManifest,
  createDirectSdkBinding,
  getManifestEntryById,
  getSdkModelByLegacyId,
  PHOTOSHOP_SDK_MANIFEST,
} from "./model-manifest";
import { PHOTOSHOP_SDK_PACKS } from "./model-packs";
import { getSdkGenerationBinding } from "./generation-registry";

describe("Photoshop SDK single manifest & parameter consolidation (4.1)", () => {
  it("binds every selected pack exactly once and rejects duplicates, missing bindings, or unselected models", () => {
    expect(PHOTOSHOP_SDK_MANIFEST).toHaveLength(PHOTOSHOP_SDK_PACKS.length);
    const generationEntries = PHOTOSHOP_SDK_MANIFEST.filter(
      (entry) => entry.usage === "generation",
    );
    const eraseEntries = PHOTOSHOP_SDK_MANIFEST.filter(
      (entry) => entry.usage === "erase",
    );
    const upscaleEntries = PHOTOSHOP_SDK_MANIFEST.filter(
      (entry) => entry.usage === "upscale",
    );
    expect(generationEntries).toHaveLength(MODELS.length);
    expect(eraseEntries).toHaveLength(3);
    expect(upscaleEntries).toHaveLength(7);

    const sampleBinding = {
      legacyModelId: "kie-gpt-image-2",
      sdkModelId: "kie-gpt-image-2",
      toSdkParams: () => ({ prompt: "ok" }),
    };

    // Duplicate legacy ID fails
    expect(() =>
      buildPhotoshopSdkManifest(
        [sampleBinding, { ...sampleBinding, sdkModelId: "kie-z-image" }],
        [kieGptImage2Pack],
      ),
    ).toThrow(/Duplicate Photoshop model ID/);

    // Missing binding for a selected pack fails
    expect(() => buildPhotoshopSdkManifest([], [kieGptImage2Pack])).toThrow(
      /missing a binding/i,
    );

    // Binding pointing to an unselected SDK pack fails
    expect(() =>
      buildPhotoshopSdkManifest(
        [
          {
            legacyModelId: "unselected-model",
            sdkModelId: "unselected-sdk-id",
            toSdkParams: () => ({}),
          },
        ],
        [kieGptImage2Pack],
      ),
    ).toThrow(/unselected SDK model/);
  });

  it("Sample 1 (kie-gpt-image-2): emits flat semantic payload without fake HTTP wrapper and preserves exact SDK request & image order", async () => {
    const model = MODELS.find((item) => item.id === "kie-gpt-image-2")!;
    const entry = getManifestEntryById("kie-gpt-image-2")!;
    const sdkModel = getSdkModelByLegacyId("kie-gpt-image-2")!;

    // Edit mode with selection + reference at 16:9 + 4K preserves exact 4K and [selection, ref] order
    const editPayload = model.createPayload({
      prompt: "make it cinematic",
      width: 1600,
      height: 900,
      isEditMode: true,
      resolution: "4K",
      selectionImage: "https://upload.fixture/selection.png",
      referenceImages: ["https://upload.fixture/ref-1.png"],
    });
    expect(editPayload).not.toHaveProperty("input");
    expect(editPayload).not.toHaveProperty("_uploadTargetField");
    expect(editPayload).toEqual({
      prompt: "make it cinematic",
      aspectRatio: "16:9",
      resolution: "4K",
      _imagesToUpload: [
        "https://upload.fixture/selection.png",
        "https://upload.fixture/ref-1.png",
      ],
    });

    const sdkParams = await entry.toSdkParams(editPayload);
    const body = await sdkModel.request!.builder!(sdkParams);
    expect(body).toEqual({
      model: "gpt-image-2-image-to-image",
      input: {
        prompt: "make it cinematic",
        aspect_ratio: "16:9",
        resolution: "4K",
        input_urls: [
          "https://upload.fixture/selection.png",
          "https://upload.fixture/ref-1.png",
        ],
      },
    });

    // Text-to-image 1:1 + 4K must NOT downgrade to 2K
    const genPayload = model.createPayload({
      prompt: "square 4k",
      width: 1024,
      height: 1024,
      isEditMode: false,
      resolution: "4K",
    });
    expect(genPayload).toEqual({
      prompt: "square 4k",
      aspectRatio: "1:1",
      resolution: "4K",
    });
    const genBody = await sdkModel.request!.builder!(
      await entry.toSdkParams(genPayload),
    );
    expect(genBody).toEqual({
      model: "gpt-image-2-text-to-image",
      input: {
        prompt: "square 4k",
        aspect_ratio: "1:1",
        resolution: "4K",
      },
    });
  });

  it("Sample 2 (cross-provider gpt-image-2-5): resolves SDK models from manifest without duplicate imports", async () => {
    for (const provider of ["kie", "apimart", "fal", "grsai"] as const) {
      const id = `${provider}-gpt-image-2-5`;
      const model = MODELS.find((item) => item.id === id)!;
      expect(getManifestEntryById(id)?.sdkModel).toBeDefined();
      expect(getSdkGenerationBinding(id)?.sdkModelId).toBe(
        getManifestEntryById(id)?.sdkModelId,
      );
      const ratios = await model.resolveSupportedRatios!({
        prompt: "cube",
        width: 1024,
        height: 1024,
        isEditMode: false,
      });
      expect(ratios.length).toBeGreaterThan(0);
    }
  });

  it("builds SDK-driven direct models and pass-through bindings with zero double translation", async () => {
    const model = createSdkImageModel({
      id: "direct-kie-gpt2-sample",
      name: "GPT Image 2 Direct",
      pack: kieGptImage2Pack,
      ratioParamId: "kieGptImage2AspectRatio",
      resolutionParamId: "kieGptImage2Resolution",
    });
    const binding = createDirectSdkBinding(model.id, kieGptImage2Pack);
    const payload = model.createPayload({
      prompt: "direct sample",
      width: 1600,
      height: 900,
      isEditMode: true,
      resolution: "2K",
      selectionImage: "https://upload.fixture/sel.png",
      referenceImages: ["https://upload.fixture/ref.png"],
    });
    const sdkParams = await binding.toSdkParams(payload);
    const body = await kieGptImage2Pack.models[0].request!.builder!(sdkParams);
    expect(body).toEqual({
      model: "gpt-image-2-image-to-image",
      input: {
        prompt: "direct sample",
        aspect_ratio: "16:9",
        resolution: "2K",
        input_urls: [
          "https://upload.fixture/sel.png",
          "https://upload.fixture/ref.png",
        ],
      },
    });
  });
});
