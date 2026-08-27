import type { SdkGenerationBinding } from "./shared";
import { optionalString, requireString, stringArray } from "./shared";

const NANO_2_CHANNELS: Readonly<Record<string, string>> = {
  "nano-banana-2": "standard",
  "nano-banana-2-cl": "cl-1k",
  "nano-banana-2-2k-cl": "cl-2k",
  "nano-banana-2-4k-cl": "cl-4k",
};

const NANO_PRO_CHANNELS: Readonly<Record<string, string>> = {
  "nano-banana-pro": "standard",
  "nano-banana-pro-vt": "vt",
  "nano-banana-pro-cl": "cl",
  "nano-banana-pro-vip": "vip",
  "nano-banana-pro-4k-vip": "4k-vip",
};

function ratioFromPixels(value: unknown): string {
  const raw = requireString(value, "aspectRatio");
  if (raw.includes(":")) return raw;
  const [width, height] = raw.split("x").map(Number);
  if (!width || !height)
    throw new Error("SDK generation payload has invalid aspectRatio");
  const ratios = [
    "1:1",
    "16:9",
    "9:16",
    "4:3",
    "3:4",
    "3:2",
    "2:3",
    "5:4",
    "4:5",
    "21:9",
    "9:21",
    "1:2",
    "2:1",
    "1:3",
    "3:1",
  ];
  return ratios.reduce((best, candidate) => {
    const [a, b] = candidate.split(":").map(Number);
    const [c, d] = best.split(":").map(Number);
    return Math.abs(a / b - width / height) < Math.abs(c / d - width / height)
      ? candidate
      : best;
  }, ratios[0]);
}

export const GRSAI_GENERATION_BINDINGS: readonly SdkGenerationBinding[] = [
  {
    legacyModelId: "grsai-nano-banana-2",
    sdkModelId: "grsai-nano-banana-2",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      grsaiNanoBanana2Channel:
        NANO_2_CHANNELS[optionalString(p.model, "nano-banana-2")] ?? "standard",
      grsaiNanoBanana2AspectRatio: requireString(p.aspectRatio, "aspectRatio"),
      grsaiNanoBanana2Resolution: optionalString(p.imageSize, "1K"),
      uploadedFilePaths: stringArray(p.images, "images"),
    }),
  },
  {
    legacyModelId: "grsai-nano-banana-2-lite",
    sdkModelId: "grsai-nano-banana-2-lite",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      grsaiNanoBanana2LiteAspectRatio: requireString(
        p.aspectRatio,
        "aspectRatio",
      ),
      uploadedFilePaths: stringArray(p.images, "images"),
    }),
  },
  {
    legacyModelId: "grsai-nano-banana-pro",
    sdkModelId: "grsai-nano-banana-pro",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      grsaiNanoBananaProChannel:
        NANO_PRO_CHANNELS[optionalString(p.model, "nano-banana-pro")] ??
        "standard",
      grsaiNanoBananaProAspectRatio: requireString(
        p.aspectRatio,
        "aspectRatio",
      ),
      grsaiNanoBananaProResolution: optionalString(p.imageSize, "1K"),
      uploadedFilePaths: stringArray(p.images, "images"),
    }),
  },
  {
    legacyModelId: "grsai-gpt-image-2",
    sdkModelId: "grsai-gpt-image-2",
    toSdkParams: (p) => ({
      prompt: requireString(p.prompt, "prompt"),
      grsaiGptImage2Channel: p.model === "gpt-image-2-vip" ? "vip" : "standard",
      grsaiGptImage2AspectRatio: ratioFromPixels(p.aspectRatio),
      grsaiGptImage2Resolution: optionalString(p._resolution, "1K"),
      uploadedFilePaths: stringArray(p.images, "images"),
    }),
  },
];
