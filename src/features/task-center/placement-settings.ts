import {
  getForceRegistrationResult,
  getForcePhotometricCorrection,
  getPhotometricCorrectionEnabled,
  getPhotometricCorrectionScope,
  getRegistrationQuality,
  getPostPlacementVerificationEnabled,
  getLocalDeformationAlignmentEnabled,
  getSelectiveCompositeEnabled,
} from "../../infrastructure/storage";
import type {
  PhotometricCorrectionScope,
  RegistrationQuality,
} from "../../core/registration";

export interface CurrentPlacementSettings {
  registrationQuality: RegistrationQuality;
  forceRegistrationResult: boolean;
  postPlacementVerificationEnabled: boolean;
  localDeformationAlignmentEnabled: boolean;
  selectiveCompositeEnabled: boolean;
  photometricCorrectionEnabled: boolean;
  forcePhotometricCorrection: boolean;
  photometricCorrectionScope: PhotometricCorrectionScope;
}

export function getCurrentPlacementSettings(): CurrentPlacementSettings {
  return {
    registrationQuality: getRegistrationQuality(),
    forceRegistrationResult: getForceRegistrationResult(),
    postPlacementVerificationEnabled: getPostPlacementVerificationEnabled(),
    localDeformationAlignmentEnabled: getLocalDeformationAlignmentEnabled(),
    selectiveCompositeEnabled: getSelectiveCompositeEnabled(),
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
    settings.postPlacementVerificationEnabled
      ? "post-verify"
      : "no-post-verify",
    settings.localDeformationAlignmentEnabled ? "local-warp" : "no-local-warp",
    settings.selectiveCompositeEnabled ? "selective" : "no-selective",
    settings.photometricCorrectionEnabled ? "photo" : "no-photo",
    settings.photometricCorrectionEnabled && settings.forcePhotometricCorrection
      ? "photo-force"
      : "photo-safe",
    settings.photometricCorrectionScope,
  ].join(":");
}
