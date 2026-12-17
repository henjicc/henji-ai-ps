import { create } from "zustand";
import type { ComfyLiveTaskState } from "../core/types/comfyui";

interface TaskLiveStoreState {
  byTaskId: Record<string, ComfyLiveTaskState>;
  setLiveState: (taskId: string, patch: ComfyLiveTaskState) => void;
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
 * Non-persisted Zustand store holding live ComfyUI execution state
 * (queue position, active node, step progress, and throttled preview URL).
 */
export const useTaskLiveStore = create<TaskLiveStoreState>((set, get) => ({
  byTaskId: {},

  setLiveState: (taskId, patch) => {
    const prev = get().byTaskId[taskId];
    if (
      prev?.previewUrl &&
      patch.previewUrl !== undefined &&
      patch.previewUrl !== prev.previewUrl
    ) {
      revokePreviewUrlIfBlob(prev.previewUrl);
    }
    set({
      byTaskId: {
        ...get().byTaskId,
        [taskId]: {
          ...prev,
          ...patch,
        },
      },
    });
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
