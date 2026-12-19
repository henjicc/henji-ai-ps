import { ModelManager } from "../../core/models/model-manager";
import type { PromptOptimizationTargetContext } from "../../core/prompt-optimization";
import type { EditControls } from "../edit/use-cases/run-edit-generation";
import { getManifestEntryById } from "../../infrastructure/ai-sdk/model-manifest";
import {
  cancelPromptOptimization,
  formatPromptOptimizationError,
  optimizePromptWithLlm,
  resolveEffectivePromptOptimizationTarget,
} from "../../infrastructure/ai-sdk/llm-prompt-optimizer";
import {
  extractComfyWorkflowId,
  getComfyWorkflowPackage,
} from "../../infrastructure/comfyui";
import { getPromptOptimizationConfig } from "../../infrastructure/storage";
import { captureActiveCanvasThumbnail } from "../../photoshop/queries/thumbnails";
import { t } from "../../i18n";

export interface RunPromptOptimizationInput {
  requestId: string;
  modelId: string;
  prompt: string;
  isEditMode: boolean;
  isLayerDecomposition?: boolean;
  controls?: EditControls;
  referenceLabels: string[];
  /** Downscaled reference image thumbnails (`data:image/...` or `https://...`). */
  referenceImages?: string[];
  hasCanvasSelection?: boolean;
  includeFullCanvasRef?: boolean;
  uiLanguage: "zh" | "en";
  onStream?: (state: { reasoning: string; content: string }) => void;
}

export type RunPromptOptimizationResult =
  | {
      ok: true;
      optimizedPrompt: string;
      providerName: string;
      modelId: string;
      usedVisualContext: boolean;
      forceEnglish: boolean;
    }
  | {
      ok: false;
      code:
        | "not_configured"
        | "missing_api_key"
        | "missing_base_url"
        | "missing_model"
        | "cancelled"
        | "empty_prompt"
        | "error";
      message: string;
    };

function detectVectorFromControls(
  modelId: string,
  controls?: EditControls,
): boolean {
  const params = controls?.modelParams;
  if (!params) return false;
  if (params.gptOutput === "svg") return true;
  if (params.nbOutput === "svg" || params.nbOutput === "svg-layering") {
    return true;
  }
  return modelId.toLowerCase().includes("vector");
}

function detectTransparentFromControls(controls?: EditControls): boolean {
  const params = controls?.modelParams;
  if (!params) return false;
  return (
    params.background === "transparent" ||
    params.transparent_background === true ||
    params.output_transparent === true
  );
}

function summarizeActiveControls(controls?: EditControls): string | undefined {
  if (!controls) return undefined;
  const parts: string[] = [];
  if (controls.channel) parts.push(`channel=${controls.channel}`);
  const params = controls.modelParams;
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === "") continue;
      if (key.startsWith("__layer__")) continue;
      if (
        key === "gptOutput" ||
        key === "nbOutput" ||
        key === "background" ||
        key === "style" ||
        key === "rendering_speed"
      ) {
        parts.push(`${key}=${String(value)}`);
      }
    }
  }
  return parts.length > 0 ? parts.join(", ") : undefined;
}

async function buildTargetContext(
  input: RunPromptOptimizationInput,
): Promise<PromptOptimizationTargetContext> {
  const model = ModelManager.getModel(input.modelId);
  const manifestEntry = getManifestEntryById(input.modelId);
  const sdkMeta = manifestEntry?.sdkModel.meta;

  const comfyWorkflowId = extractComfyWorkflowId(input.modelId);
  const comfyPkg = comfyWorkflowId
    ? getComfyWorkflowPackage(comfyWorkflowId)
    : undefined;

  return {
    modelId: input.modelId,
    modelName: model?.name ?? comfyPkg?.name ?? input.modelId,
    providerId: model?.providerId ?? sdkMeta?.provider,
    canonicalModelId: sdkMeta?.canonicalModelId,
    seriesId: sdkMeta?.seriesId,
    tags: sdkMeta?.tags,
    promptLanguage: sdkMeta?.promptLanguage,
    isEditMode: input.isEditMode,
    isComfyWorkflow: Boolean(comfyWorkflowId),
    comfyCategory: comfyPkg?.category,
    comfyOutputRoles: comfyPkg?.binding.outputs.map((o) => o.role),
    comfyModelRefs: comfyPkg?.requirements.modelRefs.map((ref) => ref.value),
    activeControlSummary: summarizeActiveControls(input.controls),
    isVectorOutput: detectVectorFromControls(input.modelId, input.controls),
    isTransparentOutput: Boolean(
      input.isLayerDecomposition ||
        detectTransparentFromControls(input.controls),
    ),
    referenceLabels: input.referenceLabels,
    hasCanvasSelection: input.hasCanvasSelection,
    includeFullCanvasRef: input.includeFullCanvasRef,
    uiLanguage: input.uiLanguage,
  };
}

function isCancelledError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "AbortError" ||
    /\[task_cancelled\]|LLM stream cancelled|Aborted/i.test(error.message)
  );
}

export function cancelPromptOptimizationRequest(requestId: string): void {
  cancelPromptOptimization(requestId);
}

export async function runPromptOptimization(
  input: RunPromptOptimizationInput,
): Promise<RunPromptOptimizationResult> {
  const trimmed = input.prompt.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: "empty_prompt",
      message: t("prompt_opt_empty_prompt"),
    };
  }

  const config = getPromptOptimizationConfig();
  const resolution = await resolveEffectivePromptOptimizationTarget(config);
  if (!resolution.ok) {
    const code = resolution.reason;
    const messageByCode: Record<typeof code, string> = {
      not_configured: t("prompt_opt_not_configured"),
      missing_api_key: t("prompt_opt_missing_api_key"),
      missing_base_url: t("prompt_opt_missing_base_url"),
      missing_model: t("prompt_opt_missing_model"),
    };
    return { ok: false, code, message: messageByCode[code] };
  }

  const visualImages: string[] = [];
  if (config.includeVisualContext && resolution.supportsVision) {
    let fullCanvasVisualSrc: string | undefined;
    if (input.isEditMode) {
      const canvasThumb = await captureActiveCanvasThumbnail(512, {
        includeFullCanvasPreview: Boolean(input.includeFullCanvasRef),
      }).catch(() => null);
      if (canvasThumb?.thumbnailSrc) {
        visualImages.push(canvasThumb.thumbnailSrc);
      }
      if (input.includeFullCanvasRef && canvasThumb?.fullCanvasThumbnailSrc) {
        fullCanvasVisualSrc = canvasThumb.fullCanvasThumbnailSrc;
      }
    }
    const maxUserRefs = input.isEditMode ? (fullCanvasVisualSrc ? 2 : 3) : 4;
    for (const ref of (input.referenceImages ?? []).slice(0, maxUserRefs)) {
      if (typeof ref === "string" && ref.trim()) {
        visualImages.push(ref.trim());
      }
    }
    if (fullCanvasVisualSrc) {
      visualImages.push(fullCanvasVisualSrc);
    }
  }

  const target = await buildTargetContext(input);

  try {
    let latestReasoning = "";
    let latestContent = "";
    const result = await optimizePromptWithLlm({
      requestId: input.requestId,
      prompt: trimmed,
      target,
      visualImages,
      configOverride: config,
      onReasoningToken: (_delta, accumulated) => {
        latestReasoning = accumulated;
        input.onStream?.({ reasoning: latestReasoning, content: latestContent });
      },
      onToken: (_delta, accumulated) => {
        latestContent = accumulated;
        input.onStream?.({ reasoning: latestReasoning, content: latestContent });
      },
    });
    return {
      ok: true,
      optimizedPrompt: result.optimizedPrompt,
      providerName: result.providerName,
      modelId: result.modelId,
      usedVisualContext: result.usedVisualContext,
      forceEnglish: result.forceEnglish,
    };
  } catch (error) {
    if (isCancelledError(error)) {
      return {
        ok: false,
        code: "cancelled",
        message: t("prompt_opt_cancelled"),
      };
    }
    return {
      ok: false,
      code: "error",
      message: formatPromptOptimizationError(error, t("prompt_opt_failed")),
    };
  }
}
