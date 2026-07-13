import {
  createUnchangedRegistrationFrames,
  detectChangeMask,
  evaluateRegistrationStructuralScore,
  registerImages,
  type ChangeMaskResult,
  type RegistrationFrame,
  type RegistrationOptions,
  type RegistrationResult,
} from "../../core/registration";
import { applyAutomaticChangeMask } from "../../photoshop/commands/change-mask";
import { captureStablePlacedLayerFrame } from "../../photoshop/queries/registration";
import type { SelectionBounds } from "../../photoshop/queries/selection";

const MIN_UNCHANGED_FRACTION = 0.25;
const MIN_PRELIMINARY_CHANGED_FRACTION = 0.002;
const MIN_REFINEMENT_SCORE_GAIN = 0.001;
const MAX_REFINEMENT_TRANSLATION_FRACTION = 0.05;
const MAX_REFINEMENT_SCALE_DELTA = 0.04;

export interface ChangeAwareRefinementDiagnostics {
  attempted: boolean;
  applied: boolean;
  preliminaryReliable: boolean;
  preliminaryMaskFraction: number;
  retainedFraction?: number;
  scoreBefore?: number;
  scoreAfter?: number;
  scoreGain?: number;
  reason?: string;
}

export interface ChangeAwareRefinementResult {
  result: RegistrationResult;
  preliminaryMask: ChangeMaskResult | null;
  diagnostics: ChangeAwareRefinementDiagnostics;
}

function scaleMagnitude(result: RegistrationResult): number {
  const transform = result.transform;
  const d = transform.d ?? transform.a;
  return Math.sqrt(Math.abs(transform.a * d));
}

/** Use a preliminary change map to remove requested edits from a second
 * registration pass. Both candidates are compared on the same unchanged
 * pixels, so a larger changed region cannot manufacture a score gain. */
export function refineRegistrationUsingUnchangedRegions(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  initial: RegistrationResult,
  options: Partial<RegistrationOptions>,
): ChangeAwareRefinementResult {
  const preliminaryMask = detectChangeMask(
    reference,
    moving,
    initial.transform,
  );
  const diagnostics: ChangeAwareRefinementDiagnostics = {
    attempted: false,
    applied: false,
    preliminaryReliable: preliminaryMask.diagnostics.reliable,
    preliminaryMaskFraction: preliminaryMask.diagnostics.maskFraction,
  };
  if (!initial.success || initial.diagnostics.forced) {
    diagnostics.reason =
      "initial registration is not safe for mask-guided refinement";
    return { result: initial, preliminaryMask, diagnostics };
  }
  if (!preliminaryMask.diagnostics.reliable) {
    diagnostics.reason =
      preliminaryMask.diagnostics.fallbackReason ??
      "preliminary mask is unreliable";
    return { result: initial, preliminaryMask, diagnostics };
  }
  if (
    preliminaryMask.diagnostics.maskFraction < MIN_PRELIMINARY_CHANGED_FRACTION
  ) {
    diagnostics.reason = "preliminary changed area is negligible";
    return { result: initial, preliminaryMask, diagnostics };
  }

  const unchanged = createUnchangedRegistrationFrames(
    reference,
    moving,
    initial.transform,
    preliminaryMask,
  );
  diagnostics.retainedFraction = unchanged.retainedFraction;
  if (unchanged.retainedFraction < MIN_UNCHANGED_FRACTION) {
    diagnostics.reason = "too little unchanged structure remains";
    return { result: initial, preliminaryMask, diagnostics };
  }

  diagnostics.attempted = true;
  const candidate = registerImages(unchanged.reference, unchanged.moving, {
    ...options,
    forceApplyResult: false,
  });
  if (!candidate.success || candidate.diagnostics.forced) {
    diagnostics.reason = `unchanged-region registration rejected:${candidate.diagnostics.reason ?? "quality-thresholds"}`;
    return { result: initial, preliminaryMask, diagnostics };
  }
  const before = evaluateRegistrationStructuralScore(
    unchanged.reference,
    unchanged.moving,
    initial.transform,
  );
  const after = evaluateRegistrationStructuralScore(
    unchanged.reference,
    unchanged.moving,
    candidate.transform,
  );
  const scoreGain = after.score - before.score;
  diagnostics.scoreBefore = before.score;
  diagnostics.scoreAfter = after.score;
  diagnostics.scoreGain = scoreGain;

  const translationDelta = Math.hypot(
    candidate.transform.tx - initial.transform.tx,
    candidate.transform.ty - initial.transform.ty,
  );
  const maxTranslation =
    Math.min(reference.width, reference.height) *
    MAX_REFINEMENT_TRANSLATION_FRACTION;
  const scaleDelta = Math.abs(
    scaleMagnitude(candidate) - scaleMagnitude(initial),
  );
  if (translationDelta > maxTranslation) {
    diagnostics.reason = "mask-guided transform moved beyond the safe limit";
  } else if (scaleDelta > MAX_REFINEMENT_SCALE_DELTA) {
    diagnostics.reason = "mask-guided scale changed beyond the safe limit";
  } else if (scoreGain < MIN_REFINEMENT_SCORE_GAIN) {
    diagnostics.reason = "mask-guided score gain is too small";
  } else {
    diagnostics.applied = true;
    return { result: candidate, preliminaryMask, diagnostics };
  }
  return { result: initial, preliminaryMask, diagnostics };
}

export interface SelectiveCompositeResult {
  applied: boolean;
  mask: ChangeMaskResult | null;
  reason?: string;
  captureStable?: boolean;
}

/** Build the final mask from Photoshop's actual rendered result. The generated
 * layer is only revealed where a coherent edit remains after alignment. */
export async function applyVerifiedSelectiveComposite(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  reference: RegistrationFrame,
  registration: RegistrationResult,
): Promise<SelectiveCompositeResult> {
  let reason: string | undefined;
  let mask: ChangeMaskResult | null = null;
  let captureStable: boolean | undefined;
  if (!registration.success || registration.diagnostics.forced) {
    reason = "registration is not safe for selective compositing";
  } else if (registration.diagnostics.captureStable === false) {
    reason = "baseline capture was unstable";
  } else {
    const capture = await captureStablePlacedLayerFrame(
      documentId,
      layerId,
      bounds,
      reference.width,
      reference.height,
    );
    captureStable = capture?.stable ?? false;
    if (!capture) {
      reason = "final render capture unavailable";
    } else if (!capture.stable) {
      reason = "final render capture unstable";
    } else {
      const minimumEdge = Math.min(reference.width, reference.height);
      mask = detectChangeMask(
        reference,
        capture.frame,
        { a: 1, b: 0, tx: 0, ty: 0 },
        {
          expandRadius: Math.max(2, Math.round(minimumEdge * 0.008)),
          featherRadius: Math.max(2, Math.round(minimumEdge * 0.005)),
          groupRadiusRatio: 4 / 480,
          maxRegions: 6,
          minRelativeRegionEnergy: 0.08,
        },
      );
      if (!mask.diagnostics.reliable) {
        reason = mask.diagnostics.fallbackReason ?? "final mask is unreliable";
      } else if (mask.diagnostics.confidence < 0.5) {
        reason = "final mask confidence is too low";
      } else {
        await applyAutomaticChangeMask(layerId, bounds, mask, documentId);
      }
    }
  }
  const applied = Boolean(mask?.diagnostics.reliable && !reason);
  console.log(
    "[Registration] Selective composite",
    JSON.stringify({
      applied,
      reason,
      captureStable,
      maskFraction: mask?.diagnostics.maskFraction,
      rawChangedFraction: mask?.diagnostics.rawChangedFraction,
      confidence: mask?.diagnostics.confidence,
      selectedRegions: mask?.diagnostics.selectedRegions,
      regionAreas: mask?.diagnostics.regionAreas,
      borderFraction: mask?.diagnostics.borderFraction,
      threshold: mask?.diagnostics.threshold,
      photometricRmse: mask?.diagnostics.photometric?.rmse,
    }),
  );
  return { applied, mask, reason, captureStable };
}
