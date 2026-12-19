import { isAdjustRatioEnabled } from "../../../infrastructure/storage";
import {
  runGeneration,
  type GenControls,
  type GenerationResult,
  type RunGenerationInput,
} from "../../../core/use-cases/run-generation";
import type { CancelCheck, Model } from "../../../core/types";
import type { RegistrationQuality } from "../../../core/registration";
import type { OutputDestination } from "../../../core/types/artboard";

/** Edit Tab control values (alias of the shared control set). */
export type EditControls = GenControls;

export interface EditGenerationInput {
  onPrepared?: RunGenerationInput["onPrepared"];
  onPending?: RunGenerationInput["onPending"];
  onToolResult?: RunGenerationInput["onToolResult"];
  model: Model;
  prompt: string;
  referenceImages?: string[];
  controls?: EditControls;
  feather?: number;
  includeFullCanvasRef?: boolean;
  isCancelled?: CancelCheck;
  registrationQuality?: RegistrationQuality;
  requestId?: string;
  targetDocumentId?: number;
  targetDocumentSize?: { width: number; height: number };
  outputDestination?: OutputDestination;
  outputAspectRatio?: string;
}

/**
 * Edit Tab generation: captures the selection as input image and coerces the
 * selection to a ratio when the model forces it or the user enabled it.
 */
export async function runEditGeneration(
  input: EditGenerationInput,
): Promise<GenerationResult> {
  const snapRatio =
    input.outputDestination !== "new-artboard" &&
    (input.model.capabilities?.forceRatioLimit === true ||
      isAdjustRatioEnabled());

  return runGeneration({
    ...input,
    isEditMode: true,
    snapRatio,
  });
}
