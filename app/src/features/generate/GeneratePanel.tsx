import { useEffect, useRef, useState } from "react";
import { app } from "../../photoshop/host";
import { ModelManager } from "../../core/models/model-manager";
import { t } from "../../i18n";
import { SpPicker } from "../../shared/components/SpPicker";
import { SpTextfield } from "../../shared/components/SpTextfield";
import { SpCheckbox } from "../../shared/components/SpCheckbox";
import {
  useTaskStore,
  getCurrentDocumentContext,
  TASK_STATUS_CANCELLED,
} from "../../store/task-store";
import { ReferenceImages } from "../edit/ReferenceImages";
import { AdvancedControls, initControls } from "../edit/AdvancedControls";
import type { EditControls } from "../edit/use-cases/run-edit-generation";
import { runGenerateGeneration } from "./use-cases/run-generate-generation";

/** Generate (text-to-image) Tab. Selection only provides target size. */
export const GeneratePanel = () => {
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
  const [followSelection, setFollowSelection] = useState(true);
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

  // Generate-tab reference image support (falls back to ref_images).
  const caps = model?.capabilities;
  const genRefEnabled = caps
    ? caps.ref_images_generate !== undefined
      ? caps.ref_images_generate
      : caps.ref_images
    : false;
  const genRefMax =
    (caps?.maxRefImagesGenerate || caps?.maxRefImages || 8) as number;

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
      tabType: "generate",
      modelId: model.id,
      prompt,
      feather: 0,
      maskMode: "selection",
    });
    if (!created) return;

    cancelRef.current = false;
    setTaskId(created.taskId);

    try {
      const { resultUrls, bounds } = await runGenerateGeneration({
        model,
        prompt,
        referenceImages: genRefEnabled ? refImages : [],
        controls,
        followSelection,
        isCancelled: () =>
          cancelRef.current ||
          useTaskStore.getState().tasks[created.taskId]?.status ===
            TASK_STATUS_CANCELLED,
      });
      completeTask(created.taskId, resultUrls, bounds);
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
    <main className="panel">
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

      {genRefEnabled && (
        <ReferenceImages
          images={refImages}
          maxImages={genRefMax}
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

      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <sp-label>{t("btn_follow_selection")}</sp-label>
        <SpCheckbox checked={followSelection} onChange={setFollowSelection} />
      </div>

      {model && (
        <AdvancedControls
          model={model}
          controls={controls}
          onChange={patchControls}
        />
      )}

      {!isGenerating ? (
        <sp-button variant="cta" onClick={handleGenerate}>
          {t("btn_generate")}
        </sp-button>
      ) : (
        <sp-button variant="secondary" onClick={handleCancel}>
          {t("btn_cancel_generate")}
        </sp-button>
      )}
    </main>
  );
};
