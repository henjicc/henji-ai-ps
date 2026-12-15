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
vi.mock("../../store/task-persistence", () => ({
  scheduleTaskHistoryPersistence: vi.fn(),
  persistTaskCheckpointImmediately: vi.fn(),
  persistTaskHistoryImmediately: vi.fn(),
  clearPersistedTaskHistory: vi.fn(),
  loadPersistedTaskHistory: vi.fn(),
  selectPersistableTaskHistory: vi.fn(),
}));
vi.mock("../../infrastructure/storage", () => ({
  getTaskHistoryPersistenceEnabled: () => false,
  getTaskHistoryRetentionHours: () => 24,
}));
vi.mock("../../infrastructure/ai-sdk/generation-client", () => ({
  getDefaultSdkGenerationBridge: vi.fn(),
}));
vi.mock("../../i18n", () => ({ t: (key: string) => key }));
import { useTaskStore } from "../../store/task-store";
import { runToolTask, markToolResultPlaced } from "./run-tool-task";

beforeEach(() => {
  vi.useFakeTimers();
  hostMocks.app.activeDocument = hostMocks.docA;
  useTaskStore.setState({ tasks: {}, sessions: {} });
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
});
