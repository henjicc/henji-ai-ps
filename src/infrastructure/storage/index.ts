import { uxp } from "../../globals";

// Runtime shapes for uxp.storage.{secureStorage,localStorage}. The bundled UXP
// types model these on separate modules/globals, so we narrow via a cast while
// keeping the exact runtime access path the original plugin used.
interface SecureStorageRuntime {
  setItem(key: string, value: Uint8Array): Promise<void>;
  getItem(key: string): Promise<Uint8Array | null>;
  removeItem(key: string): Promise<void>;
}
interface LocalStorageRuntime {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
interface UxpStorageRuntime {
  secureStorage: SecureStorageRuntime;
  localStorage: LocalStorageRuntime;
}

// Host storage accessors (resolved lazily so this module is import-safe).
const storageRuntime = () => uxp.storage as unknown as UxpStorageRuntime;
const secure = () => storageRuntime().secureStorage;
const local = () => storageRuntime().localStorage;

export interface ProviderConfig {
  name: string;
  endpoint: string;
}

const PROVIDERS: Record<string, ProviderConfig> = {
  ppio: { name: "派欧云 (PPIO)", endpoint: "https://api.ppinfra.com" },
  modelscope: {
    name: "魔搭 (ModelScope)",
    endpoint: "https://api-inference.modelscope.cn",
  },
  kie: { name: "KIE", endpoint: "https://api.kie.ai" },
  grsai: { name: "Grsai", endpoint: "https://grsai.dakka.com.cn" },
};

export function getProviders(): Record<string, ProviderConfig> {
  return PROVIDERS;
}

export async function saveApiKey(providerId: string, key: string): Promise<void> {
  const pid = providerId.toLowerCase();
  const k = key.trim();
  if (k.length > 0) {
    const data = new Uint8Array(k.length);
    for (let i = 0; i < k.length; i++) {
      data[i] = k.charCodeAt(i);
    }
    await secure().setItem(`api_key_${pid}`, data);
  } else {
    await secure().removeItem(`api_key_${pid}`);
  }
}

export async function getApiKey(providerId: string): Promise<string | null> {
  try {
    const pid = providerId.toLowerCase();
    const uintArray = await secure().getItem(`api_key_${pid}`);
    if (!uintArray) return null;
    let str = "";
    for (let i = 0; i < uintArray.length; i++) {
      str += String.fromCharCode(uintArray[i]);
    }
    return str;
  } catch (e) {
    console.error("Failed to get API key:", e);
    return null;
  }
}

const DEFAULT_RATIOS = [
  "21:9",
  "16:9",
  "3:2",
  "4:3",
  "1:1",
  "3:4",
  "2:3",
  "9:16",
  "9:21",
];

export function getRatioPresets(): string[] {
  const saved = local().getItem("ratio_presets");
  return saved ? JSON.parse(saved) : DEFAULT_RATIOS;
}

export function saveRatioPresets(ratios: string[]): void {
  local().setItem("ratio_presets", JSON.stringify(ratios));
}

export function getDefaultPresets(): string[] {
  return DEFAULT_RATIOS;
}

export function isAdjustRatioEnabled(): boolean {
  const saved = local().getItem("adjust_ratio");
  return saved !== "false"; // default true
}

export function setAdjustRatioEnabled(enabled: boolean): void {
  local().setItem("adjust_ratio", String(enabled));
}

export function getSavedLanguage(): string | null {
  return local().getItem("ui_language") || null;
}

export function setSavedLanguage(lang: string): void {
  local().setItem("ui_language", lang);
}

export function getLayerColor(): string {
  return local().getItem("layer_color") || "none";
}

export function setLayerColor(color: string): void {
  local().setItem("layer_color", color);
}

export function getHiddenModels(): string[] {
  const saved = local().getItem("hidden_models");
  return saved ? JSON.parse(saved) : [];
}

export function setHiddenModels(ids: string[]): void {
  local().setItem("hidden_models", JSON.stringify(ids));
}

export function getDefaultEditModel(): string {
  return local().getItem("default_edit_model") || "kie-nano-banana-2";
}

export function setDefaultEditModel(id: string | null): void {
  if (id) {
    local().setItem("default_edit_model", id);
  } else {
    local().removeItem("default_edit_model");
  }
}

export function getDefaultGenModel(): string {
  return local().getItem("default_gen_model") || "kie-nano-banana-2";
}

export function setDefaultGenModel(id: string | null): void {
  if (id) {
    local().setItem("default_gen_model", id);
  } else {
    local().removeItem("default_gen_model");
  }
}

export function getToolParams(toolId: string): Record<string, unknown> {
  const saved = local().getItem(`tool_params_${toolId}`);
  return saved ? JSON.parse(saved) : {};
}

export function saveToolParams(
  toolId: string,
  params: Record<string, unknown>,
): void {
  local().setItem(`tool_params_${toolId}`, JSON.stringify(params));
}

export function getEditMaskMode(): string {
  return local().getItem("edit_mask_mode") || "selection";
}

export function setEditMaskMode(mode: string): void {
  local().setItem("edit_mask_mode", mode);
}

export function getForceRegistrationResult(): boolean {
  return local().getItem("force_registration_result") === "true";
}

export function setForceRegistrationResult(enabled: boolean): void {
  local().setItem("force_registration_result", String(enabled));
}

export function getPostPlacementVerificationEnabled(): boolean {
  return local().getItem("post_placement_verification_enabled") === "true";
}

export function setPostPlacementVerificationEnabled(enabled: boolean): void {
  local().setItem("post_placement_verification_enabled", String(enabled));
}

export function getLocalDeformationAlignmentEnabled(): boolean {
  return local().getItem("local_deformation_alignment_enabled") === "true";
}

export function setLocalDeformationAlignmentEnabled(enabled: boolean): void {
  local().setItem("local_deformation_alignment_enabled", String(enabled));
}

export function getSelectiveCompositeEnabled(): boolean {
  return local().getItem("selective_composite_enabled") === "true";
}

export function setSelectiveCompositeEnabled(enabled: boolean): void {
  local().setItem("selective_composite_enabled", String(enabled));
}

export type StoredRegistrationQuality = "fast" | "precise" | "extreme";

export function getRegistrationQuality(): StoredRegistrationQuality {
  const saved = local().getItem("registration_quality");
  return saved === "fast" || saved === "extreme" ? saved : "precise";
}

export function setRegistrationQuality(quality: StoredRegistrationQuality): void {
  local().setItem("registration_quality", quality);
}

export type StoredPhotometricCorrectionScope = "auto" | "luminance" | "color";

export function getPhotometricCorrectionEnabled(): boolean {
  return local().getItem("photometric_correction_enabled") === "true";
}

export function setPhotometricCorrectionEnabled(enabled: boolean): void {
  local().setItem("photometric_correction_enabled", String(enabled));
}

export function getForcePhotometricCorrection(): boolean {
  return local().getItem("force_photometric_correction") === "true";
}

export function setForcePhotometricCorrection(enabled: boolean): void {
  local().setItem("force_photometric_correction", String(enabled));
}

export function getPhotometricCorrectionScope(): StoredPhotometricCorrectionScope {
  const saved = local().getItem("photometric_correction_scope");
  return saved === "luminance" || saved === "color" ? saved : "auto";
}

export function setPhotometricCorrectionScope(
  scope: StoredPhotometricCorrectionScope,
): void {
  local().setItem("photometric_correction_scope", scope);
}

export const DEFAULT_TASK_HISTORY_RETENTION_HOURS = 24;

export function getTaskHistoryPersistenceEnabled(): boolean {
  return local().getItem("task_history_persistence_enabled") !== "false";
}

export function setTaskHistoryPersistenceEnabled(enabled: boolean): void {
  local().setItem("task_history_persistence_enabled", String(enabled));
}

export function getTaskHistoryRetentionHours(): number {
  const value = Number(local().getItem("task_history_retention_hours"));
  return Number.isFinite(value) && value >= 1 && value <= 24 * 30
    ? Math.round(value)
    : DEFAULT_TASK_HISTORY_RETENTION_HOURS;
}

export function setTaskHistoryRetentionHours(hours: number): void {
  const normalized = Math.max(1, Math.min(24 * 30, Math.round(hours)));
  local().setItem("task_history_retention_hours", String(normalized));
}

export function getEraseModelId(): string | null {
  return local().getItem("erase_model_id") || null;
}

export function setEraseModelId(id: string): void {
  local().setItem("erase_model_id", id);
}
