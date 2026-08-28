import type { Model, ModelUiControl } from "../../core/types";
import {
  getVisibleModelUiControls,
  initModelUiControlValues,
  isModelUiControlDisabled,
  normalizeModelUiControlValues,
  resolveModelUiControlOptions,
  updateModelUiControlValue,
} from "../../core/models/model-ui-controls";
import { t } from "../../i18n";
import { SpPicker } from "../../shared/components/SpPicker";
import { SpSlider } from "../../shared/components/SpSlider";
import { ToggleButton, ToggleGroup } from "../../shared/components/ToggleGroup";
import type { EditControls } from "./use-cases/run-edit-generation";

interface Props {
  model: Model;
  placement: ModelUiControl["placement"];
  controls: EditControls;
  onChange: (patch: Partial<EditControls>) => void;
  isEditMode: boolean;
  hasImageInputs: boolean;
}

export function getRenderedModelUiControls({
  model,
  placement,
  controls,
  isEditMode,
  hasImageInputs,
}: Omit<Props, "onChange">): readonly ModelUiControl[] {
  const context = { isEditMode, hasImageInputs };
  const values = normalizeModelUiControlValues(
    model,
    controls.modelParams || initModelUiControlValues(model, context),
    context,
  );
  return getVisibleModelUiControls(model, placement, values, context);
}

export const ModelUiControls = ({
  model,
  placement,
  controls,
  onChange,
  isEditMode,
  hasImageInputs,
}: Props) => {
  const context = { isEditMode, hasImageInputs };
  const values = normalizeModelUiControlValues(
    model,
    controls.modelParams || initModelUiControlValues(model, context),
    context,
  );
  const definitions = getVisibleModelUiControls(
    model,
    placement,
    values,
    context,
  );

  const patchValue = (controlId: string, value: string | number | boolean) => {
    onChange({
      modelParams: updateModelUiControlValue(
        model,
        values,
        controlId,
        value,
        context,
      ),
    });
  };

  return definitions.map((control) => {
    const value = values[control.id] ?? control.defaultValue;
    const options = resolveModelUiControlOptions(control, values, context).map(
      (option) => ({
        value: option.value,
        label: option.labelKey
          ? t(option.labelKey)
          : option.label || option.value,
      }),
    );
    const disabled = isModelUiControlDisabled(control, values, context);

    return (
      <div key={control.id}>
        <sp-label>
          {t(control.labelKey)}
          {control.type === "slider" ? `: ${value}` : ""}
        </sp-label>

        {control.type === "picker" && (
          <SpPicker
            value={String(value)}
            options={options}
            onChange={(next) => patchValue(control.id, next)}
            style={{ width: "100%" }}
          />
        )}

        {control.type === "segments" && (
          <ToggleGroup
            value={String(value)}
            options={options}
            onChange={(next) => patchValue(control.id, next)}
          />
        )}

        {control.type === "slider" && (
          <SpSlider
            min={control.min ?? 0}
            max={control.max ?? 100}
            step={control.step ?? 1}
            value={Number(value)}
            disabled={disabled}
            onChange={(next) => patchValue(control.id, next)}
          />
        )}

        {control.type === "toggle" && (
          <ToggleButton
            selected={value === true}
            onChange={(next) => patchValue(control.id, next)}
          >
            {value === true ? t("option_on") : t("option_off")}
          </ToggleButton>
        )}

        {disabled && control.disabledHintKey && (
          <sp-body
            size="XS"
            style={{ color: "#999", display: "block", marginTop: "4px" }}
          >
            {t(control.disabledHintKey)}
          </sp-body>
        )}
      </div>
    );
  });
};
