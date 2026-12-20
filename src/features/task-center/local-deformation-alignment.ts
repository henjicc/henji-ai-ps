import {
  buildStructuralImage,
  createUnchangedRegistrationFrames,
  detectChangeMask,
  estimateDenseOpticalFlow,
  estimateLocalDeformation,
  localDeformationStructuralScore,
  scaleLocalDeformation,
  warpPixelsByOpticalFlow,
  type ChangeMaskResult,
  type DenseOpticalFlowField,
  type RegistrationFrame,
  type RegistrationResult,
  type StructuralImage,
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
import {
  captureStablePlacedLayerFrame,
  type RegistrationCaptureOptions,
} from "../../photoshop/queries/registration";
import type { SelectionBounds } from "../../photoshop/queries/selection";

const MAX_DOCUMENT_DISPLACEMENT = 14;
const MAX_OPTICAL_FLOW_DOCUMENT_DISPLACEMENT = 12;
const MIN_ACTUAL_SCORE_GAIN = 0.0005;
const MIN_UNCHANGED_FRACTION = 0.3;
const EARLY_EXIT_STRUCTURAL_SCORE = 0.97;
const WARP_TRIAL_SCALES = [1, 0.5, -0.5] as const;

export interface FrameAnalysisCache {
  frame: RegistrationFrame;
  changeMask: ChangeMaskResult;
  retainedFraction?: number;
  evalReference: RegistrationFrame;
  evalMoving: RegistrationFrame;
  evalRefStructural?: StructuralImage;
  evalMovStructural?: StructuralImage;
  structuralScore?: number;
}

export interface FrameAnalysisCacheRef {
  current: FrameAnalysisCache | null;
}

export interface AlignmentStageTiming {
  captureMs: number;
  globalMs: number;
  changeMaskMs: number;
  localDeformMs: number;
  postVerifyMs: number;
  rollbackMs: number;
  opticalFlowMs: number;
}

export interface LocalDeformationApplyOptions {
  captureOptions?: RegistrationCaptureOptions;
  analysisCache?: FrameAnalysisCacheRef;
  timing?: AlignmentStageTiming;
}

export interface DenseOpticalFlowApplyOptions {
  captureOptions?: RegistrationCaptureOptions;
  analysisCache?: FrameAnalysisCacheRef;
  /**
   * When true, returns an in-memory optical-flow-warped analysis frame and
   * hands the accepted field to `onDeferredField` so the caller can fuse
   * optical flow + spatial harmonization into a single Smart Object replace.
   */
  deferApply?: boolean;
  onDeferredField?: (field: DenseOpticalFlowField) => void;
  timing?: AlignmentStageTiming;
}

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

export function tryBuildStructuralImage(
  frame: RegistrationFrame,
): StructuralImage | undefined {
  if (typeof buildStructuralImage !== "function") return undefined;
  try {
    return buildStructuralImage(frame);
  } catch {
    return undefined;
  }
}

/**
 * Compute or reuse the unchanged-region change mask, masked evaluation frames,
 * and precomputed structural gradient representations for `moving`.
 */
export function getOrAnalyzeAlignedFrame(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  minUnchangedFraction = MIN_UNCHANGED_FRACTION,
  cacheRef?: FrameAnalysisCacheRef,
  timing?: AlignmentStageTiming,
  precomputedMask?: ChangeMaskResult | null,
): FrameAnalysisCache {
  if (cacheRef?.current && cacheRef.current.frame === moving) {
    return cacheRef.current;
  }

  let localMask: ChangeMaskResult;
  if (
    precomputedMask &&
    precomputedMask.width === reference.width &&
    precomputedMask.height === reference.height
  ) {
    localMask = precomputedMask;
  } else {
    const maskStart = Date.now();
    localMask = detectChangeMask(reference, moving, {
      a: 1,
      b: 0,
      tx: 0,
      ty: 0,
    });
    if (timing) timing.changeMaskMs += Date.now() - maskStart;
  }

  let evalReference = reference;
  let evalMoving = moving;
  let retainedFraction: number | undefined;
  if (localMask.diagnostics.reliable) {
    const unchanged = createUnchangedRegistrationFrames(
      reference,
      moving,
      { a: 1, b: 0, tx: 0, ty: 0 },
      localMask,
    );
    retainedFraction = unchanged.retainedFraction;
    if (unchanged.retainedFraction >= minUnchangedFraction) {
      evalReference = unchanged.reference;
      evalMoving = unchanged.moving;
    }
  }

  const evalRefStructural = tryBuildStructuralImage(evalReference);
  const evalMovStructural = tryBuildStructuralImage(evalMoving);
  const entry: FrameAnalysisCache = {
    frame: moving,
    changeMask: localMask,
    retainedFraction,
    evalReference,
    evalMoving,
    evalRefStructural,
    evalMovStructural,
  };
  if (cacheRef) {
    cacheRef.current = entry;
  }
  return entry;
}

/**
 * Warp an analysis `RegistrationFrame` in memory by a validated
 * `DenseOpticalFlowField`, preserving `validMask` accurately across boundaries.
 */
export function warpFrameByOpticalFlowInMemory(
  frame: RegistrationFrame,
  field: DenseOpticalFlowField,
): RegistrationFrame {
  const { width, height, components, data, validMask } = frame;
  if (
    !field.accepted ||
    width <= 0 ||
    height <= 0 ||
    (components !== 3 && components !== 4)
  ) {
    return frame;
  }
  const warpedData = warpPixelsByOpticalFlow(
    data,
    width,
    height,
    components,
    field,
  );
  if (!validMask) {
    return { width, height, components, data: warpedData };
  }

  const outMask = new Uint8Array(width * height);
  const scaleX = width / Math.max(1, field.frameWidth);
  const scaleY = height / Math.max(1, field.frameHeight);
  const gw = field.gridWidth;
  const gh = field.gridHeight;
  const maxGx = gw - 1;
  const maxGy = gh - 1;
  const disp = field.displacements;
  const invW = 1 / width;
  const invH = 1 / height;
  const maxX = width - 1;
  const maxY = height - 1;

  const x0Off = new Int32Array(width);
  const x1Off = new Int32Array(width);
  const fxArr = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    let gx = (x + 0.5) * invW * maxGx;
    if (gx < 0) gx = 0;
    else if (gx > maxGx) gx = maxGx;
    const gx0 = gx | 0;
    const gx1 = gx0 < maxGx ? gx0 + 1 : maxGx;
    x0Off[x] = gx0 * 2;
    x1Off[x] = gx1 * 2;
    fxArr[x] = gx - gx0;
  }
  const rowDisp = new Float32Array(gw * 2);

  for (let y = 0; y < height; y++) {
    let gy = (y + 0.5) * invH * maxGy;
    if (gy < 0) gy = 0;
    else if (gy > maxGy) gy = maxGy;
    const gy0 = gy | 0;
    const gy1 = gy0 < maxGy ? gy0 + 1 : maxGy;
    const fyG = gy - gy0;
    const invFyG = 1 - fyG;
    const r0Base = gy0 * gw * 2;
    const r1Base = gy1 * gw * 2;
    for (let i = 0; i < gw * 2; i++) {
      rowDisp[i] = disp[r0Base + i] * invFyG + disp[r1Base + i] * fyG;
    }

    const rowIdx = y * width;
    for (let x = 0; x < width; x++) {
      const o0 = x0Off[x];
      const o1 = x1Off[x];
      const fxG = fxArr[x];
      const invFxG = 1 - fxG;
      const dx = (rowDisp[o0] * invFxG + rowDisp[o1] * fxG) * scaleX;
      const dy = (rowDisp[o0 + 1] * invFxG + rowDisp[o1 + 1] * fxG) * scaleY;
      const sx = x - dx;
      const sy = y - dy;
      if (sx < 0 || sy < 0 || sx > maxX || sy > maxY) continue;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const p00 = y0 * width + x0;
      const p10 = y0 * width + x1;
      const p01 = y1 * width + x0;
      const p11 = y1 * width + x1;
      if (validMask[p00] && validMask[p10] && validMask[p01] && validMask[p11]) {
        outMask[rowIdx + x] = 255;
      }
    }
  }
  return { width, height, components, data: warpedData, validMask: outMask };
}

async function capturePlacedFrame(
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

export async function applyVerifiedLocalDeformation(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  reference: RegistrationFrame,
  result: RegistrationResult,
  options?: LocalDeformationApplyOptions,
): Promise<RegistrationFrame | null> {
  const stageStart = Date.now();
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
  const verification = await capturePlacedFrame(
    documentId,
    layerId,
    bounds,
    reference.width,
    reference.height,
    options?.captureOptions,
    options?.timing,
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

  const analysis = getOrAnalyzeAlignedFrame(
    reference,
    verification.frame,
    MIN_UNCHANGED_FRACTION,
    options?.analysisCache,
    options?.timing,
  );
  const {
    changeMask: localMask,
    retainedFraction,
    evalReference: evaluationReference,
    evalMoving: evaluationMoving,
    evalRefStructural: refStructural,
    evalMovStructural: movStructural,
  } = analysis;
  const localMaskFraction = localMask.diagnostics.maskFraction;
  result.diagnostics.localDeformationMaskReliable =
    localMask.diagnostics.reliable;
  result.diagnostics.localDeformationMaskReason =
    localMask.diagnostics.fallbackReason;

  const precomputedBoth =
    refStructural || movStructural
      ? {
          ...(refStructural ? { referenceStructural: refStructural } : {}),
          ...(movStructural ? { movingStructural: movStructural } : {}),
        }
      : undefined;
  const precomputedRefOnly = refStructural
    ? { referenceStructural: refStructural }
    : undefined;

  // Fast early-exit gate: skip expensive 4x4 patch search and Smart Object warps
  // when global alignment already aligns unchanged structure to near-pixel precision.
  const combinedEvaluationMoving = combineEvaluationMask(
    evaluationMoving,
    evaluationReference,
  );
  const baselineScore = precomputedBoth
    ? localDeformationStructuralScore(
        evaluationReference,
        combinedEvaluationMoving,
        precomputedBoth,
      )
    : localDeformationStructuralScore(
        evaluationReference,
        combinedEvaluationMoving,
      );
  analysis.structuralScore = baselineScore;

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
    if (options?.timing) options.timing.localDeformMs += Date.now() - stageStart;
    return verification.frame;
  }

  const deformation = precomputedBoth
    ? estimateLocalDeformation(
        evaluationReference,
        evaluationMoving,
        precomputedBoth,
      )
    : estimateLocalDeformation(evaluationReference, evaluationMoving);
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
    if (options?.timing) options.timing.localDeformMs += Date.now() - stageStart;
    return verification.frame;
  }
  if (maxDocumentDisplacement > MAX_DOCUMENT_DISPLACEMENT) {
    result.diagnostics.localDeformationApplied = false;
    result.diagnostics.localDeformationReason =
      "local deformation exceeds document-space safety limit";
    logLocalDeformation(result);
    if (options?.timing) options.timing.localDeformMs += Date.now() - stageStart;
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
      const finalCapture = await capturePlacedFrame(
        documentId,
        layerId,
        bounds,
        reference.width,
        reference.height,
        options?.captureOptions,
        options?.timing,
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
      const combinedTrial = combineEvaluationMask(
        finalCapture.frame,
        evaluationReference,
      );
      const finalScore = precomputedRefOnly
        ? localDeformationStructuralScore(
            evaluationReference,
            combinedTrial,
            precomputedRefOnly,
          )
        : localDeformationStructuralScore(evaluationReference, combinedTrial);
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
        if (options?.analysisCache) {
          options.analysisCache.current = null;
        }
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
    if (options?.timing) options.timing.localDeformMs += Date.now() - stageStart;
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
    if (options?.timing) options.timing.localDeformMs += Date.now() - stageStart;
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
  options?: DenseOpticalFlowApplyOptions,
): Promise<RegistrationFrame | null> {
  const stageStart = Date.now();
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
    const capture = await capturePlacedFrame(
      documentId,
      layerId,
      bounds,
      reference.width,
      reference.height,
      options?.captureOptions,
      options?.timing,
    );
    if (!capture || !capture.stable) {
      result.diagnostics.opticalFlowApplied = false;
      result.diagnostics.opticalFlowReason = capture
        ? "optical-flow capture was unstable"
        : "optical-flow capture was unavailable";
      logDenseOpticalFlow(result);
      if (options?.timing) {
        options.timing.opticalFlowMs += Date.now() - stageStart;
      }
      return null;
    }
    currentFrame = capture.frame;
  }

  const analysis = getOrAnalyzeAlignedFrame(
    reference,
    currentFrame,
    MIN_UNCHANGED_FRACTION,
    options?.analysisCache,
    options?.timing,
  );
  const {
    evalReference: evaluationReference,
    evalMoving: evaluationMoving,
    evalRefStructural: refStructural,
    evalMovStructural: movStructural,
  } = analysis;

  let currentScore = analysis.structuralScore;
  if (currentScore === undefined) {
    const precomputedBoth =
      refStructural || movStructural
        ? {
            ...(refStructural ? { referenceStructural: refStructural } : {}),
            ...(movStructural ? { movingStructural: movStructural } : {}),
          }
        : undefined;
    const combinedMoving = combineEvaluationMask(
      evaluationMoving,
      evaluationReference,
    );
    currentScore = precomputedBoth
      ? localDeformationStructuralScore(
          evaluationReference,
          combinedMoving,
          precomputedBoth,
        )
      : localDeformationStructuralScore(evaluationReference, combinedMoving);
    analysis.structuralScore = currentScore;
  }

  if (
    Number.isFinite(currentScore) &&
    currentScore >= EARLY_EXIT_STRUCTURAL_SCORE
  ) {
    result.diagnostics.opticalFlowApplied = false;
    result.diagnostics.opticalFlowScoreBefore = currentScore;
    result.diagnostics.opticalFlowReason =
      "aligned render already meets structural precision";
    logDenseOpticalFlow(result);
    if (options?.timing) {
      options.timing.opticalFlowMs += Date.now() - stageStart;
    }
    return currentFrame;
  }

  const flowPrecomputed =
    refStructural || movStructural || Number.isFinite(currentScore)
      ? {
          ...(refStructural ? { referenceStructural: refStructural } : {}),
          ...(movStructural ? { movingStructural: movStructural } : {}),
          ...(Number.isFinite(currentScore) ? { currentScore } : {}),
        }
      : undefined;
  const field = flowPrecomputed
    ? estimateDenseOpticalFlow(
        evaluationReference,
        evaluationMoving,
        flowPrecomputed,
      )
    : estimateDenseOpticalFlow(evaluationReference, evaluationMoving);
  if (!field) {
    result.diagnostics.opticalFlowApplied = false;
    result.diagnostics.opticalFlowReason = "optical-flow estimation unavailable";
    logDenseOpticalFlow(result);
    if (options?.timing) {
      options.timing.opticalFlowMs += Date.now() - stageStart;
    }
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
    if (options?.timing) {
      options.timing.opticalFlowMs += Date.now() - stageStart;
    }
    return currentFrame;
  }
  if (maxDocumentDisplacement > MAX_OPTICAL_FLOW_DOCUMENT_DISPLACEMENT) {
    result.diagnostics.opticalFlowApplied = false;
    result.diagnostics.opticalFlowReason =
      "optical-flow displacement exceeds document-space safety limit";
    logDenseOpticalFlow(result);
    if (options?.timing) {
      options.timing.opticalFlowMs += Date.now() - stageStart;
    }
    return currentFrame;
  }

  if (options?.deferApply) {
    options.onDeferredField?.(field);
    if (options.analysisCache) {
      options.analysisCache.current = null;
    }
    if (options.timing) {
      options.timing.opticalFlowMs += Date.now() - stageStart;
    }
    return warpFrameByOpticalFlowInMemory(currentFrame, field);
  }

  try {
    const executionContext = options?.captureOptions?.executionContext;
    const applied = await applyOpticalFlowWarpToSmartObject({
      documentId,
      layerId,
      bounds,
      field,
      ...(executionContext !== undefined ? { executionContext } : {}),
    });
    if (!applied) {
      result.diagnostics.opticalFlowApplied = false;
      result.diagnostics.opticalFlowReason = "smart-object-optical-flow-skipped";
      logDenseOpticalFlow(result);
      if (options?.timing) {
        options.timing.opticalFlowMs += Date.now() - stageStart;
      }
      return currentFrame;
    }
    result.diagnostics.opticalFlowApplied = true;
    result.diagnostics.opticalFlowReason = undefined;
    logDenseOpticalFlow(result);
    if (options?.analysisCache) {
      options.analysisCache.current = null;
    }

    const postFlowCapture = await capturePlacedFrame(
      documentId,
      layerId,
      bounds,
      reference.width,
      reference.height,
      options?.captureOptions,
      options?.timing,
    );
    if (options?.timing) {
      options.timing.opticalFlowMs += Date.now() - stageStart;
    }
    return postFlowCapture?.stable ? postFlowCapture.frame : currentFrame;
  } catch (error) {
    result.diagnostics.opticalFlowApplied = false;
    result.diagnostics.opticalFlowReason =
      error instanceof Error ? error.message : String(error);
    logDenseOpticalFlow(result);
    if (options?.timing) {
      options.timing.opticalFlowMs += Date.now() - stageStart;
    }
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
