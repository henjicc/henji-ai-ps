import { useEffect, useRef, useState } from "react";
import { Settings } from "lucide-react";
import { UXPIcon } from "../../shared/components/UXPIcon";
import { app } from "../../photoshop/host";
import { ModelManager } from "../../core/models/model-manager";
import { t } from "../../i18n";
import {
  placeImageToSelection,
  replaceLayerContent,
  layerExists,
} from "../../photoshop/commands/layer";
import type { SelectionBounds } from "../../photoshop/queries/selection";
import { SpPicker } from "../../shared/components/SpPicker";
import { SpTextfield } from "../../shared/components/SpTextfield";
import { SpCheckbox } from "../../shared/components/SpCheckbox";
import { SpSlider } from "../../shared/components/SpSlider";
import type { MaskMode } from "../../photoshop/commands/layer";
import { ReferenceImages } from "./ReferenceImages";
import {
  AdvancedControls,
  initControls,
} from "./AdvancedControls";
import {
  runEditGeneration,
  type EditControls,
} from "./use-cases/run-edit-generation";

interface Props {
  onOpenSettings: () => void;
}

/**
 * Edit Tab. All providers are selectable; API keys are managed in Settings.
 * Capability-driven advanced controls come from AdvancedControls.
 * Reference images, masks/feather and the task center are later increments.
 */
export const EditPanel = ({ onOpenSettings }: Props) => {
  // Edit tab only lists edit-capable models (matches the original filter).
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
  const [createResultMask, setCreateResultMask] = useState(true);
  const [createHiddenMask, setCreateHiddenMask] = useState(false);
  const [feather, setFeather] = useState(25);
  const [controls, setControls] = useState<EditControls>(() => {
    const m = ModelManager.getModel(defaultId);
    return m ? initControls(m) : {};
  });
  const [isGenerating, setIsGenerating] = useState(false);
  const [status, setStatus] = useState("");
  const [results, setResults] = useState<string[]>([]);

  const cancelRef = useRef(false);
  const boundsRef = useRef<SelectionBounds | null>(null);
  const placedLayerRef = useRef<number | null>(null);
  const placedUrlRef = useRef<string | null>(null);

  const model = ModelManager.getModel(modelId);

  // Reset controls to the model's defaults whenever the model changes.
  useEffect(() => {
    if (model) setControls(initControls(model));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId]);

  const patchControls = (patch: Partial<EditControls>) =>
    setControls((c) => ({ ...c, ...patch }));

  const handleGenerate = async () => {
    if (isGenerating || !model) return;

    cancelRef.current = false;
    setIsGenerating(true);
    setStatus(t("btn_generating"));
    setResults([]);
    placedLayerRef.current = null;
    placedUrlRef.current = null;

    try {
      const { resultUrls, bounds } = await runEditGeneration({
        model,
        prompt,
        referenceImages: model.capabilities.ref_images ? refImages : [],
        controls,
        isCancelled: () => cancelRef.current,
      });
      boundsRef.current = bounds;
      setResults(resultUrls);
      setStatus(t("task_result_count", { count: resultUrls.length }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!cancelRef.current) {
        setStatus("");
        await app.showAlert(t("error_generate_failed") + `: ${msg}`);
      }
    } finally {
      setIsGenerating(false);
    }
  };

  const handlePlace = async (url: string) => {
    const layerId = placedLayerRef.current;
    const stillExists = layerExists(layerId ?? 0);
    if (stillExists && url === placedUrlRef.current) return;

    const maskMode: MaskMode = createHiddenMask
      ? "hidden"
      : createResultMask
        ? "selection"
        : "none";
    const featherRadius = maskMode === "selection" ? feather : 0;

    try {
      const bounds = boundsRef.current;
      let newId: number | null;
      if (stillExists && layerId) {
        newId = await replaceLayerContent(
          layerId,
          url,
          bounds,
          prompt,
          featherRadius,
          undefined,
          maskMode,
        );
      } else {
        newId = await placeImageToSelection(
          url,
          bounds,
          prompt,
          featherRadius,
          undefined,
          maskMode,
        );
      }
      placedLayerRef.current = newId;
      placedUrlRef.current = url;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await app.showAlert(t("error_place_failed") + `: ${msg}`);
    }
  };

  return (
    <main className="panel">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <sp-heading>{t("tab_edit")}</sp-heading>
        <sp-action-button quiet onClick={onOpenSettings} title={t("title_settings")}>
          <UXPIcon icon={Settings} size={16} />
        </sp-action-button>
      </div>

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
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <sp-label>{t("label_create_result_mask")}</sp-label>
          <SpCheckbox
            checked={createResultMask}
            onChange={setCreateResultMask}
          />
        </div>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <sp-label>{t("label_create_hidden_mask")}</sp-label>
          <SpCheckbox
            checked={createHiddenMask}
            onChange={setCreateHiddenMask}
          />
        </div>
        {createResultMask && !createHiddenMask && (
          <div>
            <sp-label>
              {t("label_feather")}: {feather}
            </sp-label>
            <SpSlider min={0} max={100} value={feather} onChange={setFeather} />
          </div>
        )}
      </div>

      {!isGenerating ? (
        <sp-button variant="cta" onClick={handleGenerate}>
          {t("btn_generate")}
        </sp-button>
      ) : (
        <sp-button
          variant="secondary"
          onClick={() => {
            cancelRef.current = true;
            setStatus(t("task_status_cancelled"));
          }}
        >
          {t("btn_cancel_generate")}
        </sp-button>
      )}

      {status && <sp-body style={{ opacity: 0.7 }}>{status}</sp-body>}

      {results.length > 0 && (
        <div>
          <sp-label>{t("label_results")}</sp-label>
          <div style={{ display: "flex", flexWrap: "wrap" }}>
            {results.map((url, i) => (
              <img
                key={i}
                src={url}
                onClick={() => handlePlace(url)}
                style={{
                  width: "60px",
                  height: "60px",
                  objectFit: "contain",
                  cursor: "pointer",
                  margin: "4px",
                  border: "2px solid transparent",
                }}
              />
            ))}
          </div>
        </div>
      )}
    </main>
  );
};
