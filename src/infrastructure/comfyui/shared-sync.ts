import type { ComfyServerConfigState } from "../../core/types/comfyui";
import { os, uxp } from "../../globals";
import {
  getComfyUiConfigState,
  hasStoredComfyUiConfig,
  normalizeStoredComfyBaseUrl,
  saveComfyUiConfigState,
} from "../storage";
import { ComfyUiClient } from "./client";

export const SHARED_COMFY_SYNC_SCHEMA_VERSION = 1 as const;
export const SHARED_COMFY_SYNC_DIR_NAME = "HenjiAI-PS-Installer";
export const SHARED_COMFY_SYNC_FILE_NAME = "comfyui-sync.json";
export const DEFAULT_SHARED_SYNC_THROTTLE_MS = 3_000;
export const LOCAL_COMFY_PROBE_TIMEOUT_MS = 1_200;
export const DEFAULT_LOCAL_COMFY_PROBE_CANDIDATES = [
  "http://127.0.0.1:8188",
  "http://127.0.0.1:8000",
] as const;

export type SharedComfyUpdatedBy = "installer" | "ps-plugin";

export interface SharedComfySyncRecord {
  schemaVersion: typeof SHARED_COMFY_SYNC_SCHEMA_VERSION;
  endpoint?: string;
  endpointUpdatedAt?: number;
  autoEnableAt?: number;
  updatedBy?: SharedComfyUpdatedBy | string;
}

export interface SharedInstallerFileCandidate {
  parentDir: string;
  dirPath: string;
  filePath: string;
}

export type SharedComfySyncCandidate = SharedInstallerFileCandidate;

export interface SharedComfySyncFileAdapter {
  readText(): Promise<string | null>;
  writeText(content: string): Promise<void>;
}

export interface ReconcileSharedComfyResult {
  next: ComfyServerConfigState;
  changed: boolean;
  enabledChanged: boolean;
  endpointChanged: boolean;
  autoEnabled: boolean;
}

export interface SyncComfySharedResult extends ReconcileSharedComfyResult {
  found: boolean;
  config: ComfyServerConfigState;
  throttled?: boolean;
}

export interface ProbeLocalComfyResult {
  autoEnabled: boolean;
  baseUrl: string | null;
}

interface RuntimeSharedEntry {
  name?: string;
  nativePath?: string;
  isFile?: boolean;
  isFolder?: boolean;
  read?(options?: { format?: symbol }): Promise<string | ArrayBuffer>;
  write?(
    data: string | ArrayBuffer,
    options?: { format?: symbol; append?: boolean },
  ): Promise<number>;
}

interface RuntimeSharedFolder extends RuntimeSharedEntry {
  createFolder?(name: string): Promise<RuntimeSharedFolder>;
  createFile?(
    name: string,
    options?: { overwrite?: boolean },
  ): Promise<RuntimeSharedEntry>;
}

interface RuntimeSharedFileSystem {
  getDataFolder?(): Promise<RuntimeSharedFolder>;
  getEntryWithUrl?(url: string): Promise<RuntimeSharedEntry>;
}

const UXP_ROAMING_ROOT_RE = /^(.*)[\\/]+Adobe[\\/]+UXP[\\/]/i;

let testFileAdapterOverride: SharedComfySyncFileAdapter | null = null;
let testNowOverride: (() => number) | null = null;
let defaultUxpFileAdapter: SharedComfySyncFileAdapter | null = null;

let lastSharedSyncAt = 0;
let lastSharedSyncFound = false;
let sharedSyncInFlight: Promise<SyncComfySharedResult> | null = null;
let localProbeAttemptedThisSession = false;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPositiveTimestampMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function stripTrailingSlashes(rawPath: string): string {
  return rawPath.replace(/[\\/]+$/, "");
}

function joinForwardPath(base: string, ...parts: string[]): string {
  const cleanBase = stripTrailingSlashes(base.replace(/\\/g, "/"));
  const cleanParts = parts
    .map((p) => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
  if (!cleanBase) return cleanParts.join("/");
  return [cleanBase, ...cleanParts].join("/");
}

/**
 * Converts a native OS path to a UXP `file:/` URL with forward slashes and
 * RFC-safe percent-encoding for non-ASCII characters, spaces, `#`, `?`, etc.
 */
export function nativePathToUxpFileUrl(nativePath: string): string {
  const normalized = nativePath.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  const trimmed = normalized.replace(/^\/+/, "");
  const segments = trimmed
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment, index) => {
      if (index === 0 && /^[a-zA-Z]:$/.test(segment)) {
        return segment;
      }
      return encodeURIComponent(segment);
    });
  return `file:/${segments.join("/")}`;
}

/**
 * Extracts the OS roaming/application-support root from a UXP plugin data
 * folder nativePath (matching `^(.*)[\\/]+Adobe[\\/]+UXP[\\/]`).
 */
export function extractRoamingRootFromUxpDataPath(
  nativePath: string,
): string | null {
  const trimmed = nativePath.trim();
  if (!trimmed) return null;
  const match = UXP_ROAMING_ROOT_RE.exec(trimmed);
  if (!match) return null;
  const root = stripTrailingSlashes(match[1].trim());
  if (!root || /^[\\/]*$/.test(root)) return null;
  return root;
}

function dedupeKeyForPath(nativePath: string, isWindows: boolean): string {
  const normalized = stripTrailingSlashes(
    nativePath.replace(/\\/g, "/").replace(/\/{2,}/g, "/"),
  );
  return isWindows || /^[a-zA-Z]:\//.test(normalized)
    ? normalized.toLowerCase()
    : normalized;
}

function isSafeSharedFileName(fileName: string): boolean {
  const trimmed = fileName.trim();
  return (
    trimmed.length > 0 &&
    trimmed !== "." &&
    trimmed !== ".." &&
    !/[\\/]/.test(trimmed)
  );
}

function makeCandidate(
  parentDir: string,
  fileName: string,
): SharedInstallerFileCandidate {
  const normalizedParent = stripTrailingSlashes(parentDir.replace(/\\/g, "/"));
  const dirPath = joinForwardPath(normalizedParent, SHARED_COMFY_SYNC_DIR_NAME);
  const filePath = joinForwardPath(dirPath, fileName.trim());
  return {
    parentDir: normalizedParent,
    dirPath,
    filePath,
  };
}

/**
 * Resolves deduplicated candidate locations for a shared installer/plugin file
 * under `<UserConfigDir>/HenjiAI-PS-Installer/<fileName>`:
 * - Windows primary: `<homedir>/AppData/Roaming/HenjiAI-PS-Installer/<fileName>`
 * - macOS primary: `<homedir>/Library/Application Support/HenjiAI-PS-Installer/<fileName>`
 * - Secondary (deduplicated): `<roamingRoot>/HenjiAI-PS-Installer/<fileName>`
 *   derived from `localFileSystem.getDataFolder().nativePath` (portable PS / redirected roaming).
 */
export function resolveSharedInstallerFileCandidates(
  env: {
    platform?: string;
    homedir?: string;
    dataFolderNativePath?: string;
  },
  fileName: string,
): SharedInstallerFileCandidate[] {
  if (!isSafeSharedFileName(fileName)) return [];

  const platform = (env.platform ?? "").trim().toLowerCase();
  const homedir = (env.homedir ?? "").trim();
  const dataFolderNativePath = (env.dataFolderNativePath ?? "").trim();
  const isMac = platform === "darwin" || platform.startsWith("mac");
  const isWindows =
    !isMac &&
    (platform === "win32" ||
      platform.startsWith("win") ||
      /^[a-zA-Z]:[\\/]/.test(homedir) ||
      /^[a-zA-Z]:[\\/]/.test(dataFolderNativePath));

  const candidates: SharedInstallerFileCandidate[] = [];
  const seen = new Set<string>();

  const addIfUnique = (parentDir: string | null | undefined) => {
    if (!parentDir || !parentDir.trim()) return;
    const candidate = makeCandidate(parentDir, fileName);
    const key = dedupeKeyForPath(candidate.filePath, isWindows);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };

  if (homedir) {
    if (isWindows) {
      addIfUnique(joinForwardPath(homedir, "AppData", "Roaming"));
    } else if (isMac) {
      addIfUnique(joinForwardPath(homedir, "Library", "Application Support"));
    }
  }

  if (dataFolderNativePath) {
    const roamingRoot = extractRoamingRootFromUxpDataPath(dataFolderNativePath);
    if (roamingRoot) {
      addIfUnique(roamingRoot);
    }
  }

  return candidates;
}

/**
 * Resolves deduplicated candidate locations for `comfyui-sync.json`.
 */
export function resolveSharedComfySyncCandidates(env: {
  platform?: string;
  homedir?: string;
  dataFolderNativePath?: string;
}): SharedComfySyncCandidate[] {
  return resolveSharedInstallerFileCandidates(env, SHARED_COMFY_SYNC_FILE_NAME);
}

/**
 * Parses and validates `comfyui-sync.json`. Only accepts schemaVersion 1 and
 * non-sensitive metadata; invalid or credential-bearing endpoints are dropped.
 */
export function parseSharedComfySyncJson(
  raw: string,
): SharedComfySyncRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.schemaVersion !== SHARED_COMFY_SYNC_SCHEMA_VERSION) return null;

  let endpoint: string | undefined;
  let endpointUpdatedAt: number | undefined;
  if (typeof parsed.endpoint === "string" && parsed.endpoint.trim()) {
    const normalized = normalizeStoredComfyBaseUrl(parsed.endpoint);
    if (normalized) {
      endpoint = normalized;
      endpointUpdatedAt = readPositiveTimestampMs(parsed.endpointUpdatedAt);
    }
  }

  const autoEnableAt = readPositiveTimestampMs(parsed.autoEnableAt);
  const updatedBy =
    typeof parsed.updatedBy === "string" && parsed.updatedBy.trim()
      ? parsed.updatedBy.trim()
      : undefined;

  if (!endpoint && autoEnableAt === undefined) {
    return null;
  }

  return {
    schemaVersion: SHARED_COMFY_SYNC_SCHEMA_VERSION,
    ...(endpoint ? { endpoint } : {}),
    ...(endpoint && endpointUpdatedAt !== undefined ? { endpointUpdatedAt } : {}),
    ...(autoEnableAt !== undefined ? { autoEnableAt } : {}),
    ...(updatedBy ? { updatedBy } : {}),
  };
}

/**
 * Serializes strictly allowlisted non-sensitive metadata fields so secrets
 * (API keys or bearer tokens) can never be written into `comfyui-sync.json`.
 */
export function serializeSharedComfySyncRecord(
  record: SharedComfySyncRecord,
): string {
  const endpoint =
    typeof record.endpoint === "string"
      ? (normalizeStoredComfyBaseUrl(record.endpoint) ?? undefined)
      : undefined;
  const endpointUpdatedAt = endpoint
    ? readPositiveTimestampMs(record.endpointUpdatedAt)
    : undefined;
  const autoEnableAt = readPositiveTimestampMs(record.autoEnableAt);
  const updatedBy =
    typeof record.updatedBy === "string" && record.updatedBy.trim()
      ? record.updatedBy.trim()
      : undefined;

  const payload: SharedComfySyncRecord = {
    schemaVersion: SHARED_COMFY_SYNC_SCHEMA_VERSION,
    ...(endpoint ? { endpoint } : {}),
    ...(endpointUpdatedAt !== undefined ? { endpointUpdatedAt } : {}),
    ...(autoEnableAt !== undefined ? { autoEnableAt } : {}),
    ...(updatedBy ? { updatedBy } : {}),
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * Pure state-machine reconciliation between local PS plugin ComfyUI state and
 * the shared installer/plugin sync record:
 * 1. Endpoint LWW merge when shared endpoint is valid and newer.
 * 2. Auto-enable only on unseen `autoEnableAt`, while strictly respecting a
 *    newer or equal explicit user disable in Photoshop UI.
 */
export function reconcileSharedComfyConfig(
  local: ComfyServerConfigState,
  shared: SharedComfySyncRecord | null,
): ReconcileSharedComfyResult {
  const next: ComfyServerConfigState = { ...local };
  if (!shared || shared.schemaVersion !== SHARED_COMFY_SYNC_SCHEMA_VERSION) {
    return {
      next,
      changed: false,
      enabledChanged: false,
      endpointChanged: false,
      autoEnabled: false,
    };
  }

  let changed = false;
  let enabledChanged = false;
  let endpointChanged = false;
  let autoEnabled = false;

  // 1. LWW endpoint merge (defensively re-validating endpoint URL).
  const normalizedEndpoint =
    typeof shared.endpoint === "string"
      ? normalizeStoredComfyBaseUrl(shared.endpoint)
      : null;
  const sharedEndpointUpdatedAt = readPositiveTimestampMs(
    shared.endpointUpdatedAt,
  );
  if (
    normalizedEndpoint &&
    sharedEndpointUpdatedAt !== undefined &&
    sharedEndpointUpdatedAt > (local.endpointUpdatedAt ?? 0)
  ) {
    if (normalizedEndpoint !== next.baseUrl) {
      endpointChanged = true;
    }
    next.baseUrl = normalizedEndpoint;
    next.endpointUpdatedAt = sharedEndpointUpdatedAt;
    changed = true;
  }

  // 2. Auto-enable state machine (never overrides a newer/equal manual disable).
  const sharedAutoEnableAt = readPositiveTimestampMs(shared.autoEnableAt);
  if (
    sharedAutoEnableAt !== undefined &&
    sharedAutoEnableAt > (local.appliedAutoEnableAt ?? 0)
  ) {
    const userManuallyDisabled =
      local.enabledByUser === true && local.enabled === false;
    const newerThanUserDisable =
      sharedAutoEnableAt > (local.enabledUpdatedAt ?? 0);

    if (!userManuallyDisabled || newerThanUserDisable) {
      if (!next.enabled) {
        next.enabled = true;
        enabledChanged = true;
        autoEnabled = true;
      }
    }
    // Always record appliedAutoEnableAt without touching enabledByUser so older
    // signals are not re-evaluated on subsequent polls.
    next.appliedAutoEnableAt = sharedAutoEnableAt;
    changed = true;
  }

  return {
    next,
    changed,
    enabledChanged,
    endpointChanged,
    autoEnabled,
  };
}

function getUxpSharedFileSystem(): RuntimeSharedFileSystem | undefined {
  try {
    return uxp?.storage?.localFileSystem as unknown as
      | RuntimeSharedFileSystem
      | undefined;
  } catch {
    return undefined;
  }
}

function getUxpUtf8Format(): symbol | undefined {
  try {
    return (uxp?.storage?.formats as unknown as { utf8?: symbol } | undefined)
      ?.utf8;
  } catch {
    return undefined;
  }
}

/**
 * Resolves runtime candidate paths for a shared installer/plugin file using
 * UXP `os` metadata and `localFileSystem.getDataFolder().nativePath`.
 */
export async function resolveRuntimeSharedInstallerFileCandidates(
  fileName: string,
  fs?: RuntimeSharedFileSystem,
): Promise<SharedInstallerFileCandidate[]> {
  const effectiveFs = fs ?? getUxpSharedFileSystem();
  let platform: string | undefined;
  let homedir: string | undefined;
  try {
    platform = typeof os?.platform === "function" ? os.platform() : undefined;
  } catch {
    platform = undefined;
  }
  try {
    homedir = typeof os?.homedir === "function" ? os.homedir() : undefined;
  } catch {
    homedir = undefined;
  }

  let dataFolderNativePath: string | undefined;
  if (typeof effectiveFs?.getDataFolder === "function") {
    try {
      const dataFolder = await effectiveFs.getDataFolder();
      if (typeof dataFolder?.nativePath === "string") {
        dataFolderNativePath = dataFolder.nativePath;
      }
    } catch {
      dataFolderNativePath = undefined;
    }
  }

  return resolveSharedInstallerFileCandidates(
    {
      platform,
      homedir,
      dataFolderNativePath,
    },
    fileName,
  );
}

/**
 * Reads the first non-empty UTF-8 text file found across resolved shared
 * installer/plugin candidate paths. Never throws on host FS failures.
 */
export async function readSharedInstallerFileText(
  fileName: string,
): Promise<string | null> {
  try {
    if (!isSafeSharedFileName(fileName)) return null;
    const fs = getUxpSharedFileSystem();
    if (!fs || typeof fs.getEntryWithUrl !== "function") return null;
    const candidates = await resolveRuntimeSharedInstallerFileCandidates(
      fileName,
      fs,
    );
    const utf8 = getUxpUtf8Format();
    for (const candidate of candidates) {
      try {
        const entry = await fs.getEntryWithUrl(
          nativePathToUxpFileUrl(candidate.filePath),
        );
        if (!entry?.isFile || typeof entry.read !== "function") continue;
        const content = await entry.read(
          utf8 !== undefined ? { format: utf8 } : undefined,
        );
        if (typeof content === "string" && content.trim().length > 0) {
          return content;
        }
      } catch {
        // Try next candidate silently.
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveRuntimeCandidates(
  fs: RuntimeSharedFileSystem | undefined,
): Promise<SharedComfySyncCandidate[]> {
  return resolveRuntimeSharedInstallerFileCandidates(
    SHARED_COMFY_SYNC_FILE_NAME,
    fs,
  );
}

async function ensureSyncFolder(
  fs: RuntimeSharedFileSystem,
  candidate: SharedComfySyncCandidate,
): Promise<RuntimeSharedFolder | null> {
  if (typeof fs.getEntryWithUrl !== "function") return null;

  try {
    const existing = await fs.getEntryWithUrl(
      nativePathToUxpFileUrl(candidate.dirPath),
    );
    if (existing?.isFolder) {
      return existing as RuntimeSharedFolder;
    }
  } catch {
    // Directory does not exist yet; create it under parentDir below.
  }

  try {
    const parent = await fs.getEntryWithUrl(
      nativePathToUxpFileUrl(candidate.parentDir),
    );
    if (!parent?.isFolder) return null;
    const parentFolder = parent as RuntimeSharedFolder;
    if (typeof parentFolder.createFolder !== "function") return null;
    try {
      return await parentFolder.createFolder(SHARED_COMFY_SYNC_DIR_NAME);
    } catch {
      const retry = await fs.getEntryWithUrl(
        nativePathToUxpFileUrl(candidate.dirPath),
      );
      return retry?.isFolder ? (retry as RuntimeSharedFolder) : null;
    }
  } catch {
    return null;
  }
}

/**
 * UXP `localFileSystem.getEntryWithUrl` adapter for `comfyui-sync.json`.
 * All I/O errors degrade silently so plugin startup is never blocked.
 */
export function createUxpSharedComfySyncFileAdapter(): SharedComfySyncFileAdapter {
  let lastReadCandidateFilePath: string | null = null;

  return {
    async readText(): Promise<string | null> {
      try {
        const fs = getUxpSharedFileSystem();
        if (!fs || typeof fs.getEntryWithUrl !== "function") return null;
        const candidates = await resolveRuntimeCandidates(fs);
        const utf8 = getUxpUtf8Format();
        for (const candidate of candidates) {
          try {
            const entry = await fs.getEntryWithUrl(
              nativePathToUxpFileUrl(candidate.filePath),
            );
            if (!entry?.isFile || typeof entry.read !== "function") continue;
            const content = await entry.read(
              utf8 !== undefined ? { format: utf8 } : undefined,
            );
            if (typeof content === "string" && content.trim().length > 0) {
              lastReadCandidateFilePath = candidate.filePath;
              return content;
            }
          } catch {
            // Try next candidate silently.
          }
        }
        return null;
      } catch {
        return null;
      }
    },

    async writeText(content: string): Promise<void> {
      try {
        const fs = getUxpSharedFileSystem();
        if (!fs || typeof fs.getEntryWithUrl !== "function") return;
        const candidates = await resolveRuntimeCandidates(fs);
        if (candidates.length === 0) return;

        // Prefer the previously readable candidate if multiple distinct paths exist.
        const ordered = lastReadCandidateFilePath
          ? [
              ...candidates.filter(
                (c) => c.filePath === lastReadCandidateFilePath,
              ),
              ...candidates.filter(
                (c) => c.filePath !== lastReadCandidateFilePath,
              ),
            ]
          : candidates;

        const utf8 = getUxpUtf8Format();
        for (const candidate of ordered) {
          try {
            const folder = await ensureSyncFolder(fs, candidate);
            if (!folder || typeof folder.createFile !== "function") continue;
            const file = await folder.createFile(SHARED_COMFY_SYNC_FILE_NAME, {
              overwrite: true,
            });
            if (!file || typeof file.write !== "function") continue;
            await file.write(
              content,
              utf8 !== undefined ? { format: utf8 } : undefined,
            );
            lastReadCandidateFilePath = candidate.filePath;
            return;
          } catch {
            // Try next candidate silently.
          }
        }
      } catch {
        // Best-effort write; swallow all host FS errors.
      }
    },
  };
}

/** In-memory adapter for deterministic unit tests. */
export function createMemorySharedComfySyncFileAdapter(
  initialText: string | null = null,
): SharedComfySyncFileAdapter & { getText(): string | null } {
  let current: string | null = initialText;
  return {
    async readText(): Promise<string | null> {
      return current;
    },
    async writeText(content: string): Promise<void> {
      current = content;
    },
    getText(): string | null {
      return current;
    },
  };
}

function getEffectiveFileAdapter(
  override?: SharedComfySyncFileAdapter,
): SharedComfySyncFileAdapter {
  if (override) return override;
  if (testFileAdapterOverride) return testFileAdapterOverride;
  if (!defaultUxpFileAdapter) {
    defaultUxpFileAdapter = createUxpSharedComfySyncFileAdapter();
  }
  return defaultUxpFileAdapter;
}

function getCurrentTimeMs(override?: () => number): number {
  return (override ?? testNowOverride ?? Date.now)();
}

/** Test-only injection seam for deterministic shared-sync tests. */
export function configureSharedComfySyncForTests(overrides: {
  fileAdapter?: SharedComfySyncFileAdapter | null;
  now?: (() => number) | null;
}): void {
  if ("fileAdapter" in overrides) {
    testFileAdapterOverride = overrides.fileAdapter ?? null;
  }
  if ("now" in overrides) {
    testNowOverride = overrides.now ?? null;
  }
}

export function resetSharedComfySyncForTests(): void {
  testFileAdapterOverride = null;
  testNowOverride = null;
  defaultUxpFileAdapter = null;
  lastSharedSyncAt = 0;
  lastSharedSyncFound = false;
  sharedSyncInFlight = null;
  localProbeAttemptedThisSession = false;
}

/**
 * Reads `comfyui-sync.json` (throttled ~3s by default) and reconciles local
 * ComfyUI configuration in place. Never throws on disk or parse failures.
 */
export async function syncComfyConfigFromSharedFile(
  options: {
    force?: boolean;
    minIntervalMs?: number;
    fileAdapter?: SharedComfySyncFileAdapter;
    now?: () => number;
  } = {},
): Promise<SyncComfySharedResult> {
  const nowMs = getCurrentTimeMs(options.now);
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_SHARED_SYNC_THROTTLE_MS;

  if (
    !options.force &&
    lastSharedSyncAt > 0 &&
    nowMs - lastSharedSyncAt < minIntervalMs
  ) {
    const current = getComfyUiConfigState();
    return {
      found: lastSharedSyncFound,
      next: current,
      config: current,
      changed: false,
      enabledChanged: false,
      endpointChanged: false,
      autoEnabled: false,
      throttled: true,
    };
  }

  if (sharedSyncInFlight && !options.fileAdapter) {
    return sharedSyncInFlight;
  }

  const run = (async (): Promise<SyncComfySharedResult> => {
    const adapter = getEffectiveFileAdapter(options.fileAdapter);
    let rawText: string | null = null;
    try {
      rawText = await adapter.readText();
    } catch {
      rawText = null;
    }

    lastSharedSyncAt = getCurrentTimeMs(options.now);
    const shared = rawText ? parseSharedComfySyncJson(rawText) : null;
    lastSharedSyncFound = shared !== null;

    const current = getComfyUiConfigState();
    if (!shared) {
      return {
        found: false,
        next: current,
        config: current,
        changed: false,
        enabledChanged: false,
        endpointChanged: false,
        autoEnabled: false,
      };
    }

    const reconciled = reconcileSharedComfyConfig(current, shared);
    let persisted = current;
    if (reconciled.changed) {
      try {
        persisted = saveComfyUiConfigState(reconciled.next);
      } catch {
        persisted = current;
      }
    }

    return {
      found: true,
      ...reconciled,
      config: persisted,
    };
  })();

  if (!options.fileAdapter) {
    sharedSyncInFlight = run;
  }
  try {
    return await run;
  } finally {
    if (sharedSyncInFlight === run) {
      sharedSyncInFlight = null;
    }
  }
}

/**
 * Best-effort write-back of a user-updated ComfyUI base URL from PS plugin to
 * `comfyui-sync.json`, preserving any existing `autoEnableAt` timestamp.
 */
export async function writeSharedComfyEndpoint(
  baseUrl: string,
  updatedAt?: number,
  options: {
    fileAdapter?: SharedComfySyncFileAdapter;
    now?: () => number;
  } = {},
): Promise<boolean> {
  const normalized = normalizeStoredComfyBaseUrl(baseUrl);
  if (!normalized) return false;

  const ts =
    readPositiveTimestampMs(updatedAt) ??
    Math.floor(getCurrentTimeMs(options.now));
  const adapter = getEffectiveFileAdapter(options.fileAdapter);

  try {
    let existing: SharedComfySyncRecord | null = null;
    try {
      const raw = await adapter.readText();
      if (raw) {
        existing = parseSharedComfySyncJson(raw);
      }
    } catch {
      existing = null;
    }

    const nextRecord: SharedComfySyncRecord = {
      schemaVersion: SHARED_COMFY_SYNC_SCHEMA_VERSION,
      endpoint: normalized,
      endpointUpdatedAt: ts,
      ...(existing?.autoEnableAt !== undefined
        ? { autoEnableAt: existing.autoEnableAt }
        : {}),
      updatedBy: "ps-plugin",
    };

    await adapter.writeText(serializeSharedComfySyncRecord(nextRecord));
    return true;
  } catch {
    return false;
  }
}

async function probeSingleLocalCandidate(
  client: ComfyUiClient,
  baseUrl: string,
  timeoutMs: number,
): Promise<string | null> {
  const normalized = normalizeStoredComfyBaseUrl(baseUrl);
  if (!normalized) return null;
  try {
    const caps = await client.probeCapabilities(
      { baseUrl: normalized },
      { timeoutMs },
    );
    if (!caps.bridgeAvailable || !caps.workflowSync) {
      return null;
    }
    const workflows = await client.listRemoteWorkflows(
      { baseUrl: normalized },
      { timeoutMs },
    );
    if (!Array.isArray(workflows) || workflows.length === 0) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

/**
 * One-shot fallback auto-enable probe for pure first-run state when no shared
 * installer file exists. Concurrently probes localhost candidates (1200ms) and
 * only enables ComfyUI when `ComfyUI-Henjicc` bridge + workflowSync are active
 * AND at least one remote workflow is available, re-verifying that the user
 * did not manually write `comfyui_config` during the probe.
 */
export async function probeLocalComfyAutoEnable(
  options: {
    candidates?: readonly string[];
    timeoutMs?: number;
    client?: ComfyUiClient;
    fileAdapter?: SharedComfySyncFileAdapter;
    sharedFileFound?: boolean;
    onAutoEnabled?: (baseUrl: string) => Promise<void> | void;
  } = {},
): Promise<ProbeLocalComfyResult> {
  if (localProbeAttemptedThisSession) {
    return { autoEnabled: false, baseUrl: null };
  }
  if (hasStoredComfyUiConfig()) {
    localProbeAttemptedThisSession = true;
    return { autoEnabled: false, baseUrl: null };
  }

  if (options.sharedFileFound === true) {
    return { autoEnabled: false, baseUrl: null };
  }
  if (options.sharedFileFound === undefined) {
    try {
      const raw = await getEffectiveFileAdapter(options.fileAdapter).readText();
      if (raw && parseSharedComfySyncJson(raw) !== null) {
        return { autoEnabled: false, baseUrl: null };
      }
    } catch {
      // Treat unreadable shared file as absent for fallback probe.
    }
  }

  localProbeAttemptedThisSession = true;

  const candidates =
    options.candidates ?? DEFAULT_LOCAL_COMFY_PROBE_CANDIDATES;
  const timeoutMs = options.timeoutMs ?? LOCAL_COMFY_PROBE_TIMEOUT_MS;
  const client = options.client ?? new ComfyUiClient();

  const probeResults = await Promise.all(
    candidates.map((url) => probeSingleLocalCandidate(client, url, timeoutMs)),
  );
  const matchedUrl = probeResults.find((url): url is string => url !== null);
  if (!matchedUrl) {
    return { autoEnabled: false, baseUrl: null };
  }

  // Re-check before persisting: never clobber user edits made while probing.
  if (hasStoredComfyUiConfig()) {
    return { autoEnabled: false, baseUrl: null };
  }

  try {
    saveComfyUiConfigState(
      { enabled: true, baseUrl: matchedUrl },
      { touchEndpointUpdatedAt: false },
    );
  } catch {
    return { autoEnabled: false, baseUrl: null };
  }

  try {
    await options.onAutoEnabled?.(matchedUrl);
  } catch {
    // Best-effort refresh callback after auto-enable.
  }

  return { autoEnabled: true, baseUrl: matchedUrl };
}
