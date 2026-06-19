import { useRef, useState } from "react";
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
import {
  runEditGeneration,
  type EditControls,
} from "./use-cases/run-edit-generation";

interface Props {
  onOpenSettings: () => void;
}

/**
 * Edit Tab. All providers are selectable; API keys are managed in Settings.
 * Advanced capability controls, reference images, masks/feather and the task
 * center are added in later Phase 4 increments.
 */
export const EditPanel = ({ onOpenSettings }: Props) => {
  const models = ModelManager.getVisibleModels();
  const defaultId =
    ModelManager.getDefaultModelForTab("edit")?.id ?? models[0]?.id ?? "";

  const [modelId, setModelId] = useState<string>(defaultId);
  const [prompt, setPrompt] = useState("");
  const [optimizePrompt, setOptimizePrompt] = useState("disabled");
  const [isGenerating, setIsGenerating] = useState(false);
  const [status, setStatus] = useState("");
  const [results, setResults] = useState<string[]>([]);

  const cancelRef = useRef(false);
  const boundsRef = useRef<SelectionBounds | null>(null);
  const placedLayerRef = useRef<number | null>(null);
  const placedUrlRef = useRef<string | null>(null);

  const model = ModelManager.getModel(modelId);

  const handleGenerate = async () => {
    if (isGenerating || !model) return;

    cancelRef.current = false;
    setIsGenerating(true);
    setStatus(t("btn_generating"));
    setResults([]);
    placedLayerRef.current = null;
    placedUrlRef.current = null;

    const controls: EditControls = {};
    if (model.capabilities.optimize_prompt) {
      controls.optimizePrompt = optimizePrompt;
    }

    try {
      const { resultUrls, bounds } = await runEditGeneration({
        model,
        prompt,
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

    try {
      const bounds = boundsRef.current;
      let newId: number | null;
      if (stillExists && layerId) {
        newId = await replaceLayerContent(
          layerId,
          url,
          bounds,
          prompt,
          0,
          undefined,
          "selection",
        );
      } else {
        newId = await placeImageToSelection(
          url,
          bounds,
          prompt,
          0,
          undefined,
          "selection",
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
    <main
      style={{
        padding: "12px",
        display: "flex",
        flexDirection: "column",
        gap: "10px",
      }}
    >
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
            label: `${m.name} (${m.provider})`,
          }))}
          onChange={setModelId}
          style={{ width: "100%" }}
        />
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

      {model?.capabilities.optimize_prompt && (
        <div>
          <sp-label>{t("label_optimize_prompt")}</sp-label>
          <SpPicker
            value={optimizePrompt}
            options={[
              { value: "disabled", label: t("option_disabled") },
              { value: "auto", label: t("option_enabled") },
            ]}
            onChange={setOptimizePrompt}
            style={{ width: "100%" }}
          />
        </div>
      )}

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
