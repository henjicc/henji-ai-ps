import type { RegistrationFrame } from "../core/registration";
import type {
  ComfyOutputArtifact,
  ComfyOutputRole,
  ComfyToolTaskResult,
} from "../core/types/comfyui";
import {
  isValidEraseRevealMask,
  type EraseRevealMask,
} from "../tools/erase/geometry";
import type { SelectionMask } from "../photoshop/queries/selection";
import {
  appendBoundedTraceEvent,
  normalizePersistedDiagnostics,
} from "../core/types/task-diagnostic";
import type { StoredTaskReferenceImage, Task } from "./task-store";
import { base64ToArrayBuffer } from "../shared/utils";
import { isDataUrl } from "../core/media/data-url";
import { isSvgBytes, sanitizeSvgBytes } from "../core/media/svg-sanitize";
import {
  detectCorruptOrNonImagePayload,
  inspectImageBytes,
  parseAnyDataUrl,
  prepareMediaBytesForPlacement,
} from "../core/media/image-inspection";
import { uxp } from "../globals";
import { readImageBytes } from "../infrastructure/network/read-image";
import { isAllowedLayerImageUrl } from "../infrastructure/filesystem/layer-stack-files";
import { getComfyAllowedHttpOrigins } from "../infrastructure/comfyui";
import { reportHistoryIssue, useHistoryHealth } from "./history-health";
import {
  getTaskHistoryPersistenceEnabled,
  getTaskHistoryRetentionHours,
  getTaskHistoryCacheLimitMb,
} from "../infrastructure/storage";

export const HISTORY_FOLDER_NAME = "task-history-v3";
const LEGACY_HISTORY_FOLDER_NAMES = ["task-history-v1", "task-history-v2"];
const HISTORY_INDEX_NAME = "history.json";
const HISTORY_BACKUP_NAME = "history.backup.json";
const HISTORY_SCHEMA_VERSION = 3;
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

interface PersistedEraseMask {
  width: number;
  height: number;
  bounds: { left: number; top: number; width: number; height: number };
  documentWidth: number;
  documentHeight: number;
  expandPixels: number;
  dataFileName: string;
}

interface PersistedSelectionMask {
  width: number;
  height: number;
  bounds: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  dataFileName: string;
}

interface PersistedReferenceImage {
  originalUrl: string;
  fileName?: string;
  mimeType?: string;
  name?: string;
  layerId?: number;
  artboardId?: number;
  artboardDocumentId?: number;
}

type PersistedTaskData = Omit<
  Task,
  | "resultUrls"
  | "currentSelectedUrl"
  | "registrationReference"
  | "eraseMask"
  | "selectionMask"
  | "referenceImages"
  | "checkpoint"
  | "deferredHistory"
  | "autoPlacedFirst"
>;

interface PersistedTask {
  checkpointFileName?: string;
  task: PersistedTaskData;
  results: PersistedResult[];
  selectedResultIndex: number;
  registrationReference?: PersistedFrame;
  eraseMask?: PersistedEraseMask;
  selectionMask?: PersistedSelectionMask;
  referenceImages?: PersistedReferenceImage[];
}

interface PersistedHistory {
  version: number;
  savedAt: number;
  tasks: PersistedTask[];
}

interface PendingRemoteAsset {
  taskId: string;
  index: number;
  url: string;
}

type IndexReadResult =
  | { status: "missing" }
  | { status: "ok"; history: PersistedHistory }
  | { status: "corrupt"; error: unknown }
  | { status: "io_error"; error: unknown };

const deferredHistories = new Map<string, PersistedTask>();
const persistedResultMeta = new Map<string, PersistedResult[]>();
const persistedSelectedIndices = new Map<string, number>();
const invalidAssets = new Set<string>();
const failedInlineResultSlots = new Set<string>();
const failedPersistTasks = new Set<string>();
const inFlightAssetDownloads = new Map<string, Promise<void>>();
const persistedAssetsListeners = new Set<() => void>();

export type TaskResultPersistState = "persisted" | "pending" | "unavailable";

export interface PersistedTaskCommitSummary {
  taskId: string;
  snapshotTask: Task;
  persistedEntry: PersistedTask;
  allInlineResultsPersisted: boolean;
  allSidecarAssetsPersisted: boolean;
}

type PersistedCommitHandler = (
  entries: readonly PersistedTaskCommitSummary[],
) => void;

let persistedCommitHandler: PersistedCommitHandler | null = null;

function notifyPersistedAssetsChanged(): void {
  for (const listener of persistedAssetsListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors so persistence I/O never aborts.
    }
  }
}

export function onPersistedAssetsChanged(listener: () => void): () => void {
  persistedAssetsListeners.add(listener);
  return () => {
    persistedAssetsListeners.delete(listener);
  };
}

export function registerPersistedTaskDehydrator(
  handler: PersistedCommitHandler | null,
): void {
  persistedCommitHandler = handler;
}

export function markTaskAsDeferredHistory(
  taskId: string,
  persistedEntry: PersistedTask,
  selectedResultIndex: number,
): void {
  deferredHistories.set(taskId, {
    ...persistedEntry,
    selectedResultIndex,
  });
  persistedSelectedIndices.set(taskId, selectedResultIndex);
}

function markTasksPersistFailed(tasks: Record<string, Task>): void {
  let changed = false;
  for (const taskId of Object.keys(tasks)) {
    if (!failedPersistTasks.has(taskId)) {
      failedPersistTasks.add(taskId);
      changed = true;
    }
  }
  if (changed) {
    notifyPersistedAssetsChanged();
  }
}

export function getPersistedResultMeta(
  taskId: string,
  index: number,
): { originalUrl: string; fileName?: string; mimeType?: string } | undefined {
  const list = persistedResultMeta.get(taskId);
  const item = list?.[index];
  if (!item) return undefined;
  if (item.fileName && invalidAssets.has(item.fileName)) {
    return { originalUrl: item.originalUrl, mimeType: item.mimeType };
  }
  return item;
}

export function getPersistedSelectedResultIndex(
  taskId: string,
): number | undefined {
  return persistedSelectedIndices.get(taskId);
}

export function getTaskResultPersistState(
  taskId: string,
  index: number,
): TaskResultPersistState {
  if (getPersistedResultMeta(taskId, index)?.fileName) {
    return "persisted";
  }
  if (!getTaskHistoryPersistenceEnabled() || restoreState === "failed") {
    return "unavailable";
  }
  if (
    failedInlineResultSlots.has(`${taskId}:${index}`) ||
    failedPersistTasks.has(taskId)
  ) {
    return "unavailable";
  }
  return "pending";
}

export function getExpectedTaskResultSize(
  task: Pick<Task, "toolResult">,
  index: number,
): { width: number; height: number } | undefined {
  if (task.toolResult?.kind !== "layer-decomposition") return undefined;
  const layer = task.toolResult.stack?.outputs?.[index];
  if (
    layer &&
    typeof layer.width === "number" &&
    layer.width > 0 &&
    typeof layer.height === "number" &&
    layer.height > 0
  ) {
    return {
      width: Math.round(layer.width),
      height: Math.round(layer.height),
    };
  }
  return undefined;
}

function syncPersistedResultMetaFromTasks(
  tasks: readonly PersistedTask[],
): void {
  persistedResultMeta.clear();
  persistedSelectedIndices.clear();
  for (const entry of tasks) {
    if (!entry?.task?.taskId || !Array.isArray(entry.results)) continue;
    persistedResultMeta.set(
      entry.task.taskId,
      entry.results.map((item) => ({ ...item })),
    );
    persistedSelectedIndices.set(entry.task.taskId, entry.selectedResultIndex);
  }
}

function isNotFoundError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "string") {
    return /not found|couldn['’]?t (?:be )?found|could not (?:be )?found|couldn['’]?t find|could not find|cannot find|unable to find|missing entry|no such file|does not exist|doesn['’]?t exist|no entry|找不到/i.test(
      error,
    );
  }
  if (typeof error !== "object") return false;
  const code = "code" in error ? String(error.code) : "";
  const name = "name" in error ? String(error.name) : "";
  const message =
    error instanceof Error ? error.message : String(error);
  return (
    code === "ENOENT" ||
    name === "NotFoundError" ||
    /not found|couldn['’]?t (?:be )?found|could not (?:be )?found|couldn['’]?t find|could not find|cannot find|unable to find|missing entry|no such file|does not exist|doesn['’]?t exist|no entry|找不到/i.test(
      message,
    )
  );
}

function historyAssetNames(history: PersistedHistory | null): string[] {
  return (history?.tasks ?? []).flatMap((entry) => {
    if (!entry || !Array.isArray(entry.results)) return [];
    return [
      entry.checkpointFileName,
      entry.registrationReference?.dataFileName,
      entry.registrationReference?.validMaskFileName,
      entry.eraseMask?.dataFileName,
      entry.selectionMask?.dataFileName,
      ...entry.results.map((result) => result?.fileName),
      ...(entry.referenceImages ?? []).map((ref) => ref?.fileName),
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

async function deleteFolderRecursively(folder: RuntimeFolder): Promise<void> {
  const entries = await folder.getEntries();
  for (const entry of entries) {
    if (entry.isFolder) {
      await deleteFolderRecursively(entry as RuntimeFolder);
    } else {
      await entry.delete();
    }
  }
  await folder.delete();
}

async function findEntry(
  folder: RuntimeFolder,
  name: string,
): Promise<RuntimeEntry | null> {
  // Enumerating entries avoids UXP getEntry() throwing OS-localized missing-file
  // messages (e.g. Chinese Windows "系统找不到指定的文件" or "Couldn't find entry")
  // that vary across host versions and locales.
  const entries = await folder.getEntries();
  return entries.find((entry) => entry.name === name) ?? null;
}

async function cleanupLegacyDevHistoryFolder(): Promise<void> {
  try {
    const dataFolder = await fileSystem().getDataFolder();
    for (const legacyName of LEGACY_HISTORY_FOLDER_NAMES) {
      const entry = await findEntry(dataFolder, legacyName);
      if (!entry) continue;
      if (entry.isFolder) {
        await deleteFolderRecursively(entry as RuntimeFolder);
      } else {
        await entry.delete();
      }
    }
  } catch (error) {
    if (!isNotFoundError(error)) {
      console.warn("[TaskHistory] legacy folder cleanup skipped", error);
    }
  }
}

async function getHistoryFolder(
  create: boolean,
): Promise<RuntimeFolder | null> {
  const dataFolder = await fileSystem().getDataFolder();
  const entry = await findEntry(dataFolder, HISTORY_FOLDER_NAME);
  if (entry) {
    return entry.isFolder ? (entry as RuntimeFolder) : null;
  }
  return create ? dataFolder.createFolder(HISTORY_FOLDER_NAME) : null;
}

async function getFile(
  folder: RuntimeFolder,
  name: string,
): Promise<RuntimeFile | null> {
  if (!name || !/^[a-zA-Z0-9_.-]+$/.test(name) || name === "." || name === "..")
    return null;
  const entry = await findEntry(folder, name);
  return entry?.isFile ? (entry as RuntimeFile) : null;
}

function parseDataUrl(
  url: string,
): { mimeType: string; data: ArrayBuffer } | null {
  const parsed = parseAnyDataUrl(url);
  if (!parsed) return null;
  let bytes = parsed.bytes;
  const inspected = inspectImageBytes(bytes, parsed.mimeType);
  let mimeType =
    inspected.format !== "unknown" ? inspected.mimeType : parsed.mimeType;
  if (mimeType === "image/svg+xml" || isSvgBytes(bytes)) {
    const sanitized = sanitizeSvgBytes(bytes);
    bytes = sanitized.bytes;
    mimeType = "image/svg+xml";
  }
  return {
    mimeType,
    data: (bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        )) as ArrayBuffer,
  };
}

function detectImageMime(data: Uint8Array, mimeHint?: string): string {
  const inspected = inspectImageBytes(data, mimeHint);
  if (inspected.format !== "unknown" && inspected.mimeType.startsWith("image/")) {
    return inspected.mimeType;
  }
  if (mimeHint && mimeHint.toLowerCase().startsWith("image/")) {
    return mimeHint.toLowerCase();
  }
  return "image/png";
}

function decodeInlineImageSource(
  url: string,
): { data: ArrayBuffer; mimeType: string } {
  // Parse `data:` URLs without calling `.trim()` on multi-MB strings.
  const inline = parseDataUrl(url);
  if (inline) return inline;
  if (isDataUrl(url)) {
    throw new Error("Unsupported inline data URL encoding");
  }
  const trimmed = url.trim();
  const rawBytes = new Uint8Array(base64ToArrayBuffer(trimmed));
  const { bytes: safeBytes, media } = prepareMediaBytesForPlacement(rawBytes);
  return {
    data: (safeBytes.byteOffset === 0 &&
    safeBytes.byteLength === safeBytes.buffer.byteLength
      ? safeBytes.buffer
      : safeBytes.buffer.slice(
          safeBytes.byteOffset,
          safeBytes.byteOffset + safeBytes.byteLength,
        )) as ArrayBuffer,
    mimeType:
      media.format !== "unknown" && media.mimeType.startsWith("image/")
        ? media.mimeType
        : "image/png",
  };
}

async function downloadRemoteImage(
  url: string,
): Promise<{ data: ArrayBuffer; mimeType: string }> {
  const allowedOrigins = getComfyAllowedHttpOrigins();
  if (!isAllowedLayerImageUrl(url, allowedOrigins)) {
    throw new Error("Invalid remote image URL");
  }
  const { data, mimeType: headerMime, finalUrl } = await readImageBytes(url);
  if (
    finalUrl &&
    finalUrl !== url &&
    !isAllowedLayerImageUrl(finalUrl, allowedOrigins)
  ) {
    throw new Error("Invalid redirected remote image URL");
  }
  const bytes = new Uint8Array(data);
  const inspected = inspectImageBytes(bytes, headerMime);
  const corruptReason = detectCorruptOrNonImagePayload(bytes, inspected);
  if (corruptReason) {
    throw new Error(corruptReason);
  }
  // Magic bytes always take precedence over HTTP Content-Type so mislabeled
  // CDN responses (e.g. JPEG/WebP served as image/png) are cached accurately.
  const resolvedMime =
    inspected.format !== "unknown" && inspected.mimeType.startsWith("image/")
      ? inspected.mimeType
      : headerMime && headerMime.startsWith("image/")
        ? headerMime.toLowerCase()
        : "image/png";
  if (resolvedMime === "image/svg+xml" || isSvgBytes(bytes)) {
    const sanitized = sanitizeSvgBytes(bytes);
    return {
      data: sanitized.bytes.buffer.slice(
        sanitized.bytes.byteOffset,
        sanitized.bytes.byteOffset + sanitized.bytes.byteLength,
      ) as ArrayBuffer,
      mimeType: "image/svg+xml",
    };
  }
  return {
    data,
    mimeType: resolvedMime,
  };
}

async function computeFolderBytes(folder: RuntimeFolder): Promise<number> {
  const entries = await folder.getEntries();
  const sizes = await Promise.all(
    entries
      .filter((entry) => entry.isFile)
      .map(async (entry) => (await entry.getMetadata()).size),
  );
  return sizes.reduce((total, size) => total + size, 0);
}

async function persistInlineResult(
  folder: RuntimeFolder,
  existingNames: Set<string>,
  task: Task,
  url: string,
  index: number,
  budget: { remaining: number },
  previousResult?: PersistedResult,
): Promise<PersistedResult> {
  const fileName = `${safeAssetPrefix(task.taskId)}_result_${index}.bin`;
  if (existingNames.has(fileName) && previousResult?.fileName === fileName) {
    return {
      originalUrl: "",
      fileName,
      mimeType: previousResult.mimeType,
    };
  }
  if (budget.remaining <= 0) throw new Error("Result cache limit reached");
  const image = decodeInlineImageSource(url);
  if (image.data.byteLength > budget.remaining)
    throw new Error("Result cache limit reached");
  const file = await folder.createFile(fileName, { overwrite: true });
  await file.write(image.data, { format: storageFormats().binary });
  existingNames.add(fileName);
  invalidAssets.delete(fileName);
  budget.remaining -= image.data.byteLength;
  return {
    originalUrl: "",
    fileName,
    mimeType: image.mimeType,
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

async function persistEraseMask(
  folder: RuntimeFolder,
  existingNames: Set<string>,
  task: Task,
  mask: EraseRevealMask,
  budget: { remaining: number },
): Promise<PersistedEraseMask> {
  if (!isValidEraseRevealMask(mask)) {
    throw new Error("Invalid erase mask payload");
  }
  const dataFileName = `${safeAssetPrefix(task.taskId)}_erase_mask.bin`;
  if (!existingNames.has(dataFileName)) {
    if (mask.data.byteLength > budget.remaining) {
      throw new Error("Result cache limit reached");
    }
    const file = await folder.createFile(dataFileName, { overwrite: true });
    await file.write(copyArrayBuffer(mask.data), {
      format: storageFormats().binary,
    });
    existingNames.add(dataFileName);
    invalidAssets.delete(dataFileName);
    budget.remaining -= mask.data.byteLength;
  }
  return {
    width: mask.width,
    height: mask.height,
    bounds: {
      left: mask.bounds.left,
      top: mask.bounds.top,
      width: mask.bounds.width,
      height: mask.bounds.height,
    },
    documentWidth: mask.documentWidth,
    documentHeight: mask.documentHeight,
    expandPixels: mask.expandPixels,
    dataFileName,
  };
}

function isValidPersistedSelectionMask(mask: unknown): mask is SelectionMask {
  if (!mask || typeof mask !== "object") return false;
  const candidate = mask as Partial<SelectionMask>;
  if (
    !Number.isInteger(candidate.width) ||
    !Number.isInteger(candidate.height) ||
    (candidate.width ?? 0) <= 0 ||
    (candidate.height ?? 0) <= 0
  ) {
    return false;
  }
  const b = candidate.bounds;
  if (
    !b ||
    typeof b !== "object" ||
    !Number.isFinite(b.left) ||
    !Number.isFinite(b.top) ||
    !Number.isFinite(b.right) ||
    !Number.isFinite(b.bottom) ||
    !Number.isFinite(b.width) ||
    !Number.isFinite(b.height) ||
    b.width <= 0 ||
    b.height <= 0 ||
    b.right <= b.left ||
    b.bottom <= b.top
  ) {
    return false;
  }
  if (
    !(candidate.data instanceof Uint8Array) ||
    candidate.data.length !== candidate.width! * candidate.height!
  ) {
    return false;
  }
  for (let i = 0; i < candidate.data.length; i++) {
    if (candidate.data[i] > 0) return true;
  }
  return false;
}

async function persistSelectionMask(
  folder: RuntimeFolder,
  existingNames: Set<string>,
  task: Task,
  mask: SelectionMask,
  budget: { remaining: number },
): Promise<PersistedSelectionMask> {
  if (!isValidPersistedSelectionMask(mask)) {
    throw new Error("Invalid selection mask payload");
  }
  const dataFileName = `${safeAssetPrefix(task.taskId)}_sel_mask.bin`;
  if (!existingNames.has(dataFileName)) {
    if (mask.data.byteLength > budget.remaining) {
      throw new Error("Result cache limit reached");
    }
    const file = await folder.createFile(dataFileName, { overwrite: true });
    await file.write(copyArrayBuffer(mask.data), {
      format: storageFormats().binary,
    });
    existingNames.add(dataFileName);
    invalidAssets.delete(dataFileName);
    budget.remaining -= mask.data.byteLength;
  }
  return {
    width: mask.width,
    height: mask.height,
    bounds: {
      left: mask.bounds.left,
      top: mask.bounds.top,
      right: mask.bounds.right,
      bottom: mask.bounds.bottom,
      width: mask.bounds.width,
      height: mask.bounds.height,
    },
    dataFileName,
  };
}

function buildReferenceImageMeta(
  ref: Pick<
    StoredTaskReferenceImage,
    "name" | "layerId" | "artboardId" | "artboardDocumentId"
  >,
) {
  return {
    ...(ref.name ? { name: ref.name } : {}),
    ...(ref.layerId != null ? { layerId: ref.layerId } : {}),
    ...(ref.artboardId != null ? { artboardId: ref.artboardId } : {}),
    ...(ref.artboardDocumentId != null
      ? { artboardDocumentId: ref.artboardDocumentId }
      : {}),
  };
}

async function persistInlineReferenceImage(
  folder: RuntimeFolder,
  existingNames: Set<string>,
  task: Task,
  ref: StoredTaskReferenceImage,
  index: number,
  budget: { remaining: number },
  previousRef?: PersistedReferenceImage,
): Promise<PersistedReferenceImage> {
  const fileName = `${safeAssetPrefix(task.taskId)}_ref_${index}.bin`;
  const meta = buildReferenceImageMeta(ref);
  if (existingNames.has(fileName) && previousRef?.fileName === fileName) {
    return {
      originalUrl: "",
      fileName,
      mimeType: previousRef.mimeType,
      ...meta,
    };
  }
  if (budget.remaining <= 0) throw new Error("Result cache limit reached");
  const image = decodeInlineImageSource(ref.url);
  if (image.data.byteLength > budget.remaining) {
    throw new Error("Result cache limit reached");
  }
  const file = await folder.createFile(fileName, { overwrite: true });
  await file.write(image.data, { format: storageFormats().binary });
  existingNames.add(fileName);
  invalidAssets.delete(fileName);
  budget.remaining -= image.data.byteLength;
  return {
    originalUrl: "",
    fileName,
    mimeType: image.mimeType,
    ...meta,
  };
}

/**
 * Phase 1 (fast path): commit checkpoints, task metadata, local frames, and
 * inline data URLs without awaiting any remote network image downloads.
 */
async function commitIndexNow(
  tasks: Record<string, Task>,
): Promise<{ pendingRemoteAssets: PendingRemoteAsset[]; epoch: number }> {
  if (!getTaskHistoryPersistenceEnabled()) {
    return { pendingRemoteAssets: [], epoch: historyOperationVersion };
  }
  const retained = selectPersistableTaskHistory(
    tasks,
    getTaskHistoryRetentionHours(),
  );
  const folder = await getHistoryFolder(true);
  if (!folder) {
    return { pendingRemoteAssets: [], epoch: historyOperationVersion };
  }

  const entries = await folder.getEntries();
  const primaryRead = await readHistoryIndex(folder, HISTORY_INDEX_NAME);
  const previous = primaryRead.status === "ok" ? primaryRead.history : null;
  const backupRead = previous
    ? null
    : await readHistoryIndex(folder, HISTORY_BACKUP_NAME);
  const backup =
    previous ?? (backupRead?.status === "ok" ? backupRead.history : null);
  const committedAssets = new Set(historyAssetNames(backup));
  const usedBytes = await computeFolderBytes(folder);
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
  const commitSummaries: PersistedTaskCommitSummary[] = [];
  const pendingRemoteAssets: PendingRemoteAsset[] = [];

  for (const task of Object.values(retained)) {
    const previousTask = backup?.tasks.find(
      (entry) => entry?.task?.taskId === task.taskId,
    );
    const deferred = task.deferredHistory
      ? deferredHistories.get(task.taskId)
      : undefined;

    // 1. Always commit polling checkpoint immediately (tiny local JSON, zero network).
    let checkpointFileName: string | undefined;
    if (task.checkpoint) {
      checkpointFileName = `${safeAssetPrefix(task.taskId)}_checkpoint.json`;
      const checkpointFile = await folder.createFile(checkpointFileName, {
        overwrite: true,
      });
      await checkpointFile.write(JSON.stringify(task.checkpoint), {
        format: storageFormats().utf8,
      });
      keepNames.add(checkpointFileName);
    }

    // 2. Record result metadata immediately; defer remote HTTP downloads to Phase 2.
    const results: PersistedResult[] = [];
    if (deferred) {
      for (const prev of deferred.results) {
        results.push({ ...prev });
        if (prev.fileName) keepNames.add(prev.fileName);
      }
    } else {
      for (let index = 0; index < task.resultUrls.length; index++) {
        const url = task.resultUrls[index];
        const prevResult = previousTask?.results?.[index];
        const expectedFileName = `${safeAssetPrefix(task.taskId)}_result_${index}.bin`;

        if (url.startsWith("blob:")) {
          if (
            prevResult?.fileName &&
            !invalidAssets.has(prevResult.fileName) &&
            existingNames.has(prevResult.fileName)
          ) {
            results.push({ ...prevResult });
            keepNames.add(prevResult.fileName);
          } else {
            results.push({ originalUrl: prevResult?.originalUrl ?? "" });
          }
          continue;
        }

        if (/^https?:/i.test(url)) {
          if (
            prevResult?.fileName === expectedFileName &&
            !invalidAssets.has(expectedFileName) &&
            prevResult.originalUrl === url &&
            existingNames.has(expectedFileName)
          ) {
            results.push({
              originalUrl: url,
              fileName: expectedFileName,
              mimeType: prevResult.mimeType,
            });
            keepNames.add(expectedFileName);
          } else {
            results.push({ originalUrl: url });
            if (budget.remaining <= 0) {
              partial = true;
              console.warn("[TaskHistory] result cache failed", {
                taskId: task.taskId,
                index,
                error: "Result cache limit reached",
              });
            } else {
              pendingRemoteAssets.push({ taskId: task.taskId, index, url });
            }
          }
          continue;
        }

        // Inline data URL / base64 without a remote URL fallback: persist locally (zero network).
        if (url) {
          try {
            const persisted = await persistInlineResult(
              folder,
              existingNames,
              task,
              url,
              index,
              budget,
              prevResult,
            );
            results.push(persisted);
            if (persisted.fileName) {
              keepNames.add(persisted.fileName);
              failedInlineResultSlots.delete(`${task.taskId}:${index}`);
            } else {
              failedInlineResultSlots.add(`${task.taskId}:${index}`);
            }
          } catch (error) {
            partial = true;
            failedInlineResultSlots.add(`${task.taskId}:${index}`);
            console.warn("[TaskHistory] result cache failed", {
              taskId: task.taskId,
              index,
              error: error instanceof Error ? error.message : String(error),
            });
            results.push({ originalUrl: "" });
          }
        } else {
          results.push({ originalUrl: "" });
        }
      }
    }

    // 3. Local registration reference frame (pure memory bytes, zero network).
    let registrationReference: PersistedFrame | undefined =
      deferred?.registrationReference;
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

    // 4. Local erase reveal mask (independent history asset, preserved after checkpoint cleanup).
    let eraseMask: PersistedEraseMask | undefined = deferred?.eraseMask;
    if (eraseMask) {
      keepNames.add(eraseMask.dataFileName);
    }
    if (task.eraseMask) {
      try {
        eraseMask = await persistEraseMask(
          folder,
          existingNames,
          task,
          task.eraseMask,
          budget,
        );
        keepNames.add(eraseMask.dataFileName);
      } catch (error) {
        partial = true;
        console.warn("[TaskHistory] erase mask cache failed", error);
      }
    }

    // 5. Independent selection mask for non-rectangular/feathered selection restore.
    let selectionMask: PersistedSelectionMask | undefined =
      deferred?.selectionMask;
    if (selectionMask) {
      keepNames.add(selectionMask.dataFileName);
    }
    if (task.selectionMask) {
      try {
        selectionMask = await persistSelectionMask(
          folder,
          existingNames,
          task,
          task.selectionMask,
          budget,
        );
        keepNames.add(selectionMask.dataFileName);
      } catch (error) {
        partial = true;
        console.warn("[TaskHistory] selection mask cache failed", error);
      }
    }

    // 6. User-attached reference images (binary payloads stored outside history.json).
    let referenceImages: PersistedReferenceImage[] | undefined;
    if (deferred) {
      if (Array.isArray(deferred.referenceImages)) {
        referenceImages = deferred.referenceImages.map((prev) => {
          if (prev?.fileName) keepNames.add(prev.fileName);
          return { ...prev };
        });
      }
    } else if (Array.isArray(task.referenceImages)) {
      referenceImages = [];
      for (let index = 0; index < task.referenceImages.length; index++) {
        const ref = task.referenceImages[index];
        const prevRef = previousTask?.referenceImages?.[index];
        const meta = buildReferenceImageMeta(ref);
        if (ref.url.startsWith("blob:")) {
          if (prevRef?.fileName && existingNames.has(prevRef.fileName)) {
            referenceImages.push({
              originalUrl: prevRef.originalUrl ?? "",
              fileName: prevRef.fileName,
              mimeType: prevRef.mimeType,
              ...meta,
            });
            keepNames.add(prevRef.fileName);
          } else {
            referenceImages.push({
              originalUrl: prevRef?.originalUrl ?? "",
              ...meta,
            });
          }
          continue;
        }
        if (/^https?:/i.test(ref.url)) {
          const expectedFileName = `${safeAssetPrefix(task.taskId)}_ref_${index}.bin`;
          if (
            prevRef?.fileName === expectedFileName &&
            prevRef.originalUrl === ref.url &&
            existingNames.has(expectedFileName)
          ) {
            referenceImages.push({
              originalUrl: ref.url,
              fileName: expectedFileName,
              mimeType: prevRef.mimeType,
              ...meta,
            });
            keepNames.add(expectedFileName);
          } else {
            referenceImages.push({ originalUrl: ref.url, ...meta });
          }
          continue;
        }
        if (ref.url) {
          try {
            const persisted = await persistInlineReferenceImage(
              folder,
              existingNames,
              task,
              ref,
              index,
              budget,
              prevRef,
            );
            referenceImages.push(persisted);
            if (persisted.fileName) keepNames.add(persisted.fileName);
          } catch (error) {
            partial = true;
            console.warn("[TaskHistory] reference image cache failed", {
              taskId: task.taskId,
              index,
              error: error instanceof Error ? error.message : String(error),
            });
            referenceImages.push({ originalUrl: "", ...meta });
          }
        } else {
          referenceImages.push({ originalUrl: "", ...meta });
        }
      }
    }

    const selectedResultIndex = deferred
      ? deferred.selectedResultIndex
      : task.currentSelectedUrl
        ? task.resultUrls.indexOf(task.currentSelectedUrl)
        : -1;
    const {
      resultUrls: _results,
      currentSelectedUrl: _selected,
      registrationReference: _reference,
      eraseMask: _eraseMask,
      selectionMask: _selectionMask,
      referenceImages: _referenceImages,
      checkpoint: _checkpoint,
      deferredHistory: _deferred,
      autoPlacedFirst: _autoPlacedFirst,
      ...taskData
    } = task;

    const persistedEntry: PersistedTask = {
      checkpointFileName,
      task: taskData,
      results,
      selectedResultIndex,
      registrationReference,
      eraseMask,
      selectionMask,
      ...(referenceImages !== undefined ? { referenceImages } : {}),
    };
    persistedTasks.push(persistedEntry);

    if (!deferred) {
      const allInlineResultsPersisted = task.resultUrls.every((url, index) => {
        if (!url || /^https?:/i.test(url)) return true;
        const fileName = results[index]?.fileName;
        return Boolean(fileName && !invalidAssets.has(fileName));
      });
      const regOk =
        !task.registrationReference ||
        (Boolean(registrationReference?.dataFileName) &&
          (!task.registrationReference.validMask ||
            Boolean(registrationReference?.validMaskFileName)));
      const eraseOk = !task.eraseMask || Boolean(eraseMask?.dataFileName);
      const selOk = !task.selectionMask || Boolean(selectionMask?.dataFileName);
      const refsOk =
        !Array.isArray(task.referenceImages) ||
        (Array.isArray(referenceImages) &&
          referenceImages.length === task.referenceImages.length &&
          task.referenceImages.every((ref, index) => {
            if (!ref.url || /^https?:/i.test(ref.url)) return true;
            return Boolean(referenceImages?.[index]?.fileName);
          }));
      commitSummaries.push({
        taskId: task.taskId,
        snapshotTask: task,
        persistedEntry,
        allInlineResultsPersisted,
        allSidecarAssetsPersisted: regOk && eraseOk && selOk && refsOk,
      });
    }
  }

  const history: PersistedHistory = {
    version: HISTORY_SCHEMA_VERSION,
    savedAt: Date.now(),
    tasks: persistedTasks,
  };
  // Keep the previous valid snapshot and all of its assets until the next commit.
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
      if (result?.fileName && !invalidAssets.has(result.fileName)) {
        keepNames.add(result.fileName);
      }
    }
    if (entry.registrationReference) {
      keepNames.add(entry.registrationReference.dataFileName);
      if (entry.registrationReference.validMaskFileName)
        keepNames.add(entry.registrationReference.validMaskFileName);
    }
    if (entry.eraseMask?.dataFileName) {
      keepNames.add(entry.eraseMask.dataFileName);
    }
    if (entry.selectionMask?.dataFileName) {
      keepNames.add(entry.selectionMask.dataFileName);
    }
    for (const ref of entry.referenceImages ?? []) {
      if (ref?.fileName) keepNames.add(ref.fileName);
    }
  }
  const indexFile = await folder.createFile(HISTORY_INDEX_NAME, {
    overwrite: true,
  });
  await indexFile.write(JSON.stringify(history), {
    format: storageFormats().utf8,
  });
  syncPersistedResultMetaFromTasks(persistedTasks);

  // When tasks were explicitly cleared or expired, advance backup to the new index
  // immediately so deleted task assets are reclaimed now instead of lingering until a future write.
  const persistedIds = new Set(persistedTasks.map((item) => item.task.taskId));
  const shrunk =
    Boolean(previous) &&
    previous!.tasks.some((item) => !persistedIds.has(item.task.taskId));
  if (shrunk) {
    const backupFile = await folder.createFile(HISTORY_BACKUP_NAME, {
      overwrite: true,
    });
    await backupFile.write(JSON.stringify(history), {
      format: storageFormats().utf8,
    });
    keepNames.clear();
    keepNames.add(HISTORY_INDEX_NAME);
    keepNames.add(HISTORY_BACKUP_NAME);
    for (const entry of persistedTasks) {
      if (entry.checkpointFileName) keepNames.add(entry.checkpointFileName);
      for (const result of entry.results ?? []) {
        if (result?.fileName && !invalidAssets.has(result.fileName)) {
          keepNames.add(result.fileName);
        }
      }
      if (entry.registrationReference) {
        keepNames.add(entry.registrationReference.dataFileName);
        if (entry.registrationReference.validMaskFileName) {
          keepNames.add(entry.registrationReference.validMaskFileName);
        }
      }
      if (entry.eraseMask?.dataFileName) {
        keepNames.add(entry.eraseMask.dataFileName);
      }
      if (entry.selectionMask?.dataFileName) {
        keepNames.add(entry.selectionMask.dataFileName);
      }
      for (const ref of entry.referenceImages ?? []) {
        if (ref?.fileName) keepNames.add(ref.fileName);
      }
    }
  }

  for (const id of deferredHistories.keys()) {
    if (!persistedIds.has(id)) deferredHistories.delete(id);
  }
  failedPersistTasks.clear();
  for (const slotKey of failedInlineResultSlots) {
    const sep = slotKey.lastIndexOf(":");
    const slotTaskId = sep >= 0 ? slotKey.slice(0, sep) : slotKey;
    if (!persistedIds.has(slotTaskId)) failedInlineResultSlots.delete(slotKey);
  }
  for (const name of invalidAssets) {
    if (!keepNames.has(name)) invalidAssets.delete(name);
  }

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
  useHistoryHealth.setState({ cacheBytes: await computeFolderBytes(folder) });
  if (persistedCommitHandler && commitSummaries.length > 0) {
    try {
      persistedCommitHandler(commitSummaries);
    } catch (error) {
      console.warn("[TaskHistory] post-commit dehydrator failed", error);
    }
  }
  notifyPersistedAssetsChanged();
  return { pendingRemoteAssets, epoch: historyOperationVersion };
}

/**
 * Phase 2 (background): download remote result assets outside `historyIoQueue`,
 * then verify task identity, result slot URL, epoch, and cache budget before
 * patching the committed index.
 */
function scheduleRemoteAssetCaching(
  assets: readonly PendingRemoteAsset[],
  epoch: number,
): Promise<void> {
  if (assets.length === 0) return Promise.resolve();
  const jobs = assets.map((asset) => {
    const key = `${epoch}:${asset.taskId}:${asset.index}:${asset.url}`;
    const existing = inFlightAssetDownloads.get(key);
    if (existing) return existing;

    const job = (async () => {
      if (
        restoreState !== "ready" ||
        historyOperationVersion !== epoch ||
        !getTaskHistoryPersistenceEnabled()
      ) {
        return;
      }

      let image: { data: ArrayBuffer; mimeType: string };
      try {
        image = await downloadRemoteImage(asset.url);
      } catch (error) {
        if (
          restoreState === "ready" &&
          historyOperationVersion === epoch
        ) {
          reportHistoryIssue("partial");
          console.warn("[TaskHistory] result cache failed", {
            taskId: asset.taskId,
            index: asset.index,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }

      if (
        restoreState !== "ready" ||
        historyOperationVersion !== epoch ||
        !getTaskHistoryPersistenceEnabled()
      ) {
        return;
      }

      await enqueueHistoryIo(async () => {
        if (
          restoreState !== "ready" ||
          historyOperationVersion !== epoch ||
          !getTaskHistoryPersistenceEnabled()
        ) {
          return;
        }
        const folder = await getHistoryFolder(false);
        if (!folder) return;
        const currentRead = await readHistoryIndex(folder, HISTORY_INDEX_NAME);
        if (currentRead.status !== "ok") return;
        const current = currentRead.history;
        const taskEntry = current.tasks.find(
          (entry) => entry?.task?.taskId === asset.taskId,
        );
        // Never resurrect cleared/expired tasks or overwrite a newer result URL.
        if (!taskEntry) return;
        const slot = taskEntry.results[asset.index];
        if (!slot || slot.originalUrl !== asset.url) return;
        if (slot.fileName) return;

        const usedBytes = await computeFolderBytes(folder);
        const remaining =
          getTaskHistoryCacheLimitMb() * 1024 * 1024 - usedBytes;
        if (image.data.byteLength > remaining) {
          reportHistoryIssue("partial");
          console.warn("[TaskHistory] result cache failed", {
            taskId: asset.taskId,
            index: asset.index,
            error: "Result cache limit reached",
          });
          return;
        }

        const fileName = `${safeAssetPrefix(asset.taskId)}_result_${asset.index}.bin`;
        const file = await folder.createFile(fileName, { overwrite: true });
        await file.write(image.data, { format: storageFormats().binary });
        invalidAssets.delete(fileName);

        const backupFile = await folder.createFile(HISTORY_BACKUP_NAME, {
          overwrite: true,
        });
        await backupFile.write(JSON.stringify(current), {
          format: storageFormats().utf8,
        });

        const updated: PersistedHistory = {
          ...current,
          savedAt: Date.now(),
          tasks: current.tasks.map((entry) => {
            if (entry.task.taskId !== asset.taskId) return entry;
            const nextResults = entry.results.map((item, idx) =>
              idx === asset.index
                ? {
                    originalUrl: asset.url,
                    fileName,
                    mimeType: image.mimeType,
                  }
                : item,
            );
            const nextEntry = { ...entry, results: nextResults };
            if (deferredHistories.has(asset.taskId)) {
              deferredHistories.set(asset.taskId, nextEntry);
            }
            persistedResultMeta.set(
              asset.taskId,
              nextResults.map((item) => ({ ...item })),
            );
            return nextEntry;
          }),
        };

        const indexFile = await folder.createFile(HISTORY_INDEX_NAME, {
          overwrite: true,
        });
        await indexFile.write(JSON.stringify(updated), {
          format: storageFormats().utf8,
        });
        useHistoryHealth.setState({
          cacheBytes: await computeFolderBytes(folder),
        });
        notifyPersistedAssetsChanged();
      });
    })().finally(() => {
      if (inFlightAssetDownloads.get(key) === job) {
        inFlightAssetDownloads.delete(key);
      }
    });

    inFlightAssetDownloads.set(key, job);
    return job;
  });

  return Promise.all(jobs).then(() => undefined);
}

/**
 * Fast-commit path for accepted remote checkpoints (`onPending`): commits the
 * checkpoint and index immediately without waiting on remote result downloads.
 */
export async function persistTaskCheckpointImmediately(
  tasks: Record<string, Task>,
): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (restoreState !== "ready") return;
  const committed = await enqueueHistoryIo(async () => {
    if (restoreState !== "ready") {
      return { pendingRemoteAssets: [], epoch: historyOperationVersion };
    }
    return await commitIndexNow(tasks);
  }).catch((error) => {
    reportHistoryIssue("save");
    markTasksPersistFailed(tasks);
    throw error;
  });
  void scheduleRemoteAssetCaching(
    committed.pendingRemoteAssets,
    committed.epoch,
  );
}

/** Flush immediately for startup/settings flows and deterministic tests. */
export async function persistTaskHistoryImmediately(
  tasks: Record<string, Task>,
  options: { waitForAssets?: boolean } = {},
): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (restoreState !== "ready") return;
  const committed = await enqueueHistoryIo(async () => {
    if (restoreState !== "ready") {
      return { pendingRemoteAssets: [], epoch: historyOperationVersion };
    }
    return await commitIndexNow(tasks);
  }).catch((error) => {
    reportHistoryIssue("save");
    markTasksPersistFailed(tasks);
    throw error;
  });
  const caching = scheduleRemoteAssetCaching(
    committed.pendingRemoteAssets,
    committed.epoch,
  );
  if (options.waitForAssets !== false) {
    await caching;
  }
}

function isPersistedHistory(value: unknown): value is PersistedHistory {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PersistedHistory>;
  return (
    candidate.version === HISTORY_SCHEMA_VERSION &&
    Array.isArray(candidate.tasks)
  );
}

const VALID_COMFY_ROLES = new Set<ComfyOutputRole>([
  "edit_result",
  "generated_layer",
  "rgba_cutout",
  "ps_mask",
  "ps_selection",
  "layer_stack",
  "svg_vector",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidSelectionBounds(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.left === "number" &&
    Number.isFinite(value.left) &&
    typeof value.top === "number" &&
    Number.isFinite(value.top) &&
    typeof value.right === "number" &&
    Number.isFinite(value.right) &&
    typeof value.bottom === "number" &&
    Number.isFinite(value.bottom) &&
    typeof value.width === "number" &&
    Number.isFinite(value.width) &&
    typeof value.height === "number" &&
    Number.isFinite(value.height)
  );
}

function isValidComfyArtifact(value: unknown): value is ComfyOutputArtifact {
  if (!isPlainRecord(value)) return false;
  if (typeof value.nodeId !== "string" || !value.nodeId) return false;
  if (
    typeof value.resultIndex !== "number" ||
    !Number.isInteger(value.resultIndex) ||
    value.resultIndex < 0
  ) {
    return false;
  }
  if (
    typeof value.role !== "string" ||
    !VALID_COMFY_ROLES.has(value.role as ComfyOutputRole)
  ) {
    return false;
  }
  if (
    value.format !== undefined &&
    value.format !== "png" &&
    value.format !== "svg"
  ) {
    return false;
  }
  if (value.hasAlpha !== undefined && typeof value.hasAlpha !== "boolean") {
    return false;
  }
  if (value.remoteFile !== undefined) {
    if (
      !isPlainRecord(value.remoteFile) ||
      typeof value.remoteFile.filename !== "string" ||
      typeof value.remoteFile.subfolder !== "string" ||
      (value.remoteFile.type !== "temp" &&
        value.remoteFile.type !== "output" &&
        value.remoteFile.type !== "input")
    ) {
      return false;
    }
  }
  return true;
}

function isValidComfyToolTaskResult(
  value: unknown,
): value is ComfyToolTaskResult {
  if (!isPlainRecord(value) || value.kind !== "comfyui-outputs") return false;
  if (typeof value.workflowId !== "string" || !value.workflowId) return false;
  if (typeof value.workflowName !== "string") return false;
  if (
    !isPlainRecord(value.source) ||
    typeof value.source.documentId !== "number"
  ) {
    return false;
  }
  if (
    !Array.isArray(value.outputs) ||
    !value.outputs.every(isValidComfyArtifact)
  ) {
    return false;
  }
  if (value.cropPlan !== undefined) {
    const cp = value.cropPlan;
    if (
      !isPlainRecord(cp) ||
      typeof cp.documentWidth !== "number" ||
      typeof cp.documentHeight !== "number" ||
      !isValidSelectionBounds(cp.selectionBounds) ||
      !isValidSelectionBounds(cp.cropBounds) ||
      !isPlainRecord(cp.modelInputSize) ||
      typeof cp.modelInputSize.width !== "number" ||
      typeof cp.modelInputSize.height !== "number" ||
      typeof cp.featherRadius !== "number" ||
      typeof cp.maskExpandPixels !== "number"
    ) {
      return false;
    }
  }
  return true;
}

async function readHistoryIndex(
  folder: RuntimeFolder,
  name: string,
): Promise<IndexReadResult> {
  let file: RuntimeFile | null;
  try {
    file = await getFile(folder, name);
  } catch (error) {
    console.warn("[TaskHistory] index access failed", name, error);
    return { status: "io_error", error };
  }
  if (!file) return { status: "missing" };
  let raw: string | ArrayBuffer;
  try {
    raw = await file.read({ format: storageFormats().utf8 });
  } catch (error) {
    console.warn("[TaskHistory] index read failed", name, error);
    return { status: "io_error", error };
  }
  if (typeof raw !== "string") {
    return { status: "corrupt", error: new Error("Index is not UTF-8 text") };
  }
  try {
    const value: unknown = JSON.parse(raw);
    return isPersistedHistory(value)
      ? { status: "ok", history: value }
      : {
          status: "corrupt",
          error: new Error("Task history schema is unsupported or invalid"),
        };
  } catch (error) {
    console.warn("[TaskHistory] index unavailable", name, error);
    return { status: "corrupt", error };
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

async function restoreEraseMask(
  folder: RuntimeFolder,
  persisted: PersistedEraseMask,
): Promise<EraseRevealMask> {
  const dataFile = await getFile(folder, persisted.dataFileName);
  if (!dataFile) {
    invalidAssets.add(persisted.dataFileName);
    throw new Error("Cached erase mask file is missing");
  }
  const raw = await dataFile
    .read({ format: storageFormats().binary })
    .catch((error) => {
      invalidAssets.add(persisted.dataFileName);
      throw error;
    });
  if (!(raw instanceof ArrayBuffer)) {
    invalidAssets.add(persisted.dataFileName);
    throw new Error("Cached erase mask is unreadable");
  }
  const candidate: EraseRevealMask = {
    width: persisted.width,
    height: persisted.height,
    bounds: persisted.bounds,
    documentWidth: persisted.documentWidth,
    documentHeight: persisted.documentHeight,
    expandPixels: persisted.expandPixels,
    data: new Uint8Array(raw),
  };
  if (!isValidEraseRevealMask(candidate)) {
    invalidAssets.add(persisted.dataFileName);
    throw new Error("Invalid cached erase mask");
  }
  return candidate;
}

async function restoreSelectionMask(
  folder: RuntimeFolder,
  persisted: PersistedSelectionMask,
): Promise<SelectionMask> {
  const dataFile = await getFile(folder, persisted.dataFileName);
  if (!dataFile) {
    invalidAssets.add(persisted.dataFileName);
    throw new Error("Cached selection mask file is missing");
  }
  const raw = await dataFile
    .read({ format: storageFormats().binary })
    .catch((error) => {
      invalidAssets.add(persisted.dataFileName);
      throw error;
    });
  if (!(raw instanceof ArrayBuffer)) {
    invalidAssets.add(persisted.dataFileName);
    throw new Error("Cached selection mask is unreadable");
  }
  const candidate: SelectionMask = {
    width: persisted.width,
    height: persisted.height,
    bounds: persisted.bounds,
    data: new Uint8Array(raw),
  };
  if (!isValidPersistedSelectionMask(candidate)) {
    invalidAssets.add(persisted.dataFileName);
    throw new Error("Invalid cached selection mask");
  }
  return candidate;
}

async function restoreReferenceImages(
  folder: RuntimeFolder,
  persistedRefs: PersistedReferenceImage[] | undefined,
  onPartial?: (error: unknown) => void,
): Promise<StoredTaskReferenceImage[] | undefined> {
  if (!Array.isArray(persistedRefs)) return undefined;
  const restored: StoredTaskReferenceImage[] = [];
  for (const ref of persistedRefs) {
    if (!ref || typeof ref.originalUrl !== "string") {
      onPartial?.(new Error("Invalid persisted reference image entry"));
      continue;
    }
    let url = "";
    try {
      url = await restoreResultUrl(folder, ref);
    } catch (error) {
      onPartial?.(error);
      url = ref.originalUrl || "";
    }
    if (!url) continue;
    restored.push({
      url,
      ...buildReferenceImageMeta(ref),
    });
  }
  return restored;
}

async function restoreResultUrl(
  folder: RuntimeFolder,
  result: PersistedResult,
  expectedSize?: { width: number; height: number },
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
  const hintedMime =
    typeof result.mimeType === "string" &&
    result.mimeType.trim().toLowerCase().startsWith("image/")
      ? result.mimeType.trim().toLowerCase()
      : undefined;
  let safeBytes: Uint8Array;
  let resolvedMime: string;
  try {
    const prepared = prepareMediaBytesForPlacement(
      new Uint8Array(raw),
      hintedMime,
    );
    const corruptReason = detectCorruptOrNonImagePayload(
      prepared.bytes,
      prepared.media,
    );
    if (corruptReason) {
      throw new Error(corruptReason);
    }
    if (
      expectedSize &&
      typeof prepared.media.width === "number" &&
      prepared.media.width > 0 &&
      typeof prepared.media.height === "number" &&
      prepared.media.height > 0 &&
      (prepared.media.width !== expectedSize.width ||
        prepared.media.height !== expectedSize.height)
    ) {
      await file.delete().catch(() => {});
      throw new Error(
        `Cached layer dimensions (${prepared.media.width}x${prepared.media.height}) do not match expected (${expectedSize.width}x${expectedSize.height})`,
      );
    }
    safeBytes = prepared.bytes;
    resolvedMime =
      prepared.media.format !== "unknown" &&
      prepared.media.mimeType.startsWith("image/")
        ? prepared.media.mimeType
        : hintedMime || detectImageMime(safeBytes);
  } catch (error) {
    invalidAssets.add(result.fileName);
    throw error;
  }
  const safeBuffer = (
    safeBytes.byteOffset === 0 &&
    safeBytes.byteLength === safeBytes.buffer.byteLength
      ? safeBytes.buffer
      : safeBytes.buffer.slice(
          safeBytes.byteOffset,
          safeBytes.byteOffset + safeBytes.byteLength,
        )
  ) as ArrayBuffer;
  return URL.createObjectURL(new Blob([safeBuffer], { type: resolvedMime }));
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
        reportHistoryIssue(null);
        return {};
      }
      // Clean up legacy unreleased dev history folder safely without crashing.
      await cleanupLegacyDevHistoryFolder();

      const folder = await getHistoryFolder(false);
      if (!folder) {
        markReady();
        reportHistoryIssue(null);
        return {};
      }

      const primaryRead = await readHistoryIndex(folder, HISTORY_INDEX_NAME);
      const backupRead =
        primaryRead.status === "ok"
          ? ({ status: "missing" } as const)
          : await readHistoryIndex(folder, HISTORY_BACKUP_NAME);

      if (primaryRead.status === "missing" && backupRead.status === "missing") {
        markReady();
        reportHistoryIssue(null);
        return {};
      }

      const history =
        primaryRead.status === "ok"
          ? primaryRead.history
          : backupRead.status === "ok"
            ? backupRead.history
            : null;
      if (!history) {
        throw new Error("Task history schema is unsupported or invalid");
      }
      let partial = primaryRead.status !== "ok";

      const cutoff =
        Date.now() - getTaskHistoryRetentionHours() * 60 * 60 * 1000;
      const restored: Record<string, Task> = {};
      deferredHistories.clear();
      persistedResultMeta.clear();
      persistedSelectedIndices.clear();
      failedInlineResultSlots.clear();
      failedPersistTasks.clear();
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
              (value.engine !== undefined &&
                value.engine !== "sdk" &&
                value.engine !== "comfyui" &&
                value.engine !== "runninghub") ||
              (value.providerId !== undefined &&
                typeof value.providerId !== "string") ||
              (value.credentialFingerprint !== undefined &&
                typeof value.credentialFingerprint !== "string")
            )
              throw new Error("Invalid task checkpoint");
            checkpoint = {
              ...(value.engine ? { engine: value.engine } : {}),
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
          ![
            "create",
            "erase",
            "upscale",
            "layer-decomposition",
            "outpaint",
          ].includes(persisted.task.tabType) ||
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
              persisted.results.map(async (result, index) => {
                try {
                  return await restoreResultUrl(
                    folder,
                    result,
                    getExpectedTaskResultSize(persisted.task, index),
                  );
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
        const eraseMask =
          !options.lazyAssets && persisted.eraseMask
            ? await restoreEraseMask(folder, persisted.eraseMask).catch(
                (error) => {
                  partial = true;
                  console.warn("[TaskHistory] erase mask restore failed", error);
                  return null;
                },
              )
            : null;
        const selectionMask =
          !options.lazyAssets && persisted.selectionMask
            ? await restoreSelectionMask(folder, persisted.selectionMask).catch(
                (error) => {
                  partial = true;
                  console.warn(
                    "[TaskHistory] selection mask restore failed",
                    error,
                  );
                  return null;
                },
              )
            : null;
        const referenceImages =
          !options.lazyAssets && Array.isArray(persisted.referenceImages)
            ? await restoreReferenceImages(
                folder,
                persisted.referenceImages,
                (error) => {
                  partial = true;
                  console.warn(
                    "[TaskHistory] reference image restore failed",
                    error,
                  );
                },
              )
            : undefined;
        let restoredToolResult = persisted.task.toolResult;
        if (
          restoredToolResult &&
          restoredToolResult.kind === "comfyui-outputs" &&
          !isValidComfyToolTaskResult(restoredToolResult)
        ) {
          partial = true;
          console.warn(
            "[TaskHistory] invalid comfyui-outputs toolResult skipped",
            persisted.task.taskId,
          );
          restoredToolResult = undefined;
        }
        const restoredTargetCount =
          typeof persisted.task.targetCount === "number" &&
          Number.isInteger(persisted.task.targetCount) &&
          persisted.task.targetCount >= 1
            ? persisted.task.targetCount
            : undefined;
        const restoredFailedSubtasks =
          typeof persisted.task.failedSubtasks === "number" &&
          Number.isInteger(persisted.task.failedSubtasks) &&
          persisted.task.failedSubtasks >= 0
            ? persisted.task.failedSubtasks
            : undefined;
        let restoredDiagnostics = normalizePersistedDiagnostics(
          persisted.task.diagnostics,
        );
        if (persisted.task.status === "running" && restoredDiagnostics) {
          restoredDiagnostics = appendBoundedTraceEvent(restoredDiagnostics, {
            stage: "fail",
            detail: "interrupted_on_restart",
          });
        }
        restored[persisted.task.taskId] = {
          ...persisted.task,
          diagnostics: restoredDiagnostics,
          ...(typeof persisted.task.attachCanvas === "boolean"
            ? { attachCanvas: persisted.task.attachCanvas }
            : { attachCanvas: undefined }),
          ...(typeof persisted.task.isPartialSelection === "boolean"
            ? { isPartialSelection: persisted.task.isPartialSelection }
            : { isPartialSelection: undefined }),
          ...(restoredTargetCount !== undefined
            ? { targetCount: restoredTargetCount }
            : { targetCount: undefined }),
          ...(restoredFailedSubtasks !== undefined
            ? { failedSubtasks: restoredFailedSubtasks }
            : { failedSubtasks: undefined }),
          autoPlacedFirst: false,
          originalSelectionBounds: isValidSelectionBounds(
            persisted.task.originalSelectionBounds,
          )
            ? persisted.task.originalSelectionBounds
            : null,
          toolResult: restoredToolResult,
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
          eraseMask,
          selectionMask,
          ...(referenceImages !== undefined ? { referenceImages } : {}),
          lastPlacedLayerId: null,
          lastPlacedArtboardId: null,
          placedDocumentId: null,
          eraseStencilLayerId: null,
          lastPlacementSettingsKey: null,
          isOpen: false,
        };
        if (options.lazyAssets)
          deferredHistories.set(persisted.task.taskId, persisted);
        persistedResultMeta.set(
          persisted.task.taskId,
          persisted.results.map((item) => ({ ...item })),
        );
        persistedSelectedIndices.set(
          persisted.task.taskId,
          persisted.selectedResultIndex,
        );
      }
      markReady();
      reportHistoryIssue(partial ? "partial" : null);
      notifyPersistedAssetsChanged();
      console.log("[TaskHistory] restored", {
        tasks: Object.keys(restored).length,
        retentionHours: getTaskHistoryRetentionHours(),
      });
      return restored;
    } catch (error) {
      if (historyOperationVersion === operationVersion) {
        restoreState = "failed";
        reportHistoryIssue("restore");
        notifyPersistedAssetsChanged();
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
  Pick<
    Task,
    | "resultUrls"
    | "currentSelectedUrl"
    | "registrationReference"
    | "eraseMask"
    | "selectionMask"
    | "referenceImages"
  > & { repaired?: boolean }
> {
  return enqueueHistoryIo(async () => {
    const persisted = deferredHistories.get(taskId);
    const folder = await getHistoryFolder(false);
    if (!persisted || !folder) throw new Error("Cached task is unavailable");
    const resultUrls: string[] = [];
    let repaired = false;
    for (let index = 0; index < persisted.results.length; index++) {
      const result = persisted.results[index];
      const expectedSize = getExpectedTaskResultSize(persisted.task, index);
      try {
        resultUrls.push(await restoreResultUrl(folder, result, expectedSize));
      } catch (error) {
        repaired = true;
        if (result.fileName) {
          invalidAssets.add(result.fileName);
          delete result.fileName;
          const cachedList = persistedResultMeta.get(taskId);
          if (cachedList?.[index]) {
            cachedList[index] = {
              originalUrl: result.originalUrl,
              mimeType: result.mimeType,
            };
          }
        }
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
    const eraseMask = persisted.eraseMask
      ? await restoreEraseMask(folder, persisted.eraseMask).catch((error) => {
          reportHistoryIssue("partial");
          console.warn("[TaskHistory] erase mask unavailable", error);
          return null;
        })
      : null;
    const selectionMask = persisted.selectionMask
      ? await restoreSelectionMask(folder, persisted.selectionMask).catch(
          (error) => {
            reportHistoryIssue("partial");
            console.warn("[TaskHistory] selection mask unavailable", error);
            return null;
          },
        )
      : null;
    const referenceImages = Array.isArray(persisted.referenceImages)
      ? await restoreReferenceImages(
          folder,
          persisted.referenceImages,
          (error) => {
            reportHistoryIssue("partial");
            console.warn("[TaskHistory] reference image unavailable", error);
          },
        )
      : undefined;
    return {
      resultUrls,
      currentSelectedUrl:
        resultUrls[persisted.selectedResultIndex] ?? resultUrls[0] ?? null,
      registrationReference,
      eraseMask,
      selectionMask,
      ...(referenceImages !== undefined ? { referenceImages } : {}),
      ...(repaired ? { repaired: true } : {}),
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
      if (restoreState !== "ready") {
        return { pendingRemoteAssets: [], epoch: historyOperationVersion };
      }
      return await commitIndexNow(snapshot);
    })
      .then(({ pendingRemoteAssets, epoch }) => {
        void scheduleRemoteAssetCaching(pendingRemoteAssets, epoch);
      })
      .catch((error) => {
        reportHistoryIssue("save");
        markTasksPersistFailed(snapshot);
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
      await cleanupLegacyDevHistoryFolder();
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
      persistedResultMeta.clear();
      persistedSelectedIndices.clear();
      invalidAssets.clear();
      failedInlineResultSlots.clear();
      failedPersistTasks.clear();
      notifyPersistedAssetsChanged();
    } catch (error) {
      if (historyOperationVersion === operationVersion) {
        restoreState = "failed";
      }
      throw error;
    }
  });
}
