import {
  getForceRegistrationResult,
  getForcePhotometricCorrection,
  getPhotometricCorrectionEnabled,
  getPhotometricCorrectionScope,
  getRegistrationQuality,
} from "../../infrastructure/storage";
import type {
  PhotometricCorrectionScope,
  RegistrationQuality,
} from "../../core/registration";

export interface CurrentPlacementSettings {
  registrationQuality: RegistrationQuality;
  forceRegistrationResult: boolean;
  photometricCorrectionEnabled: boolean;
  forcePhotometricCorrection: boolean;
  photometricCorrectionScope: PhotometricCorrectionScope;
}

export function getCurrentPlacementSettings(): CurrentPlacementSettings {
  return {
    registrationQuality: getRegistrationQuality(),
    forceRegistrationResult: getForceRegistrationResult(),
    photometricCorrectionEnabled: getPhotometricCorrectionEnabled(),
    forcePhotometricCorrection: getForcePhotometricCorrection(),
    photometricCorrectionScope: getPhotometricCorrectionScope(),
  };
}

export function placementSettingsKey(
  settings: CurrentPlacementSettings,
): string {
  return [
    settings.registrationQuality,
    settings.forceRegistrationResult ? "force" : "safe",
    settings.photometricCorrectionEnabled ? "photo" : "no-photo",
    settings.photometricCorrectionEnabled && settings.forcePhotometricCorrection
      ? "photo-force"
      : "photo-safe",
    settings.photometricCorrectionScope,
  ].join(":");
}
