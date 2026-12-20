import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task } from "./task-store";
import { getTaskSummary, pruneTaskHistory } from "./task-history";
import { useTaskLiveStore } from "./task-live-store";

function makeTask(taskId: string, patch: Partial<Task> = {}): Task {
  return {
    taskId,
    documentId: 1,
    documentName: "Document.psd",
    tabType: "create",
    attachCanvas: true,
    modelId: "model",
    prompt: "prompt",
    status: "completed",
    progress: 100,
    estimatedSeconds: 60,
    createdAt: Number(taskId.replace(/\D/g, "")) || 0,
    completedAt: 1,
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

describe("task store selectors", () => {
  it("summarizes tasks that still need attention", () => {
    const tasks = {
      running: makeTask("running", { status: "running" }),
      pending: makeTask("pending", { hasPendingPlacement: true }),
      failed: makeTask("failed", { status: "failed" }),
      handled: makeTask("handled"),
    };

    expect(getTaskSummary(tasks)).toEqual({
      total: 4,
      running: 1,
      completed: 2,
      pending: 1,
      failed: 1,
    });
  });

  it("prunes the oldest handled records first", () => {
    const tasks = {
      task1: makeTask("task1"),
      task2: makeTask("task2"),
      task3: makeTask("task3"),
    };

    expect(Object.keys(pruneTaskHistory(tasks, 2))).toEqual(["task2", "task3"]);
  });

  it("never prunes running, failed, or unplaced tasks", () => {
    const tasks = {
      running: makeTask("running", { status: "running" }),
      pending: makeTask("pending", { hasPendingPlacement: true }),
      failed: makeTask("failed", { status: "failed" }),
    };

    expect(pruneTaskHistory(tasks, 1)).toBe(tasks);
  });
});

describe("task live store", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useTaskLiveStore.setState({ byTaskId: {} });
  });

  it("merges live progress patches and revokes replaced or cleared blob preview URLs", () => {
    const revokeSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);

    useTaskLiveStore.getState().setLiveState("task-1", {
      phase: "executing",
      step: 1,
      maxSteps: 10,
      previewUrl: "blob:preview-1",
    });
    expect(useTaskLiveStore.getState().byTaskId["task-1"]).toEqual({
      phase: "executing",
      step: 1,
      maxSteps: 10,
      previewUrl: "blob:preview-1",
    });
    expect(revokeSpy).not.toHaveBeenCalled();

    // Updating steps without changing preview keeps existing preview URL intact.
    useTaskLiveStore.getState().setLiveState("task-1", { step: 2 });
    expect(useTaskLiveStore.getState().byTaskId["task-1"].previewUrl).toBe(
      "blob:preview-1",
    );
    expect(revokeSpy).not.toHaveBeenCalled();

    // Replacing preview URL revokes previous blob URL.
    useTaskLiveStore
      .getState()
      .setLiveState("task-1", { previewUrl: "blob:preview-2" });
    expect(revokeSpy).toHaveBeenCalledWith("blob:preview-1");

    // Clearing revokes active blob URL and removes entry.
    useTaskLiveStore.getState().clearLiveState("task-1");
    expect(revokeSpy).toHaveBeenCalledWith("blob:preview-2");
    expect(useTaskLiveStore.getState().byTaskId["task-1"]).toBeUndefined();
  });
});
