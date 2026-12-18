import {
  createUnchangedRegistrationFrames,
  detectChangeMask,
  estimateDenseOpticalFlow,
  estimateLocalDeformation,
  localDeformationStructuralScore,
  scaleLocalDeformation,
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
import { applyOpticalFlowWarpToSmartObject } from "../../photoshop/commands/optical-flow-warp";
import { captureStablePlacedLayerFrame } from "../../photoshop/queries/registration";
import type { SelectionBounds } from "../../photoshop/queries/selection";

const MAX_DOCUMENT_DISPLACEMENT = 14;
const MAX_OPTICAL_FLOW_DOCUMENT_DISPLACEMENT = 12;
const MIN_ACTUAL_SCORE_GAIN = 0.0005;
const MIN_UNCHANGED_FRACTION = 0.3;
const EARLY_EXIT_STRUCTURAL_SCORE = 0.97;
const WARP_TRIAL_SCALES = [1, 0.5, -0.5] as const;

interface WarpTrial {
  scale: number;
  scoreAfter?: number;
  scoreGain?: number;
  captureStable?: boolean;
  reason?: string;
}

function rounded(value: number | undefined, digits = 4): number | undefined {
  if (!Number.isFinite(value)) return undefined;
  return Number(value!.toFixed(digits));
}

function combineEvaluationMask(
  frame: RegistrationFrame,
  reference: RegistrationFrame,
): RegistrationFrame {
  if (!reference.validMask) return frame;
  const validMask = new Uint8Array(reference.validMask.length);
  for (let index = 0; index < validMask.length; index++) {
    if (
      reference.validMask[index] &&
      (!frame.validMask || frame.validMask[index])
    ) {
      validMask[index] = 255;
    }
  }
  return { ...frame, validMask };
}

export async function applyVerifiedLocalDeformation(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  reference: RegistrationFrame,
  result: RegistrationResult,
): Promise<RegistrationFrame | null> {
  if (result.diagnostics.forced) {
    result.diagnostics.localDeformationApplied = false;
    result.diagnostics.localDeformationReason =
      "forced geometry is not safe for local deformation";
    logLocalDeformation(result);
    return null;
  }
  if (result.diagnostics.captureStable === false) {
    result.diagnostics.localDeformationApplied = false;
    result.diagnostics.localDeformationReason = "baseline capture was unstable";
    logLocalDeformation(result);
    return null;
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
    return null;
  }

  let evaluationReference = reference;
  let evaluationMoving = verification.frame;
  let retainedFraction: number | undefined;
  const localMask = detectChangeMask(reference, verification.frame, {
    a: 1,
    b: 0,
    tx: 0,
    ty: 0,
  });
  const localMaskFraction = localMask.diagnostics.maskFraction;
  result.diagnostics.localDeformationMaskReliable =
    localMask.diagnostics.reliable;
  result.diagnostics.localDeformationMaskReason =
    localMask.diagnostics.fallbackReason;
  if (localMask.diagnostics.reliable) {
    const unchanged = createUnchangedRegistrationFrames(
      reference,
      verification.frame,
      { a: 1, b: 0, tx: 0, ty: 0 },
      localMask,
    );
    retainedFraction = unchanged.retainedFraction;
    if (unchanged.retainedFraction >= MIN_UNCHANGED_FRACTION) {
      evaluationReference = unchanged.reference;
      evaluationMoving = unchanged.moving;
    }
  }

  // Fast early-exit gate: skip expensive 4x4 patch search and Smart Object warps
  // when global alignment already aligns unchanged structure to near-pixel precision.
  const baselineScore = localDeformationStructuralScore(
    evaluationReference,
    combineEvaluationMask(evaluationMoving, evaluationReference),
  );
  if (
    Number.isFinite(baselineScore) &&
    baselineScore >= EARLY_EXIT_STRUCTURAL_SCORE
  ) {
    result.diagnostics.localDeformationApplied = false;
    result.diagnostics.localDeformationScoreBefore = baselineScore;
    result.diagnostics.localDeformationMaskFraction = localMaskFraction;
    result.diagnostics.localDeformationRetainedFraction = retainedFraction;
    result.diagnostics.localDeformationReason =
      "global alignment already meets structural precision";
    logLocalDeformation(result);
    return verification.frame;
  }

  const deformation = estimateLocalDeformation(
    evaluationReference,
    evaluationMoving,
  );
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
  result.diagnostics.localDeformationMaskFraction = localMaskFraction;
  result.diagnostics.localDeformationRetainedFraction = retainedFraction;
  result.diagnostics.localDeformationRemovedTranslationX =
    deformation.removedTranslationX;
  result.diagnostics.localDeformationRemovedTranslationY =
    deformation.removedTranslationY;
  result.diagnostics.localDeformationRemovedScaleX = deformation.removedScaleX;
  result.diagnostics.localDeformationRemovedScaleY = deformation.removedScaleY;

  if (!deformation.success) {
    result.diagnostics.localDeformationApplied = false;
    result.diagnostics.localDeformationReason = deformation.reason;
    logLocalDeformation(result);
    return verification.frame;
  }
  if (maxDocumentDisplacement > MAX_DOCUMENT_DISPLACEMENT) {
    result.diagnostics.localDeformationApplied = false;
    result.diagnostics.localDeformationReason =
      "local deformation exceeds document-space safety limit";
    logLocalDeformation(result);
    return verification.frame;
  }

  const trials: WarpTrial[] = [];
  let acceptedFrame: RegistrationFrame | null = null;
  try {
    for (let index = 0; index < WARP_TRIAL_SCALES.length; index++) {
      const scale = WARP_TRIAL_SCALES[index];
      if (index > 0) {
        await restoreGlobalRegistrationPlacement(
          documentId,
          layerId,
          bounds,
          reference,
          result,
        );
      }
      await applySmartObjectLocalWarp(
        layerId,
        scaleLocalDeformation(deformation, scale),
        reference,
        documentId,
        bounds,
      );
      const finalCapture = await captureStablePlacedLayerFrame(
        documentId,
        layerId,
        bounds,
        reference.width,
        reference.height,
      );
      if (!finalCapture || !finalCapture.stable) {
        trials.push({
          scale,
          captureStable: finalCapture?.stable ?? false,
          reason: finalCapture
            ? "post-warp capture was unstable"
            : "post-warp capture was unavailable",
        });
        break;
      }
      const finalScore = localDeformationStructuralScore(
        evaluationReference,
        combineEvaluationMask(finalCapture.frame, evaluationReference),
      );
      const actualScoreGain = finalScore - deformation.scoreBefore;
      trials.push({
        scale,
        scoreAfter: finalScore,
        scoreGain: actualScoreGain,
        captureStable: true,
      });
      if (actualScoreGain >= MIN_ACTUAL_SCORE_GAIN) {
        result.diagnostics.localDeformationApplied = true;
        result.diagnostics.localDeformationAppliedScale = scale;
        result.diagnostics.localDeformationActualScoreGain = actualScoreGain;
        acceptedFrame = finalCapture.frame;
        break;
      }
    }
    if (!result.diagnostics.localDeformationApplied) {
      await restoreGlobalRegistrationPlacement(
        documentId,
        layerId,
        bounds,
        reference,
        result,
      );
      result.diagnostics.localDeformationApplied = false;
      const measuredGains = trials
        .map((trial) => trial.scoreGain)
        .filter((gain): gain is number => Number.isFinite(gain));
      if (measuredGains.length) {
        result.diagnostics.localDeformationActualScoreGain = Math.max(
          ...measuredGains,
        );
      }
      result.diagnostics.localDeformationReason = trials.some(
        (trial) => trial.captureStable === false,
      )
        ? "post-warp capture was unavailable or unstable"
        : "no tested local warp amplitude improved the actual render";
    }
    logLocalDeformation(result, {
      trials,
      rolledBack: !result.diagnostics.localDeformationApplied,
    });
    return acceptedFrame ?? verification.frame;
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
      trials,
      rolledBack: true,
    });
    return verification.frame;
  }
}

/** Layer 4 ultimate local alignment: after global transform + 4x4 Bezier warp +
 * post-verify micro-nudge, apply a verified diffeomorphic harmonic optical flow
 * directly to the Smart Object contents ONLY when residual mid-frequency drift
 * still degrades unchanged regions. */
export async function applyVerifiedDenseOpticalFlow(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  reference: RegistrationFrame,
  result: RegistrationResult,
  preCapturedFrame?: RegistrationFrame | null,
): Promise<RegistrationFrame | null> {
  if (result.diagnostics.forced) {
    result.diagnostics.opticalFlowApplied = false;
    result.diagnostics.opticalFlowReason =
      "forced geometry is not safe for optical flow";
    logDenseOpticalFlow(result);
    return preCapturedFrame ?? null;
  }
  if (result.diagnostics.captureStable === false) {
    result.diagnostics.opticalFlowApplied = false;
    result.diagnostics.opticalFlowReason = "baseline capture was unstable";
    logDenseOpticalFlow(result);
    return preCapturedFrame ?? null;
  }

  let currentFrame = preCapturedFrame ?? null;
  if (!currentFrame) {
    const capture = await captureStablePlacedLayerFrame(
      documentId,
      layerId,
      bounds,
      reference.width,
      reference.height,
    );
    if (!capture || !capture.stable) {
      result.diagnostics.opticalFlowApplied = false;
      result.diagnostics.opticalFlowReason = capture
        ? "optical-flow capture was unstable"
        : "optical-flow capture was unavailable";
      logDenseOpticalFlow(result);
      return null;
    }
    currentFrame = capture.frame;
  }

  let evaluationReference = reference;
  let evaluationMoving = currentFrame;
  const localMask = detectChangeMask(reference, currentFrame, {
    a: 1,
    b: 0,
    tx: 0,
    ty: 0,
  });
  if (localMask.diagnostics.reliable) {
    const unchanged = createUnchangedRegistrationFrames(
      reference,
      currentFrame,
      { a: 1, b: 0, tx: 0, ty: 0 },
      localMask,
    );
    if (unchanged.retainedFraction >= MIN_UNCHANGED_FRACTION) {
      evaluationReference = unchanged.reference;
      evaluationMoving = unchanged.moving;
    }
  }

  const currentScore = localDeformationStructuralScore(
    evaluationReference,
    combineEvaluationMask(evaluationMoving, evaluationReference),
  );
  if (
    Number.isFinite(currentScore) &&
    currentScore >= EARLY_EXIT_STRUCTURAL_SCORE
  ) {
    result.diagnostics.opticalFlowApplied = false;
    result.diagnostics.opticalFlowScoreBefore = currentScore;
    result.diagnostics.opticalFlowReason =
      "aligned render already meets structural precision";
    logDenseOpticalFlow(result);
    return currentFrame;
  }

  const field = estimateDenseOpticalFlow(evaluationReference, evaluationMoving);
  if (!field) {
    result.diagnostics.opticalFlowApplied = false;
    result.diagnostics.opticalFlowReason = "optical-flow estimation unavailable";
    logDenseOpticalFlow(result);
    return currentFrame;
  }

  const maxDocumentDisplacement = Math.max(
    (field.maxDisplacement * bounds.width) / reference.width,
    (field.maxDisplacement * bounds.height) / reference.height,
  );
  result.diagnostics.opticalFlowAnchors = field.acceptedAnchors;
  result.diagnostics.opticalFlowMaxDocumentDisplacement =
    maxDocumentDisplacement;
  result.diagnostics.opticalFlowMinJacobianDet = field.minJacobianDet;
  result.diagnostics.opticalFlowScoreBefore = field.scoreBefore;
  result.diagnostics.opticalFlowScoreAfter = field.scoreAfter;

  if (!field.accepted) {
    result.diagnostics.opticalFlowApplied = false;
    result.diagnostics.opticalFlowReason = field.rejectionReason;
    logDenseOpticalFlow(result);
    return currentFrame;
  }
  if (maxDocumentDisplacement > MAX_OPTICAL_FLOW_DOCUMENT_DISPLACEMENT) {
    result.diagnostics.opticalFlowApplied = false;
    result.diagnostics.opticalFlowReason =
      "optical-flow displacement exceeds document-space safety limit";
    logDenseOpticalFlow(result);
    return currentFrame;
  }

  try {
    const applied = await applyOpticalFlowWarpToSmartObject({
      documentId,
      layerId,
      bounds,
      field,
    });
    if (!applied) {
      result.diagnostics.opticalFlowApplied = false;
      result.diagnostics.opticalFlowReason = "smart-object-optical-flow-skipped";
      logDenseOpticalFlow(result);
      return currentFrame;
    }
    result.diagnostics.opticalFlowApplied = true;
    result.diagnostics.opticalFlowReason = undefined;
    logDenseOpticalFlow(result);

    const postFlowCapture = await captureStablePlacedLayerFrame(
      documentId,
      layerId,
      bounds,
      reference.width,
      reference.height,
    );
    return postFlowCapture?.stable ? postFlowCapture.frame : currentFrame;
  } catch (error) {
    result.diagnostics.opticalFlowApplied = false;
    result.diagnostics.opticalFlowReason =
      error instanceof Error ? error.message : String(error);
    logDenseOpticalFlow(result);
    return currentFrame;
  }
}

function logDenseOpticalFlow(result: RegistrationResult): void {
  const d = result.diagnostics;
  console.log(
    "[Registration] Dense optical flow",
    JSON.stringify({
      applied: d.opticalFlowApplied ?? false,
      anchors: d.opticalFlowAnchors,
      maxDocumentDisplacement: rounded(d.opticalFlowMaxDocumentDisplacement, 3),
      minJacobianDet: rounded(d.opticalFlowMinJacobianDet, 3),
      scoreBefore: rounded(d.opticalFlowScoreBefore, 5),
      scoreAfter: rounded(d.opticalFlowScoreAfter, 5),
      reason: d.opticalFlowReason,
    }),
  );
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
  details: {
    trials?: WarpTrial[];
    rolledBack?: boolean;
    captureStable?: boolean;
    captureAttempts?: number;
    captureDifference?: number;
  } = {},
): void {
  const diagnostics = result.diagnostics;
  console.log(
    "[Registration] Local deformation",
    JSON.stringify({
      applied: diagnostics.localDeformationApplied ?? false,
      anchors: diagnostics.localDeformationAcceptedPoints,
      coverage: rounded(diagnostics.localDeformationCoverage, 3),
      predictedGain: rounded(diagnostics.localDeformationScoreGain, 5),
      actualGain: rounded(diagnostics.localDeformationActualScoreGain, 5),
      maxDocumentDisplacement: rounded(
        diagnostics.localDeformationMaxDocumentDisplacement,
        3,
      ),
      roughness: rounded(diagnostics.localDeformationRoughness, 3),
      mask: {
        reliable: diagnostics.localDeformationMaskReliable,
        fraction: rounded(diagnostics.localDeformationMaskFraction, 3),
        retained: rounded(diagnostics.localDeformationRetainedFraction, 3),
      },
      appliedScale: diagnostics.localDeformationAppliedScale,
      trials: details.trials?.map((trial) => ({
        scale: trial.scale,
        gain: rounded(trial.scoreGain, 5),
        stable: trial.captureStable,
        reason: trial.reason,
      })),
      rolledBack: details.rolledBack,
      captureStable: details.captureStable,
      reason: diagnostics.localDeformationReason,
    }),
  );
}
