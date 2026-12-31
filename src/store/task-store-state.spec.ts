import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task } from "./task-store";

const persistence = vi.hoisted(() => ({
  enabled: false,
  clear: vi.fn(() => Promise.resolve()),
  schedule: vi.fn(),
}));

vi.mock("../photoshop/host", () => ({
  app: { documents: [], activeDocument: null },
  core: { executeAsModal: vi.fn() },
}));

vi.mock("./task-persistence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./task-persistence")>();
  return {
    ...actual,
    clearPersistedTaskHistory: persistence.clear,
    loadPersistedTaskHistory: vi.fn(() => Promise.resolve({})),
    scheduleTaskHistoryPersistence: persistence.schedule,
    selectPersistableTaskHistory: vi.fn((tasks: Record<string, Task>) => tasks),
  };
});

vi.mock("../infrastructure/storage", () => ({
  getTaskHistoryPersistenceEnabled: () => persistence.enabled,
  getTaskHistoryRetentionHours: () => 24,
}));

import { NO_DOCUMENT_ID } from "../core/types/artboard";
import { app } from "../photoshop/host";
import {
  bindTasksToOpenDocuments,
  isTaskCancellationRequested,
  releaseTaskCancellationRequest,
  TASK_STATUS_CANCELLED,
  TASK_STATUS_COMPLETED,
  useTaskStore,
} from "./task-store";
import { providerConcurrencyScheduler } from "../core/scheduler/provider-concurrency";

function makeTask(taskId: string, patch: Partial<Task> = {}): Task {
  return {
    taskId,
    documentId: 1,
    documentName: "Before.psd",
    tabType: "create",
    attachCanvas: true,
    modelId: "model",
    prompt: "prompt",
    status: "running",
    progress: 25,
    estimatedSeconds: 60,
    createdAt: 1,
    completedAt: null,
    errorMessage: "",
    resultUrls: [],
    selectionBounds: null,
    feather: 0,
    maskMode: "selection",
    lastPlacedLayerId: null,
    currentSelectedUrl: null,
    hasPendingPlacement: false,
    isOpen: true,
    eraseStencilLayerId: null,
    registrationReference: null,
    registrationQuality: "precise",
    registrationStatus: null,
    registrationResult: null,
    lastPlacementSettingsKey: null,
    ...patch,
  };
}

function setOnlyTask(task: Task): void {
  useTaskStore.setState({
    tasks: { [task.taskId]: task },
    sessions: {},
    activeDocumentId: task.documentId,
  });
}

describe("task state transitions", () => {
  beforeEach(() => {
    persistence.enabled = false;
    persistence.clear.mockReset().mockResolvedValue(undefined);
    persistence.schedule.mockReset();
    providerConcurrencyScheduler.resetForTests();
    releaseTaskCancellationRequest("task");
    useTaskStore.setState({ tasks: {}, sessions: {}, activeDocumentId: null });
  });

  it("defaults task maskMode to auto and records partial-selection snapshots", () => {
    const created = useTaskStore.getState().createTask({
      documentId: 1,
      documentName: "Doc.psd",
      tabType: "create",
      attachCanvas: true,
      modelId: "model",
      prompt: "prompt",
      feather: 25,
    });
    expect(created).not.toBeNull();
    expect(created!.maskMode).toBe("auto");

    useTaskStore.getState().setSelectionSnapshot(created!.taskId, {
      hadUserSelection: true,
      isPartialSelection: true,
      originalSelectionBounds: {
        left: 100,
        top: 100,
        right: 400,
        bottom: 400,
        width: 300,
        height: 300,
      },
      selectionMask: null,
    });
    const updated = useTaskStore.getState().tasks[created!.taskId];
    expect(updated.hadUserSelection).toBe(true);
    expect(updated.isPartialSelection).toBe(true);
  });

  it("keeps cancellation observable after the task row is cleared", () => {
    setOnlyTask(makeTask("task"));

    useTaskStore.getState().cancelTask("task");
    expect(useTaskStore.getState().tasks.task.status).toBe(
      TASK_STATUS_CANCELLED,
    );
    expect(isTaskCancellationRequested("task")).toBe(true);

    useTaskStore.getState().clearTask("task");
    expect(useTaskStore.getState().tasks.task).toBeUndefined();
    expect(isTaskCancellationRequested("task")).toBe(true);

    releaseTaskCancellationRequest("task");
    expect(isTaskCancellationRequested("task")).toBe(false);
  });

  it("does not overwrite a cancelled task when a late request settles", () => {
    setOnlyTask(makeTask("task"));

    useTaskStore.getState().cancelTask("task");
    useTaskStore.getState().completeTask("task", ["result"], null);
    useTaskStore.getState().failTask("task", "late failure");

    expect(useTaskStore.getState().tasks.task.status).toBe(
      TASK_STATUS_CANCELLED,
    );
    expect(useTaskStore.getState().tasks.task.resultUrls).toEqual([]);
    expect(useTaskStore.getState().tasks.task.errorMessage).toBe("");
  });

  it("ignores late checkpoint writes on non-running tasks and clears only ComfyUI checkpoints on cancelTask", () => {
    // 1. Late onPending after cancel must NOT write a checkpoint
    setOnlyTask(makeTask("late-cp"));
    useTaskStore.getState().cancelTask("late-cp");
    useTaskStore.getState().checkpointTask("late-cp", {
      engine: "comfyui",
      sdkModelId: "comfyui:wf_1",
      taskId: "prompt-late",
      params: {},
      providerId: "comfyui",
    });
    expect(useTaskStore.getState().tasks["late-cp"].checkpoint).toBeUndefined();

    // 2. Cancelling a ComfyUI task clears its checkpoint (already interrupted on server)
    setOnlyTask(
      makeTask("comfy-task", {
        checkpoint: {
          engine: "comfyui",
          sdkModelId: "comfyui:wf_1",
          taskId: "prompt-active",
          params: {},
          providerId: "comfyui",
        },
      }),
    );
    useTaskStore.getState().cancelTask("comfy-task");
    expect(useTaskStore.getState().tasks["comfy-task"].status).toBe(
      TASK_STATUS_CANCELLED,
    );
    expect(
      useTaskStore.getState().tasks["comfy-task"].checkpoint,
    ).toBeUndefined();

    // 3. Cancelling a paid cloud SDK task preserves its checkpoint so user can still recover paid outputs
    const cloudCheckpoint = {
      engine: "sdk" as const,
      sdkModelId: "fal-ai/flux",
      taskId: "remote-paid-job-1",
      params: { requestId: "remote-paid-job-1" },
      providerId: "fal",
    };
    setOnlyTask(
      makeTask("cloud-task", {
        checkpoint: cloudCheckpoint,
      }),
    );
    useTaskStore.getState().cancelTask("cloud-task");
    expect(useTaskStore.getState().tasks["cloud-task"].status).toBe(
      TASK_STATUS_CANCELLED,
    );
    expect(useTaskStore.getState().tasks["cloud-task"].checkpoint).toEqual(
      cloudCheckpoint,
    );

    releaseTaskCancellationRequest("late-cp");
    releaseTaskCancellationRequest("comfy-task");
    releaseTaskCancellationRequest("cloud-task");
  });

  it("does not transition an already completed task", () => {
    setOnlyTask(
      makeTask("task", {
        status: TASK_STATUS_COMPLETED,
        progress: 100,
        completedAt: 2,
        resultUrls: ["original"],
      }),
    );

    useTaskStore.getState().failTask("task", "late failure");
    useTaskStore.getState().completeTask("task", ["replacement"], null);
    useTaskStore.getState().cancelTask("task");

    expect(useTaskStore.getState().tasks.task.status).toBe(
      TASK_STATUS_COMPLETED,
    );
    expect(useTaskStore.getState().tasks.task.resultUrls).toEqual(["original"]);
    expect(useTaskStore.getState().tasks.task.errorMessage).toBe("");
    expect(isTaskCancellationRequested("task")).toBe(false);
  });

  it("persists current tasks after history is re-enabled during a clear", async () => {
    const task = makeTask("task", {
      status: TASK_STATUS_COMPLETED,
      progress: 100,
      completedAt: 2,
    });
    setOnlyTask(task);
    let finishClear: (() => void) | undefined;
    persistence.clear.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishClear = resolve;
      }),
    );

    useTaskStore.getState().applyTaskHistoryPersistenceSettings();
    persistence.enabled = true;
    finishClear?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(persistence.schedule).toHaveBeenCalledWith({ task });
  });

  it("streams appended results in arrival order, offsets comfyOutputs, and preserves existing selection/placement", () => {
    setOnlyTask(
      makeTask("stream-task", {
        modelId: "comfyui:wf-demo",
        targetCount: 4,
        resultUrls: [],
        currentSelectedUrl: null,
        lastPlacedLayerId: null,
      }),
    );

    const first = useTaskStore
      .getState()
      .appendTaskResults("stream-task", ["https://cdn.example/1.png"], {
        comfyOutputs: [{ nodeId: "9", resultIndex: 0, role: "generated_layer" }],
        toolResultKind: "comfyui-outputs",
        comfyPromptId: "prompt-1",
      });
    expect(first).toEqual({
      addedCount: 1,
      totalCount: 1,
      firstNewUrl: "https://cdn.example/1.png",
    });
    expect(persistence.schedule).toHaveBeenCalledTimes(1);

    // Simulate first image auto-placement.
    useTaskStore.getState().updatePlacement("stream-task", {
      layerId: 42,
      selectedUrl: "https://cdn.example/1.png",
      clearPendingPlacement: true,
    });

    // Second wave includes duplicate + 2 new images; existing selection & layer must stay intact.
    const second = useTaskStore
      .getState()
      .appendTaskResults(
        "stream-task",
        [
          "https://cdn.example/1.png",
          "https://cdn.example/2.png",
          "https://cdn.example/3.png",
        ],
        {
          comfyOutputs: [
            { nodeId: "9", resultIndex: 0, role: "generated_layer" },
            { nodeId: "9", resultIndex: 1, role: "generated_layer" },
            { nodeId: "10", resultIndex: 2, role: "ps_mask" },
          ],
          comfyPromptId: "prompt-2",
        },
      );
    expect(second).toEqual({
      addedCount: 2,
      totalCount: 3,
      firstNewUrl: "https://cdn.example/2.png",
    });

    const task = useTaskStore.getState().tasks["stream-task"];
    expect(task.resultUrls).toEqual([
      "https://cdn.example/1.png",
      "https://cdn.example/2.png",
      "https://cdn.example/3.png",
    ]);
    expect(task.currentSelectedUrl).toBe("https://cdn.example/1.png");
    expect(task.lastPlacedLayerId).toBe(42);
    expect(task.toolResult?.kind).toBe("comfyui-outputs");
    if (task.toolResult?.kind === "comfyui-outputs") {
      expect(task.toolResult.outputs).toEqual([
        { nodeId: "9", resultIndex: 0, role: "generated_layer" },
        { nodeId: "9", resultIndex: 1, role: "generated_layer" },
        { nodeId: "10", resultIndex: 2, role: "ps_mask" },
      ]);
    }
  });

  it("atomically guards markAutoPlacedFirst across concurrent callers", async () => {
    setOnlyTask(makeTask("atomic-task"));

    const results = await Promise.all(
      Array.from({ length: 4 }, async () =>
        useTaskStore.getState().markAutoPlacedFirst("atomic-task"),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(useTaskStore.getState().tasks["atomic-task"].autoPlacedFirst).toBe(
      true,
    );
    expect(useTaskStore.getState().markAutoPlacedFirst("atomic-task")).toBe(
      false,
    );
  });

  it("accumulates failedSubtasks while running and ignores terminal tasks", () => {
    setOnlyTask(makeTask("batch-fail", { targetCount: 4 }));

    useTaskStore.getState().incrementFailedSubtasks("batch-fail");
    useTaskStore.getState().incrementFailedSubtasks("batch-fail", 2);
    expect(useTaskStore.getState().tasks["batch-fail"].failedSubtasks).toBe(3);

    useTaskStore.getState().failTask("batch-fail", "all failed");
    useTaskStore.getState().incrementFailedSubtasks("batch-fail", 1);
    expect(useTaskStore.getState().tasks["batch-fail"].failedSubtasks).toBe(3);
  });

  it("preserves user selection, placed layer, and streamed URLs in completeTask", () => {
    setOnlyTask(makeTask("placed-stream", { targetCount: 4 }));

    useTaskStore
      .getState()
      .appendTaskResults("placed-stream", [
        "https://cdn.example/a.png",
        "https://cdn.example/b.png",
      ]);
    useTaskStore.getState().updatePlacement("placed-stream", {
      layerId: 88,
      selectedUrl: "https://cdn.example/b.png",
      clearPendingPlacement: true,
      registrationStatus: "applied",
      lastPlacementSettingsKey: "key-1",
    });

    // completeTask called with empty URLs or reordered URLs must preserve arrival order and placement.
    useTaskStore
      .getState()
      .completeTask(
        "placed-stream",
        ["https://cdn.example/b.png", "https://cdn.example/c.png"],
        null,
      );

    const completed = useTaskStore.getState().tasks["placed-stream"];
    expect(completed.status).toBe(TASK_STATUS_COMPLETED);
    expect(completed.resultUrls).toEqual([
      "https://cdn.example/a.png",
      "https://cdn.example/b.png",
      "https://cdn.example/c.png",
    ]);
    expect(completed.currentSelectedUrl).toBe("https://cdn.example/b.png");
    expect(completed.lastPlacedLayerId).toBe(88);
    expect(completed.hasPendingPlacement).toBe(false);
    expect(completed.registrationStatus).toBe("applied");
    expect(completed.lastPlacementSettingsKey).toBe("key-1");

    // Unplaced streaming task still defaults to index 0 and pending placement on completion.
    setOnlyTask(makeTask("unplaced-stream", { targetCount: 2 }));
    useTaskStore
      .getState()
      .appendTaskResults("unplaced-stream", ["https://cdn.example/first.png"]);
    useTaskStore.getState().completeTask("unplaced-stream", [], null);
    const unplaced = useTaskStore.getState().tasks["unplaced-stream"];
    expect(unplaced.resultUrls).toEqual(["https://cdn.example/first.png"]);
    expect(unplaced.currentSelectedUrl).toBe("https://cdn.example/first.png");
    expect(unplaced.hasPendingPlacement).toBe(true);
  });

  it("evicts queued scheduler jobs on cancelTask while retaining already-arrived results and placement", async () => {
    setOnlyTask(
      makeTask("cancel-stream", {
        targetCount: 4,
      }),
    );

    useTaskStore
      .getState()
      .appendTaskResults("cancel-stream", ["https://cdn.example/ready.png"]);
    useTaskStore.getState().updatePlacement("cancel-stream", {
      layerId: 55,
      selectedUrl: "https://cdn.example/ready.png",
      clearPendingPlacement: true,
    });

    let releaseBlocker: (() => void) | undefined;
    const blockerPromise = providerConcurrencyScheduler.schedule({
      providerId: "comfyui",
      taskId: "other-running",
      run: () =>
        new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        }),
    });

    const queuedRun = vi.fn(async () => "should-not-run");
    const queuedPromise = providerConcurrencyScheduler.schedule({
      providerId: "comfyui",
      taskId: "cancel-stream",
      run: queuedRun,
    });
    const trailingPromise = providerConcurrencyScheduler.schedule({
      providerId: "comfyui",
      taskId: "trailing-task",
      run: async () => "trailing-ok",
    });

    expect(
      providerConcurrencyScheduler.getTaskSnapshot("trailing-task")
        ?.queuePosition,
    ).toBe(2);

    useTaskStore.getState().cancelTask("cancel-stream");

    await expect(queuedPromise).rejects.toThrow("Cancelled");
    expect(queuedRun).not.toHaveBeenCalled();
    expect(
      providerConcurrencyScheduler.getTaskSnapshot("trailing-task")
        ?.queuePosition,
    ).toBe(1);

    const cancelled = useTaskStore.getState().tasks["cancel-stream"];
    expect(cancelled.status).toBe(TASK_STATUS_CANCELLED);
    expect(cancelled.resultUrls).toEqual(["https://cdn.example/ready.png"]);
    expect(cancelled.currentSelectedUrl).toBe("https://cdn.example/ready.png");
    expect(cancelled.lastPlacedLayerId).toBe(55);

    releaseBlocker?.();
    await blockerPromise;
    await expect(trailingPromise).resolves.toBe("trailing-ok");
    releaseTaskCancellationRequest("cancel-stream");
  });
});

describe("task document binding", () => {
  it("moves a task started without a document onto the one created for it", () => {
    const task = makeTask("no-doc", { documentId: NO_DOCUMENT_ID, isOpen: false });
    setOnlyTask(task);
    const documents = app.documents as unknown as unknown[];
    documents.push({ id: 90, name: "Poster", width: 1600, height: 900 });
    try {
      useTaskStore.getState().updatePlacement("no-doc", {
        layerId: 5,
        placedDocumentId: 90,
      });
    } finally {
      documents.length = 0;
    }
    expect(useTaskStore.getState().tasks["no-doc"]).toMatchObject({
      documentId: 90,
      placedDocumentId: 90,
      documentName: "Poster",
      isOpen: true,
      status: "running",
    });
    expect(useTaskStore.getState().sessions[90]?.runningTaskIds).toEqual([
      "no-doc",
    ]);
  });

  it("follows a same-session document rename by stable ID", () => {
    const task = makeTask("task", { isOpen: true });

    const bound = bindTasksToOpenDocuments({ task }, [
      { id: 1, name: "After.psd" },
    ]);

    expect(bound.task.documentId).toBe(1);
    expect(bound.task.documentName).toBe("After.psd");
    expect(bound.task.isOpen).toBe(true);
  });

  it("does not bind restored history to a reused document ID", () => {
    const task = makeTask("task", { isOpen: false });

    const bound = bindTasksToOpenDocuments({ task }, [
      { id: 1, name: "Different.psd" },
    ]);

    expect(bound.task.documentId).toBeLessThan(0);
    expect(bound.task.documentName).toBe("Before.psd");
    expect(bound.task.isOpen).toBe(false);
  });

  it("does not trust a unique document name after a restart", () => {
    const task = makeTask("task", { isOpen: false });

    const bound = bindTasksToOpenDocuments({ task }, [
      { id: 1, name: "Different.psd" },
      { id: 2, name: "Before.psd" },
    ]);

    expect(bound.task.documentId).toBeLessThan(0);
    expect(bound.task.documentName).toBe("Before.psd");
    expect(bound.task.isOpen).toBe(false);
  });

  it("rebinds only a matching saved path and dimensions", () => {
    const task = makeTask("task", {
      isOpen: false,
      documentPath: "/a/Before.psd",
      documentWidth: 100,
      documentHeight: 100,
    });
    const bound = bindTasksToOpenDocuments({ task }, [
      {
        id: 1,
        name: "Before.psd",
        path: "/b/Before.psd",
        width: 100,
        height: 100,
      },
      {
        id: 2,
        name: "Before.psd",
        path: "/a/Before.psd",
        width: 100,
        height: 100,
      },
    ]);
    expect(bound.task.documentId).toBe(2);
    expect(bound.task.isOpen).toBe(true);
    expect(
      bindTasksToOpenDocuments({ task }, [
        { id: 2, path: "/a/Before.psd", width: 200, height: 100 },
      ]).task.isOpen,
    ).toBe(false);
  });
});
