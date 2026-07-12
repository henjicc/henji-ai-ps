import {
  getForceRegistrationResult,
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
  photometricCorrectionScope: PhotometricCorrectionScope;
}

export function getCurrentPlacementSettings(): CurrentPlacementSettings {
  return {
    registrationQuality: getRegistrationQuality(),
    forceRegistrationResult: getForceRegistrationResult(),
    photometricCorrectionEnabled: getPhotometricCorrectionEnabled(),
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
    settings.photometricCorrectionScope,
  ].join(":");
}
