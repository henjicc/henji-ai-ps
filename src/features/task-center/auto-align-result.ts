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
import { captureStablePlacedLayerAtNativeSize } from "../../photoshop/queries/registration";
import type { SelectionBounds } from "../../photoshop/queries/selection";

export async function autoAlignPlacedResult(
  documentId: number,
  layerId: number,
  bounds: SelectionBounds,
  reference: RegistrationFrame,
  options: Partial<RegistrationOptions> = {},
): Promise<RegistrationResult | null> {
  let capture: Awaited<
    ReturnType<typeof captureStablePlacedLayerAtNativeSize>
  > = null;
  let result: RegistrationResult | null = null;
  try {
    capture = await captureStablePlacedLayerAtNativeSize(
      documentId,
      layerId,
      reference.width,
      reference.height,
    );
    if (capture) {
      result = registerImages(reference, capture.frame, options);
    }
  } finally {
    // Always preserve the legacy cover/center placement, including capture or
    // registration failures. Advanced correction is layered on top below.
    await fitLayerToRegion(layerId, bounds, documentId);
  }
  if (!capture || !result) return null;
  result.diagnostics.captureAttempts = capture.attempts;
  result.diagnostics.captureStable = capture.stable;
  result.diagnostics.captureDifference = capture.sampledDifference;
  console.log("[Registration]", JSON.stringify(result.diagnostics));
  if (!result.success) return result;
  await transformLayerByRegistration(
    layerId,
    result.transform,
    reference,
    bounds,
    documentId,
  );
  return result;
}
