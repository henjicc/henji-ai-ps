import { useState } from "react";
import {
  DEFAULT_CHANGE_MASK_OPTIONS,
  resolveChangeMaskGroupRadius,
} from "../../../core/registration";
import { t } from "../../../i18n";
import { SpCheckbox } from "../../../shared/components/SpCheckbox";
import { SpSlider } from "../../../shared/components/SpSlider";
import {
  runAutoMaskLab,
  type AutoMaskLabOutput,
} from "./use-cases/run-auto-mask-lab";

function metric(value: number, digits = 3): string {
  return Number.isFinite(value) ? value.toFixed(digits) : "-";
}

export const AutoMaskLabPanel = () => {
  const [sensitivity, setSensitivity] = useState(
    DEFAULT_CHANGE_MASK_OPTIONS.sensitivity,
  );
  const [expandRadius, setExpandRadius] = useState(
    DEFAULT_CHANGE_MASK_OPTIONS.expandRadius,
  );
  const [featherRadius, setFeatherRadius] = useState(
    DEFAULT_CHANGE_MASK_OPTIONS.featherRadius,
  );
  const [minComponentPixels, setMinComponentPixels] = useState(
    DEFAULT_CHANGE_MASK_OPTIONS.minComponentPixels,
  );
  const [groupRadius, setGroupRadius] = useState(
    resolveChangeMaskGroupRadius(480, 640, DEFAULT_CHANGE_MASK_OPTIONS),
  );
  const [applyResult, setApplyResult] = useState(false);
  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState<AutoMaskLabOutput | null>(null);
  const [message, setMessage] = useState("");

  const run = async () => {
    setRunning(true);
    setOutput(null);
    setMessage("");
    try {
      const next = await runAutoMaskLab({
        sensitivity,
        expandRadius,
        featherRadius,
        minComponentPixels,
        groupRadius,
        applyResult,
      });
      setOutput(next);
      if (next.applied) setMessage(t("auto_mask_applied"));
      else if (!next.registration.success)
        setMessage(t("auto_mask_registration_failed"));
      else if (next.mask?.diagnostics.reliable)
        setMessage(t("auto_mask_analysis_success"));
      else
        setMessage(
          `${t("auto_mask_safe_fallback")}: ${next.fallbackReason ?? "unknown"}`,
        );
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      setMessage(text);
      console.error("[AutoMaskLab]", error);
    } finally {
      setRunning(false);
    }
  };

  const registration = output?.registration;
  const mask = output?.mask?.diagnostics;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
      <sp-body size="S">{t("auto_mask_lab_hint")}</sp-body>

      <div>
        <sp-label>
          {t("auto_mask_group_radius")}: {Math.round(groupRadius)} px
        </sp-label>
        <SpSlider
          min={2}
          max={24}
          step={1}
          value={groupRadius}
          onChange={setGroupRadius}
        />
      </div>
      <div>
        <sp-label>
          {t("auto_mask_sensitivity")}: {Math.round(sensitivity)}
        </sp-label>
        <SpSlider
          min={0}
          max={100}
          step={5}
          value={sensitivity}
          onChange={setSensitivity}
        />
      </div>
      <div>
        <sp-label>
          {t("auto_mask_expand")}: {Math.round(expandRadius)} px
        </sp-label>
        <SpSlider
          min={0}
          max={8}
          step={1}
          value={expandRadius}
          onChange={setExpandRadius}
        />
      </div>
      <div>
        <sp-label>
          {t("auto_mask_feather")}: {Math.round(featherRadius)} px
        </sp-label>
        <SpSlider
          min={0}
          max={8}
          step={1}
          value={featherRadius}
          onChange={setFeatherRadius}
        />
      </div>
      <div>
        <sp-label>
          {t("auto_mask_min_component")}: {Math.round(minComponentPixels)} px
        </sp-label>
        <SpSlider
          min={1}
          max={30}
          step={1}
          value={minComponentPixels}
          onChange={setMinComponentPixels}
        />
      </div>
      <SpCheckbox checked={applyResult} onChange={setApplyResult}>
        {t("auto_mask_apply_result")}
      </SpCheckbox>
      <sp-button variant="cta" disabled={running} onClick={run}>
        {running ? t("btn_running") : t("auto_mask_run")}
      </sp-button>

      {message && <sp-body size="S">{message}</sp-body>}
      {registration && (
        <div
          style={{
            padding: "8px",
            borderRadius: "4px",
            background: "var(--uxp-host-background-color-group)",
            fontFamily: "monospace",
            fontSize: "10px",
            lineHeight: 1.5,
            userSelect: "text",
          }}
        >
          <div>
            registration: {registration.success ? "accepted" : "rejected"} /{" "}
            {registration.model}
          </div>
          <div>registration confidence: {metric(registration.confidence)}</div>
          <div>
            acceptance: {registration.diagnostics.acceptanceMode ?? "rejected"}
          </div>
          {mask ? (
            <>
              <div>
                mask: {mask.reliable ? "reliable" : "fallback"} / confidence{" "}
                {metric(mask.confidence)}
              </div>
              <div>
                analysis size: {mask.width} × {mask.height}
              </div>
              <div>resolved grouping radius: {mask.groupRadius} px</div>
              <div>
                residual median / MAD: {metric(mask.medianResidual)} /{" "}
                {metric(mask.residualMad)}
              </div>
              <div>
                residual P95 / P99: {metric(mask.residualP95)} /{" "}
                {metric(mask.residualP99)}
              </div>
              <div>
                threshold low / high: {metric(mask.threshold)} /{" "}
                {metric(mask.highThreshold)}
              </div>
              <div>
                raw / expanded area: {metric(mask.rawChangedFraction * 100, 2)}%
                / {metric(mask.maskFraction * 100, 2)}%
              </div>
              <div>
                raw components kept / removed: {mask.keptComponents} /{" "}
                {mask.removedComponents}
              </div>
              <div>strong seeds: {mask.strongSeedPixels} px</div>
              <div>
                regions candidate / selected: {mask.candidateRegions} /{" "}
                {mask.selectedRegions}
              </div>
              <div>region areas: {mask.regionAreas.join(", ") || "-"}</div>
              <div>filled holes: {mask.filledHolePixels} px</div>
              <div>
                border fraction: {metric(mask.borderFraction * 100, 2)}%
              </div>
              <div>photometric RMSE: {metric(mask.photometric?.rmse ?? 0)}</div>
              {mask.fallbackReason && (
                <div>fallback: {mask.fallbackReason}</div>
              )}
            </>
          ) : (
            <div>mask: not generated</div>
          )}
        </div>
      )}
    </div>
  );
};
