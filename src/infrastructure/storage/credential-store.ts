import { os, uxp } from "../../globals";
import { sanitizeLogValue } from "../ai-sdk/logger";

export const MACOS_CREDENTIAL_FILE_NAME = "credentials.v1.json";

const CREDENTIAL_SCHEMA_VERSION = 1;
const OBFUSCATION_PREFIX = "v1:";
const OBFUSCATION_KEY = "henji-ai-ps::uxp-local-credential-vault::v1";
const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

interface SecureStorageRuntime {
  setItem(key: string, value: Uint8Array): Promise<void>;
  getItem(key: string): Promise<Uint8Array | null>;
  removeItem(key: string): Promise<void>;
}

interface RuntimeCredentialFile {
  isFile?: boolean;
  name?: string;
  read(options?: { format?: unknown }): Promise<string | ArrayBuffer>;
  write(data: string, options?: { format?: unknown }): Promise<void>;
  delete?(): Promise<void>;
}

interface RuntimeCredentialFolder {
  getEntries?(): Promise<RuntimeCredentialFile[]>;
  getEntry?(name: string): Promise<RuntimeCredentialFile>;
  createFile(
    name: string,
    options?: { overwrite?: boolean },
  ): Promise<RuntimeCredentialFile>;
}

interface RuntimeFileSystem {
  getDataFolder(): Promise<RuntimeCredentialFolder>;
}

interface StoredCredentialEnvelope {
  version: number;
  entries: Record<string, string>;
}

export interface CredentialStoreDeps {
  platform?: string;
  secureStorage?: SecureStorageRuntime;
  getDataFolder?: () => Promise<RuntimeCredentialFolder | null>;
  utf8Format?: unknown;
}

/**
 * Returns true when running inside a macOS Photoshop UXP host.
 *
 * On macOS, Adobe UXP's native `secureStorage` (`SecureDBStorageProvider`) writes
 * its master encryption key via legacy Keychain `SecItemAdd`, which crashes the
 * entire Photoshop process (`SIGTRAP` / `CFRelease(NULL)` in `SecItemAdd_osx`) on
 * macOS 27 / modified-signature hosts and causes repeated Keychain prompts after
 * Photoshop updates. On macOS we therefore persist credentials inside the plugin's
 * private per-user `PluginData` sandbox directory instead of touching Keychain,
 * while Windows keeps using DPAPI-backed `uxp.storage.secureStorage`.
 */
export function isMacOsHost(platformOverride?: string): boolean {
  if (
    platformOverride === undefined &&
    (uxp as { versions?: { uxp?: string } } | undefined)?.versions?.uxp ===
      "desktop-companion"
  ) {
    return false;
  }
  let raw = platformOverride;
  if (raw === undefined) {
    try {
      raw = typeof os?.platform === "function" ? os.platform() : "";
    } catch {
      raw = "";
    }
  }
  const normalized = String(raw ?? "").trim().toLowerCase();
  return normalized === "darwin" || normalized.startsWith("mac");
}

function getRuntimeSecureStorage(): SecureStorageRuntime {
  return (
    uxp.storage as unknown as { secureStorage: SecureStorageRuntime }
  ).secureStorage;
}

async function getRuntimeDataFolder(): Promise<RuntimeCredentialFolder | null> {
  const fs = (
    uxp.storage as unknown as { localFileSystem?: RuntimeFileSystem }
  )?.localFileSystem;
  if (typeof fs?.getDataFolder !== "function") return null;
  return (await fs.getDataFolder()) ?? null;
}

function getRuntimeUtf8Format(): unknown {
  return (uxp.storage as unknown as { formats?: { utf8?: unknown } })?.formats
    ?.utf8;
}

function utf8ToBytes(text: string): Uint8Array {
  const encoded = unescape(encodeURIComponent(text));
  const bytes = new Uint8Array(encoded.length);
  for (let i = 0; i < encoded.length; i++) {
    bytes[i] = encoded.charCodeAt(i);
  }
  return bytes;
}

function bytesToUtf8(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  try {
    return decodeURIComponent(escape(binary));
  } catch {
    return binary;
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(n >>> 18) & 0x3f];
    out += BASE64_ALPHABET[(n >>> 12) & 0x3f];
    out += has1 ? BASE64_ALPHABET[(n >>> 6) & 0x3f] : "=";
    out += has2 ? BASE64_ALPHABET[n & 0x3f] : "=";
  }
  return out;
}

function decodeBase64(input: string): Uint8Array | null {
  const cleaned = input.replace(/\s+/g, "");
  if (cleaned.length === 0) return new Uint8Array(0);
  if (cleaned.length % 4 !== 0) return null;

  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const outLen = (cleaned.length / 4) * 3 - padding;
  const out = new Uint8Array(outLen);
  let outPos = 0;

  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = BASE64_ALPHABET.indexOf(cleaned[i]);
    const c1 = BASE64_ALPHABET.indexOf(cleaned[i + 1]);
    const c2 = cleaned[i + 2] === "=" ? 0 : BASE64_ALPHABET.indexOf(cleaned[i + 2]);
    const c3 = cleaned[i + 3] === "=" ? 0 : BASE64_ALPHABET.indexOf(cleaned[i + 3]);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return null;

    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outPos < outLen) out[outPos++] = (n >>> 16) & 0xff;
    if (outPos < outLen) out[outPos++] = (n >>> 8) & 0xff;
    if (outPos < outLen) out[outPos++] = n & 0xff;
  }
  return out;
}

// Lightweight at-rest obfuscation for macOS local PluginData storage (not a
// cryptographic substitute for OS Keychain; access control relies on the user's
// private macOS Application Support / UXP PluginData directory permissions).
function obfuscateValue(plain: string): string {
  const bytes = utf8ToBytes(plain);
  const masked = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    masked[i] =
      bytes[i] ^ OBFUSCATION_KEY.charCodeAt(i % OBFUSCATION_KEY.length);
  }
  return `${OBFUSCATION_PREFIX}${encodeBase64(masked)}`;
}

function deobfuscateValue(stored: string): string | null {
  if (!stored.startsWith(OBFUSCATION_PREFIX)) {
    return stored;
  }
  const masked = decodeBase64(stored.slice(OBFUSCATION_PREFIX.length));
  if (!masked) return null;
  const bytes = new Uint8Array(masked.length);
  for (let i = 0; i < masked.length; i++) {
    bytes[i] =
      masked[i] ^ OBFUSCATION_KEY.charCodeAt(i % OBFUSCATION_KEY.length);
  }
  return bytesToUtf8(bytes);
}

function isNotFoundError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return /not\s*found|enoent|no such file|does not exist/i.test(message);
}

async function findCredentialFile(
  folder: RuntimeCredentialFolder,
): Promise<RuntimeCredentialFile | null> {
  if (typeof folder.getEntries === "function") {
    const entries = await folder.getEntries();
    return (
      entries.find(
        (entry) => entry.name === MACOS_CREDENTIAL_FILE_NAME && entry.isFile !== false,
      ) ?? null
    );
  }
  if (typeof folder.getEntry === "function") {
    try {
      const entry = await folder.getEntry(MACOS_CREDENTIAL_FILE_NAME);
      return entry && entry.isFile !== false ? entry : null;
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
  }
  return null;
}

let cachedEntries: Map<string, string> | null = null;
let fileQueue: Promise<void> = Promise.resolve();

function enqueueFileOp<T>(op: () => Promise<T>): Promise<T> {
  const next = fileQueue.then(op, op);
  fileQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function parseEnvelope(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return map;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return map;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return map;
  }
  const entries = (parsed as Partial<StoredCredentialEnvelope>).entries;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    return map;
  }
  for (const [k, v] of Object.entries(entries)) {
    if (typeof k === "string" && typeof v === "string") {
      const decoded = deobfuscateValue(v);
      if (decoded !== null && decoded.length > 0) {
        map.set(k, decoded);
      }
    }
  }
  return map;
}

function serializeEnvelope(entries: Map<string, string>): string {
  const encoded: Record<string, string> = {};
  for (const [k, v] of entries.entries()) {
    if (v.length > 0) {
      encoded[k] = obfuscateValue(v);
    }
  }
  const envelope: StoredCredentialEnvelope = {
    version: CREDENTIAL_SCHEMA_VERSION,
    entries: encoded,
  };
  return JSON.stringify(envelope, null, 2);
}

async function loadMacOsCredentialMap(
  deps: CredentialStoreDeps,
  useCache: boolean,
): Promise<Map<string, string>> {
  if (useCache && cachedEntries !== null) {
    return cachedEntries;
  }
  const getFolder = deps.getDataFolder ?? getRuntimeDataFolder;
  const folder = await getFolder();
  if (!folder) {
    return new Map<string, string>();
  }
  const file = await findCredentialFile(folder);
  if (!file) {
    const empty = new Map<string, string>();
    if (useCache) cachedEntries = empty;
    return empty;
  }
  const utf8Format = deps.utf8Format ?? getRuntimeUtf8Format();
  const content = await file.read(
    utf8Format !== undefined ? { format: utf8Format } : undefined,
  );
  const text = typeof content === "string" ? content : "";
  const map = parseEnvelope(text);
  if (useCache) cachedEntries = map;
  return map;
}

async function persistMacOsCredentialMap(
  entries: Map<string, string>,
  deps: CredentialStoreDeps,
): Promise<void> {
  const getFolder = deps.getDataFolder ?? getRuntimeDataFolder;
  const folder = await getFolder();
  if (!folder) {
    throw new Error("Unable to access UXP PluginData folder for credentials");
  }
  const utf8Format = deps.utf8Format ?? getRuntimeUtf8Format();
  const file = await folder.createFile(MACOS_CREDENTIAL_FILE_NAME, {
    overwrite: true,
  });
  await file.write(
    serializeEnvelope(entries),
    utf8Format !== undefined ? { format: utf8Format } : undefined,
  );
}

// Read-through memory cache for runtime secureStorage (Windows UXP & Companion).
// Eliminates repeated OS credential reads across snapshot broadcasts while keeping
// injected test stores uncached.
const secureStoreCache = new Map<string, string | null>();

export async function getCredential(
  key: string,
  deps: CredentialStoreDeps = {},
): Promise<string | null> {
  if (isMacOsHost(deps.platform)) {
    const useCache = deps.getDataFolder === undefined;
    return enqueueFileOp(async () => {
      try {
        const map = await loadMacOsCredentialMap(deps, useCache);
        return map.get(key) ?? null;
      } catch (error) {
        console.error(
          "Failed to read local credential:",
          sanitizeLogValue(error),
        );
        return null;
      }
    });
  }

  const useCache = deps.secureStorage === undefined;
  if (useCache && secureStoreCache.has(key)) {
    return secureStoreCache.get(key) ?? null;
  }

  try {
    const store = deps.secureStorage ?? getRuntimeSecureStorage();
    const uintArray = await store.getItem(key);
    if (!uintArray) {
      if (useCache) secureStoreCache.set(key, null);
      return null;
    }
    let str = "";
    for (let i = 0; i < uintArray.length; i++) {
      str += String.fromCharCode(uintArray[i]);
    }
    if (useCache) secureStoreCache.set(key, str);
    return str;
  } catch (error) {
    console.error("Failed to get API key:", sanitizeLogValue(error));
    return null;
  }
}

export async function setCredential(
  key: string,
  value: string,
  deps: CredentialStoreDeps = {},
): Promise<void> {
  if (isMacOsHost(deps.platform)) {
    const useCache = deps.getDataFolder === undefined;
    return enqueueFileOp(async () => {
      const current = await loadMacOsCredentialMap(deps, useCache);
      const next = new Map(current);
      next.set(key, value);
      await persistMacOsCredentialMap(next, deps);
      if (useCache) cachedEntries = next;
    });
  }

  const useCache = deps.secureStorage === undefined;
  const store = deps.secureStorage ?? getRuntimeSecureStorage();
  const data = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i++) {
    data[i] = value.charCodeAt(i);
  }
  await store.setItem(key, data);
  if (useCache) secureStoreCache.set(key, value);
}

export async function removeCredential(
  key: string,
  deps: CredentialStoreDeps = {},
): Promise<void> {
  if (isMacOsHost(deps.platform)) {
    const useCache = deps.getDataFolder === undefined;
    return enqueueFileOp(async () => {
      const current = await loadMacOsCredentialMap(deps, useCache);
      if (!current.has(key)) {
        if (useCache) cachedEntries = current;
        return;
      }
      const next = new Map(current);
      next.delete(key);
      await persistMacOsCredentialMap(next, deps);
      if (useCache) cachedEntries = next;
    });
  }

  const useCache = deps.secureStorage === undefined;
  const store = deps.secureStorage ?? getRuntimeSecureStorage();
  await store.removeItem(key);
  if (useCache) secureStoreCache.set(key, null);
}

/**
 * Deletes the macOS local `PluginData/credentials.v1.json` store and clears the
 * in-memory cache. Used by `plugin-reset.ts` when clearing API keys on macOS.
 */
export async function clearMacOsCredentialStore(
  deps: Pick<CredentialStoreDeps, "getDataFolder" | "utf8Format"> = {},
): Promise<boolean> {
  const useCache = deps.getDataFolder === undefined;
  return enqueueFileOp(async () => {
    if (useCache) {
      cachedEntries = new Map<string, string>();
    }
    const getFolder = deps.getDataFolder ?? getRuntimeDataFolder;
    const folder = await getFolder();
    if (!folder) return false;
    const file = await findCredentialFile(folder);
    if (!file) return true;
    if (typeof file.delete === "function") {
      try {
        await file.delete();
        return true;
      } catch (error) {
        if (isNotFoundError(error)) return true;
        // Fall back to overwriting with an empty envelope if delete is unsupported.
      }
    }
    await persistMacOsCredentialMap(new Map<string, string>(), deps);
    return true;
  });
}

export function clearSecureStoreCache(): void {
  secureStoreCache.clear();
}

export function resetCredentialStoreCacheForTests(): void {
  cachedEntries = null;
  clearSecureStoreCache();
  fileQueue = Promise.resolve();
}
