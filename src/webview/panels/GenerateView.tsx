import { useEffect, useRef, useState } from "react";
import type { EditControls } from "../../features/edit/use-cases/run-edit-generation";
import type {
  HostSnapshot,
  ResolvedModelUiState,
} from "../../webview-bridge/protocol";
import {
  clearPendingApplyTask,
  rpc,
  useHostBridge,
} from "../../webview-bridge/client";
import { t } from "../../i18n";
import { PsButton, PsSelect, PsTextarea } from "../components/ui";
import { ReferenceImagesView } from "../components/ReferenceImagesView";
import { ModelControlsView } from "../components/ModelControlsView";

const FOLLOW_SELECTION = "__follow__";

export function GenerateView({
  snapshot,
  active,
}: {
  snapshot: HostSnapshot;
  active: boolean;
}) {
  const models = snapshot.visibleGenModels;
  const defaultId = snapshot.settings.defaultGenModelId;
  const pendingApplyTask = useHostBridge((s) => s.pendingApplyTask);

  const [modelId, setModelId] = useState<string>(defaultId);
  const [prompt, setPrompt] = useState("");
  const [refImages, setRefImages] = useState<string[]>([]);
  const [ratioMode, setRatioMode] = useState<string>(FOLLOW_SELECTION);
  const [controls, setControls] = useState<EditControls>({});
  const [uiState, setUiState] = useState<ResolvedModelUiState | null>(null);
  const skipInitForModelRef = useRef<string | null>(null);

  useEffect(() => {
    if (!pendingApplyTask || pendingApplyTask.tabType !== "generate") return;
    if (pendingApplyTask.modelId !== modelId) {
      skipInitForModelRef.current = pendingApplyTask.modelId;
    }
    setModelId(pendingApplyTask.modelId);
    setPrompt(pendingApplyTask.prompt);
    setControls(pendingApplyTask.controls || {});
    clearPendingApplyTask(pendingApplyTask.seq);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingApplyTask]);

  const isSelectedAvailable = models.some((m) => m.id === modelId);
  useEffect(() => {
    if (!isSelectedAvailable && defaultId && modelId !== defaultId) {
      setModelId(defaultId);
    }
  }, [defaultId, isSelectedAvailable, modelId]);

  useEffect(() => {
    if (!modelId) {
      setUiState(null);
      return;
    }
    if (skipInitForModelRef.current === modelId) {
      skipInitForModelRef.current = null;
      return;
    }
    setRatioMode(FOLLOW_SELECTION);
    let cancelled = false;
    void rpc<EditControls>("models.initControls", {
      modelId,
      isEditMode: false,
    })
      .then((initial) => {
        if (!cancelled) setControls(initial || {});
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [modelId]);

  const hasImageInputs = Boolean(uiState?.refImagesEnabled && refImages.length > 0);
  const ratioPresetsKey = snapshot.settings.ratioPresets.join(",");
  const controlsKey = JSON.stringify({
    channel: controls.channel,
    resolution: controls.resolution,
    qualitySelect: controls.qualitySelect,
    modelParams: controls.modelParams,
  });

  useEffect(() => {
    if (!modelId) return;
    let cancelled = false;
    void rpc<ResolvedModelUiState | null>("models.resolveUiState", {
      modelId,
      controls,
      isEditMode: false,
      hasImageInputs,
    })
      .then((resolved) => {
        if (cancelled || !resolved) return;
        setUiState(resolved);
        if (resolved.supportedRatios.length > 0) {
          setRatioMode((current) =>
            current === FOLLOW_SELECTION ||
            resolved.supportedRatios.includes(current)
              ? current
              : FOLLOW_SELECTION,
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    modelId,
    controlsKey,
    hasImageInputs,
    snapshot.settings.language,
    ratioPresetsKey,
  ]);

  const patchControls = (patch: Partial<EditControls>) => {
    if (patch.channel) setRatioMode(FOLLOW_SELECTION);
    setControls((prev) => ({ ...prev, ...patch }));
  };

  const ratioOptions =
    uiState && uiState.supportedRatios.length > 0
      ? uiState.supportedRatios
      : snapshot.settings.ratioPresets;

  const handleRatioClick = (ratio: string) => {
    setRatioMode(ratio);
    void rpc("generate.createRatioSelection", { ratio });
  };

  const handleGenerate = () => {
    if (!modelId) return;
    void rpc("generate.run", {
      modelId,
      prompt,
      referenceImages: uiState?.refImagesEnabled ? refImages : [],
      controls,
      followSelection: ratioMode === FOLLOW_SELECTION,
    });
  };

  return (
    <div className="ps-shell">
      <div className="ps-scroll">
        <div className="ps-panel-body">
          <div className="ps-field">
            <span className="ps-label">{t("label_model")}</span>
            <PsSelect
              value={modelId}
              searchable
              options={models.map((m) => ({
                value: m.id,
                label: m.name,
                triggerLabel: `${m.provider} - ${m.name}`,
                group: m.provider,
              }))}
              onChange={setModelId}
              disabled={models.length === 0}
            />
            {models.length === 0 && (
              <p className="ps-hint">{t("info_no_available_models")}</p>
            )}
          </div>

          {uiState?.refImagesEnabled && (
            <ReferenceImagesView
              images={refImages}
              maxImages={uiState.maxRefImages}
              active={active}
              onChange={setRefImages}
            />
          )}

          <div className="ps-field">
            <span className="ps-label">{t("label_ratio")}</span>
            <div className="ps-segmented">
              <button
                type="button"
                className={`ps-seg-btn${ratioMode === FOLLOW_SELECTION ? " selected" : ""}`}
                onClick={(e) => {
                  if (e.detail > 0) e.currentTarget.blur();
                  setRatioMode(FOLLOW_SELECTION);
                }}
              >
                {t("btn_follow_selection")}
              </button>
              {ratioOptions.map((ratioStr) => (
                <button
                  key={ratioStr}
                  type="button"
                  className={`ps-seg-btn${ratioMode === ratioStr ? " selected" : ""}`}
                  onClick={(e) => {
                    if (e.detail > 0) e.currentTarget.blur();
                    handleRatioClick(ratioStr);
                  }}
                >
                  {ratioStr}
                </button>
              ))}
            </div>
          </div>

          <div className="ps-field">
            <span className="ps-label">
              {uiState?.promptOptional
                ? t("label_prompt_optional")
                : t("label_prompt")}
            </span>
            <PsTextarea
              value={prompt}
              placeholder={
                uiState?.promptOptional
                  ? t("placeholder_prompt_optional")
                  : t("placeholder_prompt")
              }
              onChange={setPrompt}
              onSubmit={handleGenerate}
            />
          </div>

          {uiState && (
            <ModelControlsView
              uiState={uiState}
              controls={controls}
              onChange={patchControls}
            />
          )}
        </div>
      </div>

      <div className="ps-footer">
        <PsButton
          variant="primary"
          size="lg"
          fullWidth
          disabled={!modelId}
          onClick={handleGenerate}
        >
          {t("btn_generate")}
        </PsButton>
      </div>
    </div>
  );
}
