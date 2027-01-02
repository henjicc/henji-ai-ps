import { uxp } from "../../globals";
import { PROMPT_OPTIMIZATION_PROVIDER_IDS } from "../../core/prompt-optimization";
import { sanitizeLogValue } from "../ai-sdk/logger";
import { readSharedInstallerFileText } from "../comfyui/shared-sync";
import {
  clearSyncedComfyUiWorkflows,
  type ClearSyncedWorkflowsResult,
} from "../comfyui/workflow-repository";
import {
  clearMacOsCredentialStore,
  clearSecureStoreCache,
  isMacOsHost,
  type CredentialStoreDeps,
} from "./credential-store";
import { getProviders, KEY_REUSABLE_LLM_PROVIDERS } from "./index";

export const PLUGIN_RESET_FILE_NAME = "plugin-reset.json";
export const PLUGIN_RESET_SCHEMA_VERSION = 1 as const;
export const PLUGIN_LAST_RESET_AT_KEY = "henji_last_reset_at";

export const TASK_HISTORY_DATA_FOLDER_NAMES = [
  "task-history-v3",
  "task-history-v2",
  "task-history-v1",
] as const;

/**
 * Exhaustive static `uxp.storage.localStorage` keys (current + legacy) owned
 * by the plugin. Used as fallback when `localStorage.clear()` / `key(i)` is
 * unavailable in a UXP host build or minimal test stub.
 *
 * Intentionally excludes `PLUGIN_LAST_RESET_AT_KEY` (`henji_last_reset_at`).
 */
export const KNOWN_LOCAL_STORAGE_STATIC_KEYS = [
  "ratio_presets",
  "adjust_ratio",
  "ui_language",
  "layer_color",
  "hidden_models",
  "hidden_models_preset_version",
  "shown_extension_models",
  "default_model",
  "default_edit_model",
  "default_gen_model",
  "create_mask_mode",
  "edit_mask_mode",
  "auto_alignment_enabled",
  "color_correction_enabled",
  "task_history_cache_limit_mb",
  "task_history_persistence_enabled",
  "task_history_retention_hours",
  "erase_model_id",
  "comfyui_config",
  "runninghub_site",
  "show_price_estimate",
  "prompt_preset_click_action",
  "show_comfy_telemetry",
  "prompt_optimization_config",
  "llm_provider_base_urls",
  "llm_disabled_models",
  "llm_custom_models",
  "henji_update_ignored_version",
  "henji_update_last_check_at",
  "henji_onboarding_dismissed_v1",
] as const;

export const KNOWN_TOOL_PARAM_IDS = [
  "image-upscale",
  "image-erase",
  "auto-mask-lab",
  "layer-decomposition",
  "quick-save",
  "registration-lab",
] as const;

export interface PluginResetScopes {
  settingsAndCache: boolean;
  apiKeys: boolean;
}

export interface PluginResetCommand {
  schemaVersion: typeof PLUGIN_RESET_SCHEMA_VERSION;
  requestedAt: number;
  scopes: PluginResetScopes;
}

export interface LocalStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear?: () => void;
  length?: number;
  key?: (index: number) => string | null;
}

export interface SecureStorageLike {
  getItem?(key: string): Promise<Uint8Array | null>;
  setItem?(key: string, value: Uint8Array): Promise<void>;
  removeItem?(key: string): Promise<void>;
  clear?: () => Promise<void> | void;
}

export interface RuntimeResetEntry {
  name: string;
  isFile?: boolean;
  isFolder?: boolean;
  delete?: () => Promise<unknown> | unknown;
  getEntries?: () => Promise<RuntimeResetEntry[]>;
  getEntry?: (name: string) => Promise<RuntimeResetEntry>;
}

export interface ApplyPluginResetOptions {
  platform?: string;
  readResetFileText?: () => Promise<string | null>;
  localStorage?: LocalStorageLike;
  secureStorage?: SecureStorageLike;
  /** Clears history held by the task store; leftover folders are swept regardless. */
  clearTaskHistory?: () => Promise<void>;
  getDataFolder?: () => Promise<RuntimeResetEntry | null>;
  clearSyncedWorkflows?: () => Promise<ClearSyncedWorkflowsResult>;
}

export interface ApplyPluginResetResult {
  applied: boolean;
  reason:
    | "applied"
    | "no_file"
    | "invalid_json"
    | "already_applied"
    | "no_scopes"
    | "failed";
  requestedAt?: number;
  clearedSettingsAndCache: boolean;
  clearedApiKeys: boolean;
  watermarkUpdated: boolean;
  warnings: string[];
}

const NOT_FOUND_ERROR_RE =
  /not found|couldn['’]?t (?:be )?found|could not (?:be )?found|couldn['’]?t find|could not find|cannot find|unable to find|missing entry|no such file|does not exist|doesn['’]?t exist|no entry|errsecitemnotfound|-25300|找不到/i;

let inFlightDefaultReset: Promise<ApplyPluginResetResult> | null = null;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFoundError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "string") {
    return NOT_FOUND_ERROR_RE.test(error);
  }
  if (typeof error !== "object") return false;
  const code = "code" in error ? String(error.code) : "";
  const name = "name" in error ? String(error.name) : "";
  const message = error instanceof Error ? error.message : String(error);
  return (
    code === "ENOENT" ||
    code === "-25300" ||
    name === "NotFoundError" ||
    NOT_FOUND_ERROR_RE.test(message)
  );
}

function getRuntimeLocalStorage(): LocalStorageLike | undefined {
  try {
    return (
      uxp?.storage as unknown as { localStorage?: LocalStorageLike } | undefined
    )?.localStorage;
  } catch {
    return undefined;
  }
}

function getRuntimeSecureStorage(): SecureStorageLike | undefined {
  try {
    return (
      uxp?.storage as unknown as
        | { secureStorage?: SecureStorageLike }
        | undefined
    )?.secureStorage;
  } catch {
    return undefined;
  }
}

async function getRuntimeDataFolder(): Promise<RuntimeResetEntry | null> {
  try {
    const fs = uxp?.storage?.localFileSystem as unknown as
      | { getDataFolder?: () => Promise<RuntimeResetEntry> }
      | undefined;
    if (typeof fs?.getDataFolder !== "function") return null;
    return (await fs.getDataFolder()) ?? null;
  } catch {
    return null;
  }
}

function getConcreteLlmProviderIds(): string[] {
  return PROMPT_OPTIMIZATION_PROVIDER_IDS.filter(
    (id) => id !== "none" && id !== "auto",
  );
}

/**
 * Enumerates all known static + dynamic `localStorage` keys owned by the plugin
 * (excluding the idempotency watermark `henji_last_reset_at`).
 */
export function collectKnownLocalStorageKeys(): string[] {
  const keys = new Set<string>(KNOWN_LOCAL_STORAGE_STATIC_KEYS);

  for (const provider of getProviders()) {
    keys.add(`provider_enabled_${provider.id.toLowerCase()}`);
  }
  keys.add("provider_enabled_comfyui");

  for (const llmProviderId of getConcreteLlmProviderIds()) {
    keys.add(`llm_provider_enabled_${llmProviderId}`);
  }

  for (const toolId of KNOWN_TOOL_PARAM_IDS) {
    keys.add(`tool_params_${toolId}`);
  }

  keys.delete(PLUGIN_LAST_RESET_AT_KEY);
  return Array.from(keys);
}

/**
 * Enumerates all known `uxp.storage.secureStorage` credential keys (`api_key_*`
 * including cloud providers + `comfyui`, and `llm_api_key_*` for all LLM providers).
 */
export function collectKnownSecureStorageKeys(): string[] {
  const apiKeyProviders = new Set<string>(["comfyui", "runninghub-intl"]);
  for (const provider of getProviders()) {
    apiKeyProviders.add(provider.id.toLowerCase());
  }
  for (const reusable of KEY_REUSABLE_LLM_PROVIDERS) {
    apiKeyProviders.add(reusable.toLowerCase());
  }

  const llmKeyProviders = new Set<string>(getConcreteLlmProviderIds());
  for (const provider of getProviders()) {
    llmKeyProviders.add(provider.id.toLowerCase());
  }
  for (const reusable of KEY_REUSABLE_LLM_PROVIDERS) {
    llmKeyProviders.add(reusable.toLowerCase());
  }

  const keys: string[] = [];
  for (const pid of apiKeyProviders) {
    keys.push(`api_key_${pid}`);
  }
  for (const pid of llmKeyProviders) {
    keys.push(`llm_api_key_${pid}`);
  }
  return keys;
}

/**
 * Strictly parses and validates `plugin-reset.json`.
 * Returns `null` for malformed JSON, unsupported schemaVersion, invalid
 * timestamps, or missing boolean scope flags.
 */
export function parsePluginResetJson(raw: string): PluginResetCommand | null {
  const cleaned = raw.replace(/^\uFEFF/, "").trim();
  if (!cleaned) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) return null;
  if (parsed.schemaVersion !== PLUGIN_RESET_SCHEMA_VERSION) return null;

  const requestedAt = parsed.requestedAt;
  if (
    typeof requestedAt !== "number" ||
    !Number.isSafeInteger(requestedAt) ||
    requestedAt <= 0
  ) {
    return null;
  }

  const scopes = parsed.scopes;
  if (
    !isPlainObject(scopes) ||
    typeof scopes.settingsAndCache !== "boolean" ||
    typeof scopes.apiKeys !== "boolean"
  ) {
    return null;
  }

  return {
    schemaVersion: PLUGIN_RESET_SCHEMA_VERSION,
    requestedAt,
    scopes: {
      settingsAndCache: scopes.settingsAndCache,
      apiKeys: scopes.apiKeys,
    },
  };
}

function readLastResetAt(local: LocalStorageLike | undefined): number {
  if (!local || typeof local.getItem !== "function") return 0;
  try {
    const raw = local.getItem(PLUGIN_LAST_RESET_AT_KEY);
    if (raw === null || raw === "") return 0;
    const num = Number(raw);
    return Number.isSafeInteger(num) && num > 0 ? num : 0;
  } catch {
    return 0;
  }
}

function writeLastResetAt(
  local: LocalStorageLike | undefined,
  requestedAt: number,
  warnings: string[],
): boolean {
  if (!local || typeof local.setItem !== "function") {
    warnings.push("localStorage.setItem unavailable for watermark");
    return false;
  }
  try {
    local.setItem(PLUGIN_LAST_RESET_AT_KEY, String(requestedAt));
    return true;
  } catch (error) {
    warnings.push("watermark write failed");
    console.warn(
      "[PluginReset] failed to write last reset watermark:",
      sanitizeLogValue(error),
    );
    return false;
  }
}

function clearLocalStorageSettings(
  local: LocalStorageLike | undefined,
  immediateWatermark: number,
  warnings: string[],
): boolean {
  if (!local) {
    warnings.push("localStorage unavailable");
    return false;
  }

  if (typeof local.clear === "function") {
    try {
      local.clear();
      if (immediateWatermark > 0 && typeof local.setItem === "function") {
        try {
          local.setItem(PLUGIN_LAST_RESET_AT_KEY, String(immediateWatermark));
        } catch {
          // Final watermark persistence will retry after all scopes complete.
        }
      }
      return true;
    } catch (error) {
      warnings.push("localStorage.clear threw; falling back to removeItem");
      console.warn(
        "[PluginReset] localStorage.clear failed, falling back to key removal:",
        sanitizeLogValue(error),
      );
    }
  }

  if (typeof local.removeItem !== "function") {
    warnings.push("localStorage.removeItem unavailable");
    return false;
  }

  const keysToDelete = new Set<string>(collectKnownLocalStorageKeys());
  if (typeof local.length === "number" && typeof local.key === "function") {
    try {
      const total = local.length;
      for (let i = 0; i < total; i++) {
        const key = local.key(i);
        if (
          typeof key === "string" &&
          key.length > 0 &&
          key !== PLUGIN_LAST_RESET_AT_KEY
        ) {
          keysToDelete.add(key);
        }
      }
    } catch (error) {
      warnings.push("localStorage key enumeration failed");
      console.warn(
        "[PluginReset] failed to enumerate localStorage keys:",
        sanitizeLogValue(error),
      );
    }
  }

  keysToDelete.delete(PLUGIN_LAST_RESET_AT_KEY);

  let succeeded = 0;
  let failed = 0;
  for (const key of keysToDelete) {
    try {
      local.removeItem(key);
      succeeded += 1;
    } catch (error) {
      failed += 1;
      console.warn(
        `[PluginReset] failed to remove localStorage key "${key}":`,
        sanitizeLogValue(error),
      );
    }
  }

  if (failed > 0) {
    warnings.push(`localStorage removeItem failed for ${failed} key(s)`);
  }
  return keysToDelete.size === 0 || succeeded > 0;
}

async function findChildEntry(
  folder: RuntimeResetEntry,
  name: string,
): Promise<RuntimeResetEntry | null> {
  if (typeof folder.getEntries === "function") {
    const entries = await folder.getEntries();
    return entries.find((entry) => entry.name === name) ?? null;
  }
  if (typeof folder.getEntry === "function") {
    try {
      return await folder.getEntry(name);
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
  }
  return null;
}

async function deleteEntryRecursively(entry: RuntimeResetEntry): Promise<void> {
  if (entry.isFolder && typeof entry.getEntries === "function") {
    const children = await entry.getEntries();
    for (const child of children) {
      await deleteEntryRecursively(child);
    }
  }
  if (typeof entry.delete === "function") {
    await entry.delete();
  }
}

async function sweepTaskHistoryFoldersFromPluginData(
  getDataFolder: () => Promise<RuntimeResetEntry | null>,
  warnings: string[],
): Promise<void> {
  let dataFolder: RuntimeResetEntry | null = null;
  try {
    dataFolder = await getDataFolder();
  } catch (error) {
    warnings.push("getDataFolder failed during task-history sweep");
    console.warn(
      "[PluginReset] failed to access PluginData folder:",
      sanitizeLogValue(error),
    );
    return;
  }
  if (!dataFolder) return;

  for (const folderName of TASK_HISTORY_DATA_FOLDER_NAMES) {
    try {
      const entry = await findChildEntry(dataFolder, folderName);
      if (!entry) continue;
      await deleteEntryRecursively(entry);
    } catch (error) {
      if (isNotFoundError(error)) continue;
      warnings.push(`failed to delete ${folderName}`);
      console.warn(
        `[PluginReset] failed to remove ${folderName}:`,
        sanitizeLogValue(error),
      );
    }
  }
}

async function clearSecureStorageApiKeys(
  secure: SecureStorageLike | undefined,
  warnings: string[],
): Promise<boolean> {
  if (!secure) {
    warnings.push("secureStorage unavailable");
    return false;
  }

  const keys = collectKnownSecureStorageKeys();
  const hasRemoveItem = typeof secure.removeItem === "function";
  const hasClear = typeof secure.clear === "function";
  if (!hasRemoveItem && !hasClear) {
    warnings.push("secureStorage has neither removeItem nor clear");
    return false;
  }

  let nonNotFoundFailures = 0;
  if (hasRemoveItem) {
    for (const key of keys) {
      try {
        await secure.removeItem!(key);
      } catch (error) {
        if (!isNotFoundError(error)) {
          nonNotFoundFailures += 1;
          console.warn(
            `[PluginReset] failed to remove secureStorage key "${key}":`,
            sanitizeLogValue(error),
          );
        }
      }
    }
  }

  let clearSucceeded = false;
  if (hasClear) {
    try {
      await secure.clear!();
      clearSucceeded = true;
    } catch (error) {
      warnings.push("secureStorage.clear failed");
      console.warn(
        "[PluginReset] secureStorage.clear failed:",
        sanitizeLogValue(error),
      );
    }
  }

  if (nonNotFoundFailures > 0) {
    warnings.push(
      `secureStorage.removeItem failed for ${nonNotFoundFailures} key(s)`,
    );
  }

  if (clearSucceeded) return true;
  if (hasRemoveItem && (keys.length === 0 || nonNotFoundFailures < keys.length)) {
    return true;
  }
  return false;
}

async function runPendingPluginReset(
  options: ApplyPluginResetOptions,
): Promise<ApplyPluginResetResult> {
  const warnings: string[] = [];

  let rawText: string | null = null;
  try {
    const reader =
      options.readResetFileText ??
      (() => readSharedInstallerFileText(PLUGIN_RESET_FILE_NAME));
    rawText = await reader();
  } catch (error) {
    console.warn(
      "[PluginReset] failed to read plugin-reset.json:",
      sanitizeLogValue(error),
    );
    return {
      applied: false,
      reason: "no_file",
      clearedSettingsAndCache: false,
      clearedApiKeys: false,
      watermarkUpdated: false,
      warnings: ["failed to read plugin-reset.json"],
    };
  }

  if (!rawText || !rawText.trim()) {
    return {
      applied: false,
      reason: "no_file",
      clearedSettingsAndCache: false,
      clearedApiKeys: false,
      watermarkUpdated: false,
      warnings,
    };
  }

  const cmd = parsePluginResetJson(rawText);
  if (!cmd) {
    console.warn(
      "[PluginReset] ignoring invalid or unsupported plugin-reset.json",
    );
    return {
      applied: false,
      reason: "invalid_json",
      clearedSettingsAndCache: false,
      clearedApiKeys: false,
      watermarkUpdated: false,
      warnings: ["invalid plugin-reset.json"],
    };
  }

  if (!cmd.scopes.settingsAndCache && !cmd.scopes.apiKeys) {
    return {
      applied: false,
      reason: "no_scopes",
      requestedAt: cmd.requestedAt,
      clearedSettingsAndCache: false,
      clearedApiKeys: false,
      watermarkUpdated: false,
      warnings,
    };
  }

  const local = options.localStorage ?? getRuntimeLocalStorage();
  const lastResetAt = readLastResetAt(local);

  if (cmd.requestedAt <= lastResetAt) {
    return {
      applied: false,
      reason: "already_applied",
      requestedAt: cmd.requestedAt,
      clearedSettingsAndCache: false,
      clearedApiKeys: false,
      watermarkUpdated: false,
      warnings,
    };
  }

  let localCoreOk = true;
  if (cmd.scopes.settingsAndCache) {
    // When apiKeys is not requested, write the new watermark right after clear()
    // so an interrupted startup never loses progress; otherwise preserve the old
    // watermark until apiKeys cleanup also completes.
    const immediateWatermark = cmd.scopes.apiKeys
      ? lastResetAt
      : cmd.requestedAt;
    localCoreOk = clearLocalStorageSettings(local, immediateWatermark, warnings);

    if (options.clearTaskHistory) {
      try {
        await options.clearTaskHistory();
      } catch (error) {
        warnings.push("clearTaskHistory failed");
        console.warn(
          "[PluginReset] task history cleanup failed:",
          sanitizeLogValue(error),
        );
      }
    }
    await sweepTaskHistoryFoldersFromPluginData(
      options.getDataFolder ?? getRuntimeDataFolder,
      warnings,
    );

    try {
      const clearWorkflows =
        options.clearSyncedWorkflows ?? (() => clearSyncedComfyUiWorkflows());
      await clearWorkflows();
    } catch (error) {
      warnings.push("clearSyncedComfyUiWorkflows failed");
      console.warn(
        "[PluginReset] failed to clear synced ComfyUI workflows:",
        sanitizeLogValue(error),
      );
    }
  }

  let apiKeysCoreOk = true;
  if (cmd.scopes.apiKeys) {
    if (isMacOsHost(options.platform) && !options.secureStorage) {
      try {
        apiKeysCoreOk = await clearMacOsCredentialStore({
          getDataFolder: options.getDataFolder
            ? (options.getDataFolder as unknown as CredentialStoreDeps["getDataFolder"])
            : undefined,
        });
        if (!apiKeysCoreOk) {
          warnings.push("macOS local credential store unavailable");
        }
      } catch (error) {
        apiKeysCoreOk = false;
        warnings.push("clearMacOsCredentialStore failed");
        console.warn(
          "[PluginReset] failed to clear macOS local credential store:",
          sanitizeLogValue(error),
        );
      }
    } else {
      const secure = options.secureStorage ?? getRuntimeSecureStorage();
      apiKeysCoreOk = await clearSecureStorageApiKeys(secure, warnings);
      if (!options.secureStorage) {
        clearSecureStoreCache();
      }
    }
  }

  const coreOk = localCoreOk && apiKeysCoreOk;
  if (!coreOk) {
    console.warn("[PluginReset] core reset step failed; watermark not advanced", {
      requestedAt: cmd.requestedAt,
      localCoreOk,
      apiKeysCoreOk,
    });
    return {
      applied: false,
      reason: "failed",
      requestedAt: cmd.requestedAt,
      clearedSettingsAndCache: cmd.scopes.settingsAndCache && localCoreOk,
      clearedApiKeys: cmd.scopes.apiKeys && apiKeysCoreOk,
      watermarkUpdated: false,
      warnings,
    };
  }

  const watermarkUpdated = writeLastResetAt(local, cmd.requestedAt, warnings);
  console.log("[PluginReset] applied pending reset", {
    requestedAt: cmd.requestedAt,
    settingsAndCache: cmd.scopes.settingsAndCache,
    apiKeys: cmd.scopes.apiKeys,
    watermarkUpdated,
  });

  return {
    applied: true,
    reason: "applied",
    requestedAt: cmd.requestedAt,
    clearedSettingsAndCache: cmd.scopes.settingsAndCache,
    clearedApiKeys: cmd.scopes.apiKeys,
    watermarkUpdated,
    warnings,
  };
}

/**
 * Startup self-cleanup hook consuming `<UserConfigDir>/HenjiAI-PS-Installer/plugin-reset.json`.
 *
 * Idempotent per Photoshop UXP instance via `uxp.storage.localStorage["henji_last_reset_at"]`
 * and never deletes `plugin-reset.json` so multiple PS versions/portable builds on the same
 * machine each consume a reset command exactly once. Never throws.
 */
export async function applyPendingPluginResetIfNeeded(
  options?: ApplyPluginResetOptions,
): Promise<ApplyPluginResetResult> {
  // The task-store callback is part of normal startup, not a test override, so
  // concurrent panel re-mounts must still share one in-flight reset.
  const hasOverrides = Object.keys(options ?? {}).some(
    (key) => key !== "clearTaskHistory",
  );
  if (!hasOverrides && inFlightDefaultReset) {
    return inFlightDefaultReset;
  }

  const run = runPendingPluginReset(options ?? {}).catch(
    (error): ApplyPluginResetResult => {
      console.warn(
        "[PluginReset] unexpected error during startup reset:",
        sanitizeLogValue(error),
      );
      return {
        applied: false,
        reason: "failed",
        clearedSettingsAndCache: false,
        clearedApiKeys: false,
        watermarkUpdated: false,
        warnings: ["unexpected error"],
      };
    },
  );

  if (!hasOverrides) {
    inFlightDefaultReset = run;
  }
  try {
    return await run;
  } finally {
    if (inFlightDefaultReset === run) {
      inFlightDefaultReset = null;
    }
  }
}
