import { useEffect, useState } from "react";
import { app } from "../../../photoshop/host";
import { ModelManager } from "../../../core/models/model-manager";
import { getEraseModels, getEraseModel } from "../../../models/erase";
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
 *  + any model-specific options it declares + entry points into drawing mode
 *  or the selection-adjustment view. */
export const ImageErasePanel = () => {
  const [, setAvailabilityTick] = useState(0);
  useEffect(() => {
    const listener = () => setAvailabilityTick((tick) => tick + 1);
    ModelManager.addListener(listener);
    return () => ModelManager.removeListener(listener);
  }, []);

  const models = getEraseModels();
  const fallbackModelId = getSavedEraseModelId(models);
  const [modelId, setModelId] = useState<string>(() => fallbackModelId);
  const [optionValues, setOptionValues] = useState<Record<string, string>>({});
  const [starting, setStarting] = useState(false);
  const [openingSelection, setOpeningSelection] = useState(false);

  const model = getEraseModel(modelId);
  const isSelectedModelAvailable = models.some((item) => item.id === modelId);

  useEffect(() => {
    const saved = getEraseModelId();
    const shouldRestoreSaved =
      Boolean(saved) && saved === fallbackModelId && modelId !== saved;
    if ((!isSelectedModelAvailable || shouldRestoreSaved) && modelId !== fallbackModelId) {
      setModelId(fallbackModelId);
    }
  }, [fallbackModelId, isSelectedModelAvailable, modelId]);

  useEffect(() => {
    const initial: Record<string, string> = {};
    model?.options?.forEach((opt) => {
      initial[opt.id] = opt.default;
    });
    setOptionValues(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId]);

  const handleStart = async () => {
    if (!modelId || starting) return;
    setStarting(true);
    try {
      await enterEraseDrawing(modelId, optionValues);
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
      await startSelectionAdjustment(modelId, optionValues);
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
        {models.length === 0 && (
          <sp-body size="XS" style={{ color: "#888", display: "block" }}>
            {t("info_no_available_erase_models")}
          </sp-body>
        )}
      </div>

      {model?.options?.map((opt) => (
        <div key={opt.id} style={{ marginBottom: "12px" }}>
          <sp-label>{t(opt.labelKey)}</sp-label>
          <SpPicker
            value={optionValues[opt.id] ?? opt.default}
            options={opt.choices.map((c) => ({ value: c.value, label: t(c.labelKey) }))}
            onChange={(v) => setOptionValues((prev) => ({ ...prev, [opt.id]: v }))}
            style={{ width: "100%" }}
          />
        </div>
      ))}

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
