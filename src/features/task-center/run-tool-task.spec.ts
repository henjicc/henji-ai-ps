import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const hostMocks = vi.hoisted(() => {
  const docA = { id: 1, name: "SourceA.psd", width: 100, height: 100 };
  const docB = { id: 2, name: "SourceB.psd", width: 100, height: 100 };
  return {
    docA,
    docB,
    app: {
      activeDocument: docA as typeof docA | typeof docB,
      documents: [docA, docB],
    },
  };
});

vi.mock("../../photoshop/host", () => ({
  app: hostMocks.app,
  core: {},
}));
vi.mock("../../store/task-persistence", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../store/task-persistence")>();
  return {
    ...actual,
    scheduleTaskHistoryPersistence: vi.fn(),
    persistTaskCheckpointImmediately: vi.fn(),
    persistTaskHistoryImmediately: vi.fn(),
    clearPersistedTaskHistory: vi.fn(),
    loadPersistedTaskHistory: vi.fn(),
    selectPersistableTaskHistory: vi.fn(),
  };
});
vi.mock("../../infrastructure/storage", () => ({
  getTaskHistoryPersistenceEnabled: () => false,
  getTaskHistoryRetentionHours: () => 24,
}));
vi.mock("../../infrastructure/ai-sdk/generation-client", () => ({
  getDefaultSdkGenerationBridge: vi.fn(),
}));
vi.mock("../../i18n", () => ({ t: (key: string) => key }));
import { useTaskStore } from "../../store/task-store";
import { useTaskLiveStore } from "../../store/task-live-store";
import { ProviderConcurrencyScheduler } from "../../core/scheduler/provider-concurrency";
import { runToolTask, markToolResultPlaced } from "./run-tool-task";

beforeEach(() => {
  vi.useFakeTimers();
  hostMocks.app.activeDocument = hostMocks.docA;
  useTaskStore.setState({ tasks: {}, sessions: {} });
  useTaskLiveStore.setState({ byTaskId: {} });
});
afterEach(() => vi.useRealTimers());

describe("tool result ownership", () => {
  it("retains a paid result as pending until import actually succeeds", async () => {
    const output = await runToolTask({
      kind: "upscale",
      modelId: "upscale",
      prompt: "upscale",
      isCancelled: () => false,
      generate: async () => ({ url: "https://image.test/result.png" }),
      result: (value) => ({
        urls: [value.url],
        metadata: {
          kind: "upscale",
          name: "upscale",
          source: { documentId: 1, name: "Source", width: 100, height: 100 },
          destination: "new-document",
        },
      }),
    });
    expect(
      useTaskStore.getState().tasks[output.taskId].hasPendingPlacement,
    ).toBe(true);
    expect(useTaskStore.getState().tasks[output.taskId].toolResult?.kind).toBe(
      "upscale",
    );
    markToolResultPlaced(output.taskId);
    expect(
      useTaskStore.getState().tasks[output.taskId].hasPendingPlacement,
    ).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("does not mark a failed generation as a usable result", async () => {
    await expect(
      runToolTask({
        kind: "upscale",
        modelId: "upscale",
        prompt: "upscale",
        isCancelled: () => false,
        generate: async () => {
          throw new Error("provider failed");
        },
        result: () => {
          throw new Error("must not run");
        },
      }),
    ).rejects.toThrow("provider failed");
    const task = Object.values(useTaskStore.getState().tasks)[0];
    expect(task.status).toBe("failed");
    expect(task.resultUrls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("pins initial document snapshot in ToolTaskContext and rejects mismatched captured sources", async () => {
    let seenTarget: unknown;
    await runToolTask({
      kind: "upscale",
      modelId: "upscale",
      prompt: "upscale",
      isCancelled: () => false,
      generate: async (ctx) => {
        hostMocks.app.activeDocument = hostMocks.docB;
        seenTarget = ctx.targetDocument;
        return { url: "https://image.test/result.png" };
      },
      result: (value) => ({
        urls: [value.url],
        metadata: {
          kind: "upscale",
          name: "upscale",
          source: { documentId: 1, name: "SourceA.psd", width: 100, height: 100 },
          destination: "new-document",
        },
      }),
    });
    expect(seenTarget).toEqual({ documentId: 1, width: 100, height: 100 });

    hostMocks.app.activeDocument = hostMocks.docA;
    await expect(
      runToolTask({
        kind: "upscale",
        modelId: "upscale",
        prompt: "upscale",
        isCancelled: () => false,
        generate: async (ctx) => {
          ctx.onCaptured({
            kind: "upscale",
            name: "upscale",
            source: { documentId: 2, name: "SourceB.psd", width: 100, height: 100 },
            destination: "new-document",
          });
          return { url: "https://image.test/wrong.png" };
        },
        result: (value) => ({
          urls: [value.url],
          metadata: {
            kind: "upscale",
            name: "upscale",
            source: { documentId: 2, name: "SourceB.psd", width: 100, height: 100 },
            destination: "new-document",
          },
        }),
      }),
    ).rejects.toThrow(/does not match task document/i);
  });

  it("schedules tool tasks via providerConcurrencyScheduler, exposes live queued/active state, and triggers onReadyToDetach", async () => {
    const scheduler = new ProviderConcurrencyScheduler();
    scheduler.setProviderLimit("fal", 1);

    let releaseFirst!: () => void;
    const firstReady = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const detachedIds: string[] = [];

    const firstTask = runToolTask({
      kind: "upscale",
      modelId: "fal-ai-topaz-image-upscale",
      providerId: "fal",
      prompt: "Topaz 1",
      concurrencyScheduler: scheduler,
      onReadyToDetach: (id) => detachedIds.push(id),
      generate: async (ctx) => {
        ctx.onCaptured({
          kind: "upscale",
          name: "Topaz 1",
          source: { documentId: 1, name: "SourceA.psd", width: 100, height: 100 },
          destination: "new-document",
        });
        await firstReady;
        return { url: "https://image.test/up-1.png" };
      },
      result: (value) => ({
        urls: [value.url],
        metadata: {
          kind: "upscale",
          name: "Topaz 1",
          source: { documentId: 1, name: "SourceA.psd", width: 100, height: 100 },
          destination: "new-document",
        },
      }),
    });

    const secondTask = runToolTask({
      kind: "upscale",
      modelId: "fal-ai-topaz-image-upscale",
      providerId: "fal",
      prompt: "Topaz 2",
      concurrencyScheduler: scheduler,
      onReadyToDetach: (id) => detachedIds.push(id),
      generate: async () => ({ url: "https://image.test/up-2.png" }),
      result: (value) => ({
        urls: [value.url],
        metadata: {
          kind: "upscale",
          name: "Topaz 2",
          source: { documentId: 1, name: "SourceA.psd", width: 100, height: 100 },
          destination: "new-document",
        },
      }),
    });

    await Promise.resolve();
    await Promise.resolve();

    const taskIds = Object.keys(useTaskStore.getState().tasks);
    expect(taskIds).toHaveLength(2);
    expect(detachedIds).toHaveLength(2);
    expect(new Set(detachedIds)).toEqual(new Set(taskIds));
    expect(useTaskLiveStore.getState().byTaskId[taskIds[0]]).toMatchObject({
      providerId: "fal",
      activeSlots: 1,
      queuedSlots: 0,
      phase: "executing",
    });
    expect(useTaskLiveStore.getState().byTaskId[taskIds[1]]).toMatchObject({
      providerId: "fal",
      activeSlots: 0,
      queuedSlots: 1,
      queuePosition: 1,
      phase: "queued",
    });

    releaseFirst();
    const [out1, out2] = await Promise.all([firstTask, secondTask]);
    expect(out1.url).toBe("https://image.test/up-1.png");
    expect(out2.url).toBe("https://image.test/up-2.png");
    expect(vi.getTimerCount()).toBe(0);
  });
});
