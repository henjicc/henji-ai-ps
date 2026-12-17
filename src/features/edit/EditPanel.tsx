import { useEffect, useState } from "react";
import { app } from "../../photoshop/host";
import { ModelManager } from "../../core/models/model-manager";
import { t } from "../../i18n";
import type { MaskMode } from "../../photoshop/commands/layer";
import { SpPicker } from "../../shared/components/SpPicker";
import { SpTextfield } from "../../shared/components/SpTextfield";
import { SpSlider } from "../../shared/components/SpSlider";
import { ToggleGroup } from "../../shared/components/ToggleGroup";
import { runGenerationTask } from "../task-center/run-generation-task";
import { ReferenceImages } from "./ReferenceImages";
import { AdvancedControls, initControls } from "./AdvancedControls";
import {
  runEditGeneration,
  type EditControls,
} from "./use-cases/run-edit-generation";
import {
  getEditMaskMode,
  getRegistrationQuality,
  setEditMaskMode,
} from "../../infrastructure/storage";
import {
  getEffectiveModelSettings,
  validateReferenceImageCount,
} from "../../core/models/model-channel";

/**
 * Edit Tab. Generation lifecycle (running/progress/results) is tracked in the
 * task store and surfaced by the Task Center; this panel owns the input form.
 */
export const EditPanel = () => {
  const [, setAvailabilityTick] = useState(0);
  useEffect(() => {
    const listener = () => setAvailabilityTick((tick) => tick + 1);
    ModelManager.addListener(listener);
    return () => ModelManager.removeListener(listener);
  }, []);

  const models = ModelManager.getVisibleModels().filter(
    (m) => m.capabilities.edit !== false,
  );
  const preferred = ModelManager.getDefaultModelForTab("edit");
  const defaultId =
    preferred && models.some((m) => m.id === preferred.id)
      ? preferred.id
      : (models[0]?.id ?? "");

  const [modelId, setModelId] = useState<string>(defaultId);
  const [prompt, setPrompt] = useState("");
  const [refImages, setRefImages] = useState<string[]>([]);
  const [maskMode, setMaskMode] = useState<MaskMode>(() => {
    const saved = getEditMaskMode();
    return ["auto", "selection", "hidden", "none"].includes(saved)
      ? (saved as MaskMode)
      : "selection";
  });
  const [feather, setFeather] = useState(25);
  const [controls, setControls] = useState<EditControls>(() => {
    const m = ModelManager.getModel(defaultId);
    return m ? initControls(m, true) : {};
  });

  const model = ModelManager.getModel(modelId);
  const effectiveSettings = model
    ? getEffectiveModelSettings(model, controls.channel, true)
    : undefined;
  const refEnabled = Boolean(effectiveSettings?.refImagesEnabled);
  const maxRefImages = effectiveSettings?.maxRefImages ?? 0;
  const isSelectedModelAvailable = models.some((item) => item.id === modelId);

  useEffect(() => {
    if (!isSelectedModelAvailable && modelId !== defaultId) {
      setModelId(defaultId);
    }
  }, [defaultId, isSelectedModelAvailable, modelId]);

  useEffect(() => {
    if (model) setControls(initControls(model, true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId]);

  const patchControls = (patch: Partial<EditControls>) =>
    setControls((c) => ({ ...c, ...patch }));

  const handleGenerate = async () => {
    if (!model) return;
    if (refEnabled) {
      const refCheck = validateReferenceImageCount(
        model,
        refImages.length,
        true,
        controls.channel,
      );
      if (!refCheck.valid) {
        await app.showAlert(
          t("error_too_many_ref_images", {
            count: refCheck.count,
            max: refCheck.maxAllowed,
          }),
        );
        return;
      }
    }
    const registrationQuality = getRegistrationQuality();
    await runGenerationTask({
      tabType: "edit",
      modelId: model.id,
      prompt,
      generationOptions: { ...controls },
      feather,
      maskMode,
      registrationQuality,
      execute: (context) =>
        runEditGeneration({
          model,
          prompt,
          referenceImages: refEnabled ? refImages : [],
          controls,
          feather,
          requestId: context.taskId,
          onPrepared: context.onPrepared,
          onPending: context.onPending,
          onToolResult: context.onToolResult,
          targetDocumentId: context.targetDocument.documentId,
          targetDocumentSize:
            context.targetDocument.width !== undefined &&
            context.targetDocument.height !== undefined
              ? {
                  width: context.targetDocument.width,
                  height: context.targetDocument.height,
                }
              : undefined,
          registrationQuality,
          isCancelled: context.isCancelled,
        }),
      onNoDocument: async () => {
        await app.showAlert(t("error_no_doc"));
      },
      onGenerationError: async (msg) => {
        await app.showAlert(t("error_generate_failed") + `: ${msg}`);
      },
      onPlacementError: async (msg) => {
        await app.showAlert(t("error_place_failed") + `: ${msg}`);
      },
    });
  };

  return (
    <main
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        overflow: "hidden",
      }}
    >
      <div className="panel panel-scroll-area">
        <div>
          <sp-label>{t("label_model")}</sp-label>
          <SpPicker
            value={modelId}
            options={models.map((m) => ({
              value: m.id,
              label: `${m.provider} - ${m.name}`,
            }))}
            onChange={setModelId}
            style={{ width: "100%" }}
          />
          {models.length === 0 && (
            <sp-body size="XS" style={{ color: "#888", display: "block" }}>
              {t("info_no_available_models")}
            </sp-body>
          )}
        </div>

        {refEnabled && (
          <ReferenceImages
            images={refImages}
            maxImages={maxRefImages}
            onChange={setRefImages}
          />
        )}

        <div>
          <sp-label>
            {model?.capabilities?.promptOptional
              ? t("label_prompt_optional")
              : t("label_prompt")}
          </sp-label>
          <SpTextfield
            multiline
            value={prompt}
            placeholder={
              model?.capabilities?.promptOptional
                ? t("placeholder_prompt_optional")
                : t("placeholder_prompt")
            }
            onChange={setPrompt}
            style={{ width: "100%" }}
          />
        </div>

        {model && (
          <AdvancedControls
            model={model}
            controls={controls}
            onChange={patchControls}
            isEditMode
            hasImageInputs
          />
        )}

        <div>
          <sp-label>{t("label_mask_mode")}</sp-label>
          <ToggleGroup
            options={[
              { value: "auto", label: t("label_create_auto_mask") },
              { value: "selection", label: t("label_create_result_mask") },
              { value: "hidden", label: t("label_create_hidden_mask") },
              { value: "none", label: t("label_no_mask") },
            ]}
            value={maskMode}
            onChange={(v) => {
              setMaskMode(v as MaskMode);
              setEditMaskMode(v);
            }}
          />
          {(maskMode === "selection" || maskMode === "auto") && (
            <div>
              <sp-label>
                {t("label_feather")}: {feather}
              </sp-label>
              <SpSlider
                min={0}
                max={100}
                value={feather}
                onChange={setFeather}
              />
            </div>
          )}
        </div>
      </div>

      <div style={{ padding: "12px", flexShrink: 0 }}>
        <sp-button
          variant="cta"
          style={{ width: "100%" }}
          disabled={!model}
          onClick={handleGenerate}
        >
          {t("btn_generate")}
        </sp-button>
      </div>
    </main>
  );
};
