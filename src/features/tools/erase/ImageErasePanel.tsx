import { useState } from "react";
import { app } from "../../../photoshop/host";
import { getEraseModels } from "../../../models/erase";
import { getEraseModelId, setEraseModelId } from "../../../infrastructure/storage";
import { t } from "../../../i18n";
import { SpPicker } from "../../../shared/components/SpPicker";
import { enterEraseDrawing, startSelectionAdjustment } from "./use-cases/run-image-erase";

function getSavedEraseModelId(models: { id: string }[]): string {
  const saved = getEraseModelId();
  if (saved && models.some((m) => m.id === saved)) return saved;
  return models[0]?.id ?? "";
}

/** Idle (non-drawing) view for the "图像擦除" tool: independent model picker
 *  + entry point into the full-page drawing mode. */
export const ImageErasePanel = () => {
  const models = getEraseModels();
  const [modelId, setModelId] = useState<string>(() => getSavedEraseModelId(models));
  const [starting, setStarting] = useState(false);
  const [openingSelection, setOpeningSelection] = useState(false);

  const handleStart = async () => {
    if (!modelId || starting) return;
    setStarting(true);
    try {
      await enterEraseDrawing(modelId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await app.showAlert(msg);
    } finally {
      setStarting(false);
    }
  };

  const handleUseSelection = async () => {
    if (!modelId || openingSelection) return;
    setOpeningSelection(true);
    try {
      await startSelectionAdjustment(modelId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await app.showAlert(msg);
    } finally {
      setOpeningSelection(false);
    }
  };

  return (
    <div>
      <div style={{ marginBottom: "12px" }}>
        <sp-label>{t("label_erase_model")}</sp-label>
        <SpPicker
          value={modelId}
          options={models.map((m) => ({ value: m.id, label: `${m.provider} - ${m.name}` }))}
          onChange={(v) => {
            setModelId(v);
            setEraseModelId(v);
          }}
          style={{ width: "100%" }}
        />
      </div>

      <div style={{ display: "flex" }}>
        <sp-button
          variant="cta"
          style={{ flex: 1, marginRight: "12px" }}
          disabled={starting || !modelId}
          onClick={handleStart}
        >
          {t("btn_start_draw_mask")}
        </sp-button>
        <sp-button
          variant="cta"
          style={{ flex: 1 }}
          disabled={openingSelection || !modelId}
          onClick={handleUseSelection}
        >
          {t("btn_use_existing_selection")}
        </sp-button>
      </div>
    </div>
  );
};
