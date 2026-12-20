import {
  localDeformationStructuralScore,
  registerImages,
  refineResidualTranslation,
  type DenseOpticalFlowField,
  type RegistrationFrame,
  type RegistrationOptions,
  type RegistrationResult,
} from "../../core/registration";
import {
  fitLayerToRegion,
  transformLayerByRegistration,
} from "../../photoshop/commands/layer";
import { resetSmartObjectTransform } from "../../photoshop/commands/local-warp";
import {
  captureStablePlacedLayerFrame,
  type RegistrationCaptureOptions,
} from "../../photoshop/queries/registration";
import type { SelectionBounds } from "../../photoshop/queries/selection";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import {
  applyVerifiedDenseOpticalFlow,
  applyVerifiedLocalDeformation,
  getOrAnalyzeAlignedFrame,
  type AlignmentStageTiming,
  type FrameAnalysisCacheRef,
} from "./local-deformation-alignment";
import { refineRegistrationUsingUnchangedRegions } from "./selective-composite";

export type { AlignmentStageTiming } from "./local-deformation-alignment";

export interface AutoAlignPlacedResultOptions extends Partial<RegistrationOptions> {
  verifyAfterApply?: boolean;
  localDeformationEnabled?: boolean;
  automaticMaskEnabled?: boolean;
  /** Receives the latest verified post-alignment frame for downstream color matching. */
  onFinalFrame?: (frame: RegistrationFrame) => void;
  /**
   * When true, dense optical flow is returned via `onDeferredOpticalFlow` and
   * its warped analysis frame is forwarded via `onFinalFrame`, allowing the
   * caller to fuse optical flow + spatial harmonization in one Smart Object write.
   */
  deferOpticalFlowApply?: boolean;
  onDeferredOpticalFlow?: (field: DenseOpticalFlowField) => void;
  /** Forwarded to `captureStablePlacedLayerFrame` (e.g. `{ inModal: true, executionContext }`). */
  captureOptions?: RegistrationCaptureOptions;
  /** Optional mutable timing accumulator for per-stage diagnostic telemetry. */
  timing?: AlignmentStageTiming;
}

const CHANGE_AWARE_REFINEMENT_THRESHOLD = 0.01;
const BASELINE_ROLLBACK_MIN_UNCHANGED_FRACTION = 0.3;
const BASELINE_ROLLBACK_TOLERANCE = 0.002;

const POST_VERIFICATION_MIN_TRANSLATION = 0.05;
const POST_VERIFICATION_MAX_TRANSLATION = 3;
const POST_VERIFICATION_MIN_SCORE_GAIN = 0.0001;

function rounded(value: number | undefined, digits = 4): number | undefined {
  if (!Number.isFinite(value)) return undefined;
  return Number(value!.toFixed(digits));
}

async function captureFrameTimed(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  width: number,
  height: number,
  captureOptions?: RegistrationCaptureOptions,
  timing?: AlignmentStageTiming,
) {
  const startedAt = Date.now();
  const captured = captureOptions
    ? await captureStablePlacedLayerFrame(
        documentId,
        layerId,
        bounds,
        width,
        height,
        captureOptions,
      )
    : await captureStablePlacedLayerFrame(
        documentId,
        layerId,
        bounds,
        width,
        height,
      );
  if (timing) timing.captureMs += Date.now() - startedAt;
  return captured;
}

function logGlobalRegistration(result: RegistrationResult): void {
  const diagnostics = result.diagnostics;
  recordDiagnostic("align", "global", {
    applied: result.success,
    model: result.model,
    confidence: rounded(result.confidence, 3),
    dx: rounded(diagnostics.translationX, 3),
    dy: rounded(diagnostics.translationY, 3),
    scaleX: rounded(diagnostics.scaleX ?? diagnostics.scale, 5),
    scaleY: rounded(diagnostics.scaleY ?? diagnostics.scale, 5),
    inliers: diagnostics.inliers,
    matches: diagnostics.matches,
    captureStable: diagnostics.captureStable,
    ms: diagnostics.elapsedMs,
    reason: diagnostics.reason,
  });
  console.log(
    "[Registration] Global alignment",
    JSON.stringify({
      applied: result.success,
      model: result.model,
      confidence: rounded(result.confidence, 3),
      matches:
        Number.isFinite(diagnostics.inliers) &&
        Number.isFinite(diagnostics.matches)
          ? `${diagnostics.inliers}/${diagnostics.matches}`
          : undefined,
      inlierRatio: rounded(diagnostics.inlierRatio, 3),
      coverage: rounded(diagnostics.coverage, 3),
      medianError: rounded(diagnostics.medianError, 3),
      structuralScore: rounded(diagnostics.structuralScore, 4),
      changedFraction: rounded(diagnostics.changedFraction, 3),
      transform: {
        translationX: rounded(diagnostics.translationX, 3),
        translationY: rounded(diagnostics.translationY, 3),
        scaleX: rounded(diagnostics.scaleX ?? diagnostics.scale, 6),
        scaleY: rounded(diagnostics.scaleY ?? diagnostics.scale, 6),
        rotationDegrees: rounded(diagnostics.rotationDegrees, 3),
      },
      refinement: {
        applied: diagnostics.refinementAccepted ?? false,
        scoreGain: rounded(
          diagnostics.refinementScoreAfter !== undefined &&
            diagnostics.refinementScoreBefore !== undefined
            ? diagnostics.refinementScoreAfter -
                diagnostics.refinementScoreBefore
            : undefined,
          5,
        ),
      },
      frame:
        diagnostics.refinementFrameWidth !== undefined &&
        diagnostics.refinementFrameHeight !== undefined
          ? `${diagnostics.refinementFrameWidth}x${diagnostics.refinementFrameHeight}`
          : undefined,
      captureStable: diagnostics.captureStable,
      acceptance: diagnostics.acceptanceMode,
      forced: diagnostics.forced ?? false,
      elapsedMs: diagnostics.elapsedMs,
      reason: diagnostics.reason,
    }),
  );
}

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
    automaticMaskEnabled = false,
    onFinalFrame,
    deferOpticalFlowApply = false,
    onDeferredOpticalFlow,
    captureOptions,
    timing,
    ...registrationOptions
  } = options;
  const globalRegOptions: Partial<RegistrationOptions> = {
    ...registrationOptions,
    computePhotometric: false,
  };
  let capture: Awaited<ReturnType<typeof captureStablePlacedLayerFrame>> = null;
  let result: RegistrationResult | null = null;
  // Establish the same document-space baseline used by Registration Lab.
  // Sampling the oversized native smart object can observe pixels outside the
  // target canvas and produces a different frame from the actual placement.
  await fitLayerToRegion(layerId, bounds, documentId);
  capture = await captureFrameTimed(
    documentId,
    layerId,
    bounds,
    reference.width,
    reference.height,
    captureOptions,
    timing,
  );
  if (capture) {
    const globalStart = Date.now();
    result = registerImages(reference, capture.frame, globalRegOptions);
    if (timing) timing.globalMs += Date.now() - globalStart;
  }
  if (!capture || !result) {
    return null;
  }
  result.diagnostics.captureAttempts = capture.attempts;
  result.diagnostics.captureStable = capture.stable;
  result.diagnostics.captureDifference = capture.sampledDifference;
  const shouldRunChangeAwareRefinement =
    result.success &&
    (automaticMaskEnabled ||
      (Number.isFinite(result.diagnostics.changedFraction) &&
        result.diagnostics.changedFraction >= CHANGE_AWARE_REFINEMENT_THRESHOLD));
  if (shouldRunChangeAwareRefinement) {
    const refineStart = Date.now();
    const refinement = refineRegistrationUsingUnchangedRegions(
      reference,
      capture.frame,
      result,
      globalRegOptions,
    );
    if (timing) timing.globalMs += Date.now() - refineStart;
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
      JSON.stringify({
        applied: refinement.diagnostics.applied,
        maskFraction: rounded(
          refinement.diagnostics.preliminaryMaskFraction,
          3,
        ),
        retainedFraction: rounded(refinement.diagnostics.retainedFraction, 3),
        scoreGain: rounded(refinement.diagnostics.scoreGain, 5),
        reason: refinement.diagnostics.reason,
      }),
    );
  }
  logGlobalRegistration(result);
  if (result.success) {
    await transformLayerByRegistration(
      layerId,
      result.transform,
      reference,
      bounds,
      documentId,
    );
    const analysisCache: FrameAnalysisCacheRef = { current: null };
    let latestFrame: RegistrationFrame | null = null;
    if (localDeformationEnabled) {
      latestFrame = await applyVerifiedLocalDeformation(
        documentId,
        layerId,
        bounds,
        reference,
        result,
        { captureOptions, analysisCache, timing },
      );
      recordDiagnostic("align", "local_warp", {
        applied: result.diagnostics.localDeformationApplied ?? false,
        anchors: result.diagnostics.localDeformationAcceptedPoints,
        scale: result.diagnostics.localDeformationAppliedScale,
        gain: rounded(result.diagnostics.localDeformationActualScoreGain, 5),
        maxDisp: rounded(
          result.diagnostics.localDeformationMaxDocumentDisplacement,
          3,
        ),
        reason: result.diagnostics.localDeformationReason,
      });
    }
    if (verifyAfterApply) {
      const verifyStart = Date.now();
      const verifiedFrame = await verifyAndRefineAppliedTranslation(
        documentId,
        layerId,
        bounds,
        reference,
        result,
        latestFrame,
        captureOptions,
        timing,
      );
      if (timing) timing.postVerifyMs += Date.now() - verifyStart;
      if (verifiedFrame) latestFrame = verifiedFrame;
    }

    // Fail-closed baseline safety net: if the aligned Smart Object render actually
    // degraded below the fast selection-fit baseline on unchanged regions, roll back
    // cleanly to fitLayerToRegion rather than keeping a misregistered transform.
    if (
      latestFrame &&
      !result.diagnostics.forced &&
      result.diagnostics.captureStable !== false
    ) {
      const rollbackStart = Date.now();
      const rolledBack = await maybeRollbackToSelectionFitBaseline(
        documentId,
        layerId,
        bounds,
        reference,
        capture.frame,
        latestFrame,
        result,
        analysisCache,
        timing,
      );
      if (timing) timing.rollbackMs += Date.now() - rollbackStart;
      if (rolledBack) {
        onFinalFrame?.(capture.frame);
        return result;
      }
    }

    if (localDeformationEnabled) {
      let deferredFlow: DenseOpticalFlowField | null = null;
      const opticalFlowFrame = await applyVerifiedDenseOpticalFlow(
        documentId,
        layerId,
        bounds,
        reference,
        result,
        latestFrame,
        {
          captureOptions,
          analysisCache,
          deferApply: deferOpticalFlowApply,
          onDeferredField: (field) => {
            deferredFlow = field;
            onDeferredOpticalFlow?.(field);
          },
          timing,
        },
      );
      if (!deferredFlow) {
        recordDiagnostic("align", "optical_flow", {
          applied: result.diagnostics.opticalFlowApplied ?? false,
          anchors: result.diagnostics.opticalFlowAnchors,
          maxDisp: rounded(
            result.diagnostics.opticalFlowMaxDocumentDisplacement,
            3,
          ),
          minJac: rounded(result.diagnostics.opticalFlowMinJacobianDet, 3),
          reason: result.diagnostics.opticalFlowReason,
        });
      }
      if (opticalFlowFrame) latestFrame = opticalFlowFrame;
    }

    if (latestFrame) {
      onFinalFrame?.(latestFrame);
    }
  } else if (capture.stable) {
    // Layer remains at fitLayerToRegion baseline; share the already-stable frame
    // so downstream color correction can run without a redundant capture round-trip.
    onFinalFrame?.(capture.frame);
  }
  return result;
}

function applyMaskToFrame(
  frame: RegistrationFrame,
  validMask?: Uint8Array,
): RegistrationFrame {
  if (!validMask) return frame;
  const combined = new Uint8Array(validMask.length);
  for (let i = 0; i < combined.length; i++) {
    if (validMask[i] && (!frame.validMask || frame.validMask[i])) {
      combined[i] = 255;
    }
  }
  return { ...frame, validMask: combined };
}

async function maybeRollbackToSelectionFitBaseline(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  reference: RegistrationFrame,
  baselineFrame: RegistrationFrame,
  alignedFrame: RegistrationFrame,
  result: RegistrationResult,
  analysisCache?: FrameAnalysisCacheRef,
  timing?: AlignmentStageTiming,
): Promise<boolean> {
  const analysis = getOrAnalyzeAlignedFrame(
    reference,
    alignedFrame,
    BASELINE_ROLLBACK_MIN_UNCHANGED_FRACTION,
    analysisCache,
    timing,
  );
  const {
    evalReference,
    evalMoving: evalAligned,
    evalRefStructural: refStructural,
    evalMovStructural: movStructural,
  } = analysis;
  const evalBaseline = applyMaskToFrame(baselineFrame, evalReference.validMask);

  let alignedScore = analysis.structuralScore;
  if (alignedScore === undefined) {
    const precomputedBoth =
      refStructural || movStructural
        ? {
            ...(refStructural ? { referenceStructural: refStructural } : {}),
            ...(movStructural ? { movingStructural: movStructural } : {}),
          }
        : undefined;
    const maskedAligned = applyMaskToFrame(evalAligned, evalReference.validMask);
    alignedScore = precomputedBoth
      ? localDeformationStructuralScore(
          evalReference,
          maskedAligned,
          precomputedBoth,
        )
      : localDeformationStructuralScore(evalReference, maskedAligned);
    analysis.structuralScore = alignedScore;
  }

  const baselineScore = refStructural
    ? localDeformationStructuralScore(evalReference, evalBaseline, {
        referenceStructural: refStructural,
      })
    : localDeformationStructuralScore(evalReference, evalBaseline);
  if (
    !Number.isFinite(alignedScore) ||
    !Number.isFinite(baselineScore) ||
    alignedScore >= baselineScore - BASELINE_ROLLBACK_TOLERANCE
  ) {
    return false;
  }

  await resetSmartObjectTransform(layerId, documentId);
  await fitLayerToRegion(layerId, bounds, documentId);
  result.success = false;
  result.diagnostics.baselineRollbackApplied = true;
  result.diagnostics.localDeformationApplied = false;
  result.diagnostics.postVerificationApplied = false;
  result.diagnostics.reason =
    "aligned render degraded below selection fit baseline";
  recordDiagnostic("align", "baseline_rollback", {
    baselineScore: rounded(baselineScore, 5),
    alignedScore: rounded(alignedScore, 5),
    delta: rounded(alignedScore - baselineScore, 5),
    reason: result.diagnostics.reason,
  });
  console.log(
    "[Registration] Baseline rollback",
    JSON.stringify({
      baselineScore: rounded(baselineScore, 5),
      alignedScore: rounded(alignedScore, 5),
      delta: rounded(alignedScore - baselineScore, 5),
      reason: result.diagnostics.reason,
    }),
  );
  return true;
}

async function verifyAndRefineAppliedTranslation(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  reference: RegistrationFrame,
  result: RegistrationResult,
  preCapturedFrame?: RegistrationFrame | null,
  captureOptions?: RegistrationCaptureOptions,
  timing?: AlignmentStageTiming,
): Promise<RegistrationFrame | null> {
  if (result.diagnostics.forced) {
    result.diagnostics.postVerificationApplied = false;
    result.diagnostics.postVerificationReason =
      "forced geometry is not safe for post verification";
    logPostVerification(result);
    return preCapturedFrame ?? null;
  }
  if (result.diagnostics.captureStable === false) {
    result.diagnostics.postVerificationApplied = false;
    result.diagnostics.postVerificationReason = "baseline capture was unstable";
    logPostVerification(result);
    return preCapturedFrame ?? null;
  }
  const verification = preCapturedFrame
    ? { frame: preCapturedFrame, attempts: 1, stable: true, sampledDifference: 0 }
    : await captureFrameTimed(
        documentId,
        layerId,
        bounds,
        reference.width,
        reference.height,
        captureOptions,
        timing,
      );
  if (!verification) {
    result.diagnostics.postVerificationApplied = false;
    result.diagnostics.postVerificationReason =
      "post-apply capture unavailable";
    logPostVerification(result);
    return null;
  }
  if (!verification.stable) {
    result.diagnostics.postVerificationApplied = false;
    result.diagnostics.postVerificationReason = "post-apply capture unstable";
    logPostVerification(result, {
      captureStable: false,
      captureAttempts: verification.attempts,
      captureDifference: verification.sampledDifference,
    });
    return null;
  }

  let residual: ReturnType<typeof refineResidualTranslation>;
  try {
    residual = refineResidualTranslation(reference, verification.frame);
  } catch {
    result.diagnostics.postVerificationApplied = false;
    result.diagnostics.postVerificationReason =
      "insufficient valid registration pixels";
    logPostVerification(result);
    return verification.frame;
  }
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
    return verification.frame;
  }

  await transformLayerByRegistration(
    layerId,
    residual.transform,
    reference,
    bounds,
    documentId,
  );

  const finalCapture = await captureFrameTimed(
    documentId,
    layerId,
    bounds,
    reference.width,
    reference.height,
    captureOptions,
    timing,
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
    return verification.frame;
  }

  let finalResidual: ReturnType<typeof refineResidualTranslation>;
  try {
    finalResidual = refineResidualTranslation(reference, finalCapture.frame);
  } catch {
    await rollbackResidualTranslation(
      documentId,
      layerId,
      bounds,
      reference,
      residual.transform,
    );
    result.diagnostics.postVerificationApplied = false;
    result.diagnostics.postVerificationReason =
      "insufficient valid registration pixels";
    logPostVerification(result, {
      captureStable: true,
      scoreGain,
      residualDocumentX,
      residualDocumentY,
      rolledBack: true,
    });
    return verification.frame;
  }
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
  return result.diagnostics.postVerificationApplied
    ? finalCapture.frame
    : verification.frame;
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
  const numberDetail = (key: string, digits = 4) =>
    typeof details[key] === "number"
      ? rounded(details[key] as number, digits)
      : undefined;
  recordDiagnostic("align", "post_verify", {
    applied: result.diagnostics.postVerificationApplied ?? false,
    dx: numberDetail("residualDocumentX", 3),
    dy: numberDetail("residualDocumentY", 3),
    actualGain: numberDetail("actualScoreGain", 5),
    rolledBack: details.rolledBack,
    reason: result.diagnostics.postVerificationReason,
  });
  console.log(
    "[Registration] Post-apply verification",
    JSON.stringify({
      applied: result.diagnostics.postVerificationApplied ?? false,
      residualTranslationX: rounded(
        result.diagnostics.postVerificationTranslationX,
        3,
      ),
      residualTranslationY: rounded(
        result.diagnostics.postVerificationTranslationY,
        3,
      ),
      predictedGain: numberDetail("scoreGain", 5),
      actualGain: numberDetail("actualScoreGain", 5),
      residualDocumentX: numberDetail("residualDocumentX", 3),
      residualDocumentY: numberDetail("residualDocumentY", 3),
      finalResidualDocumentX: numberDetail("finalResidualDocumentX", 3),
      finalResidualDocumentY: numberDetail("finalResidualDocumentY", 3),
      captureStable: details.captureStable,
      rolledBack: details.rolledBack,
      reason: result.diagnostics.postVerificationReason,
    }),
  );
}
