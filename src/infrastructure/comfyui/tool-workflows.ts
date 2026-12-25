import type { CancelCheck, ModelUiControlValue } from "../../core/types";
import type { ComfyLiveTaskState } from "../../core/types/comfyui";
import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";
import { parseAnyDataUrl } from "../../core/media/image-inspection";
import { t } from "../../i18n";
import { getComfyUiConfig } from "../storage";
import type { ComfyUploadMedia } from "./client";
import type { ComfyExecutionResult } from "./comfyui-bridge";
import {
  getCachedComfyCapabilities,
  getComfyConnectionConfig,
  getComfyWorkflowModelOverrides,
  getDefaultComfyUiGenerationBridge,
  resolveComfyWorkflowPackage,
} from "./runtime";
import { extractComfyWorkflowId } from "./workflow-to-model";

export function encodedMediaFromDataUrl(dataUrl: string): ComfyUploadMedia {
  const parsed = parseAnyDataUrl(dataUrl);
  if (!parsed || !parsed.bytes.byteLength) {
    throw new Error(t("error_invalid_image_data"));
  }
  return {
    kind: "encoded",
    bytes: parsed.bytes,
    mimeType: parsed.mimeType || "image/png",
  };
}

export interface ExecuteComfyToolWorkflowInput {
  modelId: string;
  requestId: string;
  sourceMedia?: ComfyUploadMedia;
  maskMedia?: ComfyUploadMedia;
  prompt?: string;
  width?: number;
  height?: number;
  comfyParams?: Record<string, ModelUiControlValue>;
  taskMode?: "auto" | "generate" | "edit" | "erase";
  isCancelled?: CancelCheck;
  onPending?: (checkpoint: GenerationCheckpoint) => Promise<void>;
  onLiveUpdate?: (state: ComfyLiveTaskState) => void;
}

/**
 * Shared execution helper for dedicated Photoshop Tools (`upscale`, `erase`,
 * `layer-decomposition`) backed by synced/imported local ComfyUI workflows.
 */
export async function executeComfyToolWorkflow(
  input: ExecuteComfyToolWorkflowInput,
): Promise<ComfyExecutionResult> {
  const cfg = getComfyUiConfig();
  if (!cfg.enabled || !cfg.baseUrl.trim()) {
    throw new Error(t("comfy_error_disabled"));
  }
  const workflowId = extractComfyWorkflowId(input.modelId);
  if (!workflowId) {
    throw new Error(`Invalid ComfyUI model ID: ${input.modelId}`);
  }
  const pkg = await resolveComfyWorkflowPackage(workflowId);
  if (!pkg) {
    throw new Error(t("comfy_error_workflow_not_found"));
  }
  const config = await getComfyConnectionConfig();
  const modelOverrides = getComfyWorkflowModelOverrides(workflowId);
  const capabilities =
    getCachedComfyCapabilities(config.baseUrl) ?? undefined;

  return getDefaultComfyUiGenerationBridge().execute({
    workflow: pkg,
    payload: {
      _comfyWorkflowId: pkg.id,
      _comfyIsEditMode: true,
      ...(input.taskMode ? { _comfyTaskMode: input.taskMode } : {}),
      _comfyParams: input.comfyParams ?? {},
      prompt: input.prompt ?? "",
      ...(typeof input.width === "number" && input.width > 0
        ? { width: Math.round(input.width) }
        : {}),
      ...(typeof input.height === "number" && input.height > 0
        ? { height: Math.round(input.height) }
        : {}),
    },
    requestId: input.requestId,
    config,
    sourceMedia: input.sourceMedia,
    maskMedia: input.maskMedia,
    modelOverrides,
    capabilities,
    isCancelled: input.isCancelled,
    onPending: input.onPending,
    onLiveUpdate: input.onLiveUpdate,
  });
}
