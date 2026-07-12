import type { RegistrationFrame } from "../../../../core/registration";
import { t } from "../../../../i18n";
import { app } from "../../../../photoshop/host";
import {
  captureLayerFrameAtMaxEdge,
  supportsRegistrationPixels,
} from "../../../../photoshop/queries/registration";
import type { SelectionBounds } from "../../../../photoshop/queries/selection";

export interface CapturedLayerPair {
  documentId: number;
  bounds: SelectionBounds;
  movingLayerId: number;
  movingLayerName: string;
  referenceLayerId: number;
  referenceLayerName: string;
  reference: RegistrationFrame;
  moving: RegistrationFrame;
}

/** Capture two selected layers in stack order: edited/moving on top, original below. */
export async function captureSelectedLayerPair(
  logPrefix: string,
  maxEdge?: number,
): Promise<CapturedLayerPair> {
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
  const bounds: SelectionBounds = {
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
  console.log(`${logPrefix} Selected layers`, {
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
  const reference = await captureLayerFrameAtMaxEdge(
    doc.id,
    referenceLayer.id,
    bounds,
    maxEdge,
  );
  const moving = await captureLayerFrameAtMaxEdge(
    doc.id,
    movingLayer.id,
    bounds,
    maxEdge,
  );
  if (!reference || !moving) {
    throw new Error(t("registration_full_canvas_required"));
  }
  return {
    documentId: doc.id,
    bounds,
    movingLayerId: movingLayer.id,
    movingLayerName: movingLayer.name,
    referenceLayerId: referenceLayer.id,
    referenceLayerName: referenceLayer.name,
    reference,
    moving,
  };
}
