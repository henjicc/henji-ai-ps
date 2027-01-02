import { create } from "zustand";
import type { GenerationCheckpoint } from "../core/types/generation-checkpoint";
import type {
  ComfyOutputArtifact,
  ComfyToolTaskResult,
} from "../core/types/comfyui";
import type { ToolTaskResult } from "../core/types/tool-task-result";
import { NO_DOCUMENT_ID, type OutputDestination } from "../core/types/artboard";
import { providerConcurrencyScheduler } from "../core/scheduler/provider-concurrency";
import { app, core } from "../photoshop/host";
import {
  readDocumentIdentity,
  type DocumentIdentity,
} from "../photoshop/queries/document-identity";
import type {
  SelectionBounds,
  SelectionMask,
  SelectionSnapshot,
} from "../photoshop/queries/selection";
import { DEFAULT_MASK_MODE } from "../core/mask-mode";
import type { MaskMode } from "../photoshop/commands/layer";
import type { EraseRevealMask } from "../tools/erase/geometry";
import type {
  RegistrationFrame,
  RegistrationQuality,
  RegistrationResult,
} from "../core/registration";
import { isDataUrl } from "../core/media/data-url";
import { uxp } from "../globals";
import { pruneTaskHistory } from "./task-history";
import {
  clearPersistedTaskHistory,
  loadPersistedTaskHistory,
  loadDeferredHistoryAssets,
  markTaskAsDeferredHistory,
  registerPersistedTaskDehydrator,
  scheduleTaskHistoryPersistence,
  selectPersistableTaskHistory,
} from "./task-persistence";
import {
  getTaskHistoryPersistenceEnabled,
  getTaskHistoryRetentionHours,
} from "../infrastructure/storage";
import {
  onTaskLiveStateChanged,
  useTaskLiveStore,
} from "./task-live-store";
import {
  appendBoundedTraceEvent,
  extractTaskErrorPatch,
  mergeTaskDiagnosticPatch,
  registerTaskDiagnosticSink,
  type TaskDiagnosticPatch,
  type TaskDiagnosticRecord,
  type TaskTraceStage,
} from "../core/types/task-diagnostic";

export {
  getTaskSummary,
  TASK_HISTORY_LIMIT,
  type TaskSummary,
} from "./task-history";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const TAB_CREATE = "create";
export const TAB_ERASE = "erase";
export const TAB_OUTPAINT = "outpaint";
export type TabType =
  | "create"
  | "erase"
  | "upscale"
  | "layer-decomposition"
  | "outpaint";

export const TASK_STATUS_RUNNING = "running";
export const TASK_STATUS_COMPLETED = "completed";
export const TASK_STATUS_FAILED = "failed";
export const TASK_STATUS_CANCELLED = "cancelled";
export type TaskStatus = "running" | "completed" | "failed" | "cancelled";
export type RegistrationPlacementStatus =
  | "pending"
  | "applied"
  | "rejected"
  | "unavailable"
  | "error";

export type TaskToolResultKind = ToolTaskResult["kind"];

export interface AppendTaskResultsOptions {
  comfyOutputs?: ComfyOutputArtifact[];
  toolResultKind?: TaskToolResultKind;
  comfyPromptId?: string;
}

export interface AppendTaskResultsResult {
  addedCount: number;
  totalCount: number;
  firstNewUrl: string | null;
}

export interface StoredTaskReferenceImage {
  url: string;
  name?: string;
  layerId?: number;
  artboardId?: number;
  artboardDocumentId?: number;
}

export interface Task extends DocumentIdentity {
  stage?: "capture" | "generate";
  generationOptions?: Record<string, unknown>;
  deferredHistory?: boolean;
  toolResult?: ToolTaskResult;
  checkpoint?: GenerationCheckpoint;
  interrupted?: boolean;
  taskId: string;
  documentId: number;
  documentName: string;
  tabType: TabType;
  /** Whether the active canvas/selection was attached as an image input source. */
  attachCanvas?: boolean;
  modelId: string;
  prompt: string;
  status: TaskStatus;
  progress: number;
  estimatedSeconds: number;
  createdAt: number;
  completedAt: number | null;
  errorMessage: string;
  resultUrls: string[];
  selectionBounds: SelectionBounds | null;
  /** Original user selection bounds captured before ratio-snapping or Crop&Stitch padding. */
  originalSelectionBounds?: SelectionBounds | null;
  /** Whether the user had an active selection when starting the task (false = full canvas/artboard). */
  hadUserSelection?: boolean;
  /** Whether the user selection was strictly smaller than the active canvas/artboard (<= 1px tolerance). */
  isPartialSelection?: boolean;
  /** Independent 8-bit grayscale mask for non-rectangular/feathered selection restore (never reuses `eraseMask`). */
  selectionMask?: SelectionMask | null;
  /** Edit mode: whether full-canvas red-box context reference was enabled. */
  includeFullCanvasRef?: boolean;
  /** Generate mode: whether "Follow Selection" ratio mode was active. */
  followSelection?: boolean;
  /** User-attached reference images (binary payloads persisted as independent `*_ref_<idx>.bin` assets). */
  referenceImages?: StoredTaskReferenceImage[];
  feather: number;
  maskMode: MaskMode;
  lastPlacedLayerId: number | null;
  lastPlacedArtboardId?: number | null;
  /** `new-document` tasks only: document created for this task's results. */
  placedDocumentId?: number | null;
  outputDestination?: OutputDestination;
  outputAspectRatio?: string;
  sourceArtboardId?: number | null;
  currentSelectedUrl: string | null;
  hasPendingPlacement: boolean;
  isOpen: boolean;
  /** Erase tasks only: hidden layer holding the painted shape, used to build
   *  the backfill reveal-mask and deleted once consumed. */
  eraseStencilLayerId: number | null;
  /** Erase tasks only: persisted document-space 8-bit reveal mask captured
   *  before cropping/downscaling so restart and repeat placement remain safe. */
  eraseMask?: EraseRevealMask | null;
  /** In-memory, downsampled pre-generation pixels for robust alignment. */
  registrationReference: RegistrationFrame | null;
  /** Quality used only to capture the immutable task reference. Placement
   * always reads the current setting and may downsample this reference. */
  registrationQuality: RegistrationQuality;
  registrationStatus: RegistrationPlacementStatus | null;
  registrationResult: RegistrationResult | null;
  /** Avoid redundant clicks while still allowing the same result to be
   * reprocessed immediately after any placement setting changes. */
  lastPlacementSettingsKey: string | null;
  /** Expected number of outputs/subtasks in a multi-image batch (default 1). */
  targetCount?: number;
  /** Number of failed subtasks within a multi-image batch. */
  failedSubtasks?: number;
  /** Runtime-only atomic guard ensuring at most one auto-placement per task. */
  autoPlacedFirst?: boolean;
  /** Bounded per-task stage timeline & diagnostic metadata (persisted with history). */
  diagnostics?: TaskDiagnosticRecord;
}

interface Session {
  documentId: number;
  documentName: string;
  isOpen: boolean;
  runningTaskIds: string[];
}

export interface CreateTaskInput {
  generationOptions?: Record<string, unknown>;
  documentId: number;
  documentName: string;
  tabType: TabType;
  attachCanvas?: boolean;
  modelId: string;
  prompt: string;
  feather: number;
  maskMode?: MaskMode;
  isPartialSelection?: boolean;
  estimatedSeconds?: number;
  eraseStencilLayerId?: number | null;
  registrationQuality?: RegistrationQuality;
  outputDestination?: OutputDestination;
  outputAspectRatio?: string;
  sourceArtboardId?: number | null;
  includeFullCanvasRef?: boolean;
  followSelection?: boolean;
  referenceImages?: StoredTaskReferenceImage[];
  targetCount?: number;
  failedSubtasks?: number;
  autoPlacedFirst?: boolean;
}

interface TaskStoreState {
  setHistoryAssets: (
    taskId: string,
    assets: Pick<
      Task,
      "resultUrls" | "currentSelectedUrl" | "registrationReference"
    > & {
      eraseMask?: EraseRevealMask | null;
      selectionMask?: SelectionMask | null;
      referenceImages?: StoredTaskReferenceImage[];
    },
  ) => void;
  setToolResult: (taskId: string, result: ToolTaskResult) => void;
  setSelectionSnapshot: (taskId: string, snapshot: SelectionSnapshot) => void;
  prepareTask: (
    taskId: string,
    bounds: SelectionBounds | null,
    reference: RegistrationFrame | null,
    eraseMask?: EraseRevealMask | null,
  ) => void;
  checkpointTask: (taskId: string, checkpoint: GenerationCheckpoint) => void;
  resumeTask: (taskId: string) => void;
  tasks: Record<string, Task>;
  sessions: Record<number, Session>;
  activeDocumentId: number | null;
  refreshActiveDocument: () => void;
  createTask: (input: CreateTaskInput) => Task | null;
  appendTaskResults: (
    taskId: string,
    urls: string[],
    options?: AppendTaskResultsOptions,
  ) => AppendTaskResultsResult;
  markAutoPlacedFirst: (taskId: string) => boolean;
  incrementFailedSubtasks: (taskId: string, delta?: number) => void;
  completeTask: (
    taskId: string,
    resultUrls: string[],
    bounds: SelectionBounds | null,
    registrationReference?: RegistrationFrame | null,
  ) => void;
  failTask: (
    taskId: string,
    errorMessage: string,
    errorObj?: unknown,
  ) => void;
  cancelTask: (taskId: string) => void;
  clearTask: (taskId: string) => void;
  recordTaskEvent: (
    taskId: string,
    stage: TaskTraceStage,
    options?: {
      detail?: string;
      durationMs?: number;
      meta?: Record<string, unknown>;
      dedupeSameStage?: boolean;
      patch?: TaskDiagnosticPatch;
    },
  ) => void;
  updateTaskDiagnostics: (taskId: string, patch: TaskDiagnosticPatch) => void;
  setProgress: (taskId: string, progress: number) => void;
  setEraseStencilLayerId: (taskId: string, layerId: number) => void;
  updatePlacement: (
    taskId: string,
    patch: {
      layerId?: number | null;
      artboardId?: number | null;
      placedDocumentId?: number;
      selectedUrl?: string | null;
      clearPendingPlacement?: boolean;
      registrationStatus?: RegistrationPlacementStatus | null;
      registrationResult?: RegistrationResult | null;
      lastPlacementSettingsKey?: string | null;
      eraseStencilLayerId?: number | null;
    },
  ) => void;
  syncOpenDocuments: () => void;
  restoreTaskHistory: (tasks: Record<string, Task>) => void;
  bindTaskToDocument: (taskId: string, documentId: number) => void;
  applyTaskHistoryPersistenceSettings: (pruneExpired?: boolean) => void;
}

// Cancellation remains observable while an asynchronous SDK operation is settling.

const cancelledTaskIds = new Set<string>();
let taskHistoryExpirationTimer: ReturnType<typeof setTimeout> | null = null;
const DEFAULT_ESTIMATED_SECONDS = 60;
const MAX_TIMEOUT_MS = 2_147_000_000;

/** Keep cancellation observable even if the task row is cleared while its request settles. */
export function isTaskCancellationRequested(taskId: string): boolean {
  return cancelledTaskIds.has(taskId);
}

/** Release the short-lived cancellation marker once the request has settled. */
export function releaseTaskCancellationRequest(taskId: string): void {
  cancelledTaskIds.delete(taskId);
}

function docName(doc: any): string {
  if (!doc) return "";
  return doc.name || doc.title || `Document ${doc.id}`;
}

function inferProviderIdFromModelId(modelId: string): string {
  const trimmed = (modelId || "").trim().toLowerCase();
  if (!trimmed) return "unknown";
  if (trimmed.startsWith("comfyui:")) return "comfyui";
  if (trimmed.startsWith("runninghub:")) return "runninghub";
  if (trimmed.startsWith("ext:")) {
    const parts = trimmed.split(":");
    return parts.length >= 2 ? `ext:${parts[1]}` : "ext";
  }
  const dash = trimmed.indexOf("-");
  return dash > 0 ? trimmed.slice(0, dash) : trimmed;
}

function emitNativeTaskTraceLog(
  taskId: string,
  stage: TaskTraceStage,
  detail?: string,
  durationMs?: number,
): void {
  try {
    const nativeBridge = (
      globalThis as unknown as {
        __NATIVE__?: { log?: (level: string, msg: string) => void };
      }
    ).__NATIVE__;
    if (typeof nativeBridge?.log !== "function") return;
    const parts = [`[TASK] taskId=${taskId} stage=${stage}`];
    if (detail) parts.push(`detail=${detail}`);
    if (durationMs !== undefined) parts.push(`ms=${durationMs}`);
    nativeBridge.log("INFO", parts.join(" "));
  } catch {
    // Diagnostic logging must never disrupt task execution.
  }
}

export function resolveStoreTaskId(taskIdOrRequestId: string): string | null {
  const raw = (taskIdOrRequestId || "").trim();
  if (!raw) return null;
  const tasks = useTaskStore.getState().tasks;
  if (tasks[raw]) return raw;
  const hashIdx = raw.indexOf("#");
  if (hashIdx > 0) {
    const base = raw.slice(0, hashIdx);
    if (tasks[base]) return base;
  }
  const colonIdx = raw.indexOf(":");
  if (colonIdx > 0) {
    const base = raw.slice(0, colonIdx);
    if (tasks[base]) return base;
  }
  return null;
}

export function recordTaskTrace(
  taskIdOrRequestId: string,
  stage: TaskTraceStage,
  options?: {
    detail?: string;
    durationMs?: number;
    meta?: Record<string, unknown>;
    dedupeSameStage?: boolean;
    patch?: TaskDiagnosticPatch;
  },
): void {
  try {
    const taskId = resolveStoreTaskId(taskIdOrRequestId);
    if (!taskId) return;
    useTaskStore.getState().recordTaskEvent(taskId, stage, options);
  } catch {
    // Never let trace recording fail task execution.
  }
}

export function patchTaskDiagnostics(
  taskIdOrRequestId: string,
  patch: TaskDiagnosticPatch,
): void {
  try {
    const taskId = resolveStoreTaskId(taskIdOrRequestId);
    if (!taskId) return;
    useTaskStore.getState().updateTaskDiagnostics(taskId, patch);
  } catch {
    // Never let trace recording fail task execution.
  }
}

const blobUrlRevokeListeners = new Set<(url: string) => void>();
const taskRemoveListeners = new Set<(taskId: string) => void>();
const activePlacementCounts = new Map<string, number>();

const LARGE_INLINE_DATA_URL_CHARS = 512 * 1024;
const LARGE_INLINE_BLOB_BYTES = 384 * 1024;

function isDesktopCompanionRuntime(): boolean {
  return uxp?.versions?.uxp === "desktop-companion";
}

function trimUrlSafely(raw: string): string {
  if (!raw) return "";
  if (raw.charCodeAt(0) > 32 && raw.charCodeAt(raw.length - 1) > 32) {
    return raw;
  }
  return raw.trim();
}

function hasLargeInMemoryTaskAssets(task: Task): boolean {
  const blobStore = (
    globalThis as {
      __HENJI_BLOB_STORE__?: Map<string, { bytes: Uint8Array; type: string }>;
    }
  ).__HENJI_BLOB_STORE__;
  for (const url of task.resultUrls) {
    if (isDataUrl(url) && url.length > LARGE_INLINE_DATA_URL_CHARS) {
      return true;
    }
    if (url.startsWith("blob:") && blobStore) {
      const entry = blobStore.get(url);
      if (entry && entry.bytes.byteLength > LARGE_INLINE_BLOB_BYTES) {
        return true;
      }
    }
  }
  return false;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function beginTaskPlacement(taskId: string): void {
  if (!taskId) return;
  activePlacementCounts.set(
    taskId,
    (activePlacementCounts.get(taskId) ?? 0) + 1,
  );
}

export function endTaskPlacement(taskId: string): void {
  if (!taskId) return;
  const next = (activePlacementCounts.get(taskId) ?? 0) - 1;
  if (next > 0) {
    activePlacementCounts.set(taskId, next);
    return;
  }
  activePlacementCounts.delete(taskId);
  // Dehydration may have been skipped while this placement was active; schedule a
  // follow-up pass so completed tasks with large inline assets are released once settled.
  const task = useTaskStore.getState().tasks[taskId];
  if (
    task &&
    task.status === TASK_STATUS_COMPLETED &&
    !task.deferredHistory &&
    isDesktopCompanionRuntime() &&
    hasLargeInMemoryTaskAssets(task)
  ) {
    scheduleTaskHistoryMaintenance(useTaskStore.getState().tasks);
  }
}

export function isTaskPlacementActive(taskId: string): boolean {
  return (activePlacementCounts.get(taskId) ?? 0) > 0;
}

export function addBlobUrlRevokeListener(
  listener: (url: string) => void,
): () => void {
  blobUrlRevokeListeners.add(listener);
  return () => {
    blobUrlRevokeListeners.delete(listener);
  };
}

export function addTaskRemoveListener(
  listener: (taskId: string) => void,
): () => void {
  taskRemoveListeners.add(listener);
  return () => {
    taskRemoveListeners.delete(listener);
  };
}

function notifyTaskRemoved(taskId: string): void {
  for (const listener of taskRemoveListeners) {
    try {
      listener(taskId);
    } catch {
      // Ignore cache listener errors.
    }
  }
}

function revokeBlobUrl(url: string): void {
  if (!url.startsWith("blob:")) return;
  URL.revokeObjectURL(url);
  for (const listener of blobUrlRevokeListeners) {
    try {
      listener(url);
    } catch {
      // Ignore cache listener errors.
    }
  }
}

function revokeTaskResultUrls(task: Task): void {
  task.resultUrls.forEach(revokeBlobUrl);
  task.referenceImages?.forEach((ref) => revokeBlobUrl(ref.url));
}

function revokeRemovedTaskUrls(
  previous: Record<string, Task>,
  next: Record<string, Task>,
): void {
  Object.values(previous).forEach((task) => {
    if (!next[task.taskId]) {
      revokeTaskResultUrls(task);
      notifyTaskRemoved(task.taskId);
      useTaskLiveStore.getState().clearLiveState(task.taskId);
    }
  });
}

function offlineDocumentId(documentId: number, documentName: string): number {
  let hash = 2166136261;
  const key = `${documentId}:${documentName}`;
  for (let index = 0; index < key.length; index++) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return -(Math.abs(hash) || 1);
}

function scheduleTaskHistoryExpiration(tasks: Record<string, Task>): void {
  if (taskHistoryExpirationTimer) {
    clearTimeout(taskHistoryExpirationTimer);
    taskHistoryExpirationTimer = null;
  }
  if (!getTaskHistoryPersistenceEnabled()) return;

  const retentionMs = getTaskHistoryRetentionHours() * 60 * 60 * 1000;
  const expirations = Object.values(tasks)
    .filter((task) => task.status !== TASK_STATUS_RUNNING)
    .map((task) => (task.completedAt ?? task.createdAt) + retentionMs);
  if (expirations.length === 0) return;

  const delay = Math.max(0, Math.min(...expirations) - Date.now() + 100);
  taskHistoryExpirationTimer = setTimeout(
    () => {
      taskHistoryExpirationTimer = null;
      useTaskStore.getState().applyTaskHistoryPersistenceSettings(true);
    },
    Math.min(delay, MAX_TIMEOUT_MS),
  );
}

function scheduleTaskHistoryMaintenance(tasks: Record<string, Task>): void {
  scheduleTaskHistoryPersistence(tasks);
  scheduleTaskHistoryExpiration(tasks);
}

export function bindTasksToOpenDocuments(
  tasks: Record<string, Task>,
  documents: readonly any[] = app.documents as any[],
): Record<string, Task> {
  let anyChanged = false;
  const next: Record<string, Task> = {};
  for (const [taskId, task] of Object.entries(tasks)) {
    const sameId = documents.find(
      (document) => document.id === task.documentId,
    );
    const allowArtboardGrowth =
      task.outputDestination === "new-artboard" ||
      task.sourceArtboardId != null ||
      task.tabType === TAB_OUTPAINT;
    const samePath = task.documentPath
      ? documents.filter(
          (document) =>
            readDocumentIdentity(document).documentPath ===
              task.documentPath &&
            (allowArtboardGrowth ||
              ((task.documentWidth === undefined ||
                task.documentWidth === document.width) &&
                (task.documentHeight === undefined ||
                  task.documentHeight === document.height))),
        )
      : [];
    const matched =
      (task.isOpen ? sameId : null) ??
      (samePath.length === 1 ? samePath[0] : null);
    const idWasReused = Boolean(sameId);
    const nextDocPath = matched
      ? readDocumentIdentity(matched).documentPath
      : task.documentPath;
    const nextDocWidth = matched
      ? (task.documentWidth ?? matched.width)
      : task.documentWidth;
    const nextDocHeight = matched
      ? (task.documentHeight ?? matched.height)
      : task.documentHeight;
    const nextDocId =
      matched?.id ??
      (idWasReused
        ? offlineDocumentId(task.documentId, task.documentName)
        : task.documentId);
    const nextDocName = matched ? docName(matched) : task.documentName;
    const nextIsOpen = Boolean(matched);

    if (
      nextDocId === task.documentId &&
      nextDocName === task.documentName &&
      nextIsOpen === task.isOpen &&
      nextDocPath === task.documentPath &&
      nextDocWidth === task.documentWidth &&
      nextDocHeight === task.documentHeight
    ) {
      // Preserve exact object reference so serializer WeakMap cache stays warm.
      next[taskId] = task;
      continue;
    }
    anyChanged = true;
    next[taskId] = {
      ...task,
      ...(matched
        ? {
            documentPath: nextDocPath,
            documentWidth: nextDocWidth,
            documentHeight: nextDocHeight,
          }
        : {}),
      documentId: nextDocId,
      documentName: nextDocName,
      isOpen: nextIsOpen,
    };
  }
  return anyChanged ? next : tasks;
}

function buildSessions(
  tasks: Record<string, Task>,
  existing: Record<number, Session> = {},
): Record<number, Session> {
  const sessions: Record<number, Session> = {};
  Object.values(tasks).forEach((task) => {
    const session = sessions[task.documentId] ??
      existing[task.documentId] ?? {
        documentId: task.documentId,
        documentName: task.documentName,
        isOpen: task.isOpen,
        runningTaskIds: [],
      };
    sessions[task.documentId] = {
      ...session,
      documentName: task.documentName,
      isOpen: task.isOpen,
      runningTaskIds:
        task.status === TASK_STATUS_RUNNING &&
        !session.runningTaskIds.includes(task.taskId)
          ? [...session.runningTaskIds, task.taskId]
          : session.runningTaskIds,
    };
  });
  (app.documents as any[]).forEach((document) => {
    const current = sessions[document.id];
    sessions[document.id] = {
      documentId: document.id,
      documentName: docName(document),
      isOpen: true,
      runningTaskIds: current?.runningTaskIds ?? [],
    };
  });
  return sessions;
}

export const useTaskStore = create<TaskStoreState>((set, get) => ({
  tasks: {},
  sessions: {},
  activeDocumentId: null,
  setHistoryAssets: (taskId, assets) => {
    const task = get().tasks[taskId];
    if (!task) {
      assets.resultUrls?.forEach(revokeBlobUrl);
      assets.referenceImages?.forEach((ref) => revokeBlobUrl(ref.url));
      return;
    }
    const nextResultSet = new Set(assets.resultUrls ?? task.resultUrls);
    const nextRefSet = new Set(
      (assets.referenceImages ?? task.referenceImages ?? []).map((r) => r.url),
    );
    task.resultUrls.forEach((url) => {
      if (!nextResultSet.has(url)) revokeBlobUrl(url);
    });
    task.referenceImages?.forEach((ref) => {
      if (!nextRefSet.has(ref.url)) revokeBlobUrl(ref.url);
    });
    set({
      tasks: {
        ...get().tasks,
        [taskId]: { ...task, ...assets, deferredHistory: false },
      },
    });
  },

  setToolResult: (taskId, toolResult) => {
    const task = get().tasks[taskId];
    if (!task || task.status !== TASK_STATUS_RUNNING) return;
    set({
      tasks: {
        ...get().tasks,
        [taskId]: { ...task, toolResult, stage: "generate" },
      },
    });
    scheduleTaskHistoryMaintenance(get().tasks);
  },

  setSelectionSnapshot: (taskId, snapshot) => {
    const task = get().tasks[taskId];
    if (!task || task.status !== TASK_STATUS_RUNNING) return;
    set({
      tasks: {
        ...get().tasks,
        [taskId]: {
          ...task,
          hadUserSelection: snapshot.hadUserSelection,
          ...(typeof snapshot.isPartialSelection === "boolean"
            ? { isPartialSelection: snapshot.isPartialSelection }
            : {}),
          originalSelectionBounds: snapshot.originalSelectionBounds,
          selectionMask: snapshot.selectionMask,
        },
      },
    });
  },

  prepareTask: (taskId, bounds, reference, eraseMask) => {
    const task = get().tasks[taskId];
    if (!task || task.status !== TASK_STATUS_RUNNING) return;
    const captureMeta: Record<string, unknown> = {};
    const diagPatch: TaskDiagnosticPatch = {};
    if (bounds) {
      captureMeta.width = Math.round(bounds.width);
      captureMeta.height = Math.round(bounds.height);
      diagPatch.inputWidth = Math.round(bounds.width);
      diagPatch.inputHeight = Math.round(bounds.height);
    }
    const nextDiag = appendBoundedTraceEvent(
      task.diagnostics,
      {
        stage: "capture",
        detail: "prepared",
        durationMs: Math.max(0, Date.now() - task.createdAt),
        meta: captureMeta,
      },
      { dedupeSameStage: true, patch: diagPatch },
    );
    set({
      tasks: {
        ...get().tasks,
        [taskId]: {
          ...task,
          selectionBounds: bounds,
          registrationReference: reference,
          ...(eraseMask !== undefined ? { eraseMask } : {}),
          stage: "generate",
          diagnostics: nextDiag,
        },
      },
    });
    if (nextDiag.totalEvents !== (task.diagnostics?.totalEvents ?? 0)) {
      emitNativeTaskTraceLog(taskId, "capture", "prepared");
    }
  },
  checkpointTask: (taskId, checkpoint) => {
    const task = get().tasks[taskId];
    if (!task || task.status !== TASK_STATUS_RUNNING) return;
    const rhSite =
      checkpoint.engine === "runninghub" &&
      (checkpoint.params?.site === "cn" || checkpoint.params?.site === "intl")
        ? checkpoint.params.site
        : undefined;
    const diagPatch: TaskDiagnosticPatch = {
      ...(checkpoint.providerId ? { providerId: checkpoint.providerId } : {}),
      ...(rhSite ? { providerSite: rhSite } : {}),
      providerTaskId: checkpoint.taskId,
      ...(checkpoint.engine === "comfyui"
        ? {
            comfyPromptId: checkpoint.taskId,
            ...(typeof checkpoint.params?.workflowId === "string"
              ? { comfyWorkflowId: checkpoint.params.workflowId }
              : {}),
          }
        : {}),
    };
    const submitDetail =
      checkpoint.engine === "comfyui"
        ? "comfy_accepted"
        : checkpoint.engine === "runninghub"
          ? "runninghub_accepted"
          : "accepted";
    const nextDiag = appendBoundedTraceEvent(
      task.diagnostics,
      {
        stage: "submit",
        detail: submitDetail,
        ...(rhSite ? { meta: { site: rhSite } } : {}),
      },
      { dedupeSameStage: true, patch: diagPatch },
    );
    set({
      tasks: {
        ...get().tasks,
        [taskId]: { ...task, checkpoint, diagnostics: nextDiag },
      },
    });
    if (nextDiag.totalEvents !== (task.diagnostics?.totalEvents ?? 0)) {
      emitNativeTaskTraceLog(taskId, "submit", submitDetail);
    }
    scheduleTaskHistoryMaintenance(get().tasks);
  },
  resumeTask: (taskId) => {
    const task = get().tasks[taskId];
    if (
      !task?.checkpoint ||
      task.status === TASK_STATUS_RUNNING ||
      task.status === TASK_STATUS_COMPLETED
    )
      return;
    cancelledTaskIds.delete(taskId);
    const engineLabel = task.checkpoint.engine ?? "sdk";
    const nextDiag = appendBoundedTraceEvent(task.diagnostics, {
      stage: "resume",
      detail: engineLabel,
    });
    const tasks: Record<string, Task> = {
      ...get().tasks,
      [taskId]: {
        ...task,
        status: TASK_STATUS_RUNNING,
        interrupted: false,
        errorMessage: "",
        completedAt: null,
        diagnostics: nextDiag,
      },
    };
    set({ tasks, sessions: buildSessions(tasks, get().sessions) });
    emitNativeTaskTraceLog(taskId, "resume", engineLabel);
    scheduleTaskHistoryMaintenance(tasks);
  },

  refreshActiveDocument: () => {
    set({ activeDocumentId: app.activeDocument?.id ?? null });
  },

  createTask: (input) => {
    const { documentId } = input;
    if (!documentId) throw new Error("No active document");

    const sessions = { ...get().sessions };
    const session = sessions[documentId] || {
      documentId,
      documentName: input.documentName,
      isOpen: true,
      runningTaskIds: [],
    };

    const createdAt = Date.now();
    const resolvedTargetCount =
      typeof input.targetCount === "number" &&
      Number.isFinite(input.targetCount) &&
      input.targetCount >= 1
        ? Math.floor(input.targetCount)
        : 1;
    const providerId = inferProviderIdFromModelId(input.modelId);
    const initialDiagnostics = appendBoundedTraceEvent(
      undefined,
      {
        ts: createdAt,
        stage: "created",
        detail: input.tabType,
        meta: {
          targetCount: resolvedTargetCount,
          ...(input.attachCanvas !== undefined
            ? { attachCanvas: Boolean(input.attachCanvas) }
            : {}),
        },
      },
      {
        patch: {
          providerId,
          ...(input.referenceImages && input.referenceImages.length > 0
            ? { refImageCount: input.referenceImages.length }
            : {}),
          ...(input.modelId.startsWith("comfyui:")
            ? { comfyWorkflowId: input.modelId.slice("comfyui:".length) }
            : {}),
        },
      },
    );

    const taskId = `${documentId}_${createdAt}_${Math.random().toString(36).slice(2, 8)}`;
    const task: Task = {
      taskId,
      documentId,
      documentName: input.documentName || session.documentName,
      ...readDocumentIdentity(
        app.documents.find((doc) => doc.id === documentId),
      ),
      tabType: input.tabType,
      attachCanvas: input.attachCanvas,
      modelId: input.modelId,
      generationOptions: input.generationOptions,
      prompt: input.prompt,
      status: TASK_STATUS_RUNNING,
      progress: 0,
      estimatedSeconds: input.estimatedSeconds ?? DEFAULT_ESTIMATED_SECONDS,
      createdAt,
      completedAt: null,
      errorMessage: "",
      resultUrls: [],
      selectionBounds: null,
      originalSelectionBounds: null,
      hadUserSelection: undefined,
      isPartialSelection: input.isPartialSelection,
      selectionMask: null,
      includeFullCanvasRef: input.includeFullCanvasRef,
      followSelection: input.followSelection,
      referenceImages: input.referenceImages
        ? input.referenceImages.map((ref) => ({ ...ref }))
        : undefined,
      feather: Number.isFinite(input.feather) ? input.feather : 0,
      maskMode: input.maskMode || DEFAULT_MASK_MODE,
      lastPlacedLayerId: null,
      lastPlacedArtboardId: null,
      outputDestination: input.outputDestination,
      outputAspectRatio: input.outputAspectRatio,
      sourceArtboardId: input.sourceArtboardId ?? null,
      currentSelectedUrl: null,
      hasPendingPlacement: false,
      isOpen: documentId !== NO_DOCUMENT_ID,
      eraseStencilLayerId: input.eraseStencilLayerId ?? null,
      eraseMask: null,
      registrationReference: null,
      registrationQuality: input.registrationQuality ?? "precise",
      registrationStatus: null,
      registrationResult: null,
      lastPlacementSettingsKey: null,
      targetCount: resolvedTargetCount,
      failedSubtasks:
        typeof input.failedSubtasks === "number" &&
        Number.isFinite(input.failedSubtasks) &&
        input.failedSubtasks >= 0
          ? Math.floor(input.failedSubtasks)
          : 0,
      autoPlacedFirst: Boolean(input.autoPlacedFirst),
      diagnostics: initialDiagnostics,
    };

    session.runningTaskIds = [...(session.runningTaskIds ?? []), taskId];
    session.documentName = task.documentName;
    sessions[documentId] = session;
    const previousTasks = get().tasks;
    const tasks = pruneTaskHistory({ ...previousTasks, [taskId]: task });
    set({ tasks, sessions });
    emitNativeTaskTraceLog(taskId, "created", `${input.tabType}:${input.modelId}`);
    revokeRemovedTaskUrls(previousTasks, tasks);
    scheduleTaskHistoryMaintenance(tasks);

    return task;
  },

  appendTaskResults: (taskId, urls, options) => {
    const task = get().tasks[taskId];
    if (!task || task.status !== TASK_STATUS_RUNNING) {
      return {
        addedCount: 0,
        totalCount: task?.resultUrls.length ?? 0,
        firstNewUrl: null,
      };
    }

    const baseIndex = task.resultUrls.length;
    const existingIndexByUrl = new Map<string, number>();
    task.resultUrls.forEach((url, index) => {
      if (!existingIndexByUrl.has(url)) {
        existingIndexByUrl.set(url, index);
      }
    });

    const newUrls: string[] = [];
    const incomingToGlobalIndex = new Map<number, number>();
    urls.forEach((rawUrl, incomingIndex) => {
      const normalized = typeof rawUrl === "string" ? trimUrlSafely(rawUrl) : "";
      if (!normalized) return;
      const existingIndex = existingIndexByUrl.get(normalized);
      if (existingIndex !== undefined) {
        incomingToGlobalIndex.set(incomingIndex, existingIndex);
        return;
      }
      const nextIndex = baseIndex + newUrls.length;
      existingIndexByUrl.set(normalized, nextIndex);
      incomingToGlobalIndex.set(incomingIndex, nextIndex);
      newUrls.push(normalized);
    });

    const nextResultUrls =
      newUrls.length > 0 ? [...task.resultUrls, ...newUrls] : task.resultUrls;

    let nextToolResult = task.toolResult;
    let toolResultChanged = false;
    const incomingComfyOutputs = options?.comfyOutputs;
    if (
      Array.isArray(incomingComfyOutputs) &&
      incomingComfyOutputs.length > 0 &&
      (task.toolResult?.kind === "comfyui-outputs" ||
        (!task.toolResult &&
          (options?.toolResultKind === undefined ||
            options?.toolResultKind === "comfyui-outputs")))
    ) {
      const existingComfyResult: ComfyToolTaskResult =
        task.toolResult?.kind === "comfyui-outputs"
          ? task.toolResult
          : (() => {
              const workflowId = task.modelId.startsWith("comfyui:")
                ? task.modelId.slice("comfyui:".length)
                : task.modelId;
              const safeWorkflowId = workflowId || "comfyui";
              return {
                kind: "comfyui-outputs",
                workflowId: safeWorkflowId,
                workflowName: safeWorkflowId,
                source: {
                  documentId: task.documentId,
                  width: task.documentWidth,
                  height: task.documentHeight,
                  name: task.documentName,
                },
                outputs: [],
              };
            })();

      const existingKeys = new Set(
        existingComfyResult.outputs.map(
          (item) => `${item.nodeId}:${item.resultIndex}:${item.role}`,
        ),
      );
      const mergedOutputs = [...existingComfyResult.outputs];

      incomingComfyOutputs.forEach((artifact, artifactIdx) => {
        const mappedIndex =
          typeof artifact.resultIndex === "number" &&
          incomingToGlobalIndex.has(artifact.resultIndex)
            ? incomingToGlobalIndex.get(artifact.resultIndex)!
            : typeof artifact.resultIndex === "number" &&
                Number.isInteger(artifact.resultIndex) &&
                artifact.resultIndex >= 0 &&
                artifact.resultIndex < nextResultUrls.length
              ? artifact.resultIndex
              : (incomingToGlobalIndex.get(artifactIdx) ??
                baseIndex + artifactIdx);
        const normalizedArtifact: ComfyOutputArtifact = {
          ...artifact,
          resultIndex: mappedIndex,
        };
        const dedupeKey = `${normalizedArtifact.nodeId}:${normalizedArtifact.resultIndex}:${normalizedArtifact.role}`;
        if (existingKeys.has(dedupeKey)) return;
        existingKeys.add(dedupeKey);
        mergedOutputs.push(normalizedArtifact);
        toolResultChanged = true;
      });

      if (toolResultChanged || task.toolResult !== existingComfyResult) {
        nextToolResult = {
          ...existingComfyResult,
          outputs: mergedOutputs,
        };
        toolResultChanged = true;
      }
    }

    if (newUrls.length === 0 && !toolResultChanged) {
      return {
        addedCount: 0,
        totalCount: task.resultUrls.length,
        firstNewUrl: null,
      };
    }

    set({
      tasks: {
        ...get().tasks,
        [taskId]: {
          ...task,
          resultUrls: nextResultUrls,
          ...(toolResultChanged ? { toolResult: nextToolResult } : {}),
        },
      },
    });
    scheduleTaskHistoryMaintenance(get().tasks);

    return {
      addedCount: newUrls.length,
      totalCount: nextResultUrls.length,
      firstNewUrl: newUrls[0] ?? null,
    };
  },

  markAutoPlacedFirst: (taskId) => {
    const task = get().tasks[taskId];
    if (
      !task ||
      task.status === TASK_STATUS_CANCELLED ||
      task.status === TASK_STATUS_FAILED ||
      task.autoPlacedFirst ||
      task.lastPlacedLayerId != null
    ) {
      return false;
    }
    set({
      tasks: {
        ...get().tasks,
        [taskId]: {
          ...task,
          autoPlacedFirst: true,
        },
      },
    });
    return true;
  },

  incrementFailedSubtasks: (taskId, delta = 1) => {
    const task = get().tasks[taskId];
    if (
      !task ||
      task.status !== TASK_STATUS_RUNNING ||
      !Number.isFinite(delta) ||
      delta <= 0
    ) {
      return;
    }
    const step = Math.floor(delta);
    if (step <= 0) return;
    set({
      tasks: {
        ...get().tasks,
        [taskId]: {
          ...task,
          failedSubtasks: (task.failedSubtasks ?? 0) + step,
        },
      },
    });
  },

  completeTask: (taskId, resultUrls, bounds, registrationReference = null) => {
    const task = get().tasks[taskId];
    if (!task || task.status !== TASK_STATUS_RUNNING) return;

    const sessions = { ...get().sessions };
    const session = sessions[task.documentId];
    if (session) {
      session.runningTaskIds = (session.runningTaskIds ?? []).filter(
        (id) => id !== taskId,
      );
      sessions[task.documentId] = { ...session };
    }

    // Preserve streamed arrival order and merge any remaining URLs without duplicates.
    const seen = new Set<string>(task.resultUrls);
    const finalResultUrls = [...task.resultUrls];
    for (const rawUrl of resultUrls) {
      const normalized = typeof rawUrl === "string" ? trimUrlSafely(rawUrl) : "";
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      finalResultUrls.push(normalized);
    }

    const alreadyPlacedOrSelected =
      Boolean(task.currentSelectedUrl) ||
      task.lastPlacedLayerId != null ||
      task.lastPlacedArtboardId != null;
    const resolvedRegistrationReference =
      registrationReference ?? task.registrationReference;

    const completedAt = Date.now();
    const nextDiag = appendBoundedTraceEvent(
      task.diagnostics,
      {
        ts: completedAt,
        stage: "complete",
        durationMs: Math.max(0, completedAt - task.createdAt),
        meta: { count: finalResultUrls.length },
      },
      {
        patch: {
          outputCount: finalResultUrls.length,
        },
      },
    );

    const updated: Task = {
      ...task,
      status: TASK_STATUS_COMPLETED,
      checkpoint: undefined,
      interrupted: false,
      progress: 100,
      completedAt,
      resultUrls: finalResultUrls,
      selectionBounds: bounds ?? task.selectionBounds,
      hasPendingPlacement: alreadyPlacedOrSelected
        ? task.hasPendingPlacement
        : true,
      currentSelectedUrl: alreadyPlacedOrSelected
        ? task.currentSelectedUrl
        : finalResultUrls[0] || null,
      registrationReference: resolvedRegistrationReference,
      registrationStatus: alreadyPlacedOrSelected
        ? task.registrationStatus
        : resolvedRegistrationReference
          ? "pending"
          : null,
      registrationResult: alreadyPlacedOrSelected
        ? task.registrationResult
        : null,
      lastPlacementSettingsKey: alreadyPlacedOrSelected
        ? task.lastPlacementSettingsKey
        : null,
      diagnostics: nextDiag,
    };
    set({ tasks: { ...get().tasks, [taskId]: updated }, sessions });
    emitNativeTaskTraceLog(
      taskId,
      "complete",
      `count=${finalResultUrls.length}`,
      Math.max(0, completedAt - task.createdAt),
    );
    useTaskLiveStore.getState().clearLiveState(taskId);
    scheduleTaskHistoryMaintenance(get().tasks);
  },

  failTask: (taskId, errorMessage, errorObj) => {
    const task = get().tasks[taskId];
    if (!task || task.status !== TASK_STATUS_RUNNING) return;

    const sessions = { ...get().sessions };
    const session = sessions[task.documentId];
    if (session) {
      session.runningTaskIds = (session.runningTaskIds ?? []).filter(
        (id) => id !== taskId,
      );
      sessions[task.documentId] = { ...session };
    }
    const completedAt = Date.now();
    const errPatch = extractTaskErrorPatch(errorObj, errorMessage);
    const nextDiag = appendBoundedTraceEvent(
      task.diagnostics,
      {
        ts: completedAt,
        stage: "fail",
        detail: errPatch.errorCode || "error",
        durationMs: Math.max(0, completedAt - task.createdAt),
        meta: {
          ...(errPatch.httpStatus !== undefined
            ? { httpStatus: errPatch.httpStatus }
            : {}),
          ...(errPatch.comfyErrorNodeType
            ? { nodeType: errPatch.comfyErrorNodeType }
            : {}),
        },
      },
      { patch: errPatch },
    );
    set({
      tasks: {
        ...get().tasks,
        [taskId]: {
          ...task,
          status: TASK_STATUS_FAILED,
          completedAt,
          errorMessage: errorMessage || "",
          diagnostics: nextDiag,
        },
      },
      sessions,
    });
    emitNativeTaskTraceLog(
      taskId,
      "fail",
      errPatch.errorCode || (errPatch.httpStatus ? `http_${errPatch.httpStatus}` : "error"),
      Math.max(0, completedAt - task.createdAt),
    );
    useTaskLiveStore.getState().clearLiveState(taskId);
    scheduleTaskHistoryMaintenance(get().tasks);
  },

  cancelTask: (taskId) => {
    const task = get().tasks[taskId];
    if (!task || task.status !== TASK_STATUS_RUNNING) return;
    cancelledTaskIds.add(taskId);

    const sessions = { ...get().sessions };
    const session = sessions[task.documentId];
    if (session) {
      session.runningTaskIds = (session.runningTaskIds ?? []).filter(
        (id) => id !== taskId,
      );
      sessions[task.documentId] = { ...session };
    }
    const nextCheckpoint =
      task.checkpoint?.engine === "comfyui" ||
      task.checkpoint?.engine === "runninghub"
        ? undefined
        : task.checkpoint;
    const completedAt = Date.now();
    const nextDiag = appendBoundedTraceEvent(task.diagnostics, {
      ts: completedAt,
      stage: "cancel",
      durationMs: Math.max(0, completedAt - task.createdAt),
    });
    set({
      tasks: {
        ...get().tasks,
        [taskId]: {
          ...task,
          status: TASK_STATUS_CANCELLED,
          checkpoint: nextCheckpoint,
          completedAt,
          diagnostics: nextDiag,
        },
      },
      sessions,
    });
    emitNativeTaskTraceLog(
      taskId,
      "cancel",
      undefined,
      Math.max(0, completedAt - task.createdAt),
    );
    // Evict queued provider subtasks immediately without issuing network requests.
    providerConcurrencyScheduler.cancelTask(taskId);
    useTaskLiveStore.getState().clearLiveState(taskId);
    scheduleTaskHistoryMaintenance(get().tasks);
  },

  clearTask: (taskId) => {
    const tasks = { ...get().tasks };
    const task = tasks[taskId];
    if (!task) return;
    const sessions = { ...get().sessions };
    const session = sessions[task.documentId];
    if (session) {
      session.runningTaskIds = (session.runningTaskIds ?? []).filter(
        (id) => id !== taskId,
      );
      sessions[task.documentId] = { ...session };
    }
    delete tasks[taskId];
    set({ tasks, sessions });
    revokeTaskResultUrls(task);
    notifyTaskRemoved(taskId);
    useTaskLiveStore.getState().clearLiveState(taskId);
    scheduleTaskHistoryMaintenance(tasks);
  },

  recordTaskEvent: (taskId, stage, options) => {
    const task = get().tasks[taskId];
    if (!task) return;
    const prevTotal = task.diagnostics?.totalEvents ?? 0;
    const nextDiag = appendBoundedTraceEvent(
      task.diagnostics,
      {
        stage,
        detail: options?.detail,
        durationMs: options?.durationMs,
        meta: options?.meta,
      },
      {
        dedupeSameStage: options?.dedupeSameStage,
        patch: options?.patch,
      },
    );
    if (
      nextDiag.totalEvents === prevTotal &&
      !options?.patch
    ) {
      return;
    }
    set({
      tasks: {
        ...get().tasks,
        [taskId]: {
          ...task,
          diagnostics: nextDiag,
        },
      },
    });
    if (nextDiag.totalEvents !== prevTotal) {
      const latest = nextDiag.events[nextDiag.events.length - 1];
      emitNativeTaskTraceLog(taskId, stage, latest?.detail, latest?.durationMs);
    }
    if (task.status !== TASK_STATUS_RUNNING) {
      scheduleTaskHistoryMaintenance(get().tasks);
    }
  },

  updateTaskDiagnostics: (taskId, patch) => {
    const task = get().tasks[taskId];
    if (!task) return;
    const nextDiag = mergeTaskDiagnosticPatch(task.diagnostics, patch);
    set({
      tasks: {
        ...get().tasks,
        [taskId]: {
          ...task,
          diagnostics: nextDiag,
        },
      },
    });
    if (task.status !== TASK_STATUS_RUNNING) {
      scheduleTaskHistoryMaintenance(get().tasks);
    }
  },

  setProgress: (taskId, progress) => {
    const task = get().tasks[taskId];
    if (!task || task.status !== TASK_STATUS_RUNNING) return;
    set({
      tasks: {
        ...get().tasks,
        [taskId]: { ...task, progress: Math.max(0, Math.min(99.99, progress)) },
      },
    });
  },

  setEraseStencilLayerId: (taskId, layerId) => {
    const task = get().tasks[taskId];
    if (!task) return;
    set({
      tasks: {
        ...get().tasks,
        [taskId]: { ...task, eraseStencilLayerId: layerId },
      },
    });
  },

  updatePlacement: (taskId, patch) => {
    const task = get().tasks[taskId];
    if (!task) return;
    const previousTasks = get().tasks;
    const placedDocument =
      patch.placedDocumentId !== undefined
        ? app.documents.find((doc) => doc.id === patch.placedDocumentId)
        : undefined;
    // A task started without any document belongs to the one created for it.
    const adoptsDocument =
      placedDocument && task.documentId === NO_DOCUMENT_ID;
    const tasks = pruneTaskHistory({
      ...previousTasks,
      [taskId]: {
        ...task,
        ...(adoptsDocument
          ? {
              ...readDocumentIdentity(placedDocument),
              documentId: placedDocument.id,
              documentName: docName(placedDocument),
              isOpen: true,
            }
          : {}),
        placedDocumentId: patch.placedDocumentId ?? task.placedDocumentId,
        lastPlacedLayerId:
          patch.layerId !== undefined ? patch.layerId : task.lastPlacedLayerId,
        lastPlacedArtboardId:
          patch.artboardId !== undefined
            ? patch.artboardId
            : (task.lastPlacedArtboardId ?? null),
        currentSelectedUrl:
          patch.selectedUrl !== undefined
            ? patch.selectedUrl
            : task.currentSelectedUrl,
        hasPendingPlacement: patch.clearPendingPlacement
          ? false
          : task.hasPendingPlacement,
        registrationStatus:
          patch.registrationStatus !== undefined
            ? patch.registrationStatus
            : task.registrationStatus,
        registrationResult:
          patch.registrationResult !== undefined
            ? patch.registrationResult
            : task.registrationResult,
        lastPlacementSettingsKey:
          patch.lastPlacementSettingsKey !== undefined
            ? patch.lastPlacementSettingsKey
            : task.lastPlacementSettingsKey,
        eraseStencilLayerId:
          patch.eraseStencilLayerId !== undefined
            ? patch.eraseStencilLayerId
            : task.eraseStencilLayerId,
      },
    });
    set({
      tasks,
      ...(adoptsDocument
        ? { sessions: buildSessions(tasks, get().sessions) }
        : {}),
    });
    revokeRemovedTaskUrls(previousTasks, tasks);
    scheduleTaskHistoryMaintenance(tasks);
  },

  syncOpenDocuments: () => {
    const prevTasks = get().tasks;
    const prevSessions = get().sessions;
    const prevActiveDocId = get().activeDocumentId;
    const tasks = bindTasksToOpenDocuments(prevTasks);
    const nextActiveDocId = app.activeDocument?.id ?? null;
    const sessions = buildSessions(tasks, prevSessions);
    const sessionsChanged =
      Object.keys(sessions).length !== Object.keys(prevSessions).length ||
      Object.entries(sessions).some(([id, s]) => {
        const p = prevSessions[Number(id)];
        return !p || p.documentName !== s.documentName || p.isOpen !== s.isOpen;
      });
    if (
      tasks === prevTasks &&
      nextActiveDocId === prevActiveDocId &&
      !sessionsChanged
    ) {
      return;
    }
    set({ sessions, tasks, activeDocumentId: nextActiveDocId });
    if (tasks !== prevTasks) {
      scheduleTaskHistoryMaintenance(tasks);
    }
  },

  restoreTaskHistory: (persisted) => {
    const previousTasks = get().tasks;
    const merged = bindTasksToOpenDocuments({ ...persisted, ...previousTasks });
    const tasks = pruneTaskHistory(merged);
    set({
      tasks,
      sessions: buildSessions(tasks, get().sessions),
      activeDocumentId: app.activeDocument?.id ?? null,
    });
    revokeRemovedTaskUrls(merged, tasks);
    scheduleTaskHistoryExpiration(tasks);
  },

  bindTaskToDocument: (taskId, documentId) => {
    const task = get().tasks[taskId];
    const document = app.documents.find((doc) => doc.id === documentId);
    if (!task || !document) throw new Error("No open target document");
    if (task.status === TASK_STATUS_RUNNING)
      throw new Error("Cannot move a running task");
    const allowArtboardGrowth =
      task.outputDestination === "new-artboard" ||
      task.sourceArtboardId != null ||
      task.tabType === TAB_OUTPAINT;
    if (
      !allowArtboardGrowth &&
      ((task.documentWidth !== undefined &&
        task.documentWidth !== document.width) ||
        (task.documentHeight !== undefined &&
          task.documentHeight !== document.height))
    ) {
      throw new Error("Target document dimensions do not match the source");
    }
    const tasks = {
      ...get().tasks,
      [taskId]: {
        ...task,
        ...readDocumentIdentity(document),
        documentId,
        documentName: docName(document),
        isOpen: true,
        lastPlacedLayerId: null,
        lastPlacedArtboardId: null,
        lastPlacementSettingsKey: null,
        eraseStencilLayerId: null,
      },
    };
    set({ tasks, sessions: buildSessions(tasks, get().sessions) });
    scheduleTaskHistoryMaintenance(tasks);
  },

  applyTaskHistoryPersistenceSettings: (pruneExpired = false) => {
    const current = get().tasks;
    const retainedTerminal = pruneExpired
      ? selectPersistableTaskHistory(current, getTaskHistoryRetentionHours())
      : current;
    const tasks = pruneExpired
      ? Object.fromEntries(
          Object.entries(current).filter(
            ([taskId, task]) =>
              task.status === TASK_STATUS_RUNNING ||
              Boolean(retainedTerminal[taskId]),
          ),
        )
      : current;
    revokeRemovedTaskUrls(current, tasks);
    set({ tasks, sessions: buildSessions(tasks, get().sessions) });
    if (getTaskHistoryPersistenceEnabled()) {
      scheduleTaskHistoryMaintenance(tasks);
    } else {
      scheduleTaskHistoryExpiration(tasks);
      const deferred = Object.values(tasks).filter(
        (task) => task.deferredHistory,
      );
      const clearHistory =
        deferred.length === 0
          ? clearPersistedTaskHistory()
          : (async () => {
              // Disabling disk history must not invalidate results still available in this session.
              for (const task of deferred) {
                try {
                  const assets = await loadDeferredHistoryAssets(task.taskId);
                  get().setHistoryAssets(task.taskId, assets);
                } catch (err) {
                  console.warn(
                    "[TaskHistory] deferred hydrate skipped during disable:",
                    task.taskId,
                    err instanceof Error ? err.message : String(err),
                  );
                }
              }
              if (!getTaskHistoryPersistenceEnabled())
                await clearPersistedTaskHistory();
            })();
      void clearHistory
        .then(() => {
          if (getTaskHistoryPersistenceEnabled()) {
            scheduleTaskHistoryMaintenance(useTaskStore.getState().tasks);
          }
        })
        .catch((error) =>
          console.warn(
            "[TaskHistory] clear failed",
            error instanceof Error ? error.message : String(error),
          ),
        );
    }
  },
}));

export async function initializeTaskHistoryPersistence(): Promise<void> {
  const tasks = await loadPersistedTaskHistory({ lazyAssets: true });
  useTaskStore.getState().restoreTaskHistory(tasks);
  useTaskStore.getState().syncOpenDocuments();
  scheduleTaskHistoryMaintenance(useTaskStore.getState().tasks);
}

/** Current active-document context, ensuring a session exists. */
export function getCurrentDocumentContext(): {
  documentId: number;
  documentName: string;
  documentWidth?: number;
  documentHeight?: number;
} | null {
  const doc = app.activeDocument;
  if (!doc) return null;
  return {
    documentId: doc.id,
    documentName: docName(doc),
    documentWidth: typeof doc.width === "number" ? doc.width : undefined,
    documentHeight: typeof doc.height === "number" ? doc.height : undefined,
  };
}

export function getActiveDocumentId(): number | null {
  return app.activeDocument?.id ?? null;
}

/** Switch the active Photoshop document (executeAsModal). */
export async function activateDocument(documentId: number): Promise<void> {
  const target = app.documents.find((d: any) => d.id === documentId);
  if (!target) throw new Error("Target document is not open");
  await core.executeAsModal(
    async () => {
      app.activeDocument = target;
    },
    { commandName: "Switch Document" },
  );
}

export function getTasksSorted(tasks: Record<string, Task>): Task[] {
  return Object.values(tasks).sort((a, b) => b.createdAt - a.createdAt);
}

// Release multi-MB inline result payloads from the companion JS heap once they are
// safely committed to disk history, reusing `deferredHistory` + `ensureTaskAssets`
// for on-demand rehydration on placement/save/apply.
registerPersistedTaskDehydrator((summaries) => {
  if (!isDesktopCompanionRuntime() || summaries.length === 0) return;
  const currentTasks = useTaskStore.getState().tasks;
  let nextTasks: Record<string, Task> | null = null;
  const urlsToRevoke: string[] = [];

  for (const summary of summaries) {
    if (
      !summary.allInlineResultsPersisted ||
      !summary.allSidecarAssetsPersisted
    ) {
      continue;
    }
    const live = currentTasks[summary.taskId];
    if (
      !live ||
      live.status !== TASK_STATUS_COMPLETED ||
      live.deferredHistory ||
      isTaskPlacementActive(live.taskId) ||
      !hasLargeInMemoryTaskAssets(live)
    ) {
      continue;
    }
    const snap = summary.snapshotTask;
    if (
      !sameStringArray(live.resultUrls, snap.resultUrls) ||
      live.registrationReference !== snap.registrationReference ||
      live.eraseMask !== snap.eraseMask ||
      live.selectionMask !== snap.selectionMask ||
      live.referenceImages !== snap.referenceImages
    ) {
      continue;
    }

    const selectedIdx = live.currentSelectedUrl
      ? live.resultUrls.indexOf(live.currentSelectedUrl)
      : summary.persistedEntry.selectedResultIndex;
    const lightResultUrls = summary.persistedEntry.results.map(
      (result) => result.originalUrl || "",
    );
    const lightSelectedUrl =
      (selectedIdx >= 0 ? lightResultUrls[selectedIdx] : undefined) ??
      lightResultUrls[0] ??
      null;

    markTaskAsDeferredHistory(
      live.taskId,
      summary.persistedEntry,
      selectedIdx,
    );

    for (const u of live.resultUrls) {
      if (u.startsWith("blob:")) urlsToRevoke.push(u);
    }
    if (Array.isArray(live.referenceImages)) {
      for (const ref of live.referenceImages) {
        if (ref.url.startsWith("blob:")) urlsToRevoke.push(ref.url);
      }
    }

    if (!nextTasks) nextTasks = { ...currentTasks };
    nextTasks[live.taskId] = {
      ...live,
      deferredHistory: true,
      resultUrls: lightResultUrls,
      currentSelectedUrl: lightSelectedUrl,
      registrationReference: null,
      eraseMask: null,
      selectionMask: null,
      ...(summary.persistedEntry.referenceImages !== undefined
        ? { referenceImages: undefined }
        : {}),
    };
  }

  if (nextTasks) {
    useTaskStore.setState({ tasks: nextTasks });
    urlsToRevoke.forEach(revokeBlobUrl);
  }
});

// Automatically record coarse stage transitions from TaskLiveStore without
// logging repetitive step/progress ticks.
onTaskLiveStateChanged((taskId, prev, next) => {
  const prevStage = prev?.stage;
  const prevPhase = prev?.phase;
  const stageChanged = next.stage !== undefined && next.stage !== prevStage;
  const phaseChanged = next.phase !== undefined && next.phase !== prevPhase;
  if (!stageChanged && !phaseChanged) return;

  const patch: TaskDiagnosticPatch | undefined = next.providerId
    ? { providerId: next.providerId }
    : undefined;

  const effective = next.stage ?? next.phase;
  if (!effective) return;

  if (effective === "uploading") {
    recordTaskTrace(taskId, "upload", {
      detail: "uploading",
      dedupeSameStage: true,
      patch,
    });
    return;
  }
  if (effective === "queued") {
    const qDetail =
      typeof next.queuePosition === "number" && next.queuePosition > 0
        ? `pos:${next.queuePosition}`
        : "queued";
    recordTaskTrace(taskId, "queued", {
      detail: qDetail,
      dedupeSameStage: true,
      patch,
    });
    return;
  }
  if (effective === "downloading") {
    recordTaskTrace(taskId, "download", {
      detail: "downloading",
      dedupeSameStage: true,
      patch,
    });
    return;
  }
  recordTaskTrace(taskId, "executing", {
    detail: next.stage ? `comfy:${next.stage}` : "executing",
    dedupeSameStage: true,
    patch,
  });
});

registerTaskDiagnosticSink({
  recordEvent: recordTaskTrace,
  patchTask: patchTaskDiagnostics,
});
