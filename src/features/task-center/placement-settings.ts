import {
  getAutoAlignmentEnabled,
  getColorCorrectionEnabled,
} from "../../infrastructure/storage";

export interface CurrentPlacementSettings {
  autoAlignmentEnabled: boolean;
  colorCorrectionEnabled: boolean;
}

export function getCurrentPlacementSettings(): CurrentPlacementSettings {
  return {
    autoAlignmentEnabled: getAutoAlignmentEnabled(),
    colorCorrectionEnabled: getColorCorrectionEnabled(),
  };
}

export function placementSettingsKey(
  settings: CurrentPlacementSettings,
): string {
  return [
    settings.autoAlignmentEnabled ? "align" : "no-align",
    settings.colorCorrectionEnabled ? "color" : "no-color",
  ].join(":");
}
