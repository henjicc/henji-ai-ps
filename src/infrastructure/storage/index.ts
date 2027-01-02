import { uxp } from "../../globals";
import type {
  ComfyServerConfig,
  ComfyServerConfigState,
} from "../../core/types/comfyui";
import {
  PROMPT_OPTIMIZATION_PROVIDER_IDS,
  PROMPT_OPTIMIZATION_REASONING_EFFORTS,
  type ConcreteLlmProviderId,
  type PromptOptimizationConfig,
  type PromptOptimizationProviderId,
  type PromptOptimizationReasoningEffort,
} from "../../core/prompt-optimization";
import { resolveProviderPortalUrl } from "../ai-sdk/provider-portal-url";
import { DEFAULT_MASK_MODE } from "../../core/mask-mode";
import type { MaskMode } from "../../photoshop/commands/layer";
import {
  getCredential,
  removeCredential,
  setCredential,
} from "./credential-store";

// Runtime shape for uxp.storage.localStorage. The bundled UXP types model this
// on separate modules/globals, so we narrow via a cast while keeping the exact
// runtime access path the plugin uses.
interface LocalStorageRuntime {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
interface UxpStorageRuntime {
  localStorage: LocalStorageRuntime;
}

// Host storage accessors (resolved lazily so this module is import-safe).
const storageRuntime = () => uxp.storage as unknown as UxpStorageRuntime;
const local = () => storageRuntime().localStorage;

function readValidatedJson<T>(
  key: string,
  isValid: (value: unknown) => value is T,
  fallback: () => T,
): T {
  const saved = local().getItem(key);
  if (saved === null) return fallback();

  try {
    const parsed: unknown = JSON.parse(saved);
    if (isValid(parsed)) return parsed;
  } catch {
    // Invalid persisted data is handled by clearing it and using defaults.
  }

  local().removeItem(key);
  return fallback();
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ProviderConfig {
  id: string;
  name: string;
  labelKey: string;
  endpoint: string;
  apiKeyUrl: string;
  defaultEnabled: boolean;
  userVisible: boolean;
}

const PROVIDERS: Record<string, ProviderConfig> = {
  modelscope: {
    id: "modelscope",
    name: "魔搭 (ModelScope)",
    labelKey: "label_modelscope",
    endpoint: "https://api-inference.modelscope.cn",
    apiKeyUrl: resolveProviderPortalUrl("modelscope"),
    defaultEnabled: false,
    userVisible: true,
  },
  kie: {
    id: "kie",
    name: "KIE",
    labelKey: "label_kie",
    endpoint: "https://api.kie.ai",
    apiKeyUrl: resolveProviderPortalUrl("kie"),
    defaultEnabled: true,
    userVisible: true,
  },
  grsai: {
    id: "grsai",
    name: "Grsai",
    labelKey: "label_grsai",
    endpoint: "https://grsai.dakka.com.cn",
    apiKeyUrl: resolveProviderPortalUrl("grsai"),
    defaultEnabled: true,
    userVisible: true,
  },
  fal: {
    id: "fal",
    name: "fal",
    labelKey: "label_fal",
    endpoint: "https://fal.run",
    apiKeyUrl: resolveProviderPortalUrl("fal"),
    defaultEnabled: true,
    userVisible: true,
  },
  apimart: {
    id: "apimart",
    name: "APIMart",
    labelKey: "label_apimart",
    endpoint: "https://api.apimart.ai",
    apiKeyUrl: resolveProviderPortalUrl("apimart"),
    defaultEnabled: true,
    userVisible: true,
  },
  bailian: {
    id: "bailian",
    name: "阿里云百炼",
    labelKey: "label_bailian",
    endpoint: "https://dashscope.aliyuncs.com",
    apiKeyUrl: resolveProviderPortalUrl("bailian"),
    defaultEnabled: true,
    userVisible: true,
  },
  volcengine: {
    id: "volcengine",
    name: "火山引擎",
    labelKey: "label_volcengine",
    endpoint: "https://ark.cn-beijing.volces.com",
    apiKeyUrl: resolveProviderPortalUrl("volcengine"),
    defaultEnabled: true,
    userVisible: true,
  },
  runninghub: {
    id: "runninghub",
    name: "RunningHub",
    labelKey: "label_runninghub",
    endpoint: "https://www.runninghub.cn",
    apiKeyUrl: "https://www.runninghub.cn/enterprise-api/consumerApi",
    defaultEnabled: true,
    userVisible: true,
  },
};

export function getProviders(): ProviderConfig[] {
  return [
    "apimart",
    "kie",
    "volcengine",
    "bailian",
    "fal",
    "grsai",
    "modelscope",
    "runninghub",
  ].map((providerId) => PROVIDERS[providerId]);
}

export function getProviderConfig(
  providerId: string,
): ProviderConfig | undefined {
  return PROVIDERS[providerId.toLowerCase()];
}

export function isProviderEnabled(providerId: string): boolean {
  if (providerId.toLowerCase() === "comfyui") {
    return getComfyUiConfig().enabled;
  }
  const provider = getProviderConfig(providerId);
  if (!provider?.userVisible) return false;

  const saved = local().getItem(`provider_enabled_${provider.id}`);
  return saved === null ? provider.defaultEnabled : saved === "true";
}

export function setProviderEnabled(providerId: string, enabled: boolean): void {
  const provider = getProviderConfig(providerId);
  if (!provider?.userVisible) return;
  local().setItem(`provider_enabled_${provider.id}`, String(enabled));
}

export async function saveApiKey(
  providerId: string,
  key: string,
): Promise<void> {
  const pid = providerId.toLowerCase();
  const k = key.trim();
  if (k.length > 0) {
    await setCredential(`api_key_${pid}`, k);
  } else {
    await removeCredential(`api_key_${pid}`);
  }
}

export async function getApiKey(providerId: string): Promise<string | null> {
  const pid = providerId.toLowerCase();
  return getCredential(`api_key_${pid}`);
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
  return readValidatedJson("ratio_presets", isStringArray, () => [
    ...DEFAULT_RATIOS,
  ]);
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

const RETIRED_MODEL_REPLACEMENTS: Readonly<Record<string, string>> = {
  "kie-gpt-image-1.5": "kie-gpt-image-2",
  "kie-seedream-4-0": "kie-seedream-5-0-lite",
  "kie-seedream-4-5": "kie-seedream-5-0-lite",
  "grsai-gpt-image-15": "grsai-gpt-image-2",
  "modelscope-firered-image-edit-1-1": "modelscope-z-image-turbo",
  "modelscope-hidream-o1-image": "modelscope-z-image-turbo",
};

const HIDDEN_MODELS_PRESET_VERSION = "2026-12-18";

export function getHiddenModels(
  defaultIds: string[] = [],
  applyPresetReset = false,
): string[] {
  if (
    applyPresetReset &&
    local().getItem("hidden_models_preset_version") !==
      HIDDEN_MODELS_PRESET_VERSION
  ) {
    if (local().getItem("hidden_models") !== null) {
      local().removeItem("hidden_models");
    }
    local().setItem(
      "hidden_models_preset_version",
      HIDDEN_MODELS_PRESET_VERSION,
    );
    return [...defaultIds];
  }
  const saved = local().getItem("hidden_models");
  if (saved === null) return [...defaultIds];
  const parsed = readValidatedJson("hidden_models", isStringArray, () => [
    ...defaultIds,
  ]);
  if (local().getItem("hidden_models") === null) return parsed;
  const hidden = parsed.filter(
    (id) => RETIRED_MODEL_REPLACEMENTS[id] === undefined,
  );
  if (hidden.length !== parsed.length) {
    local().setItem("hidden_models", JSON.stringify(hidden));
  }
  return hidden;
}

export function setHiddenModels(ids: string[]): void {
  local().setItem("hidden_models", JSON.stringify(ids));
  local().setItem("hidden_models_preset_version", HIDDEN_MODELS_PRESET_VERSION);
}

export function getShownExtensionModels(): string[] {
  return readValidatedJson("shown_extension_models", isStringArray, () => []);
}

export function setShownExtensionModels(ids: string[]): void {
  local().setItem("shown_extension_models", JSON.stringify(ids));
}

function getMigratedDefaultModel(storageKey: string): string {
  const saved = local().getItem(storageKey);
  if (!saved) return "kie-gpt-image-2-6";
  const replacement = RETIRED_MODEL_REPLACEMENTS[saved];
  if (!replacement) return saved;
  local().setItem(storageKey, replacement);
  return replacement;
}

export function getDefaultModel(): string {
  return getMigratedDefaultModel("default_model");
}

export function setDefaultModel(id: string | null): void {
  if (id) {
    local().setItem("default_model", id);
  } else {
    local().removeItem("default_model");
  }
}

export function getToolParams(toolId: string): Record<string, unknown> {
  return readValidatedJson(`tool_params_${toolId}`, isRecord, () => ({}));
}

export function saveToolParams(
  toolId: string,
  params: Record<string, unknown>,
): void {
  local().setItem(`tool_params_${toolId}`, JSON.stringify(params));
}

const VALID_MASK_MODES = new Set<MaskMode>([
  "auto",
  "selection",
  "hidden",
  "none",
]);

export function getMaskMode(): MaskMode {
  const saved = local().getItem("create_mask_mode");
  return saved && VALID_MASK_MODES.has(saved as MaskMode)
    ? (saved as MaskMode)
    : DEFAULT_MASK_MODE;
}

export function setMaskMode(mode: MaskMode | string): void {
  const normalized: MaskMode = VALID_MASK_MODES.has(mode as MaskMode)
    ? (mode as MaskMode)
    : DEFAULT_MASK_MODE;
  local().setItem("create_mask_mode", normalized);
}

export function getAutoAlignmentEnabled(): boolean {
  return local().getItem("auto_alignment_enabled") !== "false";
}

export function setAutoAlignmentEnabled(enabled: boolean): void {
  local().setItem("auto_alignment_enabled", String(enabled));
}

export function getColorCorrectionEnabled(): boolean {
  return local().getItem("color_correction_enabled") !== "false";
}

export function setColorCorrectionEnabled(enabled: boolean): void {
  local().setItem("color_correction_enabled", String(enabled));
}

export const DEFAULT_TASK_HISTORY_RETENTION_HOURS = 24;

export function getTaskHistoryCacheLimitMb(): number {
  const value = Number(local().getItem("task_history_cache_limit_mb"));
  return [256, 512, 1024, 2048, 4096].includes(value) ? value : 1024;
}

export function setTaskHistoryCacheLimitMb(value: number): void {
  if (![256, 512, 1024, 2048, 4096].includes(value)) throw new Error("Invalid history cache limit");
  local().setItem("task_history_cache_limit_mb", String(value));
}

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

const COMFYUI_CONFIG_KEY = "comfyui_config";
export const DEFAULT_COMFYUI_BASE_URL = "http://127.0.0.1:8188";

export function normalizeStoredComfyBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

function readOptionalTimestampMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

type StoredComfyConfigRecord = Record<string, unknown> & {
  enabled: boolean;
  baseUrl: string;
};

function isStoredComfyConfig(value: unknown): value is StoredComfyConfigRecord {
  return (
    isRecord(value) &&
    typeof value.enabled === "boolean" &&
    typeof value.baseUrl === "string" &&
    normalizeStoredComfyBaseUrl(value.baseUrl) !== null
  );
}

/**
 * Returns true when `comfyui_config` has previously been written to localStorage,
 * distinguishing pure first-run state (`null`) from persisted configurations.
 */
export function hasStoredComfyUiConfig(): boolean {
  try {
    return local().getItem(COMFYUI_CONFIG_KEY) !== null;
  } catch {
    return false;
  }
}

export function getComfyUiConfigState(): ComfyServerConfigState {
  const stored = readValidatedJson<StoredComfyConfigRecord>(
    COMFYUI_CONFIG_KEY,
    isStoredComfyConfig,
    () => ({
      enabled: false,
      baseUrl: DEFAULT_COMFYUI_BASE_URL,
    }),
  );
  const enabledByUser =
    typeof stored.enabledByUser === "boolean" ? stored.enabledByUser : undefined;
  const enabledUpdatedAt = readOptionalTimestampMs(stored.enabledUpdatedAt);
  const endpointUpdatedAt = readOptionalTimestampMs(stored.endpointUpdatedAt);
  const appliedAutoEnableAt = readOptionalTimestampMs(
    stored.appliedAutoEnableAt,
  );
  return {
    enabled: stored.enabled,
    baseUrl:
      normalizeStoredComfyBaseUrl(stored.baseUrl) ?? DEFAULT_COMFYUI_BASE_URL,
    ...(enabledByUser !== undefined ? { enabledByUser } : {}),
    ...(enabledUpdatedAt !== undefined ? { enabledUpdatedAt } : {}),
    ...(endpointUpdatedAt !== undefined ? { endpointUpdatedAt } : {}),
    ...(appliedAutoEnableAt !== undefined ? { appliedAutoEnableAt } : {}),
  };
}

export function saveComfyUiConfigState(
  config: Partial<ComfyServerConfigState>,
  options: {
    byUser?: boolean;
    now?: number;
    touchEndpointUpdatedAt?: boolean;
  } = {},
): ComfyServerConfigState {
  const current = getComfyUiConfigState();
  const now = Math.floor(options.now ?? Date.now());
  const enabled =
    config.enabled !== undefined ? Boolean(config.enabled) : current.enabled;

  let baseUrl = current.baseUrl;
  if (config.baseUrl !== undefined) {
    const trimmed = config.baseUrl.trim();
    if (!trimmed) {
      baseUrl = DEFAULT_COMFYUI_BASE_URL;
    } else {
      const normalized = normalizeStoredComfyBaseUrl(trimmed);
      if (!normalized) {
        throw new Error(`Invalid ComfyUI server URL: ${trimmed}`);
      }
      baseUrl = normalized;
    }
  }

  const enabledByUser =
    config.enabledByUser !== undefined
      ? Boolean(config.enabledByUser)
      : options.byUser && config.enabled !== undefined
        ? true
        : current.enabledByUser;

  const enabledUpdatedAt =
    config.enabledUpdatedAt !== undefined
      ? readOptionalTimestampMs(config.enabledUpdatedAt)
      : options.byUser && config.enabled !== undefined
        ? now
        : current.enabledUpdatedAt;

  const baseUrlChanged =
    config.baseUrl !== undefined && baseUrl !== current.baseUrl;
  const endpointUpdatedAt =
    config.endpointUpdatedAt !== undefined
      ? readOptionalTimestampMs(config.endpointUpdatedAt)
      : baseUrlChanged && options.touchEndpointUpdatedAt !== false
        ? now
        : current.endpointUpdatedAt;

  const appliedAutoEnableAt =
    config.appliedAutoEnableAt !== undefined
      ? readOptionalTimestampMs(config.appliedAutoEnableAt)
      : current.appliedAutoEnableAt;

  const next: ComfyServerConfigState = {
    enabled,
    baseUrl,
    ...(enabledByUser !== undefined ? { enabledByUser } : {}),
    ...(enabledUpdatedAt !== undefined ? { enabledUpdatedAt } : {}),
    ...(endpointUpdatedAt !== undefined ? { endpointUpdatedAt } : {}),
    ...(appliedAutoEnableAt !== undefined ? { appliedAutoEnableAt } : {}),
  };
  local().setItem(COMFYUI_CONFIG_KEY, JSON.stringify(next));
  return next;
}

export function getComfyUiConfig(): ComfyServerConfig {
  const state = getComfyUiConfigState();
  return {
    enabled: state.enabled,
    baseUrl: state.baseUrl,
  };
}

export function saveComfyUiConfig(
  config: Partial<ComfyServerConfig>,
): ComfyServerConfig {
  const saved = saveComfyUiConfigState(config);
  return {
    enabled: saved.enabled,
    baseUrl: saved.baseUrl,
  };
}

export async function getComfyUiToken(): Promise<string> {
  return (await getApiKey("comfyui")) ?? "";
}

export async function saveComfyUiToken(token: string): Promise<void> {
  await saveApiKey("comfyui", token);
}

const RUNNINGHUB_SITE_KEY = "runninghub_site";

export function getRunningHubSite(): "cn" | "intl" {
  const saved = local().getItem(RUNNINGHUB_SITE_KEY);
  return saved === "intl" ? "intl" : "cn";
}

export function setRunningHubSite(site: "cn" | "intl" | string): "cn" | "intl" {
  const normalized: "cn" | "intl" = site === "intl" ? "intl" : "cn";
  local().setItem(RUNNINGHUB_SITE_KEY, normalized);
  return normalized;
}

export async function getRunningHubApiKey(
  site?: "cn" | "intl",
): Promise<string> {
  const target = site ?? getRunningHubSite();
  const providerKey = target === "intl" ? "runninghub-intl" : "runninghub";
  return (await getApiKey(providerKey)) ?? "";
}

export async function saveRunningHubApiKey(
  site: "cn" | "intl",
  key: string,
): Promise<void> {
  const providerKey = site === "intl" ? "runninghub-intl" : "runninghub";
  await saveApiKey(providerKey, key);
}

const SHOW_PRICE_ESTIMATE_KEY = "show_price_estimate";

export function getShowPriceEstimate(): boolean {
  const saved = local().getItem(SHOW_PRICE_ESTIMATE_KEY);
  return saved === null ? true : saved === "true";
}

export function setShowPriceEstimate(enabled: boolean): void {
  local().setItem(SHOW_PRICE_ESTIMATE_KEY, enabled ? "true" : "false");
}

export type PromptPresetClickAction = "replace" | "insert";

const PROMPT_PRESET_CLICK_ACTION_KEY = "prompt_preset_click_action";

export function normalizePromptPresetClickAction(
  value: unknown,
): PromptPresetClickAction {
  return value === "insert" ? "insert" : "replace";
}

export function getPromptPresetClickAction(): PromptPresetClickAction {
  return normalizePromptPresetClickAction(
    local().getItem(PROMPT_PRESET_CLICK_ACTION_KEY),
  );
}

export function setPromptPresetClickAction(action: unknown): void {
  local().setItem(
    PROMPT_PRESET_CLICK_ACTION_KEY,
    normalizePromptPresetClickAction(action),
  );
}

const SHOW_COMFY_TELEMETRY_KEY = "show_comfy_telemetry";

export function getShowComfyTelemetry(): boolean {
  return local().getItem(SHOW_COMFY_TELEMETRY_KEY) === "true";
}

export function setShowComfyTelemetry(enabled: boolean): void {
  local().setItem(SHOW_COMFY_TELEMETRY_KEY, enabled ? "true" : "false");
}

const PROMPT_OPTIMIZATION_CONFIG_KEY = "prompt_optimization_config";

export const DEFAULT_PROMPT_OPTIMIZATION_CONFIG: PromptOptimizationConfig = {
  providerId: "none",
  modelId: "",
  baseUrl: "",
  includeVisualContext: true,
  reasoningEffort: "medium",
};

const VALID_PROMPT_OPT_PROVIDERS = new Set<string>(
  PROMPT_OPTIMIZATION_PROVIDER_IDS,
);

const VALID_PROMPT_OPT_REASONING_EFFORTS = new Set<string>(
  PROMPT_OPTIMIZATION_REASONING_EFFORTS,
);

function isPromptOptimizationProviderId(
  value: unknown,
): value is PromptOptimizationProviderId {
  return typeof value === "string" && VALID_PROMPT_OPT_PROVIDERS.has(value);
}

function isPromptOptimizationReasoningEffort(
  value: unknown,
): value is PromptOptimizationReasoningEffort {
  return (
    typeof value === "string" && VALID_PROMPT_OPT_REASONING_EFFORTS.has(value)
  );
}

export function normalizeLlmBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

function isStoredPromptOptimizationConfig(
  value: unknown,
): value is Partial<PromptOptimizationConfig> {
  if (!isRecord(value)) return false;
  if (
    value.providerId !== undefined &&
    !isPromptOptimizationProviderId(value.providerId)
  ) {
    return false;
  }
  if (value.modelId !== undefined && typeof value.modelId !== "string") {
    return false;
  }
  if (value.baseUrl !== undefined) {
    if (typeof value.baseUrl !== "string") return false;
    if (normalizeLlmBaseUrl(value.baseUrl) === null) return false;
  }
  if (
    value.includeVisualContext !== undefined &&
    typeof value.includeVisualContext !== "boolean"
  ) {
    return false;
  }
  if (
    value.reasoningEffort !== undefined &&
    !isPromptOptimizationReasoningEffort(value.reasoningEffort)
  ) {
    return false;
  }
  return true;
}

export function getPromptOptimizationConfig(): PromptOptimizationConfig {
  const stored = readValidatedJson(
    PROMPT_OPTIMIZATION_CONFIG_KEY,
    isStoredPromptOptimizationConfig,
    () => ({ ...DEFAULT_PROMPT_OPTIMIZATION_CONFIG }),
  );
  return {
    providerId: stored.providerId ?? DEFAULT_PROMPT_OPTIMIZATION_CONFIG.providerId,
    modelId: (stored.modelId ?? "").trim(),
    baseUrl: normalizeLlmBaseUrl(stored.baseUrl ?? "") ?? "",
    includeVisualContext:
      stored.includeVisualContext ??
      DEFAULT_PROMPT_OPTIMIZATION_CONFIG.includeVisualContext,
    reasoningEffort:
      stored.reasoningEffort ??
      DEFAULT_PROMPT_OPTIMIZATION_CONFIG.reasoningEffort,
  };
}

export function savePromptOptimizationConfig(
  patch: Partial<PromptOptimizationConfig>,
): PromptOptimizationConfig {
  const current = getPromptOptimizationConfig();
  const providerId =
    patch.providerId !== undefined &&
    isPromptOptimizationProviderId(patch.providerId)
      ? patch.providerId
      : current.providerId;
  const modelId =
    patch.modelId !== undefined ? patch.modelId.trim() : current.modelId;
  let baseUrl = current.baseUrl;
  if (patch.baseUrl !== undefined) {
    const normalized = normalizeLlmBaseUrl(patch.baseUrl);
    if (normalized === null) {
      throw new Error(`Invalid LLM Base URL: ${patch.baseUrl}`);
    }
    baseUrl = normalized;
  }
  const includeVisualContext =
    patch.includeVisualContext !== undefined
      ? Boolean(patch.includeVisualContext)
      : current.includeVisualContext;
  const reasoningEffort =
    patch.reasoningEffort !== undefined &&
    isPromptOptimizationReasoningEffort(patch.reasoningEffort)
      ? patch.reasoningEffort
      : current.reasoningEffort;
  const next: PromptOptimizationConfig = {
    providerId,
    modelId,
    baseUrl,
    includeVisualContext,
    reasoningEffort,
  };
  local().setItem(PROMPT_OPTIMIZATION_CONFIG_KEY, JSON.stringify(next));
  return next;
}

export const KEY_REUSABLE_LLM_PROVIDERS: ReadonlySet<ConcreteLlmProviderId> =
  new Set<ConcreteLlmProviderId>([
    "apimart",
    "kie",
    "volcengine",
    "bailian",
    "fal",
    "grsai",
    "modelscope",
  ]);

export async function saveLlmApiKey(
  providerId: string,
  key: string,
): Promise<void> {
  const pid = providerId.trim().toLowerCase();
  if (!pid) return;
  const k = key.trim();
  if (k.length > 0) {
    await setCredential(`llm_api_key_${pid}`, k);
  } else {
    await removeCredential(`llm_api_key_${pid}`);
  }
}

export async function getLlmApiKey(providerId: string): Promise<string | null> {
  const pid = providerId.trim().toLowerCase();
  if (!pid) return null;
  return getCredential(`llm_api_key_${pid}`);
}

export async function getEffectiveLlmApiKey(
  providerId: ConcreteLlmProviderId,
): Promise<{ apiKey: string | null; source: "dedicated" | "reused" | "none" }> {
  if (KEY_REUSABLE_LLM_PROVIDERS.has(providerId)) {
    const shared = (await getApiKey(providerId))?.trim();
    if (shared) {
      return { apiKey: shared, source: "reused" };
    }
    const legacyDedicated = (await getLlmApiKey(providerId))?.trim();
    if (legacyDedicated) {
      return { apiKey: legacyDedicated, source: "dedicated" };
    }
    return { apiKey: null, source: "none" };
  }
  const dedicated = (await getLlmApiKey(providerId))?.trim();
  if (dedicated) {
    return { apiKey: dedicated, source: "dedicated" };
  }
  return { apiKey: null, source: "none" };
}

/**
 * Read a provider's unified API key (dual image+LLM providers share the single
 * main key slot while transparently migrating any legacy dedicated LLM key).
 */
export async function getUnifiedProviderApiKey(
  providerId: string,
): Promise<string> {
  const pid = providerId.trim().toLowerCase();
  if (!pid) return "";
  if (pid === "runninghub") {
    return (await getRunningHubApiKey()).trim();
  }
  if (KEY_REUSABLE_LLM_PROVIDERS.has(pid as ConcreteLlmProviderId)) {
    const main = (await getApiKey(pid))?.trim();
    if (main) return main;
    return (await getLlmApiKey(pid))?.trim() ?? "";
  }
  if (getProviderConfig(pid)) {
    return (await getApiKey(pid))?.trim() ?? "";
  }
  return (await getLlmApiKey(pid))?.trim() ?? "";
}

/**
 * Persist a provider's unified API key into secureStorage. For dual providers
 * (volcengine / bailian), writes to the shared key slot and clears any legacy
 * duplicate LLM key so one key governs both image and prompt-polish calls.
 */
export async function saveUnifiedProviderApiKey(
  providerId: string,
  key: string,
): Promise<void> {
  const pid = providerId.trim().toLowerCase();
  if (!pid) return;
  if (pid === "runninghub") {
    await saveRunningHubApiKey(getRunningHubSite(), key);
    return;
  }
  if (KEY_REUSABLE_LLM_PROVIDERS.has(pid as ConcreteLlmProviderId)) {
    await saveApiKey(pid, key);
    await saveLlmApiKey(pid, "");
    return;
  }
  if (getProviderConfig(pid)) {
    await saveApiKey(pid, key);
    return;
  }
  await saveLlmApiKey(pid, key);
}

export function isLlmProviderEnabled(providerId: ConcreteLlmProviderId): boolean {
  if (KEY_REUSABLE_LLM_PROVIDERS.has(providerId)) {
    return isProviderEnabled(providerId);
  }
  const saved = local().getItem(`llm_provider_enabled_${providerId}`);
  return saved === null ? true : saved === "true";
}

export function setLlmProviderEnabled(
  providerId: ConcreteLlmProviderId,
  enabled: boolean,
): void {
  if (KEY_REUSABLE_LLM_PROVIDERS.has(providerId)) {
    setProviderEnabled(providerId, enabled);
    return;
  }
  local().setItem(`llm_provider_enabled_${providerId}`, String(enabled));
}

const LLM_PROVIDER_BASE_URLS_KEY = "llm_provider_base_urls";

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((item) => typeof item === "string")
  );
}

export function getLlmProviderBaseUrl(
  providerId: ConcreteLlmProviderId,
): string {
  const map = readValidatedJson<Record<string, string>>(
    LLM_PROVIDER_BASE_URLS_KEY,
    isStringRecord,
    () => ({}),
  );
  const direct = map[providerId];
  if (typeof direct === "string") {
    return normalizeLlmBaseUrl(direct) ?? "";
  }
  const legacyCfg = getPromptOptimizationConfig();
  if (legacyCfg.providerId === providerId && legacyCfg.baseUrl) {
    return legacyCfg.baseUrl;
  }
  return "";
}

export function setLlmProviderBaseUrl(
  providerId: ConcreteLlmProviderId,
  rawBaseUrl: string,
): string {
  const normalized = normalizeLlmBaseUrl(rawBaseUrl);
  if (normalized === null) {
    throw new Error(`Invalid LLM Base URL: ${rawBaseUrl}`);
  }
  const map = readValidatedJson<Record<string, string>>(
    LLM_PROVIDER_BASE_URLS_KEY,
    isStringRecord,
    () => ({}),
  );
  if (normalized) {
    map[providerId] = normalized;
  } else {
    delete map[providerId];
  }
  local().setItem(LLM_PROVIDER_BASE_URLS_KEY, JSON.stringify(map));

  const cfg = getPromptOptimizationConfig();
  if (cfg.providerId === providerId) {
    savePromptOptimizationConfig({ baseUrl: normalized });
  }
  return normalized;
}

const LLM_DISABLED_MODELS_KEY = "llm_disabled_models";

export function llmModelStorageKey(
  providerId: ConcreteLlmProviderId,
  modelId: string,
): string {
  return `${providerId}::${modelId.trim()}`;
}

export function getDisabledLlmModels(): string[] {
  return readValidatedJson(LLM_DISABLED_MODELS_KEY, isStringArray, () => []);
}

export function isLlmModelEnabled(
  providerId: ConcreteLlmProviderId,
  modelId: string,
): boolean {
  const key = llmModelStorageKey(providerId, modelId);
  return !getDisabledLlmModels().includes(key);
}

export function setLlmModelEnabled(
  providerId: ConcreteLlmProviderId,
  modelId: string,
  enabled: boolean,
): void {
  const key = llmModelStorageKey(providerId, modelId);
  const current = new Set(getDisabledLlmModels());
  if (enabled) {
    current.delete(key);
  } else {
    current.add(key);
  }
  local().setItem(LLM_DISABLED_MODELS_KEY, JSON.stringify([...current]));
}

export interface StoredCustomLlmModel {
  id: string;
  label: string;
  supportsVision?: boolean;
}

const LLM_CUSTOM_MODELS_KEY = "llm_custom_models";

function isStoredCustomLlmModelsMap(
  value: unknown,
): value is Record<string, StoredCustomLlmModel[]> {
  if (!isRecord(value)) return false;
  return Object.values(value).every(
    (entry) =>
      Array.isArray(entry) &&
      entry.every(
        (item) =>
          isRecord(item) &&
          typeof item.id === "string" &&
          item.id.trim().length > 0 &&
          typeof item.label === "string",
      ),
  );
}

export function getCustomLlmModels(
  providerId: ConcreteLlmProviderId,
): StoredCustomLlmModel[] {
  const map = readValidatedJson<Record<string, StoredCustomLlmModel[]>>(
    LLM_CUSTOM_MODELS_KEY,
    isStoredCustomLlmModelsMap,
    () => ({}),
  );
  const list = map[providerId] ?? [];
  // Migrate any legacy single custom modelId into the provider's model list.
  const legacyCfg = getPromptOptimizationConfig();
  if (
    providerId === "custom" &&
    legacyCfg.providerId === "custom" &&
    legacyCfg.modelId &&
    !list.some((item) => item.id === legacyCfg.modelId)
  ) {
    return [
      { id: legacyCfg.modelId, label: legacyCfg.modelId, supportsVision: true },
      ...list,
    ];
  }
  return list;
}

export function addCustomLlmModels(
  providerId: ConcreteLlmProviderId,
  additions: readonly StoredCustomLlmModel[],
): StoredCustomLlmModel[] {
  const map = readValidatedJson<Record<string, StoredCustomLlmModel[]>>(
    LLM_CUSTOM_MODELS_KEY,
    isStoredCustomLlmModelsMap,
    () => ({}),
  );
  const existing = [...(map[providerId] ?? [])];
  const seen = new Set(existing.map((item) => item.id.toLowerCase()));
  for (const item of additions) {
    const id = item.id.trim();
    if (!id || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    existing.push({
      id,
      label: item.label.trim() || id,
      ...(item.supportsVision !== undefined
        ? { supportsVision: item.supportsVision }
        : {}),
    });
  }
  map[providerId] = existing;
  local().setItem(LLM_CUSTOM_MODELS_KEY, JSON.stringify(map));
  return existing;
}

export function removeCustomLlmModel(
  providerId: ConcreteLlmProviderId,
  modelId: string,
): StoredCustomLlmModel[] {
  const map = readValidatedJson<Record<string, StoredCustomLlmModel[]>>(
    LLM_CUSTOM_MODELS_KEY,
    isStoredCustomLlmModelsMap,
    () => ({}),
  );
  const target = modelId.trim().toLowerCase();
  const next = (map[providerId] ?? []).filter(
    (item) => item.id.toLowerCase() !== target,
  );
  map[providerId] = next;
  local().setItem(LLM_CUSTOM_MODELS_KEY, JSON.stringify(map));
  setLlmModelEnabled(providerId, modelId, true);
  return next;
}

const UPDATE_IGNORED_VERSION_KEY = "henji_update_ignored_version";
const UPDATE_LAST_CHECK_AT_KEY = "henji_update_last_check_at";
const ONBOARDING_DISMISSED_KEY = "henji_onboarding_dismissed_v1";

export function isOnboardingDismissed(): boolean {
  try {
    return local().getItem(ONBOARDING_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function setOnboardingDismissed(dismissed: boolean): void {
  try {
    if (dismissed) {
      local().setItem(ONBOARDING_DISMISSED_KEY, "1");
    } else {
      local().removeItem(ONBOARDING_DISMISSED_KEY);
    }
  } catch {
    // Best-effort persistence for onboarding banner preference.
  }
}

export function getIgnoredUpdateVersion(): string | null {
  try {
    const raw = local().getItem(UPDATE_IGNORED_VERSION_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function setIgnoredUpdateVersion(version: string | null): void {
  try {
    if (!version || !version.trim()) {
      local().removeItem(UPDATE_IGNORED_VERSION_KEY);
    } else {
      local().setItem(UPDATE_IGNORED_VERSION_KEY, version.trim());
    }
  } catch {
    // Best-effort persistence for optional updater preferences.
  }
}

export function getLastUpdateCheckAt(): number {
  try {
    const raw = local().getItem(UPDATE_LAST_CHECK_AT_KEY);
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : 0;
  } catch {
    return 0;
  }
}

export function setLastUpdateCheckAt(timestampMs: number): void {
  try {
    local().setItem(UPDATE_LAST_CHECK_AT_KEY, String(Math.floor(timestampMs)));
  } catch {
    // Best-effort persistence for optional updater preferences.
  }
}
