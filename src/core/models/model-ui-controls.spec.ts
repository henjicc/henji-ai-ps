import { describe, expect, it } from "vitest";
import { apimartMidjourney } from "../../models/apimart/catalog";
import {
  getVisibleModelUiControls,
  initModelUiControlValues,
  updateModelUiControlValue,
} from "./model-ui-controls";

const GENERATE_CONTEXT = { isEditMode: false, hasImageInputs: false };

describe("model UI controls", () => {
  it("initializes Midjourney with stable V8.2 and 1K defaults", () => {
    const values = initModelUiControlValues(
      apimartMidjourney,
      GENERATE_CONTEXT,
    );
    expect(values).toMatchObject({
      midjourneyVersion: "8.2",
      resolution: "1K",
      midjourneyStylize: 100,
      midjourneySpeed: "relax",
      midjourneyRepeat: 1,
    });
  });

  it("resets incompatible resolution and repeat selections", () => {
    let values = initModelUiControlValues(apimartMidjourney, GENERATE_CONTEXT);
    values = updateModelUiControlValue(
      apimartMidjourney,
      values,
      "resolution",
      "2K",
      GENERATE_CONTEXT,
    );
    values = updateModelUiControlValue(
      apimartMidjourney,
      values,
      "midjourneyVersion",
      "7",
      GENERATE_CONTEXT,
    );
    expect(values.resolution).toBe("1K");

    values = updateModelUiControlValue(
      apimartMidjourney,
      values,
      "midjourneySpeed",
      "fast",
      GENERATE_CONTEXT,
    );
    values = updateModelUiControlValue(
      apimartMidjourney,
      values,
      "midjourneyRepeat",
      4,
      GENERATE_CONTEXT,
    );
    values = updateModelUiControlValue(
      apimartMidjourney,
      values,
      "midjourneySpeed",
      "relax",
      GENERATE_CONTEXT,
    );
    expect(values.midjourneyRepeat).toBe(1);
  });

  it("shows image weight only when the active mode has image input", () => {
    const values = initModelUiControlValues(
      apimartMidjourney,
      GENERATE_CONTEXT,
    );
    const withoutImages = getVisibleModelUiControls(
      apimartMidjourney,
      "primary",
      values,
      GENERATE_CONTEXT,
    );
    const withImages = getVisibleModelUiControls(
      apimartMidjourney,
      "primary",
      values,
      { ...GENERATE_CONTEXT, hasImageInputs: true },
    );
    expect(
      withoutImages.some((item) => item.id === "midjourneyImageWeight"),
    ).toBe(false);
    expect(withImages.some((item) => item.id === "midjourneyImageWeight")).toBe(
      true,
    );
  });

  it("shows legacy quality only for compatible Midjourney versions", () => {
    let values = initModelUiControlValues(
      apimartMidjourney,
      GENERATE_CONTEXT,
    );
    expect(
      getVisibleModelUiControls(
        apimartMidjourney,
        "advanced",
        values,
        GENERATE_CONTEXT,
      ).some((item) => item.id === "midjourneyQuality"),
    ).toBe(false);

    values = updateModelUiControlValue(
      apimartMidjourney,
      values,
      "midjourneyVersion",
      "7",
      GENERATE_CONTEXT,
    );
    values = updateModelUiControlValue(
      apimartMidjourney,
      values,
      "midjourneyQuality",
      "2",
      GENERATE_CONTEXT,
    );
    expect(
      getVisibleModelUiControls(
        apimartMidjourney,
        "advanced",
        values,
        GENERATE_CONTEXT,
      ).some((item) => item.id === "midjourneyQuality"),
    ).toBe(true);

    values = updateModelUiControlValue(
      apimartMidjourney,
      values,
      "midjourneyVersion",
      "8.2",
      GENERATE_CONTEXT,
    );
    expect(values.midjourneyQuality).toBe("1");
  });
});
