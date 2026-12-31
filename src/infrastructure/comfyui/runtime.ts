import { unzlibSync } from "fflate";
import { uxp } from "../../globals";
import { ModelManager } from "../../core/models/model-manager";
import type { CancelCheck, Model } from "../../core/types";
import {
  comfyModelOverrideKey,
  type ComfyCapabilities,
  type ComfyOutputArtifact,
  type ComfyPreflightMissingModel,
  type ComfyPreflightResult,
  type ComfySystemTelemetry,
  type HenjiWorkflowPackage,
} from "../../core/types/comfyui";
import { t } from "../../i18n";
import { sanitizeLogValue } from "../ai-sdk/logger";
import { readImageBytes } from "../network/read-image";
import {
  getComfyUiConfig,
  getComfyUiToken,
  hasStoredComfyUiConfig,
} from "../storage";
import {
  probeLocalComfyAutoEnable,
  resetSharedComfySyncForTests,
  syncComfyConfigFromSharedFile,
  type SyncComfySharedResult,
} from "./shared-sync";
import {
  ComfyClientError,
  ComfyUiClient,
  normalizeComfyBaseUrl,
  type ComfyConnectionConfig,
} from "./client";
import {
  buildEffectivePackageForPreflight,
  ComfyUiGenerationBridge,
  enrichPreflightMissingNodes,
} from "./comfyui-bridge";
import {
  analyzeComfyApiPrompt,
  assessPsCompatibility,
  COMFY_LORA_STACK_CLASSES,
  extractObjectInfoFieldSpec,
  isComfyApiPrompt,
  isUiWorkflowJson,
  RGTHREE_LORA_CLASS,
  type PsCompatibilityResult,
} from "./graph-analyzer";
import { parseDataUrl } from "./png-encoder";
import {
  ComfyWorkflowRepository,
  isValidWorkflowPackage,
  type ComfyWorkflowRecord,
} from "./workflow-repository";
import {
  bumpComfyCatalogRevision,
  comfyWorkflowCache,
  findComfyWorkflowRecordByModelId,
  getComfyObjectInfoCache,
  getEnabledComfyWorkflowRecordsByCategory,
} from "./workflow-cache";
import {
  compileWorkflowToModel,
  isCreateTabComfyWorkflow,
} from "./workflow-to-model";

export interface ComfyGrayscaleImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export type ComfyEndpointKind = "loopback" | "lan" | "remote";

export interface ComfyCapabilitiesDiagnosticSnapshot {
  bridgeAvailable: boolean;
  protocolVersion: number;
  nodeVersion?: string;
  comfyuiVersion?: string;
  rawBlobTransfer: boolean;
  workflowSync: boolean;
  preflight: boolean;
  rawOutputTransfer: boolean;
  svgOutput?: boolean;
  jobsApi: boolean;
  jobCancel?: boolean;
  telemetry?: boolean;
}

export interface ComfyTelemetryDiagnosticSnapshot {
  enabled: boolean;
  endpointKind: ComfyEndpointKind;
  capabilities?: ComfyCapabilitiesDiagnosticSnapshot;
  telemetry?: ComfySystemTelemetry;
  capturedAt?: string;
  ageMs?: number;
}

interface RuntimePickerFile {
  name?: string;
  read(options?: { format?: symbol }): Promise<string | ArrayBuffer>;
}

interface RuntimePickerFileSystem {
  getFileForOpening(options?: {
    types?: string[];
    allowMultiple?: boolean;
  }): Promise<RuntimePickerFile | RuntimePickerFile[] | null>;
}

let defaultClient: ComfyUiClient | null = null;
let defaultRepository: ComfyWorkflowRepository | null = null;
let defaultBridge: ComfyUiGenerationBridge | null = null;

let cachedCapabilities: {
  baseUrl: string;
  at: number;
  caps: ComfyCapabilities;
} | null = null;
let cachedTelemetry: {
  baseUrl: string;
  at: number;
  data: ComfySystemTelemetry;
} | null = null;
let telemetryInFlight: {
  baseUrl: string;
  promise: Promise<ComfySystemTelemetry | null>;
} | null = null;
let lastAutoSyncAttemptAt = 0;
let autoSyncInFlight: {
  baseUrl: string;
  promise: Promise<{
    changed: boolean;
    records: ComfyWorkflowRecord[];
    syncedCount: number;
  }>;
} | null = null;

const DEFAULT_AUTO_SYNC_COOLDOWN_MS = 15_000;
const TELEMETRY_REUSE_TTL_MS = 3_000;
const TELEMETRY_POLL_COALESCE_TTL_MS = 1_500;
const CAPABILITIES_CACHE_TTL_MS = 5 * 60_000;

export function getDefaultComfyUiClient(): ComfyUiClient {
  if (!defaultClient) {
    defaultClient = new ComfyUiClient({
      logger: {
        info: (msg, ctx) => console.log(`[ComfyUI] ${msg}`, ctx ?? ""),
        warn: (msg, ctx) => console.warn(`[ComfyUI] ${msg}`, ctx ?? ""),
        error: (msg, ctx) => console.error(`[ComfyUI] ${msg}`, ctx ?? ""),
      },
    });
  }
  return defaultClient;
}

export function getDefaultComfyWorkflowRepository(): ComfyWorkflowRepository {
  if (!defaultRepository) {
    defaultRepository = new ComfyWorkflowRepository();
  }
  return defaultRepository;
}

export function getDefaultComfyUiGenerationBridge(): ComfyUiGenerationBridge {
  if (!defaultBridge) {
    defaultBridge = new ComfyUiGenerationBridge({
      client: getDefaultComfyUiClient(),
    });
  }
  return defaultBridge;
}

/** Test-only injection seam to replace singleton instances deterministically. */
export function configureComfyUiRuntimeForTests(overrides: {
  client?: ComfyUiClient | null;
  repository?: ComfyWorkflowRepository | null;
  bridge?: ComfyUiGenerationBridge | null;
  records?: ComfyWorkflowRecord[];
  objectInfo?: Record<string, unknown>;
  capabilities?: { baseUrl: string; caps: ComfyCapabilities } | null;
  telemetry?: { baseUrl: string; at: number; data: ComfySystemTelemetry } | null;
}): void {
  if ("client" in overrides) defaultClient = overrides.client ?? null;
  if ("repository" in overrides)
    defaultRepository = overrides.repository ?? null;
  if ("bridge" in overrides) defaultBridge = overrides.bridge ?? null;
  if ("records" in overrides)
    comfyWorkflowCache.records = [...(overrides.records ?? [])];
  if ("objectInfo" in overrides)
    comfyWorkflowCache.objectInfo = { ...(overrides.objectInfo ?? {}) };
  if ("capabilities" in overrides)
    cachedCapabilities = overrides.capabilities
      ? { ...overrides.capabilities, at: Date.now() }
      : null;
  if ("telemetry" in overrides) cachedTelemetry = overrides.telemetry ?? null;
}

export function invalidateComfyCapabilitiesCache(): void {
  cachedCapabilities = null;
  cachedTelemetry = null;
  telemetryInFlight = null;
}

export function resetComfyUiRuntimeForTests(): void {
  defaultClient = null;
  defaultRepository = null;
  defaultBridge = null;
  comfyWorkflowCache.objectInfo = {};
  comfyWorkflowCache.records = [];
  comfyWorkflowCache.catalogRevision = 0;
  cachedCapabilities = null;
  cachedTelemetry = null;
  telemetryInFlight = null;
  lastAutoSyncAttemptAt = 0;
  autoSyncInFlight = null;
  resetSharedComfySyncForTests();
  ModelManager.clearDynamicModels("comfyui");
}

export async function getComfyConnectionConfig(): Promise<ComfyConnectionConfig> {
  const cfg = getComfyUiConfig();
  const token = await getComfyUiToken();
  return {
    baseUrl: cfg.baseUrl,
    ...(token ? { token } : {}),
  };
}

export function getComfyAllowedHttpOrigins(): string[] {
  try {
    const parsed = new URL(getComfyUiConfig().baseUrl);
    return parsed.protocol === "http:" ? [parsed.origin] : [];
  } catch {
    return [];
  }
}

export function getCachedComfyCapabilities(
  baseUrl?: string,
): ComfyCapabilities | null {
  if (!cachedCapabilities) return null;
  if (Date.now() - cachedCapabilities.at > CAPABILITIES_CACHE_TTL_MS) {
    cachedCapabilities = null;
    return null;
  }
  const target = baseUrl
    ? normalizeComfyBaseUrlSafe(baseUrl)
    : normalizeComfyBaseUrlSafe(getComfyUiConfig().baseUrl);
  if (!target || cachedCapabilities.baseUrl !== target) return null;
  return cachedCapabilities.caps;
}

function normalizeComfyBaseUrlSafe(raw: string): string | null {
  try {
    return normalizeComfyBaseUrl(raw);
  } catch {
    return null;
  }
}

function collectDynamicEnumClasses(records: readonly ComfyWorkflowRecord[]): string[] {
  const classes = new Set<string>();
  for (const rec of records) {
    for (const param of rec.pkg.binding.params) {
      if (param.dynamicEnum?.classType) {
        classes.add(param.dynamicEnum.classType);
      }
    }
  }
  return Array.from(classes);
}

async function refreshObjectInfoForRecords(
  config: ComfyConnectionConfig,
  records: readonly ComfyWorkflowRecord[],
): Promise<boolean> {
  const classes = collectDynamicEnumClasses(records);
  if (classes.length === 0) return false;
  try {
    const prevSnapshot = JSON.stringify(
      classes.map((cls) => [cls, comfyWorkflowCache.objectInfo[cls] ?? null]),
    );
    const fetched = await getDefaultComfyUiClient().fetchObjectInfo(
      config,
      classes,
    );
    comfyWorkflowCache.objectInfo = {
      ...comfyWorkflowCache.objectInfo,
      ...fetched,
    };
    const nextSnapshot = JSON.stringify(
      classes.map((cls) => [cls, comfyWorkflowCache.objectInfo[cls] ?? null]),
    );
    const changed = nextSnapshot !== prevSnapshot;
    if (changed) {
      bumpComfyCatalogRevision();
    }
    return changed;
  } catch (error) {
    console.warn(
      "[ComfyUI] Failed to refresh /object_info for dynamic enums:",
      sanitizeLogValue(error),
    );
    return false;
  }
}

/**
 * Compiles enabled ComfyUI workflow records into `ModelManager` dynamic models.
 * Pure local operation (zero network).
 */
export function syncComfyModelsToManager(): Model[] {
  const cfg = getComfyUiConfig();
  if (!cfg.enabled) {
    ModelManager.clearDynamicModels("comfyui");
    bumpComfyCatalogRevision();
    return [];
  }

  const compiled = comfyWorkflowCache.records
    .filter((rec) => rec.enabled && !rec.hidden && isCreateTabComfyWorkflow(rec.pkg))
    .map((rec) => compileWorkflowToModel(rec.pkg, comfyWorkflowCache.objectInfo));

  ModelManager.setDynamicModels("comfyui", compiled);
  bumpComfyCatalogRevision();
  return compiled;
}

export {
  findComfyWorkflowRecordByModelId,
  getComfyObjectInfoCache,
  getEnabledComfyWorkflowRecordsByCategory,
};

/**
 * Boot-time hydration: reconciles the installer/plugin shared sync file,
 * reads locally persisted workflows from disk, registers enabled workflows into
 * `ModelManager`, and triggers silent remote sync or one-shot localhost probe
 * when applicable.
 */
export async function hydrateComfyUiWorkflows(): Promise<ComfyWorkflowRecord[]> {
  let sharedSync: SyncComfySharedResult | null = null;
  try {
    sharedSync = await syncComfyConfigFromSharedFile();
  } catch {
    sharedSync = null;
  }

  let records: ComfyWorkflowRecord[] = [];
  try {
    records = await getDefaultComfyWorkflowRepository().list();
    comfyWorkflowCache.records = records;
  } catch (error) {
    console.warn(
      "[ComfyUI] Local workflow hydration failed:",
      sanitizeLogValue(error),
    );
    comfyWorkflowCache.records = [];
  }

  syncComfyModelsToManager();

  const shouldRefreshRemote = Boolean(
    sharedSync &&
      (sharedSync.autoEnabled ||
        (sharedSync.endpointChanged && sharedSync.config.enabled)),
  );
  if (sharedSync && (sharedSync.enabledChanged || sharedSync.endpointChanged)) {
    ModelManager.handleProviderAvailabilityChange();
  }
  if (shouldRefreshRemote) {
    void syncRemoteComfyWorkflowsIfChanged(undefined, { force: true }).catch(
      () => {},
    );
  } else if (!sharedSync?.found && !hasStoredComfyUiConfig()) {
    void probeLocalComfyAutoEnable({
      client: getDefaultComfyUiClient(),
      sharedFileFound: false,
      onAutoEnabled: async () => {
        syncComfyModelsToManager();
        ModelManager.handleProviderAvailabilityChange();
        try {
          await syncRemoteComfyWorkflowsIfChanged(undefined, { force: true });
        } catch {
          // Best-effort silent refresh after localhost fallback probe.
        }
      },
    }).catch(() => {});
  }

  return records;
}

export function getCachedComfyWorkflowRecords(): ComfyWorkflowRecord[] {
  return [...comfyWorkflowCache.records];
}

export async function listComfyWorkflowRecords(): Promise<ComfyWorkflowRecord[]> {
  const records = await getDefaultComfyWorkflowRepository().list();
  comfyWorkflowCache.records = records;
  syncComfyModelsToManager();
  return records;
}

export function getComfyWorkflowPackage(
  workflowId: string,
): HenjiWorkflowPackage | undefined {
  return comfyWorkflowCache.records.find((rec) => rec.pkg.id === workflowId)?.pkg;
}

export function getComfyWorkflowModelOverrides(
  workflowId: string,
): Record<string, string> | undefined {
  const overrides = comfyWorkflowCache.records.find(
    (rec) => rec.pkg.id === workflowId,
  )?.modelOverrides;
  return overrides && Object.keys(overrides).length > 0
    ? { ...overrides }
    : undefined;
}

export async function saveComfyWorkflowModelOverrides(
  workflowId: string,
  overrides: Record<string, string>,
): Promise<ComfyWorkflowRecord | undefined> {
  const existing = getComfyWorkflowModelOverrides(workflowId) ?? {};
  const merged: Record<string, string> = { ...existing };
  for (const [key, val] of Object.entries(overrides)) {
    const trimmed = val.trim();
    if (trimmed) {
      merged[key] = trimmed;
    } else {
      delete merged[key];
    }
  }
  const updated = await getDefaultComfyWorkflowRepository().setModelOverrides(
    workflowId,
    merged,
  );
  comfyWorkflowCache.records = await getDefaultComfyWorkflowRepository().list();
  return updated;
}

export async function resolveComfyWorkflowPackage(
  workflowId: string,
): Promise<HenjiWorkflowPackage | undefined> {
  const cached = getComfyWorkflowPackage(workflowId);
  if (cached) return cached;
  const fromDisk = await getDefaultComfyWorkflowRepository().get(workflowId);
  if (fromDisk) {
    const idx = comfyWorkflowCache.records.findIndex(
      (rec) => rec.pkg.id === workflowId,
    );
    if (idx >= 0) {
      comfyWorkflowCache.records = comfyWorkflowCache.records.map((rec, i) =>
        i === idx ? fromDisk : rec,
      );
    } else {
      comfyWorkflowCache.records = [...comfyWorkflowCache.records, fromDisk];
    }
    return fromDisk.pkg;
  }
  return undefined;
}

export async function testComfyUiConnection(
  overrideConfig?: ComfyConnectionConfig,
): Promise<ComfyCapabilities> {
  const config = overrideConfig ?? (await getComfyConnectionConfig());
  const normalizedUrl = normalizeComfyBaseUrl(config.baseUrl);
  const caps = await getDefaultComfyUiClient().probeCapabilities(config);
  cachedCapabilities = { baseUrl: normalizedUrl, at: Date.now(), caps };

  if (caps.workflowSync) {
    try {
      await syncRemoteComfyWorkflowsIfChanged(config, { force: true });
      return caps;
    } catch (error) {
      console.warn(
        "[ComfyUI] Auto-sync after connection test failed:",
        sanitizeLogValue(error),
      );
    }
  }

  await refreshObjectInfoForRecords(config, comfyWorkflowCache.records);
  syncComfyModelsToManager();
  return caps;
}

export async function freeComfyUiMemory(
  overrideConfig?: ComfyConnectionConfig,
): Promise<void> {
  const config = overrideConfig ?? (await getComfyConnectionConfig());
  await getDefaultComfyUiClient().freeMemory(config, {
    unloadModels: true,
    freeMemory: true,
  });
  getDefaultComfyUiGenerationBridge().clearEndpointExecutionHistory(
    config.baseUrl,
  );
}

export function classifyComfyEndpointKind(baseUrl: string): ComfyEndpointKind {
  try {
    const rawHost = new URL(baseUrl.trim()).hostname.toLowerCase();
    const host = rawHost.replace(/^\[|\]$/g, "");
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "::1" ||
      host === "0:0:0:0:0:0:0:1" ||
      host === "0.0.0.0" ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    ) {
      return "loopback";
    }
    if (
      host.endsWith(".local") ||
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^169\.254\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^fe80:/i.test(host) ||
      /^f[cd][0-9a-f]{2}:/i.test(host)
    ) {
      return "lan";
    }
    const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
    if (m172) {
      const octet = Number(m172[1]);
      if (octet >= 16 && octet <= 31) return "lan";
    }
    return "remote";
  } catch {
    return "remote";
  }
}

function pickTelemetrySnapshot(
  raw: ComfySystemTelemetry,
): ComfySystemTelemetry {
  const num = (val: unknown): number | undefined =>
    typeof val === "number" && Number.isFinite(val) ? val : undefined;
  const str = (val: unknown): string | undefined =>
    typeof val === "string" && val.trim() ? val.trim() : undefined;

  const gpuName = str(raw.gpuName);
  const telemetrySource = str(raw.telemetrySource);
  const gpuUtil = num(raw.gpuUtil);
  const gpuTemp = num(raw.gpuTemp);
  const vramUsedBytes = num(raw.vramUsedBytes);
  const vramTotalBytes = num(raw.vramTotalBytes);
  const vramReservedBytes = num(raw.vramReservedBytes);
  const vramDedicatedTotalBytes = num(raw.vramDedicatedTotalBytes);
  const vramDedicatedUsedBytes = num(raw.vramDedicatedUsedBytes);
  const vramSharedTotalBytes = num(raw.vramSharedTotalBytes);
  const vramSharedUsedBytes = num(raw.vramSharedUsedBytes);
  const ramUsedBytes = num(raw.ramUsedBytes);
  const ramTotalBytes = num(raw.ramTotalBytes);
  const physicalRamTotalBytes = num(raw.physicalRamTotalBytes);
  const cpuUtil = num(raw.cpuUtil);
  const queueRunning = num(raw.queueRunning);
  const queuePending = num(raw.queuePending);

  return {
    ...(gpuName ? { gpuName } : {}),
    ...(gpuUtil !== undefined ? { gpuUtil } : {}),
    ...(gpuTemp !== undefined ? { gpuTemp } : {}),
    ...(vramUsedBytes !== undefined ? { vramUsedBytes } : {}),
    ...(vramTotalBytes !== undefined ? { vramTotalBytes } : {}),
    ...(vramReservedBytes !== undefined ? { vramReservedBytes } : {}),
    ...(vramDedicatedTotalBytes !== undefined
      ? { vramDedicatedTotalBytes }
      : {}),
    ...(vramDedicatedUsedBytes !== undefined ? { vramDedicatedUsedBytes } : {}),
    ...(vramSharedTotalBytes !== undefined ? { vramSharedTotalBytes } : {}),
    ...(vramSharedUsedBytes !== undefined ? { vramSharedUsedBytes } : {}),
    ...(ramUsedBytes !== undefined ? { ramUsedBytes } : {}),
    ...(ramTotalBytes !== undefined ? { ramTotalBytes } : {}),
    ...(physicalRamTotalBytes !== undefined ? { physicalRamTotalBytes } : {}),
    ...(typeof raw.unifiedMemory === "boolean"
      ? { unifiedMemory: raw.unifiedMemory }
      : {}),
    ...(cpuUtil !== undefined ? { cpuUtil } : {}),
    ...(queueRunning !== undefined ? { queueRunning } : {}),
    ...(queuePending !== undefined ? { queuePending } : {}),
    ...(telemetrySource ? { telemetrySource } : {}),
  };
}

/**
 * Returns a privacy-safe diagnostic snapshot of the ComfyUI connection state,
 * negotiated capabilities, and latest cached telemetry. Never exposes `baseUrl`,
 * IP addresses, hostnames, ports, or tokens.
 */
export function getLastComfyTelemetrySnapshot(
  nowMs: number = Date.now(),
): ComfyTelemetryDiagnosticSnapshot {
  let enabled = false;
  let rawBaseUrl = "";
  try {
    const cfg = getComfyUiConfig();
    enabled = Boolean(cfg.enabled);
    rawBaseUrl = cfg.baseUrl ?? "";
  } catch {
    return { enabled: false, endpointKind: "remote" };
  }

  const endpointKind = classifyComfyEndpointKind(rawBaseUrl);
  const normalizedUrl = normalizeComfyBaseUrlSafe(rawBaseUrl);

  const caps = normalizedUrl ? getCachedComfyCapabilities(normalizedUrl) : null;
  const capabilities: ComfyCapabilitiesDiagnosticSnapshot | undefined = caps
    ? {
        bridgeAvailable: Boolean(caps.bridgeAvailable),
        protocolVersion: Number.isFinite(caps.protocolVersion)
          ? caps.protocolVersion
          : 0,
        ...(typeof caps.nodeVersion === "string" && caps.nodeVersion.trim()
          ? { nodeVersion: caps.nodeVersion.trim() }
          : {}),
        ...(typeof caps.comfyuiVersion === "string" &&
        caps.comfyuiVersion.trim()
          ? { comfyuiVersion: caps.comfyuiVersion.trim() }
          : {}),
        rawBlobTransfer: Boolean(caps.rawBlobTransfer),
        workflowSync: Boolean(caps.workflowSync),
        preflight: Boolean(caps.preflight),
        rawOutputTransfer: Boolean(caps.rawOutputTransfer),
        ...(typeof caps.svgOutput === "boolean"
          ? { svgOutput: caps.svgOutput }
          : {}),
        jobsApi: Boolean(caps.jobsApi),
        ...(typeof caps.jobCancel === "boolean"
          ? { jobCancel: caps.jobCancel }
          : {}),
        ...(typeof caps.telemetry === "boolean"
          ? { telemetry: caps.telemetry }
          : {}),
      }
    : undefined;

  const matchedTelemetry =
    normalizedUrl &&
    cachedTelemetry &&
    cachedTelemetry.baseUrl === normalizedUrl
      ? cachedTelemetry
      : null;

  return {
    enabled,
    endpointKind,
    ...(capabilities ? { capabilities } : {}),
    ...(matchedTelemetry
      ? {
          telemetry: pickTelemetrySnapshot(matchedTelemetry.data),
          capturedAt: new Date(matchedTelemetry.at).toISOString(),
          ageMs: Math.max(0, Math.round(nowMs - matchedTelemetry.at)),
        }
      : {}),
  };
}

export async function fetchComfyUiTelemetry(
  overrideConfig?: ComfyConnectionConfig,
  options: { timeoutMs?: number; isCancelled?: CancelCheck } = {},
): Promise<ComfySystemTelemetry | null> {
  if (options.isCancelled?.()) {
    throw new ComfyClientError("cancelled", "ComfyUI request cancelled");
  }
  const cfg = getComfyUiConfig();
  if (!overrideConfig && (!cfg.enabled || !cfg.baseUrl.trim())) {
    return null;
  }
  const config = overrideConfig ?? (await getComfyConnectionConfig());
  if (options.isCancelled?.()) {
    throw new ComfyClientError("cancelled", "ComfyUI request cancelled");
  }
  const normalizedUrl = normalizeComfyBaseUrlSafe(config.baseUrl);
  if (!normalizedUrl) return null;

  // Coalesce concurrent polls across Create/Tools/Tasks panels and reuse very fresh snapshots.
  if (
    !overrideConfig &&
    !options.isCancelled &&
    cachedTelemetry &&
    cachedTelemetry.baseUrl === normalizedUrl &&
    Date.now() - cachedTelemetry.at < TELEMETRY_POLL_COALESCE_TTL_MS
  ) {
    return cachedTelemetry.data;
  }
  if (
    !overrideConfig &&
    !options.isCancelled &&
    telemetryInFlight &&
    telemetryInFlight.baseUrl === normalizedUrl
  ) {
    return telemetryInFlight.promise;
  }

  const runFetch = async (): Promise<ComfySystemTelemetry | null> => {
    const explicitTimeout =
      typeof options.timeoutMs === "number" &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.round(options.timeoutMs)
        : undefined;
    const deadline =
      explicitTimeout !== undefined ? Date.now() + explicitTimeout : undefined;
    const remainingTimeoutMs = () =>
      deadline !== undefined ? Math.max(0, deadline - Date.now()) : 2_500;

    const client = getDefaultComfyUiClient();
    let caps = getCachedComfyCapabilities(normalizedUrl);
    if (!caps) {
      const probeTimeout = remainingTimeoutMs();
      if (probeTimeout <= 0) return null;
      try {
        caps = await client.probeCapabilities(config, {
          timeoutMs: probeTimeout,
          isCancelled: options.isCancelled,
        });
        cachedCapabilities = { baseUrl: normalizedUrl, at: Date.now(), caps };
      } catch (error) {
        if (
          (error instanceof ComfyClientError && error.code === "cancelled") ||
          options.isCancelled?.()
        ) {
          throw error instanceof ComfyClientError && error.code === "cancelled"
            ? error
            : new ComfyClientError("cancelled", "ComfyUI request cancelled", {
                cause: error,
              });
        }
        return null;
      }
    }
    const telemetryTimeout = remainingTimeoutMs();
    if (telemetryTimeout <= 0) return null;
    try {
      const data = await client.fetchSystemTelemetry(config, caps, {
        timeoutMs: telemetryTimeout,
        isCancelled: options.isCancelled,
      });
      if (data) {
        cachedTelemetry = { baseUrl: normalizedUrl, at: Date.now(), data };
      }
      return data;
    } catch (error) {
      if (
        (error instanceof ComfyClientError && error.code === "cancelled") ||
        options.isCancelled?.()
      ) {
        throw error instanceof ComfyClientError && error.code === "cancelled"
          ? error
          : new ComfyClientError("cancelled", "ComfyUI request cancelled", {
              cause: error,
            });
      }
      return null;
    }
  };

  if (overrideConfig || options.isCancelled) {
    return runFetch();
  }
  const promise = runFetch().finally(() => {
    if (telemetryInFlight?.promise === promise) {
      telemetryInFlight = null;
    }
  });
  telemetryInFlight = { baseUrl: normalizedUrl, promise };
  return promise;
}

/**
 * Best-effort pre-capture probe used before canvas sizing so the plugin can
 * derive a GPU VRAM + real model-weight resolution ceiling without duplicating
 * `/henjicc/ps/preflight` during execution. Propagates cancellation while
 * never throwing on transient network errors.
 */
export async function resolveComfyPreCaptureContext(
  pkg: HenjiWorkflowPackage,
  config: ComfyConnectionConfig,
  options: {
    isCancelled?: CancelCheck;
    modelOverrides?: Record<string, string>;
    userParams?: Record<string, unknown>;
  } = {},
): Promise<{
  preflight?: ComfyPreflightResult;
  telemetry: ComfySystemTelemetry | null;
}> {
  if (options.isCancelled?.()) {
    throw new ComfyClientError("cancelled", "ComfyUI request cancelled");
  }
  const normalizedUrl = normalizeComfyBaseUrlSafe(config.baseUrl);
  if (!normalizedUrl) {
    return { telemetry: null };
  }

  const client = getDefaultComfyUiClient();
  let caps = getCachedComfyCapabilities(normalizedUrl);
  if (!caps) {
    try {
      caps = await client.probeCapabilities(config, {
        timeoutMs: 2_500,
        isCancelled: options.isCancelled,
      });
      cachedCapabilities = { baseUrl: normalizedUrl, at: Date.now(), caps };
    } catch (error) {
      if (
        (error instanceof ComfyClientError && error.code === "cancelled") ||
        options.isCancelled?.()
      ) {
        throw error instanceof ComfyClientError && error.code === "cancelled"
          ? error
          : new ComfyClientError("cancelled", "ComfyUI request cancelled", {
              cause: error,
            });
      }
      return { telemetry: null };
    }
  }

  const freshTelemetry =
    cachedTelemetry &&
    cachedTelemetry.baseUrl === normalizedUrl &&
    Date.now() - cachedTelemetry.at <= TELEMETRY_REUSE_TTL_MS
      ? cachedTelemetry.data
      : null;

  if (caps.preflight) {
    try {
      const effectivePkg = buildEffectivePackageForPreflight(pkg, {
        modelOverrides: options.modelOverrides,
        userParams: options.userParams,
      }).effectivePkg;
      const rawPreflight = await client.runPreflight(config, effectivePkg, {
        timeoutMs: 4_000,
        isCancelled: options.isCancelled,
      });
      const preflight = enrichPreflightMissingNodes(
        rawPreflight,
        effectivePkg,
        caps.comfyuiVersion,
      );
      if (preflight.vramBudget && preflight.vramBudget.vramTotalBytes > 0) {
        return { preflight, telemetry: freshTelemetry };
      }
      const telemetry =
        freshTelemetry ??
        (await fetchComfyUiTelemetry(config, {
          isCancelled: options.isCancelled,
        }));
      return { preflight, telemetry };
    } catch (error) {
      if (
        (error instanceof ComfyClientError && error.code === "cancelled") ||
        options.isCancelled?.()
      ) {
        throw error instanceof ComfyClientError && error.code === "cancelled"
          ? error
          : new ComfyClientError("cancelled", "ComfyUI request cancelled", {
              cause: error,
            });
      }
      // Fall back to telemetry-only below if preflight failed transiently.
    }
  }

  const telemetry =
    freshTelemetry ??
    (await fetchComfyUiTelemetry(config, {
      isCancelled: options.isCancelled,
    }));
  return { telemetry };
}

export async function syncRemoteComfyWorkflowsIfChanged(
  overrideConfig?: ComfyConnectionConfig,
  options: { force?: boolean; minIntervalMs?: number } = {},
): Promise<{
  changed: boolean;
  records: ComfyWorkflowRecord[];
  syncedCount: number;
}> {
  if (!overrideConfig) {
    const cfg = getComfyUiConfig();
    if (!cfg.enabled || !cfg.baseUrl.trim()) {
      return {
        changed: false,
        records: [...comfyWorkflowCache.records],
        syncedCount: 0,
      };
    }
  }

  const targetBaseUrl =
    normalizeComfyBaseUrlSafe(
      overrideConfig?.baseUrl ?? getComfyUiConfig().baseUrl,
    ) ?? "";
  if (
    autoSyncInFlight &&
    !options.force &&
    autoSyncInFlight.baseUrl === targetBaseUrl
  ) {
    return autoSyncInFlight.promise;
  }

  const now = Date.now();
  const rawMinInterval = options.minIntervalMs;
  const cooldown =
    typeof rawMinInterval === "number" &&
    Number.isFinite(rawMinInterval) &&
    rawMinInterval >= 0
      ? rawMinInterval
      : DEFAULT_AUTO_SYNC_COOLDOWN_MS;
  if (!options.force && now - lastAutoSyncAttemptAt < cooldown) {
    return {
      changed: false,
      records: [...comfyWorkflowCache.records],
      syncedCount: 0,
    };
  }

  if (autoSyncInFlight) {
    try {
      await autoSyncInFlight.promise;
    } catch {
      // Proceed with forced / updated-endpoint sync after previous attempt finishes.
    }
  }

  lastAutoSyncAttemptAt = now;

  const task = (async () => {
    const config = overrideConfig ?? (await getComfyConnectionConfig());
    const client = getDefaultComfyUiClient();
    const summaries = await client.listRemoteWorkflows(config);

    const localById = new Map(
      comfyWorkflowCache.records.map((rec) => [rec.pkg.id, rec]),
    );
    const remoteIds = new Set(summaries.map((s) => s.id));

    let hasChanges = false;
    for (const rec of comfyWorkflowCache.records) {
      if (rec.source === "synced" && !remoteIds.has(rec.pkg.id)) {
        hasChanges = true;
        break;
      }
    }

    const packagesToPersist: HenjiWorkflowPackage[] = [];
    for (const summary of summaries) {
      const local = localById.get(summary.id);
      const unchanged =
        local &&
        local.pkg.revision === summary.revision &&
        local.pkg.contentHash === summary.contentHash;
      if (unchanged) {
        packagesToPersist.push(local.pkg);
      } else {
        hasChanges = true;
        const pkg = await client.getRemoteWorkflow(config, summary.id);
        packagesToPersist.push(pkg);
      }
    }

    if (!hasChanges) {
      const enumClasses = collectDynamicEnumClasses(comfyWorkflowCache.records);
      const needsObjectInfo =
        enumClasses.length > 0 &&
        (Boolean(options.force) ||
          enumClasses.some((cls) => !(cls in comfyWorkflowCache.objectInfo)));
      let objectInfoChanged = false;
      if (needsObjectInfo) {
        objectInfoChanged = await refreshObjectInfoForRecords(
          config,
          comfyWorkflowCache.records,
        );
        if (objectInfoChanged) {
          syncComfyModelsToManager();
        }
      }
      return {
        changed: objectInfoChanged,
        records: [...comfyWorkflowCache.records],
        syncedCount: summaries.length,
      };
    }

    const records = await getDefaultComfyWorkflowRepository().upsertMany(
      packagesToPersist,
      { source: "synced", pruneMissingSynced: true },
    );
    comfyWorkflowCache.records = records;

    await refreshObjectInfoForRecords(config, records);
    syncComfyModelsToManager();

    return {
      changed: true,
      records,
      syncedCount: packagesToPersist.length,
    };
  })();

  autoSyncInFlight = { baseUrl: targetBaseUrl, promise: task };
  try {
    return await task;
  } finally {
    if (autoSyncInFlight?.promise === task) {
      autoSyncInFlight = null;
    }
  }
}

export async function syncRemoteComfyWorkflows(
  overrideConfig?: ComfyConnectionConfig,
): Promise<{ records: ComfyWorkflowRecord[]; syncedCount: number }> {
  const config = overrideConfig ?? (await getComfyConnectionConfig());
  const client = getDefaultComfyUiClient();
  const summaries = await client.listRemoteWorkflows(config);

  const packages: HenjiWorkflowPackage[] = [];
  for (const summary of summaries) {
    const pkg = await client.getRemoteWorkflow(config, summary.id);
    packages.push(pkg);
  }

  const records = await getDefaultComfyWorkflowRepository().upsertMany(
    packages,
    { source: "synced", pruneMissingSynced: true },
  );
  comfyWorkflowCache.records = records;

  await refreshObjectInfoForRecords(config, records);
  syncComfyModelsToManager();

  return { records, syncedCount: packages.length };
}

function stripJsonExtension(fileName?: string): string | undefined {
  if (!fileName) return undefined;
  const trimmed = fileName.trim().replace(/\.json$/i, "").trim();
  return trimmed || undefined;
}

function formatIncompatibilityError(result: PsCompatibilityResult): string {
  switch (result.reason) {
    case "video_output":
      return t("comfy_error_video_workflow");
    case "audio_output":
      return t("comfy_error_audio_workflow");
    case "3d_output":
      return t("comfy_error_3d_workflow");
    default:
      return t("comfy_error_no_image_output");
  }
}

export async function importLocalComfyWorkflowJson(
  jsonText: string,
  fileName?: string,
): Promise<ComfyWorkflowRecord> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error(t("comfy_error_invalid_json"));
  }

  if (isUiWorkflowJson(parsed)) {
    throw new Error(t("comfy_error_ui_workflow_format"));
  }

  let pkg: HenjiWorkflowPackage;
  if (isValidWorkflowPackage(parsed)) {
    const compat = assessPsCompatibility(parsed.prompt, {
      objectInfo: comfyWorkflowCache.objectInfo,
    });
    if (!compat.compatible && parsed.binding.outputs.length === 0) {
      throw new Error(formatIncompatibilityError(compat));
    }
    pkg = parsed;
  } else if (isComfyApiPrompt(parsed)) {
    const compat = assessPsCompatibility(parsed, {
      objectInfo: comfyWorkflowCache.objectInfo,
    });
    if (!compat.compatible) {
      throw new Error(formatIncompatibilityError(compat));
    }
    pkg = analyzeComfyApiPrompt(parsed, {
      name: stripJsonExtension(fileName),
      objectInfo: comfyWorkflowCache.objectInfo,
    });
  } else {
    throw new Error(t("comfy_error_invalid_api_prompt"));
  }

  const saved = await getDefaultComfyWorkflowRepository().upsert(pkg, {
    source: "imported",
  });
  comfyWorkflowCache.records = await getDefaultComfyWorkflowRepository().list();
  syncComfyModelsToManager();
  return saved;
}

export async function openAndImportLocalComfyWorkflowJson(): Promise<ComfyWorkflowRecord | null> {
  const fs = uxp.storage.localFileSystem as unknown as RuntimePickerFileSystem;
  const formats = uxp.storage.formats as unknown as { utf8: symbol };
  const picked = await fs.getFileForOpening({
    types: ["json"],
    allowMultiple: false,
  });
  const file = Array.isArray(picked) ? picked[0] : picked;
  if (!file) return null;

  const content = await file.read({ format: formats.utf8 });
  if (typeof content !== "string") {
    throw new Error(t("comfy_error_invalid_json"));
  }
  return importLocalComfyWorkflowJson(content, file.name);
}

export async function toggleComfyWorkflowEnabled(
  workflowId: string,
  enabled: boolean,
): Promise<ComfyWorkflowRecord[]> {
  await getDefaultComfyWorkflowRepository().setVisibility(workflowId, {
    enabled,
  });
  const records = await getDefaultComfyWorkflowRepository().list();
  comfyWorkflowCache.records = records;
  syncComfyModelsToManager();
  return records;
}

export async function deleteComfyWorkflow(
  workflowId: string,
): Promise<ComfyWorkflowRecord[]> {
  await getDefaultComfyWorkflowRepository().remove(workflowId);
  const records = await getDefaultComfyWorkflowRepository().list();
  comfyWorkflowCache.records = records;
  syncComfyModelsToManager();
  return records;
}

function normalizeModelPathForMatch(value: string): string {
  return value.replace(/\\/g, "/").trim().toLowerCase();
}

function basenameOfPath(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

const GENERIC_MODEL_TOKENS = new Set([
  "safetensors",
  "ckpt",
  "pt",
  "pth",
  "bin",
  "gguf",
  "onnx",
  "model",
]);

function tokenizeModelName(value: string): string[] {
  const base = basenameOfPath(value).toLowerCase();
  return (base.match(/[a-z0-9]+/g) ?? []).filter(
    (tok) => !GENERIC_MODEL_TOKENS.has(tok),
  );
}

function rankAvailableModelOptions(
  requested: string,
  options: readonly string[],
  limit = 50,
): string[] {
  const reqTokens = tokenizeModelName(requested);
  const reqSet = new Set(reqTokens);
  const lead = reqTokens[0] ?? "";
  const reqBase = basenameOfPath(requested).toLowerCase();
  const reqExt = reqBase.includes(".") ? reqBase.slice(reqBase.lastIndexOf(".") + 1) : "";

  const unique = Array.from(new Set(options.filter((opt) => typeof opt === "string" && opt.length > 0)));
  const scoreOf = (opt: string): number => {
    const optTokens = tokenizeModelName(opt);
    const optSet = new Set(optTokens);
    let score = 0;
    for (const tok of reqSet) {
      if (optSet.has(tok)) score += 10;
    }
    if (lead && optSet.has(lead)) score += 20;
    const optBase = basenameOfPath(opt).toLowerCase();
    const optExt = optBase.includes(".") ? optBase.slice(optBase.lastIndexOf(".") + 1) : "";
    if (reqExt && optExt === reqExt) score += 2;
    return score;
  };

  return unique
    .sort((a, b) => {
      const diff = scoreOf(b) - scoreOf(a);
      return diff !== 0 ? diff : a.toLowerCase().localeCompare(b.toLowerCase());
    })
    .slice(0, limit);
}

function runClientSidePreflight(
  pkg: HenjiWorkflowPackage,
  objectInfo: Record<string, unknown>,
): ComfyPreflightResult {
  const missingNodes: string[] = [];
  for (const cls of pkg.requirements.nodeClasses) {
    if (!(cls in objectInfo)) {
      missingNodes.push(cls);
    }
  }

  const missingModels: ComfyPreflightMissingModel[] = [];
  const pathRemaps: Record<string, string> = {};

  for (const ref of pkg.requirements.modelRefs) {
    if (!(ref.classType in objectInfo)) continue;
    let spec = extractObjectInfoFieldSpec(
      objectInfo,
      ref.classType,
      ref.field,
    );
    if (
      !spec &&
      ((COMFY_LORA_STACK_CLASSES.has(ref.classType) &&
        /^loras\.\d+\.lora_name$/.test(ref.field)) ||
        (ref.classType === RGTHREE_LORA_CLASS &&
          /^lora_\d+\.lora$/.test(ref.field)))
    ) {
      spec = extractObjectInfoFieldSpec(
        objectInfo,
        "LoraLoaderModelOnly",
        "lora_name",
      );
    }
    const options = spec?.options;
    if (!options || options.length === 0) continue;
    if (options.includes(ref.value)) continue;

    const targetNorm = normalizeModelPathForMatch(ref.value);
    const targetBase = basenameOfPath(targetNorm);
    const exactNormMatch = options.find(
      (opt) => normalizeModelPathForMatch(opt) === targetNorm,
    );
    const baseMatch =
      exactNormMatch ??
      options.find(
        (opt) => basenameOfPath(normalizeModelPathForMatch(opt)) === targetBase,
      );

    if (baseMatch) {
      pathRemaps[ref.value] = baseMatch;
    } else {
      missingModels.push({
        classType: ref.classType,
        field: ref.field,
        requested: ref.value,
        normalizedMatch: null,
        availableOptions: rankAvailableModelOptions(ref.value, options),
      });
    }
  }

  return {
    ok: missingNodes.length === 0 && missingModels.length === 0,
    missingNodes,
    missingModels,
    pathRemaps,
  };
}

export async function runComfyWorkflowPreflight(
  workflowId: string,
  overrideConfig?: ComfyConnectionConfig,
  options?: { userParams?: Record<string, unknown> },
): Promise<ComfyPreflightResult> {
  const pkg = await resolveComfyWorkflowPackage(workflowId);
  if (!pkg) {
    throw new Error(t("comfy_error_workflow_not_found"));
  }

  const overrides = getComfyWorkflowModelOverrides(workflowId);
  const { effectivePkg, originalRequestedByEffectiveKey } =
    buildEffectivePackageForPreflight(pkg, {
      modelOverrides: overrides,
      userParams: options?.userParams,
    });

  const config = overrideConfig ?? (await getComfyConnectionConfig());
  const normalizedUrl = normalizeComfyBaseUrl(config.baseUrl);
  const client = getDefaultComfyUiClient();

  let caps = getCachedComfyCapabilities(normalizedUrl);
  if (!caps) {
    caps = await client.probeCapabilities(config);
    cachedCapabilities = { baseUrl: normalizedUrl, at: Date.now(), caps };
  }

  let result: ComfyPreflightResult;
  if (caps.preflight) {
    result = await client.runPreflight(config, effectivePkg);
    // Backward-compatible enrichment: if server is older bridge (< 0.2.0) and omits
    // `availableOptions`, fetch /object_info only for missing model loader classes.
    const classesMissingOptions = Array.from(
      new Set(
        result.missingModels
          .filter((m) => !m.availableOptions)
          .map((m) => m.classType),
      ),
    );
    if (classesMissingOptions.length > 0) {
      try {
        const fetched = await client.fetchObjectInfo(
          config,
          classesMissingOptions,
        );
        comfyWorkflowCache.objectInfo = {
          ...comfyWorkflowCache.objectInfo,
          ...fetched,
        };
        result = {
          ...result,
          missingModels: result.missingModels.map((m) => {
            if (m.availableOptions) return m;
            const spec = extractObjectInfoFieldSpec(
              fetched,
              m.classType,
              m.field,
            );
            return spec?.options
              ? {
                  ...m,
                  availableOptions: rankAvailableModelOptions(
                    m.requested,
                    spec.options,
                  ),
                }
              : m;
          }),
        };
      } catch (error) {
        console.warn(
          "[ComfyUI] Failed to enrich missing model options from /object_info:",
          sanitizeLogValue(error),
        );
      }
    }
  } else {
    // Vanilla ComfyUI fallback: inspect /object_info locally.
    const infoClasses = new Set(effectivePkg.requirements.nodeClasses);
    if (
      effectivePkg.requirements.modelRefs.some(
        (ref) =>
          COMFY_LORA_STACK_CLASSES.has(ref.classType) ||
          ref.classType === RGTHREE_LORA_CLASS,
      )
    ) {
      infoClasses.add("LoraLoaderModelOnly");
    }
    const fetchedInfo = await client.fetchObjectInfo(
      config,
      Array.from(infoClasses),
    );
    comfyWorkflowCache.objectInfo = {
      ...comfyWorkflowCache.objectInfo,
      ...fetchedInfo,
    };
    syncComfyModelsToManager();
    result = runClientSidePreflight(effectivePkg, fetchedInfo);
  }

  // Restore original workflow requested model key so re-binding overwrites the original slot cleanly.
  if (originalRequestedByEffectiveKey.size > 0 && result.missingModels.length > 0) {
    result = {
      ...result,
      missingModels: result.missingModels.map((m) => {
        const effKey = comfyModelOverrideKey(m.classType, m.field, m.requested);
        const orig = originalRequestedByEffectiveKey.get(effKey);
        return orig ? { ...m, requested: orig } : m;
      }),
    };
  }

  return enrichPreflightMissingNodes(result, effectivePkg, caps.comfyuiVersion);
}

// ---------------------------------------------------------------------------
// Pure-TS PNG / Zlib decoder for `ps_mask` / `ps_selection` fallback when
// `raw-gray8` bridge transfer is unavailable (vanilla ComfyUI or offline cache).
// ---------------------------------------------------------------------------

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10] as const;

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function rgbToLuma(r: number, g: number, b: number): number {
  return Math.max(0, Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
}

/**
 * Pure-TS lossless PNG decoder producing an 8-bit grayscale buffer (`raw-gray8`).
 * Safe in Adobe UXP without Canvas or WebCodecs.
 */
export function decodePngToGrayscale(pngBytes: Uint8Array): ComfyGrayscaleImage {
  if (pngBytes.length < 33) {
    throw new Error("Invalid PNG data: file too short");
  }
  for (let i = 0; i < 8; i += 1) {
    if (pngBytes[i] !== PNG_SIG[i]) {
      throw new Error("Invalid PNG signature");
    }
  }

  const view = new DataView(
    pngBytes.buffer,
    pngBytes.byteOffset,
    pngBytes.byteLength,
  );
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];
  let totalIdatLen = 0;

  while (pos + 12 <= pngBytes.length) {
    const chunkLen = view.getUint32(pos, false);
    const type = String.fromCharCode(
      pngBytes[pos + 4],
      pngBytes[pos + 5],
      pngBytes[pos + 6],
      pngBytes[pos + 7],
    );
    const dataStart = pos + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd + 4 > pngBytes.length) break;

    if (type === "IHDR" && chunkLen >= 13) {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = pngBytes[dataStart + 8];
      colorType = pngBytes[dataStart + 9];
      interlace = pngBytes[dataStart + 12];
    } else if (type === "PLTE") {
      palette = pngBytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatChunks.push(pngBytes.subarray(dataStart, dataEnd));
      totalIdatLen += chunkLen;
    } else if (type === "IEND") {
      break;
    }

    pos = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || idatChunks.length === 0) {
    throw new Error("Invalid PNG: missing IHDR or IDAT");
  }
  if (width > 16384 || height > 16384) {
    throw new Error(`PNG mask dimensions exceed limit: ${width}x${height}`);
  }
  if (interlace !== 0) {
    throw new Error("Interlaced PNG masks are not supported");
  }

  const samplesPerPixel =
    colorType === 0
      ? 1
      : colorType === 2
        ? 3
        : colorType === 3
          ? 1
          : colorType === 4
            ? 2
            : colorType === 6
              ? 4
              : 0;
  if (samplesPerPixel === 0) {
    throw new Error(`Unsupported PNG color type: ${colorType}`);
  }

  const rowBytes = Math.ceil((width * samplesPerPixel * bitDepth) / 8);
  const bpp = Math.max(1, Math.ceil((samplesPerPixel * bitDepth) / 8));
  const expectedInflated = height * (rowBytes + 1);
  const MAX_MASK_INFLATE_BYTES = 64 * 1024 * 1024;
  if (
    expectedInflated <= 0 ||
    expectedInflated > MAX_MASK_INFLATE_BYTES ||
    totalIdatLen > MAX_MASK_INFLATE_BYTES + 1024 * 1024
  ) {
    throw new Error("PNG mask exceeds maximum decode size limit");
  }

  const zlibBuf = new Uint8Array(totalIdatLen);
  let zOffset = 0;
  for (const chunk of idatChunks) {
    zlibBuf.set(chunk, zOffset);
    zOffset += chunk.length;
  }

  const inflated = unzlibSync(zlibBuf);
  if (inflated.byteLength < expectedInflated) {
    throw new Error("Truncated PNG image data");
  }

  const unfilt = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    const srcRowStart = y * (rowBytes + 1);
    const filterType = inflated[srcRowStart];
    const dstRowStart = y * rowBytes;
    const prevRowStart = (y - 1) * rowBytes;

    for (let x = 0; x < rowBytes; x += 1) {
      const raw = inflated[srcRowStart + 1 + x];
      const a = x >= bpp ? unfilt[dstRowStart + x - bpp] : 0;
      const b = y > 0 ? unfilt[prevRowStart + x] : 0;
      const c = y > 0 && x >= bpp ? unfilt[prevRowStart + x - bpp] : 0;

      let recon: number;
      if (filterType === 0) recon = raw;
      else if (filterType === 1) recon = (raw + a) & 0xff;
      else if (filterType === 2) recon = (raw + b) & 0xff;
      else if (filterType === 3) recon = (raw + ((a + b) >>> 1)) & 0xff;
      else if (filterType === 4) recon = (raw + paethPredictor(a, b, c)) & 0xff;
      else throw new Error(`Unsupported PNG filter type: ${filterType}`);

      unfilt[dstRowStart + x] = recon;
    }
  }

  const gray = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    const outRow = y * width;

    if (colorType === 0) {
      if (bitDepth === 8) {
        gray.set(unfilt.subarray(rowStart, rowStart + width), outRow);
      } else if (bitDepth === 16) {
        for (let x = 0; x < width; x += 1) {
          gray[outRow + x] = unfilt[rowStart + x * 2];
        }
      } else if (bitDepth === 1 || bitDepth === 2 || bitDepth === 4) {
        const mask = (1 << bitDepth) - 1;
        const scale = 255 / mask;
        const perByte = 8 / bitDepth;
        for (let x = 0; x < width; x += 1) {
          const byte = unfilt[rowStart + Math.floor(x / perByte)];
          const shift = 8 - bitDepth * ((x % perByte) + 1);
          gray[outRow + x] = Math.round(((byte >>> shift) & mask) * scale);
        }
      } else {
        throw new Error(`Unsupported grayscale bit depth: ${bitDepth}`);
      }
    } else if (colorType === 4) {
      const stride = bitDepth === 16 ? 4 : 2;
      for (let x = 0; x < width; x += 1) {
        gray[outRow + x] = unfilt[rowStart + x * stride];
      }
    } else if (colorType === 2 || colorType === 6) {
      const step = bitDepth === 16 ? 2 : 1;
      const stride = samplesPerPixel * step;
      for (let x = 0; x < width; x += 1) {
        const base = rowStart + x * stride;
        gray[outRow + x] = rgbToLuma(
          unfilt[base],
          unfilt[base + step],
          unfilt[base + step * 2],
        );
      }
    } else if (colorType === 3 && palette) {
      const mask = (1 << bitDepth) - 1;
      const perByte = 8 / bitDepth;
      for (let x = 0; x < width; x += 1) {
        const idx =
          bitDepth === 8
            ? unfilt[rowStart + x]
            : (unfilt[rowStart + Math.floor(x / perByte)] >>>
                (8 - bitDepth * ((x % perByte) + 1))) &
              mask;
        const p = idx * 3;
        gray[outRow + x] =
          p + 2 < palette.length
            ? rgbToLuma(palette[p], palette[p + 1], palette[p + 2])
            : 0;
      }
    }
  }

  return { width, height, data: gray };
}

function rawBufferToGrayscale(
  bytes: Uint8Array,
  width: number,
  height: number,
  format: "raw-gray8" | "raw-rgb8" | "raw-rgba8",
): ComfyGrayscaleImage | null {
  const pixelCount = width * height;
  if (format === "raw-gray8") {
    if (bytes.length !== pixelCount) return null;
    return { width, height, data: bytes };
  }
  const stride = format === "raw-rgba8" ? 4 : 3;
  if (bytes.length !== pixelCount * stride) return null;
  const gray = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i += 1) {
    const off = i * stride;
    gray[i] = rgbToLuma(bytes[off], bytes[off + 1], bytes[off + 2]);
  }
  return { width, height, data: gray };
}

/**
 * Resolves a ComfyUI output artifact into an 8-bit grayscale buffer for
 * `ps_mask` / `ps_selection` placement. Prefers the bridge `raw-gray8` fast
 * path when available, falling back to decoding the cached/downloaded PNG.
 */
export async function resolveComfyGrayscaleBuffer(options: {
  remoteFile?: ComfyOutputArtifact["remoteFile"];
  fallbackUrl?: string;
  isCancelled?: CancelCheck;
}): Promise<ComfyGrayscaleImage | null> {
  const { remoteFile, fallbackUrl, isCancelled } = options;

  // 1. Fast path: raw-gray8 from bridge when server has rawOutputTransfer.
  if (remoteFile) {
    try {
      const config = await getComfyConnectionConfig();
      const caps = getCachedComfyCapabilities(config.baseUrl);
      if (caps?.rawOutputTransfer) {
        const downloaded = await getDefaultComfyUiClient().downloadOutput(
          config,
          remoteFile,
          { raw: "raw-gray8", caps, isCancelled, skipDataUrl: true },
        );
        if (downloaded.rawFormat && downloaded.width && downloaded.height) {
          const gray = rawBufferToGrayscale(
            downloaded.bytes,
            downloaded.width,
            downloaded.height,
            downloaded.rawFormat,
          );
          if (gray) return gray;
        }
      }
    } catch (error) {
      if (isCancelled?.()) throw error;
      console.warn(
        "[ComfyUI] Raw mask fast-path unavailable; falling back to PNG decode:",
        sanitizeLogValue(error),
      );
    }
  }

  // 2. Decode from local data URL / cached blob URL / HTTP fallback URL.
  if (fallbackUrl) {
    const parsedDataUrl = parseDataUrl(fallbackUrl);
    if (parsedDataUrl) {
      return decodePngToGrayscale(parsedDataUrl.bytes);
    }
    const { data } = await readImageBytes(fallbackUrl, { isCancelled });
    return decodePngToGrayscale(new Uint8Array(data));
  }

  // 3. Last resort: fetch via ComfyUI `/view` when no local URL is cached.
  if (remoteFile) {
    const config = await getComfyConnectionConfig();
    const downloaded = await getDefaultComfyUiClient().downloadOutput(
      config,
      remoteFile,
      { isCancelled },
    );
    return decodePngToGrayscale(downloaded.bytes);
  }

  return null;
}
