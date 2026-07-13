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
  detectChangeMask: vi.fn(),
}));

vi.mock("../../photoshop/commands/layer", () => ({
  fitLayerToRegion: mocks.fitLayerToRegion,
  transformLayerByRegistration: mocks.transformLayerByRegistration,
}));

vi.mock("../../photoshop/queries/registration", () => ({
  captureStablePlacedLayerFrame: mocks.captureStablePlacedLayerFrame,
}));

vi.mock("../../core/registration", () => ({
  registerImages: mocks.registerImages,
  refineResidualTranslation: mocks.refineResidualTranslation,
  detectChangeMask: mocks.detectChangeMask,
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
    mocks.refineResidualTranslation.mockReturnValue({
      transform: { a: 1, b: 0, tx: 0, ty: 0 },
      scoreBefore: 0.9,
      scoreAfter: 0.9,
      iterations: 20,
      converged: true,
    });
    mocks.transformLayerByRegistration.mockResolvedValue(undefined);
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
    expect(mocks.registerImages).toHaveBeenCalledWith(reference, reference, {});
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
    expect(result?.diagnostics.postVerificationFinalTranslationX).toBe(
      0.03125,
    );
    expect(mocks.registerImages).toHaveBeenCalledWith(reference, reference, {});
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
});
