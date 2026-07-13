import {
  estimateLocalDeformation,
  localDeformationStructuralScore,
  type RegistrationFrame,
  type RegistrationResult,
} from "../../core/registration";
import {
  fitLayerToRegion,
  transformLayerByRegistration,
} from "../../photoshop/commands/layer";
import {
  applySmartObjectLocalWarp,
  resetSmartObjectTransform,
} from "../../photoshop/commands/local-warp";
import { captureStablePlacedLayerFrame } from "../../photoshop/queries/registration";
import type { SelectionBounds } from "../../photoshop/queries/selection";

const MAX_DOCUMENT_DISPLACEMENT = 14;
const MIN_ACTUAL_SCORE_GAIN = 0.0005;

export async function applyVerifiedLocalDeformation(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  reference: RegistrationFrame,
  result: RegistrationResult,
): Promise<void> {
  if (result.diagnostics.forced) {
    result.diagnostics.localDeformationApplied = false;
    result.diagnostics.localDeformationReason =
      "forced geometry is not safe for local deformation";
    logLocalDeformation(result);
    return;
  }
  if (result.diagnostics.captureStable === false) {
    result.diagnostics.localDeformationApplied = false;
    result.diagnostics.localDeformationReason = "baseline capture was unstable";
    logLocalDeformation(result);
    return;
  }
  const verification = await captureStablePlacedLayerFrame(
    documentId,
    layerId,
    bounds,
    reference.width,
    reference.height,
  );
  if (!verification || !verification.stable) {
    result.diagnostics.localDeformationApplied = false;
    result.diagnostics.localDeformationReason = verification
      ? "local deformation capture was unstable"
      : "local deformation capture was unavailable";
    logLocalDeformation(result, {
      captureStable: verification?.stable ?? false,
      captureAttempts: verification?.attempts,
      captureDifference: verification?.sampledDifference,
    });
    return;
  }

  const deformation = estimateLocalDeformation(reference, verification.frame);
  const maxDocumentDisplacement = Math.max(
    (deformation.maxDisplacement * bounds.width) / reference.width,
    (deformation.maxDisplacement * bounds.height) / reference.height,
  );
  result.diagnostics.localDeformationAcceptedPoints =
    deformation.acceptedPoints;
  result.diagnostics.localDeformationCoverage = deformation.coverage;
  result.diagnostics.localDeformationScoreBefore = deformation.scoreBefore;
  result.diagnostics.localDeformationScoreAfter = deformation.scoreAfter;
  result.diagnostics.localDeformationScoreGain = deformation.scoreGain;
  result.diagnostics.localDeformationMaxDisplacement =
    deformation.maxDisplacement;
  result.diagnostics.localDeformationMaxDocumentDisplacement =
    maxDocumentDisplacement;
  result.diagnostics.localDeformationRoughness = deformation.roughness;

  if (!deformation.success) {
    result.diagnostics.localDeformationApplied = false;
    result.diagnostics.localDeformationReason = deformation.reason;
    logLocalDeformation(result, { points: deformation.points });
    return;
  }
  if (maxDocumentDisplacement > MAX_DOCUMENT_DISPLACEMENT) {
    result.diagnostics.localDeformationApplied = false;
    result.diagnostics.localDeformationReason =
      "local deformation exceeds document-space safety limit";
    logLocalDeformation(result, { points: deformation.points });
    return;
  }

  try {
    await applySmartObjectLocalWarp(
      layerId,
      deformation,
      reference,
      documentId,
    );
    const finalCapture = await captureStablePlacedLayerFrame(
      documentId,
      layerId,
      bounds,
      reference.width,
      reference.height,
    );
    if (!finalCapture || !finalCapture.stable) {
      await restoreGlobalRegistrationPlacement(
        documentId,
        layerId,
        bounds,
        reference,
        result,
      );
      result.diagnostics.localDeformationApplied = false;
      result.diagnostics.localDeformationReason = finalCapture
        ? "post-warp capture was unstable"
        : "post-warp capture was unavailable";
      logLocalDeformation(result, {
        points: deformation.points,
        rolledBack: true,
        finalCaptureStable: finalCapture?.stable ?? false,
      });
      return;
    }
    const finalScore = localDeformationStructuralScore(
      reference,
      finalCapture.frame,
    );
    const actualScoreGain = finalScore - deformation.scoreBefore;
    result.diagnostics.localDeformationActualScoreGain = actualScoreGain;
    if (actualScoreGain < MIN_ACTUAL_SCORE_GAIN) {
      await restoreGlobalRegistrationPlacement(
        documentId,
        layerId,
        bounds,
        reference,
        result,
      );
      result.diagnostics.localDeformationApplied = false;
      result.diagnostics.localDeformationReason =
        "applied local warp did not improve the actual render";
    } else {
      result.diagnostics.localDeformationApplied = true;
    }
    logLocalDeformation(result, {
      points: deformation.points,
      actualScoreAfter: finalScore,
      actualScoreGain,
      rolledBack: !result.diagnostics.localDeformationApplied,
    });
  } catch (error) {
    // Unsupported Warp descriptors must not leave a partial transform behind.
    await restoreGlobalRegistrationPlacement(
      documentId,
      layerId,
      bounds,
      reference,
      result,
    );
    result.diagnostics.localDeformationApplied = false;
    result.diagnostics.localDeformationReason =
      error instanceof Error ? error.message : String(error);
    logLocalDeformation(result, {
      points: deformation.points,
      rolledBack: true,
    });
  }
}

async function restoreGlobalRegistrationPlacement(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  reference: RegistrationFrame,
  result: RegistrationResult,
): Promise<void> {
  await resetSmartObjectTransform(layerId, documentId);
  await fitLayerToRegion(layerId, bounds, documentId);
  await transformLayerByRegistration(
    layerId,
    result.transform,
    reference,
    bounds,
    documentId,
  );
}

function logLocalDeformation(
  result: RegistrationResult,
  details: Record<string, unknown> = {},
): void {
  console.log(
    "[Registration] Local deformation",
    JSON.stringify({
      applied: result.diagnostics.localDeformationApplied ?? false,
      acceptedPoints: result.diagnostics.localDeformationAcceptedPoints,
      coverage: result.diagnostics.localDeformationCoverage,
      scoreBefore: result.diagnostics.localDeformationScoreBefore,
      predictedScoreAfter: result.diagnostics.localDeformationScoreAfter,
      predictedScoreGain: result.diagnostics.localDeformationScoreGain,
      actualScoreGain: result.diagnostics.localDeformationActualScoreGain,
      maxFrameDisplacement: result.diagnostics.localDeformationMaxDisplacement,
      maxDocumentDisplacement:
        result.diagnostics.localDeformationMaxDocumentDisplacement,
      roughness: result.diagnostics.localDeformationRoughness,
      reason: result.diagnostics.localDeformationReason,
      ...details,
    }),
  );
}
