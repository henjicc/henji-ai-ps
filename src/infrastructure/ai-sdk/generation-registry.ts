import type { GenPayload } from "../../core/types";

export type SdkGenerationValue =
  | string
  | number
  | boolean
  | null
  | SdkGenerationValue[]
  | { [key: string]: SdkGenerationValue };

export type SdkGenerationParams = Record<string, SdkGenerationValue>;

export interface SdkGenerationBinding {
  legacyModelId: string;
  sdkModelId: string;
  toSdkParams(payload: GenPayload): SdkGenerationParams;
}

function requireObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`SDK generation payload is missing ${field}`);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`SDK generation payload is missing ${field}`);
  }
  return value;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`SDK generation payload is missing ${field}`);
  }
  return value;
}

function uploadedFilePaths(payload: GenPayload): string[] {
  if (payload._imagesToUpload === undefined) return [];
  if (
    !Array.isArray(payload._imagesToUpload) ||
    payload._imagesToUpload.some(
      (source: unknown) => typeof source !== "string" || !source.trim(),
    )
  ) {
    throw new Error("SDK generation payload has invalid _imagesToUpload media");
  }
  return [...payload._imagesToUpload];
}

function inputFor(payload: GenPayload): Record<string, unknown> {
  return requireObject(payload.input, "input");
}

function promptFor(input: Record<string, unknown>): string {
  return requireString(input.prompt, "input.prompt");
}

const SDK_GENERATION_BINDINGS: readonly SdkGenerationBinding[] = [
  {
    legacyModelId: "kie-z-image-turbo",
    sdkModelId: "kie-z-image",
    toSdkParams(payload) {
      const input = requireObject(payload.input, "input");
      return {
        prompt: requireString(input.prompt, "input.prompt"),
        kieZImageAspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
      };
    },
  },
  {
    legacyModelId: "kie-gpt-image-2",
    sdkModelId: "kie-gpt-image-2",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieGptImage2AspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        kieGptImage2Resolution: requireString(
          input.resolution,
          "input.resolution",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-grok-imagine-2-0",
    sdkModelId: "kie-grok-imagine-2.0",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieGrokImagine20AspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-nano-banana-2-lite",
    sdkModelId: "kie-nano-banana-2-lite",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieNanoBanana2LiteAspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-nano-banana-2",
    sdkModelId: "kie-nano-banana-2",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieNanoBanana2AspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        kieNanoBanana2Resolution: requireString(
          input.resolution,
          "input.resolution",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-nano-banana-pro",
    sdkModelId: "kie-nano-banana-pro",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieNanoBananaAspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        kieNanoBananaResolution: requireString(
          input.resolution,
          "input.resolution",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-qwen-image-3-0",
    sdkModelId: "kie-qwen-image-3.0",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieQwenImage30Variant: "standard",
        kieQwenImage30AspectRatio: requireString(
          input.image_size,
          "input.image_size",
        ),
        kieQwenImage30Resolution: requireString(
          input.resolution,
          "input.resolution",
        ),
        kieQwenImage30PromptExtend: requireBoolean(
          input.prompt_extend,
          "input.prompt_extend",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-seedream-5-0-lite",
    sdkModelId: "kie-seedream-5.0-lite",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieSeedream50LiteAspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        kieSeedream50LiteResolution: requireString(
          input.quality,
          "input.quality",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
  {
    legacyModelId: "kie-seedream-5-0-pro",
    sdkModelId: "kie-seedream-5.0-pro",
    toSdkParams(payload) {
      const input = inputFor(payload);
      return {
        prompt: promptFor(input),
        kieSeedream50ProMode: "generate",
        kieSeedream50ProAspectRatio: requireString(
          input.aspect_ratio,
          "input.aspect_ratio",
        ),
        kieSeedream50ProResolution: requireString(
          input.quality,
          "input.quality",
        ),
        uploadedFilePaths: uploadedFilePaths(payload),
      };
    },
  },
];

const bindingByLegacyId = new Map(
  SDK_GENERATION_BINDINGS.map((binding) => [binding.legacyModelId, binding]),
);

export function getSdkGenerationBinding(
  legacyModelId: string,
): SdkGenerationBinding | undefined {
  return bindingByLegacyId.get(legacyModelId);
}

export function listSdkGenerationBindings(): readonly SdkGenerationBinding[] {
  return SDK_GENERATION_BINDINGS;
}
