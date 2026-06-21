import { useEffect, useRef, useState } from "react";
import { app } from "../../photoshop/host";
import { ModelManager } from "../../core/models/model-manager";
import { t } from "../../i18n";
import type { MaskMode } from "../../photoshop/commands/layer";
import { SpPicker } from "../../shared/components/SpPicker";
import { SpTextfield } from "../../shared/components/SpTextfield";
import { SpSlider } from "../../shared/components/SpSlider";
import { ToggleGroup } from "../../shared/components/ToggleGroup";
import {
  useTaskStore,
  getCurrentDocumentContext,
  TASK_STATUS_CANCELLED,
} from "../../store/task-store";
import { ReferenceImages } from "./ReferenceImages";
import { AdvancedControls, initControls } from "./AdvancedControls";
import {
  runEditGeneration,
  type EditControls,
} from "./use-cases/run-edit-generation";
import { autoPlaceIfActive } from "../task-center/place-result";
import {
  getEditMaskMode,
  setEditMaskMode,
} from "../../infrastructure/storage";

/**
 * Edit Tab. Generation lifecycle (running/progress/results) is tracked in the
 * task store and surfaced by the Task Center; this panel owns the input form.
 */
export const EditPanel = () => {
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
  const [maskMode, setMaskMode] = useState<MaskMode>(
    () => getEditMaskMode() as MaskMode,
  );
  const [feather, setFeather] = useState(25);
  const [controls, setControls] = useState<EditControls>(() => {
    const m = ModelManager.getModel(defaultId);
    return m ? initControls(m) : {};
  });

  const [taskId, setTaskId] = useState<string | null>(null);
  const cancelRef = useRef(false);

  const createTask = useTaskStore((s) => s.createTask);
  const completeTask = useTaskStore((s) => s.completeTask);
  const failTask = useTaskStore((s) => s.failTask);
  const cancelTask = useTaskStore((s) => s.cancelTask);
  const task = useTaskStore((s) => (taskId ? s.tasks[taskId] : undefined));
  const isGenerating = task?.status === "running";

  const model = ModelManager.getModel(modelId);

  useEffect(() => {
    if (model) setControls(initControls(model));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId]);

  const patchControls = (patch: Partial<EditControls>) =>
    setControls((c) => ({ ...c, ...patch }));

  const handleGenerate = async () => {
    if (isGenerating || !model) return;

    const ctx = getCurrentDocumentContext();
    if (!ctx) {
      await app.showAlert(t("error_no_doc"));
      return;
    }

    const created = createTask({
      documentId: ctx.documentId,
      documentName: ctx.documentName,
      tabType: "edit",
      modelId: model.id,
      prompt,
      feather,
      maskMode,
    });
    if (!created) return; // a task is already running for this document

    cancelRef.current = false;
    setTaskId(created.taskId);

    try {
      const { resultUrls, bounds } = await runEditGeneration({
        model,
        prompt,
        referenceImages: model.capabilities.ref_images ? refImages : [],
        controls,
        isCancelled: () =>
          cancelRef.current ||
          useTaskStore.getState().tasks[created.taskId]?.status ===
            TASK_STATUS_CANCELLED,
      });
      completeTask(created.taskId, resultUrls, bounds);
      await autoPlaceIfActive(created.taskId);
    } catch (e) {
      const cancelled =
        useTaskStore.getState().tasks[created.taskId]?.status ===
        TASK_STATUS_CANCELLED;
      if (!cancelled) {
        const msg = e instanceof Error ? e.message : String(e);
        failTask(created.taskId, msg);
        await app.showAlert(t("error_generate_failed") + `: ${msg}`);
      }
    }
  };

  const handleCancel = () => {
    cancelRef.current = true;
    if (taskId) cancelTask(taskId);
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
        </div>

        {model?.capabilities.ref_images && (
          <ReferenceImages
            images={refImages}
            maxImages={model.capabilities.maxRefImages || 8}
            onChange={setRefImages}
          />
        )}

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
          />
        )}

        <div>
          <sp-label>{t("label_mask_mode")}</sp-label>
          <ToggleGroup
            options={[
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
          {maskMode === "selection" && (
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
        {!isGenerating ? (
          <sp-button
            variant="cta"
            style={{ width: "100%" }}
            onClick={handleGenerate}
          >
            {t("btn_generate")}
          </sp-button>
        ) : (
          <sp-button
            variant="secondary"
            style={{ width: "100%" }}
            onClick={handleCancel}
          >
            {t("btn_cancel_generate")}
          </sp-button>
        )}
      </div>
    </main>
  );
};
