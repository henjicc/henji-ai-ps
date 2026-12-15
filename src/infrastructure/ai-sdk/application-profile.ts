import { createModelCapabilityDiscovery } from "@henjicc/ai-sdk/discovery";
import {
  createModularGenerationClient,
  type GenerationClient,
} from "@henjicc/ai-sdk/generation/core";
import type { RuntimeContext } from "@henjicc/ai-sdk/runtime";
import {
  PHOTOSHOP_ERASE_PACKS,
  PHOTOSHOP_GENERATION_PACKS,
  PHOTOSHOP_SDK_PACKS,
} from "./model-packs";

export {
  PHOTOSHOP_ERASE_PACKS,
  PHOTOSHOP_GENERATION_PACKS,
  PHOTOSHOP_SDK_PACKS,
} from "./model-packs";

const generationDiscovery = createModelCapabilityDiscovery({
  generationPacks: PHOTOSHOP_GENERATION_PACKS,
});

const eraseDiscovery = createModelCapabilityDiscovery({
  generationPacks: PHOTOSHOP_ERASE_PACKS,
});

export const PHOTOSHOP_GENERATION_CAPABILITIES = generationDiscovery.search({
  providerIds: {
    anyOf: [
      "kie",
      "apimart",
      "fal",
      "grsai",
      "modelscope",
      "bailian",
      "volcengine",
    ],
  },
  outputModalities: "image",
  operations: { anyOf: ["image-generation", "image-edit"] },
});

export const PHOTOSHOP_ERASE_CAPABILITIES = eraseDiscovery.search({
  providerIds: "fal",
  outputModalities: "image",
  operations: "image-edit",
  features: "erase",
});

function assertExactSelection(
  label: string,
  actualIds: readonly string[],
  expectedCount: number,
): void {
  if (
    actualIds.length !== expectedCount ||
    new Set(actualIds).size !== expectedCount
  ) {
    throw new Error(
      `${label} SDK selection must contain exactly ${expectedCount} unique models`,
    );
  }
}

assertExactSelection(
  "Photoshop generation",
  PHOTOSHOP_GENERATION_CAPABILITIES.map((item) => item.id),
  PHOTOSHOP_GENERATION_PACKS.length,
);
assertExactSelection(
  "Photoshop erase",
  PHOTOSHOP_ERASE_CAPABILITIES.map((item) => item.id),
  PHOTOSHOP_ERASE_PACKS.length,
);

export function createPhotoshopGenerationClient(
  runtime: RuntimeContext,
): GenerationClient {
  return createModularGenerationClient({
    runtime,
    packs: PHOTOSHOP_SDK_PACKS,
  });
}
