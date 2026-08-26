import { useState } from "react";
import type { Model } from "../../core/types";
import { t } from "../../i18n";
import { SpPicker } from "../../shared/components/SpPicker";
import { SpSlider } from "../../shared/components/SpSlider";
import { SpTextfield } from "../../shared/components/SpTextfield";
import { ToggleGroup, ToggleButton } from "../../shared/components/ToggleGroup";
import type { EditControls } from "./use-cases/run-edit-generation";

interface Props {
  model: Model;
  controls: EditControls;
  onChange: (patch: Partial<EditControls>) => void;
}

/** Build initial control values for a model from its defaults + paramLimits. */
export function initControls(model: Model): EditControls {
  const dp = (model.defaultParams || {}) as Record<string, unknown>;
  const pl = model.paramLimits || {};
  return {
    optimizePrompt: "disabled",
    autoSizeMode: null,
    resolution: (dp.resolution as EditControls["resolution"]) || "2K",
    qualityHigh: dp.quality === "high",
    qualitySelect: (dp.quality as string) || "auto",
    negativePrompt: (dp.negativePrompt as string) || "",
    steps: (dp.steps as number) ?? pl.steps?.default ?? 30,
    guidance: (dp.guidance as number) ?? pl.guidance?.default ?? 3.5,
    maxSize: (dp.maxSize as number) ?? pl.maxSize?.default ?? 2048,
    googleSearch: Boolean(dp.googleSearch),
    grsaiModel: dp.grsaiModel as string,
    grsaiResolution:
      (dp.grsaiResolution as EditControls["grsaiResolution"]) || "2K",
    grsaiGptVersion: dp.grsaiGptVersion as string,
    quantity: (dp.quantity as number) || 1,
  };
}

/** Capability-driven model controls shared by Edit (and later Generate). */
export const AdvancedControls = ({ model, controls, onChange }: Props) => {
  const [open, setOpen] = useState(false);
  const caps = model.capabilities;
  const pl = model.paramLimits || {};

  const resolutionOptions = (model.resolutionOptions || ["1K", "2K", "4K"]).map(
    (r) => ({ value: r, label: r }),
  );

  const grsaiVariantResolutions =
    caps.grsai_resolution && controls.grsaiModel
      ? model.modelVariants?.[controls.grsaiModel]?.resolutions
      : undefined;

  const variantOptions = model.modelVariants
    ? Object.entries(model.modelVariants).map(([value, v]) => ({
        value,
        label: v.label,
      }))
    : [];

  const quantityMax = caps.maxImages || caps.maxMultiImage || 4;

  const hasAdvanced = Boolean(
    caps.optimize_prompt ||
    caps.quality_select ||
    caps.google_search ||
    caps.negative_prompt ||
    caps.steps ||
    caps.guidance ||
    caps.max_size_input,
  );

  return (
    <>
      {/* Always-visible model controls (resolution/quality/size tier, quantity, grsai variant) */}
      {caps.auto_size && (
        <div>
          <sp-label>{t("label_auto_size")}</sp-label>
          <div style={{ display: "flex", gap: "4px" }}>
            <ToggleButton
              selected={controls.autoSizeMode === "2K"}
              onChange={() =>
                onChange({
                  autoSizeMode: controls.autoSizeMode === "2K" ? null : "2K",
                })
              }
            >
              2K
            </ToggleButton>
            <ToggleButton
              selected={controls.autoSizeMode === "4K"}
              onChange={() =>
                onChange({
                  autoSizeMode: controls.autoSizeMode === "4K" ? null : "4K",
                })
              }
            >
              4K
            </ToggleButton>
          </div>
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

      {caps.resolution && (
        <div>
          <sp-label>{t("label_resolution")}</sp-label>
          <ToggleGroup
            value={controls.resolution ?? "2K"}
            options={resolutionOptions}
            onChange={(v) =>
              onChange({ resolution: v as EditControls["resolution"] })
            }
          />
        </div>
      )}

      {caps.quality && (
        <div>
          <sp-label>{t("label_quality")}</sp-label>
          <ToggleGroup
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

      {caps.grsai_model_selector && variantOptions.length > 0 && (
        <div>
          <sp-label>{t("label_grsai_version")}</sp-label>
          <SpPicker
            value={controls.grsaiModel ?? variantOptions[0].value}
            options={variantOptions}
            onChange={(v) => {
              const nextResolutions = model.modelVariants?.[v]?.resolutions;
              const nextResolution = model.modelVariants?.[v]?.default;
              onChange({
                grsaiModel: v,
                ...(nextResolutions &&
                !nextResolutions.includes(controls.grsaiResolution || "")
                  ? { grsaiResolution: nextResolution || nextResolutions[0] }
                  : {}),
              });
            }}
            style={{ width: "100%" }}
          />
        </div>
      )}

      {caps.grsai_resolution && grsaiVariantResolutions && (
        <div>
          <sp-label>{t("label_resolution")}</sp-label>
          <ToggleGroup
            value={controls.grsaiResolution ?? "2K"}
            options={grsaiVariantResolutions.map((r) => ({
              value: r,
              label: r,
            }))}
            onChange={(v) =>
              onChange({
                grsaiResolution: v as EditControls["grsaiResolution"],
              })
            }
          />
        </div>
      )}

      {caps.grsai_gpt_version && variantOptions.length > 0 && (
        <div>
          <sp-label>{t("label_grsai_version")}</sp-label>
          <SpPicker
            value={controls.grsaiGptVersion ?? variantOptions[0].value}
            options={variantOptions}
            onChange={(v) => onChange({ grsaiGptVersion: v })}
            style={{ width: "100%" }}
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

            {caps.quality_select && (
              <div>
                <sp-label>{t("label_quality")}</sp-label>
                <SpPicker
                  value={controls.qualitySelect ?? "auto"}
                  options={[
                    { value: "auto", label: t("option_quality_auto") },
                    { value: "low", label: t("option_quality_low") },
                    { value: "medium", label: t("option_quality_medium") },
                    { value: "high", label: t("option_quality_high") },
                  ]}
                  onChange={(v) => onChange({ qualitySelect: v })}
                  style={{ width: "100%" }}
                />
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

            {caps.guidance && (
              <div>
                <sp-label>
                  {t("label_guidance")}: {controls.guidance}
                </sp-label>
                <SpSlider
                  min={pl.guidance?.min ?? 1.5}
                  max={pl.guidance?.max ?? 20}
                  step={0.5}
                  value={controls.guidance ?? pl.guidance?.default ?? 3.5}
                  onChange={(n) => onChange({ guidance: n })}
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
