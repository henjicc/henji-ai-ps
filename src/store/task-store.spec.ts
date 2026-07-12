import { describe, expect, it } from "vitest";
import type { Task } from "./task-store";
import { getTaskSummary, pruneTaskHistory } from "./task-history";

function makeTask(taskId: string, patch: Partial<Task> = {}): Task {
  return {
    taskId,
    documentId: 1,
    documentName: "Document.psd",
    tabType: "edit",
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
    forceRegistrationResult: false,
    registrationQuality: "precise",
    registrationStatus: null,
    registrationResult: null,
    photometricCorrectionEnabled: false,
    photometricCorrectionScope: "auto",
    photometricAdjustmentLayerIds: [],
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
