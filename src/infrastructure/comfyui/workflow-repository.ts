import {
  HENJI_BRIDGE_SCHEMA_VERSION,
  type HenjiWorkflowPackage,
} from "../../core/types/comfyui";
import { uxp } from "../../globals";
import { sanitizeLogValue } from "../ai-sdk/logger";
import { isComfyApiPrompt } from "./graph-analyzer";

export const COMFY_WORKFLOWS_FOLDER_NAME = "comfyui-workflows-v1";
export const COMFY_WORKFLOWS_FILE_NAME = "workflows.json";
export const COMFY_WORKFLOWS_BACKUP_NAME = "workflows.backup.json";

export interface ComfyWorkflowRecord {
  pkg: HenjiWorkflowPackage;
  enabled: boolean;
  hidden: boolean;
  source: "imported" | "synced";
  importedAt: string;
  /** User-selected local ComfyUI model overrides keyed by `classType::field::requested`. */
  modelOverrides?: Record<string, string>;
}

export interface ComfyWorkflowStoreSnapshot {
  schemaVersion: typeof HENJI_BRIDGE_SCHEMA_VERSION;
  savedAt: string;
  records: ComfyWorkflowRecord[];
}

export interface WorkflowLoadResult {
  records: ComfyWorkflowRecord[];
  recoveredFromBackup: boolean;
  skippedInvalidCount: number;
}

export interface ClearSyncedWorkflowsResult {
  removedCount: number;
  remainingCount: number;
}

export interface WorkflowFileStorage {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const NOT_FOUND_ERROR_RE =
  /not found|couldn['’]?t (?:be )?found|could not (?:be )?found|couldn['’]?t find|could not find|cannot find|unable to find|missing entry|no such file|does not exist|doesn['’]?t exist|no entry|找不到/i;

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
    name === "NotFoundError" ||
    NOT_FOUND_ERROR_RE.test(message)
  );
}

async function findEntry(
  folder: RuntimeFolder,
  name: string,
): Promise<RuntimeEntry | null> {
  // Enumerating entries avoids UXP getEntry() throwing host- or locale-specific
  // missing-entry messages (e.g. "Could not find an entry of 'plugin-data:/...'").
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
    throw new Error(`Unsafe workflow storage filename: ${fileName}`);
  }
}

const VALID_PARAM_TYPES = new Set([
  "picker",
  "segments",
  "slider",
  "toggle",
  "textfield",
  "number",
  "lora_stack",
]);

const VALID_LORA_STACK_FORMATS = new Set(["comfy_group", "rgthree"]);

function isValidLoraStackJson(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed)) return false;
  return parsed.every(
    (item) =>
      isPlainObject(item) &&
      typeof item.name === "string" &&
      typeof item.strength === "number" &&
      Number.isFinite(item.strength) &&
      typeof item.enabled === "boolean",
  );
}

function isValidParamBinding(param: unknown): boolean {
  if (!isPlainObject(param)) return false;
  if (typeof param.id !== "string" || !param.id.trim()) return false;
  if (typeof param.nodeId !== "string" || !param.nodeId.trim()) return false;
  if (typeof param.field !== "string" || !param.field.trim()) return false;
  if (typeof param.type !== "string" || !VALID_PARAM_TYPES.has(param.type)) {
    return false;
  }
  if (
    param.placement !== undefined &&
    param.placement !== "primary" &&
    param.placement !== "advanced"
  ) {
    return false;
  }
  if (param.type === "lora_stack") {
    if (
      typeof param.format !== "string" ||
      !VALID_LORA_STACK_FORMATS.has(param.format)
    ) {
      return false;
    }
    if (
      param.defaultValue !== undefined &&
      !isValidLoraStackJson(param.defaultValue)
    ) {
      return false;
    }
  }
  if (
    param.maxItems !== undefined &&
    (typeof param.maxItems !== "number" ||
      !Number.isInteger(param.maxItems) ||
      param.maxItems < 1)
  ) {
    return false;
  }
  if (
    param.min !== undefined &&
    (typeof param.min !== "number" || !Number.isFinite(param.min))
  ) {
    return false;
  }
  if (
    param.max !== undefined &&
    (typeof param.max !== "number" || !Number.isFinite(param.max))
  ) {
    return false;
  }
  if (
    typeof param.min === "number" &&
    typeof param.max === "number" &&
    param.min >= param.max
  ) {
    return false;
  }
  if (
    param.step !== undefined &&
    (typeof param.step !== "number" ||
      !Number.isFinite(param.step) ||
      param.step <= 0)
  ) {
    return false;
  }
  return true;
}

export function isValidWorkflowPackage(
  value: unknown,
): value is HenjiWorkflowPackage {
  if (!isPlainObject(value)) return false;
  if (value.schemaVersion !== HENJI_BRIDGE_SCHEMA_VERSION) return false;
  if (typeof value.id !== "string" || value.id.trim().length === 0) return false;
  if (typeof value.name !== "string" || value.name.trim().length === 0) return false;
  if (typeof value.revision !== "number" || !Number.isFinite(value.revision)) {
    return false;
  }
  if (typeof value.contentHash !== "string" || value.contentHash.length === 0) {
    return false;
  }
  const validCategory = (m: unknown) =>
    m === "edit" ||
    m === "generate" ||
    m === "erase" ||
    m === "upscale" ||
    m === "outpaint" ||
    m === "layer_decomposition" ||
    m === "tool";
  if (!validCategory(value.category)) {
    return false;
  }
  if (
    value.supportedModes !== undefined &&
    (!Array.isArray(value.supportedModes) ||
      !value.supportedModes.every(validCategory))
  ) {
    return false;
  }
  if (!isComfyApiPrompt(value.prompt)) return false;
  if (!isPlainObject(value.binding)) return false;
  if (
    !isPlainObject(value.binding.inputs) ||
    !Array.isArray(value.binding.params) ||
    !value.binding.params.every(isValidParamBinding) ||
    !Array.isArray(value.binding.outputs)
  ) {
    return false;
  }
  if (
    !isPlainObject(value.requirements) ||
    !Array.isArray(value.requirements.nodeClasses) ||
    !Array.isArray(value.requirements.modelRefs)
  ) {
    return false;
  }
  return true;
}

function sanitizeModelOverrides(raw: unknown): Record<string, string> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const cleaned: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof key === "string" && key.trim() && typeof val === "string" && val.trim()) {
      cleaned[key] = val.trim();
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function parseRecord(raw: unknown): ComfyWorkflowRecord | null {
  if (!isPlainObject(raw)) return null;
  if (!isValidWorkflowPackage(raw.pkg)) return null;
  const source = raw.source === "synced" ? "synced" : "imported";
  const modelOverrides = sanitizeModelOverrides(raw.modelOverrides);
  return {
    pkg: raw.pkg,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
    hidden: typeof raw.hidden === "boolean" ? raw.hidden : false,
    source,
    importedAt:
      typeof raw.importedAt === "string" && raw.importedAt.trim()
        ? raw.importedAt
        : raw.pkg.updatedAt || new Date().toISOString(),
    ...(modelOverrides ? { modelOverrides } : {}),
  };
}

function parseSnapshotText(
  text: string,
): { ok: true; records: ComfyWorkflowRecord[]; skippedInvalidCount: number } | { ok: false } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false };
  }

  if (
    !isPlainObject(parsed) ||
    parsed.schemaVersion !== HENJI_BRIDGE_SCHEMA_VERSION ||
    !Array.isArray(parsed.records)
  ) {
    return { ok: false };
  }

  const records: ComfyWorkflowRecord[] = [];
  const seenIds = new Set<string>();
  let skippedInvalidCount = 0;

  for (const item of parsed.records) {
    const valid = parseRecord(item);
    if (!valid || seenIds.has(valid.pkg.id)) {
      skippedInvalidCount += 1;
      continue;
    }
    seenIds.add(valid.pkg.id);
    records.push(valid);
  }

  return { ok: true, records, skippedInvalidCount };
}

/**
 * UXP `localFileSystem.getDataFolder()/comfyui-workflows-v1/` storage backend.
 */
export function createUxpWorkflowFileStorage(): WorkflowFileStorage {
  const fileSystem = () =>
    uxp.storage.localFileSystem as unknown as RuntimeFileSystem;
  const storageFormats = () =>
    uxp.storage.formats as unknown as { utf8: symbol };

  async function getFolder(create: boolean): Promise<RuntimeFolder | null> {
    const dataFolder = await fileSystem().getDataFolder();
    const existing = await findEntry(dataFolder, COMFY_WORKFLOWS_FOLDER_NAME);
    if (existing) {
      return existing.isFolder ? (existing as RuntimeFolder) : null;
    }
    if (!create) return null;
    try {
      return await dataFolder.createFolder(COMFY_WORKFLOWS_FOLDER_NAME);
    } catch (error) {
      const retry = await findEntry(dataFolder, COMFY_WORKFLOWS_FOLDER_NAME);
      if (retry && retry.isFolder) {
        return retry as RuntimeFolder;
      }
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
        throw new Error("Unable to access UXP ComfyUI workflow data folder");
      }
      const file = await folder.createFile(fileName, { overwrite: true });
      await file.write(content, { format: storageFormats().utf8 });
    },
  };
}

/**
 * In-memory storage backend for deterministic unit tests.
 */
export function createMemoryWorkflowFileStorage(
  initial: Record<string, string> = {},
): WorkflowFileStorage & { snapshotFiles(): Record<string, string> } {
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

export class ComfyWorkflowRepository {
  private readonly storage: WorkflowFileStorage;
  private readonly now: () => string;
  private ioChain: Promise<unknown> = Promise.resolve();

  constructor(options: {
    storage?: WorkflowFileStorage;
    now?: () => string;
  } = {}) {
    this.storage = options.storage ?? createUxpWorkflowFileStorage();
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.ioChain.then(work, work);
    this.ioChain = run.catch(() => undefined);
    return run;
  }

  private async readInternal(): Promise<WorkflowLoadResult> {
    const primaryText = await this.storage.readText(COMFY_WORKFLOWS_FILE_NAME);
    if (primaryText !== null) {
      const parsed = parseSnapshotText(primaryText);
      if (parsed.ok) {
        return {
          records: parsed.records,
          recoveredFromBackup: false,
          skippedInvalidCount: parsed.skippedInvalidCount,
        };
      }
      console.warn(
        "[ComfyWorkflowRepository] primary workflows.json invalid, trying backup",
      );
    }

    const backupText = await this.storage.readText(COMFY_WORKFLOWS_BACKUP_NAME);
    if (backupText !== null) {
      const parsedBackup = parseSnapshotText(backupText);
      if (parsedBackup.ok) {
        return {
          records: parsedBackup.records,
          recoveredFromBackup: true,
          skippedInvalidCount: parsedBackup.skippedInvalidCount,
        };
      }
      throw new Error(
        "Both ComfyUI workflows.json and workflows.backup.json are corrupted; refusing to overwrite user workflows",
      );
    }

    if (primaryText !== null) {
      throw new Error(
        "ComfyUI workflows.json is corrupted and no valid backup exists; refusing to overwrite user workflows",
      );
    }

    return {
      records: [],
      recoveredFromBackup: false,
      skippedInvalidCount: 0,
    };
  }

  private async writeInternal(records: ComfyWorkflowRecord[]): Promise<void> {
    // Preserve previous valid primary snapshot as backup before overwriting.
    try {
      const existing = await this.storage.readText(COMFY_WORKFLOWS_FILE_NAME);
      if (existing !== null && parseSnapshotText(existing).ok) {
        await this.storage.writeText(COMFY_WORKFLOWS_BACKUP_NAME, existing);
      }
    } catch (error) {
      console.warn(
        "[ComfyWorkflowRepository] failed to update backup before write",
        sanitizeLogValue(error),
      );
    }

    const snapshot: ComfyWorkflowStoreSnapshot = {
      schemaVersion: HENJI_BRIDGE_SCHEMA_VERSION,
      savedAt: this.now(),
      records,
    };
    await this.storage.writeText(
      COMFY_WORKFLOWS_FILE_NAME,
      JSON.stringify(snapshot, null, 2),
    );
  }

  load(): Promise<WorkflowLoadResult> {
    return this.enqueue(() => this.readInternal());
  }

  async list(): Promise<ComfyWorkflowRecord[]> {
    const result = await this.load();
    return result.records;
  }

  async get(workflowId: string): Promise<ComfyWorkflowRecord | undefined> {
    const records = await this.list();
    return records.find((rec) => rec.pkg.id === workflowId);
  }

  upsert(
    pkg: HenjiWorkflowPackage,
    options: {
      source?: "imported" | "synced";
      enabled?: boolean;
      hidden?: boolean;
    } = {},
  ): Promise<ComfyWorkflowRecord> {
    if (!isValidWorkflowPackage(pkg)) {
      return Promise.reject(
        new Error("Cannot persist invalid ComfyUI workflow package"),
      );
    }
    return this.enqueue(async () => {
      const { records } = await this.readInternal();
      const idx = records.findIndex((rec) => rec.pkg.id === pkg.id);
      const existing = idx >= 0 ? records[idx] : undefined;
      const next: ComfyWorkflowRecord = {
        pkg,
        enabled: options.enabled ?? existing?.enabled ?? true,
        hidden: options.hidden ?? existing?.hidden ?? false,
        source: options.source ?? existing?.source ?? "imported",
        importedAt: existing?.importedAt ?? this.now(),
        ...(existing?.modelOverrides ? { modelOverrides: { ...existing.modelOverrides } } : {}),
      };
      const updated =
        idx >= 0
          ? records.map((rec, i) => (i === idx ? next : rec))
          : [...records, next];
      await this.writeInternal(updated);
      return next;
    });
  }

  /**
   * Bulk upserts workflows (e.g. syncing from ComfyUI bridge).
   * When `pruneMissingSynced` is true, only removes stale `source === "synced"` records;
   * user-imported (`source === "imported"`) workflows are NEVER pruned!
   */
  upsertMany(
    packages: HenjiWorkflowPackage[],
    options: {
      source?: "imported" | "synced";
      pruneMissingSynced?: boolean;
    } = {},
  ): Promise<ComfyWorkflowRecord[]> {
    for (const pkg of packages) {
      if (!isValidWorkflowPackage(pkg)) {
        return Promise.reject(
          new Error(`Cannot persist invalid ComfyUI workflow package: ${String((pkg as { id?: unknown })?.id ?? "unknown")}`),
        );
      }
    }
    const source = options.source ?? "synced";
    return this.enqueue(async () => {
      const { records } = await this.readInternal();
      const byId = new Map<string, ComfyWorkflowRecord>(
        records.map((rec) => [rec.pkg.id, rec]),
      );
      const incomingIds = new Set<string>();

      for (const pkg of packages) {
        incomingIds.add(pkg.id);
        const existing = byId.get(pkg.id);
        byId.set(pkg.id, {
          pkg,
          enabled: existing?.enabled ?? true,
          hidden: existing?.hidden ?? false,
          source: existing?.source === "imported" && source === "synced" ? "imported" : source,
          importedAt: existing?.importedAt ?? this.now(),
          ...(existing?.modelOverrides ? { modelOverrides: { ...existing.modelOverrides } } : {}),
        });
      }

      const nextRecords = Array.from(byId.values()).filter((rec) => {
        if (!options.pruneMissingSynced) return true;
        if (rec.source === "imported") return true;
        return incomingIds.has(rec.pkg.id);
      });

      await this.writeInternal(nextRecords);
      return nextRecords;
    });
  }

  setVisibility(
    workflowId: string,
    patch: { enabled?: boolean; hidden?: boolean },
  ): Promise<ComfyWorkflowRecord | undefined> {
    return this.enqueue(async () => {
      const { records } = await this.readInternal();
      const idx = records.findIndex((rec) => rec.pkg.id === workflowId);
      if (idx < 0) return undefined;
      const updatedRecord: ComfyWorkflowRecord = {
        ...records[idx],
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.hidden !== undefined ? { hidden: patch.hidden } : {}),
      };
      const updated = records.map((rec, i) => (i === idx ? updatedRecord : rec));
      await this.writeInternal(updated);
      return updatedRecord;
    });
  }

  setModelOverrides(
    workflowId: string,
    overrides: Record<string, string>,
  ): Promise<ComfyWorkflowRecord | undefined> {
    const cleaned = sanitizeModelOverrides(overrides);
    return this.enqueue(async () => {
      const { records } = await this.readInternal();
      const idx = records.findIndex((rec) => rec.pkg.id === workflowId);
      if (idx < 0) return undefined;
      const base = { ...records[idx] };
      if (cleaned) {
        base.modelOverrides = cleaned;
      } else {
        delete base.modelOverrides;
      }
      const updated = records.map((rec, i) => (i === idx ? base : rec));
      await this.writeInternal(updated);
      return base;
    });
  }

  remove(workflowId: string): Promise<boolean> {
    return this.enqueue(async () => {
      const { records } = await this.readInternal();
      const filtered = records.filter((rec) => rec.pkg.id !== workflowId);
      if (filtered.length === records.length) return false;
      await this.writeInternal(filtered);
      return true;
    });
  }

  /**
   * Removes only `source === "synced"` workflows while strictly preserving all
   * `source === "imported"` user workflows. Never creates or rewrites storage
   * files when no synced workflow exists.
   */
  clearSyncedWorkflows(): Promise<ClearSyncedWorkflowsResult> {
    return this.enqueue(async () => {
      const { records } = await this.readInternal();
      const remaining = records.filter((rec) => rec.source !== "synced");
      const removedCount = records.length - remaining.length;
      if (removedCount === 0) {
        return {
          removedCount: 0,
          remainingCount: records.length,
        };
      }
      await this.writeInternal(remaining);
      return {
        removedCount,
        remainingCount: remaining.length,
      };
    });
  }

  saveAll(records: ComfyWorkflowRecord[]): Promise<void> {
    for (const rec of records) {
      if (!isValidWorkflowPackage(rec.pkg)) {
        return Promise.reject(
          new Error("Cannot save invalid ComfyUI workflow record"),
        );
      }
    }
    return this.enqueue(() => this.writeInternal(records));
  }
}

/**
 * Clears cached `source === "synced"` ComfyUI workflows from storage while
 * strictly preserving user-imported (`source === "imported"`) workflows.
 */
export async function clearSyncedComfyUiWorkflows(
  options: {
    repository?: ComfyWorkflowRepository;
    storage?: WorkflowFileStorage;
    now?: () => string;
  } = {},
): Promise<ClearSyncedWorkflowsResult> {
  const repo =
    options.repository ??
    new ComfyWorkflowRepository({
      storage: options.storage,
      now: options.now,
    });
  return repo.clearSyncedWorkflows();
}
