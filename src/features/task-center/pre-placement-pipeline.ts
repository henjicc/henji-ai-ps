import {
  chooseFitModeForMedia,
  type InspectedImageMedia,
} from "../../core/media/image-inspection";
import {
  clampRegionToDocument,
  decodeImageToRgba,
  renderSourceToReferenceFrame,
} from "../../core/media/in-memory-frame";
import {
  estimateDenseOpticalFlow,
  estimateLocalDeformation,
  fitPhotometricModel,
  fitSpatialColorField,
  localDeformationStructuralScore,
  prepareSmoothedFrame,
  registerImages,
  transformComponents,
  warpFrameByLocalDeformation,
  type DenseOpticalFlowField,
  type LocalDeformationResult,
  type PhotometricModel,
  type PreparedSmoothedFramePair,
  type RegistrationFrame,
  type RegistrationOptions,
  type RegistrationResult,
  type SimilarityTransform,
  type SpatialColorField,
} from "../../core/registration";
import type { resolveRegistrationQuality } from "../../core/registration";
import type { SelectionBounds } from "../../photoshop/queries/selection";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import {
  getOrAnalyzeAlignedFrame,
  warpFrameByOpticalFlowInMemory,
  type AlignmentStageTiming,
  type FrameAnalysisCacheRef,
} from "./local-deformation-alignment";
import {
  computeSelectiveCompositeMask,
  evaluateSelectiveCompositeMask,
  refineRegistrationUsingUnchangedRegions,
  type SelectiveCompositeResult,
} from "./selective-composite";

const IDENTITY_TRANSFORM: SimilarityTransform = { a: 1, b: 0, tx: 0, ty: 0 };
const CHANGE_AWARE_REFINEMENT_THRESHOLD = 0.01;
const MIN_UNCHANGED_FRACTION = 0.3;
const EARLY_EXIT_STRUCTURAL_SCORE = 0.97;
const MAX_LOCAL_DOCUMENT_DISPLACEMENT = 14;
const MAX_OPTICAL_FLOW_DOCUMENT_DISPLACEMENT = 12;
const MIN_LOCAL_ACTUAL_SCORE_GAIN = 0.0005;
const BASELINE_ROLLBACK_TOLERANCE = 0.002;
const WARP_TRIAL_SCALES = [1, 0.5, -0.5] as const;

export interface PrePlacementTiming {
  decodeMs: number;
  renderMs: number;
  globalMs: number;
  changeMaskMs: number;
  localDeformMs: number;
  rollbackMs: number;
  opticalFlowMs: number;
  photometricMs: number;
  spatialMs: number;
  autoMaskMs: number;
  precomputeTotalMs: number;
}

export interface PrePlacementPipelineInput {
  imageBytes: Uint8Array;
  media: InspectedImageMedia;
  documentMode?: unknown;
  documentBounds: { width: number; height: number } | null;
  targetRegion: SelectionBounds;
  registrationReference: RegistrationFrame;
  autoAlignmentEnabled: boolean;
  colorCorrectionEnabled: boolean;
  automaticMaskEnabled: boolean;
  featherRadius: number;
  registrationProfile: ReturnType<typeof resolveRegistrationQuality>;
  isCancelled?: () => boolean;
}

export interface InMemoryPrePlacementPlan {
  mode: "in_memory";
  registrationResult: RegistrationResult | null;
  applyGlobalTransform: boolean;
  localDeformation: LocalDeformationResult | null;
  localDeformationScale: number | null;
  opticalFlowField: DenseOpticalFlowField | null;
  photometric: PhotometricModel | null;
  spatialField: SpatialColorField | null;
  colorSkipReason: string | null;
  colorMode: string;
  selectiveComposite: SelectiveCompositeResult | null;
  timing: PrePlacementTiming;
}

export interface PsFallbackPrePlacementPlan {
  mode: "ps_fallback";
  fallbackReason: string;
  timing: PrePlacementTiming;
}

export type PrePlacementPlan =
  | InMemoryPrePlacementPlan
  | PsFallbackPrePlacementPlan;

function emptyTiming(): PrePlacementTiming {
  return {
    decodeMs: 0,
    renderMs: 0,
    globalMs: 0,
    changeMaskMs: 0,
    localDeformMs: 0,
    rollbackMs: 0,
    opticalFlowMs: 0,
    photometricMs: 0,
    spatialMs: 0,
    autoMaskMs: 0,
    precomputeTotalMs: 0,
  };
}

function rounded(value: number | undefined, digits = 4): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Number(value.toFixed(digits));
}

/**
 * Only RGB documents qualify for the in-memory pipeline. CMYK, Lab, Grayscale,
 * Duotone, Indexed, and unknown/missing document modes fall back to Photoshop's
 * native ACE color engine and Imaging API sampling path.
 */
export function isRgbDocumentMode(mode: unknown): boolean {
  if (typeof mode === "string") {
    const normalized = mode.trim().toLowerCase();
    return (
      normalized === "rgbcolormode" ||
      normalized === "rgbcolor" ||
      normalized === "rgb"
    );
  }
  if (mode && typeof mode === "object" && "_value" in mode) {
    return isRgbDocumentMode((mode as { _value?: unknown })._value);
  }
  return false;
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

function attachPhotometricDiagnostics(
  registrationResult: RegistrationResult | null,
  photometric: PhotometricModel | null,
): void {
  if (!registrationResult?.diagnostics || !photometric) return;
  registrationResult.photometric = photometric;
  registrationResult.diagnostics.photometricKind = photometric.kind;
  registrationResult.diagnostics.photometricAccepted = photometric.accepted;
  registrationResult.diagnostics.photometricRejectionReason =
    photometric.rejectionReason;
  registrationResult.diagnostics.photometricBaselineRmse =
    photometric.baselineRmse;
  registrationResult.diagnostics.colorRmse = photometric.rmse;
  registrationResult.diagnostics.photometricImprovement =
    photometric.validationImprovement;
  registrationResult.diagnostics.photometricExcludedFraction =
    photometric.excludedFraction;
  registrationResult.diagnostics.photometricHasColorMatrix = Boolean(
    photometric.colorMatrix,
  );
  registrationResult.diagnostics.photometricOklabRmse = photometric.oklabRmse;
  registrationResult.diagnostics.photometricBaselineOklabRmse =
    photometric.baselineOklabRmse;
}

/**
 * Resample a `RegistrationFrame` in memory by a global `SimilarityTransform`
 * (moving -> reference) via inverse-mapping bilinear interpolation, matching
 * `inverseTransformPoint` in `src/core/registration/transform.ts`.
 */
export function warpFrameByGlobalTransform(
  frame: RegistrationFrame,
  transform: SimilarityTransform,
): RegistrationFrame {
  const { width, height, components, data, validMask } = frame;
  const { a, b, c, d } = transformComponents(transform);
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-8 || width <= 0 || height <= 0) {
    return frame;
  }
  if (
    a === 1 &&
    b === 0 &&
    c === 0 &&
    d === 1 &&
    transform.tx === 0 &&
    transform.ty === 0
  ) {
    return frame;
  }

  const invDet = 1 / det;
  const ia = d * invDet;
  const ic = -c * invDet;
  const ib = -b * invDet;
  const id = a * invDet;
  const tx = transform.tx;
  const ty = transform.ty;
  const maxX = width - 1;
  const maxY = height - 1;

  const out = new Uint8Array(data.length);
  const outMask = new Uint8Array(width * height);

  for (let y = 0; y < height; y += 1) {
    const dyT = y - ty;
    const baseSx = ic * dyT - ia * tx;
    const baseSy = id * dyT - ib * tx;
    const rowIdx = y * width;

    for (let x = 0; x < width; x += 1) {
      const sx = ia * x + baseSx;
      const sy = ib * x + baseSy;
      if (sx < 0 || sy < 0 || sx > maxX || sy > maxY) continue;

      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const p00 = y0 * width + x0;
      const p10 = y0 * width + x1;
      const p01 = y1 * width + x0;
      const p11 = y1 * width + x1;
      if (
        validMask &&
        (!validMask[p00] || !validMask[p10] || !validMask[p01] || !validMask[p11])
      ) {
        continue;
      }

      const fx = sx - x0;
      const fy = sy - y0;
      const invFx = 1 - fx;
      const invFy = 1 - fy;
      const w00 = invFx * invFy;
      const w10 = fx * invFy;
      const w01 = invFx * fy;
      const w11 = fx * fy;

      const idx = rowIdx + x;
      const dstOff = idx * components;
      const o00 = p00 * components;
      const o10 = p10 * components;
      const o01 = p01 * components;
      const o11 = p11 * components;
      if (components === 4) {
        out[dstOff] = Math.round(
          data[o00] * w00 +
            data[o10] * w10 +
            data[o01] * w01 +
            data[o11] * w11,
        );
        out[dstOff + 1] = Math.round(
          data[o00 + 1] * w00 +
            data[o10 + 1] * w10 +
            data[o01 + 1] * w01 +
            data[o11 + 1] * w11,
        );
        out[dstOff + 2] = Math.round(
          data[o00 + 2] * w00 +
            data[o10 + 2] * w10 +
            data[o01 + 2] * w01 +
            data[o11 + 2] * w11,
        );
        out[dstOff + 3] = Math.round(
          data[o00 + 3] * w00 +
            data[o10 + 3] * w10 +
            data[o01 + 3] * w01 +
            data[o11 + 3] * w11,
        );
      } else if (components === 3) {
        out[dstOff] = Math.round(
          data[o00] * w00 +
            data[o10] * w10 +
            data[o01] * w01 +
            data[o11] * w11,
        );
        out[dstOff + 1] = Math.round(
          data[o00 + 1] * w00 +
            data[o10 + 1] * w10 +
            data[o01 + 1] * w01 +
            data[o11 + 1] * w11,
        );
        out[dstOff + 2] = Math.round(
          data[o00 + 2] * w00 +
            data[o10 + 2] * w10 +
            data[o01 + 2] * w01 +
            data[o11 + 2] * w11,
        );
      } else {
        for (let ch = 0; ch < components; ch += 1) {
          out[dstOff + ch] = Math.round(
            data[o00 + ch] * w00 +
              data[o10 + ch] * w10 +
              data[o01 + ch] * w01 +
              data[o11 + ch] * w11,
          );
        }
      }
      outMask[idx] = 255;
    }
  }

  return { width, height, components, data: out, validMask: outMask };
}

function logInMemoryGlobalRegistration(result: RegistrationResult): void {
  const d = result.diagnostics;
  recordDiagnostic("align", "global", {
    mode: "in_memory",
    applied: result.success,
    model: result.model,
    confidence: rounded(result.confidence, 3),
    dx: rounded(d.translationX, 3),
    dy: rounded(d.translationY, 3),
    scaleX: rounded(d.scaleX ?? d.scale, 5),
    scaleY: rounded(d.scaleY ?? d.scale, 5),
    inliers: d.inliers,
    matches: d.matches,
    captureStable: true,
    ms: d.elapsedMs,
    reason: d.reason,
  });
}

/**
 * Pure in-memory pre-placement alignment, local deformation, dense optical flow,
 * photometric, spatial harmonization, and automatic change-mask planner.
 *
 * Runs completely before Photoshop `executeAsModal` with zero
 * `captureStablePlacedLayerFrame` polling rounds. Falls back cleanly to
 * `{ mode: "ps_fallback" }` whenever any strict admission gate is not met
 * (non-RGB document, non-sRGB ICC, transparent cutout, vector, or decoder unavailable).
 */
export async function runPrePlacementPipeline(
  input: PrePlacementPipelineInput,
): Promise<PrePlacementPlan> {
  const totalStart = Date.now();
  const timing = emptyTiming();
  const {
    imageBytes,
    media,
    documentMode,
    documentBounds,
    targetRegion,
    registrationReference,
    autoAlignmentEnabled,
    colorCorrectionEnabled,
    automaticMaskEnabled,
    featherRadius,
    registrationProfile,
    isCancelled,
  } = input;

  const checkCancelled = () => {
    if (isCancelled?.()) throw new Error("Cancelled");
  };
  const fallback = (fallbackReason: string): PsFallbackPrePlacementPlan => {
    timing.precomputeTotalMs = Date.now() - totalStart;
    return { mode: "ps_fallback", fallbackReason, timing };
  };

  if (!autoAlignmentEnabled && !colorCorrectionEnabled) {
    return fallback("postprocess-disabled");
  }
  if (!isRgbDocumentMode(documentMode)) {
    return fallback("non-rgb-document");
  }
  if (media.isVector) {
    return fallback("vector-media");
  }
  if (media.hasMeaningfulAlpha) {
    return fallback("meaningful-alpha");
  }
  if (media.hasNonSrgbIcc) {
    return fallback("non-srgb-icc");
  }
  if (
    !documentBounds ||
    documentBounds.width <= 0 ||
    documentBounds.height <= 0
  ) {
    return fallback("missing-document-bounds");
  }
  if (
    !registrationReference ||
    registrationReference.width <= 0 ||
    registrationReference.height <= 0
  ) {
    return fallback("missing-registration-reference");
  }
  const clamped = clampRegionToDocument(targetRegion, documentBounds);
  if (!clamped) {
    return fallback("bounds-out-of-document");
  }
  if (
    autoAlignmentEnabled &&
    (targetRegion.left < -1 ||
      targetRegion.top < -1 ||
      targetRegion.right > documentBounds.width + 1 ||
      targetRegion.bottom > documentBounds.height + 1)
  ) {
    return fallback("clipped-out-of-bounds-selection");
  }

  checkCancelled();
  const decodeStart = Date.now();
  const decodeMaxEdge = Math.max(
    registrationReference.width,
    registrationReference.height,
    1024,
  );
  const decoded = await decodeImageToRgba(imageBytes, media.mimeType, {
    maxEdge: decodeMaxEdge,
  });
  timing.decodeMs = Date.now() - decodeStart;
  if (!decoded) {
    return fallback("decode-unavailable");
  }

  checkCancelled();
  const renderStart = Date.now();
  const fitMode = chooseFitModeForMedia(media, targetRegion);
  const baselineFrame = renderSourceToReferenceFrame(
    decoded,
    targetRegion,
    documentBounds,
    {
      width: registrationReference.width,
      height: registrationReference.height,
    },
    fitMode,
  );
  timing.renderMs = Date.now() - renderStart;
  if (!baselineFrame) {
    return fallback("baseline-render-unavailable");
  }

  const stageTiming: AlignmentStageTiming = {
    captureMs: 0,
    globalMs: 0,
    changeMaskMs: 0,
    localDeformMs: 0,
    postVerifyMs: 0,
    rollbackMs: 0,
    opticalFlowMs: 0,
  };

  let registrationResult: RegistrationResult | null = null;
  let applyGlobalTransform = false;
  let localDeformation: LocalDeformationResult | null = null;
  let localDeformationScale: number | null = null;
  let opticalFlowField: DenseOpticalFlowField | null = null;
  let alignedFrame: RegistrationFrame = baselineFrame;
  let colorInputFrame: RegistrationFrame = baselineFrame;

  if (autoAlignmentEnabled) {
    checkCancelled();
    const regOptions: Partial<RegistrationOptions> = {
      forceApplyResult: false,
      photometricScope: "auto",
      computePhotometric: false,
      featureMaxEdge: registrationProfile.featureMaxEdge,
      maxKeypoints: registrationProfile.maxKeypoints,
      ransacIterations: registrationProfile.ransacIterations,
      enableAnisotropicRefinement:
        registrationProfile.enableAnisotropicRefinement,
      refinementSchedule: registrationProfile.refinementSchedule,
    };

    const globalStart = Date.now();
    let result = registerImages(registrationReference, baselineFrame, regOptions);
    result.diagnostics.captureAttempts = 0;
    result.diagnostics.captureStable = true;
    result.diagnostics.captureDifference = 0;

    let reusableChangeMask = null;
    const shouldRunChangeAwareRefinement =
      result.success &&
      (automaticMaskEnabled ||
        (Number.isFinite(result.diagnostics.changedFraction) &&
          result.diagnostics.changedFraction >=
            CHANGE_AWARE_REFINEMENT_THRESHOLD));
    if (shouldRunChangeAwareRefinement) {
      const refinement = refineRegistrationUsingUnchangedRegions(
        registrationReference,
        baselineFrame,
        result,
        regOptions,
      );
      result = refinement.result;
      Object.assign(result.diagnostics, {
        captureAttempts: 0,
        captureStable: true,
        captureDifference: 0,
        changeAwareRefinementApplied: refinement.diagnostics.applied,
        changeAwareMaskFraction: refinement.diagnostics.preliminaryMaskFraction,
        changeAwareRetainedFraction: refinement.diagnostics.retainedFraction,
        changeAwareScoreBefore: refinement.diagnostics.scoreBefore,
        changeAwareScoreAfter: refinement.diagnostics.scoreAfter,
        changeAwareScoreGain: refinement.diagnostics.scoreGain,
        changeAwareRefinementReason: refinement.diagnostics.reason,
      });
      if (!refinement.diagnostics.applied && refinement.preliminaryMask) {
        reusableChangeMask = refinement.preliminaryMask;
      }
    }
    timing.globalMs = Date.now() - globalStart;
    logInMemoryGlobalRegistration(result);
    registrationResult = result;

    if (result.success) {
      applyGlobalTransform = true;
      const globallyAlignedFrame = warpFrameByGlobalTransform(
        baselineFrame,
        result.transform,
      );
      alignedFrame = globallyAlignedFrame;

      const analysisCache: FrameAnalysisCacheRef = { current: null };

      // Step 3: Pure in-memory Layer 2 local 4x4 Bezier deformation + [1, 0.5, -0.5] trials
      if (!result.diagnostics.forced) {
        checkCancelled();
        const localStart = Date.now();
        const analysis = getOrAnalyzeAlignedFrame(
          registrationReference,
          globallyAlignedFrame,
          MIN_UNCHANGED_FRACTION,
          analysisCache,
          stageTiming,
          reusableChangeMask,
        );
        const {
          changeMask: localMask,
          retainedFraction,
          evalReference,
          evalMoving,
          evalRefStructural: refStructural,
          evalMovStructural: movStructural,
        } = analysis;
        const localMaskFraction = localMask.diagnostics.maskFraction;
        result.diagnostics.localDeformationMaskReliable =
          localMask.diagnostics.reliable;
        result.diagnostics.localDeformationMaskReason =
          localMask.diagnostics.fallbackReason;
        result.diagnostics.localDeformationMaskFraction = localMaskFraction;
        result.diagnostics.localDeformationRetainedFraction = retainedFraction;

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

        const combinedMoving = combineEvaluationMask(evalMoving, evalReference);
        const baselineScore = precomputedBoth
          ? localDeformationStructuralScore(
              evalReference,
              combinedMoving,
              precomputedBoth,
            )
          : localDeformationStructuralScore(evalReference, combinedMoving);
        analysis.structuralScore = baselineScore;

        if (
          Number.isFinite(baselineScore) &&
          baselineScore >= EARLY_EXIT_STRUCTURAL_SCORE
        ) {
          result.diagnostics.localDeformationApplied = false;
          result.diagnostics.localDeformationScoreBefore = baselineScore;
          result.diagnostics.localDeformationReason =
            "global alignment already meets structural precision";
        } else {
          const deformation = precomputedBoth
            ? estimateLocalDeformation(
                evalReference,
                evalMoving,
                precomputedBoth,
              )
            : estimateLocalDeformation(evalReference, evalMoving);
          const maxDocumentDisplacement = Math.max(
            (deformation.maxDisplacement * targetRegion.width) /
              registrationReference.width,
            (deformation.maxDisplacement * targetRegion.height) /
              registrationReference.height,
          );
          result.diagnostics.localDeformationAcceptedPoints =
            deformation.acceptedPoints;
          result.diagnostics.localDeformationCoverage = deformation.coverage;
          result.diagnostics.localDeformationScoreBefore =
            deformation.scoreBefore;
          result.diagnostics.localDeformationScoreAfter = deformation.scoreAfter;
          result.diagnostics.localDeformationScoreGain = deformation.scoreGain;
          result.diagnostics.localDeformationMaxDisplacement =
            deformation.maxDisplacement;
          result.diagnostics.localDeformationMaxDocumentDisplacement =
            maxDocumentDisplacement;
          result.diagnostics.localDeformationRoughness = deformation.roughness;
          result.diagnostics.localDeformationRemovedTranslationX =
            deformation.removedTranslationX;
          result.diagnostics.localDeformationRemovedTranslationY =
            deformation.removedTranslationY;
          result.diagnostics.localDeformationRemovedScaleX =
            deformation.removedScaleX;
          result.diagnostics.localDeformationRemovedScaleY =
            deformation.removedScaleY;

          if (!deformation.success) {
            result.diagnostics.localDeformationApplied = false;
            result.diagnostics.localDeformationReason = deformation.reason;
          } else if (maxDocumentDisplacement > MAX_LOCAL_DOCUMENT_DISPLACEMENT) {
            result.diagnostics.localDeformationApplied = false;
            result.diagnostics.localDeformationReason =
              "local deformation exceeds document-space safety limit";
          } else {
            const measuredGains: number[] = [];
            for (const scale of WARP_TRIAL_SCALES) {
              const candidateFrame = warpFrameByLocalDeformation(
                globallyAlignedFrame,
                deformation,
                scale,
              );
              const candidateScore = precomputedRefOnly
                ? localDeformationStructuralScore(
                    evalReference,
                    combineEvaluationMask(candidateFrame, evalReference),
                    precomputedRefOnly,
                  )
                : localDeformationStructuralScore(
                    evalReference,
                    combineEvaluationMask(candidateFrame, evalReference),
                  );
              const actualScoreGain = candidateScore - deformation.scoreBefore;
              if (Number.isFinite(actualScoreGain)) {
                measuredGains.push(actualScoreGain);
              }
              if (actualScoreGain >= MIN_LOCAL_ACTUAL_SCORE_GAIN) {
                localDeformation = deformation;
                localDeformationScale = scale;
                alignedFrame = candidateFrame;
                result.diagnostics.localDeformationApplied = true;
                result.diagnostics.localDeformationAppliedScale = scale;
                result.diagnostics.localDeformationActualScoreGain =
                  actualScoreGain;
                analysisCache.current = null;
                break;
              }
            }
            if (!localDeformation) {
              result.diagnostics.localDeformationApplied = false;
              if (measuredGains.length) {
                result.diagnostics.localDeformationActualScoreGain = Math.max(
                  ...measuredGains,
                );
              }
              result.diagnostics.localDeformationReason =
                "no tested local warp amplitude improved the actual render";
            }
          }
        }
        timing.localDeformMs = Date.now() - localStart;
        recordDiagnostic("align", "local_warp", {
          mode: "in_memory",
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

        // Step 4: Pure in-memory baseline safety rollback check
        checkCancelled();
        const rollbackStart = Date.now();
        const rollbackAnalysis = getOrAnalyzeAlignedFrame(
          registrationReference,
          alignedFrame,
          MIN_UNCHANGED_FRACTION,
          analysisCache,
          stageTiming,
        );
        const rbRef = rollbackAnalysis.evalReference;
        const rbRefStructural = rollbackAnalysis.evalRefStructural;
        const rbMovStructural = rollbackAnalysis.evalMovStructural;
        let alignedScore = rollbackAnalysis.structuralScore;
        if (alignedScore === undefined) {
          const rbPrecomputed =
            rbRefStructural || rbMovStructural
              ? {
                  ...(rbRefStructural
                    ? { referenceStructural: rbRefStructural }
                    : {}),
                  ...(rbMovStructural
                    ? { movingStructural: rbMovStructural }
                    : {}),
                }
              : undefined;
          const maskedAligned = applyMaskToFrame(
            rollbackAnalysis.evalMoving,
            rbRef.validMask,
          );
          alignedScore = rbPrecomputed
            ? localDeformationStructuralScore(
                rbRef,
                maskedAligned,
                rbPrecomputed,
              )
            : localDeformationStructuralScore(rbRef, maskedAligned);
          rollbackAnalysis.structuralScore = alignedScore;
        }
        const evalBaseline = applyMaskToFrame(baselineFrame, rbRef.validMask);
        const baselineStructScore = rbRefStructural
          ? localDeformationStructuralScore(rbRef, evalBaseline, {
              referenceStructural: rbRefStructural,
            })
          : localDeformationStructuralScore(rbRef, evalBaseline);
        timing.rollbackMs = Date.now() - rollbackStart;

        if (
          Number.isFinite(alignedScore) &&
          Number.isFinite(baselineStructScore) &&
          alignedScore < baselineStructScore - BASELINE_ROLLBACK_TOLERANCE
        ) {
          result.success = false;
          result.diagnostics.baselineRollbackApplied = true;
          result.diagnostics.localDeformationApplied = false;
          result.diagnostics.postVerificationApplied = false;
          result.diagnostics.reason =
            "aligned render degraded below selection fit baseline";
          applyGlobalTransform = false;
          localDeformation = null;
          localDeformationScale = null;
          alignedFrame = baselineFrame;
          analysisCache.current = null;
          recordDiagnostic("align", "baseline_rollback", {
            mode: "in_memory",
            baselineScore: rounded(baselineStructScore, 5),
            alignedScore: rounded(alignedScore, 5),
            delta: rounded(alignedScore - baselineStructScore, 5),
            reason: result.diagnostics.reason,
          });
        }

        // Step 5: Pure in-memory Layer 4 dense optical flow decision
        if (result.success) {
          checkCancelled();
          const flowStart = Date.now();
          const flowAnalysis = getOrAnalyzeAlignedFrame(
            registrationReference,
            alignedFrame,
            MIN_UNCHANGED_FRACTION,
            analysisCache,
            stageTiming,
          );
          let currentScore = flowAnalysis.structuralScore;
          if (currentScore === undefined) {
            const flowPrecomputed =
              flowAnalysis.evalRefStructural || flowAnalysis.evalMovStructural
                ? {
                    ...(flowAnalysis.evalRefStructural
                      ? { referenceStructural: flowAnalysis.evalRefStructural }
                      : {}),
                    ...(flowAnalysis.evalMovStructural
                      ? { movingStructural: flowAnalysis.evalMovStructural }
                      : {}),
                  }
                : undefined;
            const maskedFlow = combineEvaluationMask(
              flowAnalysis.evalMoving,
              flowAnalysis.evalReference,
            );
            currentScore = flowPrecomputed
              ? localDeformationStructuralScore(
                  flowAnalysis.evalReference,
                  maskedFlow,
                  flowPrecomputed,
                )
              : localDeformationStructuralScore(
                  flowAnalysis.evalReference,
                  maskedFlow,
                );
            flowAnalysis.structuralScore = currentScore;
          }

          if (
            Number.isFinite(currentScore) &&
            currentScore >= EARLY_EXIT_STRUCTURAL_SCORE
          ) {
            result.diagnostics.opticalFlowApplied = false;
            result.diagnostics.opticalFlowScoreBefore = currentScore;
            result.diagnostics.opticalFlowReason =
              "aligned render already meets structural precision";
          } else {
            const field = estimateDenseOpticalFlow(
              flowAnalysis.evalReference,
              flowAnalysis.evalMoving,
            );
            if (!field) {
              result.diagnostics.opticalFlowApplied = false;
              result.diagnostics.opticalFlowReason =
                "optical-flow estimation unavailable";
            } else {
              const maxDocDisp = Math.max(
                (field.maxDisplacement * targetRegion.width) /
                  registrationReference.width,
                (field.maxDisplacement * targetRegion.height) /
                  registrationReference.height,
              );
              result.diagnostics.opticalFlowAnchors = field.acceptedAnchors;
              result.diagnostics.opticalFlowMaxDocumentDisplacement = maxDocDisp;
              result.diagnostics.opticalFlowMinJacobianDet =
                field.minJacobianDet;
              result.diagnostics.opticalFlowScoreBefore = field.scoreBefore;
              result.diagnostics.opticalFlowScoreAfter = field.scoreAfter;

              if (!field.accepted) {
                result.diagnostics.opticalFlowApplied = false;
                result.diagnostics.opticalFlowReason = field.rejectionReason;
              } else if (maxDocDisp > MAX_OPTICAL_FLOW_DOCUMENT_DISPLACEMENT) {
                result.diagnostics.opticalFlowApplied = false;
                result.diagnostics.opticalFlowReason =
                  "optical-flow displacement exceeds document-space safety limit";
              } else {
                opticalFlowField = field;
                colorInputFrame = warpFrameByOpticalFlowInMemory(
                  alignedFrame,
                  field,
                );
              }
            }
          }
          timing.opticalFlowMs = Date.now() - flowStart;
        }
      }
      if (!opticalFlowField) {
        colorInputFrame = alignedFrame;
      }
    } else {
      colorInputFrame = baselineFrame;
    }
  }

  timing.changeMaskMs = stageTiming.changeMaskMs;

  // Step 6a: Automatic selective composite change mask
  let selectiveComposite: SelectiveCompositeResult | null = null;
  if (automaticMaskEnabled && registrationResult) {
    checkCancelled();
    const autoMaskStart = Date.now();
    if (!registrationResult.success || registrationResult.diagnostics.forced) {
      selectiveComposite = {
        applied: false,
        mask: null,
        reason: "registration is not safe for selective compositing",
      };
    } else {
      const autoMask = computeSelectiveCompositeMask(
        registrationReference,
        colorInputFrame,
        targetRegion,
        featherRadius,
      );
      selectiveComposite = evaluateSelectiveCompositeMask(autoMask, true);
    }
    timing.autoMaskMs = Date.now() - autoMaskStart;
  }

  // Step 6b: Shared `prepareSmoothedFrame` -> Stage 1+2 Global Photometric + Stage 3a Spatial Harmonization
  let photometric: PhotometricModel | null = null;
  let spatialField: SpatialColorField | null = null;
  let colorSkipReason: string | null = null;
  const colorMode = !autoAlignmentEnabled
    ? "independent"
    : registrationResult?.success
      ? "aligned"
      : registrationResult?.diagnostics?.baselineRollbackApplied
        ? "rollback_fallback"
        : "rejected_fallback";

  if (colorCorrectionEnabled) {
    checkCancelled();
    if (
      autoAlignmentEnabled &&
      registrationResult?.success &&
      registrationResult.diagnostics.forced
    ) {
      colorSkipReason = "forced-geometry-is-not-safe-for-color-fitting";
    } else {
      const photoStart = Date.now();
      const prepared: PreparedSmoothedFramePair = {
        refPrepared: prepareSmoothedFrame(registrationReference),
        movPrepared: prepareSmoothedFrame(colorInputFrame),
      };
      photometric = fitPhotometricModel(
        registrationReference,
        colorInputFrame,
        IDENTITY_TRANSFORM,
        "auto",
        prepared,
      );
      timing.photometricMs = Date.now() - photoStart;
      attachPhotometricDiagnostics(registrationResult, photometric);

      const spatialStart = Date.now();
      spatialField = fitSpatialColorField(
        registrationReference,
        colorInputFrame,
        photometric,
        prepared,
      );
      timing.spatialMs = Date.now() - spatialStart;
    }
  }

  timing.precomputeTotalMs = Date.now() - totalStart;
  return {
    mode: "in_memory",
    registrationResult,
    applyGlobalTransform,
    localDeformation,
    localDeformationScale,
    opticalFlowField,
    photometric,
    spatialField,
    colorSkipReason,
    colorMode,
    selectiveComposite,
    timing,
  };
}
