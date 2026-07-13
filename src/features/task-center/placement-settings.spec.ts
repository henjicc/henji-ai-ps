import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({
  getRegistrationQuality: vi.fn(),
  getForceRegistrationResult: vi.fn(),
  getPostPlacementVerificationEnabled: vi.fn(),
  getLocalDeformationAlignmentEnabled: vi.fn(),
  getSelectiveCompositeEnabled: vi.fn(),
  getPhotometricCorrectionEnabled: vi.fn(),
  getForcePhotometricCorrection: vi.fn(),
  getPhotometricCorrectionScope: vi.fn(),
}));

vi.mock("../../infrastructure/storage", () => storage);

import {
  getCurrentPlacementSettings,
  placementSettingsKey,
} from "./placement-settings";

describe("current placement settings", () => {
  beforeEach(() => {
    storage.getRegistrationQuality.mockReturnValue("extreme");
    storage.getForceRegistrationResult.mockReturnValue(false);
    storage.getPostPlacementVerificationEnabled.mockReturnValue(true);
    storage.getLocalDeformationAlignmentEnabled.mockReturnValue(true);
    storage.getSelectiveCompositeEnabled.mockReturnValue(true);
    storage.getPhotometricCorrectionEnabled.mockReturnValue(true);
    storage.getForcePhotometricCorrection.mockReturnValue(true);
    storage.getPhotometricCorrectionScope.mockReturnValue("color");
  });

  it("reads the force photometric switch for every placement", () => {
    const settings = getCurrentPlacementSettings();

    expect(settings.forcePhotometricCorrection).toBe(true);
    expect(placementSettingsKey(settings)).toBe(
      "extreme:safe:post-verify:local-warp:selective:photo:photo-force:color",
    );
  });

  it("ignores a stored force value while photometric correction is disabled", () => {
    storage.getPhotometricCorrectionEnabled.mockReturnValue(false);
    const settings = getCurrentPlacementSettings();

    expect(placementSettingsKey(settings)).toBe(
      "extreme:safe:post-verify:local-warp:selective:no-photo:photo-safe:color",
    );
  });
});
