import { describe, expect, it } from "vitest";
import { pack as kieGptImage2Pack } from "@henjicc/ai-sdk/models/kie/gpt-image-2";
import { MODELS } from "../../models";
import { ERASE_MODELS } from "../../models/erase";
import { OUTPAINT_NATIVE_MODELS } from "../../models/outpaint";
import { createSdkImageModel } from "../../models/shared/sdk-image-model";
import {
  buildPhotoshopSdkManifest,
  createDirectSdkBinding,
  getManifestEntryById,
  PHOTOSHOP_SDK_MANIFEST,
} from "./model-manifest";
import { PHOTOSHOP_SDK_PACKS } from "./model-packs";
import { UPSCALE_MODELS } from "./upscale-models";
import { getSdkGenerationBinding } from "./generation-registry";

describe("Photoshop SDK manifest", () => {
  it("binds every selected pack exactly once and rejects duplicates, missing bindings, or unselected models", () => {
    expect(PHOTOSHOP_SDK_MANIFEST).toHaveLength(PHOTOSHOP_SDK_PACKS.length);
    expect(
      PHOTOSHOP_SDK_MANIFEST.filter((entry) => entry.usage === "generation"),
    ).toHaveLength(MODELS.length);
    expect(
      PHOTOSHOP_SDK_MANIFEST.filter((entry) => entry.usage === "erase"),
    ).toHaveLength(ERASE_MODELS.length);
    expect(
      PHOTOSHOP_SDK_MANIFEST.filter((entry) => entry.usage === "upscale"),
    ).toHaveLength(UPSCALE_MODELS.length);
    expect(
      PHOTOSHOP_SDK_MANIFEST.filter((entry) => entry.usage === "outpaint"),
    ).toHaveLength(OUTPAINT_NATIVE_MODELS.length);

    for (const entry of PHOTOSHOP_SDK_MANIFEST) {
      expect(getManifestEntryById(entry.id)?.sdkModelId).toBe(
        entry.sdkModelId,
      );
      expect(getSdkGenerationBinding(entry.id)?.sdkModelId).toBe(
        entry.sdkModelId,
      );
    }

    const sampleBinding = {
      legacyModelId: "kie-gpt-image-2",
      sdkModelId: "kie-gpt-image-2",
      toSdkParams: () => ({ prompt: "ok" }),
    };

    expect(() =>
      buildPhotoshopSdkManifest(
        [sampleBinding, { ...sampleBinding, sdkModelId: "kie-z-image" }],
        [kieGptImage2Pack],
      ),
    ).toThrow(/Duplicate Photoshop model ID/);

    expect(() => buildPhotoshopSdkManifest([], [kieGptImage2Pack])).toThrow(
      /missing a binding/i,
    );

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
