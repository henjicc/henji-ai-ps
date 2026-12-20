import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RegistrationFrame,
  RegistrationResult,
} from "../../core/registration";

const mocks = vi.hoisted(() => ({
  fitLayerToRegion: vi.fn(),
  transformLayerByRegistration: vi.fn(),
  captureStablePlacedLayerFrame: vi.fn(),
  registerImages: vi.fn(),
  refineResidualTranslation: vi.fn(),
  estimateLocalDeformation: vi.fn(),
  estimateDenseOpticalFlow: vi.fn(),
  buildStructuralImage: vi.fn(),
  localDeformationStructuralScore: vi.fn(),
  detectChangeMask: vi.fn(),
  createUnchangedRegistrationFrames: vi.fn(),
  scaleLocalDeformation: vi.fn(),
  warpPixelsByOpticalFlow: vi.fn(),
  applySmartObjectLocalWarp: vi.fn(),
  resetSmartObjectTransform: vi.fn(),
  applyOpticalFlowWarpToSmartObject: vi.fn(),
  refineRegistrationUsingUnchangedRegions: vi.fn(),
}));

vi.mock("../../photoshop/commands/layer", () => ({
  fitLayerToRegion: mocks.fitLayerToRegion,
  transformLayerByRegistration: mocks.transformLayerByRegistration,
}));

vi.mock("../../photoshop/queries/registration", () => ({
  captureStablePlacedLayerFrame: mocks.captureStablePlacedLayerFrame,
}));

vi.mock("../../photoshop/commands/local-warp", () => ({
  applySmartObjectLocalWarp: mocks.applySmartObjectLocalWarp,
  resetSmartObjectTransform: mocks.resetSmartObjectTransform,
}));

vi.mock("../../photoshop/commands/optical-flow-warp", () => ({
  applyOpticalFlowWarpToSmartObject: mocks.applyOpticalFlowWarpToSmartObject,
}));

vi.mock("../../core/registration", () => ({
  registerImages: mocks.registerImages,
  refineResidualTranslation: mocks.refineResidualTranslation,
  estimateLocalDeformation: mocks.estimateLocalDeformation,
  estimateDenseOpticalFlow: mocks.estimateDenseOpticalFlow,
  buildStructuralImage: mocks.buildStructuralImage,
  localDeformationStructuralScore: mocks.localDeformationStructuralScore,
  detectChangeMask: mocks.detectChangeMask,
  createUnchangedRegistrationFrames: mocks.createUnchangedRegistrationFrames,
  scaleLocalDeformation: mocks.scaleLocalDeformation,
  warpPixelsByOpticalFlow: mocks.warpPixelsByOpticalFlow,
}));

vi.mock("./selective-composite", () => ({
  refineRegistrationUsingUnchangedRegions:
    mocks.refineRegistrationUsingUnchangedRegions,
}));

import { autoAlignPlacedResult } from "./auto-align-result";

const reference: RegistrationFrame = {
  width: 480,
  height: 640,
  components: 3,
  data: new Uint8Array(480 * 640 * 3),
};

const registration = {
  success: true,
  transform: { a: 1, b: 0, tx: 0.25, ty: -0.5 },
  diagnostics: {},
} as RegistrationResult;

describe("automatic result alignment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fitLayerToRegion.mockResolvedValue(undefined);
    mocks.captureStablePlacedLayerFrame.mockResolvedValue({
      frame: reference,
      attempts: 2,
      stable: true,
      sampledDifference: 0,
    });
    mocks.registerImages.mockReturnValue({ ...registration, diagnostics: {} });
    mocks.refineRegistrationUsingUnchangedRegions.mockImplementation(
      (_reference, _moving, initial) => ({
        result: initial,
        preliminaryMask: null,
        diagnostics: {
          attempted: false,
          applied: false,
          preliminaryReliable: false,
          preliminaryMaskFraction: 0,
          reason: "test",
        },
      }),
    );
    mocks.refineResidualTranslation.mockReturnValue({
      transform: { a: 1, b: 0, tx: 0, ty: 0 },
      scoreBefore: 0.9,
      scoreAfter: 0.9,
      iterations: 20,
      converged: true,
    });
    mocks.transformLayerByRegistration.mockResolvedValue(undefined);
    mocks.applySmartObjectLocalWarp.mockResolvedValue(undefined);
    mocks.resetSmartObjectTransform.mockResolvedValue(undefined);
    mocks.applyOpticalFlowWarpToSmartObject.mockResolvedValue(false);
    mocks.estimateDenseOpticalFlow.mockReturnValue(null);
    mocks.buildStructuralImage.mockImplementation((f: RegistrationFrame) => ({
      width: f.width,
      height: f.height,
      gx: new Float32Array(1),
      gy: new Float32Array(1),
      mag: new Float32Array(1),
      validMask: f.validMask,
    }));
    mocks.warpPixelsByOpticalFlow.mockImplementation(
      (data: Uint8Array) => new Uint8Array(data),
    );
    mocks.localDeformationStructuralScore.mockReturnValue(0.92);
    mocks.detectChangeMask.mockReturnValue({
      width: reference.width,
      height: reference.height,
      data: new Uint8Array(reference.width * reference.height),
      diagnostics: {
        reliable: false,
        maskFraction: 0,
        fallbackReason: "no-coherent-change-region",
      },
    });
    mocks.scaleLocalDeformation.mockImplementation(
      (deformation) => deformation,
    );
    mocks.estimateLocalDeformation.mockReturnValue({
      success: true,
      columns: 4,
      rows: 4,
      points: Array.from({ length: 16 }, (_, index) => ({
        u: (index % 4) / 3,
        v: Math.floor(index / 4) / 3,
        dx: 0.25,
        dy: -0.125,
        score: 0.9,
        zeroScore: 0.89,
        texture: 0.1,
        validFraction: 1,
        accepted: true,
      })),
      acceptedPoints: 16,
      coverage: 1,
      scoreBefore: 0.9,
      scoreAfter: 0.91,
      scoreGain: 0.01,
      maxDisplacement: 0.28,
      roughness: 0,
      removedTranslationX: 0,
      removedTranslationY: 0,
      removedScaleX: 0,
      removedScaleY: 0,
    });
  });

  it("fits the placed layer before sampling the same document-space frame as the lab", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 1410,
      bottom: 2120,
      width: 1400,
      height: 2100,
    };

    await autoAlignPlacedResult(7, 42, bounds, reference);

    expect(mocks.captureStablePlacedLayerFrame).toHaveBeenCalledWith(
      7,
      42,
      bounds,
      480,
      640,
    );
    expect(mocks.fitLayerToRegion.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.captureStablePlacedLayerFrame.mock.invocationCallOrder[0],
    );
    expect(
      mocks.captureStablePlacedLayerFrame.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.registerImages.mock.invocationCallOrder[0]);
    expect(mocks.registerImages.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.transformLayerByRegistration.mock.invocationCallOrder[0],
    );
    expect(mocks.registerImages).toHaveBeenCalledWith(reference, reference, {
      computePhotometric: false,
    });
  });

  it("measures, applies, and verifies a safe residual translation", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 1410,
      bottom: 2120,
      width: 1400,
      height: 2100,
    };
    mocks.refineResidualTranslation
      .mockReturnValueOnce({
        transform: { a: 1, b: 0, tx: 0.25, ty: -0.125 },
        scoreBefore: 0.9,
        scoreAfter: 0.902,
        iterations: 30,
        converged: true,
      })
      .mockReturnValueOnce({
        transform: { a: 1, b: 0, tx: 0.03125, ty: 0 },
        scoreBefore: 0.902,
        scoreAfter: 0.9021,
        iterations: 20,
        converged: true,
      });

    const result = await autoAlignPlacedResult(7, 42, bounds, reference, {
      verifyAfterApply: true,
    });

    expect(mocks.captureStablePlacedLayerFrame).toHaveBeenCalledTimes(3);
    expect(mocks.transformLayerByRegistration).toHaveBeenCalledTimes(2);
    expect(mocks.transformLayerByRegistration).toHaveBeenNthCalledWith(
      2,
      42,
      { a: 1, b: 0, tx: 0.25, ty: -0.125 },
      reference,
      bounds,
      7,
    );
    expect(result?.diagnostics.postVerificationApplied).toBe(true);
    expect(result?.diagnostics.postVerificationFinalTranslationX).toBe(0.03125);
    expect(mocks.registerImages).toHaveBeenCalledWith(reference, reference, {
      computePhotometric: false,
    });
  });

  it("rolls back a micro-adjustment that does not improve the captured result", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 1410,
      bottom: 2120,
      width: 1400,
      height: 2100,
    };
    mocks.refineResidualTranslation
      .mockReturnValueOnce({
        transform: { a: 1, b: 0, tx: 0.25, ty: -0.125 },
        scoreBefore: 0.9,
        scoreAfter: 0.902,
        iterations: 30,
        converged: true,
      })
      .mockReturnValueOnce({
        transform: { a: 1, b: 0, tx: -0.25, ty: 0.125 },
        scoreBefore: 0.899,
        scoreAfter: 0.901,
        iterations: 20,
        converged: true,
      });

    const result = await autoAlignPlacedResult(7, 42, bounds, reference, {
      verifyAfterApply: true,
    });

    expect(mocks.transformLayerByRegistration).toHaveBeenCalledTimes(3);
    expect(mocks.transformLayerByRegistration).toHaveBeenNthCalledWith(
      3,
      42,
      { a: 1, b: 0, tx: -0.25, ty: 0.125 },
      reference,
      bounds,
      7,
    );
    expect(result?.diagnostics.postVerificationApplied).toBe(false);
    expect(result?.diagnostics.postVerificationReason).toBe(
      "applied micro-adjustment did not improve actual result",
    );
  });

  it("applies and verifies a reliable local deformation field", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 1410,
      bottom: 2120,
      width: 1400,
      height: 2100,
    };

    const result = await autoAlignPlacedResult(7, 42, bounds, reference, {
      localDeformationEnabled: true,
    });

    expect(mocks.applySmartObjectLocalWarp).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ success: true }),
      reference,
      7,
      bounds,
    );
    expect(mocks.resetSmartObjectTransform).not.toHaveBeenCalled();
    expect(result?.diagnostics.localDeformationApplied).toBe(true);
  });

  it("applies a safer registration candidate estimated only from unchanged regions", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 1410,
      bottom: 2120,
      width: 1400,
      height: 2100,
    };
    const refined = {
      ...registration,
      transform: { a: 1.001, b: 0, tx: -0.25, ty: 0.125 },
      diagnostics: {},
    } as RegistrationResult;
    mocks.refineRegistrationUsingUnchangedRegions.mockReturnValue({
      result: refined,
      preliminaryMask: {},
      diagnostics: {
        attempted: true,
        applied: true,
        preliminaryReliable: true,
        preliminaryMaskFraction: 0.2,
        retainedFraction: 0.8,
        scoreBefore: 0.9,
        scoreAfter: 0.91,
        scoreGain: 0.01,
      },
    });

    const result = await autoAlignPlacedResult(7, 42, bounds, reference, {
      automaticMaskEnabled: true,
    });

    expect(mocks.refineRegistrationUsingUnchangedRegions).toHaveBeenCalled();
    expect(mocks.transformLayerByRegistration).toHaveBeenCalledWith(
      42,
      refined.transform,
      reference,
      bounds,
      7,
    );
    expect(result?.diagnostics.changeAwareRefinementApplied).toBe(true);
    expect(result?.diagnostics.changeAwareScoreGain).toBeCloseTo(0.01);
  });

  it("estimates local deformation only from pixels outside a reliable change mask", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 1410,
      bottom: 2120,
      width: 1400,
      height: 2100,
    };
    const validMask = new Uint8Array(reference.width * reference.height).fill(
      255,
    );
    const maskedReference = { ...reference, validMask };
    const maskedMoving = { ...reference, validMask };
    mocks.detectChangeMask.mockReturnValue({
      width: reference.width,
      height: reference.height,
      data: new Uint8Array(reference.width * reference.height),
      diagnostics: { reliable: true, maskFraction: 0.2 },
    });
    mocks.createUnchangedRegistrationFrames.mockReturnValue({
      reference: maskedReference,
      moving: maskedMoving,
      retainedFraction: 0.8,
    });

    const result = await autoAlignPlacedResult(7, 42, bounds, reference, {
      localDeformationEnabled: true,
    });

    expect(mocks.estimateLocalDeformation).toHaveBeenCalledWith(
      maskedReference,
      maskedMoving,
      expect.objectContaining({
        referenceStructural: expect.objectContaining({ width: 480, height: 640 }),
        movingStructural: expect.objectContaining({ width: 480, height: 640 }),
      }),
    );
    expect(result?.diagnostics.localDeformationMaskFraction).toBe(0.2);
    expect(result?.diagnostics.localDeformationRetainedFraction).toBe(0.8);
  });

  it("retries a conservative half-strength warp when the full field overshoots", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 1410,
      bottom: 2120,
      width: 1400,
      height: 2100,
    };
    mocks.localDeformationStructuralScore
      .mockReturnValueOnce(0.9)
      .mockReturnValueOnce(0.899)
      .mockReturnValueOnce(0.905);

    const result = await autoAlignPlacedResult(7, 42, bounds, reference, {
      localDeformationEnabled: true,
    });

    expect(mocks.applySmartObjectLocalWarp).toHaveBeenCalledTimes(2);
    expect(mocks.resetSmartObjectTransform).toHaveBeenCalledTimes(1);
    expect(result?.diagnostics.localDeformationApplied).toBe(true);
    expect(result?.diagnostics.localDeformationAppliedScale).toBe(0.5);
  });

  it("skips local deformation when global alignment already meets structural precision", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 1410,
      bottom: 2120,
      width: 1400,
      height: 2100,
    };
    const onFinalFrame = vi.fn();
    mocks.localDeformationStructuralScore.mockReturnValue(0.985);

    const result = await autoAlignPlacedResult(7, 42, bounds, reference, {
      localDeformationEnabled: true,
      verifyAfterApply: true,
      onFinalFrame,
    });

    expect(mocks.estimateLocalDeformation).not.toHaveBeenCalled();
    expect(mocks.applySmartObjectLocalWarp).not.toHaveBeenCalled();
    expect(result?.diagnostics.localDeformationApplied).toBe(false);
    expect(result?.diagnostics.localDeformationReason).toContain(
      "structural precision",
    );
    // Reuses the baseline capture inside post-apply verification instead of recapturing.
    expect(mocks.captureStablePlacedLayerFrame).toHaveBeenCalledTimes(2);
    // Shares the cached changeMask & structural score across LocalDeform, Rollback, and OpticalFlow.
    expect(mocks.detectChangeMask).toHaveBeenCalledTimes(1);
    expect(mocks.estimateDenseOpticalFlow).not.toHaveBeenCalled();
    expect(onFinalFrame).toHaveBeenCalledWith(reference);
  });

  it("triggers change-aware refinement automatically when edited area is substantial", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 1410,
      bottom: 2120,
      width: 1400,
      height: 2100,
    };
    mocks.registerImages.mockReturnValue({
      ...registration,
      diagnostics: { changedFraction: 0.25 },
    });

    await autoAlignPlacedResult(7, 42, bounds, reference, {
      automaticMaskEnabled: false,
    });

    expect(mocks.refineRegistrationUsingUnchangedRegions).toHaveBeenCalled();
  });

  it("resets the smart object and restores global alignment when actual warp is worse", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 1410,
      bottom: 2120,
      width: 1400,
      height: 2100,
    };
    mocks.localDeformationStructuralScore.mockReturnValue(0.899);

    const result = await autoAlignPlacedResult(7, 42, bounds, reference, {
      localDeformationEnabled: true,
    });

    expect(mocks.resetSmartObjectTransform).toHaveBeenCalledWith(42, 7);
    expect(mocks.fitLayerToRegion).toHaveBeenCalledTimes(4);
    expect(mocks.transformLayerByRegistration).toHaveBeenCalledTimes(4);
    expect(result?.diagnostics.localDeformationApplied).toBe(false);
    expect(result?.diagnostics.localDeformationReason).toContain(
      "no tested local warp amplitude improved",
    );
  });

  it("triggers change-aware refinement for realistic localized edits (changedFraction >= 0.01)", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 1410,
      bottom: 2120,
      width: 1400,
      height: 2100,
    };
    mocks.registerImages.mockReturnValue({
      ...registration,
      diagnostics: { changedFraction: 0.02 },
    });

    await autoAlignPlacedResult(7, 42, bounds, reference, {
      automaticMaskEnabled: false,
    });

    expect(mocks.refineRegistrationUsingUnchangedRegions).toHaveBeenCalled();
  });

  it("rolls back cleanly to selection-fit baseline when aligned render degrades below baseline", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 1410,
      bottom: 2120,
      width: 1400,
      height: 2100,
    };
    const baselineFrame: RegistrationFrame = {
      ...reference,
      data: new Uint8Array(reference.data.length).fill(10),
    };
    const degradedFrame: RegistrationFrame = {
      ...reference,
      data: new Uint8Array(reference.data.length).fill(20),
    };
    mocks.captureStablePlacedLayerFrame
      .mockResolvedValueOnce({
        frame: baselineFrame,
        attempts: 1,
        stable: true,
        sampledDifference: 0,
      })
      .mockResolvedValueOnce({
        frame: degradedFrame,
        attempts: 1,
        stable: true,
        sampledDifference: 0,
      });
    // Baseline check calls localDeformationStructuralScore(aligned) then (baseline).
    mocks.localDeformationStructuralScore
      .mockReturnValueOnce(0.81)
      .mockReturnValueOnce(0.92);
    const onFinalFrame = vi.fn();

    const result = await autoAlignPlacedResult(7, 42, bounds, reference, {
      verifyAfterApply: true,
      localDeformationEnabled: false,
      onFinalFrame,
    });

    expect(result?.success).toBe(false);
    expect(result?.diagnostics.baselineRollbackApplied).toBe(true);
    expect(result?.diagnostics.reason).toContain("selection fit baseline");
    expect(mocks.resetSmartObjectTransform).toHaveBeenCalledWith(42, 7);
    expect(mocks.fitLayerToRegion).toHaveBeenCalledTimes(2);
    expect(mocks.applyOpticalFlowWarpToSmartObject).not.toHaveBeenCalled();
    expect(onFinalFrame).toHaveBeenCalledWith(baselineFrame);
  });

  it("applies Layer 4 dense optical flow when residual local drift remains and passes the fresh frame downstream", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 1410,
      bottom: 2120,
      width: 1400,
      height: 2100,
    };
    const postFlowFrame: RegistrationFrame = {
      ...reference,
      data: new Uint8Array(reference.data.length).fill(77),
    };
    const flowField = {
      gridWidth: 16,
      gridHeight: 16,
      frameWidth: 480,
      frameHeight: 640,
      displacements: new Float32Array(16 * 16 * 2),
      accepted: true,
      acceptedAnchors: 80,
      anchoredFraction: 0.7,
      anchoredSides: 4,
      maxDisplacement: 1.5,
      minJacobianDet: 0.88,
      scoreBefore: 0.91,
      scoreAfter: 0.955,
      heldOutErrorBefore: 1.2,
      heldOutErrorAfter: 0.3,
    };
    mocks.estimateDenseOpticalFlow.mockReturnValue(flowField);
    mocks.applyOpticalFlowWarpToSmartObject.mockResolvedValue(true);
    mocks.captureStablePlacedLayerFrame
      .mockResolvedValueOnce({ frame: reference, attempts: 1, stable: true, sampledDifference: 0 })
      .mockResolvedValueOnce({ frame: reference, attempts: 1, stable: true, sampledDifference: 0 })
      .mockResolvedValueOnce({ frame: reference, attempts: 1, stable: true, sampledDifference: 0 })
      .mockResolvedValueOnce({ frame: postFlowFrame, attempts: 1, stable: true, sampledDifference: 0 });
    const onFinalFrame = vi.fn();

    const result = await autoAlignPlacedResult(7, 42, bounds, reference, {
      localDeformationEnabled: true,
      onFinalFrame,
    });

    expect(result?.success).toBe(true);
    expect(result?.diagnostics.opticalFlowApplied).toBe(true);
    expect(result?.diagnostics.opticalFlowMinJacobianDet).toBe(0.88);
    expect(mocks.applyOpticalFlowWarpToSmartObject).toHaveBeenCalledWith({
      documentId: 7,
      layerId: 42,
      bounds,
      field: flowField,
    });
    expect(onFinalFrame).toHaveBeenCalledWith(postFlowFrame);
  });
});
