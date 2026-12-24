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
import { useTaskLiveStore } from "../../../store/task-live-store";

/** Unified Create panel control values (alias of the shared control set). */
export type CreateControls = GenControls;

export interface CreateGenerationInput {
  onPrepared?: RunGenerationInput["onPrepared"];
  onSelectionSnapshot?: RunGenerationInput["onSelectionSnapshot"];
  onPending?: RunGenerationInput["onPending"];
  onToolResult?: RunGenerationInput["onToolResult"];
  onCaptureComplete?: RunGenerationInput["onCaptureComplete"];
  onSubtaskResult?: RunGenerationInput["onSubtaskResult"];
  onSubtaskError?: RunGenerationInput["onSubtaskError"];
  count?: number;
  captureMutex?: RunGenerationInput["captureMutex"];
  concurrencyScheduler?: RunGenerationInput["concurrencyScheduler"];
  model: Model;
  prompt: string;
  /** Whether the user attached the active canvas/selection as an image input. */
  attachCanvas: boolean;
  referenceImages?: string[];
  controls?: CreateControls;
  feather?: number;
  includeFullCanvasRef?: boolean;
  /** When generating without canvas attachment: coerce selection to nearest ratio. */
  followSelection?: boolean;
  isCancelled?: CancelCheck;
  registrationQuality?: RegistrationQuality;
  requestId?: string;
  targetDocumentId?: number;
  targetDocumentSize?: { width: number; height: number };
  outputDestination?: OutputDestination;
  outputAspectRatio?: string;
}

/**
 * Derive effective edit mode from model capabilities and user's `attachCanvas`
 * toggle:
 * - edit-disabled models always run as pure generation (`false`);
 * - generate-disabled models always attach the canvas (`true`);
 * - dual-capable models honor `Boolean(attachCanvas)`.
 */
export function resolveEffectiveEditMode(
  model: Pick<Model, "capabilities">,
  attachCanvas: boolean,
): boolean {
  const editEnabled = model.capabilities.edit !== false;
  const generateEnabled = model.capabilities.generate !== false;
  if (!editEnabled) return false;
  if (!generateEnabled) return true;
  return Boolean(attachCanvas);
}

/**
 * Unified Create panel generation: resolves effective edit vs generate mode
 * from model capabilities + `attachCanvas`, computes ratio-snapping behavior,
 * and delegates to `runGeneration`.
 */
export async function runCreateGeneration(
  input: CreateGenerationInput,
): Promise<GenerationResult> {
  const effectiveIsEditMode = resolveEffectiveEditMode(
    input.model,
    input.attachCanvas,
  );
  const snapRatio =
    input.outputDestination === "new-artboard" ||
    input.outputDestination === "new-document"
      ? false
      : effectiveIsEditMode
        ? input.model.capabilities?.forceRatioLimit === true ||
          isAdjustRatioEnabled()
        : Boolean(input.followSelection);

  return runGeneration({
    model: input.model,
    prompt: input.prompt,
    referenceImages: input.referenceImages,
    controls: input.controls,
    feather: input.feather,
    includeFullCanvasRef: effectiveIsEditMode
      ? Boolean(input.includeFullCanvasRef)
      : false,
    isCancelled: input.isCancelled,
    registrationQuality: effectiveIsEditMode
      ? input.registrationQuality
      : undefined,
    requestId: input.requestId,
    targetDocumentId: input.targetDocumentId,
    targetDocumentSize: input.targetDocumentSize,
    onPrepared: input.onPrepared,
    onSelectionSnapshot: input.onSelectionSnapshot,
    onPending: input.onPending,
    onToolResult: input.onToolResult,
    onCaptureComplete: input.onCaptureComplete,
    onSubtaskResult: input.onSubtaskResult,
    onSubtaskError: input.onSubtaskError,
    onLiveState: (patch) => {
      const taskId = input.requestId?.trim();
      if (taskId) useTaskLiveStore.getState().setLiveState(taskId, patch);
    },
    count: input.count,
    captureMutex: input.captureMutex,
    concurrencyScheduler: input.concurrencyScheduler,
    isEditMode: effectiveIsEditMode,
    snapRatio,
    outputDestination: input.outputDestination,
    outputAspectRatio: input.outputAspectRatio,
  });
}
