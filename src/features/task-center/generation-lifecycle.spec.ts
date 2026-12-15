import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";

const mocks = vi.hoisted(() => ({
  persistCheckpoint: vi.fn(),
  generateDetailed: vi.fn(),
  ensureTaskAssets: vi.fn(),
  scheduleTaskHistoryPersistence: vi.fn(),
}));

vi.mock("../../photoshop/host", () => ({
  app: {
    activeDocument: { id: 1, name: "Doc.psd", width: 512, height: 512 },
    documents: [{ id: 1, name: "Doc.psd", width: 512, height: 512 }],
  },
  core: {},
}));
vi.mock("../../store/task-persistence", () => ({
  scheduleTaskHistoryPersistence: mocks.scheduleTaskHistoryPersistence,
  persistTaskCheckpointImmediately: mocks.persistCheckpoint,
  persistTaskHistoryImmediately: vi.fn(),
  clearPersistedTaskHistory: vi.fn(),
  loadPersistedTaskHistory: vi.fn(),
  loadDeferredHistoryAssets: vi.fn(),
  selectPersistableTaskHistory: vi.fn(),
}));
vi.mock("../../infrastructure/storage", () => ({
  getTaskHistoryPersistenceEnabled: () => true,
  getTaskHistoryRetentionHours: () => 24,
  getTaskHistoryCacheLimitMb: () => 512,
}));
vi.mock("../../infrastructure/ai-sdk/generation-client", () => ({
  getDefaultSdkGenerationBridge: () => ({
    generateDetailed: mocks.generateDetailed,
  }),
}));
vi.mock("./task-assets", () => ({
  ensureTaskAssets: mocks.ensureTaskAssets,
}));

import { useTaskStore } from "../../store/task-store";
import {
  resumeGenerationTask,
  taskGenerationCallbacks,
} from "./generation-lifecycle";

describe("generation lifecycle checkpoint & terminal-state protection (3.1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useTaskStore.setState({ tasks: {}, sessions: {}, activeDocumentId: 1 });
  });

  it("commits checkpoint through fast path and keeps accepted task usable if disk write fails", async () => {
    const task = useTaskStore.getState().createTask({
      documentId: 1,
      documentName: "Doc.psd",
      tabType: "edit",
      modelId: "kie-z-image-turbo",
      prompt: "sunset",
      feather: 0,
      maskMode: "selection",
    })!;
    mocks.persistCheckpoint.mockRejectedValueOnce(new Error("disk full"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const cp: GenerationCheckpoint = {
      sdkModelId: "kie-z-image",
      taskId: "remote-1",
      params: {},
      providerId: "kie",
    };
    await expect(
      taskGenerationCallbacks(task.taskId).onPending(cp),
    ).resolves.toBeUndefined();

    expect(mocks.persistCheckpoint).toHaveBeenCalledOnce();
    expect(useTaskStore.getState().tasks[task.taskId].checkpoint).toEqual(cp);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("deduplicates concurrent resumes and prevents late completion from overwriting cancelled state", async () => {
    const task = useTaskStore.getState().createTask({
      documentId: 1,
      documentName: "Doc.psd",
      tabType: "generate",
      modelId: "kie-z-image-turbo",
      prompt: "city",
      feather: 0,
      maskMode: "selection",
    })!;
    const cp: GenerationCheckpoint = {
      sdkModelId: "kie-z-image",
      taskId: "remote-2",
      params: {},
      providerId: "kie",
    };
    useTaskStore.getState().checkpointTask(task.taskId, cp);
    useTaskStore.getState().failTask(task.taskId, "interrupted");

    mocks.ensureTaskAssets.mockImplementation(
      async (id: string) => useTaskStore.getState().tasks[id],
    );
    let resolvePoll: ((value: unknown) => void) | undefined;
    mocks.generateDetailed.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePoll = resolve;
        }),
    );

    const first = resumeGenerationTask(task.taskId);
    const second = resumeGenerationTask(task.taskId);
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.generateDetailed).toHaveBeenCalledTimes(1);

    // Cancel task before the slow poll settles.
    useTaskStore.getState().cancelTask(task.taskId);
    resolvePoll?.({
      status: "completed",
      url: "https://result.example/late.png",
      urls: ["https://result.example/late.png"],
    });
    await Promise.all([first, second]);

    const finalTask = useTaskStore.getState().tasks[task.taskId];
    expect(finalTask.status).toBe("cancelled");
    expect(finalTask.resultUrls).toEqual([]);
  });
});
