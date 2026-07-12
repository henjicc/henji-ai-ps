import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RegistrationFrame,
  RegistrationResult,
} from "../../../../core/registration";

const mocks = vi.hoisted(() => ({
  captureSelectedLayerPair: vi.fn(),
  registerImages: vi.fn(),
  transformLayerByRegistration: vi.fn(),
}));

vi.mock("../../../../core/registration", () => ({
  DEFAULT_REGISTRATION_OPTIONS: {
    maxKeypoints: 540,
    gridColumns: 8,
    gridRows: 8,
    ratioThreshold: 0.88,
    ransacIterations: 900,
    inlierThreshold: 3.5,
    minInliers: 14,
    minCoverage: 0.1,
    maxScaleChange: 0.4,
    maxAnisotropy: 0.08,
    enableAnisotropicRefinement: true,
    forceApplyResult: false,
    maxRotationDegrees: 25,
    minLocalAnchorInliers: 6,
  },
  registerImages: mocks.registerImages,
}));

vi.mock("../../../../photoshop/commands/layer", () => ({
  transformLayerByRegistration: mocks.transformLayerByRegistration,
}));

vi.mock("./capture-selected-layer-pair", () => ({
  captureSelectedLayerPair: mocks.captureSelectedLayerPair,
}));

import { runRegistrationLab } from "./run-registration-lab";

const reference: RegistrationFrame = {
  width: 2,
  height: 2,
  components: 3,
  data: new Uint8Array(12),
};
const moving = { ...reference, data: new Uint8Array(12) };
const result = {
  success: true,
  transform: { a: 1, b: 0, tx: 0.2, ty: -0.1 },
  diagnostics: {},
} as RegistrationResult;

describe("registration lab pipeline", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.captureSelectedLayerPair.mockResolvedValue({
      documentId: 7,
      bounds: {
        left: 10,
        top: 20,
        right: 110,
        bottom: 120,
        width: 100,
        height: 100,
      },
      movingLayerId: 42,
      movingLayerName: "processed",
      referenceLayerId: 41,
      referenceLayerName: "original",
      reference,
      moving,
    });
    mocks.registerImages.mockReturnValue(result);
    mocks.transformLayerByRegistration.mockResolvedValue(undefined);
  });

  it("forwards the lab anisotropic controls into the shared registration core", async () => {
    await runRegistrationLab({
      samplingMaxEdge: 1024,
      maxKeypoints: 720,
      ratioThreshold: 0.84,
      inlierThreshold: 3,
      minCoverage: 0.12,
      enableAnisotropicRefinement: true,
      maxAnisotropy: 0.045,
      applyTransform: false,
    });

    expect(mocks.registerImages).toHaveBeenCalledWith(
      reference,
      moving,
      expect.objectContaining({
        maxKeypoints: 720,
        enableAnisotropicRefinement: true,
        maxAnisotropy: 0.045,
      }),
    );
    expect(mocks.captureSelectedLayerPair).toHaveBeenCalledWith(
      "[RegistrationLab]",
      1024,
    );
    expect(mocks.transformLayerByRegistration).not.toHaveBeenCalled();
  });
});
