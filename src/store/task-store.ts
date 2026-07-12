import { create } from "zustand";
import { app, core } from "../photoshop/host";
import type { SelectionBounds } from "../photoshop/queries/selection";
import type { MaskMode } from "../photoshop/commands/layer";
import type {
  RegistrationFrame,
  RegistrationQuality,
  RegistrationResult,
  PhotometricCorrectionScope,
} from "../core/registration";
import { pruneTaskHistory } from "./task-history";

export {
  getTaskSummary,
  TASK_HISTORY_LIMIT,
  type TaskSummary,
} from "./task-history";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const TAB_EDIT = "edit";
export const TAB_GENERATE = "generate";
export const TAB_ERASE = "erase";
export type TabType = "edit" | "generate" | "erase";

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

export interface Task {
  taskId: string;
  documentId: number;
  documentName: string;
  tabType: TabType;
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
  feather: number;
  maskMode: MaskMode;
  lastPlacedLayerId: number | null;
  currentSelectedUrl: string | null;
  hasPendingPlacement: boolean;
  isOpen: boolean;
  /** Erase tasks only: hidden layer holding the painted shape, used to build
   *  the backfill reveal-mask and deleted once consumed. */
  eraseStencilLayerId: number | null;
  /** In-memory, downsampled pre-generation pixels for robust alignment. */
  registrationReference: RegistrationFrame | null;
  /** Snapshot taken when the task starts; later settings changes do not affect it. */
  forceRegistrationResult: boolean;
  registrationQuality: RegistrationQuality;
  registrationStatus: RegistrationPlacementStatus | null;
  registrationResult: RegistrationResult | null;
  /** Photometric settings are snapshotted with the task like geometry settings. */
  photometricCorrectionEnabled: boolean;
  photometricCorrectionScope: PhotometricCorrectionScope;
  photometricAdjustmentLayerIds: number[];
}

interface Session {
  documentId: number;
  documentName: string;
  isOpen: boolean;
  runningTaskIds: string[];
}

interface CreateTaskInput {
  documentId: number;
  documentName: string;
  tabType: TabType;
  modelId: string;
  prompt: string;
  feather: number;
  maskMode: MaskMode;
  estimatedSeconds?: number;
  eraseStencilLayerId?: number | null;
  forceRegistrationResult?: boolean;
  registrationQuality?: RegistrationQuality;
  photometricCorrectionEnabled?: boolean;
  photometricCorrectionScope?: PhotometricCorrectionScope;
}

interface TaskStoreState {
  tasks: Record<string, Task>;
  sessions: Record<number, Session>;
  activeDocumentId: number | null;
  refreshActiveDocument: () => void;
  createTask: (input: CreateTaskInput) => Task | null;
  completeTask: (
    taskId: string,
    resultUrls: string[],
    bounds: SelectionBounds | null,
    registrationReference?: RegistrationFrame | null,
  ) => void;
  failTask: (taskId: string, errorMessage: string) => void;
  cancelTask: (taskId: string) => void;
  clearTask: (taskId: string) => void;
  setProgress: (taskId: string, progress: number) => void;
  setEraseStencilLayerId: (taskId: string, layerId: number) => void;
  updatePlacement: (
    taskId: string,
    patch: {
      layerId?: number | null;
      selectedUrl?: string | null;
      clearPendingPlacement?: boolean;
      registrationStatus?: RegistrationPlacementStatus | null;
      registrationResult?: RegistrationResult | null;
      photometricAdjustmentLayerIds?: number[];
    },
  ) => void;
  syncOpenDocuments: () => void;
}

// Progress animation timers (outside the reactive store).
const progressTimers = new Map<string, ReturnType<typeof setInterval>>();
const DEFAULT_ESTIMATED_SECONDS = 60;

function calcTauMs(durationMs: number): number {
  const ratio = 1 - 90 / 100;
  return Math.max(1, -durationMs / Math.log(ratio));
}

function stopProgress(taskId: string) {
  const id = progressTimers.get(taskId);
  if (id) clearInterval(id);
  progressTimers.delete(taskId);
}

function docName(doc: any): string {
  if (!doc) return "";
  return doc.name || doc.title || `Document ${doc.id}`;
}

export const useTaskStore = create<TaskStoreState>((set, get) => ({
  tasks: {},
  sessions: {},
  activeDocumentId: null,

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

    const taskId = `${documentId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const task: Task = {
      taskId,
      documentId,
      documentName: input.documentName || session.documentName,
      tabType: input.tabType,
      modelId: input.modelId,
      prompt: input.prompt,
      status: TASK_STATUS_RUNNING,
      progress: 0,
      estimatedSeconds: input.estimatedSeconds ?? DEFAULT_ESTIMATED_SECONDS,
      createdAt: Date.now(),
      completedAt: null,
      errorMessage: "",
      resultUrls: [],
      selectionBounds: null,
      feather: Number.isFinite(input.feather) ? input.feather : 0,
      maskMode: input.maskMode || "selection",
      lastPlacedLayerId: null,
      currentSelectedUrl: null,
      hasPendingPlacement: false,
      isOpen: true,
      eraseStencilLayerId: input.eraseStencilLayerId ?? null,
      registrationReference: null,
      forceRegistrationResult: input.forceRegistrationResult ?? false,
      registrationQuality: input.registrationQuality ?? "precise",
      registrationStatus: null,
      registrationResult: null,
      photometricCorrectionEnabled: input.photometricCorrectionEnabled ?? false,
      photometricCorrectionScope: input.photometricCorrectionScope ?? "auto",
      photometricAdjustmentLayerIds: [],
    };

    session.runningTaskIds = [...(session.runningTaskIds ?? []), taskId];
    session.documentName = task.documentName;
    sessions[documentId] = session;
    set({
      tasks: pruneTaskHistory({ ...get().tasks, [taskId]: task }),
      sessions,
    });

    // Start the exponential progress animation.
    const startedAt = Date.now();
    const tauMs = calcTauMs(task.estimatedSeconds * 1000);
    stopProgress(taskId);
    progressTimers.set(
      taskId,
      setInterval(() => {
        const t = get().tasks[taskId];
        if (!t || t.status !== TASK_STATUS_RUNNING) {
          stopProgress(taskId);
          return;
        }
        const elapsed = Date.now() - startedAt;
        const progress = Math.min(
          99.99,
          100 * (1 - Math.exp(-elapsed / tauMs)),
        );
        get().setProgress(taskId, progress);
      }, 100),
    );

    return task;
  },

  completeTask: (taskId, resultUrls, bounds, registrationReference = null) => {
    stopProgress(taskId);
    const task = get().tasks[taskId];
    if (!task) return;
    const sessions = { ...get().sessions };
    const session = sessions[task.documentId];
    if (session) {
      session.runningTaskIds = (session.runningTaskIds ?? []).filter(
        (id) => id !== taskId,
      );
      sessions[task.documentId] = { ...session };
    }
    const updated: Task = {
      ...task,
      status: TASK_STATUS_COMPLETED,
      progress: 100,
      completedAt: Date.now(),
      resultUrls: [...resultUrls],
      selectionBounds: bounds,
      hasPendingPlacement: true,
      currentSelectedUrl: resultUrls[0] || null,
      registrationReference,
      registrationStatus: registrationReference ? "pending" : null,
      registrationResult: null,
      photometricAdjustmentLayerIds: [],
    };
    set({ tasks: { ...get().tasks, [taskId]: updated }, sessions });
  },

  failTask: (taskId, errorMessage) => {
    stopProgress(taskId);
    const task = get().tasks[taskId];
    if (!task) return;
    const sessions = { ...get().sessions };
    const session = sessions[task.documentId];
    if (session) {
      session.runningTaskIds = (session.runningTaskIds ?? []).filter(
        (id) => id !== taskId,
      );
      sessions[task.documentId] = { ...session };
    }
    set({
      tasks: {
        ...get().tasks,
        [taskId]: {
          ...task,
          status: TASK_STATUS_FAILED,
          completedAt: Date.now(),
          errorMessage: errorMessage || "",
        },
      },
      sessions,
    });
  },

  cancelTask: (taskId) => {
    stopProgress(taskId);
    const task = get().tasks[taskId];
    if (!task) return;
    const sessions = { ...get().sessions };
    const session = sessions[task.documentId];
    if (session) {
      session.runningTaskIds = (session.runningTaskIds ?? []).filter(
        (id) => id !== taskId,
      );
      sessions[task.documentId] = { ...session };
    }
    set({
      tasks: {
        ...get().tasks,
        [taskId]: {
          ...task,
          status: TASK_STATUS_CANCELLED,
          completedAt: Date.now(),
        },
      },
      sessions,
    });
  },

  clearTask: (taskId) => {
    stopProgress(taskId);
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
    set({
      tasks: pruneTaskHistory({
        ...get().tasks,
        [taskId]: {
          ...task,
          lastPlacedLayerId:
            patch.layerId !== undefined
              ? patch.layerId
              : task.lastPlacedLayerId,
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
          photometricAdjustmentLayerIds:
            patch.photometricAdjustmentLayerIds !== undefined
              ? patch.photometricAdjustmentLayerIds
              : task.photometricAdjustmentLayerIds,
        },
      }),
    });
  },

  syncOpenDocuments: () => {
    const openIds = new Set<number>(app.documents.map((d: any) => d.id));
    const sessions = { ...get().sessions };
    app.documents.forEach((doc: any) => {
      const existing = sessions[doc.id];
      sessions[doc.id] = {
        documentId: doc.id,
        documentName: docName(doc),
        isOpen: true,
        runningTaskIds: existing?.runningTaskIds ?? [],
      };
    });
    Object.values(sessions).forEach((s) => {
      if (!openIds.has(s.documentId)) s.isOpen = false;
    });
    const tasks = { ...get().tasks };
    Object.values(tasks).forEach((t) => {
      const open = openIds.has(t.documentId);
      if (t.isOpen !== open) tasks[t.taskId] = { ...t, isOpen: open };
    });
    set({ sessions, tasks, activeDocumentId: app.activeDocument?.id ?? null });
  },
}));

/** Current active-document context, ensuring a session exists. */
export function getCurrentDocumentContext(): {
  documentId: number;
  documentName: string;
} | null {
  const doc = app.activeDocument;
  if (!doc) return null;
  return { documentId: doc.id, documentName: docName(doc) };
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
