import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";

const mocks = vi.hoisted(() => ({
  persistCheckpoint: vi.fn(),
  generateDetailed: vi.fn(),
  comfyResume: vi.fn(),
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
vi.mock("../../store/task-persistence", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../store/task-persistence")>();
  return {
    ...actual,
    scheduleTaskHistoryPersistence: mocks.scheduleTaskHistoryPersistence,
    persistTaskCheckpointImmediately: mocks.persistCheckpoint,
    persistTaskHistoryImmediately: vi.fn(),
    clearPersistedTaskHistory: vi.fn(),
    loadPersistedTaskHistory: vi.fn(),
    loadDeferredHistoryAssets: vi.fn(),
    selectPersistableTaskHistory: vi.fn(),
  };
});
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
vi.mock("../../infrastructure/comfyui", () => ({
  extractComfyWorkflowId: (id: string) =>
    id.startsWith("comfyui:") ? id.slice("comfyui:".length) : null,
  getCachedComfyCapabilities: () => null,
  getComfyConnectionConfig: async () => ({ baseUrl: "http://127.0.0.1:8188" }),
  getComfyWorkflowPackage: () => undefined,
  getDefaultComfyUiGenerationBridge: () => ({
    resume: mocks.comfyResume,
  }),
}));
vi.mock("./task-assets", () => ({
  ensureTaskAssets: mocks.ensureTaskAssets,
}));

import { useTaskLiveStore } from "../../store/task-live-store";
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
      tabType: "create",
      attachCanvas: true,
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
      tabType: "create",
      attachCanvas: false,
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

  it("resumes ComfyUI checkpoints via ComfyUiGenerationBridge without calling SDK or resubmitting", async () => {
    const task = useTaskStore.getState().createTask({
      documentId: 1,
      documentName: "Doc.psd",
      tabType: "create",
      attachCanvas: true,
      modelId: "comfyui:inpaint-v1",
      prompt: "fix sky",
      feather: 10,
      maskMode: "selection",
    })!;
    const cp: GenerationCheckpoint = {
      engine: "comfyui",
      sdkModelId: "comfyui:inpaint-v1",
      taskId: "comfy-prompt-99",
      params: {
        baseUrl: "http://127.0.0.1:8188",
        clientId: "henjicc_1",
        workflowId: "inpaint-v1",
        outputs: [{ nodeId: "9", role: "edit_result" }],
      },
      providerId: "comfyui",
      credentialFingerprint: "fp-99",
    };
    useTaskStore.getState().checkpointTask(task.taskId, cp);
    useTaskStore.getState().failTask(task.taskId, "interrupted");

    mocks.ensureTaskAssets.mockImplementation(
      async (id: string) => useTaskStore.getState().tasks[id],
    );
    let liveDuringResume: unknown = null;
    mocks.comfyResume.mockImplementationOnce(async (req) => {
      req.onLiveUpdate?.({ phase: "executing", step: 3, maxSteps: 8 });
      liveDuringResume = useTaskLiveStore.getState().byTaskId[task.taskId];
      return {
        promptId: "comfy-prompt-99",
        resultUrls: ["data:image/png;base64,BBBB"],
        outputs: [
          {
            nodeId: "9",
            resultIndex: 0,
            role: "edit_result" as const,
            layerName: "Inpaint",
          },
        ],
      };
    });

    await resumeGenerationTask(task.taskId);

    expect(mocks.generateDetailed).not.toHaveBeenCalled();
    expect(mocks.comfyResume).toHaveBeenCalledWith(
      expect.objectContaining({
        checkpoint: cp,
        config: { baseUrl: "http://127.0.0.1:8188" },
      }),
    );
    expect(liveDuringResume).toEqual({
      phase: "executing",
      step: 3,
      maxSteps: 8,
    });
    const completed = useTaskStore.getState().tasks[task.taskId];
    expect(completed.status).toBe("completed");
    expect(completed.resultUrls).toEqual(["data:image/png;base64,BBBB"]);
    expect(completed.toolResult).toMatchObject({
      kind: "comfyui-outputs",
      workflowId: "inpaint-v1",
      outputs: [{ nodeId: "9", resultIndex: 0, role: "edit_result" }],
    });
    // Live state is automatically cleared upon task completion.
    expect(useTaskLiveStore.getState().byTaskId[task.taskId]).toBeUndefined();
  });
});
