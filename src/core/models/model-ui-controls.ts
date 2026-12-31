import type {
  GenerateOptions,
  Model,
  ModelUiControl,
  ModelUiControlContext,
  ModelUiControlOption,
  ModelUiControlValue,
} from "../types";
import {
  getEffectiveModelSettings,
  resolveEffectiveResolution,
} from "./model-channel";

export type ModelUiControlValues = Record<string, ModelUiControlValue>;

/** Capability-driven control values collected from the panel UI. */
export interface GenControls {
  channel?: string;
  optimizePrompt?: string;
  autoSizeMode?: "2K" | "4K" | null;
  resolution?: string;
  qualityHigh?: boolean;
  qualitySelect?: string;
  negativePrompt?: string;
  steps?: number;
  maxSize?: number;
  googleSearch?: boolean;
  quantity?: number;
  modelParams?: ModelUiControlValues;
}

function normalizeByDefinition(
  controls: readonly ModelUiControl[],
  source: ModelUiControlValues,
  context: ModelUiControlContext,
): ModelUiControlValues {
  const values = { ...source };
  for (const control of controls) {
    let value = values[control.id] ?? control.defaultValue;
    if (control.type === "slider" || control.type === "number") {
      const numeric = Number(value);
      let resolved = Number.isFinite(numeric)
        ? numeric
        : Number(control.defaultValue);
      if (!Number.isFinite(resolved)) resolved = 0;
      if (control.min !== undefined) resolved = Math.max(control.min, resolved);
      if (control.max !== undefined) resolved = Math.min(control.max, resolved);
      value = resolved;
    } else if (control.type === "toggle") {
      value = Boolean(value);
    } else if (
      control.type === "textfield" ||
      control.type === "layer" ||
      control.type === "lora_stack"
    ) {
      value = value === undefined || value === null ? "" : String(value);
    } else {
      const options = resolveModelUiControlOptions(control, values, context);
      const strVal =
        value === undefined || value === null ? "" : String(value);
      if (control.preserveUnknownValue && strVal.length > 0) {
        value = strVal;
      } else if (
        options.length > 0 &&
        !options.some((option) => option.value === strVal)
      ) {
        value = options[0].value;
      } else if (options.length === 0) {
        value = strVal;
      }
    }
    values[control.id] = value;
  }
  return values;
}

export function normalizeModelUiControlValues(
  model: Model,
  source: ModelUiControlValues,
  context: ModelUiControlContext,
): ModelUiControlValues {
  const controls = model.uiControls || [];
  let values = normalizeByDefinition(controls, source, context);
  if (model.normalizeUiControlValues) {
    values = model.normalizeUiControlValues(values, context);
    values = normalizeByDefinition(controls, values, context);
  }
  return values;
}

export function initModelUiControlValues(
  model: Model,
  context: ModelUiControlContext,
): ModelUiControlValues {
  const defaults = Object.fromEntries(
    (model.uiControls || []).map((control) => [
      control.id,
      control.defaultValue,
    ]),
  );
  return normalizeModelUiControlValues(model, defaults, context);
}

export function updateModelUiControlValue(
  model: Model,
  current: ModelUiControlValues,
  controlId: string,
  value: ModelUiControlValue,
  context: ModelUiControlContext,
): ModelUiControlValues {
  return normalizeModelUiControlValues(
    model,
    { ...current, [controlId]: value },
    context,
  );
}

export function resolveModelUiControlOptions(
  control: ModelUiControl,
  values: ModelUiControlValues,
  context: ModelUiControlContext,
): readonly ModelUiControlOption[] {
  if (!control.options) return [];
  return typeof control.options === "function"
    ? control.options(values, context)
    : control.options;
}

export function isModelUiControlVisible(
  control: ModelUiControl,
  values: ModelUiControlValues,
  context: ModelUiControlContext,
): boolean {
  return control.visibleWhen?.(values, context) !== false;
}

export function isModelUiControlDisabled(
  control: ModelUiControl,
  values: ModelUiControlValues,
  context: ModelUiControlContext,
): boolean {
  return control.disabledWhen?.(values, context) === true;
}

export function getVisibleModelUiControls(
  model: Model,
  placement: ModelUiControl["placement"],
  values: ModelUiControlValues,
  context: ModelUiControlContext,
): readonly ModelUiControl[] {
  return (model.uiControls || []).filter(
    (control) =>
      control.placement === placement &&
      isModelUiControlVisible(control, values, context),
  );
}

/** Build model-specific options from capabilities + UI control values. */
export function collectModelOptions(
  model: Model,
  controls: GenControls,
  isEditMode = false,
  hasImageInputs = isEditMode,
): Partial<GenerateOptions> {
  const settings = getEffectiveModelSettings(
    model,
    controls.channel,
    isEditMode,
    hasImageInputs,
  );
  const caps = settings.capabilities;
  const defaults = settings.defaultParams;
  const out: Partial<GenerateOptions> = {};

  if (settings.channel) out.channel = settings.channel.id;

  if (caps.optimize_prompt)
    out.optimizePrompt = controls.optimizePrompt || "disabled";
  if (caps.negative_prompt) out.negativePrompt = controls.negativePrompt || "";
  if (caps.steps) out.steps = Number(controls.steps ?? 30);
  if (caps.max_size_input) out.maxSize = Number(controls.maxSize ?? 2048);
  if (caps.resolution) {
    out.resolution =
      resolveEffectiveResolution(settings, controls.resolution) ||
      (defaults.resolution as string) ||
      "2K";
  }
  if (caps.quality) out.quality = controls.qualityHigh ? "high" : "basic";
  if (caps.quality_select) {
    const requestedQuality = controls.qualitySelect;
    const validQuality =
      requestedQuality &&
      (!settings.qualityOptions?.length ||
        settings.qualityOptions.includes(requestedQuality))
        ? requestedQuality
        : (defaults.quality as string) ||
          settings.qualityOptions?.[0] ||
          "auto";
    out.quality = validQuality;
  }
  if (caps.google_search) out.googleSearch = Boolean(controls.googleSearch);

  if (model.uiControls?.length) {
    const context = { isEditMode, hasImageInputs };
    Object.assign(
      out,
      normalizeModelUiControlValues(
        model,
        controls.modelParams || initModelUiControlValues(model, context),
        context,
      ),
    );
  }

  return out;
}
