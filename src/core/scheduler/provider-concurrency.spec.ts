import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AsyncMutex,
  COMFYUI_PROVIDER_CONCURRENCY,
  DEFAULT_CLOUD_PROVIDER_CONCURRENCY,
  ProviderConcurrencyScheduler,
  normalizeProviderConcurrencyKey,
  type TaskConcurrencySnapshot,
} from "./provider-concurrency";

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("normalizeProviderConcurrencyKey", () => {
  it("normalizes casing, trims whitespace, maps fal-ai to fal, and falls back to unknown", () => {
    expect(normalizeProviderConcurrencyKey("fal-ai")).toBe("fal");
    expect(normalizeProviderConcurrencyKey("  FAL-AI  ")).toBe("fal");
    expect(normalizeProviderConcurrencyKey(" ComfyUI ")).toBe("comfyui");
    expect(normalizeProviderConcurrencyKey("")).toBe("unknown");
    expect(normalizeProviderConcurrencyKey("   ")).toBe("unknown");
    expect(normalizeProviderConcurrencyKey(undefined)).toBe("unknown");
  });
});

describe("ProviderConcurrencyScheduler", () => {
  const scheduler = new ProviderConcurrencyScheduler();

  afterEach(() => {
    scheduler.resetForTests();
  });

  it("enforces default 4-slot cloud limit, queues 5th/6th in strict FIFO, and wakes next on resolve or reject", async () => {
    expect(DEFAULT_CLOUD_PROVIDER_CONCURRENCY).toBe(4);

    const gates = Array.from({ length: 6 }, () => createDeferred<string>());
    const started: number[] = [];
    const snapshots: TaskConcurrencySnapshot[] = [];

    const promises = gates.map((gate, index) =>
      scheduler.schedule({
        providerId: index % 2 === 0 ? "fal-ai" : "fal",
        taskId: "batch-6",
        slotIndex: index,
        onStateChange: (snapshot) => snapshots.push(snapshot),
        run: () => {
          started.push(index);
          return gate.promise;
        },
      }),
    );

    expect(started).toEqual([0, 1, 2, 3]);
    expect(scheduler.getProviderStats("fal")).toEqual({
      active: 4,
      queued: 2,
      limit: 4,
    });
    expect(scheduler.getTaskSnapshot("batch-6")).toEqual({
      providerId: "fal",
      activeSlots: 4,
      queuedSlots: 2,
      queuePosition: 1,
    });

    // Releasing slot 0 via resolve immediately wakes slot 4 (FIFO).
    gates[0].resolve("r0");
    await expect(promises[0]).resolves.toBe("r0");
    expect(started).toEqual([0, 1, 2, 3, 4]);
    expect(scheduler.getTaskSnapshot("batch-6")).toEqual({
      providerId: "fal",
      activeSlots: 4,
      queuedSlots: 1,
      queuePosition: 1,
    });

    // Releasing slot 1 via reject also immediately frees the slot and wakes slot 5.
    gates[1].reject(new Error("upstream 500"));
    await expect(promises[1]).rejects.toThrow("upstream 500");
    expect(started).toEqual([0, 1, 2, 3, 4, 5]);
    expect(scheduler.getTaskSnapshot("batch-6")).toEqual({
      providerId: "fal",
      activeSlots: 4,
      queuedSlots: 0,
    });

    gates[2].resolve("r2");
    gates[3].resolve("r3");
    gates[4].resolve("r4");
    gates[5].resolve("r5");
    await expect(
      Promise.all([promises[2], promises[3], promises[4], promises[5]]),
    ).resolves.toEqual(["r2", "r3", "r4", "r5"]);

    expect(scheduler.getProviderStats("fal")).toEqual({
      active: 0,
      queued: 0,
      limit: 4,
    });
    expect(scheduler.getTaskSnapshot("batch-6")).toBeNull();
    expect(snapshots[snapshots.length - 1]).toEqual({
      providerId: "fal",
      activeSlots: 0,
      queuedSlots: 0,
    });
  });

  it("serializes local ComfyUI strictly to 1 active job while keeping other providers independent", async () => {
    expect(COMFYUI_PROVIDER_CONCURRENCY).toBe(1);

    const comfy1 = createDeferred<string>();
    const comfy2 = createDeferred<string>();
    const kie1 = createDeferred<string>();
    const started: string[] = [];

    const pComfy1 = scheduler.schedule({
      providerId: "ComfyUI",
      taskId: "comfy-a",
      run: () => {
        started.push("comfy-a");
        return comfy1.promise;
      },
    });
    const pComfy2 = scheduler.schedule({
      providerId: "comfyui",
      taskId: "comfy-b",
      run: () => {
        started.push("comfy-b");
        return comfy2.promise;
      },
    });
    const pKie1 = scheduler.schedule({
      providerId: "kie",
      taskId: "kie-a",
      run: () => {
        started.push("kie-a");
        return kie1.promise;
      },
    });

    expect(started).toEqual(["comfy-a", "kie-a"]);
    expect(scheduler.getProviderStats("comfyui")).toEqual({
      active: 1,
      queued: 1,
      limit: 1,
    });
    expect(scheduler.getTaskSnapshot("comfy-b")).toEqual({
      providerId: "comfyui",
      activeSlots: 0,
      queuedSlots: 1,
      queuePosition: 1,
    });

    kie1.resolve("kie-ok");
    await expect(pKie1).resolves.toBe("kie-ok");
    expect(started).toEqual(["comfy-a", "kie-a"]);

    comfy1.resolve("comfy-1");
    await expect(pComfy1).resolves.toBe("comfy-1");
    expect(started).toEqual(["comfy-a", "kie-a", "comfy-b"]);

    comfy2.resolve("comfy-2");
    await expect(pComfy2).resolves.toBe("comfy-2");
  });

  it("evicts queued jobs on cancelTask with zero execution and recalculates remaining queuePosition", async () => {
    const activeGate = createDeferred<string>();
    const runB1 = vi.fn(async () => "b1");
    const runB2 = vi.fn(async () => "b2");
    const gateC = createDeferred<string>();
    const cSnapshots: TaskConcurrencySnapshot[] = [];

    const pA = scheduler.schedule({
      providerId: "comfyui",
      taskId: "task-a",
      run: () => activeGate.promise,
    });
    const pB1 = scheduler.schedule({
      providerId: "comfyui",
      taskId: "task-b",
      slotIndex: 0,
      run: runB1,
    });
    const pB2 = scheduler.schedule({
      providerId: "comfyui",
      taskId: "task-b",
      slotIndex: 1,
      run: runB2,
    });
    const pC = scheduler.schedule({
      providerId: "comfyui",
      taskId: "task-c",
      onStateChange: (snapshot) => cSnapshots.push(snapshot),
      run: () => gateC.promise,
    });

    expect(scheduler.getTaskSnapshot("task-c")).toEqual({
      providerId: "comfyui",
      activeSlots: 0,
      queuedSlots: 1,
      queuePosition: 3,
    });

    const evicted = scheduler.cancelTask("task-b");
    expect(evicted).toBe(2);
    await expect(pB1).rejects.toThrow("Cancelled");
    await expect(pB2).rejects.toThrow("Cancelled");
    expect(runB1).not.toHaveBeenCalled();
    expect(runB2).not.toHaveBeenCalled();

    // Task C immediately moves from queue position 3 to 1.
    expect(scheduler.getTaskSnapshot("task-c")).toEqual({
      providerId: "comfyui",
      activeSlots: 0,
      queuedSlots: 1,
      queuePosition: 1,
    });
    expect(cSnapshots.map((s) => s.queuePosition)).toEqual([3, 1]);

    activeGate.resolve("a-done");
    await expect(pA).resolves.toBe("a-done");
    expect(scheduler.getTaskSnapshot("task-c")).toEqual({
      providerId: "comfyui",
      activeSlots: 1,
      queuedSlots: 0,
    });

    gateC.resolve("c-done");
    await expect(pC).resolves.toBe("c-done");
  });

  it("rejects pre-cancelled jobs immediately and skips jobs cancelled while waiting", async () => {
    const runPreCancelled = vi.fn(async () => "never");
    await expect(
      scheduler.schedule({
        providerId: "fal",
        taskId: "pre-cancelled",
        isCancelled: () => true,
        run: runPreCancelled,
      }),
    ).rejects.toThrow("Cancelled");
    expect(runPreCancelled).not.toHaveBeenCalled();
    expect(scheduler.getProviderStats("fal")).toEqual({
      active: 0,
      queued: 0,
      limit: 4,
    });

    const gate1 = createDeferred<string>();
    const gate3 = createDeferred<string>();
    let cancelJob2 = false;
    const runJob2 = vi.fn(async () => "never-2");

    const p1 = scheduler.schedule({
      providerId: "comfyui",
      taskId: "t1",
      run: () => gate1.promise,
    });
    const p2 = scheduler.schedule({
      providerId: "comfyui",
      taskId: "t2",
      isCancelled: () => cancelJob2,
      run: runJob2,
    });
    const p3 = scheduler.schedule({
      providerId: "comfyui",
      taskId: "t3",
      run: () => gate3.promise,
    });

    cancelJob2 = true;
    gate1.resolve("ok-1");
    await expect(p1).resolves.toBe("ok-1");
    await expect(p2).rejects.toThrow("Cancelled");
    expect(runJob2).not.toHaveBeenCalled();
    expect(scheduler.getTaskSnapshot("t3")).toEqual({
      providerId: "comfyui",
      activeSlots: 1,
      queuedSlots: 0,
    });

    gate3.resolve("ok-3");
    await expect(p3).resolves.toBe("ok-3");
  });

  it("wakes queued jobs immediately when setProviderLimit increases capacity", async () => {
    scheduler.setProviderLimit("fal-ai", 1);
    const g1 = createDeferred<string>();
    const g2 = createDeferred<string>();
    const started: number[] = [];

    const p1 = scheduler.schedule({
      providerId: "fal",
      taskId: "t1",
      run: () => {
        started.push(1);
        return g1.promise;
      },
    });
    const p2 = scheduler.schedule({
      providerId: "fal",
      taskId: "t2",
      run: () => {
        started.push(2);
        return g2.promise;
      },
    });

    expect(started).toEqual([1]);
    scheduler.setProviderLimit("fal", 2);
    expect(started).toEqual([1, 2]);

    g1.resolve("1");
    g2.resolve("2");
    await expect(Promise.all([p1, p2])).resolves.toEqual(["1", "2"]);
  });
});

describe("AsyncMutex", () => {
  it("runs critical sections strictly one at a time in FIFO order even after failures", async () => {
    const mutex = new AsyncMutex();
    const events: string[] = [];
    const gate1 = createDeferred<void>();
    const gate2 = createDeferred<void>();

    const p1 = mutex.runExclusive(async () => {
      events.push("start-1");
      await gate1.promise;
      events.push("end-1");
      return "v1";
    });
    const p2 = mutex.runExclusive(async () => {
      events.push("start-2");
      await gate2.promise;
      events.push("fail-2");
      throw new Error("boom-2");
    });
    const p3 = mutex.runExclusive(() => {
      events.push("sync-throw-3");
      throw new Error("sync-boom-3");
    });
    const p4 = mutex.runExclusive(async () => {
      events.push("start-4");
      return "v4";
    });

    await Promise.resolve();
    expect(events).toEqual(["start-1"]);

    gate1.resolve();
    await expect(p1).resolves.toBe("v1");
    await Promise.resolve();
    expect(events).toEqual(["start-1", "end-1", "start-2"]);

    gate2.resolve();
    await expect(p2).rejects.toThrow("boom-2");
    await expect(p3).rejects.toThrow("sync-boom-3");
    await expect(p4).resolves.toBe("v4");
    expect(events).toEqual([
      "start-1",
      "end-1",
      "start-2",
      "fail-2",
      "sync-throw-3",
      "start-4",
    ]);
  });
});
