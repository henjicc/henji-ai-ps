import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({
  getAutoAlignmentEnabled: vi.fn(),
  getColorCorrectionEnabled: vi.fn(),
}));

vi.mock("../../infrastructure/storage", () => storage);

import {
  getCurrentPlacementSettings,
  placementSettingsKey,
} from "./placement-settings";

describe("current placement settings", () => {
  beforeEach(() => {
    storage.getAutoAlignmentEnabled.mockReturnValue(true);
    storage.getColorCorrectionEnabled.mockReturnValue(true);
  });

  it("reads auto alignment and color correction switches for every placement", () => {
    const settings = getCurrentPlacementSettings();

    expect(settings).toEqual({
      autoAlignmentEnabled: true,
      colorCorrectionEnabled: true,
    });
    expect(placementSettingsKey(settings)).toBe("align:color");
  });

  it("produces distinct placement keys for each switch combination", () => {
    storage.getAutoAlignmentEnabled.mockReturnValue(false);
    storage.getColorCorrectionEnabled.mockReturnValue(true);
    expect(placementSettingsKey(getCurrentPlacementSettings())).toBe(
      "no-align:color",
    );

    storage.getAutoAlignmentEnabled.mockReturnValue(true);
    storage.getColorCorrectionEnabled.mockReturnValue(false);
    expect(placementSettingsKey(getCurrentPlacementSettings())).toBe(
      "align:no-color",
    );

    storage.getAutoAlignmentEnabled.mockReturnValue(false);
    storage.getColorCorrectionEnabled.mockReturnValue(false);
    expect(placementSettingsKey(getCurrentPlacementSettings())).toBe(
      "no-align:no-color",
    );
  });
});
