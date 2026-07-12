import {
  registerImages,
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

export async function autoAlignPlacedResult(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  reference: RegistrationFrame,
  options: Partial<RegistrationOptions> = {},
): Promise<RegistrationResult | null> {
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
    result = registerImages(reference, capture.frame, options);
  }
  if (!capture || !result) {
    return null;
  }
  result.diagnostics.captureAttempts = capture.attempts;
  result.diagnostics.captureStable = capture.stable;
  result.diagnostics.captureDifference = capture.sampledDifference;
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
  }
  return result;
}
