import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChangeMaskResult,
  RegistrationFrame,
  RegistrationResult,
} from "../../core/registration";

const mocks = vi.hoisted(() => ({
  detectChangeMask: vi.fn(),
  createUnchangedRegistrationFrames: vi.fn(),
  evaluateRegistrationStructuralScore: vi.fn(),
  registerImages: vi.fn(),
  applyAutomaticChangeMask: vi.fn(),
  captureStablePlacedLayerFrame: vi.fn(),
}));

vi.mock("../../core/registration", () => ({
  detectChangeMask: mocks.detectChangeMask,
  createUnchangedRegistrationFrames: mocks.createUnchangedRegistrationFrames,
  evaluateRegistrationStructuralScore:
    mocks.evaluateRegistrationStructuralScore,
  registerImages: mocks.registerImages,
}));

vi.mock("../../photoshop/commands/change-mask", () => ({
  applyAutomaticChangeMask: mocks.applyAutomaticChangeMask,
}));

vi.mock("../../photoshop/queries/registration", () => ({
  captureStablePlacedLayerFrame: mocks.captureStablePlacedLayerFrame,
}));

import {
  applyVerifiedSelectiveComposite,
  detectVerifiedSelectiveComposite,
  refineRegistrationUsingUnchangedRegions,
} from "./selective-composite";

const frame: RegistrationFrame = {
  width: 100,
  height: 80,
  components: 3,
  data: new Uint8Array(100 * 80 * 3),
};

const initial = {
  success: true,
  model: "similarity",
  transform: { a: 1, b: 0, tx: 2, ty: -1 },
  confidence: 0.8,
  diagnostics: {},
} as RegistrationResult;

const mask = {
  width: 100,
  height: 80,
  data: new Uint8Array(100 * 80),
  diagnostics: {
    reliable: true,
    maskFraction: 0.2,
    rawChangedFraction: 0.15,
    confidence: 0.8,
    selectedRegions: 1,
    regionAreas: [1200],
    borderFraction: 0.05,
    threshold: 18,
    photometric: { rmse: 4 },
  },
} as ChangeMaskResult;

describe("selective compositing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.detectChangeMask.mockReturnValue(mask);
    mocks.createUnchangedRegistrationFrames.mockReturnValue({
      reference: frame,
      moving: frame,
      retainedFraction: 0.8,
    });
    mocks.registerImages.mockReturnValue({
      ...initial,
      transform: { a: 1.001, b: 0, tx: 1.5, ty: -0.5 },
      diagnostics: {},
    });
    mocks.evaluateRegistrationStructuralScore
      .mockReturnValueOnce({ score: 0.9, changedFraction: 0.1 })
      .mockReturnValueOnce({ score: 0.91, changedFraction: 0.09 });
    mocks.captureStablePlacedLayerFrame.mockResolvedValue({
      frame,
      attempts: 2,
      stable: true,
      sampledDifference: 0,
    });
    mocks.applyAutomaticChangeMask.mockResolvedValue(undefined);
  });

  it("keeps a second registration candidate that improves unchanged regions", () => {
    const refined = refineRegistrationUsingUnchangedRegions(
      frame,
      frame,
      initial,
      {},
    );

    expect(refined.diagnostics.applied).toBe(true);
    expect(refined.diagnostics.scoreGain).toBeCloseTo(0.01);
    expect(refined.result.transform.tx).toBe(1.5);
    expect(mocks.registerImages).toHaveBeenCalledWith(frame, frame, {
      forceApplyResult: false,
      computePhotometric: false,
    });
  });

  it("writes a reliable final change map as the smart object's user mask", async () => {
    const bounds = {
      left: 10,
      top: 20,
      right: 210,
      bottom: 180,
      width: 200,
      height: 160,
    };
    const result = await applyVerifiedSelectiveComposite(
      7,
      42,
      bounds,
      frame,
      initial,
      20,
    );

    expect(result.applied).toBe(true);
    expect(mocks.applyAutomaticChangeMask).toHaveBeenCalledWith(
      42,
      bounds,
      mask,
      7,
      20,
    );
    expect(mocks.detectChangeMask).toHaveBeenLastCalledWith(
      frame,
      frame,
      { a: 1, b: 0, tx: 0, ty: 0 },
      expect.objectContaining({ expandRadius: 20, featherRadius: 0 }),
    );
  });

  it("leaves the document untouched when the final mask is unreliable", async () => {
    mocks.detectChangeMask.mockReturnValue({
      ...mask,
      diagnostics: {
        ...mask.diagnostics,
        reliable: false,
        fallbackReason: "changed-area-too-large",
      },
    });
    const result = await applyVerifiedSelectiveComposite(
      7,
      42,
      {
        left: 0,
        top: 0,
        right: 100,
        bottom: 80,
        width: 100,
        height: 80,
      },
      frame,
      initial,
    );

    expect(result.applied).toBe(false);
    expect(result.reason).toBe("changed-area-too-large");
    expect(mocks.applyAutomaticChangeMask).not.toHaveBeenCalled();
  });

  it("can analyze the change map before writing the user mask", async () => {
    const result = await detectVerifiedSelectiveComposite(
      7,
      42,
      { left: 0, top: 0, right: 100, bottom: 80, width: 100, height: 80 },
      frame,
      initial,
    );

    expect(result.applied).toBe(true);
    expect(mocks.applyAutomaticChangeMask).not.toHaveBeenCalled();
  });

  it("reuses a pre-aligned frame or cached change mask without recapturing from Photoshop", async () => {
    const bounds = {
      left: 0,
      top: 0,
      right: 100,
      bottom: 80,
      width: 100,
      height: 80,
    };
    const fromAligned = await detectVerifiedSelectiveComposite(
      7,
      42,
      bounds,
      frame,
      initial,
      0,
      { alignedFrame: frame },
    );
    expect(fromAligned.applied).toBe(true);
    expect(mocks.captureStablePlacedLayerFrame).not.toHaveBeenCalled();
    expect(mocks.detectChangeMask).toHaveBeenCalledTimes(1);

    mocks.detectChangeMask.mockClear();
    const fromCached = await detectVerifiedSelectiveComposite(
      7,
      42,
      bounds,
      frame,
      initial,
      0,
      { cachedMask: mask },
    );
    expect(fromCached.applied).toBe(true);
    expect(mocks.captureStablePlacedLayerFrame).not.toHaveBeenCalled();
    expect(mocks.detectChangeMask).not.toHaveBeenCalled();
  });
});
