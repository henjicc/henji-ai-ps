import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import type { EditControls } from "../../features/edit/use-cases/run-edit-generation";
import type { ModelUiControlValue } from "../../core/types";
import type {
  LayerListResult,
  ResolvedModelUiState,
  ResolvedUiControl,
} from "../../webview-bridge/protocol";
import { rpc } from "../../webview-bridge/client";
import { t } from "../../i18n";
import {
  PsButton,
  PsInput,
  PsSegmented,
  PsSelect,
  PsSliderField,
  PsTextarea,
  PsToggleButton,
  PsTooltip,
} from "./ui";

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
    if (clamped !== value) onCommit(clamped);
  };

  return <PsInput value={draft} onChange={handleChange} onBlur={handleBlur} />;
}

function LayerControlField({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  const [layers, setLayers] = useState<LayerListResult>([]);

  const refreshLayers = useCallback(() => {
    void rpc<LayerListResult>("models.listDocumentLayers")
      .then((list) => setLayers(list || []))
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
    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <PsSelect value={value} options={options} onChange={onChange} />
      </div>
      <PsButton
        variant="quiet"
        title={t("comfy_btn_refresh_layers")}
        onClick={refreshLayers}
      >
        <RefreshCw size={13} />
      </PsButton>
    </div>
  );
}

function DynamicControlList({
  controls,
  onPatchParam,
}: {
  controls: ResolvedUiControl[];
  onPatchParam: (id: string, value: ModelUiControlValue) => void;
}) {
  return (
    <>
      {controls.map((control) => {
        const pickerOptions =
          control.options.length > 0
            ? control.options
            : String(control.value)
              ? [{ value: String(control.value), label: String(control.value) }]
              : [];
        const selectedOptionTooltip = control.options.find(
          (opt) => opt.value === String(control.value),
        )?.tooltip;
        const pickerTooltip = selectedOptionTooltip || control.tooltip;

        if (control.type === "slider") {
          return (
            <div className="ps-field" key={control.id}>
              <PsSliderField
                label={control.label}
                min={control.min ?? 0}
                max={control.max ?? 100}
                step={control.step ?? 1}
                value={Number(control.value)}
                disabled={control.disabled}
                onChange={(next) => onPatchParam(control.id, next)}
              />
              {control.disabled && control.disabledHint && (
                <p className="ps-hint">{control.disabledHint}</p>
              )}
            </div>
          );
        }

        return (
          <div className="ps-field" key={control.id}>
            <span className="ps-label">{control.label}</span>

            {control.type === "picker" && (
              <PsTooltip content={pickerTooltip} fullWidth>
                <PsSelect
                  value={String(control.value)}
                  options={pickerOptions}
                  disabled={control.disabled}
                  onChange={(next) => onPatchParam(control.id, next)}
                />
              </PsTooltip>
            )}

            {control.type === "segments" && (
              <PsSegmented
                value={String(control.value)}
                options={control.options}
                disabled={control.disabled}
                onChange={(next) => onPatchParam(control.id, next)}
              />
            )}

            {control.type === "toggle" && (
              <div>
                <PsToggleButton
                  selected={control.value === true}
                  disabled={control.disabled}
                  onChange={(next) => onPatchParam(control.id, next)}
                >
                  {control.value === true ? t("option_on") : t("option_off")}
                </PsToggleButton>
              </div>
            )}

            {control.type === "textfield" && (
              <PsInput
                value={String(control.value)}
                onChange={(next) => onPatchParam(control.id, next)}
              />
            )}

            {control.type === "number" && (
              <NumberControlField
                value={Number(control.value)}
                min={control.min}
                max={control.max}
                onCommit={(next) => onPatchParam(control.id, next)}
              />
            )}

            {control.type === "layer" && (
              <LayerControlField
                value={String(control.value)}
                onChange={(next) => onPatchParam(control.id, next)}
              />
            )}

            {control.disabled && control.disabledHint && (
              <p className="ps-hint">{control.disabledHint}</p>
            )}
          </div>
        );
      })}
    </>
  );
}

export function ModelControlsView({
  uiState,
  controls,
  onChange,
}: {
  uiState: ResolvedModelUiState;
  controls: EditControls;
  onChange: (patch: Partial<EditControls>) => void;
}) {
  const [open, setOpen] = useState(false);
  const caps = uiState.capabilities;
  const pl = uiState.paramLimits;

  const patchModelParam = (id: string, value: ModelUiControlValue) => {
    onChange({
      modelParams: {
        ...uiState.normalizedModelParams,
        [id]: value,
      },
    });
  };

  const showChannel = uiState.channels.length > 1 && Boolean(uiState.activeChannelId);
  const quantityMax = caps.maxImages || caps.maxMultiImage || 4;
  const hasAdvanced = Boolean(
    showChannel ||
      caps.auto_size ||
      caps.multi_image ||
      caps.optimize_prompt ||
      caps.google_search ||
      caps.negative_prompt ||
      caps.steps ||
      caps.max_size_input ||
      uiState.advancedControls.length > 0,
  );

  return (
    <>
      <DynamicControlList
        controls={uiState.primaryControls}
        onPatchParam={patchModelParam}
      />

      {caps.quality && (
        <div className="ps-field">
          <span className="ps-label">{t("label_quality")}</span>
          <PsSegmented
            value={controls.qualityHigh ? "high" : "basic"}
            options={[
              {
                value: "basic",
                label: caps.quality_ui ? t("option_quality_medium") : "2K",
              },
              {
                value: "high",
                label: caps.quality_ui ? t("option_quality_high") : "4K",
              },
            ]}
            onChange={(v) => onChange({ qualityHigh: v === "high" })}
          />
        </div>
      )}

      {uiState.showQualitySelect && (
        <div className="ps-field">
          <span className="ps-label">{t("label_quality")}</span>
          <PsSelect
            value={controls.qualitySelect ?? "auto"}
            options={uiState.qualityOptions.map((quality) => ({
              value: quality,
              label: t(`option_quality_${quality}`),
            }))}
            onChange={(v) => onChange({ qualitySelect: v })}
          />
        </div>
      )}

      {caps.resolution && (
        <div className="ps-field">
          <span className="ps-label">{t("label_resolution")}</span>
          <PsSegmented
            value={uiState.effectiveResolution}
            options={uiState.resolutionOptions.map((r) => ({
              value: r,
              label: r === "auto" ? t("option_background_auto") : r,
            }))}
            onChange={(v) =>
              onChange({ resolution: v as EditControls["resolution"] })
            }
          />
        </div>
      )}

      {hasAdvanced && (
        <div className="ps-field">
          <button
            type="button"
            className="ps-collapsible-header"
            onClick={() => setOpen((o) => !o)}
          >
            <span>{t("label_advanced")}</span>
            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>

          {open && (
            <div className="ps-stack" style={{ paddingTop: "6px" }}>
              {showChannel && uiState.activeChannelId && (
                <div className="ps-field">
                  <span className="ps-label">{t("label_channel")}</span>
                  <PsTooltip content={uiState.activeChannelTooltip} fullWidth>
                    <PsSelect
                      value={uiState.activeChannelId}
                      options={uiState.channels.map((ch) => ({
                        value: ch.id,
                        label: ch.label,
                      }))}
                      onChange={(channel) => onChange({ channel })}
                    />
                  </PsTooltip>
                </div>
              )}

              <DynamicControlList
                controls={uiState.advancedControls}
                onPatchParam={patchModelParam}
              />

              {caps.multi_image && (
                <PsSliderField
                  label={t("label_quantity")}
                  min={1}
                  max={quantityMax}
                  value={controls.quantity ?? 1}
                  defaultValue={1}
                  onChange={(n) => onChange({ quantity: n })}
                />
              )}

              {caps.auto_size && (
                <div className="ps-field">
                  <span className="ps-label">{t("label_auto_size")}</span>
                  <div className="ps-segmented">
                    <PsToggleButton
                      selected={controls.autoSizeMode === "2K"}
                      onChange={() =>
                        onChange({
                          autoSizeMode:
                            controls.autoSizeMode === "2K" ? null : "2K",
                        })
                      }
                    >
                      2K
                    </PsToggleButton>
                    <PsToggleButton
                      selected={controls.autoSizeMode === "4K"}
                      onChange={() =>
                        onChange({
                          autoSizeMode:
                            controls.autoSizeMode === "4K" ? null : "4K",
                        })
                      }
                    >
                      4K
                    </PsToggleButton>
                  </div>
                </div>
              )}

              {caps.optimize_prompt && (
                <div className="ps-field">
                  <span className="ps-label">{t("label_optimize_prompt")}</span>
                  <div>
                    <PsToggleButton
                      selected={controls.optimizePrompt === "auto"}
                      onChange={(s) =>
                        onChange({ optimizePrompt: s ? "auto" : "disabled" })
                      }
                    >
                      {controls.optimizePrompt === "auto"
                        ? t("option_on")
                        : t("option_off")}
                    </PsToggleButton>
                  </div>
                </div>
              )}

              {caps.google_search && (
                <div className="ps-field">
                  <span className="ps-label">{t("label_google_search")}</span>
                  <div>
                    <PsToggleButton
                      selected={Boolean(controls.googleSearch)}
                      onChange={(s) => onChange({ googleSearch: s })}
                    >
                      {controls.googleSearch ? t("option_on") : t("option_off")}
                    </PsToggleButton>
                  </div>
                </div>
              )}

              {caps.negative_prompt && (
                <div className="ps-field">
                  <span className="ps-label">{t("label_negative_prompt")}</span>
                  <PsTextarea
                    value={controls.negativePrompt ?? ""}
                    placeholder={t("placeholder_negative_prompt")}
                    onChange={(v) => onChange({ negativePrompt: v })}
                    rows={2}
                  />
                </div>
              )}

              {caps.steps && (
                <PsSliderField
                  label={t("label_steps")}
                  min={pl.steps?.min ?? 1}
                  max={pl.steps?.max ?? 100}
                  value={controls.steps ?? pl.steps?.default ?? 30}
                  defaultValue={pl.steps?.default ?? 30}
                  onChange={(n) => onChange({ steps: n })}
                />
              )}

              {caps.max_size_input && (
                <PsSliderField
                  label={t("label_max_size")}
                  min={pl.maxSize?.min ?? 64}
                  max={pl.maxSize?.max ?? 4096}
                  step={64}
                  value={controls.maxSize ?? pl.maxSize?.default ?? 2048}
                  defaultValue={pl.maxSize?.default ?? 2048}
                  onChange={(n) => onChange({ maxSize: n })}
                />
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
