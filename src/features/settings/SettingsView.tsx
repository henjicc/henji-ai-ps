import { useEffect, useRef, useState } from "react";
import { ExternalLink, X } from "lucide-react";
import { uxp } from "../../globals";
import {
  getApiKey,
  saveApiKey,
  getRatioPresets,
  saveRatioPresets,
  getDefaultPresets,
  isAdjustRatioEnabled,
  setAdjustRatioEnabled,
  setSavedLanguage,
  getDefaultEditModel,
  getDefaultGenModel,
  setDefaultEditModel,
  setDefaultGenModel,
  getForceRegistrationResult,
  setForceRegistrationResult,
  getPostPlacementVerificationEnabled,
  setPostPlacementVerificationEnabled,
  getLocalDeformationAlignmentEnabled,
  setLocalDeformationAlignmentEnabled,
  getRegistrationQuality,
  setRegistrationQuality,
  type StoredRegistrationQuality,
  getPhotometricCorrectionEnabled,
  setPhotometricCorrectionEnabled,
  getForcePhotometricCorrection,
  setForcePhotometricCorrection,
  getPhotometricCorrectionScope,
  setPhotometricCorrectionScope,
  type StoredPhotometricCorrectionScope,
  getTaskHistoryPersistenceEnabled,
  setTaskHistoryPersistenceEnabled,
  getTaskHistoryRetentionHours,
  getTaskHistoryCacheLimitMb,
  setTaskHistoryCacheLimitMb,
  setTaskHistoryRetentionHours,
  getProviders,
  isProviderEnabled,
  setProviderEnabled,
} from "../../infrastructure/storage";
import { t, getAvailableLanguages, getLanguage, type LangCode } from "../../i18n";
import { useAppStore } from "../../store/app-store";
import { useTaskStore } from "../../store/task-store";
import { useHistoryHealth } from "../../store/history-health";
import { ModelManager } from "../../core/models/model-manager";
import type { Model } from "../../core/types";
import { SpTextfield } from "../../shared/components/SpTextfield";
import { SpPicker } from "../../shared/components/SpPicker";
import { SpCheckbox } from "../../shared/components/SpCheckbox";
import { SpSwitch } from "../../shared/components/SpSwitch";
import { UXPIcon } from "../../shared/components/UXPIcon";
import { ComfyUiSettingsSection } from "./ComfyUiSettingsSection";

const PROVIDERS = getProviders();

function resolveDefault(saved: string, visible: Model[]): string {
  return saved && visible.some((m) => m.id === saved) ? saved : visible[0]?.id ?? "";
}

type SettingsTab = "general" | "models" | "comfyui";

interface Props {
  onClose: () => void;
}

export const SettingsView = ({ onClose }: Props) => {
  const cacheBytes = useHistoryHealth((state) => state.cacheBytes);
  const [cacheLimitMb, setCacheLimitMb] = useState(getTaskHistoryCacheLimitMb);
  const setStoreLanguage = useAppStore((s) => s.setLanguage);
  const language = useAppStore((s) => s.language);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");

  // General tab state
  const [keys, setKeys] = useState<Record<string, string>>({});
  const savedKeysRef = useRef<Record<string, string>>({});
  const saveSeqRef = useRef<Record<string, number>>({});
  const [saveError, setSaveError] = useState("");
  const [adjustRatio, setAdjustRatio] = useState(true);
  const [forceRegistration, setForceRegistration] = useState(() =>
    getForceRegistrationResult(),
  );
  const [registrationQuality, setRegistrationQualityState] =
    useState<StoredRegistrationQuality>(() => getRegistrationQuality());
  const [postPlacementVerification, setPostPlacementVerification] = useState(
    () => getPostPlacementVerificationEnabled(),
  );
  const [localDeformationAlignment, setLocalDeformationAlignment] = useState(
    () => getLocalDeformationAlignmentEnabled(),
  );
  const [photometricCorrection, setPhotometricCorrection] = useState(() =>
    getPhotometricCorrectionEnabled(),
  );
  const [forcePhotometricCorrection, setForcePhotometricCorrectionState] =
    useState(() => getForcePhotometricCorrection());
  const [photometricScope, setPhotometricScopeState] =
    useState<StoredPhotometricCorrectionScope>(() =>
      getPhotometricCorrectionScope(),
    );
  const [persistTaskHistory, setPersistTaskHistory] = useState(() =>
    getTaskHistoryPersistenceEnabled(),
  );
  const [taskHistoryRetentionHours, setTaskHistoryRetentionHoursState] =
    useState(() => getTaskHistoryRetentionHours());
  const [presets, setPresets] = useState<string[]>([]);
  const [newRatio, setNewRatio] = useState("");

  // Models tab state
  const [, setModelRefreshKey] = useState(0);
  useEffect(() => {
    const listener = () => setModelRefreshKey((key) => key + 1);
    ModelManager.addListener(listener);
    return () => ModelManager.removeListener(listener);
  }, []);
  const allModels = ModelManager.getModelsForEnabledProviders();
  const visibleModels = ModelManager.getVisibleModels();
  const editModels = visibleModels.filter(
    (model) => model.capabilities.edit !== false,
  );
  const genModels = visibleModels.filter(
    (model) => model.capabilities.generate !== false,
  );
  const enabledProviders = PROVIDERS.filter((provider) =>
    isProviderEnabled(provider.id),
  );
  const editValue = resolveDefault(getDefaultEditModel(), editModels);
  const genValue = resolveDefault(getDefaultGenModel(), genModels);

  useEffect(() => {
    (async () => {
      const loaded: Record<string, string> = {};
      for (const p of PROVIDERS) {
        loaded[p.id] = (await getApiKey(p.id)) || "";
      }
      savedKeysRef.current = { ...loaded };
      setKeys(loaded);
      setAdjustRatio(isAdjustRatioEnabled());
      setForceRegistration(getForceRegistrationResult());
      setRegistrationQualityState(getRegistrationQuality());
      setPostPlacementVerification(getPostPlacementVerificationEnabled());
      setLocalDeformationAlignment(getLocalDeformationAlignmentEnabled());
      setPhotometricCorrection(getPhotometricCorrectionEnabled());
      setForcePhotometricCorrectionState(getForcePhotometricCorrection());
      setPhotometricScopeState(getPhotometricCorrectionScope());
      setPersistTaskHistory(getTaskHistoryPersistenceEnabled());
      setTaskHistoryRetentionHoursState(getTaskHistoryRetentionHours());
      setPresets(getRatioPresets());
    })();
  }, []);

  const handleKeyChange = async (id: string, value: string) => {
    const seq = (saveSeqRef.current[id] ?? 0) + 1;
    saveSeqRef.current[id] = seq;
    setSaveError("");
    setKeys((prev) => ({ ...prev, [id]: value }));
    try {
      await saveApiKey(id, value);
      if (saveSeqRef.current[id] === seq) {
        savedKeysRef.current[id] = value.trim();
      }
    } catch {
      if (saveSeqRef.current[id] === seq) {
        setKeys((prev) => ({ ...prev, [id]: savedKeysRef.current[id] ?? "" }));
        setSaveError(t("error_save_failed"));
      }
    }
  };

  const handleAdjustRatio = (val: boolean) => {
    setAdjustRatio(val);
    setAdjustRatioEnabled(val);
  };

  const handleForceRegistration = (enabled: boolean) => {
    setForceRegistration(enabled);
    setForceRegistrationResult(enabled);
  };

  const handleRegistrationQuality = (value: string) => {
    const quality = value as StoredRegistrationQuality;
    setRegistrationQualityState(quality);
    setRegistrationQuality(quality);
  };

  const handlePostPlacementVerification = (enabled: boolean) => {
    setPostPlacementVerification(enabled);
    setPostPlacementVerificationEnabled(enabled);
  };

  const handleLocalDeformationAlignment = (enabled: boolean) => {
    setLocalDeformationAlignment(enabled);
    setLocalDeformationAlignmentEnabled(enabled);
  };

  const handlePhotometricCorrection = (enabled: boolean) => {
    setPhotometricCorrection(enabled);
    setPhotometricCorrectionEnabled(enabled);
  };

  const handleForcePhotometricCorrection = (enabled: boolean) => {
    setForcePhotometricCorrectionState(enabled);
    setForcePhotometricCorrection(enabled);
  };

  const handlePhotometricScope = (value: string) => {
    const scope = value as StoredPhotometricCorrectionScope;
    setPhotometricScopeState(scope);
    setPhotometricCorrectionScope(scope);
  };

  const handleTaskHistoryPersistence = (enabled: boolean) => {
    setPersistTaskHistory(enabled);
    setTaskHistoryPersistenceEnabled(enabled);
    useTaskStore.getState().applyTaskHistoryPersistenceSettings();
  };

  const handleTaskHistoryRetention = (value: string) => {
    const hours = Number(value);
    setTaskHistoryRetentionHoursState(hours);
    setTaskHistoryRetentionHours(hours);
    useTaskStore.getState().applyTaskHistoryPersistenceSettings(true);
  };

  const handleLanguage = (lang: string) => {
    const code = lang as LangCode;
    setStoreLanguage(code);
    setSavedLanguage(code);
  };

  const addRatio = () => {
    const val = newRatio.trim();
    if (!val) return;
    const p = getRatioPresets();
    if (!p.includes(val)) {
      const next = [...p, val];
      saveRatioPresets(next);
      setPresets(next);
      setNewRatio("");
    }
  };

  const deleteRatio = (r: string) => {
    const next = getRatioPresets().filter((p) => p !== r);
    saveRatioPresets(next);
    setPresets(next);
  };

  const resetRatios = () => {
    const def = getDefaultPresets();
    saveRatioPresets(def);
    setPresets(def);
  };

  const handleToggleVisibility = (id: string) => {
    const success = ModelManager.toggleModelVisibility(id);
    if (!success) console.warn("[ModelManager] Cannot hide all models");
    setModelRefreshKey((k) => k + 1);
  };

  const handleProviderToggle = (id: string, enabled: boolean) => {
    setSaveError("");
    try {
      setProviderEnabled(id, enabled);
      ModelManager.handleProviderAvailabilityChange();
      setModelRefreshKey((key) => key + 1);
    } catch {
      setSaveError(t("error_save_failed"));
    }
  };

  const handleEditChange = (value: string) => {
    setDefaultEditModel(value);
    setModelRefreshKey((k) => k + 1);
  };

  const handleGenChange = (value: string) => {
    setDefaultGenModel(value);
    setModelRefreshKey((k) => k + 1);
  };

  const editPickerOptions = editModels.map((m) => ({
    value: m.id,
    label: `${m.provider} - ${m.name}`,
  }));
  const genPickerOptions = genModels.map((m) => ({
    value: m.id,
    label: `${m.provider} - ${m.name}`,
  }));

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {/* Tab bar — mirrors main panel structure */}
      <div className="tab-header" style={{ display: "flex", alignItems: "center" }}>
        <div
          className={"sp-tab" + (settingsTab === "general" ? " selected" : "")}
          onClick={() => setSettingsTab("general")}
        >
          <sp-label>{t("tab_settings_general")}</sp-label>
        </div>
        <div
          className={"sp-tab" + (settingsTab === "models" ? " selected" : "")}
          onClick={() => setSettingsTab("models")}
        >
          <sp-label>{t("tab_settings_models")}</sp-label>
        </div>
        <div
          className={"sp-tab" + (settingsTab === "comfyui" ? " selected" : "")}
          onClick={() => setSettingsTab("comfyui")}
        >
          <sp-label>{t("tab_settings_comfyui")}</sp-label>
        </div>
        <div style={{ flex: 1 }} />
        <sp-action-button quiet onClick={onClose} title={t("btn_close")}>
          <UXPIcon icon={X} size={16} />
        </sp-action-button>
      </div>

      {/* Tab content */}
      <div className="panel-scroll-area" style={{ flex: 1, minHeight: 0 }}>
        {/* General */}
        <div style={{ display: settingsTab === "general" ? "block" : "none" }}>
          <main className="panel">
            <sp-label>{t("label_api_keys")}</sp-label>
            {saveError && (
              <sp-body
                role="alert"
                size="XS"
                style={{ color: "#e5534b", display: "block" }}
              >
                {saveError}
              </sp-body>
            )}
            {enabledProviders.map((p) => (
              <div key={p.id}>
                <div style={{ display: "flex", alignItems: "center", gap: "4px", marginBottom: "4px" }}>
                  <sp-label style={{ margin: 0 }}>
                    {t("label_provider_api_key", { provider: t(p.labelKey) })}
                  </sp-label>
                  <span
                    style={{ cursor: "pointer", display: "inline-flex", opacity: 0.7 }}
                    onClick={() => uxp.shell.openExternal(p.apiKeyUrl, "")}
                  >
                    <UXPIcon icon={ExternalLink} size={11} />
                  </span>
                </div>
                <SpTextfield
                  value={keys[p.id] ?? ""}
                  password
                  showToggle
                  placeholder={t("placeholder_api_key")}
                  onChange={(v) => handleKeyChange(p.id, v)}
                  style={{ width: "100%" }}
                />
              </div>
            ))}

            <sp-divider />

            <sp-label>{t("label_language")}</sp-label>
            <SpPicker
              value={language || getLanguage()}
              options={getAvailableLanguages().map((l) => ({
                value: l.code,
                label: l.name,
              }))}
              onChange={handleLanguage}
              style={{ width: "100%" }}
            />

            <SpCheckbox checked={adjustRatio} onChange={handleAdjustRatio}>
              {t("checkbox_adjust_ratio")}
            </SpCheckbox>
            <sp-body style={{ opacity: 0.6, fontSize: "11px" }}>
              {t("info_ratio_lock")}
            </sp-body>

            <sp-divider />

            <sp-label>{t("label_task_history")}</sp-label>
            <sp-label>
              {t("history_cache_usage", {
                size: String(Math.ceil(cacheBytes / 1024 / 1024)),
              })}
            </sp-label>
            <SpPicker
              value={String(cacheLimitMb)}
              options={[256, 512, 1024, 2048, 4096].map((value) => ({
                value: String(value),
                label: `${value} MB`,
              }))}
              onChange={(value) => {
                setTaskHistoryCacheLimitMb(Number(value));
                setCacheLimitMb(Number(value));
                useTaskStore.getState().applyTaskHistoryPersistenceSettings();
              }}
            />
            <sp-body>{t("history_cache_limit_hint")}</sp-body>
            <SpCheckbox
              checked={persistTaskHistory}
              onChange={handleTaskHistoryPersistence}
            >
              {t("checkbox_persist_task_history")}
            </SpCheckbox>
            <sp-body style={{ opacity: 0.6, fontSize: "11px" }}>
              {t("info_persist_task_history")}
            </sp-body>
            {persistTaskHistory && (
              <>
                <sp-label>{t("label_task_history_retention")}</sp-label>
                <SpPicker
                  value={String(taskHistoryRetentionHours)}
                  options={[
                    { value: "1", label: t("option_retention_1h") },
                    { value: "6", label: t("option_retention_6h") },
                    { value: "12", label: t("option_retention_12h") },
                    { value: "24", label: t("option_retention_24h") },
                    { value: "72", label: t("option_retention_3d") },
                    { value: "168", label: t("option_retention_7d") },
                    { value: "720", label: t("option_retention_30d") },
                  ]}
                  onChange={handleTaskHistoryRetention}
                  style={{ width: "100%" }}
                />
                <sp-body style={{ opacity: 0.6, fontSize: "11px" }}>
                  {t("info_task_history_retention")}
                </sp-body>
              </>
            )}

            <sp-divider />

            <sp-label>{t("label_alignment_behavior")}</sp-label>
            <SpPicker
              value={registrationQuality}
              options={[
                { value: "fast", label: t("option_alignment_fast") },
                { value: "precise", label: t("option_alignment_precise") },
                { value: "extreme", label: t("option_alignment_extreme") },
              ]}
              onChange={handleRegistrationQuality}
              style={{ width: "100%" }}
            />
            <sp-body style={{ opacity: 0.6, fontSize: "11px" }}>
              {t(`info_alignment_${registrationQuality}`)}
            </sp-body>
            <SpCheckbox
              checked={forceRegistration}
              onChange={handleForceRegistration}
            >
              {t("checkbox_force_registration")}
            </SpCheckbox>
            <sp-body style={{ opacity: 0.6, fontSize: "11px" }}>
              {t("info_force_registration")}
            </sp-body>
            <SpCheckbox
              checked={postPlacementVerification}
              onChange={handlePostPlacementVerification}
            >
              {t("checkbox_post_placement_verification")}
            </SpCheckbox>
            <sp-body style={{ opacity: 0.6, fontSize: "11px" }}>
              {t("info_post_placement_verification")}
            </sp-body>
            <SpCheckbox
              checked={localDeformationAlignment}
              onChange={handleLocalDeformationAlignment}
            >
              {t("checkbox_local_deformation_alignment")}
            </SpCheckbox>
            <sp-body style={{ opacity: 0.6, fontSize: "11px" }}>
              {t("info_local_deformation_alignment")}
            </sp-body>
            <SpCheckbox
              checked={photometricCorrection}
              onChange={handlePhotometricCorrection}
            >
              {t("checkbox_photometric_correction")}
            </SpCheckbox>
            <sp-body style={{ opacity: 0.6, fontSize: "11px" }}>
              {t("info_photometric_correction")}
            </sp-body>
            {photometricCorrection && (
              <>
                <SpCheckbox
                  checked={forcePhotometricCorrection}
                  onChange={handleForcePhotometricCorrection}
                >
                  {t("checkbox_force_photometric_correction")}
                </SpCheckbox>
                <sp-body style={{ opacity: 0.6, fontSize: "11px" }}>
                  {t("info_force_photometric_correction")}
                </sp-body>
                <sp-label>{t("label_photometric_scope")}</sp-label>
                <SpPicker
                  value={photometricScope}
                  options={[
                    { value: "auto", label: t("option_photometric_auto") },
                    {
                      value: "luminance",
                      label: t("option_photometric_luminance"),
                    },
                    {
                      value: "color",
                      label: t("option_photometric_color"),
                    },
                  ]}
                  onChange={handlePhotometricScope}
                  style={{ width: "100%" }}
                />
                <sp-body style={{ opacity: 0.6, fontSize: "11px" }}>
                  {t(`info_photometric_${photometricScope}`)}
                </sp-body>
              </>
            )}

            <sp-divider />

            <sp-label>{t("label_ratio_presets")}</sp-label>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
              {presets.map((r) => (
                <div
                  key={r}
                  className="ratio-chip"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "4px",
                    padding: "2px 6px",
                    border: "1px solid var(--uxp-host-border-color)",
                    borderRadius: "4px",
                  }}
                >
                  <span>{r}</span>
                  <span
                    style={{ cursor: "pointer", display: "inline-flex" }}
                    onClick={() => deleteRatio(r)}
                  >
                    <UXPIcon icon={X} size={12} />
                  </span>
                </div>
              ))}
            </div>
            <div style={{ display: "flex", alignItems: "center", marginTop: "6px" }}>
              {/* gap doesn't work with Spectrum Web Components in UXP — use marginRight on wrappers instead */}
              <div style={{ flex: 1, minWidth: 0, marginRight: "8px" }}>
                <SpTextfield
                  value={newRatio}
                  placeholder={t("placeholder_new_ratio")}
                  onChange={setNewRatio}
                  style={{ width: "100%" }}
                />
              </div>
              <sp-button style={{ flexShrink: 0, marginRight: "8px" }} onClick={addRatio}>{t("btn_add")}</sp-button>
              <sp-button style={{ flexShrink: 0 }} variant="secondary" onClick={resetRatios}>
                {t("btn_reset")}
              </sp-button>
            </div>
          </main>
        </div>

        {/* Models */}
        <div style={{ display: settingsTab === "models" ? "block" : "none" }}>
          <main style={{ padding: "12px", display: "flex", flexDirection: "column" }}>
            <section style={{ marginBottom: "16px" }}>
              <sp-label
                size="M"
                style={{ marginBottom: "8px", display: "block" }}
              >
                {t("label_provider_management")}
              </sp-label>
              <sp-body
                size="XS"
                style={{ color: "#888", marginBottom: "12px", display: "block" }}
              >
                {t("info_provider_management")}
              </sp-body>
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                {PROVIDERS.map((provider) => (
                  <div
                    key={provider.id}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: "8px 12px",
                      background: "var(--uxp-host-widget-background-color)",
                      borderRadius: "4px",
                    }}
                  >
                    <span style={{ fontSize: "12px", fontWeight: 500 }}>
                      {t(provider.labelKey)}
                    </span>
                    <SpSwitch
                      checked={isProviderEnabled(provider.id)}
                      onChange={(enabled) =>
                        handleProviderToggle(provider.id, enabled)
                      }
                    />
                  </div>
                ))}
              </div>
            </section>

            <sp-divider size="medium" style={{ margin: "12px 0" }} />

            <section style={{ marginBottom: "16px" }}>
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
                  options={editPickerOptions}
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
                  options={genPickerOptions}
                  onChange={handleGenChange}
                  style={{ width: "100%" }}
                />
              </div>
              {visibleModels.length === 0 && (
                <sp-body
                  size="XS"
                  style={{ color: "#888", marginTop: "8px", display: "block" }}
                >
                  {t("info_no_available_models")}
                </sp-body>
              )}
            </section>

            <sp-divider size="medium" style={{ margin: "12px 0" }} />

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
                {allModels.length === 0 && (
                  <sp-body size="XS" style={{ color: "#888", display: "block" }}>
                    {t("info_no_available_models")}
                  </sp-body>
                )}
              </div>
            </section>
          </main>
        </div>

        {/* ComfyUI */}
        <div style={{ display: settingsTab === "comfyui" ? "block" : "none" }}>
          <main className="panel">
            <ComfyUiSettingsSection />
          </main>
        </div>
      </div>
    </div>
  );
};
