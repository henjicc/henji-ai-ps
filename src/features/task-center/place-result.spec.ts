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
  applyPhotometricAdjustment: vi.fn(),
  deletePhotometricAdjustments: vi.fn(),
  autoAlignPlacedResult: vi.fn(),
  getCurrentPlacementSettings: vi.fn(),
  placementSettingsKey: vi.fn(),
  applyVerifiedSelectiveComposite: vi.fn(),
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

vi.mock("../../photoshop/commands/photometric", () => ({
  applyPhotometricAdjustment: mocks.applyPhotometricAdjustment,
  deletePhotometricAdjustments: mocks.deletePhotometricAdjustments,
}));

vi.mock("./placement-settings", () => ({
  getCurrentPlacementSettings: mocks.getCurrentPlacementSettings,
  placementSettingsKey: mocks.placementSettingsKey,
}));

vi.mock("./selective-composite", () => ({
  applyVerifiedSelectiveComposite: mocks.applyVerifiedSelectiveComposite,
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
  photometric: {
    accepted: true,
    kind: "rgb",
    gains: [1.02, 1, 0.98],
    biases: [1, 0, -1],
    excludedFraction: 0.12,
    validationImprovement: 0.4,
  },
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
    registrationQuality: "extreme",
    registrationStatus: "pending",
    registrationResult: null,
    photometricAdjustmentLayerIds: [],
    lastPlacementSettingsKey: null,
  };
}

describe("aligned result placement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.layerExists.mockReturnValue(false);
    mocks.autoAlignPlacedResult.mockResolvedValue(registrationResult);
    mocks.applyPlacementMask.mockResolvedValue(undefined);
    mocks.applyVerifiedSelectiveComposite.mockResolvedValue({
      applied: false,
      mask: null,
      reason: "test fallback",
    });
    mocks.applyPhotometricAdjustment.mockResolvedValue(84);
    mocks.deletePhotometricAdjustments.mockResolvedValue(undefined);
    mocks.getCurrentPlacementSettings.mockReturnValue({
      registrationQuality: "fast",
      forceRegistrationResult: false,
      postPlacementVerificationEnabled: false,
      localDeformationAlignmentEnabled: false,
      selectiveCompositeEnabled: false,
      photometricCorrectionEnabled: true,
      forcePhotometricCorrection: false,
      photometricCorrectionScope: "color",
    });
    mocks.placementSettingsKey.mockReturnValue(
      "fast:safe:no-post-verify:no-local-warp:photo:photo-safe:color",
    );
    mocks.placeImageToSelection.mockImplementation(
      async (...args: unknown[]) => {
        const finalizeBeforeCommit = args[8] as
          | ((layerId: number) => Promise<void>)
          | undefined;
        await finalizeBeforeCommit?.(42);
        return 42;
      },
    );
    mocks.replaceLayerContent.mockImplementation(async (...args: unknown[]) => {
      const finalizeBeforeCommit = args[9] as
        | ((layerId: number) => Promise<void>)
        | undefined;
      await finalizeBeforeCommit?.(42);
      return 42;
    });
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
        forceApplyResult: false,
        verifyAfterApply: false,
        localDeformationEnabled: false,
        photometricScope: "color",
        featureMaxEdge: 480,
        maxKeypoints: 360,
        ransacIterations: 600,
      }),
    );
    expect(
      mocks.autoAlignPlacedResult.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.applyPlacementMask.mock.invocationCallOrder[0]);
    expect(mocks.applyPlacementMask.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.applyPhotometricAdjustment.mock.invocationCallOrder[0],
    );
    expect(mocks.applyPhotometricAdjustment).toHaveBeenCalledWith(
      42,
      registrationResult.photometric,
      7,
      false,
    );
    expect(updatePlacement).toHaveBeenNthCalledWith(1, "task-1", {
      registrationStatus: "applied",
      registrationResult,
      photometricAdjustmentLayerIds: [84],
    });
    expect(updatePlacement).toHaveBeenLastCalledWith("task-1", {
      layerId: 42,
      selectedUrl: "result-url",
      clearPendingPlacement: true,
      lastPlacementSettingsKey:
        "fast:safe:no-post-verify:no-local-warp:photo:photo-safe:color",
    });
  });

  it("removes the previous clipped correction after a replacement succeeds", async () => {
    mocks.layerExists.mockReturnValue(true);
    const task = makeEditTask();
    task.lastPlacedLayerId = 21;
    task.currentSelectedUrl = "old-url";
    task.photometricAdjustmentLayerIds = [84];

    await placeResultForTask(task, "new-url", vi.fn());

    expect(mocks.deletePhotometricAdjustments).toHaveBeenCalledWith([84], 7);
    expect(mocks.replaceLayerContent.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.deletePhotometricAdjustments.mock.invocationCallOrder[0],
    );
  });

  it("keeps the selective change mask instead of replacing it with the ordinary selection mask", async () => {
    mocks.getCurrentPlacementSettings.mockReturnValue({
      registrationQuality: "fast",
      forceRegistrationResult: false,
      postPlacementVerificationEnabled: false,
      localDeformationAlignmentEnabled: false,
      selectiveCompositeEnabled: true,
      photometricCorrectionEnabled: false,
      forcePhotometricCorrection: false,
      photometricCorrectionScope: "auto",
    });
    mocks.applyVerifiedSelectiveComposite.mockResolvedValue({
      applied: true,
      mask: {},
    });

    await placeResultForTask(makeEditTask(), "result-url", vi.fn());

    expect(mocks.applyVerifiedSelectiveComposite).toHaveBeenCalledWith(
      7,
      42,
      expect.any(Object),
      reference,
      registrationResult,
    );
    expect(mocks.applyPlacementMask).not.toHaveBeenCalled();
    expect(mocks.autoAlignPlacedResult).toHaveBeenCalledWith(
      7,
      42,
      expect.any(Object),
      reference,
      expect.objectContaining({ selectiveCompositeEnabled: true }),
    );
  });

  it("falls back to the ordinary selection mask when selective compositing is rejected", async () => {
    mocks.getCurrentPlacementSettings.mockReturnValue({
      registrationQuality: "fast",
      forceRegistrationResult: false,
      postPlacementVerificationEnabled: false,
      localDeformationAlignmentEnabled: false,
      selectiveCompositeEnabled: true,
      photometricCorrectionEnabled: false,
      forcePhotometricCorrection: false,
      photometricCorrectionScope: "auto",
    });

    await placeResultForTask(makeEditTask(), "result-url", vi.fn());

    expect(mocks.applyVerifiedSelectiveComposite).toHaveBeenCalled();
    expect(mocks.applyPlacementMask).toHaveBeenCalled();
  });

  it("reprocesses the same result when current placement settings changed", async () => {
    mocks.layerExists.mockReturnValue(true);
    const task = makeEditTask();
    task.lastPlacedLayerId = 21;
    task.currentSelectedUrl = "result-url";
    task.lastPlacementSettingsKey =
      "extreme:force:no-post-verify:no-local-warp:no-photo:photo-safe:auto";

    await placeResultForTask(task, "result-url", vi.fn());

    expect(mocks.replaceLayerContent).toHaveBeenCalled();
  });

  it("keeps an identical existing placement when settings did not change", async () => {
    mocks.layerExists.mockReturnValue(true);
    const task = makeEditTask();
    task.lastPlacedLayerId = 21;
    task.currentSelectedUrl = "result-url";
    task.lastPlacementSettingsKey =
      "fast:safe:no-post-verify:no-local-warp:photo:photo-safe:color";

    await placeResultForTask(task, "result-url", vi.fn());

    expect(mocks.replaceLayerContent).not.toHaveBeenCalled();
  });

  it("does not apply color correction to a forced geometry result", async () => {
    mocks.autoAlignPlacedResult.mockResolvedValue({
      ...registrationResult,
      diagnostics: { forced: true },
    });

    await placeResultForTask(makeEditTask(), "result-url", vi.fn());

    expect(mocks.applyPhotometricAdjustment).not.toHaveBeenCalled();
  });

  it("can force a rejected photometric model after safe geometry", async () => {
    const rejectedPhotometric = {
      ...registrationResult.photometric!,
      accepted: false,
      rejectionReason: "validation improvement is too small",
    };
    mocks.autoAlignPlacedResult.mockResolvedValue({
      ...registrationResult,
      photometric: rejectedPhotometric,
    });
    mocks.getCurrentPlacementSettings.mockReturnValue({
      registrationQuality: "fast",
      forceRegistrationResult: false,
      postPlacementVerificationEnabled: false,
      localDeformationAlignmentEnabled: false,
      selectiveCompositeEnabled: false,
      photometricCorrectionEnabled: true,
      forcePhotometricCorrection: true,
      photometricCorrectionScope: "color",
    });

    await placeResultForTask(makeEditTask(), "result-url", vi.fn());

    expect(mocks.applyPhotometricAdjustment).toHaveBeenCalledWith(
      42,
      rejectedPhotometric,
      7,
      true,
    );
  });
});
