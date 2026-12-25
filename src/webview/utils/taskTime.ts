import type { SerializedTask } from "../../webview-bridge/protocol";

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Compact local timestamp for task rows (HH:mm today, MM-DD HH:mm this year). */
export function formatTaskTimestamp(
  timestamp: number,
  now = Date.now(),
): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  const date = new Date(timestamp);
  const current = new Date(now);
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate()
  ) {
    return time;
  }
  const monthDay = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  if (date.getFullYear() === current.getFullYear()) {
    return `${monthDay} ${time}`;
  }
  return `${date.getFullYear()}-${monthDay}`;
}

/** Rebinding a closed-document task is only actionable when it has results to place
 * or an interrupted checkpoint that can still be resumed. */
export function canBindTaskToCurrentDocument(
  task: Pick<
    SerializedTask,
    "canPlace" | "status" | "hasCheckpoint" | "resultUrls"
  >,
): boolean {
  return (
    !task.canPlace &&
    task.status !== "running" &&
    (task.hasCheckpoint ||
      (task.status === "completed" && task.resultUrls.length > 0))
  );
}

/** Whether a deferred persisted task should automatically hydrate its local
 * thumbnail assets when scrolled into view in the Tasks tab. */
export function shouldAutoLoadTaskAssets(
  task: Pick<
    SerializedTask,
    "deferredHistory" | "thumbnailsReady" | "status" | "resultUrls"
  >,
): boolean {
  return (
    task.deferredHistory &&
    !task.thumbnailsReady &&
    task.status === "completed" &&
    task.resultUrls.length > 0
  );
}

export function thumbPlacementKey(taskId: string, index: number): string {
  return `thumb:${taskId}:${index}`;
}

export function toolPlacementKey(taskId: string, action: string): string {
  return `tool:${taskId}:${action}`;
}

export interface PendingKeyTracker {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => ReadonlySet<string>;
  run: (
    key: string,
    work: () => Promise<unknown>,
    onError?: (error: unknown) => void,
  ) => boolean;
}

/** Tracks in-flight async UI actions (e.g. placing a history result back onto the
 * Photoshop canvas) across tab switches, snapshot updates, and Lightbox sync. */
export function createPendingKeyTracker(): PendingKeyTracker {
  let snapshot: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();

  const update = (next: Set<string>) => {
    snapshot = next;
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
    run(key, work, onError) {
      if (snapshot.has(key)) return false;
      const added = new Set(snapshot);
      added.add(key);
      update(added);
      void Promise.resolve()
        .then(work)
        .catch((error) => {
          onError?.(error);
        })
        .finally(() => {
          const removed = new Set(snapshot);
          if (removed.delete(key)) {
            update(removed);
          }
        });
      return true;
    },
  };
}
