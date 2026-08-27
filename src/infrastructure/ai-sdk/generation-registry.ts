import type { GenPayload } from "../../core/types";

export type SdkGenerationParams = Record<
  string,
  string | number | boolean | null
>;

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
