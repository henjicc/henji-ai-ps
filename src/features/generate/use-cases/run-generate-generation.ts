import {
  runGeneration,
  type GenControls,
  type GenerationResult,
  type RunGenerationInput,
} from "../../../core/use-cases/run-generation";
import type { CancelCheck, Model } from "../../../core/types";
import type { OutputDestination } from "../../../core/types/artboard";

export type GenerateControls = GenControls;

export interface GenerateGenerationInput {
  onPrepared?: RunGenerationInput["onPrepared"];
  onPending?: RunGenerationInput["onPending"];
  onToolResult?: RunGenerationInput["onToolResult"];
  model: Model;
  prompt: string;
  referenceImages?: string[];
  controls?: GenerateControls;
  isCancelled?: CancelCheck;
  requestId?: string;
  targetDocumentId?: number;
  targetDocumentSize?: { width: number; height: number };
  /** "Follow selection": coerce the selection to the nearest ratio. */
  followSelection: boolean;
  outputDestination?: OutputDestination;
  outputAspectRatio?: string;
}

/**
 * Generate Tab generation: no selection capture (text-to-image); the selection
 * only provides target size, optionally snapped to a ratio when following it.
 */
export async function runGenerateGeneration(
  input: GenerateGenerationInput,
): Promise<GenerationResult> {
  return runGeneration({
    model: input.model,
    prompt: input.prompt,
    referenceImages: input.referenceImages,
    controls: input.controls,
    isCancelled: input.isCancelled,
    requestId: input.requestId,
    targetDocumentId: input.targetDocumentId,
    targetDocumentSize: input.targetDocumentSize,
    onPrepared: input.onPrepared,
    onPending: input.onPending,
    onToolResult: input.onToolResult,
    isEditMode: false,
    snapRatio:
      input.outputDestination === "new-artboard"
        ? false
        : input.followSelection,
    outputDestination: input.outputDestination,
    outputAspectRatio: input.outputAspectRatio,
  });
}
