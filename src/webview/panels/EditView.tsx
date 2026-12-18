import { useEffect, useRef, useState } from "react";
import type { EditControls } from "../../features/edit/use-cases/run-edit-generation";
import type { MaskMode } from "../../photoshop/commands/layer";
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
import {
  PsButton,
  PsSegmented,
  PsSelect,
  PsSliderField,
  PsTextarea,
} from "../components/ui";
import { ReferenceImagesView } from "../components/ReferenceImagesView";
import { ModelControlsView } from "../components/ModelControlsView";

export function EditView({
  snapshot,
  active,
}: {
  snapshot: HostSnapshot;
  active: boolean;
}) {
  const models = snapshot.visibleEditModels;
  const defaultId = snapshot.settings.defaultEditModelId;
  const pendingApplyTask = useHostBridge((s) => s.pendingApplyTask);

  const [modelId, setModelId] = useState<string>(defaultId);
  const [prompt, setPrompt] = useState("");
  const [refImages, setRefImages] = useState<string[]>([]);
  const [maskMode, setMaskMode] = useState<MaskMode>(
    snapshot.settings.editMaskMode,
  );
  const [feather, setFeather] = useState(25);
  const [controls, setControls] = useState<EditControls>({});
  const [uiState, setUiState] = useState<ResolvedModelUiState | null>(null);
  const skipInitForModelRef = useRef<string | null>(null);

  useEffect(() => {
    if (!pendingApplyTask || pendingApplyTask.tabType !== "edit") return;
    if (pendingApplyTask.modelId !== modelId) {
      skipInitForModelRef.current = pendingApplyTask.modelId;
    }
    setModelId(pendingApplyTask.modelId);
    setPrompt(pendingApplyTask.prompt);
    setControls(pendingApplyTask.controls || {});
    if (pendingApplyTask.maskMode) setMaskMode(pendingApplyTask.maskMode);
    if (typeof pendingApplyTask.feather === "number") {
      setFeather(pendingApplyTask.feather);
    }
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
    let cancelled = false;
    void rpc<EditControls>("models.initControls", { modelId, isEditMode: true })
      .then((initial) => {
        if (!cancelled) setControls(initial || {});
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [modelId]);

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
      isEditMode: true,
      hasImageInputs: true,
    })
      .then((resolved) => {
        if (!cancelled && resolved) setUiState(resolved);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId, controlsKey, snapshot.settings.language]);

  const patchControls = (patch: Partial<EditControls>) => {
    setControls((prev) => ({ ...prev, ...patch }));
  };

  const handleGenerate = () => {
    if (!modelId) return;
    void rpc("edit.generate", {
      modelId,
      prompt,
      referenceImages: uiState?.refImagesEnabled ? refImages : [],
      controls,
      maskMode,
      feather,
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

          <div className="ps-field">
            <span className="ps-label">{t("label_mask_mode")}</span>
            <PsSegmented
              value={maskMode}
              options={[
                { value: "auto", label: t("label_create_auto_mask") },
                { value: "selection", label: t("label_create_result_mask") },
                { value: "hidden", label: t("label_create_hidden_mask") },
                { value: "none", label: t("label_no_mask") },
              ]}
              onChange={(value) => {
                const next = value as MaskMode;
                setMaskMode(next);
                void rpc("edit.setMaskMode", { mode: next });
              }}
            />
          </div>

          {(maskMode === "selection" || maskMode === "auto") && (
            <PsSliderField
              label={t("label_feather")}
              min={0}
              max={100}
              value={feather}
              defaultValue={25}
              onChange={setFeather}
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
