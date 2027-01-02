import { create } from "zustand";
import type { TaskLiveState } from "../core/types/comfyui";

export type { TaskLiveState };

type LiveStateChangeListener = (
  taskId: string,
  prev: TaskLiveState | undefined,
  next: TaskLiveState,
) => void;

const liveStateListeners = new Set<LiveStateChangeListener>();

export function onTaskLiveStateChanged(
  listener: LiveStateChangeListener,
): () => void {
  liveStateListeners.add(listener);
  return () => {
    liveStateListeners.delete(listener);
  };
}

export interface TaskLiveStoreState {
  byTaskId: Record<string, TaskLiveState>;
  setLiveState: (taskId: string, patch: Partial<TaskLiveState>) => void;
  clearLiveState: (taskId: string) => void;
}

function revokePreviewUrlIfBlob(url: string | undefined): void {
  if (url && url.startsWith("blob:")) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revoke errors when URL.revokeObjectURL is unavailable.
    }
  }
}

/**
 * Non-persisted Zustand store holding live task execution state:
 * provider concurrency/queue snapshots, batch completion counters, and
 * ComfyUI execution progress (stage, active node, steps, throttled preview).
 */
export const useTaskLiveStore = create<TaskLiveStoreState>((set, get) => ({
  byTaskId: {},

  setLiveState: (taskId, patch) => {
    const prev = get().byTaskId[taskId];
    if (
      prev?.previewUrl &&
      "previewUrl" in patch &&
      patch.previewUrl !== prev.previewUrl
    ) {
      revokePreviewUrlIfBlob(prev.previewUrl);
    }
    const merged: TaskLiveState = {
      ...prev,
      ...patch,
    };
    for (const key of Object.keys(patch) as Array<keyof TaskLiveState>) {
      if (patch[key] === undefined) {
        delete merged[key];
      }
    }
    set({
      byTaskId: {
        ...get().byTaskId,
        [taskId]: merged,
      },
    });
    for (const listener of liveStateListeners) {
      try {
        listener(taskId, prev, merged);
      } catch {
        // Ignore diagnostic listener errors.
      }
    }
  },

  clearLiveState: (taskId) => {
    const current = get().byTaskId;
    const prev = current[taskId];
    if (!prev) return;
    revokePreviewUrlIfBlob(prev.previewUrl);
    const next = { ...current };
    delete next[taskId];
    set({ byTaskId: next });
  },
}));
