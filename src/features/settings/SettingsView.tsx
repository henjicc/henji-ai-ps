import { useEffect, useState } from "react";
import { ArrowLeft, ExternalLink, X } from "lucide-react";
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
} from "../../infrastructure/storage";
import { t, getAvailableLanguages, getLanguage, type LangCode } from "../../i18n";
import { useAppStore } from "../../store/app-store";
import { SpTextfield } from "../../shared/components/SpTextfield";
import { SpPicker } from "../../shared/components/SpPicker";
import { SpCheckbox } from "../../shared/components/SpCheckbox";
import { UXPIcon } from "../../shared/components/UXPIcon";

const PROVIDERS = [
  { id: "kie", labelKey: "label_kie", url: "https://kie.ai/api-key" },
  { id: "ppio", labelKey: "label_ppio", url: "https://ppio.com/user/register?invited_by=MLBDS6" },
  { id: "modelscope", labelKey: "label_modelscope", url: "https://modelscope.cn/my/myaccesstoken" },
  { id: "grsai", labelKey: "label_grsai", url: "https://grsai.com/zh/dashboard/api-keys" },
] as const;

interface Props {
  onClose: () => void;
}

export const SettingsView = ({ onClose }: Props) => {
  const setStoreLanguage = useAppStore((s) => s.setLanguage);
  const language = useAppStore((s) => s.language);

  const [keys, setKeys] = useState<Record<string, string>>({});
  const [adjustRatio, setAdjustRatio] = useState(true);
  const [presets, setPresets] = useState<string[]>([]);
  const [newRatio, setNewRatio] = useState("");

  useEffect(() => {
    (async () => {
      const loaded: Record<string, string> = {};
      for (const p of PROVIDERS) {
        loaded[p.id] = (await getApiKey(p.id)) || "";
      }
      setKeys(loaded);
      setAdjustRatio(isAdjustRatioEnabled());
      setPresets(getRatioPresets());
    })();
  }, []);

  const handleKeyChange = async (id: string, value: string) => {
    setKeys((prev) => ({ ...prev, [id]: value }));
    await saveApiKey(id, value);
  };

  const handleAdjustRatio = (val: boolean) => {
    setAdjustRatio(val);
    setAdjustRatioEnabled(val);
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

  return (
    <main className="panel">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <sp-heading>{t("title_settings")}</sp-heading>
        <span
          style={{ cursor: "pointer", display: "inline-flex", padding: "4px" }}
          onClick={onClose}
        >
          <UXPIcon icon={ArrowLeft} size={16} />
        </span>
      </div>

      <sp-divider />

      <sp-label>{t("label_api_keys")}</sp-label>
      {PROVIDERS.map((p) => (
        <div key={p.id}>
          <div style={{ display: "flex", alignItems: "center", gap: "4px", marginBottom: "4px" }}>
            <sp-label style={{ margin: 0 }}>{t(p.labelKey)} 密钥</sp-label>
            <span
              style={{ cursor: "pointer", display: "inline-flex", opacity: 0.7 }}
              onClick={() => uxp.shell.openExternal(p.url, "")}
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
  );
};
