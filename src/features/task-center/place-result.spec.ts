import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RegistrationFrame,
  RegistrationResult,
} from "../../core/registration";
import type { Task } from "../../store/task-store";

const mocks = vi.hoisted(() => ({
  placeImageToSelection: vi.fn(),
  replaceLayerContent: vi.fn(),
  layerExists: vi.fn(),
  applyPlacementMask: vi.fn(),
  autoAlignPlacedResult: vi.fn(),
}));

vi.mock("../../photoshop/commands/layer", () => ({
  placeImageToSelection: mocks.placeImageToSelection,
  replaceLayerContent: mocks.replaceLayerContent,
  layerExists: mocks.layerExists,
  applyPlacementMask: mocks.applyPlacementMask,
}));

vi.mock("./auto-align-result", () => ({
  autoAlignPlacedResult: mocks.autoAlignPlacedResult,
}));

vi.mock("../../store/task-store", () => ({
  useTaskStore: { getState: vi.fn() },
  getActiveDocumentId: vi.fn(),
  TASK_STATUS_COMPLETED: "completed",
  TASK_STATUS_RUNNING: "running",
}));

import { placeResultForTask } from "./place-result";

const reference: RegistrationFrame = {
  width: 2,
  height: 2,
  components: 4,
  data: new Uint8Array(16),
};

const registrationResult = {
  success: true,
  transform: { a: 1, b: 0, tx: 0, ty: 0 },
  diagnostics: {},
} as RegistrationResult;

function makeEditTask(): Task {
  return {
    taskId: "task-1",
    documentId: 7,
    documentName: "Document.psd",
    tabType: "edit",
    modelId: "model",
    prompt: "prompt",
    status: "completed",
    progress: 100,
    estimatedSeconds: 60,
    createdAt: 1,
    completedAt: 2,
    errorMessage: "",
    resultUrls: ["result-url"],
    selectionBounds: {
      left: 10,
      top: 20,
      right: 110,
      bottom: 120,
      width: 100,
      height: 100,
    },
    feather: 8,
    maskMode: "selection",
    lastPlacedLayerId: null,
    currentSelectedUrl: null,
    hasPendingPlacement: true,
    isOpen: true,
    eraseStencilLayerId: null,
    registrationReference: reference,
    forceRegistrationResult: true,
    registrationQuality: "extreme",
    registrationStatus: "pending",
    registrationResult: null,
  };
}

describe("aligned result placement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.layerExists.mockReturnValue(false);
    mocks.autoAlignPlacedResult.mockResolvedValue(registrationResult);
    mocks.applyPlacementMask.mockResolvedValue(undefined);
    mocks.placeImageToSelection.mockImplementation(
      async (...args: unknown[]) => {
        const finalizeBeforeCommit = args[8] as
          | ((layerId: number) => Promise<void>)
          | undefined;
        await finalizeBeforeCommit?.(42);
        return 42;
      },
    );
  });

  it("finishes alignment and masking before placement is committed", async () => {
    const updatePlacement = vi.fn();

    await placeResultForTask(makeEditTask(), "result-url", updatePlacement);

    expect(mocks.placeImageToSelection).toHaveBeenCalledWith(
      "result-url",
      expect.any(Object),
      "prompt",
      8,
      7,
      "none",
      undefined,
      true,
      expect.any(Function),
    );
    expect(mocks.autoAlignPlacedResult).toHaveBeenCalledWith(
      7,
      42,
      expect.any(Object),
      reference,
      expect.objectContaining({
        forceApplyResult: true,
        featureMaxEdge: 768,
        maxKeypoints: 700,
        ransacIterations: 1200,
      }),
    );
    expect(
      mocks.autoAlignPlacedResult.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.applyPlacementMask.mock.invocationCallOrder[0]);
    expect(updatePlacement).toHaveBeenNthCalledWith(1, "task-1", {
      registrationStatus: "applied",
      registrationResult,
    });
    expect(updatePlacement).toHaveBeenLastCalledWith("task-1", {
      layerId: 42,
      selectedUrl: "result-url",
      clearPendingPlacement: true,
    });
  });
});
