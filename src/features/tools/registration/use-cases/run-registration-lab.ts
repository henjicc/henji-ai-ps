import { app } from "../../../../photoshop/host";
import {
  DEFAULT_REGISTRATION_OPTIONS,
  registerImages,
  type RegistrationResult,
} from "../../../../core/registration";
import {
  captureLayerFrameAtMaxEdge,
  supportsRegistrationPixels,
} from "../../../../photoshop/queries/registration";
import { transformLayerByRegistration } from "../../../../photoshop/commands/layer";
import { t } from "../../../../i18n";

export interface RegistrationLabInput {
  maxKeypoints: number;
  ratioThreshold: number;
  inlierThreshold: number;
  minCoverage: number;
  applyTransform: boolean;
}

export interface RegistrationLabOutput {
  result: RegistrationResult;
  applied: boolean;
  movingLayerName: string;
  referenceLayerName: string;
}

export async function runRegistrationLab(
  input: RegistrationLabInput,
): Promise<RegistrationLabOutput> {
  if (!supportsRegistrationPixels()) {
    throw new Error(t("registration_requires_ps_244"));
  }
  const doc = app.activeDocument;
  if (!doc) throw new Error(t("error_no_doc"));
  const selectedIds = new Set([...doc.activeLayers].map((layer) => layer.id));
  const stackOrdered = [...doc.layers].filter((layer) =>
    selectedIds.has(layer.id),
  );
  const layers =
    stackOrdered.length === selectedIds.size
      ? stackOrdered
      : [...doc.activeLayers];
  if (layers.length !== 2) {
    throw new Error(t("registration_select_two_layers"));
  }
  const movingLayer = layers[0];
  const referenceLayer = layers[1];
  const referenceBounds = referenceLayer.boundsNoEffects;
  const bounds = {
    left: Number(referenceBounds.left),
    top: Number(referenceBounds.top),
    right: Number(referenceBounds.right),
    bottom: Number(referenceBounds.bottom),
    width: Number(referenceBounds.right) - Number(referenceBounds.left),
    height: Number(referenceBounds.bottom) - Number(referenceBounds.top),
  };
  if (bounds.width < 16 || bounds.height < 16) {
    throw new Error(t("registration_reference_too_small"));
  }
  console.log("[RegistrationLab] Selected layers", {
    documentId: doc.id,
    reference: {
      id: referenceLayer.id,
      name: referenceLayer.name,
      bounds,
    },
    moving: {
      id: movingLayer.id,
      name: movingLayer.name,
      bounds: movingLayer.boundsNoEffects,
    },
  });
  // Photoshop serializes modal scopes. Read the two layers sequentially so
  // concurrent executeAsModal calls cannot compete for the host lock.
  const reference = await captureLayerFrameAtMaxEdge(
    doc.id,
    referenceLayer.id,
    bounds,
  );
  const moving = await captureLayerFrameAtMaxEdge(
    doc.id,
    movingLayer.id,
    bounds,
  );
  if (!reference || !moving) {
    throw new Error(t("registration_full_canvas_required"));
  }
  const result = registerImages(reference, moving, {
    ...DEFAULT_REGISTRATION_OPTIONS,
    maxKeypoints: Math.round(input.maxKeypoints),
    ratioThreshold: input.ratioThreshold,
    inlierThreshold: input.inlierThreshold,
    minCoverage: input.minCoverage,
  });
  console.log("[RegistrationLab]", JSON.stringify(result, null, 2));
  let applied = false;
  if (input.applyTransform && result.success) {
    await transformLayerByRegistration(
      movingLayer.id,
      result.transform,
      reference,
      bounds,
      doc.id,
    );
    applied = true;
  }
  return {
    result,
    applied,
    movingLayerName: movingLayer.name,
    referenceLayerName: referenceLayer.name,
  };
}
