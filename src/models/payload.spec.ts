import { describe, it, expect } from "vitest";
import kieNanoBanana2 from "./kie/nano_banana_2";
import kieNanoBanana2Lite from "./kie/nano_banana_2_lite";
import kieGptImage2 from "./kie/gpt_image_2";
import kieSeedream50Pro from "./kie/seedream_5_0_pro";
import kieSeedream50Lite from "./kie/seedream_5_0_lite";
import kieGrokImagine20 from "./kie/grok_imagine_2_0";
import kieNanoBananaPro from "./kie/nano_banana_pro";
import kieQwenImage30 from "./kie/qwen_image_3_0";
import grsaiGptImage2 from "./grsai/gpt_image_2";
import grsaiNanoBanana2 from "./grsai/nano_banana_2";
import grsaiNanoBananaPro from "./grsai/nano_banana_pro";
import {
  apimartGptImage2,
  apimartGrokImagine20,
  apimartNanoBanana2,
  apimartNanoBanana2Lite,
  apimartNanoBananaPro,
  apimartMidjourney,
  apimartSeedream50Lite,
  apimartSeedream50Pro,
  apimartZImageTurbo,
} from "./apimart/catalog";
import { getEffectiveModelSettings } from "../core/models/model-channel";
import { falQwenImage30 } from "./fal/catalog";
import { createGptImage25Model } from "./shared/gpt-image-25";
import { SDK_024_MODELS } from "./shared/sdk-024-models";
import { falImageSize } from "./shared/provider-model";
import type { GenerateOptions } from "../core/types";

const base = (over: Partial<GenerateOptions>): GenerateOptions => ({
  prompt: "a cat",
  width: 1024,
  height: 1024,
  isEditMode: false,
  ...over,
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
      }),
    );
    expect(p.input.aspect_ratio).toBe("16:9");
    expect(p.input.resolution).toBe("4K");
    expect(p.input.google_search).toBeUndefined();
    expect(p.input.output_format).toBeUndefined();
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
    });
    expect(generatePayload.input.output_format).toBeUndefined();
    expect(generatePayload._imagesToUpload).toBeUndefined();

    expect(() =>
      kieSeedream50Pro.createPayload(
        base({
          isEditMode: true,
          selectionImage: "SEL",
          referenceImages: Array.from({ length: 10 }, (_, i) => `R${i}`),
        }),
      ),
    ).toThrow(/Too many input images/);

    const editPayload = kieSeedream50Pro.createPayload(
      base({
        isEditMode: true,
        selectionImage: "SEL",
        referenceImages: Array.from({ length: 9 }, (_, i) => `R${i}`),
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

    // External reference images in detached generate mode also route to image-to-image.
    const refGenPayload = kieSeedream50Pro.createPayload(
      base({ isEditMode: false, referenceImages: ["R1", "R2"] }),
    );
    expect(refGenPayload.model).toBe("seedream/5-pro-image-to-image");
    expect(refGenPayload._imagesToUpload).toEqual(["R1", "R2"]);
    expect(refGenPayload._uploadTargetField).toBe("image_urls");
    expect(kieSeedream50Pro.capabilities.ref_images_generate).toBe(true);
    expect(kieSeedream50Pro.capabilities.maxRefImagesGenerate).toBe(10);
  });
});

describe("KIE GPT Image 2 & Seedream 5.0 Lite external reference generation", () => {
  it("preserves external reference images when isEditMode is false", () => {
    expect(kieGptImage2.capabilities.ref_images_generate).toBe(true);
    expect(kieGptImage2.capabilities.maxRefImagesGenerate).toBe(16);
    const gptPayload = kieGptImage2.createPayload(
      base({ isEditMode: false, referenceImages: ["R1"] }),
    );
    expect(gptPayload._imagesToUpload).toEqual(["R1"]);

    expect(kieSeedream50Lite.capabilities.ref_images_generate).toBe(true);
    expect(kieSeedream50Lite.capabilities.maxRefImagesGenerate).toBe(14);
    const litePayload = kieSeedream50Lite.createPayload(
      base({ isEditMode: false, referenceImages: ["R1"] }),
    );
    expect(litePayload.model).toBe("seedream/5-lite-image-to-image");
    expect(litePayload._imagesToUpload).toEqual(["R1"]);
    expect(litePayload._uploadTargetField).toBe("image_urls");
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
      base({
        width: 1024,
        height: 1024,
        channel: "vip",
        resolution: "2K",
      }),
    );
    expect(p.model).toBe("gpt-image-2-vip");
    expect(p.aspectRatio).toBe("2048x2048");
    expect(p.quality).toBeUndefined();
  });

  it("uses the base model + pixel size at 1K", () => {
    const p = grsaiGptImage2.createPayload(
      base({
        width: 1024,
        height: 1024,
        channel: "standard",
        resolution: "1K",
      }),
    );
    expect(p.model).toBe("gpt-image-2");
    expect(p.aspectRatio).toBe("1024x1024");
  });

  it("uses documented VIP pixel values for wide 2K output", () => {
    const p = grsaiGptImage2.createPayload(
      base({
        width: 2100,
        height: 900,
        channel: "vip",
        resolution: "2K",
      }),
    );
    expect(p.aspectRatio).toBe("2912x1248");
  });
});

describe("documented image model contracts", () => {
  it("uses Grsai unified image fields and current channel lists", () => {
    const nano2 = grsaiNanoBanana2.createPayload(
      base({
        channel: "cl-2k",
        selectionImage: "SEL",
        isEditMode: true,
      }),
    );
    expect(nano2).toMatchObject({
      model: "nano-banana-2-2k-cl",
      images: ["SEL"],
    });
    expect(nano2.urls).toBeUndefined();
    expect(nano2.imageSize).toBeUndefined();

    expect(grsaiNanoBananaPro.channels?.some((c) => c.id === "standard")).toBe(
      true,
    );
    expect(grsaiNanoBananaPro.channels?.some((c) => c.id === "vip")).toBe(true);
  });

  it("defaults every selectable Grsai resolution channel to 1K", () => {
    for (const model of [
      grsaiGptImage2,
      grsaiNanoBanana2,
      grsaiNanoBananaPro,
    ]) {
      expect(model.defaultParams).toMatchObject({
        channel: "standard",
        resolution: "1K",
      });
      for (const channel of model.channels || []) {
        if (channel.capabilities?.resolution) {
          expect(channel.defaultParams?.resolution).toBe("1K");
        }
      }
    }

    expect(
      grsaiGptImage2.createPayload(base({ channel: "standard" }))._resolution,
    ).toBe("1K");
    expect(
      grsaiNanoBanana2.createPayload(base({ channel: "standard" })).imageSize,
    ).toBe("1K");
    expect(
      grsaiNanoBananaPro.createPayload(base({ channel: "standard" })).imageSize,
    ).toBe("1K");
  });

  it("maps KIE Seedream Lite 2K/3K/4K to basic/high/ultra", () => {
    expect(kieSeedream50Lite.resolutionOptions).toEqual(["2K", "3K", "4K"]);
    expect(
      kieSeedream50Lite.createPayload(base({ resolution: "2K" })).input.quality,
    ).toBe("basic");
    expect(
      kieSeedream50Lite.createPayload(base({ resolution: "3K" })).input.quality,
    ).toBe("high");
    expect(
      kieSeedream50Lite.createPayload(base({ resolution: "4K" })).input.quality,
    ).toBe("ultra");
  });

  it("omits optional output format fields that project rules keep implicit", () => {
    const payloads = [
      kieNanoBananaPro.createPayload(base({})),
      kieSeedream50Pro.createPayload(base({})),
      kieQwenImage30.createPayload(base({})),
      kieGrokImagine20.createPayload(base({})),
    ];
    for (const payload of payloads) {
      expect(payload.input.output_format).toBeUndefined();
    }
  });

  it("does not send APIMart n for Z-Image Turbo", () => {
    const payload = apimartZImageTurbo.createPayload(base({}));
    expect(payload.n).toBeUndefined();
  });

  it("enforces APIMart Z-Image's documented 800-character prompt limit", () => {
    const payload = apimartZImageTurbo.createPayload(
      base({ prompt: "z".repeat(801) }),
    );
    expect(payload.prompt).toBe("z".repeat(800));
  });

  it("limits APIMart Midjourney edits to six uploaded images without silent truncation", () => {
    expect(() =>
      apimartMidjourney.createPayload(
        base({
          isEditMode: true,
          selectionImage: "SEL",
          referenceImages: ["R1", "R2", "R3", "R4", "R5", "R6"],
        }),
      ),
    ).toThrow(/Too many input images/);

    const payload = apimartMidjourney.createPayload(
      base({
        isEditMode: true,
        selectionImage: "SEL",
        referenceImages: ["R1", "R2", "R3", "R4", "R5"],
      }),
    );
    expect(payload._imagesToUpload).toEqual([
      "SEL",
      "R1",
      "R2",
      "R3",
      "R4",
      "R5",
    ]);
    expect(payload._requestPath).toBe("/v1/midjourney/generations/edits");
  });

  it("maps exposed Midjourney controls into the legacy SDK payload with repeat locked to 1", () => {
    expect(
      apimartMidjourney.uiControls?.some((c) => c.id === "midjourneyRepeat"),
    ).toBe(false);
    const payload = apimartMidjourney.createPayload(
      base({
        resolution: "2K",
        midjourneyVersion: "8.1",
        midjourneySpeed: "turbo",
        midjourneyQuality: "2",
        midjourneyStylize: 420,
        midjourneyChaos: 18,
        midjourneyWeird: 650,
        midjourneyRaw: true,
        midjourneyTile: true,
        midjourneyRepeat: 4,
      }),
    );
    expect(payload).toMatchObject({
      version: "8.1",
      niji: false,
      speed: "turbo",
      quality: "1",
      stylize: 420,
      chaos: 18,
      weird: 650,
      raw: true,
      tile: true,
      repeat: 1,
      hd: true,
      _requestPath: "/v1/midjourney/generations",
    });
  });

  it("removes duplicate gptCount sliders and fixes single-path count to 1 for GPT 2.5 and 2.6", () => {
    for (const provider of ["apimart", "fal"] as const) {
      const gpt25 = createGptImage25Model(provider);
      expect(gpt25.uiControls?.some((c) => c.id === "gptCount")).toBe(false);
      expect(gpt25.createPayload(base({ gptCount: 4 })).count).toBe(1);
    }

    const apimartGpt26 = SDK_024_MODELS.find(
      (m) => m.id === "apimart-gpt-image-2-6",
    )!;
    const falGpt26 = SDK_024_MODELS.find((m) => m.id === "fal-gpt-image-2-6")!;
    expect(apimartGpt26.uiControls?.some((c) => c.id === "gptCount")).toBe(
      false,
    );
    expect(falGpt26.uiControls?.some((c) => c.id === "gptCount")).toBe(false);
    expect(
      apimartGpt26.createPayload(base({ gptCount: 4 }))._sdkParams?.gpt26Count,
    ).toBe(1);
    expect(
      falGpt26.createPayload(base({ gptCount: 4 }))._sdkParams
        ?.falGptImage26Count,
    ).toBe(1);
  });

  it("enforces Midjourney version and speed constraints in payload creation", () => {
    const payload = apimartMidjourney.createPayload(
      base({
        resolution: "2K",
        midjourneyVersion: "niji7",
        midjourneySpeed: "relax",
        midjourneyRepeat: 4,
        referenceImages: ["R1"],
        midjourneyImageWeight: 2.4,
      }),
    );
    expect(payload).toMatchObject({
      version: "7",
      niji: true,
      speed: "relax",
      repeat: 1,
      hd: false,
      iw: 2.4,
      _requestPath: "/v1/midjourney/generations/edits",
    });
  });

  it("uses valid Fal minimum-area sizes for every common ratio", () => {
    for (const ratio of [
      "1:1",
      "2:3",
      "3:2",
      "3:4",
      "4:3",
      "4:5",
      "5:4",
      "9:16",
      "16:9",
      "21:9",
    ]) {
      const size = falImageSize(ratio);
      expect(size.width % 16).toBe(0);
      expect(size.height % 16).toBe(0);
      expect(size.width * size.height).toBeGreaterThanOrEqual(1024 * 1024);
    }
  });

  it("lets Fal Qwen edit choose size automatically and marks input conversion", () => {
    const payload = falQwenImage30.createPayload(
      base({ isEditMode: true, selectionImage: "data:image/png;base64,AA==" }),
    );
    expect(payload.image_size).toBeUndefined();
  });
});

describe("APIMart channel contracts", () => {
  it("snaps unsupported ratios to the nearest ratio in Seedream 5 supportedRatios", () => {
    const historicalFourByFive = base({ width: 800, height: 1000 });
    for (const model of [apimartSeedream50Pro, apimartSeedream50Lite]) {
      const size = model.createPayload(historicalFourByFive).size as string;
      expect(model.supportedRatios).toContain(size);
      expect(size).toBe("3:4");
    }
  });

  it("switches GPT Image 2 model, quality, and output count by channel", () => {
    const standard = apimartGptImage2.createPayload(
      base({ channel: "standard", quantity: 4, quality: "high" }),
    );
    expect(standard).toMatchObject({ model: "gpt-image-2", n: 1 });
    expect(standard.quality).toBeUndefined();

    const official = apimartGptImage2.createPayload(
      base({
        channel: "official",
        quantity: 4,
        resolution: "4K",
        quality: "high",
      }),
    );
    expect(official).toMatchObject({
      model: "gpt-image-2-official",
      n: 4,
      resolution: "4k",
      quality: "high",
    });

    const officialEdit = apimartGptImage2.createPayload(
      base({
        channel: "official",
        isEditMode: true,
        selectionImage: "SEL",
        quality: "medium",
      }),
    );
    expect(officialEdit.quality).toBe("medium");
  });

  it("uses distinct Grok channel fields, limits, and image capabilities", () => {
    const standard = apimartGrokImagine20.createPayload(
      base({
        channel: "standard",
        quantity: 20,
        width: 1600,
        height: 900,
        resolution: "2K",
        quality: "medium",
        referenceImages: ["R1"],
      }),
    );
    expect(standard).toMatchObject({
      model: "grok-imagine-2.0-ext",
      n: 12,
      size: "16:9",
    });
    expect(standard.aspect_ratio).toBeUndefined();
    expect(standard.resolution).toBeUndefined();
    expect(standard.quality).toBeUndefined();
    expect(standard._imagesToUpload).toBeUndefined();

    const official = apimartGrokImagine20.createPayload(
      base({
        channel: "official",
        quantity: 20,
        width: 1600,
        height: 900,
        resolution: "2K",
        quality: "low",
      }),
    );
    expect(official).toMatchObject({
      model: "grok-imagine-image-2.0",
      n: 10,
      aspect_ratio: "16:9",
      resolution: "2k",
      quality: "low",
    });

    const officialEdit = apimartGrokImagine20.createPayload(
      base({
        channel: "official",
        isEditMode: true,
        selectionImage: "SEL",
        quality: "low",
      }),
    );
    expect(officialEdit._imagesToUpload).toEqual(["SEL"]);
    expect(officialEdit.quality).toBeUndefined();
  });

  it("switches Nano Banana model IDs and keeps documented shared options", () => {
    expect(
      apimartNanoBanana2.createPayload(
        base({ channel: "official", googleSearch: true }),
      ),
    ).toMatchObject({
      model: "gemini-3.1-flash-image-preview-official",
      google_search: true,
    });
    expect(
      apimartNanoBanana2Lite.createPayload(
        base({ channel: "official", quantity: 4 }),
      ),
    ).toMatchObject({ model: "gemini-3.1-flash-lite-image", n: 4 });
    expect(
      apimartNanoBananaPro.createPayload(base({ channel: "official" })),
    ).toMatchObject({ model: "gemini-3-pro-image-preview-official" });
  });

  it("selects only Grok official channel in Edit mode", () => {
    const generate = getEffectiveModelSettings(
      apimartGrokImagine20,
      undefined,
      false,
    );
    expect(generate.channel?.id).toBe("standard");
    expect(generate.capabilities.edit).toBe(false);
    expect(generate.capabilities.maxImages).toBe(12);

    const edit = getEffectiveModelSettings(
      apimartGrokImagine20,
      undefined,
      true,
    );
    expect(edit.channel?.id).toBe("official");
    expect(edit.capabilities.ref_images).toBe(true);
    expect(edit.capabilities.maxRefImages).toBe(2);
  });
});
