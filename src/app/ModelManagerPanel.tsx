import { useEffect, useState } from "react";
import { ModelManager } from "../core/models/model-manager";
import {
  getDefaultEditModel,
  getDefaultGenModel,
  setDefaultEditModel,
  setDefaultGenModel,
} from "../infrastructure/storage";
import { t } from "../i18n";
import { SpPicker } from "../shared/components/SpPicker";
import { SpSwitch } from "../shared/components/SpSwitch";
import type { Model } from "../core/types";

/** Resolve a saved default to a value valid for the current visible-model set,
 * falling back to the first visible model (mirrors the original `updatePicker`). */
function resolveDefault(saved: string, visible: Model[]): string {
  return saved && visible.some((m) => m.id === saved) ? saved : visible[0]?.id ?? "";
}

/** Model manager panel: per-model visibility switches + default-model pickers
 * for Edit/Generate tabs. Changes take effect on the main panel's next open. */
export const ModelManagerPanel = () => {
  const [refreshKey, setRefreshKey] = useState(0);

  const allModels = ModelManager.getAllModels();
  const visibleModels = ModelManager.getVisibleModels();
  const editValue = resolveDefault(getDefaultEditModel(), visibleModels);
  const genValue = resolveDefault(getDefaultGenModel(), visibleModels);

  useEffect(() => {
    if (editValue && editValue !== getDefaultEditModel()) {
      setDefaultEditModel(editValue);
    }
    if (genValue && genValue !== getDefaultGenModel()) {
      setDefaultGenModel(genValue);
    }
  }, [editValue, genValue, refreshKey]);

  const handleToggleVisibility = (id: string) => {
    const success = ModelManager.toggleModelVisibility(id);
    if (!success) console.warn("[ModelManager] Cannot hide all models");
    setRefreshKey((k) => k + 1);
  };

  const handleEditChange = (value: string) => {
    setDefaultEditModel(value);
    setRefreshKey((k) => k + 1);
  };

  const handleGenChange = (value: string) => {
    setDefaultGenModel(value);
    setRefreshKey((k) => k + 1);
  };

  const pickerOptions = visibleModels.map((m) => ({
    value: m.id,
    label: `${m.provider} - ${m.name}`,
  }));

  return (
    <main style={{ padding: "12px", display: "flex", flexDirection: "column" }}>
      <sp-heading size="S" style={{ marginBottom: "16px" }}>
        {t("title_model_manager")}
      </sp-heading>

      <section style={{ marginBottom: "16px" }}>
        <sp-label
          size="M"
          style={{ marginBottom: "8px", display: "block" }}
        >
          {t("label_model_visibility")}
        </sp-label>
        <sp-body
          size="XS"
          style={{ color: "#888", marginBottom: "12px", display: "block" }}
        >
          {t("info_model_visibility")}
        </sp-body>
        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          {allModels.map((model) => (
            <div
              key={model.id}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "8px 12px",
                background: "var(--uxp-host-widget-background-color)",
                borderRadius: "4px",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column" }}>
                <span style={{ fontSize: "12px", fontWeight: 500 }}>
                  {model.name}
                </span>
                <span style={{ fontSize: "10px", color: "#888" }}>
                  {model.provider}
                </span>
              </div>
              <SpSwitch
                checked={!ModelManager.isModelHidden(model.id)}
                onChange={() => handleToggleVisibility(model.id)}
              />
            </div>
          ))}
        </div>
      </section>

      <sp-divider size="medium" style={{ margin: "12px 0" }} />

      <section>
        <sp-label
          size="M"
          style={{ marginBottom: "12px", display: "block" }}
        >
          {t("label_default_models")}
        </sp-label>

        <div style={{ marginBottom: "12px" }}>
          <sp-label style={{ marginBottom: "4px", display: "block" }}>
            {t("label_default_edit_model")}
          </sp-label>
          <SpPicker
            value={editValue}
            options={pickerOptions}
            onChange={handleEditChange}
            style={{ width: "100%" }}
          />
        </div>

        <div>
          <sp-label style={{ marginBottom: "4px", display: "block" }}>
            {t("label_default_gen_model")}
          </sp-label>
          <SpPicker
            value={genValue}
            options={pickerOptions}
            onChange={handleGenChange}
            style={{ width: "100%" }}
          />
        </div>
      </section>
    </main>
  );
};
