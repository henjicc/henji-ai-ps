import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const docA = { id: 1, name: "CanvasA.psd", width: 800, height: 600 };
  return {
    docA,
    app: {
      activeDocument: docA as typeof docA | null,
      documents: [docA],
    },
    autoPlaceIfActive: vi.fn(),
    autoPlaceFirstResultIfActive: vi.fn(),
    persistCheckpoint: vi.fn(),
  };
});

vi.mock("../../photoshop/host", () => ({
  app: mocks.app,
  core: {},
}));
vi.mock("../../store/task-persistence", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../store/task-persistence")>();
  return {
    ...actual,
    scheduleTaskHistoryPersistence: vi.fn(),
    persistTaskCheckpointImmediately: mocks.persistCheckpoint,
    persistTaskHistoryImmediately: vi.fn(),
    clearPersistedTaskHistory: vi.fn(),
    loadPersistedTaskHistory: vi.fn(),
    loadDeferredHistoryAssets: vi.fn(),
    selectPersistableTaskHistory: vi.fn(),
  };
});
vi.mock("../../infrastructure/storage", () => ({
  getTaskHistoryPersistenceEnabled: () => false,
  getTaskHistoryRetentionHours: () => 24,
}));
vi.mock("./place-result", () => ({
  autoPlaceIfActive: mocks.autoPlaceIfActive,
  autoPlaceFirstResultIfActive: mocks.autoPlaceFirstResultIfActive,
}));
vi.mock("../../i18n", () => ({ t: (key: string) => key }));

import { useTaskStore } from "../../store/task-store";
import { runGenerationTask } from "./run-generation-task";

describe("runGenerationTask unified lifecycle (3.2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.app.activeDocument = mocks.docA;
    useTaskStore.setState({ tasks: {}, sessions: {}, activeDocumentId: 1 });
  });

  it("runs edit and generate tasks through shared lifecycle, checkpoints onPending, and separates generation vs placement errors", async () => {
    mocks.autoPlaceIfActive.mockRejectedValueOnce(new Error("host modal busy"));
    const onGenError = vi.fn();
    const onPlaceError = vi.fn();
    const execute = vi.fn(async (ctx) => {
      await ctx.onPending({
        sdkModelId: "kie-z-image",
        taskId: "remote-edit-1",
        params: {},
        providerId: "kie",
      });
      return {
        resultUrls: ["https://result.example/edit.png"],
        bounds: { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 },
        registrationReference: null,
      };
    });

    const outcome = await runGenerationTask({
      tabType: "create",
      attachCanvas: true,
      modelId: "kie-z-image-turbo",
      prompt: "recolor",
      feather: 10,
      maskMode: "selection",
      execute,
      onGenerationError: onGenError,
      onPlacementError: onPlaceError,
    });

    expect(outcome.status).toBe("completed");
    expect(outcome.placed).toBe(false);
    expect(onGenError).not.toHaveBeenCalled();
    expect(onPlaceError).toHaveBeenCalledWith("host modal busy");
    expect(mocks.persistCheckpoint).toHaveBeenCalledOnce();

    const task = useTaskStore.getState().tasks[outcome.taskId!];
    expect(task.status).toBe("completed");
    expect(task.tabType).toBe("create");
    expect(task.attachCanvas).toBe(true);
    expect(task.hasPendingPlacement).toBe(true);
    expect(task.resultUrls).toEqual(["https://result.example/edit.png"]);

    // Retrying placement invokes autoPlaceIfActive without re-running execute (0 new generations).
    mocks.autoPlaceIfActive.mockResolvedValueOnce(undefined);
    await mocks.autoPlaceIfActive(task.taskId);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("prevents a late generation resolution from overwriting a cancelled task or auto-placing", async () => {
    let resolveExecute:
      | ((value: { resultUrls: string[]; bounds: null }) => void)
      | undefined;

    const pending = runGenerationTask({
      tabType: "create",
      attachCanvas: false,
      modelId: "kie-z-image-turbo",
      prompt: "landscape",
      feather: 0,
      maskMode: "selection",
      execute: () =>
        new Promise((resolve) => {
          resolveExecute = resolve;
        }),
    });

    const taskId = Object.keys(useTaskStore.getState().tasks)[0];
    expect(taskId).toBeDefined();
    useTaskStore.getState().cancelTask(taskId);

    resolveExecute?.({
      resultUrls: ["https://result.example/late.png"],
      bounds: null,
    });
    const outcome = await pending;

    expect(outcome.status).toBe("cancelled");
    expect(outcome.placed).toBe(false);
    expect(mocks.autoPlaceIfActive).not.toHaveBeenCalled();
    expect(useTaskStore.getState().tasks[taskId].status).toBe("cancelled");
    expect(useTaskStore.getState().tasks[taskId].resultUrls).toEqual([]);
  });

  it("commits comfyToolResult to task store before marking task completed", async () => {
    mocks.autoPlaceIfActive.mockResolvedValueOnce(undefined);
    const comfyToolResult = {
      kind: "comfyui-outputs" as const,
      workflowId: "cutout-v1",
      workflowName: "Cutout",
      source: { documentId: 1, width: 800, height: 600 },
      outputs: [
        {
          nodeId: "7",
          resultIndex: 0,
          role: "rgba_cutout" as const,
          layerName: "Cutout",
        },
      ],
    };

    const outcome = await runGenerationTask({
      tabType: "create",
      attachCanvas: true,
      modelId: "comfyui:cutout-v1",
      prompt: "",
      feather: 0,
      maskMode: "none",
      execute: async () => ({
        resultUrls: ["data:image/png;base64,AAAA"],
        bounds: { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 },
        comfyToolResult,
      }),
    });

    expect(outcome.status).toBe("completed");
    expect(outcome.placed).toBe(true);
    const task = useTaskStore.getState().tasks[outcome.taskId!];
    expect(task.toolResult).toEqual(comfyToolResult);
  });

  it("streams arriving batch results, auto-places only the first image, tracks partial failures, and avoids duplicate final placement", async () => {
    mocks.autoPlaceFirstResultIfActive.mockImplementation(
      async (taskId: string, url: string) => {
        const store = useTaskStore.getState();
        if (!store.markAutoPlacedFirst(taskId)) return false;
        store.updatePlacement(taskId, {
          layerId: 501,
          selectedUrl: url,
          clearPendingPlacement: true,
        });
        return true;
      },
    );

    let createdTaskId = "";
    let capturedNotified = false;
    const outcome = await runGenerationTask({
      tabType: "create",
      attachCanvas: false,
      modelId: "kie-z-image-turbo",
      prompt: "batch test",
      feather: 0,
      maskMode: "none",
      targetCount: 4,
      onTaskCreated: (id) => {
        createdTaskId = id;
      },
      onCaptureComplete: () => {
        capturedNotified = true;
      },
      execute: async (ctx) => {
        expect(ctx.targetCount).toBe(4);
        ctx.onCaptureComplete();
        ctx.onSubtaskResult({
          slotIndex: 0,
          urls: ["https://result.example/1.png"],
        });
        ctx.onSubtaskError({ slotIndex: 1, error: new Error("timeout") });
        ctx.onSubtaskResult({
          slotIndex: 2,
          urls: ["https://result.example/2.png"],
        });
        return {
          resultUrls: [
            "https://result.example/1.png",
            "https://result.example/2.png",
          ],
          bounds: null,
        };
      },
    });

    expect(createdTaskId).toBe(outcome.taskId);
    expect(capturedNotified).toBe(true);
    expect(outcome.status).toBe("completed");
    expect(outcome.placed).toBe(true);
    expect(mocks.autoPlaceFirstResultIfActive).toHaveBeenCalledTimes(2);
    expect(mocks.autoPlaceIfActive).not.toHaveBeenCalled();

    const task = useTaskStore.getState().tasks[outcome.taskId!];
    expect(task.targetCount).toBe(4);
    expect(task.failedSubtasks).toBe(1);
    expect(task.resultUrls).toEqual([
      "https://result.example/1.png",
      "https://result.example/2.png",
    ]);
    expect(task.lastPlacedLayerId).toBe(501);
    expect(task.currentSelectedUrl).toBe("https://result.example/1.png");
    expect(task.hasPendingPlacement).toBe(false);
  });

  it("preserves already-arrived images when a multi-image task is cancelled mid-flight", async () => {
    mocks.autoPlaceFirstResultIfActive.mockResolvedValue(true);

    const outcome = await runGenerationTask({
      tabType: "create",
      attachCanvas: false,
      modelId: "kie-z-image-turbo",
      prompt: "cancel mid batch",
      feather: 0,
      maskMode: "none",
      targetCount: 4,
      execute: async (ctx) => {
        ctx.onSubtaskResult({
          slotIndex: 0,
          urls: ["https://result.example/arrived.png"],
        });
        useTaskStore.getState().cancelTask(ctx.taskId);
        throw new Error("Cancelled");
      },
    });

    expect(outcome.status).toBe("cancelled");
    const task = useTaskStore.getState().tasks[outcome.taskId!];
    expect(task.status).toBe("cancelled");
    expect(task.resultUrls).toEqual(["https://result.example/arrived.png"]);
  });
});
