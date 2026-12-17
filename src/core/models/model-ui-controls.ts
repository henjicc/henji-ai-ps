import type {
  Model,
  ModelUiControl,
  ModelUiControlContext,
  ModelUiControlOption,
  ModelUiControlValue,
} from "../types";

export type ModelUiControlValues = Record<string, ModelUiControlValue>;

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
    } else if (control.type === "textfield" || control.type === "layer") {
      value = value === undefined || value === null ? "" : String(value);
    } else {
      const options = resolveModelUiControlOptions(control, values, context);
      if (
        options.length > 0 &&
        !options.some((option) => option.value === String(value))
      ) {
        value = options[0].value;
      } else if (options.length === 0) {
        value = value === undefined || value === null ? "" : String(value);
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
