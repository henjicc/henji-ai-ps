import {
  DEFAULT_REGISTRATION_OPTIONS,
  registerImages,
  type RegistrationResult,
} from "../../../../core/registration";
import { transformLayerByRegistration } from "../../../../photoshop/commands/layer";
import { captureSelectedLayerPair } from "./capture-selected-layer-pair";

export interface RegistrationLabInput {
  samplingMaxEdge: number;
  maxKeypoints: number;
  ratioThreshold: number;
  inlierThreshold: number;
  minCoverage: number;
  enableAnisotropicRefinement: boolean;
  maxAnisotropy: number;
  applyTransform: boolean;
}

export interface RegistrationLabOutput {
  result: RegistrationResult;
  applied: boolean;
  movingLayerName: string;
  referenceLayerName: string;
}

export async function runRegistrationLab(
  input: RegistrationLabInput,
): Promise<RegistrationLabOutput> {
  const pair = await captureSelectedLayerPair(
    "[RegistrationLab]",
    Math.round(input.samplingMaxEdge),
  );
  const result = registerImages(pair.reference, pair.moving, {
    ...DEFAULT_REGISTRATION_OPTIONS,
    maxKeypoints: Math.round(input.maxKeypoints),
    ratioThreshold: input.ratioThreshold,
    inlierThreshold: input.inlierThreshold,
    minCoverage: input.minCoverage,
    enableAnisotropicRefinement: input.enableAnisotropicRefinement,
    maxAnisotropy: input.maxAnisotropy,
  });
  console.log("[RegistrationLab]", JSON.stringify(result, null, 2));
  let applied = false;
  if (input.applyTransform && result.success) {
    await transformLayerByRegistration(
      pair.movingLayerId,
      result.transform,
      pair.reference,
      pair.bounds,
      pair.documentId,
    );
    applied = true;
  }
  return {
    result,
    applied,
    movingLayerName: pair.movingLayerName,
    referenceLayerName: pair.referenceLayerName,
  };
}
