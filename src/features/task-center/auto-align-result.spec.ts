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
    mocks.registerImages.mockReturnValue(registration);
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
});
