import {
  DEFAULT_REGISTRATION_OPTIONS,
  detectChangeMask,
  registerImages,
  type ChangeMaskResult,
  type RegistrationResult,
} from "../../../../core/registration";
import { applyAutomaticChangeMask } from "../../../../photoshop/commands/change-mask";
import { transformLayerByRegistration } from "../../../../photoshop/commands/layer";
import { core } from "../../../../photoshop/host";
import { captureSelectedLayerPair } from "../../registration/use-cases/capture-selected-layer-pair";

export interface AutoMaskLabInput {
  sensitivity: number;
  expandRadius: number;
  featherRadius: number;
  minComponentPixels: number;
  groupRadius: number;
  applyResult: boolean;
}

export interface AutoMaskLabOutput {
  registration: RegistrationResult;
  mask: ChangeMaskResult | null;
  applied: boolean;
  fallbackReason?: string;
  movingLayerName: string;
  referenceLayerName: string;
}

export async function runAutoMaskLab(
  input: AutoMaskLabInput,
): Promise<AutoMaskLabOutput> {
  const pair = await captureSelectedLayerPair("[AutoMaskLab]");
  const registration = registerImages(pair.reference, pair.moving, {
    ...DEFAULT_REGISTRATION_OPTIONS,
  });
  let mask: ChangeMaskResult | null = null;
  let fallbackReason: string | undefined;
  if (!registration.success) {
    fallbackReason = `registration-failed:${registration.diagnostics.reason ?? "quality-thresholds"}`;
  } else {
    mask = detectChangeMask(
      pair.reference,
      pair.moving,
      registration.transform,
      {
        sensitivity: input.sensitivity,
        expandRadius: input.expandRadius,
        featherRadius: input.featherRadius,
        minComponentPixels: input.minComponentPixels,
        groupRadius: input.groupRadius,
      },
    );
    fallbackReason = mask.diagnostics.fallbackReason;
  }
  console.log(
    "[AutoMaskLab]",
    JSON.stringify(
      {
        layers: {
          reference: pair.referenceLayerName,
          moving: pair.movingLayerName,
        },
        registration: {
          success: registration.success,
          model: registration.model,
          confidence: registration.confidence,
          diagnostics: registration.diagnostics,
        },
        mask: mask?.diagnostics ?? null,
        fallbackReason,
        requestedApply: input.applyResult,
      },
      null,
      2,
    ),
  );
  let applied = false;
  if (input.applyResult && registration.success && mask?.diagnostics.reliable) {
    await core.executeAsModal(
      async (executionContext) => {
        const hostControl = executionContext.hostControl;
        const suspension = await hostControl.suspendHistory({
          documentID: pair.documentId,
          name: "Automatic Change Mask Test",
        });
        try {
          await transformLayerByRegistration(
            pair.movingLayerId,
            registration.transform,
            pair.reference,
            pair.bounds,
            pair.documentId,
          );
          await applyAutomaticChangeMask(
            pair.movingLayerId,
            pair.bounds,
            mask,
            pair.documentId,
          );
          await hostControl.resumeHistory(suspension, true);
        } catch (error) {
          await hostControl.resumeHistory(suspension, false);
          throw error;
        }
      },
      { commandName: "Automatic Change Mask Test" },
    );
    applied = true;
    console.log("[AutoMaskLab] Applied alignment and automatic mask", {
      documentId: pair.documentId,
      layerId: pair.movingLayerId,
      layerName: pair.movingLayerName,
    });
  } else if (input.applyResult) {
    console.warn("[AutoMaskLab] Safe fallback: no document changes applied", {
      fallbackReason,
    });
  }
  return {
    registration,
    mask,
    applied,
    fallbackReason,
    movingLayerName: pair.movingLayerName,
    referenceLayerName: pair.referenceLayerName,
  };
}
