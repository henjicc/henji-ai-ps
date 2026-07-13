import {
  registerImages,
  refineResidualTranslation,
  type RegistrationFrame,
  type RegistrationOptions,
  type RegistrationResult,
} from "../../core/registration";
import {
  fitLayerToRegion,
  transformLayerByRegistration,
} from "../../photoshop/commands/layer";
import { captureStablePlacedLayerFrame } from "../../photoshop/queries/registration";
import type { SelectionBounds } from "../../photoshop/queries/selection";
import { applyVerifiedLocalDeformation } from "./local-deformation-alignment";
import { refineRegistrationUsingUnchangedRegions } from "./selective-composite";

export interface AutoAlignPlacedResultOptions extends Partial<RegistrationOptions> {
  verifyAfterApply?: boolean;
  localDeformationEnabled?: boolean;
  selectiveCompositeEnabled?: boolean;
}

const POST_VERIFICATION_MIN_TRANSLATION = 0.05;
const POST_VERIFICATION_MAX_TRANSLATION = 3;
const POST_VERIFICATION_MIN_SCORE_GAIN = 0.0001;

export async function autoAlignPlacedResult(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  reference: RegistrationFrame,
  options: AutoAlignPlacedResultOptions = {},
): Promise<RegistrationResult | null> {
  const {
    verifyAfterApply = false,
    localDeformationEnabled = false,
    selectiveCompositeEnabled = false,
    ...registrationOptions
  } = options;
  let capture: Awaited<ReturnType<typeof captureStablePlacedLayerFrame>> = null;
  let result: RegistrationResult | null = null;
  // Establish the same document-space baseline used by Registration Lab.
  // Sampling the oversized native smart object can observe pixels outside the
  // target canvas and produces a different frame from the actual placement.
  await fitLayerToRegion(layerId, bounds, documentId);
  capture = await captureStablePlacedLayerFrame(
    documentId,
    layerId,
    bounds,
    reference.width,
    reference.height,
  );
  if (capture) {
    result = registerImages(reference, capture.frame, registrationOptions);
  }
  if (!capture || !result) {
    return null;
  }
  result.diagnostics.captureAttempts = capture.attempts;
  result.diagnostics.captureStable = capture.stable;
  result.diagnostics.captureDifference = capture.sampledDifference;
  if (selectiveCompositeEnabled && result.success) {
    const refinement = refineRegistrationUsingUnchangedRegions(
      reference,
      capture.frame,
      result,
      registrationOptions,
    );
    const captureDiagnostics = {
      captureAttempts: capture.attempts,
      captureStable: capture.stable,
      captureDifference: capture.sampledDifference,
    };
    result = refinement.result;
    Object.assign(result.diagnostics, captureDiagnostics, {
      changeAwareRefinementApplied: refinement.diagnostics.applied,
      changeAwareMaskFraction: refinement.diagnostics.preliminaryMaskFraction,
      changeAwareRetainedFraction: refinement.diagnostics.retainedFraction,
      changeAwareScoreBefore: refinement.diagnostics.scoreBefore,
      changeAwareScoreAfter: refinement.diagnostics.scoreAfter,
      changeAwareScoreGain: refinement.diagnostics.scoreGain,
      changeAwareRefinementReason: refinement.diagnostics.reason,
    });
    console.log(
      "[Registration] Change-aware refinement",
      JSON.stringify(refinement.diagnostics),
    );
  }
  console.log("[Registration] Capture baseline", {
    mode: "fitted-selection",
    bounds,
    frame: { width: reference.width, height: reference.height },
  });
  console.log("[Registration]", JSON.stringify(result.diagnostics));
  if (result.success) {
    await transformLayerByRegistration(
      layerId,
      result.transform,
      reference,
      bounds,
      documentId,
    );
    if (localDeformationEnabled) {
      await applyVerifiedLocalDeformation(
        documentId,
        layerId,
        bounds,
        reference,
        result,
      );
    }
    if (verifyAfterApply) {
      await verifyAndRefineAppliedTranslation(
        documentId,
        layerId,
        bounds,
        reference,
        result,
      );
    }
  }
  return result;
}

async function verifyAndRefineAppliedTranslation(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  reference: RegistrationFrame,
  result: RegistrationResult,
): Promise<void> {
  if (result.diagnostics.forced) {
    result.diagnostics.postVerificationApplied = false;
    result.diagnostics.postVerificationReason =
      "forced geometry is not safe for post verification";
    logPostVerification(result);
    return;
  }
  if (result.diagnostics.captureStable === false) {
    result.diagnostics.postVerificationApplied = false;
    result.diagnostics.postVerificationReason = "baseline capture was unstable";
    logPostVerification(result);
    return;
  }
  const verification = await captureStablePlacedLayerFrame(
    documentId,
    layerId,
    bounds,
    reference.width,
    reference.height,
  );
  if (!verification) {
    result.diagnostics.postVerificationApplied = false;
    result.diagnostics.postVerificationReason =
      "post-apply capture unavailable";
    logPostVerification(result);
    return;
  }
  if (!verification.stable) {
    result.diagnostics.postVerificationApplied = false;
    result.diagnostics.postVerificationReason = "post-apply capture unstable";
    logPostVerification(result, {
      captureStable: false,
      captureAttempts: verification.attempts,
      captureDifference: verification.sampledDifference,
    });
    return;
  }

  const residual = refineResidualTranslation(reference, verification.frame);
  const translationX = residual.transform.tx;
  const translationY = residual.transform.ty;
  const residualDocumentX = (translationX * bounds.width) / reference.width;
  const residualDocumentY = (translationY * bounds.height) / reference.height;
  const documentMagnitude = Math.hypot(residualDocumentX, residualDocumentY);
  const scoreGain = residual.scoreAfter - residual.scoreBefore;
  result.diagnostics.postVerificationTranslationX = translationX;
  result.diagnostics.postVerificationTranslationY = translationY;
  result.diagnostics.postVerificationScoreBefore = residual.scoreBefore;
  result.diagnostics.postVerificationScoreAfter = residual.scoreAfter;

  let reason: string | undefined;
  if (documentMagnitude < POST_VERIFICATION_MIN_TRANSLATION) {
    reason = "residual translation is negligible";
  } else if (documentMagnitude > POST_VERIFICATION_MAX_TRANSLATION) {
    reason = "residual translation exceeds safe limit";
  } else if (scoreGain < POST_VERIFICATION_MIN_SCORE_GAIN) {
    reason = "residual correction score gain is too small";
  }
  if (reason) {
    result.diagnostics.postVerificationApplied = false;
    result.diagnostics.postVerificationReason = reason;
    logPostVerification(result, {
      captureStable: true,
      captureAttempts: verification.attempts,
      captureDifference: verification.sampledDifference,
      scoreGain,
      residualDocumentX,
      residualDocumentY,
    });
    return;
  }

  await transformLayerByRegistration(
    layerId,
    residual.transform,
    reference,
    bounds,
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
    await rollbackResidualTranslation(
      documentId,
      layerId,
      bounds,
      reference,
      residual.transform,
    );
    result.diagnostics.postVerificationApplied = false;
    result.diagnostics.postVerificationReason = finalCapture
      ? "final verification capture unstable"
      : "final verification capture unavailable";
    logPostVerification(result, {
      captureStable: true,
      scoreGain,
      residualDocumentX,
      residualDocumentY,
      finalCaptureStable: finalCapture?.stable ?? false,
      rolledBack: true,
    });
    return;
  }

  const finalResidual = refineResidualTranslation(
    reference,
    finalCapture.frame,
  );
  result.diagnostics.postVerificationFinalTranslationX =
    finalResidual.transform.tx;
  result.diagnostics.postVerificationFinalTranslationY =
    finalResidual.transform.ty;
  const actualScoreGain = finalResidual.scoreBefore - residual.scoreBefore;
  if (actualScoreGain < POST_VERIFICATION_MIN_SCORE_GAIN) {
    await rollbackResidualTranslation(
      documentId,
      layerId,
      bounds,
      reference,
      residual.transform,
    );
    result.diagnostics.postVerificationApplied = false;
    result.diagnostics.postVerificationReason =
      "applied micro-adjustment did not improve actual result";
  } else {
    result.diagnostics.postVerificationApplied = true;
  }
  logPostVerification(result, {
    captureStable: true,
    scoreGain,
    residualDocumentX,
    residualDocumentY,
    finalCaptureStable: true,
    finalScoreBefore: finalResidual.scoreBefore,
    finalScoreAfter: finalResidual.scoreAfter,
    actualScoreGain,
    rolledBack: !result.diagnostics.postVerificationApplied,
    finalResidualDocumentX:
      (finalResidual.transform.tx * bounds.width) / reference.width,
    finalResidualDocumentY:
      (finalResidual.transform.ty * bounds.height) / reference.height,
  });
}

async function rollbackResidualTranslation(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  reference: RegistrationFrame,
  transform: { tx: number; ty: number },
): Promise<void> {
  await transformLayerByRegistration(
    layerId,
    { a: 1, b: 0, tx: -transform.tx, ty: -transform.ty },
    reference,
    bounds,
    documentId,
  );
}

function logPostVerification(
  result: RegistrationResult,
  details: Record<string, unknown> = {},
): void {
  console.log(
    "[Registration] Post-apply verification",
    JSON.stringify({
      applied: result.diagnostics.postVerificationApplied ?? false,
      residualTranslationX: result.diagnostics.postVerificationTranslationX,
      residualTranslationY: result.diagnostics.postVerificationTranslationY,
      scoreBefore: result.diagnostics.postVerificationScoreBefore,
      scoreAfter: result.diagnostics.postVerificationScoreAfter,
      finalResidualTranslationX:
        result.diagnostics.postVerificationFinalTranslationX,
      finalResidualTranslationY:
        result.diagnostics.postVerificationFinalTranslationY,
      reason: result.diagnostics.postVerificationReason,
      ...details,
    }),
  );
}
