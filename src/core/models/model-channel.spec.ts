import { describe, expect, it } from "vitest";
import grsaiGptImage2 from "../../models/grsai/gpt_image_2";
import grsaiNanoBanana2 from "../../models/grsai/nano_banana_2";
import grsaiNanoBananaPro from "../../models/grsai/nano_banana_pro";
import { apimartGrokImagine20 } from "../../models/apimart/catalog";
import {
  getAvailableModelChannels,
  getEffectiveModelSettings,
} from "./model-channel";

describe("Grsai model channels", () => {
  it("uses the common channel contract for every routed model", () => {
    expect(grsaiGptImage2.channels?.map((channel) => channel.id)).toEqual([
      "standard",
      "vip",
    ]);
    expect(grsaiNanoBanana2.channels?.map((channel) => channel.id)).toEqual([
      "standard",
      "cl-1k",
      "cl-2k",
      "cl-4k",
    ]);
    expect(grsaiNanoBananaPro.channels?.map((channel) => channel.id)).toEqual([
      "standard",
      "vt",
      "cl",
      "vip",
      "4k-vip",
    ]);
  });

  it("shows resolution only for channels that accept a separate value", () => {
    expect(
      getEffectiveModelSettings(grsaiNanoBanana2, "standard").capabilities
        .resolution,
    ).toBe(true);
    expect(
      getEffectiveModelSettings(grsaiNanoBanana2, "cl-2k").capabilities
        .resolution,
    ).toBe(false);
    expect(
      getEffectiveModelSettings(grsaiNanoBananaPro, "vt").capabilities
        .resolution,
    ).toBe(true);
    expect(
      getEffectiveModelSettings(grsaiNanoBananaPro, "4k-vip").capabilities
        .resolution,
    ).toBe(false);
    expect(
      getEffectiveModelSettings(grsaiGptImage2, "standard").capabilities
        .resolution,
    ).toBe(false);
    expect(
      getEffectiveModelSettings(grsaiGptImage2, "vip").capabilities.resolution,
    ).toBe(true);
  });

  it("keeps a single effective channel available without requiring a picker", () => {
    expect(getAvailableModelChannels(apimartGrokImagine20, true)).toHaveLength(
      1,
    );
    expect(
      getEffectiveModelSettings(apimartGrokImagine20, undefined, true).channel
        ?.id,
    ).toBe("official");

    // Detached generation WITH external image inputs also filters out maxImages: 0 channels.
    expect(
      getAvailableModelChannels(apimartGrokImagine20, false, true).map(
        (ch) => ch.id,
      ),
    ).toEqual(["official"]);
    const withRefs = getEffectiveModelSettings(
      apimartGrokImagine20,
      "standard",
      false,
      true,
    );
    expect(withRefs.channel?.id).toBe("official");
    expect(withRefs.refImagesEnabled).toBe(true);
    expect(withRefs.maxRefImages).toBe(3);
  });
});
