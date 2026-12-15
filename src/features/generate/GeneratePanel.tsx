import { useEffect, useState } from "react";
import { app } from "../../photoshop/host";
import { createRatioSelection } from "../../photoshop/commands/selection";
import { ModelManager } from "../../core/models/model-manager";
import { getRatioPresets } from "../../infrastructure/storage";
import { t } from "../../i18n";
import { SpPicker } from "../../shared/components/SpPicker";
import { SpTextfield } from "../../shared/components/SpTextfield";
import {
  useTaskStore,
  getCurrentDocumentContext,
  isTaskCancellationRequested,
  releaseTaskCancellationRequest,
  TASK_STATUS_COMPLETED,
} from "../../store/task-store";
import { ReferenceImages } from "../edit/ReferenceImages";
import { AdvancedControls, initControls } from "../edit/AdvancedControls";
import type { EditControls } from "../edit/use-cases/run-edit-generation";
import { runGenerateGeneration } from "./use-cases/run-generate-generation";
import { autoPlaceIfActive } from "../task-center/place-result";
import { getEffectiveModelSettings } from "../../core/models/model-channel";

const FOLLOW_SELECTION = "__follow__";

/** Generate (text-to-image) Tab. Selection only provides target size. */
export const GeneratePanel = () => {
  const [, setAvailabilityTick] = useState(0);
  useEffect(() => {
    const listener = () => setAvailabilityTick((tick) => tick + 1);
    ModelManager.addListener(listener);
    return () => ModelManager.removeListener(listener);
  }, []);

  const models = ModelManager.getVisibleModels().filter(
    (m) => m.capabilities.generate !== false,
  );
  const preferred = ModelManager.getDefaultModelForTab("generate");
  const defaultId =
    preferred && models.some((m) => m.id === preferred.id)
      ? preferred.id
      : (models[0]?.id ?? "");

  const [modelId, setModelId] = useState<string>(defaultId);
  const [prompt, setPrompt] = useState("");
  const [refImages, setRefImages] = useState<string[]>([]);
  const [ratioMode, setRatioMode] = useState<string>(FOLLOW_SELECTION);
  const [controls, setControls] = useState<EditControls>(() => {
    const m = ModelManager.getModel(defaultId);
    return m ? initControls(m) : {};
  });

  const createTask = useTaskStore((s) => s.createTask);
  const completeTask = useTaskStore((s) => s.completeTask);
  const failTask = useTaskStore((s) => s.failTask);

  const model = ModelManager.getModel(modelId);
  const effectiveSettings = model
    ? getEffectiveModelSettings(model, controls.channel, false)
    : undefined;
  const isSelectedModelAvailable = models.some((item) => item.id === modelId);

  useEffect(() => {
    if (!isSelectedModelAvailable && modelId !== defaultId) {
      setModelId(defaultId);
    }
  }, [defaultId, isSelectedModelAvailable, modelId]);

  useEffect(() => {
    if (model) setControls(initControls(model));
    setRatioMode(FOLLOW_SELECTION);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId]);

  const patchControls = (patch: Partial<EditControls>) => {
    if (patch.channel) setRatioMode(FOLLOW_SELECTION);
    setControls((c) => ({ ...c, ...patch }));
  };

  // Ratio preset buttons: model's own ratios if it has any, else global presets.
  const ratioOptions =
    effectiveSettings?.supportedRatios &&
    effectiveSettings.supportedRatios.length > 0
      ? effectiveSettings.supportedRatios
      : getRatioPresets();

  const handleRatioClick = async (ratioStr: string) => {
    setRatioMode(ratioStr);
    try {
      await createRatioSelection(ratioStr);
    } catch (e) {
      console.warn("[GenTab] Failed to create ratio selection:", e);
    }
  };

  // Generate-tab reference image support (falls back to ref_images).
  const caps = effectiveSettings?.capabilities;
  const genRefEnabled = caps
    ? caps.ref_images_generate !== undefined
      ? caps.ref_images_generate
      : caps.ref_images
    : false;
  const genRefMax = (caps?.maxRefImagesGenerate ||
    caps?.maxRefImages ||
    8) as number;

  const handleGenerate = async () => {
    if (!model) return;

    const ctx = getCurrentDocumentContext();
    if (!ctx) {
      await app.showAlert(t("error_no_doc"));
      return;
    }

    const created = createTask({
      documentId: ctx.documentId,
      documentName: ctx.documentName,
      tabType: "generate",
      generationOptions: { ...controls },
      modelId: model.id,
      prompt,
      feather: 0,
      maskMode: "selection",
    });
    if (!created) return;

    let generationCompleted = false;

    try {
      const { resultUrls, bounds } = await runGenerateGeneration({
        model,
        prompt,
        referenceImages: genRefEnabled ? refImages : [],
        controls,
        requestId: created.taskId,
        ...taskGenerationCallbacks(created.taskId),
        targetDocumentId: ctx.documentId,
        followSelection: ratioMode === FOLLOW_SELECTION,
        isCancelled: () => isTaskCancellationRequested(created.taskId),
      });
      completeTask(created.taskId, resultUrls, bounds);
      generationCompleted =
        useTaskStore.getState().tasks[created.taskId]?.status ===
        TASK_STATUS_COMPLETED;
    } catch (e) {
      if (!isTaskCancellationRequested(created.taskId)) {
        const msg = e instanceof Error ? e.message : String(e);
        failTask(created.taskId, msg);
        await app.showAlert(t("error_generate_failed") + `: ${msg}`);
      }
    } finally {
      releaseTaskCancellationRequest(created.taskId);
    }

    if (!generationCompleted) return;
    try {
      await autoPlaceIfActive(created.taskId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await app.showAlert(t("error_place_failed") + `: ${msg}`);
    }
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

        {genRefEnabled && (
          <ReferenceImages
            images={refImages}
            maxImages={genRefMax}
            onChange={setRefImages}
          />
        )}

        <div>
          <sp-label>{t("label_ratio")}</sp-label>
          <div className="ratio-buttons">
            <sp-action-button
              size="s"
              className={
                "ratio-btn" +
                (ratioMode === FOLLOW_SELECTION ? " selected" : "")
              }
              onClick={() => setRatioMode(FOLLOW_SELECTION)}
            >
              {t("btn_follow_selection")}
            </sp-action-button>
            {ratioOptions.map((ratioStr) => (
              <sp-action-button
                key={ratioStr}
                size="s"
                className={
                  "ratio-btn" + (ratioMode === ratioStr ? " selected" : "")
                }
                onClick={() => handleRatioClick(ratioStr)}
              >
                {ratioStr}
              </sp-action-button>
            ))}
          </div>
        </div>

        <div>
          <sp-label>{t("label_prompt")}</sp-label>
          <SpTextfield
            multiline
            value={prompt}
            placeholder={t("placeholder_prompt")}
            onChange={setPrompt}
            style={{ width: "100%" }}
          />
        </div>

        {model && (
          <AdvancedControls
            model={model}
            controls={controls}
            onChange={patchControls}
            hasImageInputs={refImages.length > 0}
          />
        )}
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
import { taskGenerationCallbacks } from "../task-center/generation-lifecycle";
