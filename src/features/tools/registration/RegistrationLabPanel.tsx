import { useState } from "react";
import {
  DEFAULT_REGISTRATION_OPTIONS,
  REGISTRATION_FRAME_MAX_EDGE,
  type RegistrationResult,
} from "../../../core/registration";
import { SpCheckbox } from "../../../shared/components/SpCheckbox";
import { SpSlider } from "../../../shared/components/SpSlider";
import { t } from "../../../i18n";
import { runRegistrationLab } from "./use-cases/run-registration-lab";

function metric(value: number, digits = 3): string {
  return Number.isFinite(value) ? value.toFixed(digits) : "-";
}

function triplet(values?: [number, number, number]): string {
  return values ? values.map((value) => metric(value, 3)).join(", ") : "-";
}

export const RegistrationLabPanel = () => {
  const [samplingMaxEdge, setSamplingMaxEdge] = useState(
    REGISTRATION_FRAME_MAX_EDGE,
  );
  const [maxKeypoints, setMaxKeypoints] = useState(
    DEFAULT_REGISTRATION_OPTIONS.maxKeypoints,
  );
  const [ratioPercent, setRatioPercent] = useState(
    DEFAULT_REGISTRATION_OPTIONS.ratioThreshold * 100,
  );
  const [inlierThreshold, setInlierThreshold] = useState(
    DEFAULT_REGISTRATION_OPTIONS.inlierThreshold,
  );
  const [coveragePercent, setCoveragePercent] = useState(
    DEFAULT_REGISTRATION_OPTIONS.minCoverage * 100,
  );
  const [enableAnisotropicRefinement, setEnableAnisotropicRefinement] =
    useState(DEFAULT_REGISTRATION_OPTIONS.enableAnisotropicRefinement);
  const [maxAnisotropyPercent, setMaxAnisotropyPercent] = useState(
    DEFAULT_REGISTRATION_OPTIONS.maxAnisotropy * 100,
  );
  const [applyTransform, setApplyTransform] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<RegistrationResult | null>(null);
  const [message, setMessage] = useState("");

  const run = async () => {
    setRunning(true);
    setResult(null);
    setMessage("");
    try {
      const output = await runRegistrationLab({
        samplingMaxEdge: Math.round(samplingMaxEdge),
        maxKeypoints: Math.round(maxKeypoints),
        ratioThreshold: ratioPercent / 100,
        inlierThreshold,
        minCoverage: coveragePercent / 100,
        enableAnisotropicRefinement,
        maxAnisotropy: maxAnisotropyPercent / 100,
        applyTransform,
      });
      const next = output.result;
      setResult(next);
      if (output.applied) {
        setMessage(t("registration_applied"));
      } else {
        setMessage(
          next.success
            ? t("registration_analysis_success")
            : `${t("registration_analysis_failed")}: ${next.diagnostics.reason ?? ""}`,
        );
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      setMessage(text);
      console.error("[RegistrationLab]", error);
    } finally {
      setRunning(false);
    }
  };

  const diagnostics = result?.diagnostics;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
      <sp-body size="S">{t("registration_lab_hint")}</sp-body>

      <div>
        <sp-label>
          {t("registration_sampling_max_edge")}: {Math.round(samplingMaxEdge)}{" "}
          px
        </sp-label>
        <SpSlider
          min={512}
          max={1280}
          step={128}
          value={samplingMaxEdge}
          onChange={setSamplingMaxEdge}
        />
      </div>

      <div>
        <sp-label>
          {t("registration_max_keypoints")}: {Math.round(maxKeypoints)}
        </sp-label>
        <SpSlider
          min={240}
          max={900}
          step={30}
          value={maxKeypoints}
          onChange={setMaxKeypoints}
        />
      </div>
      <div>
        <sp-label>
          {t("registration_ratio_threshold")}: {Math.round(ratioPercent)}%
        </sp-label>
        <SpSlider
          min={60}
          max={95}
          step={1}
          value={ratioPercent}
          onChange={setRatioPercent}
        />
      </div>
      <div>
        <sp-label>
          {t("registration_inlier_threshold")}: {metric(inlierThreshold, 1)} px
        </sp-label>
        <SpSlider
          min={2}
          max={8}
          step={0.5}
          value={inlierThreshold}
          onChange={setInlierThreshold}
        />
      </div>
      <div>
        <sp-label>
          {t("registration_min_coverage")}: {Math.round(coveragePercent)}%
        </sp-label>
        <SpSlider
          min={5}
          max={30}
          step={1}
          value={coveragePercent}
          onChange={setCoveragePercent}
        />
      </div>
      <SpCheckbox
        checked={enableAnisotropicRefinement}
        onChange={setEnableAnisotropicRefinement}
      >
        {t("registration_anisotropic_refinement")}
      </SpCheckbox>
      <div>
        <sp-label>
          {t("registration_max_anisotropy")}: {metric(maxAnisotropyPercent, 1)}%
        </sp-label>
        <SpSlider
          min={0.5}
          max={12}
          step={0.5}
          value={maxAnisotropyPercent}
          onChange={setMaxAnisotropyPercent}
          disabled={!enableAnisotropicRefinement}
        />
      </div>
      <SpCheckbox checked={applyTransform} onChange={setApplyTransform}>
        {t("registration_apply_transform")}
      </SpCheckbox>
      <sp-button variant="cta" disabled={running} onClick={run}>
        {running ? t("btn_running") : t("registration_run")}
      </sp-button>

      {message && <sp-body size="S">{message}</sp-body>}
      {diagnostics && (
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
          <div>confidence: {metric(result?.confidence ?? 0)}</div>
          <div>acceptance: {diagnostics.acceptanceMode ?? "rejected"}</div>
          <div>
            keypoints: {diagnostics.referenceKeypoints} /{" "}
            {diagnostics.movingKeypoints}
          </div>
          <div>
            matches / inliers: {diagnostics.matches} / {diagnostics.inliers}
          </div>
          <div>inlier ratio: {metric(diagnostics.inlierRatio)}</div>
          <div>coverage: {metric(diagnostics.coverage)}</div>
          <div>median error: {metric(diagnostics.medianError)} px</div>
          <div>structure: {metric(diagnostics.structuralScore)}</div>
          <div>changed: {metric(diagnostics.changedFraction)}</div>
          <div>
            anchors: {diagnostics.anchorCells ?? 0} cells / spread{" "}
            {metric(diagnostics.anchorSpread ?? 0)} / structure{" "}
            {metric(diagnostics.anchorStructuralScore ?? 0)}
          </div>
          {diagnostics.refinementScoreBefore !== undefined && (
            <div>
              refine: {metric(diagnostics.refinementScoreBefore)} →{" "}
              {metric(diagnostics.refinementScoreAfter ?? 0)} (
              {diagnostics.refinementIterations} eval,
              {diagnostics.refinementAccepted ? " accepted" : " rejected"},
              {diagnostics.refinementConverged ? " converged" : " capped"})
            </div>
          )}
          <div>
            frames: {diagnostics.featureFrameWidth ?? 0}×
            {diagnostics.featureFrameHeight ?? 0} feature /{" "}
            {diagnostics.refinementFrameWidth ?? 0}×
            {diagnostics.refinementFrameHeight ?? 0} refine
          </div>
          <div>scale: {metric(diagnostics.scale, 4)}</div>
          <div>rotation: {metric(diagnostics.rotationDegrees)}°</div>
          <div>
            scale X/Y: {metric(diagnostics.scaleX ?? diagnostics.scale)} /{" "}
            {metric(diagnostics.scaleY ?? diagnostics.scale)}
          </div>
          <div>anisotropy: {metric((diagnostics.anisotropy ?? 0) * 100)}%</div>
          {diagnostics.anisotropicScoreGain !== undefined && (
            <div>
              anisotropic candidate:{" "}
              {diagnostics.anisotropicAccepted ? "accepted" : "rejected"}
              {" / score gain "}
              {metric(diagnostics.anisotropicScoreGain, 5)} / inliers{" "}
              {diagnostics.anisotropicCandidateInliers ?? 0} / median{" "}
              {metric(diagnostics.anisotropicCandidateMedianError ?? Infinity)}
            </div>
          )}
          {diagnostics.anisotropicRejectionReason && (
            <div>
              anisotropic reason: {diagnostics.anisotropicRejectionReason}
            </div>
          )}
          <div>
            translation: {metric(diagnostics.translationX)},{" "}
            {metric(diagnostics.translationY)}
          </div>
          {diagnostics.brightnessGain !== undefined && (
            <>
              <div>
                brightness gain / bias: {metric(diagnostics.brightnessGain)} /{" "}
                {metric(diagnostics.brightnessBias ?? 0)}
              </div>
              <div>
                saturation scale: {metric(diagnostics.saturationScale ?? 1)}
              </div>
              <div>RGB gains: {triplet(diagnostics.colorGains)}</div>
              <div>RGB biases: {triplet(diagnostics.colorBiases)}</div>
              <div>
                color RMSE / outliers: {metric(diagnostics.colorRmse ?? 0)} /{" "}
                {metric(diagnostics.photometricOutlierFraction ?? 0)}
              </div>
              <div>
                photometric: {diagnostics.photometricKind ?? "unavailable"} /{" "}
                {diagnostics.photometricAccepted ? "accepted" : "rejected"}
              </div>
              <div>
                baseline / improvement:{" "}
                {metric(diagnostics.photometricBaselineRmse ?? 0)} /{" "}
                {metric(diagnostics.photometricImprovement ?? 0)}
              </div>
              <div>
                excluded / validation:{" "}
                {metric(diagnostics.photometricExcludedFraction ?? 0)} /{" "}
                {diagnostics.photometricValidationSamples ?? 0}
              </div>
              {diagnostics.photometricRejectionReason && (
                <div>
                  photometric reason: {diagnostics.photometricRejectionReason}
                </div>
              )}
            </>
          )}
          <div>elapsed: {diagnostics.elapsedMs} ms</div>
        </div>
      )}
    </div>
  );
};
