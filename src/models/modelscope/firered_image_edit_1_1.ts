import { ModelScopeApi } from "../../providers/modelscope";
import type { Model } from "../../core/types";

const API_MODEL_ID = "FireRedTeam/FireRed-Image-Edit-1.1";

const DEFAULT_NEGATIVE_PROMPT =
  "lowres, bad anatomy, bad hands, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality, normal quality, jpeg artifacts, signature, watermark, username, blurry";

const PARAM_LIMITS = {
  steps: { min: 1, max: 100, default: 30 },
  guidance: { min: 1.5, max: 20, default: 4 },
  maxSize: { min: 64, max: 4096, default: 2048 },
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function constrainSize(
  width: number,
  height: number,
  maxSize: number,
): { width: number; height: number } {
  const maxDim = Math.max(width, height);
  if (maxDim <= maxSize) {
    return { width, height };
  }
  const scale = maxSize / maxDim;
  return {
    width: Math.round(width * scale),
    height: Math.round(height * scale),
  };
}

const model: Model = {
  id: "modelscope-firered-image-edit-1-1",
  name: "FireRed-Image-Edit-1.1",
  provider: "魔搭",
  providerId: "modelscope",
  apiModelId: API_MODEL_ID,

  capabilities: {
    auto_size: false,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    ref_images: true,
    ref_images_generate: false,
    maxRefImages: 4,
    negative_prompt: true,
    steps: true,
    guidance: true,
    max_size_input: true,
    edit: true,
    generate: true,
  },

  defaultParams: {
    steps: PARAM_LIMITS.steps.default,
    guidance: PARAM_LIMITS.guidance.default,
    maxSize: PARAM_LIMITS.maxSize.default,
    negativePrompt: DEFAULT_NEGATIVE_PROMPT,
  },

  paramLimits: PARAM_LIMITS,

  createPayload: (options) => {
    const {
      prompt,
      width,
      height,
      negativePrompt,
      steps,
      guidance,
      maxSize,
      isEditMode,
      selectionImage,
      referenceImages,
    } = options;

    const effectiveMaxSize = clamp(
      maxSize || PARAM_LIMITS.maxSize.default,
      PARAM_LIMITS.maxSize.min,
      PARAM_LIMITS.maxSize.max,
    );
    const constrained = constrainSize(width, height, effectiveMaxSize);

    const finalWidth = Math.max(constrained.width, 64);
    const finalHeight = Math.max(constrained.height, 64);

    const finalSteps = clamp(
      steps || PARAM_LIMITS.steps.default,
      PARAM_LIMITS.steps.min,
      PARAM_LIMITS.steps.max,
    );
    const finalGuidance = clamp(
      guidance || PARAM_LIMITS.guidance.default,
      PARAM_LIMITS.guidance.min,
      PARAM_LIMITS.guidance.max,
    );

    const finalNegativePrompt =
      negativePrompt && negativePrompt.trim()
        ? negativePrompt.trim()
        : DEFAULT_NEGATIVE_PROMPT;

    const payload: Record<string, unknown> = {
      model: API_MODEL_ID,
      prompt,
      size: `${finalWidth}x${finalHeight}`,
      steps: finalSteps,
      guidance: finalGuidance,
      negative_prompt: finalNegativePrompt,
    };

    if (isEditMode) {
      const imagesToUpload = [...(referenceImages || [])];
      if (selectionImage) {
        imagesToUpload.unshift(selectionImage);
      }
      if (imagesToUpload.length > 0) {
        payload.image_url = imagesToUpload;
      }
    }

    console.log(
      `[FireRed-Image-Edit-1.1] Payload created: ${finalWidth}x${finalHeight}, steps=${finalSteps}, guidance=${finalGuidance}, edit=${Boolean(isEditMode)}`,
    );
    return payload;
  },

  generate: async (payload, apiKey) => {
    return await ModelScopeApi.sendRequest(payload, apiKey);
  },
};

export default model;
