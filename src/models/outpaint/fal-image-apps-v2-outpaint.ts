import type { GenerationPack } from "@henjicc/ai-sdk/generation/core";
import { pack as falOutpaintPack } from "@henjicc/ai-sdk/tool-models/fal/outpaint";
import type { GenPayload } from "../../core/types";
import {
  requireObject,
  uploadedFilePaths,
  type SdkGenerationBinding,
  type SdkGenerationParams,
} from "../../infrastructure/ai-sdk/generation-bindings/shared";

export const FAL_OUTPAINT_MODEL_ID = "fal-image-apps-v2-outpaint" as const;

export const FAL_OUTPAINT_LIMITS = {
  maxSideExpand: 700,
  minZoomOutPercentage: 0,
  maxZoomOutPercentage: 90,
  defaultZoomOutPercentage: 20,
  maxPromptLength: 500,
} as const;

export interface OutpaintNativeSubmitInput {
  /** Single source image (data URL or remote URL). */
  image: string;
  /** Outward pixel expansion per side (Fal native limit: 0..700 px each). */
  expandLeft?: number;
  expandRight?: number;
  expandTop?: number;
  expandBottom?: number;
  /**
   * Uniform zoom-out percentage (0..90).
   * When omitted: defaults to 0 if any directional expansion > 0 so explicit
   * side expansions are not silently inflated by the SDK's 20% zoom-out default;
   * falls back to 20 when all four sides are 0.
   */
  zoomOutPercentage?: number;
  /** Optional guidance prompt (max 500 characters). */
  prompt?: string;
}

export interface NormalizedFalOutpaintParams {
  expandLeft: number;
  expandRight: number;
  expandTop: number;
  expandBottom: number;
  zoomOutPercentage: number;
  prompt: string;
}

export interface OutpaintNativeModel {
  readonly id: string;
  readonly sdkModelId: string;
  readonly name: string;
  readonly provider: string;
  readonly providerId: string;
  readonly kind: "native-outpaint";
  readonly capabilities: {
    readonly outpaint: true;
    readonly directionalExpand: true;
    readonly zoomOut: true;
    readonly promptOptional: true;
    readonly maxSideExpand: number;
    readonly maxZoomOutPercentage: number;
    readonly maxPromptLength: number;
  };
  readonly pack: GenerationPack;
  createPayload: (input: OutpaintNativeSubmitInput) => GenPayload;
}

function clampSideExpand(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(
    Math.min(FAL_OUTPAINT_LIMITS.maxSideExpand, Math.max(0, num)),
  );
}

function clampZoomOutPercentage(value: unknown, fallback: number): number {
  const num = typeof value === "number" ? value : Number(value);
  const resolved = Number.isFinite(num) ? num : fallback;
  return Math.min(
    FAL_OUTPAINT_LIMITS.maxZoomOutPercentage,
    Math.max(FAL_OUTPAINT_LIMITS.minZoomOutPercentage, resolved),
  );
}

export function normalizeFalOutpaintParams(
  input: Omit<OutpaintNativeSubmitInput, "image">,
): NormalizedFalOutpaintParams {
  const expandLeft = clampSideExpand(input.expandLeft);
  const expandRight = clampSideExpand(input.expandRight);
  const expandTop = clampSideExpand(input.expandTop);
  const expandBottom = clampSideExpand(input.expandBottom);

  const hasDirectionalExpansion =
    expandLeft + expandRight + expandTop + expandBottom > 0;
  const zoomFallback = hasDirectionalExpansion
    ? 0
    : FAL_OUTPAINT_LIMITS.defaultZoomOutPercentage;
  const zoomOutPercentage =
    input.zoomOutPercentage !== undefined
      ? clampZoomOutPercentage(input.zoomOutPercentage, zoomFallback)
      : zoomFallback;

  if (!hasDirectionalExpansion && zoomOutPercentage === 0) {
    throw new Error(
      "Outpaint requires at least one side expansion or zoomOutPercentage > 0",
    );
  }

  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (prompt.length > FAL_OUTPAINT_LIMITS.maxPromptLength) {
    throw new Error(
      `Fal outpaint prompt must be at most ${FAL_OUTPAINT_LIMITS.maxPromptLength} characters`,
    );
  }

  return {
    expandLeft,
    expandRight,
    expandTop,
    expandBottom,
    zoomOutPercentage,
    prompt,
  };
}

export function toFalOutpaintSdkParams(
  payload: GenPayload,
): SdkGenerationParams {
  const images = uploadedFilePaths(payload);
  if (images.length !== 1) {
    throw new Error("Outpaint requires exactly one source image");
  }
  const raw = requireObject(payload._sdkParams, "_sdkParams");
  const normalized = normalizeFalOutpaintParams({
    expandLeft: raw.expandLeft as number | undefined,
    expandRight: raw.expandRight as number | undefined,
    expandTop: raw.expandTop as number | undefined,
    expandBottom: raw.expandBottom as number | undefined,
    zoomOutPercentage: raw.zoomOutPercentage as number | undefined,
    prompt:
      typeof raw.prompt === "string"
        ? raw.prompt
        : typeof payload.prompt === "string"
          ? payload.prompt
          : "",
  });

  const params: SdkGenerationParams = {
    expandLeft: normalized.expandLeft,
    expandRight: normalized.expandRight,
    expandTop: normalized.expandTop,
    expandBottom: normalized.expandBottom,
    zoomOutPercentage: normalized.zoomOutPercentage,
    uploadedFilePaths: images,
  };
  if (normalized.prompt.length > 0) {
    params.prompt = normalized.prompt;
  }
  return params;
}

export const falOutpaintGenerationBinding: SdkGenerationBinding = {
  legacyModelId: FAL_OUTPAINT_MODEL_ID,
  sdkModelId: falOutpaintPack.models[0].meta.id,
  toSdkParams: toFalOutpaintSdkParams,
};

export const falImageAppsV2Outpaint: OutpaintNativeModel = {
  id: FAL_OUTPAINT_MODEL_ID,
  sdkModelId: falOutpaintPack.models[0].meta.id,
  name: "Image Apps V2 Outpaint",
  provider: "Fal",
  providerId: "fal",
  kind: "native-outpaint",
  capabilities: {
    outpaint: true,
    directionalExpand: true,
    zoomOut: true,
    promptOptional: true,
    maxSideExpand: FAL_OUTPAINT_LIMITS.maxSideExpand,
    maxZoomOutPercentage: FAL_OUTPAINT_LIMITS.maxZoomOutPercentage,
    maxPromptLength: FAL_OUTPAINT_LIMITS.maxPromptLength,
  },
  pack: falOutpaintPack,

  createPayload(input: OutpaintNativeSubmitInput): GenPayload {
    const image = typeof input.image === "string" ? input.image.trim() : "";
    if (!image) {
      throw new Error("Outpaint requires a non-empty source image");
    }
    const normalized = normalizeFalOutpaintParams(input);
    const sdkParams: Record<string, unknown> = {
      expandLeft: normalized.expandLeft,
      expandRight: normalized.expandRight,
      expandTop: normalized.expandTop,
      expandBottom: normalized.expandBottom,
      zoomOutPercentage: normalized.zoomOutPercentage,
      uploadedFilePaths: [image],
      ...(normalized.prompt.length > 0 ? { prompt: normalized.prompt } : {}),
    };
    return {
      prompt: normalized.prompt,
      _imagesToUpload: [image],
      _sdkParams: sdkParams,
    };
  },
};

export { falOutpaintPack };
export default falImageAppsV2Outpaint;
