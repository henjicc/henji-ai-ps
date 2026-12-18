import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { Model, ModelUiControl } from "../../core/types";
import {
  getVisibleModelUiControls,
  initModelUiControlValues,
  isModelUiControlDisabled,
  normalizeModelUiControlValues,
  resolveModelUiControlOptions,
  updateModelUiControlValue,
} from "../../core/models/model-ui-controls";
import {
  listDocumentLayers,
  type DocumentLayerSummary,
} from "../../photoshop/queries/comfy-capture";
import { t } from "../../i18n";
import { SpPicker } from "../../shared/components/SpPicker";
import { SpSlider } from "../../shared/components/SpSlider";
import { SpTextfield } from "../../shared/components/SpTextfield";
import { ToggleButton, ToggleGroup } from "../../shared/components/ToggleGroup";
import { Tooltip } from "../../shared/components/Tooltip";
import { UXPIcon } from "../../shared/components/UXPIcon";
import type { EditControls } from "./use-cases/run-edit-generation";

interface Props {
  model: Model;
  placement: ModelUiControl["placement"];
  controls: EditControls;
  onChange: (patch: Partial<EditControls>) => void;
  isEditMode: boolean;
  hasImageInputs: boolean;
}

function clampNumber(value: number, min?: number, max?: number): number {
  let result = value;
  if (min !== undefined) result = Math.max(min, result);
  if (max !== undefined) result = Math.min(max, result);
  return result;
}

function NumberControlField({
  value,
  min,
  max,
  onCommit,
}: {
  value: number;
  min?: number;
  max?: number;
  onCommit: (next: number) => void;
}) {
  const [draft, setDraft] = useState(() => String(value));
  const lastCommittedRef = useRef<number>(value);

  useEffect(() => {
    if (value !== lastCommittedRef.current) {
      lastCommittedRef.current = value;
      setDraft(String(value));
    }
  }, [value]);

  const handleChange = (text: string) => {
    setDraft(text);
    const trimmed = text.trim();
    if (trimmed === "" || trimmed === "-" || trimmed.endsWith(".")) return;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return;
    const clamped = clampNumber(parsed, min, max);
    lastCommittedRef.current = clamped;
    onCommit(clamped);
  };

  const handleBlur = () => {
    const trimmed = draft.trim();
    const parsed = Number(trimmed);
    if (trimmed === "" || !Number.isFinite(parsed)) {
      setDraft(String(lastCommittedRef.current));
      return;
    }
    const clamped = clampNumber(parsed, min, max);
    lastCommittedRef.current = clamped;
    setDraft(String(clamped));
    if (clamped !== value) {
      onCommit(clamped);
    }
  };

  return (
    <div onBlur={handleBlur}>
      <SpTextfield
        value={draft}
        onChange={handleChange}
        style={{ width: "100%" }}
      />
    </div>
  );
}

function LayerControlField({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  const [layers, setLayers] = useState<DocumentLayerSummary[]>([]);

  const refreshLayers = useCallback(() => {
    void listDocumentLayers()
      .then((list) => setLayers(list))
      .catch(() => setLayers([]));
  }, []);

  useEffect(() => {
    refreshLayers();
  }, [refreshLayers]);

  const options = [
    { value: "", label: t("comfy_layer_auto_none") },
    ...layers.map((layer) => ({
      value: String(layer.id),
      label: `${"  ".repeat(Math.min(layer.depth, 4))}${layer.name || `#${layer.id}`}`,
    })),
  ];

  if (value && !options.some((opt) => opt.value === value)) {
    options.push({ value, label: `#${value}` });
  }

  return (
    <div style={{ display: "flex", alignItems: "center" }}>
      <div style={{ flex: 1, minWidth: 0, marginRight: "6px" }}>
        <SpPicker
          value={value}
          options={options}
          onChange={onChange}
          style={{ width: "100%" }}
        />
      </div>
      <sp-action-button
        size="s"
        quiet
        style={{ flexShrink: 0 }}
        title={t("comfy_btn_refresh_layers")}
        onClick={refreshLayers}
      >
        <UXPIcon icon={RefreshCw} size={13} />
      </sp-action-button>
    </div>
  );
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
    const resolvedOptions = resolveModelUiControlOptions(
      control,
      values,
      context,
    ).map((option) => ({
      value: option.value,
      label: option.labelKey
        ? t(option.labelKey)
        : option.label || option.value,
      tooltip: option.tooltipKey ? t(option.tooltipKey) : option.tooltip,
    }));
    const pickerOptions =
      resolvedOptions.length > 0
        ? resolvedOptions
        : String(value)
          ? [{ value: String(value), label: String(value) }]
          : [];
    const selectedOptionTooltip = resolvedOptions.find(
      (opt) => opt.value === String(value),
    )?.tooltip;
    const controlTooltip = control.tooltipKey
      ? t(control.tooltipKey)
      : control.tooltip;
    const pickerTooltip = selectedOptionTooltip || controlTooltip;
    const disabled = isModelUiControlDisabled(control, values, context);
    const labelText = control.label || t(control.labelKey);

    return (
      <div key={control.id}>
        <sp-label>
          {labelText}
          {control.type === "slider" ? `: ${value}` : ""}
        </sp-label>

        {control.type === "picker" && (
          <Tooltip content={pickerTooltip} fullWidth>
            <SpPicker
              value={String(value)}
              options={pickerOptions}
              onChange={(next) => patchValue(control.id, next)}
              style={{ width: "100%" }}
            />
          </Tooltip>
        )}

        {control.type === "segments" && (
          <ToggleGroup
            value={String(value)}
            options={resolvedOptions}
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

        {control.type === "textfield" && (
          <SpTextfield
            value={String(value)}
            onChange={(next) => patchValue(control.id, next)}
            style={{ width: "100%" }}
          />
        )}

        {control.type === "number" && (
          <NumberControlField
            value={Number(value)}
            min={control.min}
            max={control.max}
            onCommit={(next) => patchValue(control.id, next)}
          />
        )}

        {control.type === "layer" && (
          <LayerControlField
            value={String(value)}
            onChange={(next) => patchValue(control.id, next)}
          />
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
