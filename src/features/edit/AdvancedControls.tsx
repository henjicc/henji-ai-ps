import { useState } from "react";
import type { Model } from "../../core/types";
import { t } from "../../i18n";
import { SpPicker } from "../../shared/components/SpPicker";
import { SpSlider } from "../../shared/components/SpSlider";
import { SpTextfield } from "../../shared/components/SpTextfield";
import { ToggleGroup, ToggleButton } from "../../shared/components/ToggleGroup";
import type { EditControls } from "./use-cases/run-edit-generation";
import {
  getAvailableModelChannels,
  getEffectiveModelSettings,
  resolveEffectiveResolution,
} from "../../core/models/model-channel";
import { initModelUiControlValues } from "../../core/models/model-ui-controls";
import { getRenderedModelUiControls, ModelUiControls } from "./ModelUiControls";

interface Props {
  model: Model;
  controls: EditControls;
  onChange: (patch: Partial<EditControls>) => void;
  isEditMode?: boolean;
  hasImageInputs?: boolean;
}

/** Build initial control values for a model from its defaults + paramLimits. */
export function initControls(model: Model, isEditMode = false): EditControls {
  const settings = getEffectiveModelSettings(model, undefined, isEditMode);
  const dp = settings.defaultParams;
  const pl = model.paramLimits || {};
  return {
    channel: settings.channel?.id,
    optimizePrompt: "disabled",
    autoSizeMode: null,
    resolution:
      (resolveEffectiveResolution(settings) as EditControls["resolution"]) ||
      "2K",
    qualityHigh: dp.quality === "high",
    qualitySelect: (dp.quality as string) || "auto",
    negativePrompt: (dp.negativePrompt as string) || "",
    steps: (dp.steps as number) ?? pl.steps?.default ?? 30,
    maxSize: (dp.maxSize as number) ?? pl.maxSize?.default ?? 2048,
    googleSearch: Boolean(dp.googleSearch),
    quantity: (dp.quantity as number) || 1,
    modelParams: initModelUiControlValues(model, {
      isEditMode,
      hasImageInputs: isEditMode,
    }),
  };
}

/** Provider route selector shared by every channel-based model. */
const ChannelControl = ({
  model,
  controls,
  onChange,
  isEditMode = false,
}: Props) => {
  const channels = getAvailableModelChannels(model, isEditMode);
  const settings = getEffectiveModelSettings(
    model,
    controls.channel,
    isEditMode,
  );
  if (channels.length <= 1 || !settings.channel) return null;

  return (
    <div>
      <sp-label>{t("label_channel")}</sp-label>
      <SpPicker
        value={settings.channel.id}
        options={channels.map((channel) => ({
          value: channel.id,
          label: t(channel.labelKey),
        }))}
        onChange={(channel) => {
          const next = getEffectiveModelSettings(model, channel, isEditMode);
          onChange({
            channel: next.channel?.id,
            resolution: (next.defaultParams.resolution ||
              next.resolutionOptions?.[0] ||
              controls.resolution) as EditControls["resolution"],
            qualitySelect:
              (next.defaultParams.quality as string) ||
              next.qualityOptions?.[0] ||
              "auto",
            quantity: Number(next.defaultParams.quantity || 1),
          });
        }}
        style={{ width: "100%" }}
      />
    </div>
  );
};

/** Capability-driven model controls shared by Edit (and later Generate). */
export const AdvancedControls = ({
  model,
  controls,
  onChange,
  isEditMode = false,
  hasImageInputs = false,
}: Props) => {
  const [open, setOpen] = useState(false);
  const settings = getEffectiveModelSettings(
    model,
    controls.channel,
    isEditMode,
  );
  const caps = settings.capabilities;
  const pl = model.paramLimits || {};

  const resolutionOptions = (
    settings.resolutionOptions || ["1K", "2K", "4K"]
  ).map((r) => ({ value: r, label: r }));
  const showChannel = getAvailableModelChannels(model, isEditMode).length > 1;

  const quantityMax = caps.maxImages || caps.maxMultiImage || 4;
  const showQualitySelect = Boolean(
    caps.quality_select &&
    !(settings.channel?.qualityTextOnly && hasImageInputs),
  );
  const modelUiProps = {
    model,
    controls,
    isEditMode,
    hasImageInputs,
  };
  const advancedModelControls = getRenderedModelUiControls({
    ...modelUiProps,
    placement: "advanced",
  });

  const hasAdvanced = Boolean(
    showChannel ||
    caps.auto_size ||
    caps.multi_image ||
    caps.quality ||
    caps.optimize_prompt ||
    showQualitySelect ||
    caps.google_search ||
    caps.negative_prompt ||
    caps.steps ||
    caps.max_size_input ||
    advancedModelControls.length > 0,
  );

  return (
    <>
      <ModelUiControls
        {...modelUiProps}
        placement="primary"
        onChange={onChange}
      />

      {/* Resolution directly controls output size and must stay visible. */}
      {caps.resolution && (
        <div>
          <sp-label>{t("label_resolution")}</sp-label>
          <ToggleGroup
            value={
              resolveEffectiveResolution(settings, controls.resolution) ||
              resolutionOptions[0]?.value ||
              "1K"
            }
            options={resolutionOptions}
            onChange={(v) =>
              onChange({ resolution: v as EditControls["resolution"] })
            }
          />
        </div>
      )}

      {/* Collapsible "Advanced" section — secondary, less-used controls */}
      {hasAdvanced && (
        <div className={"collapsible-section" + (open ? " open" : "")}>
          <div
            className="collapsible-header"
            onClick={() => setOpen((o) => !o)}
          >
            <sp-label
              style={{
                fontSize: "11px",
                fontWeight: 700,
                color: "var(--uxp-host-text-color)",
                margin: 0,
              }}
            >
              {t("label_advanced")}
            </sp-label>
            <span className="arrow">{open ? "▼" : "◀"}</span>
          </div>

          <div
            className="panel"
            style={{
              display: open ? "flex" : "none",
              padding: 0,
              paddingTop: "8px",
            }}
          >
            {showChannel && (
              <ChannelControl
                model={model}
                controls={controls}
                onChange={onChange}
                isEditMode={isEditMode}
              />
            )}

            <ModelUiControls
              {...modelUiProps}
              placement="advanced"
              onChange={onChange}
            />

            {caps.quality && (
              <div>
                <sp-label>{t("label_quality")}</sp-label>
                <ToggleGroup
                  value={controls.qualityHigh ? "high" : "basic"}
                  options={[
                    {
                      value: "basic",
                      label: caps.quality_ui
                        ? t("option_quality_medium")
                        : "2K",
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

            {showQualitySelect && (
              <div>
                <sp-label>{t("label_quality")}</sp-label>
                <SpPicker
                  value={controls.qualitySelect ?? "auto"}
                  options={(
                    settings.qualityOptions || ["auto", "low", "medium", "high"]
                  ).map((quality) => ({
                    value: quality,
                    label: t(`option_quality_${quality}`),
                  }))}
                  onChange={(v) => onChange({ qualitySelect: v })}
                  style={{ width: "100%" }}
                />
              </div>
            )}

            {caps.multi_image && (
              <div>
                <sp-label>
                  {t("label_quantity")}: {controls.quantity ?? 1}
                </sp-label>
                <SpSlider
                  min={1}
                  max={quantityMax}
                  value={controls.quantity ?? 1}
                  onChange={(n) => onChange({ quantity: n })}
                />
              </div>
            )}

            {caps.auto_size && (
              <div>
                <sp-label>{t("label_auto_size")}</sp-label>
                <div style={{ display: "flex", gap: "4px" }}>
                  <ToggleButton
                    selected={controls.autoSizeMode === "2K"}
                    onChange={() =>
                      onChange({
                        autoSizeMode:
                          controls.autoSizeMode === "2K" ? null : "2K",
                      })
                    }
                  >
                    2K
                  </ToggleButton>
                  <ToggleButton
                    selected={controls.autoSizeMode === "4K"}
                    onChange={() =>
                      onChange({
                        autoSizeMode:
                          controls.autoSizeMode === "4K" ? null : "4K",
                      })
                    }
                  >
                    4K
                  </ToggleButton>
                </div>
              </div>
            )}

            {caps.optimize_prompt && (
              <div>
                <sp-label>{t("label_optimize_prompt")}</sp-label>
                <div>
                  <ToggleButton
                    selected={controls.optimizePrompt === "auto"}
                    onChange={(s) =>
                      onChange({ optimizePrompt: s ? "auto" : "disabled" })
                    }
                  >
                    {controls.optimizePrompt === "auto"
                      ? t("option_on")
                      : t("option_off")}
                  </ToggleButton>
                </div>
              </div>
            )}

            {caps.google_search && (
              <div>
                <sp-label>{t("label_google_search")}</sp-label>
                <div>
                  <ToggleButton
                    selected={Boolean(controls.googleSearch)}
                    onChange={(s) => onChange({ googleSearch: s })}
                  >
                    {controls.googleSearch ? t("option_on") : t("option_off")}
                  </ToggleButton>
                </div>
              </div>
            )}

            {caps.negative_prompt && (
              <div>
                <sp-label>{t("label_negative_prompt")}</sp-label>
                <SpTextfield
                  multiline
                  value={controls.negativePrompt ?? ""}
                  placeholder={t("placeholder_negative_prompt")}
                  onChange={(v) => onChange({ negativePrompt: v })}
                  style={{ width: "100%" }}
                />
              </div>
            )}

            {caps.steps && (
              <div>
                <sp-label>
                  {t("label_steps")}: {controls.steps}
                </sp-label>
                <SpSlider
                  min={pl.steps?.min ?? 1}
                  max={pl.steps?.max ?? 100}
                  value={controls.steps ?? pl.steps?.default ?? 30}
                  onChange={(n) => onChange({ steps: n })}
                />
              </div>
            )}

            {caps.max_size_input && (
              <div>
                <sp-label>
                  {t("label_max_size")}: {controls.maxSize}
                </sp-label>
                <SpSlider
                  min={pl.maxSize?.min ?? 64}
                  max={pl.maxSize?.max ?? 4096}
                  step={64}
                  value={controls.maxSize ?? pl.maxSize?.default ?? 2048}
                  onChange={(n) => onChange({ maxSize: n })}
                />
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
};
