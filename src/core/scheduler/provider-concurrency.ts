export const DEFAULT_CLOUD_PROVIDER_CONCURRENCY = 4;
export const COMFYUI_PROVIDER_CONCURRENCY = 1;

export interface TaskConcurrencySnapshot {
  providerId: string;
  activeSlots: number;
  queuedSlots: number;
  /** 1-based position of this task's earliest waiting job in the provider queue. */
  queuePosition?: number;
}

export interface ScheduleProviderJobOptions<T> {
  providerId: string;
  taskId: string;
  slotIndex?: number;
  isCancelled?: () => boolean;
  onStateChange?: (snapshot: TaskConcurrencySnapshot) => void;
  run: () => Promise<T>;
}

export interface ProviderConcurrencyStats {
  active: number;
  queued: number;
  limit: number;
}

type StateChangeListener = (snapshot: TaskConcurrencySnapshot) => void;

interface ActiveProviderJob {
  taskId: string;
  slotIndex?: number;
  onStateChange?: StateChangeListener;
}

interface QueuedProviderJob<T = unknown> {
  taskId: string;
  slotIndex?: number;
  isCancelled?: () => boolean;
  onStateChange?: StateChangeListener;
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

interface ProviderBucket {
  providerId: string;
  active: Set<ActiveProviderJob>;
  queue: QueuedProviderJob[];
  lastSnapshots: Map<string, TaskConcurrencySnapshot>;
}

export function normalizeProviderConcurrencyKey(
  raw: string | undefined,
): string {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!normalized) return "unknown";
  if (normalized === "fal-ai") return "fal";
  return normalized;
}

function defaultLimitForProvider(providerKey: string): number {
  return providerKey === "comfyui"
    ? COMFYUI_PROVIDER_CONCURRENCY
    : DEFAULT_CLOUD_PROVIDER_CONCURRENCY;
}

function snapshotsEqual(
  a: TaskConcurrencySnapshot | undefined,
  b: TaskConcurrencySnapshot,
): boolean {
  if (!a) return false;
  return (
    a.providerId === b.providerId &&
    a.activeSlots === b.activeSlots &&
    a.queuedSlots === b.queuedSlots &&
    a.queuePosition === b.queuePosition
  );
}

function safeIsCancelled(isCancelled?: () => boolean): boolean {
  if (!isCancelled) return false;
  try {
    return Boolean(isCancelled());
  } catch {
    return false;
  }
}

function safeNotify(
  listener: StateChangeListener,
  snapshot: TaskConcurrencySnapshot,
): void {
  try {
    listener(snapshot);
  } catch {
    // Listener errors must never block slot release or queue progression.
  }
}

/**
 * Lightweight FIFO async mutex for serializing short critical sections
 * (e.g. Photoshop selection capture or layer placement).
 */
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = (): Promise<T> => fn();
    const result = this.tail.then(run, run);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/**
 * Per-provider FIFO concurrency scheduler.
 * Keeps cloud providers bounded (default 4 concurrent slots) and local ComfyUI
 * strictly serialized (default 1 slot) while allowing independent providers to
 * execute in parallel.
 */
export class ProviderConcurrencyScheduler {
  private readonly buckets = new Map<string, ProviderBucket>();
  private readonly limits = new Map<string, number>();

  schedule<T>(options: ScheduleProviderJobOptions<T>): Promise<T> {
    if (safeIsCancelled(options.isCancelled)) {
      return Promise.reject(new Error("Cancelled"));
    }

    const providerKey = normalizeProviderConcurrencyKey(options.providerId);
    const bucket = this.getOrCreateBucket(providerKey);
    const limit = this.getLimit(providerKey);

    return new Promise<T>((resolve, reject) => {
      const job: QueuedProviderJob<T> = {
        taskId: options.taskId,
        slotIndex: options.slotIndex,
        isCancelled: options.isCancelled,
        onStateChange: options.onStateChange,
        run: options.run,
        resolve,
        reject,
      };

      if (bucket.active.size < limit) {
        const activeEntry = this.activateJob(bucket, job);
        this.notifyBucketTasks(bucket, [job.taskId]);
        this.executeActiveJob(bucket, job, activeEntry);
        return;
      }

      bucket.queue.push(job as QueuedProviderJob);
      this.notifyBucketTasks(bucket, [job.taskId]);
    });
  }

  cancelTask(taskId: string): number {
    let removedCount = 0;

    for (const [providerKey, bucket] of [...this.buckets.entries()]) {
      if (bucket.queue.length === 0) continue;

      const kept: QueuedProviderJob[] = [];
      const removed: QueuedProviderJob[] = [];
      for (const job of bucket.queue) {
        if (job.taskId === taskId) {
          removed.push(job);
        } else {
          kept.push(job);
        }
      }
      if (removed.length === 0) continue;

      bucket.queue = kept;
      removedCount += removed.length;

      for (const job of removed) {
        job.reject(new Error("Cancelled"));
      }

      this.notifyBucketTasks(bucket);
      this.cleanupBucketIfEmpty(providerKey, bucket);
    }

    return removedCount;
  }

  getTaskSnapshot(taskId: string): TaskConcurrencySnapshot | null {
    for (const bucket of this.buckets.values()) {
      const snapshot = this.computeTaskSnapshot(bucket, taskId);
      if (snapshot.activeSlots > 0 || snapshot.queuedSlots > 0) {
        return snapshot;
      }
    }
    return null;
  }

  getProviderStats(providerId: string): ProviderConcurrencyStats {
    const providerKey = normalizeProviderConcurrencyKey(providerId);
    const bucket = this.buckets.get(providerKey);
    return {
      active: bucket?.active.size ?? 0,
      queued: bucket?.queue.length ?? 0,
      limit: this.getLimit(providerKey),
    };
  }

  setProviderLimit(providerId: string, limit: number): void {
    const providerKey = normalizeProviderConcurrencyKey(providerId);
    const normalizedLimit =
      Number.isFinite(limit) && limit >= 1
        ? Math.floor(limit)
        : defaultLimitForProvider(providerKey);
    this.limits.set(providerKey, normalizedLimit);

    const bucket = this.buckets.get(providerKey);
    if (bucket && bucket.queue.length > 0) {
      this.drainBucket(bucket);
    }
  }

  resetForTests(): void {
    this.buckets.clear();
    this.limits.clear();
  }

  private getLimit(providerKey: string): number {
    return this.limits.get(providerKey) ?? defaultLimitForProvider(providerKey);
  }

  private getOrCreateBucket(providerKey: string): ProviderBucket {
    let bucket = this.buckets.get(providerKey);
    if (!bucket) {
      bucket = {
        providerId: providerKey,
        active: new Set<ActiveProviderJob>(),
        queue: [],
        lastSnapshots: new Map<string, TaskConcurrencySnapshot>(),
      };
      this.buckets.set(providerKey, bucket);
    }
    return bucket;
  }

  private activateJob<T>(
    bucket: ProviderBucket,
    job: QueuedProviderJob<T>,
  ): ActiveProviderJob {
    const activeEntry: ActiveProviderJob = {
      taskId: job.taskId,
      slotIndex: job.slotIndex,
      onStateChange: job.onStateChange,
    };
    bucket.active.add(activeEntry);
    return activeEntry;
  }

  private executeActiveJob<T>(
    bucket: ProviderBucket,
    job: QueuedProviderJob<T>,
    activeEntry: ActiveProviderJob,
  ): void {
    let runPromise: Promise<T>;
    try {
      runPromise = Promise.resolve(job.run());
    } catch (error) {
      runPromise = Promise.reject(error);
    }

    runPromise.then(
      (value) => {
        this.finishActiveJob(bucket, activeEntry);
        job.resolve(value);
      },
      (error) => {
        this.finishActiveJob(bucket, activeEntry);
        job.reject(error);
      },
    );
  }

  private finishActiveJob(
    bucket: ProviderBucket,
    activeEntry: ActiveProviderJob,
  ): void {
    if (!bucket.active.delete(activeEntry)) return;

    const extraListeners = new Map<string, Set<StateChangeListener>>();
    if (activeEntry.onStateChange) {
      extraListeners.set(
        activeEntry.taskId,
        new Set([activeEntry.onStateChange]),
      );
    }

    this.drainBucket(bucket, [activeEntry.taskId], extraListeners);
  }

  private drainBucket(
    bucket: ProviderBucket,
    extraTaskIds: readonly string[] = [],
    extraListeners?: Map<string, Set<StateChangeListener>>,
  ): void {
    const limit = this.getLimit(bucket.providerId);
    const toStart: Array<{
      job: QueuedProviderJob;
      activeEntry: ActiveProviderJob;
    }> = [];
    const cancelledDuringDrain: QueuedProviderJob[] = [];

    while (bucket.active.size < limit && bucket.queue.length > 0) {
      const next = bucket.queue.shift()!;
      if (safeIsCancelled(next.isCancelled)) {
        cancelledDuringDrain.push(next);
        continue;
      }
      const activeEntry = this.activateJob(bucket, next);
      toStart.push({ job: next, activeEntry });
    }

    for (const cancelledJob of cancelledDuringDrain) {
      cancelledJob.reject(new Error("Cancelled"));
    }

    const affectedTaskIds = new Set<string>(extraTaskIds);
    for (const item of toStart) {
      affectedTaskIds.add(item.job.taskId);
    }
    this.notifyBucketTasks(bucket, [...affectedTaskIds], extraListeners);
    this.cleanupBucketIfEmpty(bucket.providerId, bucket);

    for (const item of toStart) {
      this.executeActiveJob(bucket, item.job, item.activeEntry);
    }
  }

  private computeTaskSnapshot(
    bucket: ProviderBucket,
    taskId: string,
  ): TaskConcurrencySnapshot {
    let activeSlots = 0;
    for (const entry of bucket.active) {
      if (entry.taskId === taskId) activeSlots += 1;
    }

    let queuedSlots = 0;
    let queuePosition: number | undefined;
    for (let index = 0; index < bucket.queue.length; index++) {
      if (bucket.queue[index].taskId === taskId) {
        queuedSlots += 1;
        if (queuePosition === undefined) {
          queuePosition = index + 1;
        }
      }
    }

    return {
      providerId: bucket.providerId,
      activeSlots,
      queuedSlots,
      ...(queuePosition !== undefined ? { queuePosition } : {}),
    };
  }

  private notifyBucketTasks(
    bucket: ProviderBucket,
    extraTaskIds: readonly string[] = [],
    extraListeners?: Map<string, Set<StateChangeListener>>,
  ): void {
    const listenersByTask = new Map<string, Set<StateChangeListener>>();
    const allTaskIds = new Set<string>(extraTaskIds);

    for (const entry of bucket.active) {
      allTaskIds.add(entry.taskId);
      if (entry.onStateChange) {
        let set = listenersByTask.get(entry.taskId);
        if (!set) {
          set = new Set<StateChangeListener>();
          listenersByTask.set(entry.taskId, set);
        }
        set.add(entry.onStateChange);
      }
    }

    for (const entry of bucket.queue) {
      allTaskIds.add(entry.taskId);
      if (entry.onStateChange) {
        let set = listenersByTask.get(entry.taskId);
        if (!set) {
          set = new Set<StateChangeListener>();
          listenersByTask.set(entry.taskId, set);
        }
        set.add(entry.onStateChange);
      }
    }

    if (extraListeners) {
      for (const [taskId, listeners] of extraListeners.entries()) {
        allTaskIds.add(taskId);
        let set = listenersByTask.get(taskId);
        if (!set) {
          set = new Set<StateChangeListener>();
          listenersByTask.set(taskId, set);
        }
        for (const listener of listeners) {
          set.add(listener);
        }
      }
    }

    // Prune stale cached snapshots for tasks that are no longer tracked in this bucket.
    for (const cachedTaskId of [...bucket.lastSnapshots.keys()]) {
      if (!allTaskIds.has(cachedTaskId)) {
        bucket.lastSnapshots.delete(cachedTaskId);
      }
    }

    const notifications: Array<{
      listeners: StateChangeListener[];
      snapshot: TaskConcurrencySnapshot;
    }> = [];

    for (const taskId of allTaskIds) {
      const snapshot = this.computeTaskSnapshot(bucket, taskId);
      const previous = bucket.lastSnapshots.get(taskId);
      const isIdle = snapshot.activeSlots === 0 && snapshot.queuedSlots === 0;

      if (isIdle) {
        bucket.lastSnapshots.delete(taskId);
      } else {
        bucket.lastSnapshots.set(taskId, snapshot);
      }

      if (snapshotsEqual(previous, snapshot)) continue;

      const listeners = listenersByTask.get(taskId);
      if (listeners && listeners.size > 0) {
        notifications.push({ listeners: [...listeners], snapshot });
      }
    }

    for (const { listeners, snapshot } of notifications) {
      for (const listener of listeners) {
        safeNotify(listener, snapshot);
      }
    }
  }

  private cleanupBucketIfEmpty(
    providerKey: string,
    bucket: ProviderBucket,
  ): void {
    if (bucket.active.size === 0 && bucket.queue.length === 0) {
      bucket.lastSnapshots.clear();
      if (this.buckets.get(providerKey) === bucket) {
        this.buckets.delete(providerKey);
      }
    }
  }
}

export const providerConcurrencyScheduler = new ProviderConcurrencyScheduler();
