import { uxp } from "../../globals";
import { sanitizeLogValue } from "../ai-sdk/logger";
import { isComfyApiPrompt } from "../comfyui/graph-analyzer";
import {
  isValidRunningHubNumericId,
  normalizeRunningHubSite,
  RUNNINGHUB_STORE_SCHEMA_VERSION,
  toRunningHubEntryKey,
  type RunningHubNodeInfo,
  type RunningHubStoredEntry,
} from "./types";

export const RUNNINGHUB_ENTRIES_FOLDER_NAME = "runninghub-entries-v1";
export const RUNNINGHUB_ENTRIES_FILE_NAME = "entries.json";
export const RUNNINGHUB_ENTRIES_BACKUP_NAME = "entries.backup.json";

export interface RunningHubStoreSnapshot {
  schemaVersion: typeof RUNNINGHUB_STORE_SCHEMA_VERSION;
  savedAt: string;
  entries: RunningHubStoredEntry[];
}

export interface RunningHubFileStorage {
  readText(fileName: string): Promise<string | null>;
  writeText(fileName: string, content: string): Promise<void>;
}

interface RuntimeEntry {
  name: string;
  isFile: boolean;
  isFolder: boolean;
}

interface RuntimeFile extends RuntimeEntry {
  read(options?: { format?: symbol }): Promise<string | ArrayBuffer>;
  write(
    data: string | ArrayBuffer,
    options?: { format?: symbol; append?: boolean },
  ): Promise<number>;
}

interface RuntimeFolder extends RuntimeEntry {
  getEntry(path: string): Promise<RuntimeEntry>;
  getEntries?(): Promise<RuntimeEntry[]>;
  createFile(
    name: string,
    options?: { overwrite?: boolean },
  ): Promise<RuntimeFile>;
  createFolder(name: string): Promise<RuntimeFolder>;
}

interface RuntimeFileSystem {
  getDataFolder(): Promise<RuntimeFolder>;
}

const NOT_FOUND_RE =
  /not found|couldn['’]?t (?:be )?found|could not (?:be )?found|couldn['’]?t find|could not find|cannot find|unable to find|missing entry|no such file|does not exist|doesn['’]?t exist|no entry|找不到/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFoundError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "string") return NOT_FOUND_RE.test(error);
  if (typeof error !== "object") return false;
  const code = "code" in error ? String(error.code) : "";
  const name = "name" in error ? String(error.name) : "";
  const message = error instanceof Error ? error.message : String(error);
  return code === "ENOENT" || name === "NotFoundError" || NOT_FOUND_RE.test(message);
}

async function findEntry(
  folder: RuntimeFolder,
  name: string,
): Promise<RuntimeEntry | null> {
  if (typeof folder.getEntries === "function") {
    const entries = await folder.getEntries();
    return entries.find((entry) => entry.name === name) ?? null;
  }
  try {
    return await folder.getEntry(name);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}

function assertSafeFileName(fileName: string): void {
  if (
    !fileName ||
    !/^[a-zA-Z0-9_.-]+$/.test(fileName) ||
    fileName === "." ||
    fileName === ".."
  ) {
    throw new Error(`Unsafe RunningHub storage filename: ${fileName}`);
  }
}

function parseNodeInfoItem(raw: unknown): RunningHubNodeInfo | null {
  if (!isPlainObject(raw)) return null;
  const nodeId = typeof raw.nodeId === "string" ? raw.nodeId.trim() : "";
  const fieldName =
    typeof raw.fieldName === "string" ? raw.fieldName.trim() : "";
  if (!nodeId || !fieldName) return null;
  const fieldValue =
    raw.fieldValue === undefined || raw.fieldValue === null
      ? ""
      : String(raw.fieldValue);
  return {
    nodeId,
    fieldName,
    fieldValue,
    ...(typeof raw.nodeName === "string" ? { nodeName: raw.nodeName } : {}),
    ...(typeof raw.fieldData === "string" ? { fieldData: raw.fieldData } : {}),
    ...(typeof raw.fieldType === "string" ? { fieldType: raw.fieldType } : {}),
    ...(typeof raw.description === "string"
      ? { description: raw.description }
      : {}),
    ...(typeof raw.descriptionEn === "string"
      ? { descriptionEn: raw.descriptionEn }
      : {}),
  };
}

function parseStoredEntry(raw: unknown): RunningHubStoredEntry | null {
  if (!isPlainObject(raw)) return null;
  const kind =
    raw.kind === "app" || raw.kind === "workflow" ? raw.kind : null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!kind || !isValidRunningHubNumericId(id)) return null;
  const key = toRunningHubEntryKey(kind, id);
  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? raw.name.trim()
      : `${kind === "app" ? "App" : "Workflow"} ${id.slice(-6)}`;

  let appNodeInfoList: RunningHubNodeInfo[] | undefined;
  if (kind === "app" && Array.isArray(raw.appNodeInfoList)) {
    appNodeInfoList = raw.appNodeInfoList
      .map(parseNodeInfoItem)
      .filter((item): item is RunningHubNodeInfo => item !== null);
  }

  const workflowPrompt =
    kind === "workflow" && isComfyApiPrompt(raw.workflowPrompt)
      ? raw.workflowPrompt
      : undefined;

  return {
    key,
    kind,
    id,
    name,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
    ...(typeof raw.error === "string" && raw.error.trim()
      ? { error: raw.error.trim() }
      : {}),
    ...(typeof raw.fetchedAt === "string" && raw.fetchedAt.trim()
      ? { fetchedAt: raw.fetchedAt.trim() }
      : {}),
    ...(raw.fetchedSite === "cn" || raw.fetchedSite === "intl"
      ? { fetchedSite: normalizeRunningHubSite(raw.fetchedSite) }
      : {}),
    ...(typeof raw.accessEncrypted === "boolean"
      ? { accessEncrypted: raw.accessEncrypted }
      : {}),
    ...(appNodeInfoList ? { appNodeInfoList } : {}),
    ...(workflowPrompt ? { workflowPrompt } : {}),
  };
}

function parseSnapshotText(
  text: string,
): { ok: true; entries: RunningHubStoredEntry[] } | { ok: false } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (
    !isPlainObject(parsed) ||
    parsed.schemaVersion !== RUNNINGHUB_STORE_SCHEMA_VERSION ||
    !Array.isArray(parsed.entries)
  ) {
    return { ok: false };
  }
  const entries: RunningHubStoredEntry[] = [];
  const seenKeys = new Set<string>();
  for (const item of parsed.entries) {
    const valid = parseStoredEntry(item);
    if (!valid || seenKeys.has(valid.key)) continue;
    seenKeys.add(valid.key);
    entries.push(valid);
  }
  return { ok: true, entries };
}

export function createUxpRunningHubFileStorage(): RunningHubFileStorage {
  const fileSystem = () =>
    uxp.storage.localFileSystem as unknown as RuntimeFileSystem;
  const storageFormats = () =>
    uxp.storage.formats as unknown as { utf8: symbol };

  async function getFolder(create: boolean): Promise<RuntimeFolder | null> {
    const dataFolder = await fileSystem().getDataFolder();
    const existing = await findEntry(dataFolder, RUNNINGHUB_ENTRIES_FOLDER_NAME);
    if (existing) {
      return existing.isFolder ? (existing as RuntimeFolder) : null;
    }
    if (!create) return null;
    try {
      return await dataFolder.createFolder(RUNNINGHUB_ENTRIES_FOLDER_NAME);
    } catch (error) {
      const retry = await findEntry(dataFolder, RUNNINGHUB_ENTRIES_FOLDER_NAME);
      if (retry && retry.isFolder) return retry as RuntimeFolder;
      throw error;
    }
  }

  return {
    async readText(fileName: string): Promise<string | null> {
      assertSafeFileName(fileName);
      const folder = await getFolder(false);
      if (!folder) return null;
      const entry = await findEntry(folder, fileName);
      if (!entry || !entry.isFile) return null;
      const content = await (entry as RuntimeFile).read({
        format: storageFormats().utf8,
      });
      return typeof content === "string" ? content : null;
    },
    async writeText(fileName: string, content: string): Promise<void> {
      assertSafeFileName(fileName);
      const folder = await getFolder(true);
      if (!folder) {
        throw new Error("Unable to access RunningHub data folder");
      }
      const file = await folder.createFile(fileName, { overwrite: true });
      await file.write(content, { format: storageFormats().utf8 });
    },
  };
}

export function createMemoryRunningHubFileStorage(
  initial: Record<string, string> = {},
): RunningHubFileStorage & { snapshotFiles(): Record<string, string> } {
  const files = new Map<string, string>(Object.entries(initial));
  return {
    async readText(fileName: string): Promise<string | null> {
      assertSafeFileName(fileName);
      return files.get(fileName) ?? null;
    },
    async writeText(fileName: string, content: string): Promise<void> {
      assertSafeFileName(fileName);
      files.set(fileName, content);
    },
    snapshotFiles(): Record<string, string> {
      return Object.fromEntries(files.entries());
    },
  };
}

export class RunningHubEntryRepository {
  private readonly storage: RunningHubFileStorage;
  private readonly now: () => string;
  private ioChain: Promise<unknown> = Promise.resolve();

  constructor(
    options: {
      storage?: RunningHubFileStorage;
      now?: () => string;
    } = {},
  ) {
    this.storage = options.storage ?? createUxpRunningHubFileStorage();
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.ioChain.then(work, work);
    this.ioChain = run.catch(() => undefined);
    return run;
  }

  private async readInternal(): Promise<RunningHubStoredEntry[]> {
    const primary = await this.storage.readText(RUNNINGHUB_ENTRIES_FILE_NAME);
    if (primary !== null) {
      const parsed = parseSnapshotText(primary);
      if (parsed.ok) return parsed.entries;
      console.warn(
        "[RunningHubRepository] primary entries.json invalid, trying backup",
      );
    }

    const backup = await this.storage.readText(RUNNINGHUB_ENTRIES_BACKUP_NAME);
    if (backup !== null) {
      const parsedBackup = parseSnapshotText(backup);
      if (parsedBackup.ok) return parsedBackup.entries;
      throw new Error(
        "Both RunningHub entries.json and entries.backup.json are corrupted",
      );
    }

    if (primary !== null) {
      throw new Error("RunningHub entries.json is corrupted and has no backup");
    }

    return [];
  }

  private async writeInternal(entries: RunningHubStoredEntry[]): Promise<void> {
    try {
      const existing = await this.storage.readText(RUNNINGHUB_ENTRIES_FILE_NAME);
      if (existing !== null && parseSnapshotText(existing).ok) {
        await this.storage.writeText(RUNNINGHUB_ENTRIES_BACKUP_NAME, existing);
      }
    } catch (error) {
      console.warn(
        "[RunningHubRepository] failed to update backup before write",
        sanitizeLogValue(error),
      );
    }

    const snapshot: RunningHubStoreSnapshot = {
      schemaVersion: RUNNINGHUB_STORE_SCHEMA_VERSION,
      savedAt: this.now(),
      entries,
    };
    await this.storage.writeText(
      RUNNINGHUB_ENTRIES_FILE_NAME,
      JSON.stringify(snapshot, null, 2),
    );
  }

  list(): Promise<RunningHubStoredEntry[]> {
    return this.enqueue(() => this.readInternal());
  }

  upsert(entry: RunningHubStoredEntry): Promise<RunningHubStoredEntry[]> {
    return this.enqueue(async () => {
      const entries = await this.readInternal();
      const idx = entries.findIndex((item) => item.key === entry.key);
      const next =
        idx >= 0
          ? entries.map((item, i) => (i === idx ? entry : item))
          : [...entries, entry];
      await this.writeInternal(next);
      return next;
    });
  }

  upsertMany(
    incoming: readonly RunningHubStoredEntry[],
  ): Promise<RunningHubStoredEntry[]> {
    return this.enqueue(async () => {
      const entries = await this.readInternal();
      const next = [...entries];
      for (const item of incoming) {
        const idx = next.findIndex((existing) => existing.key === item.key);
        if (idx >= 0) {
          next[idx] = item;
        } else {
          next.push(item);
        }
      }
      await this.writeInternal(next);
      return next;
    });
  }

  remove(key: string): Promise<RunningHubStoredEntry[]> {
    return this.enqueue(async () => {
      const entries = await this.readInternal();
      const filtered = entries.filter((item) => item.key !== key);
      if (filtered.length !== entries.length) {
        await this.writeInternal(filtered);
      }
      return filtered;
    });
  }

  setEnabled(
    key: string,
    enabled: boolean,
  ): Promise<RunningHubStoredEntry[]> {
    return this.enqueue(async () => {
      const entries = await this.readInternal();
      let changed = false;
      const next = entries.map((item) => {
        if (item.key !== key) return item;
        changed = true;
        return { ...item, enabled };
      });
      if (changed) {
        await this.writeInternal(next);
      }
      return next;
    });
  }
}
