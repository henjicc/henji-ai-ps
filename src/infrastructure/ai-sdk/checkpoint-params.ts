import type { GenerationClientContinuePollingRequest } from "@henjicc/ai-sdk/generation/core";

type PollingParams = NonNullable<
  GenerationClientContinuePollingRequest["params"]
>;

const STRIPPED_PARAM_KEYS = new Set([
  "prompt",
  "negativePrompt",
  "negative_prompt",
]);

const MEDIA_PARAM_KEYS = new Set([
  "uploadedFilePaths",
  "image",
  "images",
  "mask",
  "image_url",
  "image_urls",
  "input_urls",
  "mask_url",
]);

const MAX_SCALAR_STRING_LENGTH = 256;
const MEDIA_PRESENT_SENTINEL = "__media_present__";

function isInlineOrLargeMediaString(value: string): boolean {
  return (
    /^data:/i.test(value) ||
    value.length > MAX_SCALAR_STRING_LENGTH
  );
}

/**
 * Trim SDK request params down to the minimal set required by `continuePolling`
 * (route selection and structured output parsing). Never retains raw prompts,
 * base64/data-URI images, or large user payloads.
 */
export function buildMinimalCheckpointParams(
  params: PollingParams,
  context: { providerId?: string; taskId: string },
): PollingParams {
  const needsBareFalMediaSentinel =
    context.providerId === "fal" && !/^https?:\/\//i.test(context.taskId);
  const minimal: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (STRIPPED_PARAM_KEYS.has(key)) continue;

    if (MEDIA_PARAM_KEYS.has(key)) {
      if (!needsBareFalMediaSentinel) continue;
      if (Array.isArray(value)) {
        const hasMedia = value.some(
          (item) => typeof item === "string" && item.trim().length > 0,
        );
        if (hasMedia) {
          minimal[key] = [MEDIA_PRESENT_SENTINEL];
        }
      } else if (typeof value === "string" && value.trim().length > 0) {
        minimal[key] = MEDIA_PRESENT_SENTINEL;
      }
      continue;
    }

    if (typeof value === "boolean") {
      minimal[key] = value;
      continue;
    }

    if (typeof value === "number" && Number.isFinite(value)) {
      minimal[key] = value;
      continue;
    }

    if (typeof value === "string" && !isInlineOrLargeMediaString(value)) {
      minimal[key] = value;
    }
  }

  return minimal as PollingParams;
}
