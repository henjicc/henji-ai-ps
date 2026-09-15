import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../photoshop/host", () => ({
  app: {
    activeDocument: { id: 1, name: "Source.psd", width: 100, height: 100 },
    documents: [{ id: 1, name: "Source.psd", width: 100, height: 100 }],
  },
  core: {},
}));
vi.mock("../../store/task-persistence", () => ({
  scheduleTaskHistoryPersistence: vi.fn(),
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
});
