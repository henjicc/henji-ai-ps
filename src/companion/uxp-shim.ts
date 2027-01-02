import { version as PLUGIN_VERSION } from "../../package.json";
import {
  base64ToUint8Array,
  uint8ArrayToBase64,
} from "../infrastructure/comfyui/png-encoder";
import type {
  DesktopBridgeStatus,
  DesktopFsEntryInfo,
  DesktopInitInfo,
  DesktopPrefSyncDiff,
  MyGoBridge,
} from "./types";

const FORMAT_UTF8 = Symbol("utf8");
const FORMAT_BINARY = Symbol("binary");

function toBytes(data: string | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (typeof data === "string") {
    return new TextEncoder().encode(data);
  }
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

class DesktopFsEntry {
  readonly name: string;
  readonly nativePath: string;
  readonly isFile: boolean;
  readonly isFolder: boolean;
  private cachedSize: number | null;
  private readonly bridge: MyGoBridge;

  constructor(bridge: MyGoBridge, info: DesktopFsEntryInfo) {
    this.bridge = bridge;
    this.name = info.name;
    this.nativePath = info.nativePath;
    this.isFile = info.isFile;
    this.isFolder = info.isFolder;
    this.cachedSize =
      typeof info.size === "number" && Number.isFinite(info.size) && info.size >= 0
        ? info.size
        : null;
  }

  async getMetadata(): Promise<{ size: number }> {
    if (this.cachedSize !== null && this.isFile) {
      return { size: this.cachedSize };
    }
    const st = await this.bridge.call<DesktopFsEntryInfo>(
      "DesktopHost.FsStat",
      this.nativePath,
    );
    this.cachedSize = st.size;
    return { size: st.size };
  }

  async read(options?: { format?: symbol }): Promise<string | ArrayBuffer> {
    if (options?.format === FORMAT_BINARY) {
      const nativeFs = (
        globalThis as {
          __HENJI_NATIVE_FS__?: { readBinary: (p: string) => Promise<Uint8Array> };
        }
      ).__HENJI_NATIVE_FS__;
      const bytes = nativeFs
        ? await nativeFs.readBinary(this.nativePath)
        : base64ToUint8Array(
            await this.bridge.call<string>(
              "DesktopHost.FsReadBinary",
              this.nativePath,
            ),
          );
      return bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
    }
    return this.bridge.call<string>("DesktopHost.FsReadText", this.nativePath);
  }

  async write(
    data: string | ArrayBuffer | ArrayBufferView,
    options?: { format?: symbol; append?: boolean },
  ): Promise<number> {
    const append = Boolean(options?.append);
    if (options?.format === FORMAT_BINARY || typeof data !== "string") {
      const bytes = toBytes(data);
      const nativeFs = (
        globalThis as {
          __HENJI_NATIVE_FS__?: {
            writeBinary: (
              p: string,
              b: Uint8Array,
              a?: boolean,
            ) => Promise<void>;
          };
        }
      ).__HENJI_NATIVE_FS__;
      if (nativeFs) {
        await nativeFs.writeBinary(this.nativePath, bytes, append);
      } else {
        await this.bridge.call<void>(
          "DesktopHost.FsWriteBinary",
          this.nativePath,
          uint8ArrayToBase64(bytes),
          append,
        );
      }
      this.cachedSize = append
        ? (this.cachedSize !== null ? this.cachedSize + bytes.byteLength : null)
        : bytes.byteLength;
      return bytes.byteLength;
    }
    await this.bridge.call<void>(
      "DesktopHost.FsWriteText",
      this.nativePath,
      data,
      append,
    );
    const writtenBytes = new TextEncoder().encode(data).byteLength;
    this.cachedSize = append
      ? (this.cachedSize !== null ? this.cachedSize + writtenBytes : null)
      : writtenBytes;
    return data.length;
  }

  async delete(): Promise<number> {
    await this.bridge.call<void>("DesktopHost.FsDelete", this.nativePath);
    return 0;
  }

  async getEntries(): Promise<DesktopFsEntry[]> {
    const list = await this.bridge.call<DesktopFsEntryInfo[]>(
      "DesktopHost.FsList",
      this.nativePath,
    );
    return (list ?? []).map((item) => new DesktopFsEntry(this.bridge, item));
  }

  async getEntry(name: string): Promise<DesktopFsEntry> {
    const sep = this.nativePath.includes("\\") ? "\\" : "/";
    const child = `${this.nativePath.replace(/[\\/]+$/, "")}${sep}${name.replace(/^[\\/]+/, "")}`;
    const info = await this.bridge.call<DesktopFsEntryInfo>(
      "DesktopHost.FsStat",
      child,
    );
    return new DesktopFsEntry(this.bridge, info);
  }

  async createFile(
    name: string,
    options?: { overwrite?: boolean },
  ): Promise<DesktopFsEntry> {
    const info = await this.bridge.call<DesktopFsEntryInfo>(
      "DesktopHost.FsCreateFile",
      this.nativePath,
      name,
      options?.overwrite !== false,
    );
    return new DesktopFsEntry(this.bridge, info);
  }

  async createFolder(name: string): Promise<DesktopFsEntry> {
    const info = await this.bridge.call<DesktopFsEntryInfo>(
      "DesktopHost.FsMkdir",
      this.nativePath,
      name,
    );
    return new DesktopFsEntry(this.bridge, info);
  }
}

export interface ExternalPrefsSyncResult {
  changed: boolean;
  changedKeys: string[];
  removedKeys: string[];
  invalidatedSecrets?: string[];
}

export interface ExternalPrefsRefreshCallbacks {
  extensionsReloaded?: boolean;
  onModelAvailabilityChange: () => void;
  onBroadcastSnapshot: () => void;
  onHydrateExtensions?: () => void;
  onLanguageChange?: () => void;
}

const MODEL_REFRESH_EXACT_KEYS = new Set([
  "hidden_models",
  "hidden_models_preset_version",
  "shown_extension_models",
  "default_model",
  "default_edit_model",
  "default_gen_model",
  "erase_model_id",
  "comfyui_config",
  "runninghub_site",
]);

/** Dispatch targeted UI refresh callbacks based on which pref keys changed externally. */
export function dispatchExternalPrefsRefresh(
  syncResult: ExternalPrefsSyncResult,
  callbacks: ExternalPrefsRefreshCallbacks,
): void {
  if (!syncResult.changed) return;
  const allKeys = [...syncResult.changedKeys, ...syncResult.removedKeys];
  const invalidatedSecrets = syncResult.invalidatedSecrets ?? [];
  if (allKeys.length === 0 && invalidatedSecrets.length === 0) return;

  let needsModelRefresh = false;
  let needsExtensionHydrate = false;
  let needsLanguageSync = false;

  for (const key of allKeys) {
    if (
      MODEL_REFRESH_EXACT_KEYS.has(key) ||
      key.startsWith("provider_enabled_")
    ) {
      needsModelRefresh = true;
    }
    if (key.startsWith("ext_cfg_")) {
      needsExtensionHydrate = true;
    }
    if (key === "ui_language") {
      needsLanguageSync = true;
    }
  }
  for (const secretKey of invalidatedSecrets) {
    if (
      secretKey.startsWith("api_key_") ||
      secretKey.startsWith("llm_api_key_")
    ) {
      needsModelRefresh = true;
    }
  }

  if (needsLanguageSync) {
    callbacks.onLanguageChange?.();
  }
  if (needsModelRefresh) {
    callbacks.onModelAvailabilityChange();
  }
  if (needsExtensionHydrate && !callbacks.extensionsReloaded) {
    callbacks.onHydrateExtensions?.();
  }
  callbacks.onBroadcastSnapshot();
}

export interface DesktopUxpController {
  uxp: Record<string, unknown>;
  os: Record<string, unknown>;
  updateHostVersion: (status: DesktopBridgeStatus) => void;
  flushPrefs: () => Promise<void>;
  syncExternalPrefs: () => Promise<ExternalPrefsSyncResult>;
}

export function createDesktopUxpAndOs(
  bridge: MyGoBridge,
  init: DesktopInitInfo,
): DesktopUxpController {
  const prefMap = new Map<string, string>(Object.entries(init.prefs ?? {}));
  // Serialize all preference writes onto one FIFO chain so `clear()` followed immediately
  // by `setItem("henji_last_reset_at", ...)` can never reorder on the Go IPC side.
  // When idle, start the first op synchronously so single writes incur zero microtask lag.
  let prefWriteChain: Promise<void> = Promise.resolve();
  let prefWritesPending = 0;
  let activePollDirtyKeys: Set<string> | null = null;
  let activePollCleared = false;
  let activePollDirtySecrets: Set<string> | null = null;
  let activePollClearedSecrets = false;
  let inFlightPrefPoll: Promise<ExternalPrefsSyncResult> | null = null;
  const enqueuePrefWrite = (op: () => Promise<unknown>, label: string): void => {
    const startNow = prefWritesPending === 0;
    prefWritesPending += 1;
    const run = startNow ? Promise.resolve().then(() => undefined) : prefWriteChain;
    const next = startNow
      ? Promise.resolve(op())
      : run.then(() => op());
    prefWriteChain = next
      .then(
        () => undefined,
        (err) => {
          console.warn(`[Companion] ${label} failed:`, err);
        },
      )
      .finally(() => {
        prefWritesPending -= 1;
      });
  };

  const localStorage = {
    get length(): number {
      return prefMap.size;
    },
    key(index: number): string | null {
      const keys = Array.from(prefMap.keys());
      return index >= 0 && index < keys.length ? keys[index] : null;
    },
    getItem(key: string): string | null {
      return prefMap.has(key) ? (prefMap.get(key) ?? null) : null;
    },
    setItem(key: string, value: string): void {
      const str = String(value);
      prefMap.set(key, str);
      activePollDirtyKeys?.add(key);
      enqueuePrefWrite(() => bridge.call("DesktopHost.PrefSet", key, str), "PrefSet");
    },
    removeItem(key: string): void {
      prefMap.delete(key);
      activePollDirtyKeys?.add(key);
      enqueuePrefWrite(() => bridge.call("DesktopHost.PrefRemove", key), "PrefRemove");
    },
    clear(): void {
      prefMap.clear();
      if (activePollDirtyKeys) {
        activePollCleared = true;
      }
      enqueuePrefWrite(() => bridge.call("DesktopHost.PrefClear"), "PrefClear");
    },
  };

  // In-memory read-through cache for OS credential store: buildHostSnapshot() queries
  // ~15-20 provider keys on every Photoshop state event; caching avoids repeated LSASS
  // CredReadW + IPC round-trips while staying strictly coherent across serialized writes.
  const secretCache = new Map<string, Uint8Array | null>();
  const inFlightSecretGets = new Map<string, Promise<Uint8Array | null>>();
  let secretWriteChain: Promise<void> = Promise.resolve();
  let secretVersion = 0;

  const enqueueSecretWrite = <T>(op: () => Promise<T>): Promise<T> => {
    const next = secretWriteChain.then(op, op);
    secretWriteChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const secureStorage = {
    async getItem(key: string): Promise<Uint8Array | null> {
      if (secretCache.has(key)) {
        const cached = secretCache.get(key) ?? null;
        return cached ? new Uint8Array(cached) : null;
      }
      const existing = inFlightSecretGets.get(key);
      if (existing) {
        const res = await existing;
        return res ? new Uint8Array(res) : null;
      }
      const startVersion = secretVersion;
      const promise = bridge
        .call<string>("DesktopHost.SecretGet", key)
        .then((b64) => {
          const decoded = b64 ? base64ToUint8Array(b64) : null;
          if (secretVersion === startVersion) {
            secretCache.set(key, decoded);
          }
          return decoded;
        })
        .finally(() => {
          if (inFlightSecretGets.get(key) === promise) {
            inFlightSecretGets.delete(key);
          }
        });
      inFlightSecretGets.set(key, promise);
      const res = await promise;
      return res ? new Uint8Array(res) : null;
    },
    async setItem(key: string, value: Uint8Array): Promise<void> {
      const snapshot = new Uint8Array(value);
      activePollDirtySecrets?.add(key);
      return enqueueSecretWrite(async () => {
        secretVersion += 1;
        inFlightSecretGets.delete(key);
        await bridge.call<void>(
          "DesktopHost.SecretSet",
          key,
          uint8ArrayToBase64(snapshot),
        );
        secretVersion += 1;
        secretCache.set(key, snapshot);
      });
    },
    async removeItem(key: string): Promise<void> {
      activePollDirtySecrets?.add(key);
      return enqueueSecretWrite(async () => {
        secretVersion += 1;
        inFlightSecretGets.delete(key);
        await bridge.call<void>("DesktopHost.SecretRemove", key);
        secretVersion += 1;
        secretCache.set(key, null);
      });
    },
    async clear(): Promise<void> {
      if (activePollDirtySecrets) {
        activePollClearedSecrets = true;
      }
      return enqueueSecretWrite(async () => {
        secretVersion += 1;
        inFlightSecretGets.clear();
        await bridge.call<void>("DesktopHost.SecretClear");
        secretVersion += 1;
        secretCache.clear();
      });
    },
  };

  const dataFolder = new DesktopFsEntry(bridge, {
    name: "data",
    nativePath: init.dataDir,
    isFile: false,
    isFolder: true,
    size: 0,
  });
  const tempFolder = new DesktopFsEntry(bridge, {
    name: "temp",
    nativePath: init.tempDir,
    isFile: false,
    isFolder: true,
    size: 0,
  });

  const localFileSystem = {
    async getDataFolder(): Promise<DesktopFsEntry> {
      return dataFolder;
    },
    async getTemporaryFolder(): Promise<DesktopFsEntry> {
      return tempFolder;
    },
    async getEntryWithUrl(url: string): Promise<DesktopFsEntry> {
      const info = await bridge.call<DesktopFsEntryInfo>(
        "DesktopHost.FsResolveEntry",
        url,
      );
      return new DesktopFsEntry(bridge, info);
    },
    async getFileForOpening(options?: {
      types?: string[];
      allowMultiple?: boolean;
    }): Promise<DesktopFsEntry | DesktopFsEntry[] | null> {
      const allowMultiple = Boolean(options?.allowMultiple);
      const list = await bridge.call<DesktopFsEntryInfo[] | null>(
        "DesktopHost.DialogOpenFiles",
        allowMultiple,
        options?.types ?? [],
      );
      if (!list || list.length === 0) return null;
      const entries = list.map((info) => new DesktopFsEntry(bridge, info));
      return allowMultiple ? entries : entries[0];
    },
    async getFileForSaving(
      suggestedName: string,
      options?: { types?: string[] },
    ): Promise<DesktopFsEntry | null> {
      const info = await bridge.call<DesktopFsEntryInfo | null>(
        "DesktopHost.DialogSaveFile",
        suggestedName,
        options?.types ?? [],
      );
      return info ? new DesktopFsEntry(bridge, info) : null;
    },
    async getFolder(): Promise<DesktopFsEntry | null> {
      const info = await bridge.call<DesktopFsEntryInfo | null>(
        "DesktopHost.DialogOpenFolder",
      );
      return info ? new DesktopFsEntry(bridge, info) : null;
    },
    createSessionToken(entry: { nativePath?: string }): string {
      if (!entry?.nativePath) {
        throw new Error("Entry has no nativePath for session token");
      }
      return entry.nativePath;
    },
    async createPersistentToken(entry: { nativePath?: string }): Promise<string> {
      if (!entry?.nativePath) {
        throw new Error("Entry has no nativePath for persistent token");
      }
      return bridge.call<string>(
        "DesktopHost.FolderCreateToken",
        entry.nativePath,
      );
    },
    async getEntryForPersistentToken(token: string): Promise<DesktopFsEntry> {
      const info = await bridge.call<DesktopFsEntryInfo>(
        "DesktopHost.FolderResolveToken",
        token,
      );
      return new DesktopFsEntry(bridge, info);
    },
  };

  const hostInfo = {
    name: "Photoshop",
    version: init.bridgeStatus.psVersion || "22.0.0",
    uiLocale:
      init.psState?.locale ||
      init.bridgeStatus.locale ||
      init.locale ||
      (typeof navigator !== "undefined" ? navigator.language : "") ||
      "zh-CN",
  };

  const uxp = {
    versions: {
      uxp: "desktop-companion",
      plugin: PLUGIN_VERSION,
    },
    host: hostInfo,
    entrypoints: {
      _pluginInfo: {
        id: "com.henjicc.henji-ai-ps",
        version: PLUGIN_VERSION,
      },
    },
    shell: {
      openExternal(url: string): void {
        void bridge.call("DesktopHost.OpenExternal", url).catch((err) => {
          console.warn("[Companion] OpenExternal failed:", err);
        });
      },
    },
    storage: {
      localStorage,
      secureStorage,
      localFileSystem,
      formats: {
        utf8: FORMAT_UTF8,
        binary: FORMAT_BINARY,
      },
    },
  };

  const os = {
    platform: () => init.platform || "win32",
    arch: () => init.arch || "x64",
    homedir: () => init.homeDir || "",
  };

  const invalidateSecretKey = (secretKey: string): boolean => {
    const clean = String(secretKey ?? "").trim();
    if (!clean) return false;
    secretVersion += 1;
    secretCache.delete(clean);
    inFlightSecretGets.delete(clean);
    return true;
  };

  const invalidateProviderSecretCache = (key: string): void => {
    let providerId = "";
    if (key.startsWith("provider_enabled_")) {
      providerId = key.slice("provider_enabled_".length).trim().toLowerCase();
    } else if (key.startsWith("llm_provider_enabled_")) {
      providerId = key.slice("llm_provider_enabled_".length).trim().toLowerCase();
    }
    if (!providerId) return;
    invalidateSecretKey(`api_key_${providerId}`);
    invalidateSecretKey(`llm_api_key_${providerId}`);
    if (providerId === "runninghub") {
      invalidateSecretKey("api_key_runninghub-intl");
    }
  };

  const syncExternalPrefs = async (): Promise<ExternalPrefsSyncResult> => {
    if (inFlightPrefPoll) return inFlightPrefPoll;
    inFlightPrefPoll = (async () => {
      if (prefWritesPending > 0) {
        await prefWriteChain;
      }
      const dirtyKeys = new Set<string>();
      const dirtySecrets = new Set<string>();
      activePollDirtyKeys = dirtyKeys;
      activePollCleared = false;
      activePollDirtySecrets = dirtySecrets;
      activePollClearedSecrets = false;
      let diff: DesktopPrefSyncDiff | null = null;
      try {
        diff = await bridge.call<DesktopPrefSyncDiff>(
          "DesktopHost.PrefPollChanges",
        );
      } finally {
        activePollDirtyKeys = null;
        activePollDirtySecrets = null;
      }
      if (!diff?.changed) {
        return {
          changed: false,
          changedKeys: [],
          removedKeys: [],
          invalidatedSecrets: [],
        };
      }
      const changedKeys: string[] = [];
      const removedKeys: string[] = [];
      const invalidatedSecrets: string[] = [];
      if (!activePollCleared) {
        if (diff.set && typeof diff.set === "object") {
          for (const [k, v] of Object.entries(diff.set)) {
            if (dirtyKeys.has(k)) continue;
            const str = String(v);
            if (prefMap.get(k) !== str) {
              prefMap.set(k, str);
              changedKeys.push(k);
              invalidateProviderSecretCache(k);
            }
          }
        }
        if (Array.isArray(diff.removed)) {
          for (const k of diff.removed) {
            if (dirtyKeys.has(k)) continue;
            if (prefMap.delete(k)) {
              removedKeys.push(k);
              invalidateProviderSecretCache(k);
            }
          }
        }
      }
      if (!activePollClearedSecrets && Array.isArray(diff.invalidatedSecrets)) {
        for (const rawSecretKey of diff.invalidatedSecrets) {
          const secretKey = String(rawSecretKey ?? "").trim();
          if (!secretKey || dirtySecrets.has(secretKey)) continue;
          if (invalidateSecretKey(secretKey)) {
            invalidatedSecrets.push(secretKey);
          }
        }
      }
      return {
        changed:
          changedKeys.length > 0 ||
          removedKeys.length > 0 ||
          invalidatedSecrets.length > 0,
        changedKeys,
        removedKeys,
        invalidatedSecrets,
      };
    })().finally(() => {
      inFlightPrefPoll = null;
    });
    return inFlightPrefPoll;
  };

  return {
    uxp,
    os,
    flushPrefs: () => prefWriteChain,
    syncExternalPrefs,
    updateHostVersion(status: DesktopBridgeStatus) {
      if (status.psVersion) {
        hostInfo.version = status.psVersion;
      }
      if (status.locale) {
        hostInfo.uiLocale = status.locale;
      }
    },
  };
}

export function installDesktopClipboard(bridge: MyGoBridge): void {
  const compatClipboard = {
    async writeText(data: string | { "text/plain": string }): Promise<void> {
      const text = typeof data === "string" ? data : data?.["text/plain"] ?? "";
      await bridge.call("DesktopHost.ClipboardWriteText", text);
    },
    async setContent(data: { "text/plain": string }): Promise<void> {
      await bridge.call(
        "DesktopHost.ClipboardWriteText",
        data?.["text/plain"] ?? "",
      );
    },
  };
  try {
    Object.defineProperty(navigator, "clipboard", {
      value: compatClipboard,
      configurable: true,
    });
  } catch {
    (document as unknown as { clipboard?: unknown }).clipboard = compatClipboard;
  }
}
