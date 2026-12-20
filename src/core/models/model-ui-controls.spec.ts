import { describe, expect, it } from "vitest";
import type { Model } from "../types";
import { t, setLanguage } from "../../i18n";
import { MODELS } from "../../models";
import { apimartMidjourney } from "../../models/apimart/catalog";
import {
  getVisibleModelUiControls,
  initModelUiControlValues,
  normalizeModelUiControlValues,
  resolveModelUiControlOptions,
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

  it("normalizes textfield, number, layer, and offline empty-options picker controls", () => {
    const comfyModel: Model = {
      id: "comfyui:custom",
      name: "Custom",
      provider: "ComfyUI",
      providerId: "comfyui",
      capabilities: { edit: true, generate: true },
      uiControls: [
        {
          id: "lora",
          labelKey: "",
          label: "LoRA",
          type: "picker",
          placement: "primary",
          defaultValue: "style_v1.safetensors",
        },
        {
          id: "cfg",
          labelKey: "",
          label: "CFG",
          type: "number",
          placement: "primary",
          defaultValue: 3.5,
          min: 1,
          max: 10,
        },
        {
          id: "prefix",
          labelKey: "",
          label: "Prefix",
          type: "textfield",
          placement: "advanced",
          defaultValue: "photo",
        },
        {
          id: "__layer__depth",
          labelKey: "",
          label: "Depth Layer",
          type: "layer",
          placement: "primary",
          defaultValue: "",
        },
      ],
      createPayload: () => ({}),
    };

    const initialized = initModelUiControlValues(comfyModel, GENERATE_CONTEXT);
    expect(initialized).toEqual({
      lora: "style_v1.safetensors",
      cfg: 3.5,
      prefix: "photo",
      __layer__depth: "",
    });

    const clamped = normalizeModelUiControlValues(
      comfyModel,
      {
        lora: "custom_offline.safetensors",
        cfg: 99,
        prefix: "studio",
        __layer__depth: "42",
      },
      GENERATE_CONTEXT,
    );
    expect(clamped).toEqual({
      lora: "custom_offline.safetensors",
      cfg: 10,
      prefix: "studio",
      __layer__depth: "42",
    });

    const nanFallback = normalizeModelUiControlValues(
      comfyModel,
      { cfg: "not-a-number" },
      GENERATE_CONTEXT,
    );
    expect(nanFallback.cfg).toBe(3.5);
  });

  it("places version and localized quality in primary controls and moves channels into advanced", () => {
    setLanguage("zh");
    const apimartGpt26 = MODELS.find((m) => m.id === "apimart-gpt-image-2-6")!;
    const values = initModelUiControlValues(apimartGpt26, GENERATE_CONTEXT);

    const primaryIds = getVisibleModelUiControls(
      apimartGpt26,
      "primary",
      values,
      GENERATE_CONTEXT,
    ).map((c) => c.id);
    const advancedIds = getVisibleModelUiControls(
      apimartGpt26,
      "advanced",
      values,
      GENERATE_CONTEXT,
    ).map((c) => c.id);

    expect(primaryIds).toEqual(["gptVariant", "gptQuality"]);
    expect(advancedIds).toContain("gptChannel");

    const qualityControl = apimartGpt26.uiControls!.find(
      (c) => c.id === "gptQuality",
    )!;
    const qualityLabels = resolveModelUiControlOptions(
      qualityControl,
      values,
      GENERATE_CONTEXT,
    ).map((opt) => (opt.labelKey ? t(opt.labelKey) : opt.label));
    expect(qualityLabels).toEqual([
      "自动",
      "低",
      "标准",
      "高质量",
      "超高",
      "最高",
    ]);

    const apimartNb3 = MODELS.find((m) => m.id === "apimart-nano-banana-3")!;
    const nbValues = initModelUiControlValues(apimartNb3, GENERATE_CONTEXT);
    expect(
      getVisibleModelUiControls(apimartNb3, "primary", nbValues, GENERATE_CONTEXT),
    ).toEqual([]);
    expect(
      getVisibleModelUiControls(
        apimartNb3,
        "advanced",
        nbValues,
        GENERATE_CONTEXT,
      ).map((c) => c.id),
    ).toContain("nbChannel");

    // Tooltips are attached only to variant/channel controls and translate in zh & en.
    const variantControl = apimartGpt26.uiControls!.find(
      (c) => c.id === "gptVariant",
    )!;
    const channelControl = apimartGpt26.uiControls!.find(
      (c) => c.id === "gptChannel",
    )!;
    for (const control of [variantControl, channelControl]) {
      const opts = resolveModelUiControlOptions(
        control,
        values,
        GENERATE_CONTEXT,
      );
      for (const opt of opts) {
        expect(opt.tooltipKey).toBeTruthy();
        setLanguage("zh");
        expect(t(opt.tooltipKey!)).not.toBe(opt.tooltipKey);
        setLanguage("en");
        expect(t(opt.tooltipKey!)).not.toBe(opt.tooltipKey);
      }
    }
    for (const opt of resolveModelUiControlOptions(
      qualityControl,
      values,
      GENERATE_CONTEXT,
    )) {
      expect(opt.tooltipKey).toBeUndefined();
      expect(opt.tooltip).toBeUndefined();
    }
    setLanguage("zh");
  });

  it("prevents stale hidden SVG output state from hiding raster controls or leaking into bitmap payloads", () => {
    const falGpt = MODELS.find((m) => m.id === "fal-gpt-image-2-6")!;
    const gptEditAdvanced = getVisibleModelUiControls(
      falGpt,
      "advanced",
      { gptOutput: "svg", gptBackground: "auto", gptCount: 1 },
      { isEditMode: true, hasImageInputs: true },
    ).map((c) => c.id);
    expect(gptEditAdvanced).toContain("gptBackground");
    expect(gptEditAdvanced).toContain("gptCount");

    const apimartNb3 = MODELS.find((m) => m.id === "apimart-nano-banana-3")!;
    const nb3ExtControls = getVisibleModelUiControls(
      apimartNb3,
      "advanced",
      { nbChannel: "ext", nbOutput: "svg", nbBackground: "auto" },
      GENERATE_CONTEXT,
    ).map((c) => c.id);
    expect(nb3ExtControls).not.toContain("nbOutput");
    expect(nb3ExtControls).toContain("nbBackground");
    const nb3ExtPayload = apimartNb3.createPayload({
      prompt: "icon",
      width: 1024,
      height: 1024,
      isEditMode: false,
      nbChannel: "ext",
      nbOutput: "svg",
    });
    expect(nb3ExtPayload._sdkParams?.apimartNanoBanana3Task).toBe("generate");
  });
});
