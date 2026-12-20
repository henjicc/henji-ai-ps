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

vi.mock("./task-persistence", () => ({
  clearPersistedTaskHistory: persistence.clear,
  loadPersistedTaskHistory: vi.fn(() => Promise.resolve({})),
  scheduleTaskHistoryPersistence: persistence.schedule,
  selectPersistableTaskHistory: vi.fn((tasks: Record<string, Task>) => tasks),
}));

vi.mock("../infrastructure/storage", () => ({
  getTaskHistoryPersistenceEnabled: () => persistence.enabled,
  getTaskHistoryRetentionHours: () => 24,
}));

import {
  bindTasksToOpenDocuments,
  isTaskCancellationRequested,
  releaseTaskCancellationRequest,
  TASK_STATUS_CANCELLED,
  TASK_STATUS_COMPLETED,
  useTaskStore,
} from "./task-store";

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
});

describe("task document binding", () => {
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
