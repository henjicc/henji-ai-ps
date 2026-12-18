import { describe, expect, it } from "vitest";
import { MODELS } from "../../models";
import {
  initModelUiControlValues,
  getVisibleModelUiControls,
} from "../../core/models/model-ui-controls";
import { PHOTOSHOP_GENERATION_PACKS } from "./application-profile";
import { getSdkGenerationBinding } from "./generation-registry";
import type { GenerateOptions } from "../../core/types";

const BASE: GenerateOptions = {
  prompt: "a red cube",
  width: 1024,
  height: 1024,
  isEditMode: false,
};
const IMAGE = "https://images.fixture/input.png";
const CONTEXT = { isEditMode: false, hasImageInputs: false };
const PROVIDERS = ["kie", "apimart", "fal", "grsai"] as const;
function product(provider: string) {
  const model = MODELS.find((item) => item.id === `${provider}-gpt-image-2-5`);
  if (!model) throw new Error(`Missing ${provider} GPT Image 2.5`);
  return model;
}
async function request(
  provider: string,
  options: Partial<GenerateOptions> = {},
) {
  const model = product(provider);
  const binding = getSdkGenerationBinding(model.id)!;
  const sdk = PHOTOSHOP_GENERATION_PACKS.flatMap((pack) => pack.models).find(
    (item) => item.meta.id === binding.sdkModelId,
  )!;
  const params = await binding.toSdkParams(
    model.createPayload({ ...BASE, ...options }),
  );
  const body = await sdk.request!.builder!(params);
  const route =
    typeof sdk.endpoints === "string"
      ? sdk.endpoints
      : sdk.endpoints.selector?.(params);
  return { params, body, route };
}

describe("GPT Image 2.5 host integration", () => {
  it("resolves conditional ratios from the SDK rather than the static picker", async () => {
    const kie = product("kie");
    expect(
      await kie.resolveSupportedRatios!({ ...BASE, resolution: "1K" }),
    ).toContain("27:16");
    expect(
      await kie.resolveSupportedRatios!({ ...BASE, resolution: "4K" }),
    ).not.toContain("27:16");
    const apimart = product("apimart");
    expect(
      await apimart.resolveSupportedRatios!({ ...BASE, gptChannel: "ext" }),
    ).not.toContain("9:21");
    expect(
      await apimart.resolveSupportedRatios!({
        ...BASE,
        gptChannel: "official",
      }),
    ).toContain("9:21");
    expect(
      await product("grsai").resolveSupportedRatios!({
        ...BASE,
        resolution: "2K",
      }),
    ).not.toContain("3:1");
  });
  it("does not disguise non-ratio validation failures as ratio fallback", async () => {
    await expect(
      product("kie").resolveSupportedRatios!({ ...BASE, resolution: "8K" }),
    ).rejects.toThrow("8K");
    await expect(
      product("kie").resolveSupportedRatios!({
        ...BASE,
        prompt: "x".repeat(20001),
      }),
    ).rejects.toThrow("20000");
  });
  it.each(PROVIDERS)(
    "%s preflight candidates all build with the same configuration",
    async (provider) => {
      const model = product(provider);
      for (const resolution of ["1K", "2K", "4K"]) {
        const ratios = await model.resolveSupportedRatios!({
          ...BASE,
          resolution,
        });
        for (const resolvedAspectRatio of ratios) {
          await expect(
            request(provider, { resolution, resolvedAspectRatio }),
          ).resolves.toHaveProperty("body");
        }
      }
    },
  );
  it("maps the KIE default and Sunburst edit to their exact contracts", async () => {
    expect((await request("kie")).body).toEqual({
      model: "gpt-image-2-5-flare-text-to-image",
      input: {
        prompt: BASE.prompt,
        aspect_ratio: "1:1",
        resolution: "1K",
        background: "auto",
      },
    });
    expect(
      (
        await request("kie", {
          isEditMode: true,
          selectionImage: IMAGE,
          gptVariant: "sunburst",
          resolution: "4K",
          gptBackground: "transparent",
        })
      ).body,
    ).toEqual({
      model: "gpt-image-2-5-sunburst-image-to-image",
      input: {
        prompt: BASE.prompt,
        aspect_ratio: "1:1",
        resolution: "4K",
        background: "transparent",
        input_urls: [IMAGE],
      },
    });
  });
  it("separates APIMart Ext and official fields", async () => {
    expect((await request("apimart", { gptCount: 4 })).body).toEqual({
      model: "gpt-image-2.5-ext",
      prompt: BASE.prompt,
      n: 4,
      size: "1:1",
      resolution: "1K",
      version: "flare",
    });
    expect(
      (
        await request("apimart", {
          gptChannel: "official",
          gptVariant: "sunburst",
          resolution: "4K",
          gptQuality: "max",
          gptBackground: "transparent",
        })
      ).body,
    ).toEqual({
      model: "gpt-image-2.5-sunburst",
      prompt: BASE.prompt,
      n: 1,
      size: "1:1",
      resolution: "4k",
      quality: "max",
      background: "transparent",
    });
  });
  it("routes Fal reference generation to edit and preserves output count", async () => {
    const result = await request("fal", {
      referenceImages: [IMAGE],
      gptVariant: "sunburst",
      gptCount: 3,
    });
    expect(result.route).toBe("openai/gpt-image-2.5/sunburst/edit");
    expect(result.body).toMatchObject({
      image_urls: [IMAGE],
      num_images: 3,
      quality: "high",
      background: "auto",
    });
    expect((await request("fal")).route).toBe(
      "openai/gpt-image-2.5/flare/text-to-image",
    );
  });
  it("maps Grsai standard route without unsupported variant/quality/background controls or helper fields", async () => {
    const model = product("grsai");
    expect(model.uiControls).toEqual([]);
    expect(model.resolutionOptions).toBeUndefined();
    expect(model.capabilities.resolution).toBeFalsy();
    const result = await request("grsai", {
      referenceImages: [IMAGE],
    });
    expect(result.body).toEqual({
      model: "gpt-image-2.5",
      prompt: BASE.prompt,
      aspectRatio: "1:1",
      images: [IMAGE],
    });
    expect(
      Object.keys(result.body as object).some((key) => key.startsWith("_")),
    ).toBe(false);
  });
  it.each(PROVIDERS)(
    "%s accepts every exposed ratio/resolution/variant combination",
    async (provider) => {
      const variants =
        provider === "grsai" ? ["standard"] : ["flare", "sunburst"];
      const resolutions = provider === "grsai" ? [undefined] : ["1K", "2K", "4K"];
      for (const ratio of product(provider).supportedRatios!) {
        const [width, height] = ratio.split(":").map(Number);
        for (const resolution of resolutions) {
          for (const gptVariant of variants) {
            await expect(
              request(provider, {
                width: width * 100,
                height: height * 100,
                resolution,
                gptVariant,
              }),
            ).resolves.toHaveProperty("body");
          }
        }
      }
    },
  );
  it.each(PROVIDERS)(
    "%s keeps the selection first and respects the 16-image limit without silent truncation",
    async (provider) => {
      await expect(
        request(provider, {
          isEditMode: true,
          selectionImage: IMAGE,
          referenceImages: Array.from(
            { length: 20 },
            (_, index) => `https://images.fixture/${index}.png`,
          ),
        }),
      ).rejects.toThrow(/Too many input images/);

      const result = await request(provider, {
        isEditMode: true,
        selectionImage: IMAGE,
        referenceImages: Array.from(
          { length: 15 },
          (_, index) => `https://images.fixture/${index}.png`,
        ),
      });
      expect(result.params.uploadedFilePaths).toHaveLength(16);
      expect((result.params.uploadedFilePaths as string[])[0]).toBe(IMAGE);
      expect(product(provider).capabilities.maxRefImages).toBe(15);
      expect(product(provider).capabilities.maxRefImagesGenerate).toBe(16);
    },
  );
  it("exposes no extra UI controls for Grsai standard GPT Image 2.5", () => {
    const model = product("grsai");
    const values = initModelUiControlValues(model, CONTEXT);
    expect(getVisibleModelUiControls(model, "primary", values, CONTEXT)).toEqual(
      [],
    );
    expect(
      getVisibleModelUiControls(model, "advanced", values, CONTEXT),
    ).toEqual([]);
  });
  it("hides unsupported APIMart Ext quality and background controls", () => {
    const model = product("apimart");
    const values = initModelUiControlValues(model, CONTEXT);
    expect(
      getVisibleModelUiControls(model, "primary", values, CONTEXT).map(
        (item) => item.id,
      ),
    ).toEqual(["gptVariant"]);
    expect(
      getVisibleModelUiControls(model, "advanced", values, CONTEXT).map(
        (item) => item.id,
      ),
    ).toEqual(["gptChannel", "gptCount"]);
    expect(model.defaultParams?.resolution).toBe("1K");
  });
});
