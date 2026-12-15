import type { RegistrationFrame } from "../core/registration";
import type { Task } from "./task-store";
import { base64ToArrayBuffer } from "../shared/utils";
import { uxp } from "../globals";
import { readImageBytes } from "../infrastructure/network/read-image";
import { reportHistoryIssue, useHistoryHealth } from "./history-health";
import {
  getTaskHistoryPersistenceEnabled,
  getTaskHistoryRetentionHours,
  getTaskHistoryCacheLimitMb,
} from "../infrastructure/storage";

const HISTORY_FOLDER_NAME = "task-history-v1";
const HISTORY_INDEX_NAME = "history.json";
const HISTORY_BACKUP_NAME = "history.backup.json";
const HISTORY_SCHEMA_VERSION = 1;
const PERSIST_DEBOUNCE_MS = 300;

type RestoreState = "loading" | "ready" | "failed";

interface RuntimeEntry {
  getMetadata(): Promise<{ size: number }>;
  name: string;
  isFile: boolean;
  isFolder: boolean;
  delete(): Promise<number>;
}

interface RuntimeFile extends RuntimeEntry {
  read(options?: { format?: symbol }): Promise<string | ArrayBuffer>;
  write(
    data: string | ArrayBuffer,
    options?: { format?: symbol; append?: boolean },
  ): Promise<number>;
}

interface RuntimeFolder extends RuntimeEntry {
  getEntries(): Promise<RuntimeEntry[]>;
  getEntry(path: string): Promise<RuntimeEntry>;
  createFile(
    name: string,
    options?: { overwrite?: boolean },
  ): Promise<RuntimeFile>;
  createFolder(name: string): Promise<RuntimeFolder>;
}

interface RuntimeFileSystem {
  getDataFolder(): Promise<RuntimeFolder>;
}

interface PersistedResult {
  originalUrl: string;
  fileName?: string;
  mimeType?: string;
}

interface PersistedFrame {
  width: number;
  height: number;
  components: number;
  dataFileName: string;
  validMaskFileName?: string;
}

type PersistedTaskData = Omit<
  Task,
  | "resultUrls"
  | "currentSelectedUrl"
  | "registrationReference"
  | "checkpoint"
  | "deferredHistory"
>;

interface PersistedTask {
  checkpointFileName?: string;
  task: PersistedTaskData;
  results: PersistedResult[];
  selectedResultIndex: number;
  registrationReference?: PersistedFrame;
}

interface PersistedHistory {
  version: number;
  savedAt: number;
  tasks: PersistedTask[];
}

const deferredHistories = new Map<string, PersistedTask>();
const invalidAssets = new Set<string>();

function historyAssetNames(history: PersistedHistory | null): string[] {
  return (history?.tasks ?? []).flatMap((entry) => {
    if (!entry || !Array.isArray(entry.results)) return [];
    return [
      entry.checkpointFileName,
      entry.registrationReference?.dataFileName,
      entry.registrationReference?.validMaskFileName,
      ...entry.results.map((result) => result?.fileName),
    ].filter((name): name is string => typeof name === "string");
  });
}

const fileSystem = () =>
  uxp.storage.localFileSystem as unknown as RuntimeFileSystem;
const storageFormats = () =>
  uxp.storage.formats as unknown as { binary: symbol; utf8: symbol };

function taskTimestamp(task: Task): number {
  return task.completedAt ?? task.createdAt;
}

export function selectPersistableTaskHistory(
  tasks: Record<string, Task>,
  retentionHours: number,
  now = Date.now(),
): Record<string, Task> {
  const cutoff = now - retentionHours * 60 * 60 * 1000;
  return Object.fromEntries(
    Object.entries(tasks).filter(
      ([, task]) => task.status === "running" || taskTimestamp(task) >= cutoff,
    ),
  );
}

function safeAssetPrefix(taskId: string): string {
  return taskId.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function copyArrayBuffer(data: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(data.length);
  copy.set(data);
  return copy.buffer;
}

async function getHistoryFolder(
  create: boolean,
): Promise<RuntimeFolder | null> {
  const dataFolder = await fileSystem().getDataFolder();
  try {
    const entry = await dataFolder.getEntry(HISTORY_FOLDER_NAME);
    return entry.isFolder ? (entry as RuntimeFolder) : null;
  } catch {
    return create ? dataFolder.createFolder(HISTORY_FOLDER_NAME) : null;
  }
}

async function getFile(
  folder: RuntimeFolder,
  name: string,
): Promise<RuntimeFile | null> {
  if (!name || !/^[a-zA-Z0-9_.-]+$/.test(name) || name === "." || name === "..")
    return null;
  try {
    const entry = await folder.getEntry(name);
    return entry.isFile ? (entry as RuntimeFile) : null;
  } catch {
    return null;
  }
}

function parseDataUrl(
  url: string,
): { mimeType: string; data: ArrayBuffer } | null {
  const match = /^data:([^;,]+)?;base64,(.+)$/s.exec(url);
  if (!match) return null;
  return {
    mimeType: match[1] || "image/png",
    data: base64ToArrayBuffer(match[2]),
  };
}

function detectImageMime(data: Uint8Array): string {
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  ) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8) {
    return "image/jpeg";
  }
  if (
    data.length >= 12 &&
    String.fromCharCode(...data.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...data.slice(8, 12)) === "WEBP"
  ) {
    return "image/webp";
  }
  return "image/png";
}

async function readImageSource(
  url: string,
): Promise<{ data: ArrayBuffer; mimeType: string }> {
  const inline = parseDataUrl(url);
  if (inline) return inline;
  if (!/^[a-z][a-z\d+.-]*:/i.test(url)) {
    return { data: base64ToArrayBuffer(url), mimeType: "image/png" };
  }

  const { data, mimeType: headerMime } = await readImageBytes(url);
  return {
    data,
    mimeType:
      headerMime && headerMime.startsWith("image/")
        ? headerMime
        : detectImageMime(new Uint8Array(data)),
  };
}

async function persistResult(
  folder: RuntimeFolder,
  existingNames: Set<string>,
  task: Task,
  url: string,
  index: number,
  budget: { remaining: number },
  originalUrl = "",
): Promise<PersistedResult> {
  const fileName = `${safeAssetPrefix(task.taskId)}_result_${index}.bin`;
  let mimeType: string | undefined;

  if (!existingNames.has(fileName)) {
    if (budget.remaining <= 0) throw new Error("Result cache limit reached");
    const image = await readImageSource(url);
    if (image.data.byteLength > budget.remaining)
      throw new Error("Result cache limit reached");
    const file = await folder.createFile(fileName, { overwrite: true });
    await file.write(image.data, { format: storageFormats().binary });
    mimeType = image.mimeType;
    existingNames.add(fileName);
    invalidAssets.delete(fileName);
    budget.remaining -= image.data.byteLength;
  }

  return {
    originalUrl: url.startsWith("http") ? url : originalUrl,
    fileName,
    mimeType,
  };
}

async function persistFrame(
  folder: RuntimeFolder,
  existingNames: Set<string>,
  task: Task,
  frame: RegistrationFrame,
  budget: { remaining: number },
): Promise<PersistedFrame> {
  const prefix = safeAssetPrefix(task.taskId);
  const dataFileName = `${prefix}_reference.bin`;
  if (!existingNames.has(dataFileName)) {
    if (frame.data.byteLength > budget.remaining)
      throw new Error("Result cache limit reached");
    const file = await folder.createFile(dataFileName, { overwrite: true });
    await file.write(copyArrayBuffer(frame.data), {
      format: storageFormats().binary,
    });
    existingNames.add(dataFileName);
    budget.remaining -= frame.data.byteLength;
  }

  let validMaskFileName: string | undefined;
  if (frame.validMask) {
    validMaskFileName = `${prefix}_reference_mask.bin`;
    if (!existingNames.has(validMaskFileName)) {
      if (frame.validMask.byteLength > budget.remaining)
        throw new Error("Result cache limit reached");
      const file = await folder.createFile(validMaskFileName, {
        overwrite: true,
      });
      await file.write(copyArrayBuffer(frame.validMask), {
        format: storageFormats().binary,
      });
      existingNames.add(validMaskFileName);
      budget.remaining -= frame.validMask.byteLength;
    }
  }

  return {
    width: frame.width,
    height: frame.height,
    components: frame.components,
    dataFileName,
    validMaskFileName,
  };
}

async function persistNow(tasks: Record<string, Task>): Promise<void> {
  if (!getTaskHistoryPersistenceEnabled()) return;
  const retained = selectPersistableTaskHistory(
    tasks,
    getTaskHistoryRetentionHours(),
  );
  const folder = await getHistoryFolder(true);
  if (!folder) return;

  const entries = await folder.getEntries();
  const previous = await readHistoryIndex(folder, HISTORY_INDEX_NAME);
  const backup =
    previous ?? (await readHistoryIndex(folder, HISTORY_BACKUP_NAME));
  const committedAssets = new Set(historyAssetNames(backup));
  const sizes = await Promise.all(
    entries
      .filter((entry) => entry.isFile)
      .map(async (entry) => (await entry.getMetadata()).size),
  );
  const usedBytes = sizes.reduce((total, size) => total + size, 0);
  useHistoryHealth.setState({ cacheBytes: usedBytes });
  const budget = {
    remaining: getTaskHistoryCacheLimitMb() * 1024 * 1024 - usedBytes,
  };
  // An asset left by an interrupted write is not reusable until a valid index references it.
  const existingNames = new Set(
    entries
      .map((entry) => entry.name)
      .filter((name) => committedAssets.has(name) && !invalidAssets.has(name)),
  );
  const keepNames = new Set<string>([HISTORY_INDEX_NAME, HISTORY_BACKUP_NAME]);
  let partial = false;
  const persistedTasks: PersistedTask[] = [];

  for (const task of Object.values(retained)) {
    const previousTask = backup?.tasks.find(
      (entry) => entry?.task?.taskId === task.taskId,
    );
    const results: PersistedResult[] = [];
    for (let index = 0; index < task.resultUrls.length; index++) {
      try {
        const result = await persistResult(
          folder,
          existingNames,
          task,
          task.resultUrls[index],
          index,
          budget,
          previousTask?.results?.[index]?.originalUrl ?? "",
        );
        results.push(result);
        if (result.fileName) keepNames.add(result.fileName);
      } catch (error) {
        partial = true;
        console.warn("[TaskHistory] result cache failed", {
          taskId: task.taskId,
          index,
          error: error instanceof Error ? error.message : String(error),
        });
        results.push({
          originalUrl: /^https?:/.test(task.resultUrls[index])
            ? task.resultUrls[index]
            : "",
        });
      }
    }

    let registrationReference: PersistedFrame | undefined = task.deferredHistory
      ? deferredHistories.get(task.taskId)?.registrationReference
      : undefined;
    if (registrationReference) {
      keepNames.add(registrationReference.dataFileName);
      if (registrationReference.validMaskFileName)
        keepNames.add(registrationReference.validMaskFileName);
    }
    if (task.registrationReference) {
      try {
        registrationReference = await persistFrame(
          folder,
          existingNames,
          task,
          task.registrationReference,
          budget,
        );
        keepNames.add(registrationReference.dataFileName);
        if (registrationReference.validMaskFileName) {
          keepNames.add(registrationReference.validMaskFileName);
        }
      } catch (error) {
        partial = true;
        console.warn("[TaskHistory] reference cache failed", error);
      }
    }

    const selectedResultIndex = task.deferredHistory
      ? (deferredHistories.get(task.taskId)?.selectedResultIndex ?? -1)
      : task.currentSelectedUrl
        ? task.resultUrls.indexOf(task.currentSelectedUrl)
        : -1;
    const {
      resultUrls: _results,
      currentSelectedUrl: _selected,
      registrationReference: _reference,
      checkpoint: _checkpoint,
      deferredHistory: _deferred,
      ...taskData
    } = task;
    let checkpointFileName: string | undefined;
    if (task.checkpoint) {
      checkpointFileName = `${safeAssetPrefix(task.taskId)}_checkpoint.json`;
      if (!existingNames.has(checkpointFileName)) {
        const checkpointFile = await folder.createFile(checkpointFileName, {
          overwrite: true,
        });
        await checkpointFile.write(JSON.stringify(task.checkpoint), {
          format: storageFormats().utf8,
        });
      }
      keepNames.add(checkpointFileName);
    }
    persistedTasks.push({
      checkpointFileName,
      task: taskData,
      results,
      selectedResultIndex,
      registrationReference,
    });
  }

  const history: PersistedHistory = {
    version: HISTORY_SCHEMA_VERSION,
    savedAt: Date.now(),
    tasks: persistedTasks,
  };
  // Keep the previous valid snapshot and all of its assets until the next commit.
  // A crash while overwriting either index always leaves the other valid index intact.
  if (previous) {
    const backupFile = await folder.createFile(HISTORY_BACKUP_NAME, {
      overwrite: true,
    });
    await backupFile.write(JSON.stringify(previous), {
      format: storageFormats().utf8,
    });
  }
  for (const entry of backup?.tasks ?? []) {
    if (!entry || !Array.isArray(entry.results)) continue;
    if (entry.checkpointFileName) keepNames.add(entry.checkpointFileName);
    for (const result of entry.results ?? []) {
      if (result?.fileName) keepNames.add(result.fileName);
    }
    if (entry.registrationReference) {
      keepNames.add(entry.registrationReference.dataFileName);
      if (entry.registrationReference.validMaskFileName)
        keepNames.add(entry.registrationReference.validMaskFileName);
    }
  }
  const indexFile = await folder.createFile(HISTORY_INDEX_NAME, {
    overwrite: true,
  });
  await indexFile.write(JSON.stringify(history), {
    format: storageFormats().utf8,
  });

  await Promise.all(
    entries
      .filter((entry) => entry.isFile && !keepNames.has(entry.name))
      .map((entry) =>
        entry.delete().catch((error) => {
          partial = true;
          console.warn("[TaskHistory] cache cleanup failed", error);
        }),
      ),
  );
  reportHistoryIssue(partial ? "partial" : null);
  const finalEntries = await folder.getEntries();
  const finalSizes = await Promise.all(
    finalEntries
      .filter((entry) => entry.isFile)
      .map(async (entry) => (await entry.getMetadata()).size),
  );
  useHistoryHealth.setState({
    cacheBytes: finalSizes.reduce((total, size) => total + size, 0),
  });
}

/** Flush immediately for startup/settings flows and deterministic tests. */
export async function persistTaskHistoryImmediately(
  tasks: Record<string, Task>,
): Promise<void> {
  if (restoreState !== "ready") return;
  await enqueueHistoryIo(async () => {
    if (restoreState === "ready") await persistNow(tasks);
  }).catch((error) => {
    reportHistoryIssue("save");
    throw error;
  });
}

function isPersistedHistory(value: unknown): value is PersistedHistory {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PersistedHistory>;
  return (
    candidate.version === HISTORY_SCHEMA_VERSION &&
    Array.isArray(candidate.tasks)
  );
}

async function readHistoryIndex(
  folder: RuntimeFolder,
  name: string,
): Promise<PersistedHistory | null> {
  const file = await getFile(folder, name);
  if (!file) return null;
  try {
    const raw = await file.read({ format: storageFormats().utf8 });
    if (typeof raw !== "string") return null;
    const value: unknown = JSON.parse(raw);
    return isPersistedHistory(value) ? value : null;
  } catch (error) {
    console.warn("[TaskHistory] index unavailable", name, error);
    return null;
  }
}

async function restoreFrame(
  folder: RuntimeFolder,
  persisted: PersistedFrame,
): Promise<RegistrationFrame | null> {
  const dataFile = await getFile(folder, persisted.dataFileName);
  if (!dataFile) return null;
  const data = await dataFile.read({ format: storageFormats().binary });
  if (!(data instanceof ArrayBuffer)) return null;
  if (
    !Number.isInteger(persisted.width) ||
    !Number.isInteger(persisted.height) ||
    !Number.isInteger(persisted.components) ||
    persisted.width <= 0 ||
    persisted.height <= 0 ||
    persisted.components <= 0 ||
    data.byteLength !==
      persisted.width * persisted.height * persisted.components
  )
    throw new Error("Invalid cached reference dimensions");

  let validMask: Uint8Array | undefined;
  if (persisted.validMaskFileName) {
    const maskFile = await getFile(folder, persisted.validMaskFileName);
    const maskData = await maskFile?.read({ format: storageFormats().binary });
    if (maskData instanceof ArrayBuffer) validMask = new Uint8Array(maskData);
    if (validMask && validMask.length !== persisted.width * persisted.height)
      throw new Error("Invalid cached reference mask");
  }

  return {
    width: persisted.width,
    height: persisted.height,
    components: persisted.components,
    data: new Uint8Array(data),
    validMask,
  };
}

async function restoreResultUrl(
  folder: RuntimeFolder,
  result: PersistedResult,
): Promise<string> {
  if (!result.fileName) return result.originalUrl;
  const file = await getFile(folder, result.fileName);
  if (!file) return result.originalUrl;
  const raw = await file
    .read({ format: storageFormats().binary })
    .catch((error) => {
      invalidAssets.add(result.fileName!);
      throw error;
    });
  if (!(raw instanceof ArrayBuffer) || raw.byteLength === 0) {
    invalidAssets.add(result.fileName);
    throw new Error("Cached image is empty or unreadable");
  }
  const mimeType = result.mimeType || detectImageMime(new Uint8Array(raw));
  return URL.createObjectURL(new Blob([raw], { type: mimeType }));
}

export async function loadPersistedTaskHistory(
  options: { lazyAssets?: boolean } = {},
): Promise<Record<string, Task>> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const operationVersion = ++historyOperationVersion;
  restoreState = "loading";
  const markReady = () => {
    if (historyOperationVersion === operationVersion) restoreState = "ready";
  };

  return enqueueHistoryIo(async () => {
    try {
      if (!getTaskHistoryPersistenceEnabled()) {
        markReady();
        return {};
      }
      const folder = await getHistoryFolder(false);
      if (!folder) {
        markReady();
        return {};
      }
      const indexFile = await getFile(folder, HISTORY_INDEX_NAME);
      const backupFile = await getFile(folder, HISTORY_BACKUP_NAME);
      if (!indexFile && !backupFile) {
        markReady();
        return {};
      }

      const primary = await readHistoryIndex(folder, HISTORY_INDEX_NAME);
      const history =
        primary ?? (await readHistoryIndex(folder, HISTORY_BACKUP_NAME));
      if (!history) {
        throw new Error("Task history schema is unsupported or invalid");
      }
      let partial = !primary;

      const cutoff =
        Date.now() - getTaskHistoryRetentionHours() * 60 * 60 * 1000;
      const restored: Record<string, Task> = {};
      for (const persisted of history.tasks) {
        if (
          !persisted?.task?.taskId ||
          (persisted.task.completedAt ?? persisted.task.createdAt) < cutoff
        ) {
          continue;
        }
        let checkpoint: Task["checkpoint"];
        if (persisted.checkpointFileName) {
          try {
            const file = await getFile(folder, persisted.checkpointFileName);
            const raw = await file?.read({ format: storageFormats().utf8 });
            const value = typeof raw === "string" ? JSON.parse(raw) : null;
            if (
              !value ||
              typeof value.sdkModelId !== "string" ||
              typeof value.taskId !== "string" ||
              !value.params ||
              typeof value.params !== "object" ||
              Array.isArray(value.params) ||
              (value.providerId !== undefined &&
                typeof value.providerId !== "string") ||
              (value.credentialFingerprint !== undefined &&
                typeof value.credentialFingerprint !== "string")
            )
              throw new Error("Invalid task checkpoint");
            checkpoint = {
              sdkModelId: value.sdkModelId,
              taskId: value.taskId,
              params: value.params,
              ...(value.providerId ? { providerId: value.providerId } : {}),
              ...(value.credentialFingerprint
                ? { credentialFingerprint: value.credentialFingerprint }
                : {}),
            };
          } catch (error) {
            partial = true;
            console.warn("[TaskHistory] checkpoint restore failed", error);
          }
        }
        if (
          !Array.isArray(persisted.results) ||
          !persisted.results.every(
            (result) => result && typeof result.originalUrl === "string",
          ) ||
          !["running", "completed", "failed", "cancelled"].includes(
            persisted.task.status,
          ) ||
          !Number.isFinite(persisted.task.createdAt)
        ) {
          partial = true;
          continue;
        }
        const resultUrls = options.lazyAssets
          ? persisted.results.map((result) => result.originalUrl || "")
          : await Promise.all(
              persisted.results.map(async (result) => {
                try {
                  return await restoreResultUrl(folder, result);
                } catch (error) {
                  partial = true;
                  console.warn("[TaskHistory] result restore failed", error);
                  return result?.originalUrl || "";
                }
              }),
            );
        const registrationReference =
          !options.lazyAssets && persisted.registrationReference
            ? await restoreFrame(folder, persisted.registrationReference).catch(
                (error) => {
                  partial = true;
                  console.warn("[TaskHistory] reference restore failed", error);
                  return null;
                },
              )
            : null;
        restored[persisted.task.taskId] = {
          ...persisted.task,
          checkpoint,
          deferredHistory: options.lazyAssets === true,
          ...(persisted.task.status === "running"
            ? {
                status: "failed" as const,
                interrupted: true,
                progress: 0,
                completedAt: Date.now(),
              }
            : {}),
          resultUrls,
          currentSelectedUrl:
            resultUrls[persisted.selectedResultIndex] ?? resultUrls[0] ?? null,
          registrationReference,
          lastPlacedLayerId: null,
          eraseStencilLayerId: null,
          lastPlacementSettingsKey: null,
          isOpen: false,
        };
        if (options.lazyAssets)
          deferredHistories.set(persisted.task.taskId, persisted);
      }
      markReady();
      reportHistoryIssue(partial ? "partial" : null);
      console.log("[TaskHistory] restored", {
        tasks: Object.keys(restored).length,
        retentionHours: getTaskHistoryRetentionHours(),
      });
      return restored;
    } catch (error) {
      if (historyOperationVersion === operationVersion) {
        restoreState = "failed";
        reportHistoryIssue("restore");
      }
      console.warn(
        "[TaskHistory] restore failed",
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }
  });
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
export async function loadDeferredHistoryAssets(
  taskId: string,
): Promise<
  Pick<Task, "resultUrls" | "currentSelectedUrl" | "registrationReference">
> {
  return enqueueHistoryIo(async () => {
    const persisted = deferredHistories.get(taskId);
    const folder = await getHistoryFolder(false);
    if (!persisted || !folder) throw new Error("Cached task is unavailable");
    const resultUrls: string[] = [];
    for (const result of persisted.results) {
      try {
        resultUrls.push(await restoreResultUrl(folder, result));
      } catch (error) {
        reportHistoryIssue("partial");
        console.warn("[TaskHistory] cached image unavailable", error);
        resultUrls.push(result.originalUrl || "");
      }
    }
    const registrationReference = persisted.registrationReference
      ? await restoreFrame(folder, persisted.registrationReference).catch(
          (error) => {
            reportHistoryIssue("partial");
            console.warn("[TaskHistory] reference unavailable", error);
            return null;
          },
        )
      : null;
    return {
      resultUrls,
      currentSelectedUrl:
        resultUrls[persisted.selectedResultIndex] ?? resultUrls[0] ?? null,
      registrationReference,
    };
  });
}

let restoreState: RestoreState = "ready";
let historyOperationVersion = 0;
let historyIoQueue: Promise<void> = Promise.resolve();

function enqueueHistoryIo<T>(operation: () => Promise<T>): Promise<T> {
  const result = historyIoQueue.then(operation, operation);
  historyIoQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export function scheduleTaskHistoryPersistence(
  tasks: Record<string, Task>,
): void {
  if (persistTimer) clearTimeout(persistTimer);
  if (!getTaskHistoryPersistenceEnabled() || restoreState !== "ready") return;
  const snapshot = { ...tasks };
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (restoreState !== "ready") return;
    void enqueueHistoryIo(async () => {
      if (restoreState === "ready") await persistNow(snapshot);
    }).catch((error) => {
      reportHistoryIssue("save");
      console.warn(
        "[TaskHistory] persist failed",
        error instanceof Error ? error.message : String(error),
      );
    });
  }, PERSIST_DEBOUNCE_MS);
}

export async function clearPersistedTaskHistory(): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const operationVersion = ++historyOperationVersion;
  restoreState = "loading";
  await enqueueHistoryIo(async () => {
    try {
      const folder = await getHistoryFolder(false);
      if (folder) {
        const entries = await folder.getEntries();
        await Promise.all(entries.map((entry) => entry.delete()));
        await folder.delete();
      }
      if (historyOperationVersion === operationVersion) {
        restoreState = "ready";
      }
      console.log("[TaskHistory] cleared");
      useHistoryHealth.setState({ cacheBytes: 0 });
      deferredHistories.clear();
      invalidAssets.clear();
    } catch (error) {
      if (historyOperationVersion === operationVersion) {
        restoreState = "failed";
      }
      throw error;
    }
  });
}
