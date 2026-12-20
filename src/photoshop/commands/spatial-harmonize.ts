import type {
  PhotometricModel,
  SpatialColorField,
} from "../../core/registration";
import type { SelectionBounds } from "../queries/selection";
import { applyOpticalFlowAndSpatialHarmonizationToSmartObject } from "./optical-flow-warp";

/**
 * Apply a validated ultra-low-frequency spatial illumination residual field
 * directly into the aligned Smart Object contents (Scheme 3a: single clean
 * Smart Object layer, zero extra helper layers, zero temporary document tabs).
 *
 * Must be called inside the placement modal / history suspension before global
 * Smart Filters (Curves + optional Channel Mixer) and layer masks are applied.
 */
export async function applySpatialHarmonizationToSmartObject(options: {
  documentId: number;
  layerId: number;
  bounds: SelectionBounds;
  field: SpatialColorField;
  globalModel: PhotometricModel | null;
  executionContext?: unknown;
}): Promise<boolean> {
  return applyOpticalFlowAndSpatialHarmonizationToSmartObject({
    documentId: options.documentId,
    layerId: options.layerId,
    bounds: options.bounds,
    opticalFlow: null,
    spatialField: options.field,
    globalModel: options.globalModel,
    executionContext: options.executionContext,
    tempFilePrefix: "spatial_harm",
    replaceFallbackMessage:
      "Failed to replace Smart Object contents for spatial harmonization",
  });
}
