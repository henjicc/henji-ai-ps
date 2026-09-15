import { describe, expect, it } from "vitest";
import {
  UPSCALE_MODELS,
  upscaleDefaults,
  visibleUpscaleParams,
  normalizeUpscaleParams,
} from "./upscale-models";
import { getSdkGenerationBinding } from "./generation-registry";

describe("upscale model contracts", () => {
  it("binds all five packs with one image and no prompt or helper leakage", async () => {
    for (const model of UPSCALE_MODELS) {
      const defaults = upscaleDefaults(model.id);
      const binding = getSdkGenerationBinding(model.id)!;
      expect(
        await binding.toSdkParams({
          upscaleParams: { ...defaults, _endpoint: "bad" },
          _imagesToUpload: ["data:image/png;base64,AAAA"],
          prompt: "ignored",
        }),
      ).toEqual({
        ...defaults,
        uploadedFilePaths: ["data:image/png;base64,AAAA"],
      });
      expect(() =>
        binding.toSdkParams({ upscaleParams: {}, _imagesToUpload: [] }),
      ).toThrow("exactly one image");
    }
  });
  it("shows Topaz mode-specific controls using SDK conditions", () => {
    const id = "fal-ai-topaz-image-upscale";
    const params = upscaleDefaults(id);
    expect(visibleUpscaleParams(id, params).map((p) => p.id)).toContain(
      "falTopazPrecisionModel",
    );
    params.falTopazUpscaleMode = "creative";
    const visible = visibleUpscaleParams(id, params).map((p) => p.id);
    expect(visible).toContain("falTopazCreativeStrength");
    expect(visible).not.toContain("falTopazPrecisionModel");
    expect(visible).not.toContain("falTopazFaceEnhancement");
    params.falTopazCreativeModel = "Bloom";
    expect(visibleUpscaleParams(id, params).map((p) => p.id)).not.toContain(
      "falTopazCreativeStrength",
    );
  });
  it("rejects invalid scales and nonnumeric controls before submission", () => {
    expect(() =>
      normalizeUpscaleParams("fal-ai-seedvr2-image-upscale", {
        falSeedvr2UpscaleFactor: 8,
      }),
    ).toThrow();
    expect(() =>
      normalizeUpscaleParams("fal-ai-seedvr2-image-upscale", {
        falSeedvr2NoiseScale: NaN,
      }),
    ).toThrow();
  });
});
