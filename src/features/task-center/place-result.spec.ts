import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RegistrationFrame,
  RegistrationResult,
} from "../../core/registration";
import type { Task } from "../../store/task-store";

const mocks = vi.hoisted(() => ({
  placeImageToSelection: vi.fn(),
  replaceLayerContent: vi.fn(),
  fitLayerToRegion: vi.fn(),
  transformLayerByRegistration: vi.fn(),
  layerExists: vi.fn(),
  applyPlacementMask: vi.fn(),
  applySmartObjectLocalWarp: vi.fn(),
  resetSmartObjectTransform: vi.fn(),
  applyOpticalFlowAndSpatialHarmonizationToSmartObject: vi.fn(),
  applyPhotometricAdjustment: vi.fn(),
  applySpatialHarmonizationToSmartObject: vi.fn(),
  autoAlignPlacedResult: vi.fn(),
  captureStablePlacedLayerFrame: vi.fn(),
  fitPhotometricModel: vi.fn(),
  fitSpatialColorField: vi.fn(),
  getCurrentPlacementSettings: vi.fn(),
  placementSettingsKey: vi.fn(),
  detectVerifiedSelectiveComposite: vi.fn(),
  applyVerifiedSelectiveCompositeMask: vi.fn(),
  getTaskStoreState: vi.fn(),
  getActiveDocumentId: vi.fn(),
  recordTaskTrace: vi.fn(),
  placeComfyOutputs: vi.fn(),
  applyCropStitchRevealMask: vi.fn(),
  getComfyAllowedHttpOrigins: vi.fn(() => ["http://127.0.0.1:8188"]),
  resolveComfyGrayscaleBuffer: vi.fn(),
  placeImageToNewArtboard: vi.fn(),
  spreadImagesToArtboards: vi.fn(),
  placeImageToNewDocument: vi.fn(),
}));

vi.mock("../../core/registration", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../core/registration")>();
  return {
    ...actual,
    fitPhotometricModel: mocks.fitPhotometricModel,
    fitSpatialColorField: mocks.fitSpatialColorField,
  };
});

vi.mock("../../photoshop/queries/registration", () => ({
  captureStablePlacedLayerFrame: mocks.captureStablePlacedLayerFrame,
}));

vi.mock("../../photoshop/commands/layer", () => ({
  placeImageToSelection: mocks.placeImageToSelection,
  replaceLayerContent: mocks.replaceLayerContent,
  fitLayerToRegion: mocks.fitLayerToRegion,
  transformLayerByRegistration: mocks.transformLayerByRegistration,
  layerExists: mocks.layerExists,
  applyPlacementMask: mocks.applyPlacementMask,
}));

vi.mock("../../photoshop/commands/local-warp", () => ({
  applySmartObjectLocalWarp: mocks.applySmartObjectLocalWarp,
  resetSmartObjectTransform: mocks.resetSmartObjectTransform,
}));

vi.mock("../../photoshop/commands/optical-flow-warp", () => ({
  applyOpticalFlowAndSpatialHarmonizationToSmartObject:
    mocks.applyOpticalFlowAndSpatialHarmonizationToSmartObject,
}));

vi.mock("../../photoshop/commands/comfy-place", () => ({
  placeComfyOutputs: mocks.placeComfyOutputs,
  applyCropStitchRevealMask: mocks.applyCropStitchRevealMask,
}));

vi.mock("../../photoshop/commands/artboard", () => ({
  placeImageToNewArtboard: mocks.placeImageToNewArtboard,
  spreadImagesToArtboards: mocks.spreadImagesToArtboards,
}));

vi.mock("../../photoshop/commands/new-document", () => ({
  placeImageToNewDocument: mocks.placeImageToNewDocument,
}));

vi.mock("../../infrastructure/comfyui", () => ({
  getComfyAllowedHttpOrigins: mocks.getComfyAllowedHttpOrigins,
  resolveComfyGrayscaleBuffer: mocks.resolveComfyGrayscaleBuffer,
}));

vi.mock("./auto-align-result", () => ({
  autoAlignPlacedResult: mocks.autoAlignPlacedResult,
}));

vi.mock("../../photoshop/commands/photometric", () => ({
  applyPhotometricAdjustment: mocks.applyPhotometricAdjustment,
}));

vi.mock("../../photoshop/commands/spatial-harmonize", () => ({
  applySpatialHarmonizationToSmartObject:
    mocks.applySpatialHarmonizationToSmartObject,
}));

vi.mock("./placement-settings", () => ({
  getCurrentPlacementSettings: mocks.getCurrentPlacementSettings,
  placementSettingsKey: mocks.placementSettingsKey,
}));

vi.mock("./selective-composite", () => ({
  detectVerifiedSelectiveComposite: mocks.detectVerifiedSelectiveComposite,
  applyVerifiedSelectiveCompositeMask:
    mocks.applyVerifiedSelectiveCompositeMask,
}));

vi.mock("../../store/task-store", () => ({
  useTaskStore: { getState: mocks.getTaskStoreState },
  getActiveDocumentId: mocks.getActiveDocumentId,
  recordTaskTrace: mocks.recordTaskTrace,
  beginTaskPlacement: vi.fn(),
  endTaskPlacement: vi.fn(),
  TASK_STATUS_COMPLETED: "completed",
  TASK_STATUS_RUNNING: "running",
}));

import {
  autoPlaceFirstResultIfActive,
  isStrictPartialSelection,
  placeComfyTaskResult,
  placeResultForTask,
  placeResultToNewArtboard,
  resolveEffectiveMaskMode,
  spreadAllResultsToArtboards,
} from "./place-result";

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
    tabType: "create",
    attachCanvas: true,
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
    lastPlacementSettingsKey: null,
  };
}

describe("aligned result placement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getTaskStoreState.mockReturnValue(undefined);
    mocks.layerExists.mockReturnValue(false);
    mocks.autoAlignPlacedResult.mockResolvedValue(registrationResult);
    mocks.applyPlacementMask.mockResolvedValue(undefined);
    mocks.detectVerifiedSelectiveComposite.mockResolvedValue({
      applied: false,
      mask: null,
      reason: "test fallback",
    });
    mocks.applyPhotometricAdjustment.mockResolvedValue(true);
    mocks.applySpatialHarmonizationToSmartObject.mockResolvedValue(true);
    mocks.applyOpticalFlowAndSpatialHarmonizationToSmartObject.mockResolvedValue(
      true,
    );
    mocks.applyVerifiedSelectiveCompositeMask.mockResolvedValue(false);
    mocks.getCurrentPlacementSettings.mockReturnValue({
      autoAlignmentEnabled: true,
      colorCorrectionEnabled: true,
    });
    mocks.placementSettingsKey.mockReturnValue("align:color");
    mocks.captureStablePlacedLayerFrame.mockResolvedValue({
      frame: reference,
      attempts: 1,
      stable: true,
      sampledDifference: 0,
    });
    mocks.fitPhotometricModel.mockReturnValue(registrationResult.photometric);
    mocks.fitSpatialColorField.mockReturnValue(null);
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
      const finalizeBeforeCommit = args[8] as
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
      expect.objectContaining({ onMediaInspected: expect.any(Function) }),
    );
    expect(mocks.autoAlignPlacedResult).toHaveBeenCalledWith(
      7,
      42,
      expect.any(Object),
      reference,
      expect.objectContaining({
        forceApplyResult: false,
        verifyAfterApply: true,
        localDeformationEnabled: true,
        photometricScope: "auto",
        featureMaxEdge: 640,
        maxKeypoints: 540,
        ransacIterations: 900,
        onFinalFrame: expect.any(Function),
      }),
    );
    expect(
      mocks.autoAlignPlacedResult.mock.invocationCallOrder[0],
    ).toBeLessThan(
      mocks.applyPhotometricAdjustment.mock.invocationCallOrder[0],
    );
    expect(
      mocks.applyPhotometricAdjustment.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.applyPlacementMask.mock.invocationCallOrder[0]);
    expect(mocks.applyPhotometricAdjustment).toHaveBeenCalledWith(
      42,
      registrationResult.photometric,
      7,
      false,
    );
    expect(updatePlacement).toHaveBeenNthCalledWith(1, "task-1", {
      registrationStatus: "applied",
      registrationResult,
    });
    expect(updatePlacement).toHaveBeenLastCalledWith("task-1", {
      layerId: 42,
      selectedUrl: "result-url",
      clearPendingPlacement: true,
      lastPlacementSettingsKey: "align:color",
    });
  });

  it("resolves auto mask mode from partial-selection geometry and keeps explicit modes unchanged", () => {
    expect(resolveEffectiveMaskMode("auto", true)).toBe("selection");
    expect(resolveEffectiveMaskMode("auto", false)).toBe("none");
    expect(resolveEffectiveMaskMode("selection", false)).toBe("selection");
    expect(resolveEffectiveMaskMode("hidden", false)).toBe("hidden");
    expect(resolveEffectiveMaskMode("none", true)).toBe("none");

    const doc = { left: 0, top: 0, right: 1000, bottom: 800 };
    expect(isStrictPartialSelection(false, { left: 100, top: 100, right: 500, bottom: 500 }, doc)).toBe(false);
    expect(isStrictPartialSelection(true, { left: 0, top: 0, right: 1000, bottom: 800 }, doc)).toBe(false);
    expect(isStrictPartialSelection(true, { left: 1, top: 1, right: 999, bottom: 799 }, doc)).toBe(false);
    expect(isStrictPartialSelection(true, { left: 2, top: 0, right: 1000, bottom: 800 }, doc)).toBe(true);
    expect(isStrictPartialSelection(true, { left: 100, top: 100, right: 500, bottom: 500 }, doc)).toBe(true);

    const artboard = { left: 1200, top: 100, right: 2200, bottom: 900 };
    expect(isStrictPartialSelection(true, { left: 1201, top: 101, right: 2199, bottom: 899 }, artboard)).toBe(false);
    expect(isStrictPartialSelection(true, { left: 1300, top: 200, right: 1800, bottom: 700 }, artboard)).toBe(true);
  });

  it("uses selection mask with feather in auto mode for partial selections without invoking pixel-diff auto masking", async () => {
    const task = makeEditTask();
    task.maskMode = "auto";
    task.documentWidth = 1000;
    task.documentHeight = 800;
    task.hadUserSelection = true;
    task.isPartialSelection = true;

    await placeResultForTask(task, "result-url", vi.fn());

    expect(mocks.detectVerifiedSelectiveComposite).not.toHaveBeenCalled();
    expect(mocks.applyVerifiedSelectiveCompositeMask).not.toHaveBeenCalled();
    expect(mocks.autoAlignPlacedResult).toHaveBeenCalledWith(
      7,
      42,
      expect.any(Object),
      reference,
      expect.objectContaining({ automaticMaskEnabled: false }),
    );
    expect(mocks.applyPlacementMask).toHaveBeenCalledWith(
      42,
      expect.any(Object),
      8,
      "selection",
      7,
    );
  });

  it("skips mask creation and zeroes feather in auto mode when no selection was made", async () => {
    const task = makeEditTask();
    task.maskMode = "auto";
    task.hadUserSelection = false;
    task.isPartialSelection = false;

    await placeResultForTask(task, "result-url", vi.fn());

    expect(mocks.detectVerifiedSelectiveComposite).not.toHaveBeenCalled();
    expect(mocks.applyVerifiedSelectiveCompositeMask).not.toHaveBeenCalled();
    expect(mocks.applyPlacementMask).not.toHaveBeenCalled();
    expect(mocks.placeImageToSelection).toHaveBeenCalledWith(
      "result-url",
      expect.any(Object),
      "prompt",
      0,
      7,
      "none",
      undefined,
      true,
      expect.any(Function),
      expect.objectContaining({ onMediaInspected: expect.any(Function) }),
    );
  });

  it("skips mask creation in auto mode when selection covers the full canvas within 1px tolerance", async () => {
    const task = makeEditTask();
    task.maskMode = "auto";
    task.documentWidth = 1000;
    task.documentHeight = 800;
    task.hadUserSelection = true;
    task.selectionBounds = {
      left: 1,
      top: 1,
      right: 999,
      bottom: 799,
      width: 998,
      height: 798,
    };

    await placeResultForTask(task, "result-url", vi.fn());

    expect(mocks.detectVerifiedSelectiveComposite).not.toHaveBeenCalled();
    expect(mocks.applyPlacementMask).not.toHaveBeenCalled();
    expect(mocks.placeImageToSelection).toHaveBeenCalledWith(
      "result-url",
      expect.any(Object),
      "prompt",
      0,
      7,
      "none",
      undefined,
      true,
      expect.any(Function),
      expect.objectContaining({ onMediaInspected: expect.any(Function) }),
    );
  });

  it("reprocesses the same result when current placement settings changed", async () => {
    mocks.layerExists.mockReturnValue(true);
    const task = makeEditTask();
    task.lastPlacedLayerId = 21;
    task.currentSelectedUrl = "result-url";
    task.lastPlacementSettingsKey = "no-align:no-color";

    await placeResultForTask(task, "result-url", vi.fn());

    expect(mocks.replaceLayerContent).toHaveBeenCalled();
  });

  it("keeps an identical existing placement when settings did not change", async () => {
    mocks.layerExists.mockReturnValue(true);
    const task = makeEditTask();
    task.lastPlacedLayerId = 21;
    task.currentSelectedUrl = "result-url";
    task.lastPlacementSettingsKey = "align:color";

    await placeResultForTask(task, "result-url", vi.fn());

    expect(mocks.replaceLayerContent).not.toHaveBeenCalled();
  });

  it("serializes concurrent placement attempts for the same task", async () => {
    const task = makeEditTask();
    task.attachCanvas = false;
    task.registrationReference = null;
    let finishPlacement: ((layerId: number) => void) | undefined;
    let markPlacementStarted: (() => void) | undefined;
    const placementStarted = new Promise<void>((resolve) => {
      markPlacementStarted = resolve;
    });
    mocks.placeImageToSelection.mockReset().mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          finishPlacement = resolve;
          markPlacementStarted?.();
        }),
    );
    mocks.layerExists.mockImplementation((layerId: number) => layerId === 42);
    const updatePlacement = vi.fn(
      (
        _taskId: string,
        patch: {
          layerId?: number | null;
          selectedUrl?: string | null;
        },
      ) => {
        if (patch.layerId !== undefined) {
          task.lastPlacedLayerId = patch.layerId;
        }
        if (patch.selectedUrl !== undefined) {
          task.currentSelectedUrl = patch.selectedUrl;
        }
      },
    );
    mocks.getTaskStoreState.mockImplementation(() => ({
      tasks: { [task.taskId]: task },
    }));

    const first = placeResultForTask(task, "result-url", updatePlacement);
    const second = placeResultForTask(task, "result-url", updatePlacement);
    await placementStarted;
    expect(mocks.placeImageToSelection).toHaveBeenCalledOnce();

    finishPlacement?.(42);
    await Promise.all([first, second]);

    expect(mocks.placeImageToSelection).toHaveBeenCalledOnce();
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

  it("fits color correction on the final post-alignment frame when available", async () => {
    const alignedFrame: RegistrationFrame = {
      width: 2,
      height: 2,
      components: 4,
      data: new Uint8Array(16).fill(120),
    };
    const postAlignedPhotometric = {
      ...registrationResult.photometric!,
      gains: [1.04, 1.01, 0.96],
    };
    mocks.fitPhotometricModel.mockReturnValue(postAlignedPhotometric);
    mocks.autoAlignPlacedResult.mockImplementation(
      async (_docId, _layerId, _bounds, _ref, opts) => {
        opts?.onFinalFrame?.(alignedFrame);
        return registrationResult;
      },
    );

    await placeResultForTask(makeEditTask(), "result-url", vi.fn());

    expect(mocks.fitPhotometricModel).toHaveBeenCalledWith(
      reference,
      alignedFrame,
      { a: 1, b: 0, tx: 0, ty: 0 },
      "auto",
      expect.objectContaining({
        refPrepared: expect.objectContaining({ width: 2, height: 2 }),
        movPrepared: expect.objectContaining({ width: 2, height: 2 }),
      }),
    );
    expect(mocks.applyPhotometricAdjustment).toHaveBeenCalledWith(
      42,
      postAlignedPhotometric,
      7,
      false,
    );
  });

  it("applies accepted spatial harmonization before global Smart Filters and placement mask", async () => {
    const alignedFrame: RegistrationFrame = {
      width: 32,
      height: 32,
      components: 3,
      data: new Uint8Array(32 * 32 * 3).fill(128),
    };
    const acceptedSpatialField = {
      gridWidth: 10,
      gridHeight: 10,
      deltas: new Float32Array(10 * 10 * 3),
      accepted: true,
      baselineRmse: 6.4,
      rmse: 2.1,
      baselineSeamRmse: 7.2,
      seamRmse: 2.0,
      maxAbsDelta: 7.5,
      anchoredFraction: 0.9,
      anchoredSides: 4,
      validationSamples: 300,
    };
    mocks.autoAlignPlacedResult.mockImplementation(
      async (
        _docId: number,
        _layerId: number,
        _bounds: unknown,
        _ref: unknown,
        options?: { onFinalFrame?: (frame: RegistrationFrame) => void },
      ) => {
        options?.onFinalFrame?.(alignedFrame);
        return { ...registrationResult, diagnostics: {} };
      },
    );
    mocks.fitSpatialColorField.mockReturnValue(acceptedSpatialField);

    await placeResultForTask(makeEditTask(), "result-url", vi.fn());

    expect(mocks.fitSpatialColorField).toHaveBeenCalledWith(
      reference,
      alignedFrame,
      registrationResult.photometric,
      expect.objectContaining({
        refPrepared: expect.objectContaining({ width: 2, height: 2 }),
        movPrepared: expect.objectContaining({ width: 32, height: 32 }),
      }),
    );
    expect(mocks.applySpatialHarmonizationToSmartObject).toHaveBeenCalledWith({
      documentId: 7,
      layerId: 42,
      bounds: expect.any(Object),
      field: acceptedSpatialField,
      globalModel: registrationResult.photometric,
    });
    expect(
      mocks.applySpatialHarmonizationToSmartObject.mock.invocationCallOrder[0],
    ).toBeLessThan(
      mocks.applyPhotometricAdjustment.mock.invocationCallOrder[0],
    );
    expect(
      mocks.applyPhotometricAdjustment.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.applyPlacementMask.mock.invocationCallOrder[0]);
  });

  it("runs color correction independently when auto alignment is disabled", async () => {
    const capturedFrame: RegistrationFrame = {
      width: 2,
      height: 2,
      components: 4,
      data: new Uint8Array(16).fill(90),
    };
    mocks.getCurrentPlacementSettings.mockReturnValue({
      autoAlignmentEnabled: false,
      colorCorrectionEnabled: true,
    });
    mocks.placementSettingsKey.mockReturnValue("no-align:color");
    mocks.captureStablePlacedLayerFrame.mockResolvedValue({
      frame: capturedFrame,
      attempts: 1,
      stable: true,
      sampledDifference: 0,
    });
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
      false,
      expect.any(Function),
      expect.objectContaining({ onMediaInspected: expect.any(Function) }),
    );
    expect(mocks.autoAlignPlacedResult).not.toHaveBeenCalled();
    expect(mocks.captureStablePlacedLayerFrame).toHaveBeenCalledWith(
      7,
      42,
      expect.any(Object),
      2,
      2,
      { inModal: true },
    );
    expect(mocks.fitPhotometricModel).toHaveBeenCalledWith(
      reference,
      capturedFrame,
      { a: 1, b: 0, tx: 0, ty: 0 },
      "auto",
      expect.objectContaining({
        refPrepared: expect.objectContaining({ width: 2, height: 2 }),
        movPrepared: expect.objectContaining({ width: 2, height: 2 }),
      }),
    );
    expect(mocks.applyPhotometricAdjustment).toHaveBeenCalledWith(
      42,
      registrationResult.photometric,
      7,
      false,
    );
    expect(mocks.applyPlacementMask).toHaveBeenCalledWith(
      42,
      expect.any(Object),
      8,
      "selection",
      7,
    );
    expect(updatePlacement).toHaveBeenLastCalledWith("task-1", {
      layerId: 42,
      selectedUrl: "result-url",
      clearPendingPlacement: true,
      lastPlacementSettingsKey: "no-align:color",
      registrationStatus: null,
      registrationResult: null,
    });
  });

  it("skips alignment and color correction completely when both switches are off", async () => {
    mocks.getCurrentPlacementSettings.mockReturnValue({
      autoAlignmentEnabled: false,
      colorCorrectionEnabled: false,
    });
    mocks.placementSettingsKey.mockReturnValue("no-align:no-color");
    const updatePlacement = vi.fn();

    await placeResultForTask(makeEditTask(), "result-url", updatePlacement);

    expect(mocks.placeImageToSelection).toHaveBeenCalledWith(
      "result-url",
      expect.any(Object),
      "prompt",
      8,
      7,
      "selection",
      undefined,
      false,
      undefined,
      expect.objectContaining({ isCancelled: expect.any(Function) }),
    );
    expect(mocks.autoAlignPlacedResult).not.toHaveBeenCalled();
    expect(mocks.captureStablePlacedLayerFrame).not.toHaveBeenCalled();
    expect(mocks.applyPhotometricAdjustment).not.toHaveBeenCalled();
    expect(updatePlacement).toHaveBeenLastCalledWith("task-1", {
      layerId: 42,
      selectedUrl: "result-url",
      clearPendingPlacement: true,
      lastPlacementSettingsKey: "no-align:no-color",
      registrationStatus: null,
      registrationResult: null,
    });
  });

  it("skips a rejected photometric model without forcing it", async () => {
    const rejectedPhotometric = {
      ...registrationResult.photometric!,
      accepted: false,
      rejectionReason: "validation improvement is too small",
    };
    mocks.autoAlignPlacedResult.mockResolvedValue({
      ...registrationResult,
      photometric: rejectedPhotometric,
    });

    await placeResultForTask(makeEditTask(), "result-url", vi.fn());

    expect(mocks.applyPhotometricAdjustment).not.toHaveBeenCalled();
  });

  it("does not update selected result or clear pending placement when placement returns null", async () => {
    mocks.placeImageToSelection.mockReset().mockResolvedValue(null);
    const updatePlacement = vi.fn();

    await expect(
      placeResultForTask(makeEditTask(), "result-url", updatePlacement),
    ).rejects.toThrow(/place generated image/i);

    expect(updatePlacement).not.toHaveBeenCalled();
  });

  it("keeps previous selection on replacement failure and allows retrying without regenerating", async () => {
    const task = makeEditTask();
    task.attachCanvas = false;
    task.registrationReference = null;
    task.resultUrls = ["url-1", "url-2"];
    task.lastPlacedLayerId = 21;
    task.currentSelectedUrl = "url-1";
    task.hasPendingPlacement = false;
    mocks.layerExists.mockReturnValue(true);
    mocks.replaceLayerContent
      .mockReset()
      .mockRejectedValueOnce(new Error("Place rejected"))
      .mockResolvedValueOnce(55);
    const updatePlacement = vi.fn(
      (
        _taskId: string,
        patch: {
          layerId?: number | null;
          selectedUrl?: string | null;
          clearPendingPlacement?: boolean;
        },
      ) => {
        if (patch.layerId !== undefined) task.lastPlacedLayerId = patch.layerId;
        if (patch.selectedUrl !== undefined) {
          task.currentSelectedUrl = patch.selectedUrl;
        }
        if (patch.clearPendingPlacement) task.hasPendingPlacement = false;
      },
    );
    mocks.getTaskStoreState.mockImplementation(() => ({
      tasks: { [task.taskId]: task },
    }));

    await expect(
      placeResultForTask(task, "url-2", updatePlacement),
    ).rejects.toThrow("Place rejected");

    expect(updatePlacement).not.toHaveBeenCalled();
    expect(task.lastPlacedLayerId).toBe(21);
    expect(task.currentSelectedUrl).toBe("url-1");

    await placeResultForTask(task, "url-2", updatePlacement);
    expect(task.lastPlacedLayerId).toBe(55);
    expect(task.currentSelectedUrl).toBe("url-2");
  });

  it("keeps erase placement pending when placeImageToSelection returns null", async () => {
    const task = makeEditTask();
    task.tabType = "erase";
    task.eraseStencilLayerId = 15;
    mocks.layerExists.mockImplementation((layerId: number) => layerId === 15);
    mocks.placeImageToSelection.mockReset().mockResolvedValue(null);
    const updatePlacement = vi.fn();

    await expect(
      placeResultForTask(task, "result-url", updatePlacement),
    ).rejects.toThrow(/place generated image/i);

    expect(updatePlacement).not.toHaveBeenCalled();
  });

  it("reconstructs erase mask from persisted eraseMask after restart/rebind or second import (3.3)", async () => {
    const eraseMask = {
      width: 2,
      height: 2,
      bounds: { left: 10, top: 20, width: 2, height: 2 },
      documentWidth: 100,
      documentHeight: 100,
      expandPixels: 4,
      data: new Uint8Array([0, 80, 200, 255]),
    };
    const task = makeEditTask();
    task.tabType = "erase";
    task.eraseStencilLayerId = null;
    task.eraseMask = eraseMask;
    mocks.placeImageToSelection.mockReset().mockResolvedValue(61);
    const updatePlacement = vi.fn();

    await placeResultForTask(task, "result-url", updatePlacement);

    expect(mocks.placeImageToSelection).toHaveBeenCalledWith(
      "result-url",
      task.selectionBounds,
      "prompt",
      8,
      7,
      "none",
      null,
      false,
      undefined,
      expect.objectContaining({
        revealMask: eraseMask,
        requireRevealMask: true,
        isCancelled: expect.any(Function),
      }),
    );
    expect(updatePlacement).toHaveBeenCalledWith("task-1", {
      layerId: 61,
      selectedUrl: "result-url",
      clearPendingPlacement: true,
    });
  });

  it("blocks unmasked erase placement when stencil and persisted eraseMask are both unavailable while keeping resultUrls intact (3.3)", async () => {
    const task = makeEditTask();
    task.tabType = "erase";
    task.eraseStencilLayerId = null;
    task.eraseMask = null;
    task.resultUrls = ["https://result.example/paid-erase.png"];
    mocks.placeImageToSelection.mockReset();
    const updatePlacement = vi.fn();

    await expect(
      placeResultForTask(task, task.resultUrls[0], updatePlacement),
    ).rejects.toThrow(/reveal mask is missing or corrupted/i);

    expect(mocks.placeImageToSelection).not.toHaveBeenCalled();
    expect(updatePlacement).not.toHaveBeenCalled();
    expect(task.resultUrls).toEqual(["https://result.example/paid-erase.png"]);
  });

  it("preserves edit registration fallback when autoAlignPlacedResult throws", async () => {
    mocks.autoAlignPlacedResult.mockRejectedValue(
      new Error("insufficient keypoints"),
    );
    const updatePlacement = vi.fn();

    await placeResultForTask(makeEditTask(), "result-url", updatePlacement);

    expect(mocks.fitLayerToRegion).toHaveBeenCalledWith(
      42,
      expect.any(Object),
      7,
    );
    expect(mocks.captureStablePlacedLayerFrame).toHaveBeenCalledWith(
      7,
      42,
      expect.any(Object),
      2,
      2,
      { inModal: true },
    );
    expect(mocks.applyPhotometricAdjustment).toHaveBeenCalledWith(
      42,
      registrationResult.photometric,
      7,
      false,
    );
    expect(mocks.applyPlacementMask).toHaveBeenCalledWith(
      42,
      expect.any(Object),
      8,
      "selection",
      7,
    );
    expect(updatePlacement).toHaveBeenNthCalledWith(1, "task-1", {
      registrationStatus: "error",
      registrationResult: null,
    });
    expect(updatePlacement).toHaveBeenLastCalledWith("task-1", {
      layerId: 42,
      selectedUrl: "result-url",
      clearPendingPlacement: true,
      lastPlacementSettingsKey: "align:color",
    });
  });

  it("still runs color correction on the baseline frame after alignment baseline rollback", async () => {
    const baselineFrame: RegistrationFrame = {
      width: 2,
      height: 2,
      components: 4,
      data: new Uint8Array(16).fill(110),
    };
    const rollbackResult = {
      ...registrationResult,
      success: false,
      diagnostics: {
        baselineRollbackApplied: true,
        captureStable: true,
        reason: "aligned render degraded below selection fit baseline",
      },
    } as RegistrationResult;
    mocks.autoAlignPlacedResult.mockImplementation(
      async (_docId, _layerId, _bounds, _ref, opts) => {
        opts?.onFinalFrame?.(baselineFrame);
        return rollbackResult;
      },
    );

    const updatePlacement = vi.fn();
    await placeResultForTask(makeEditTask(), "result-url", updatePlacement);

    // Reuses the already-stable baseline frame directly without a redundant recapture.
    expect(mocks.captureStablePlacedLayerFrame).not.toHaveBeenCalled();
    expect(mocks.fitPhotometricModel).toHaveBeenCalledWith(
      reference,
      baselineFrame,
      { a: 1, b: 0, tx: 0, ty: 0 },
      "auto",
      expect.objectContaining({
        refPrepared: expect.objectContaining({ width: 2, height: 2 }),
        movPrepared: expect.objectContaining({ width: 2, height: 2 }),
      }),
    );
    expect(mocks.applyPhotometricAdjustment).toHaveBeenCalledWith(
      42,
      registrationResult.photometric,
      7,
      false,
    );
    expect(updatePlacement).toHaveBeenNthCalledWith(1, "task-1", {
      registrationStatus: "rejected",
      registrationResult: rollbackResult,
    });
  });

  it("still runs independent color correction when global alignment is rejected without a final frame", async () => {
    const recapturedFrame: RegistrationFrame = {
      width: 2,
      height: 2,
      components: 4,
      data: new Uint8Array(16).fill(95),
    };
    mocks.autoAlignPlacedResult.mockResolvedValue({
      ...registrationResult,
      success: false,
      diagnostics: { reason: "insufficient inliers" },
    });
    mocks.captureStablePlacedLayerFrame.mockResolvedValue({
      frame: recapturedFrame,
      attempts: 2,
      stable: true,
      sampledDifference: 0,
    });

    await placeResultForTask(makeEditTask(), "result-url", vi.fn());

    expect(mocks.captureStablePlacedLayerFrame).toHaveBeenCalledWith(
      7,
      42,
      expect.any(Object),
      2,
      2,
      { inModal: true },
    );
    expect(mocks.fitPhotometricModel).toHaveBeenCalledWith(
      reference,
      recapturedFrame,
      { a: 1, b: 0, tx: 0, ty: 0 },
      "auto",
      expect.objectContaining({
        refPrepared: expect.objectContaining({ width: 2, height: 2 }),
        movPrepared: expect.objectContaining({ width: 2, height: 2 }),
      }),
    );
    expect(mocks.applyPhotometricAdjustment).toHaveBeenCalledWith(
      42,
      registrationResult.photometric,
      7,
      false,
    );
  });

  it("skips redundant color recapture when alignment capture was already unavailable for the same layer and bounds", async () => {
    mocks.autoAlignPlacedResult.mockResolvedValue(null);
    const updatePlacement = vi.fn();

    await placeResultForTask(makeEditTask(), "result-url", updatePlacement);

    expect(mocks.autoAlignPlacedResult).toHaveBeenCalledOnce();
    expect(mocks.captureStablePlacedLayerFrame).not.toHaveBeenCalled();
    expect(mocks.fitPhotometricModel).not.toHaveBeenCalled();
    expect(mocks.applyPhotometricAdjustment).not.toHaveBeenCalled();
    expect(updatePlacement).toHaveBeenNthCalledWith(1, "task-1", {
      registrationStatus: "unavailable",
      registrationResult: null,
    });
  });
  it("deduplicates concurrent identical placements while still allowing candidate switching (3.2)", async () => {
    let releaseFirst: ((id: number) => void) | undefined;
    mocks.placeImageToSelection.mockReset().mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          releaseFirst = resolve;
        }),
    ).mockResolvedValueOnce(99);
    const updatePlacement = vi.fn();
    const task = makeEditTask();

    const first = placeResultForTask(task, "result-a", updatePlacement);
    const duplicate = placeResultForTask(task, "result-a", updatePlacement);
    const candidateSwitch = placeResultForTask(task, "result-b", updatePlacement);
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf("function"));

    releaseFirst?.(42);
    await Promise.all([first, duplicate, candidateSwitch]);

    expect(mocks.placeImageToSelection).toHaveBeenCalledTimes(2);
    expect(mocks.placeImageToSelection.mock.calls[0][0]).toBe("result-a");
    expect(mocks.placeImageToSelection.mock.calls[1][0]).toBe("result-b");
  });

  it("routes ComfyUI multi-semantic outputs through placeComfyOutputs with alignment, reveal mask, and grayscale mask decoding", async () => {
    const task = makeEditTask();
    task.modelId = "comfyui:hybrid-edit";
    task.resultUrls = [
      "data:image/png;base64,EDIT",
      "data:image/png;base64,MASK",
    ];
    task.eraseMask = {
      width: 2,
      height: 2,
      bounds: { left: 20, top: 20, width: 40, height: 40 },
      documentWidth: 200,
      documentHeight: 200,
      expandPixels: 0,
      data: new Uint8Array([255, 255, 255, 255]),
    };
    task.toolResult = {
      kind: "comfyui-outputs",
      workflowId: "hybrid-edit",
      workflowName: "Hybrid Edit",
      source: { documentId: 7, width: 200, height: 200 },
      cropPlan: {
        documentWidth: 200,
        documentHeight: 200,
        selectionBounds: {
          left: 20,
          top: 20,
          right: 60,
          bottom: 60,
          width: 40,
          height: 40,
        },
        cropBounds: task.selectionBounds!,
        modelInputSize: { width: 100, height: 100 },
        featherRadius: 8,
        maskExpandPixels: 0,
      },
      outputs: [
        {
          nodeId: "9",
          resultIndex: 0,
          role: "edit_result",
          layerName: "Edited",
        },
        {
          nodeId: "10",
          resultIndex: 1,
          role: "ps_mask",
          remoteFile: {
            filename: "mask.png",
            subfolder: "",
            type: "temp",
          },
        },
      ],
    };

    const decodedMask = {
      width: 4,
      height: 4,
      data: new Uint8Array(16).fill(200),
    };
    mocks.resolveComfyGrayscaleBuffer.mockResolvedValueOnce(decodedMask);
    mocks.placeComfyOutputs.mockImplementationOnce(async (opts) => {
      await opts.finalizeEditResult?.(88, {
        documentId: 7,
        output: opts.outputs[0],
        cropPlan: opts.cropPlan,
      });
      return {
        documentId: 7,
        placed: [
          { index: 0, role: "edit_result", layerId: 88 },
          { index: 1, role: "ps_mask", appliedToLayerId: 88 },
        ],
        primaryLayerId: 88,
      };
    });

    const updatePlacement = vi.fn();
    await placeResultForTask(task, task.resultUrls[0], updatePlacement);

    expect(mocks.resolveComfyGrayscaleBuffer).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteFile: { filename: "mask.png", subfolder: "", type: "temp" },
        fallbackUrl: "data:image/png;base64,MASK",
      }),
    );
    expect(mocks.placeComfyOutputs).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: 7,
        allowedHttpOrigins: ["http://127.0.0.1:8188"],
        deferRegionPlacement: true,
        applyRevealMask: false,
        outputs: [
          expect.objectContaining({
            role: "edit_result",
            imageUrl: "data:image/png;base64,EDIT",
          }),
          expect.objectContaining({
            role: "ps_mask",
            maskBuffer: decodedMask,
          }),
        ],
      }),
    );
    expect(mocks.autoAlignPlacedResult).toHaveBeenCalled();
    expect(mocks.applyPhotometricAdjustment).toHaveBeenCalled();
    expect(mocks.applyCropStitchRevealMask).toHaveBeenCalledWith(
      88,
      expect.objectContaining({ revealMask: task.eraseMask }),
      7,
      { manageHistory: false },
    );
    expect(updatePlacement).toHaveBeenLastCalledWith(
      "task-1",
      expect.objectContaining({
        layerId: 88,
        clearPendingPlacement: true,
      }),
    );
  });

  it("skips ComfyUI reveal and placement masks in auto mode for full-canvas selections", async () => {
    const task = makeEditTask();
    task.modelId = "comfyui:full-canvas-edit";
    task.maskMode = "auto";
    task.feather = 20;
    task.documentWidth = 200;
    task.documentHeight = 200;
    task.hadUserSelection = true;
    task.isPartialSelection = false;
    const fullBounds = {
      left: 0,
      top: 0,
      right: 200,
      bottom: 200,
      width: 200,
      height: 200,
    };
    task.selectionBounds = fullBounds;
    task.eraseMask = {
      width: 2,
      height: 2,
      bounds: { left: 0, top: 0, width: 200, height: 200 },
      documentWidth: 200,
      documentHeight: 200,
      expandPixels: 0,
      data: new Uint8Array([255, 255, 255, 255]),
    };
    task.toolResult = {
      kind: "comfyui-outputs",
      workflowId: "full-canvas-edit",
      workflowName: "Full Canvas Edit",
      source: { documentId: 7, width: 200, height: 200 },
      cropPlan: {
        documentWidth: 200,
        documentHeight: 200,
        selectionBounds: fullBounds,
        cropBounds: fullBounds,
        modelInputSize: { width: 200, height: 200 },
        featherRadius: 20,
        maskExpandPixels: 0,
      },
      outputs: [
        {
          nodeId: "9",
          resultIndex: 0,
          role: "edit_result",
          layerName: "Edited",
        },
      ],
    };

    mocks.placeComfyOutputs.mockImplementationOnce(async (opts) => {
      await opts.finalizeEditResult?.(89, {
        documentId: 7,
        output: opts.outputs[0],
        cropPlan: opts.cropPlan,
      });
      return {
        documentId: 7,
        placed: [{ index: 0, role: "edit_result", layerId: 89 }],
        primaryLayerId: 89,
      };
    });

    await placeResultForTask(task, task.resultUrls[0], vi.fn());

    expect(mocks.applyCropStitchRevealMask).not.toHaveBeenCalled();
    expect(mocks.applyPlacementMask).not.toHaveBeenCalled();
    expect(mocks.placeComfyOutputs).toHaveBeenCalledWith(
      expect.objectContaining({
        applyRevealMask: false,
        outputs: [expect.objectContaining({ featherRadius: 0 })],
      }),
    );
  });

  it("skips alignment, color correction, and selection mask when the returned image has meaningful transparency or is SVG", async () => {
    mocks.placeImageToSelection.mockImplementationOnce(
      async (
        _url,
        _bounds,
        _name,
        _feather,
        _docId,
        _maskMode,
        _refLayer,
        _deferRegion,
        finalize,
        hooks,
      ) => {
        hooks?.onMediaInspected?.({
          format: "png",
          mimeType: "image/png",
          extension: "png",
          isVector: false,
          hasAlphaChannel: true,
          hasMeaningfulAlpha: true,
          width: 200,
          height: 200,
        });
        await finalize?.(42);
        return 42;
      },
    );
    const updatePlacement = vi.fn();

    await placeResultForTask(makeEditTask(), "result-transparent.png", updatePlacement);

    expect(mocks.autoAlignPlacedResult).not.toHaveBeenCalled();
    expect(mocks.applyPhotometricAdjustment).not.toHaveBeenCalled();
    expect(mocks.applyPlacementMask).not.toHaveBeenCalled();
    expect(mocks.fitLayerToRegion).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ left: 10, top: 20, width: 100, height: 100 }),
      7,
      "exact",
    );
    expect(updatePlacement).toHaveBeenCalledWith("task-1", {
      registrationStatus: null,
      registrationResult: null,
    });
    expect(updatePlacement).toHaveBeenLastCalledWith("task-1", {
      layerId: 42,
      selectedUrl: "result-transparent.png",
      clearPendingPlacement: true,
      lastPlacementSettingsKey: "align:color",
    });
  });

  it("places new-artboard tasks directly to artboards without alignment, mask, or color correction", async () => {
    mocks.layerExists.mockReturnValue(true);
    mocks.placeImageToNewArtboard.mockResolvedValue({
      documentId: 7,
      artboardId: 301,
      artboardName: "海报_9x16",
      layerId: 401,
      bounds: { left: 1100, top: 0, right: 2000, bottom: 1600, width: 900, height: 1600 },
      nativeWidth: 900,
      nativeHeight: 1600,
      exceedsPsdWarning: false,
    });
    const updatePlacement = vi.fn();
    const task: Task = {
      ...makeEditTask(),
      outputDestination: "new-artboard",
      outputAspectRatio: "9:16",
      lastPlacedArtboardId: 301,
      lastPlacedLayerId: 400,
    };
    mocks.getTaskStoreState.mockReturnValue({ tasks: { "task-1": task } });

    await placeResultForTask(task, "result-2.png", updatePlacement);

    expect(mocks.placeImageToNewArtboard).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "result-2.png",
        documentId: 7,
        ratioLabel: "9x16",
        reuseArtboardId: 301,
        replaceLayerId: 400,
      }),
    );
    expect(mocks.autoAlignPlacedResult).not.toHaveBeenCalled();
    expect(mocks.applyPhotometricAdjustment).not.toHaveBeenCalled();
    expect(mocks.applyPlacementMask).not.toHaveBeenCalled();
    expect(updatePlacement).toHaveBeenCalledWith("task-1", {
      layerId: 401,
      artboardId: 301,
      selectedUrl: "result-2.png",
      clearPendingPlacement: true,
      registrationStatus: null,
      registrationResult: null,
    });
  });

  it("spawns fresh artboards via placeResultToNewArtboard and spreads batches via spreadAllResultsToArtboards", async () => {
    mocks.placeImageToNewArtboard.mockResolvedValue({
      documentId: 7,
      artboardId: 501,
      artboardName: "新画板",
      layerId: 601,
      bounds: { left: 0, top: 0, right: 1024, bottom: 1024, width: 1024, height: 1024 },
      nativeWidth: 1024,
      nativeHeight: 1024,
      exceedsPsdWarning: false,
    });
    mocks.spreadImagesToArtboards.mockResolvedValue({
      results: [
        {
          documentId: 7,
          artboardId: 502,
          artboardName: "A_1",
          layerId: 602,
          bounds: { left: 0, top: 0, right: 1024, bottom: 1024, width: 1024, height: 1024 },
          nativeWidth: 1024,
          nativeHeight: 1024,
          exceedsPsdWarning: false,
        },
        {
          documentId: 7,
          artboardId: 503,
          artboardName: "A_2",
          layerId: 603,
          bounds: { left: 1124, top: 0, right: 2148, bottom: 1024, width: 1024, height: 1024 },
          nativeWidth: 1024,
          nativeHeight: 1024,
          exceedsPsdWarning: false,
        },
      ],
      exceedsPsdWarning: false,
    });
    const updatePlacement = vi.fn();
    const task: Task = {
      ...makeEditTask(),
      resultUrls: ["r1.png", "r2.png"],
      lastPlacedArtboardId: 301,
      lastPlacedLayerId: 400,
    };
    mocks.getTaskStoreState.mockReturnValue({ tasks: { "task-1": task } });

    await placeResultToNewArtboard(task, "r2.png", updatePlacement);
    expect(mocks.placeImageToNewArtboard).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "r2.png",
        reuseArtboardId: null,
        replaceLayerId: null,
      }),
    );

    const spread = await spreadAllResultsToArtboards(task, updatePlacement);
    expect(spread).toHaveLength(2);
    expect(updatePlacement).toHaveBeenLastCalledWith("task-1", {
      clearPendingPlacement: true,
    });
  });

  it("never triggers alignment, color correction, mask, or feather for create tasks with attachCanvas=false", async () => {
    const task = makeEditTask();
    task.tabType = "create";
    task.attachCanvas = false;
    task.maskMode = "selection";
    task.feather = 14;
    const updatePlacement = vi.fn();

    await placeResultForTask(task, "result-gen.png", updatePlacement);

    expect(mocks.placeImageToSelection).toHaveBeenCalledWith(
      "result-gen.png",
      task.selectionBounds,
      "prompt",
      0,
      7,
      "none",
      undefined,
      false,
      undefined,
      expect.objectContaining({ isCancelled: expect.any(Function) }),
    );
    expect(mocks.autoAlignPlacedResult).not.toHaveBeenCalled();
    expect(mocks.applyPhotometricAdjustment).not.toHaveBeenCalled();
  });

  it("propagates task-removal cancellation into placement so clearing a task mid-placement aborts commit", async () => {
    const task = makeEditTask();
    const storeTasks: Record<string, Task> = { [task.taskId]: task };
    mocks.getTaskStoreState.mockImplementation(() => ({ tasks: storeTasks }));

    let observedCancelledDuringPlace = false;
    mocks.placeImageToSelection.mockReset().mockImplementationOnce(
      async (...args: unknown[]) => {
        const opts = args[9] as { isCancelled?: () => boolean } | undefined;
        expect(opts?.isCancelled?.()).toBe(false);
        // Simulate user clearing the task while placement is in progress.
        delete storeTasks[task.taskId];
        observedCancelledDuringPlace = Boolean(opts?.isCancelled?.());
        if (observedCancelledDuringPlace) throw new Error("Cancelled");
        return 99;
      },
    );

    const updatePlacement = vi.fn();
    await expect(
      placeResultForTask(task, "result-url", updatePlacement),
    ).rejects.toThrow("Cancelled");
    expect(observedCancelledDuringPlace).toBe(true);
    expect(updatePlacement).not.toHaveBeenCalled();
  });

  it("auto-places the first arriving image while running, ignores subsequent arrivals, and does not block on sibling running tasks", async () => {
    const taskA = makeEditTask();
    taskA.taskId = "task-stream-a";
    taskA.status = "running";
    taskA.attachCanvas = false;
    taskA.registrationReference = null;
    taskA.resultUrls = ["https://result.example/1.png"];
    taskA.autoPlacedFirst = false;

    const siblingRunning = makeEditTask();
    siblingRunning.taskId = "task-sibling";
    siblingRunning.status = "running";

    const storeTasks: Record<string, Task> = {
      [taskA.taskId]: taskA,
      [siblingRunning.taskId]: siblingRunning,
    };
    const updatePlacement = vi.fn(
      (
        taskId: string,
        patch: { layerId?: number | null; selectedUrl?: string | null },
      ) => {
        const target = storeTasks[taskId];
        if (!target) return;
        if (patch.layerId !== undefined) target.lastPlacedLayerId = patch.layerId;
        if (patch.selectedUrl !== undefined) {
          target.currentSelectedUrl = patch.selectedUrl;
        }
      },
    );
    const markAutoPlacedFirst = vi.fn((taskId: string) => {
      const target = storeTasks[taskId];
      if (!target || target.autoPlacedFirst || target.lastPlacedLayerId != null) {
        return false;
      }
      target.autoPlacedFirst = true;
      return true;
    });
    mocks.getTaskStoreState.mockImplementation(() => ({
      tasks: storeTasks,
      updatePlacement,
      markAutoPlacedFirst,
    }));
    mocks.getActiveDocumentId.mockReturnValue(7);
    mocks.placeImageToSelection.mockReset().mockResolvedValue(101);

    const [firstPlaced, secondPlaced] = await Promise.all([
      autoPlaceFirstResultIfActive(taskA.taskId, "https://result.example/1.png"),
      autoPlaceFirstResultIfActive(taskA.taskId, "https://result.example/2.png"),
    ]);

    expect(firstPlaced).toBe(true);
    expect(secondPlaced).toBe(false);
    expect(mocks.placeImageToSelection).toHaveBeenCalledTimes(1);
    expect(mocks.placeImageToSelection.mock.calls[0][0]).toBe(
      "https://result.example/1.png",
    );
    expect(taskA.lastPlacedLayerId).toBe(101);
    expect(taskA.currentSelectedUrl).toBe("https://result.example/1.png");
  });

  it("auto-places new-document tasks with no source document and swaps results inside the created document", async () => {
    const task: Task = {
      ...makeEditTask(),
      documentId: -1,
      isOpen: false,
      attachCanvas: false,
      outputDestination: "new-document",
    };
    const updatePlacement = vi.fn(
      (
        _id: string,
        patch: { layerId?: number | null; placedDocumentId?: number },
      ) => {
        task.lastPlacedLayerId = patch.layerId ?? null;
        task.placedDocumentId = patch.placedDocumentId;
      },
    );
    mocks.getTaskStoreState.mockImplementation(() => ({
      tasks: { "task-1": task },
      updatePlacement,
      markAutoPlacedFirst: () => true,
    }));
    mocks.getActiveDocumentId.mockReturnValue(null);
    mocks.layerExists.mockReturnValue(true);
    mocks.placeImageToNewDocument
      .mockReset()
      .mockResolvedValueOnce({ documentId: 90, layerId: 5 })
      .mockResolvedValueOnce({ documentId: 90, layerId: 6 });

    expect(await autoPlaceFirstResultIfActive("task-1", "1.png")).toBe(true);
    await placeResultForTask(task, "2.png", updatePlacement);

    expect(mocks.placeImageToNewDocument).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ reuseDocumentId: null, replaceLayerId: null }),
    );
    expect(mocks.placeImageToNewDocument).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ reuseDocumentId: 90, replaceLayerId: 5 }),
    );
    expect(mocks.layerExists).toHaveBeenCalledWith(5, 90);
  });

  it("serializes placements across distinct tasks through globalPlacementChain", async () => {
    const taskA = makeEditTask();
    taskA.taskId = "task-a";
    taskA.attachCanvas = false;
    taskA.registrationReference = null;
    const taskB = makeEditTask();
    taskB.taskId = "task-b";
    taskB.attachCanvas = false;
    taskB.registrationReference = null;

    const order: string[] = [];
    let releaseFirst: ((id: number) => void) | undefined;
    mocks.placeImageToSelection
      .mockReset()
      .mockImplementationOnce((url: string) => {
        order.push(`start:${url}`);
        return new Promise<number>((resolve) => {
          releaseFirst = (id) => {
            order.push(`end:${url}`);
            resolve(id);
          };
        });
      })
      .mockImplementationOnce(async (url: string) => {
        order.push(`start:${url}`);
        order.push(`end:${url}`);
        return 202;
      });

    const pA = placeResultForTask(taskA, "url-a", vi.fn());
    const pB = placeResultForTask(taskB, "url-b", vi.fn());
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf("function"));
    expect(order).toEqual(["start:url-a"]);

    releaseFirst?.(101);
    await Promise.all([pA, pB]);
    expect(order).toEqual([
      "start:url-a",
      "end:url-a",
      "start:url-b",
      "end:url-b",
    ]);
  });

  it("replaces ComfyUI multi-batch visual results in-place using targetResultIndex and replaceLayerId", async () => {
    mocks.layerExists.mockReturnValue(true);
    const task = makeEditTask();
    task.attachCanvas = false;
    task.registrationReference = null;
    task.modelId = "comfyui:flux-batch";
    task.lastPlacedLayerId = 77;
    task.currentSelectedUrl = "data:image/png;base64,ONE";
    task.resultUrls = [
      "data:image/png;base64,ONE",
      "data:image/png;base64,TWO",
      "data:image/png;base64,THREE",
    ];
    task.toolResult = {
      kind: "comfyui-outputs",
      workflowId: "flux-batch",
      workflowName: "Flux Batch",
      source: { documentId: 7, width: 200, height: 200 },
      outputs: [
        { nodeId: "9", resultIndex: 0, role: "generated_layer" },
        { nodeId: "9", resultIndex: 1, role: "generated_layer" },
        { nodeId: "9", resultIndex: 2, role: "generated_layer" },
      ],
    };

    mocks.placeComfyOutputs.mockResolvedValueOnce({
      documentId: 7,
      placed: [{ index: 1, role: "generated_layer", layerId: 88 }],
      primaryLayerId: 88,
    });

    const updatePlacement = vi.fn();
    await placeComfyTaskResult(task, updatePlacement, {
      selectedUrl: "data:image/png;base64,TWO",
      urlIndex: 1,
    });

    expect(mocks.placeComfyOutputs).toHaveBeenCalledWith(
      expect.objectContaining({
        replaceLayerId: 77,
        targetResultIndex: 1,
        outputs: expect.arrayContaining([
          expect.objectContaining({ resultIndex: 0 }),
          expect.objectContaining({ resultIndex: 1 }),
          expect.objectContaining({ resultIndex: 2 }),
        ]),
      }),
    );
    expect(updatePlacement).toHaveBeenLastCalledWith(
      "task-1",
      expect.objectContaining({
        layerId: 88,
        selectedUrl: "data:image/png;base64,TWO",
        clearPendingPlacement: true,
      }),
    );
  });

  it("places explicit cross-ratio results on current canvas with contain fitMode and skips alignment post-process", async () => {
    const task = makeEditTask();
    task.attachCanvas = false;
    task.registrationReference = null;
    task.outputDestination = "current";
    task.outputAspectRatio = "9:16";
    task.selectionBounds = {
      left: 0,
      top: 0,
      right: 1280,
      bottom: 768,
      width: 1280,
      height: 768,
    };

    mocks.placeImageToSelection.mockResolvedValueOnce(91);
    const updatePlacement = vi.fn();
    await placeResultForTask(task, "data:image/png;base64,PORTRAIT", updatePlacement);

    expect(mocks.placeImageToSelection).toHaveBeenCalledWith(
      "data:image/png;base64,PORTRAIT",
      task.selectionBounds,
      task.prompt,
      0,
      task.documentId,
      "none",
      undefined,
      false,
      undefined,
      expect.objectContaining({ fitMode: "contain" }),
    );
  });

  it("forces maskMode to none and feather to 0 when placing text-to-image inside a partial selection", async () => {
    const task = makeEditTask();
    task.attachCanvas = false;
    task.registrationReference = null;
    task.maskMode = "auto";
    task.feather = 25;
    task.outputDestination = "current";
    task.selectionBounds = {
      left: 120,
      top: 80,
      right: 520,
      bottom: 480,
      width: 400,
      height: 400,
    };
    task.documentWidth = 1280;
    task.documentHeight = 768;
    task.hadUserSelection = true;
    task.isPartialSelection = true;

    mocks.placeImageToSelection.mockResolvedValueOnce(92);
    const updatePlacement = vi.fn();
    await placeResultForTask(task, "data:image/png;base64,T2I_BOX", updatePlacement);

    expect(mocks.placeImageToSelection).toHaveBeenCalledWith(
      "data:image/png;base64,T2I_BOX",
      task.selectionBounds,
      task.prompt,
      0,
      task.documentId,
      "none",
      undefined,
      false,
      undefined,
      expect.objectContaining({ isCancelled: expect.any(Function) }),
    );
  });

  it("traces first streaming auto-placement without retry, records failure reason/stack, and marks subsequent manual placement as retry", async () => {
    const task: Task = {
      ...makeEditTask(),
      taskId: "auto-fail-1",
      documentId: -1,
      isOpen: false,
      status: "running",
      hasPendingPlacement: false,
      lastPlacedLayerId: null,
      outputDestination: "new-document",
      resultUrls: ["data:image/png;base64,AUTO_IMG"],
      autoPlacedFirst: false,
    };
    const updatePlacement = vi.fn();
    mocks.getTaskStoreState.mockReturnValue({
      tasks: { [task.taskId]: task },
      updatePlacement,
      markAutoPlacedFirst: () => {
        if (task.autoPlacedFirst) return false;
        task.autoPlacedFirst = true;
        return true;
      },
    });
    mocks.placeImageToNewDocument.mockRejectedValueOnce(
      new Error("未连接 Photoshop"),
    );

    await expect(
      autoPlaceFirstResultIfActive(task.taskId, task.resultUrls[0]),
    ).rejects.toThrow("未连接 Photoshop");

    const callsAfterAuto = mocks.recordTaskTrace.mock.calls.filter(
      ([id]) => id === task.taskId,
    );
    expect(callsAfterAuto.map(([, stage, opts]) => `${stage}:${opts?.detail}`)).toEqual([
      "place:auto:start",
      "place:auto:failed",
    ]);
    const failOpts = callsAfterAuto[1]?.[2];
    expect(failOpts?.patch?.lastPlacementStatus).toBe("failed");
    expect(failOpts?.patch?.lastPlacementError).toContain("未连接 Photoshop");
    expect(failOpts?.patch?.lastPlacementStack).toBeTruthy();

    // Simulate store persisting the failed placement patch, then user manually retries.
    task.status = "completed";
    task.hasPendingPlacement = true;
    task.diagnostics = {
      totalEvents: 2,
      droppedEvents: 0,
      events: [],
      ...failOpts?.patch,
    };
    mocks.recordTaskTrace.mockClear();
    mocks.placeImageToNewDocument.mockResolvedValueOnce({
      documentId: 20,
      layerId: 30,
    });

    await placeResultForTask(task, task.resultUrls[0], updatePlacement);

    const callsAfterRetry = mocks.recordTaskTrace.mock.calls.filter(
      ([id]) => id === task.taskId,
    );
    expect(callsAfterRetry.map(([, stage, opts]) => `${stage}:${opts?.detail}`)).toEqual([
      "retry:place",
      "place:manual:start",
      "place:manual:ok",
    ]);
    expect(callsAfterRetry[2]?.[2]?.patch?.lastPlacementStatus).toBe("succeeded");
  });

  it("traces new-artboard and ComfyUI placement failures with reason and stack", async () => {
    const task = makeEditTask();
    task.taskId = "artboard-fail-1";
    task.isOpen = true;
    const updatePlacement = vi.fn();
    mocks.getTaskStoreState.mockReturnValue({
      tasks: { [task.taskId]: task },
      updatePlacement,
    });
    mocks.placeImageToNewArtboard.mockRejectedValueOnce(
      new Error("Artboard create failed"),
    );

    await expect(
      placeResultToNewArtboard(task, "data:image/png;base64,AB", updatePlacement),
    ).rejects.toThrow("Artboard create failed");

    const artboardCalls = mocks.recordTaskTrace.mock.calls.filter(
      ([id]) => id === task.taskId,
    );
    expect(artboardCalls.map(([, stage, opts]) => `${stage}:${opts?.detail}`)).toEqual([
      "place:new_artboard:start",
      "place:new_artboard:failed",
    ]);
    expect(artboardCalls[1]?.[2]?.patch?.lastPlacementStatus).toBe("failed");

    mocks.recordTaskTrace.mockClear();
    const comfyTask: Task = {
      ...makeEditTask(),
      taskId: "comfy-fail-1",
      modelId: "comfyui:flux",
      resultUrls: ["data:image/png;base64,CF"],
      toolResult: {
        kind: "comfyui-outputs",
        workflowId: "flux",
        workflowName: "Flux",
        source: { documentId: 7, width: 100, height: 100 },
        outputs: [{ nodeId: "9", resultIndex: 0, role: "generated_layer" }],
      },
    };
    mocks.getTaskStoreState.mockReturnValue({
      tasks: { [comfyTask.taskId]: comfyTask },
      updatePlacement,
    });
    mocks.placeComfyOutputs.mockRejectedValueOnce(new Error("未连接 Photoshop"));

    await expect(
      placeComfyTaskResult(comfyTask, updatePlacement),
    ).rejects.toThrow("未连接 Photoshop");

    const comfyCalls = mocks.recordTaskTrace.mock.calls.filter(
      ([id]) => id === comfyTask.taskId,
    );
    expect(comfyCalls.map(([, stage, opts]) => `${stage}:${opts?.detail}`)).toEqual([
      "place:comfy:start",
      "place:comfy:failed",
    ]);
    expect(comfyCalls[1]?.[2]?.patch?.lastPlacementStatus).toBe("failed");
  });
});
