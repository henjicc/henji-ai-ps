import {
  getForceRegistrationResult,
  getForcePhotometricCorrection,
  getPhotometricCorrectionEnabled,
  getPhotometricCorrectionScope,
  getRegistrationQuality,
  getPostPlacementVerificationEnabled,
} from "../../infrastructure/storage";
import type {
  PhotometricCorrectionScope,
  RegistrationQuality,
} from "../../core/registration";

export interface CurrentPlacementSettings {
  registrationQuality: RegistrationQuality;
  forceRegistrationResult: boolean;
  postPlacementVerificationEnabled: boolean;
  photometricCorrectionEnabled: boolean;
  forcePhotometricCorrection: boolean;
  photometricCorrectionScope: PhotometricCorrectionScope;
}

export function getCurrentPlacementSettings(): CurrentPlacementSettings {
  return {
    registrationQuality: getRegistrationQuality(),
    forceRegistrationResult: getForceRegistrationResult(),
    postPlacementVerificationEnabled: getPostPlacementVerificationEnabled(),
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
    settings.postPlacementVerificationEnabled ? "post-verify" : "no-post-verify",
    settings.photometricCorrectionEnabled ? "photo" : "no-photo",
    settings.photometricCorrectionEnabled && settings.forcePhotometricCorrection
      ? "photo-force"
      : "photo-safe",
    settings.photometricCorrectionScope,
  ].join(":");
}
