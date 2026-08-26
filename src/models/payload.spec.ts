import { describe, it, expect } from "vitest";
import ppioSeedream45 from "./ppio/seedream_4_5";
import kieNanoBanana2 from "./kie/nano_banana_2";
import kieNanoBanana2Lite from "./kie/nano_banana_2_lite";
import kieSeedream50Pro from "./kie/seedream_5_0_pro";
import grsaiGptImage2 from "./grsai/gpt_image_2";
import type { GenerateOptions } from "../core/types";

const base = (over: Partial<GenerateOptions>): GenerateOptions => ({
  prompt: "a cat",
  width: 1024,
  height: 1024,
  isEditMode: false,
  ...over,
});

describe("PPIO Seedream 4.5 createPayload", () => {
  it("applies quantity prefix and sequential options", () => {
    const p = ppioSeedream45.createPayload(
      base({ quantity: 2, quantityPrefix: "P " }),
    );
    expect(p.prompt).toBe("P a cat");
    expect(p.sequential_image_generation).toBe("auto");
    expect(p.sequential_image_generation_options).toEqual({ max_images: 2 });
    expect(p.watermark).toBe(false);
  });

  it("merges selection image ahead of references in edit mode", () => {
    const p = ppioSeedream45.createPayload(
      base({
        isEditMode: true,
        selectionImage: "SEL",
        referenceImages: ["R1", "R2"],
      }),
    );
    expect(p.image).toEqual(["SEL", "R1", "R2"]);
    expect(p.sequential_image_generation).toBe("disabled");
  });
});

describe("KIE Nano Banana 2 createPayload", () => {
  it("maps ratio/resolution and stages images for upload", () => {
    const p = kieNanoBanana2.createPayload(
      base({
        width: 1920,
        height: 1080,
        isEditMode: true,
        selectionImage: "SEL",
        referenceImages: ["R1"],
        resolution: "4K",
        googleSearch: true,
      }),
    );
    expect(p.input.aspect_ratio).toBe("16:9");
    expect(p.input.resolution).toBe("4K");
    expect(p.input.google_search).toBe(true);
    expect(p._imagesToUpload).toEqual(["SEL", "R1"]);
    expect(p.input.image_input).toEqual([]);
  });
});

describe("KIE Seedream 5.0 Pro createPayload", () => {
  it("separates text-to-image from image-to-image and limits edit inputs", () => {
    expect(kieSeedream50Pro.resolutionOptions).toEqual(["1K", "2K"]);
    const generatePayload = kieSeedream50Pro.createPayload(
      base({ width: 1920, height: 1080, resolution: "2K" }),
    );
    expect(generatePayload.model).toBe("seedream/5-pro-text-to-image");
    expect(generatePayload.input).toMatchObject({
      aspect_ratio: "16:9",
      quality: "high",
      output_format: "png",
    });
    expect(generatePayload._imagesToUpload).toBeUndefined();

    const editPayload = kieSeedream50Pro.createPayload(
      base({
        isEditMode: true,
        selectionImage: "SEL",
        referenceImages: Array.from({ length: 10 }, (_, i) => `R${i}`),
      }),
    );
    expect(editPayload.model).toBe("seedream/5-pro-image-to-image");
    expect(editPayload._imagesToUpload).toEqual([
      "SEL",
      "R0",
      "R1",
      "R2",
      "R3",
      "R4",
      "R5",
      "R6",
      "R7",
      "R8",
    ]);
    expect(editPayload._uploadTargetField).toBe("image_urls");
  });
});

describe("KIE Nano Banana 2 Lite createPayload", () => {
  it("supports reference images in both modes through image_urls", () => {
    const p = kieNanoBanana2Lite.createPayload(
      base({
        width: 4096,
        height: 1024,
        referenceImages: ["R1"],
      }),
    );
    expect(p.model).toBe("nano-banana-2-lite");
    expect(p.input.aspect_ratio).toBe("4:1");
    expect(p.input.image_urls).toEqual([]);
    expect(p._imagesToUpload).toEqual(["R1"]);
    expect(p._uploadTargetField).toBe("image_urls");
  });
});

describe("Grsai GPT Image 2 createPayload", () => {
  it("uses the VIP model + pixel size at 2K", () => {
    const p = grsaiGptImage2.createPayload(
      base({ width: 1024, height: 1024, resolution: "2K" }),
    );
    expect(p.model).toBe("gpt-image-2-vip");
    expect(p.aspectRatio).toBe("2048x2048");
    expect(p.quality).toBe("auto");
  });

  it("uses the base model + pixel size at 1K", () => {
    const p = grsaiGptImage2.createPayload(
      base({ width: 1024, height: 1024, resolution: "1K" }),
    );
    expect(p.model).toBe("gpt-image-2");
    expect(p.aspectRatio).toBe("1024x1024");
  });
});
