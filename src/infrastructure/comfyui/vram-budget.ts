import type {
  ComfyApiPrompt,
  ComfyResolutionTier,
  ComfySizeInputBinding,
  ComfySystemTelemetry,
  ComfyVramResolutionBudget,
  HenjiWorkflowPackage,
} from "../../core/types/comfyui";
import type { ComfySizeConstraint } from "../../photoshop/queries/comfy-capture";

const GIB = 1024 ** 3;
const DEFAULT_RAM_GIB = 32.0;
const DEFAULT_WEIGHTS_GIB = 12.0;
const MIN_SAFE_MP = 0.5;
const MAX_ABSOLUTE_MP = 24.0;
const UNKNOWN_VRAM_FALLBACK_MP = 4.2;
const UNKNOWN_VRAM_FALLBACK_MAX_SIDE = 3072;

export const COMFY_RESOLUTION_TIER_MP: Record<
  Exclude<ComfyResolutionTier, "auto">,
  number
> = {
  "0.5K": 0.5,
  "1K": 1.05,
  "1.5K": 2.25,
  "2K": 4.2,
  "4K": 16.8,
};

const VALID_RESOLUTION_TIERS = new Set<string>([
  "auto",
  "0.5K",
  "1K",
  "1.5K",
  "2K",
  "4K",
]);

const UNET_LOADER_CLASSES = new Set([
  "UNETLoader",
  "UnetLoaderGGUF",
  "DiffusionModelLoader",
  "CheckpointLoaderSimple",
  "CheckpointLoader",
  "CheckpointLoaderNF4",
  "NunchakuFluxDiTLoader",
  "NunchakuQwenImageDiTLoader",
]);

const CLIP_LOADER_CLASSES = new Set([
  "CLIPLoader",
  "DualCLIPLoader",
  "TripleCLIPLoader",
  "QuadrupleCLIPLoader",
  "CLIPLoaderGGUF",
  "DualCLIPLoaderGGUF",
]);

const TILED_VAE_CLASSES = new Set(["VAEDecodeTiled", "VAEEncodeTiled"]);

const CFG_NODE_CLASSES = new Set([
  "KSampler",
  "KSamplerAdvanced",
  "CFGGuider",
  "DualCFGGuider",
]);

const MULTI_REF_NODE_CLASSES = new Set([
  "ReferenceMultiLatent",
  "ReferenceLatent",
  "TextEncodeQwenImage21",
  "TextEncodeQwenImageEdit",
  "TextEncodeQwenImageEditPlus",
  "TextEncodeMOSSImageEdit",
  "TextEncodeMingImageEdit",
  "MiniMaxH3ImageConditioning",
  "HiDreamO1ReferenceImages",
]);

const LAYERED_NODE_CLASSES = new Set(["EmptyQwenImageLayeredLatentImage"]);

export interface ComfyPromptVramHints {
  usesCfg: boolean;
  isMultiRef: boolean;
  isLayered: boolean;
  usesTiledVae: boolean;
  estimatedUnetBytes: number;
  estimatedClipBytes: number;
}

function estimateWeightBytesFromQuantTag(
  filename: string,
  role: "unet" | "clip",
): number {
  const lower = filename.toLowerCase();
  if (role === "clip") {
    if (/(?:^|[_.-])32b(?:[_.-]|$)/.test(lower)) return Math.round(24.0 * GIB);
    if (/(?:^|[_.-])(8b|9b|7b)(?:[_.-]|$)/.test(lower)) {
      return Math.round(8.5 * GIB);
    }
    if (/(?:^|[_.-])4b(?:[_.-]|$)/.test(lower)) return Math.round(4.5 * GIB);
    return Math.round(4.0 * GIB);
  }
  if (/(?:^|[_.-])(w4a8|int4|nf4|q4|iq4|q3|fp4)(?:[_.-]|$)/.test(lower)) {
    return Math.round(6.5 * GIB);
  }
  if (/(?:^|[_.-])(int8|fp8|q8|scaled)(?:[_.-]|$)/.test(lower)) {
    return Math.round(8.5 * GIB);
  }
  if (/(?:^|[_.-])(bf16|fp16|f16)(?:[_.-]|$)/.test(lower)) {
    return Math.round(13.0 * GIB);
  }
  if (/(?:^|[_.-])(fp32|f32)(?:[_.-]|$)/.test(lower)) {
    return Math.round(18.0 * GIB);
  }
  return Math.round(8.5 * GIB);
}

/**
 * Inspects a ComfyUI API prompt purely by node structure & quantization tags
 * (never hardcoding model names) to derive structural flags and fallback weight
 * estimates when server-side disk sizes are unavailable.
 */
export function inspectComfyPromptVramHints(
  prompt: ComfyApiPrompt | undefined,
  options: { isEditMode?: boolean } = {},
): ComfyPromptVramHints {
  let usesCfg = false;
  let hasMultiRefNode = false;
  let isLayered = false;
  let usesTiledVae = false;
  let estimatedUnetBytes = 0;
  let estimatedClipBytes = 0;

  if (prompt) {
    for (const node of Object.values(prompt)) {
      const ct = node.class_type;
      const inputs = node.inputs;
      if (CFG_NODE_CLASSES.has(ct)) {
        const cfg = inputs.cfg;
        if (typeof cfg === "number" && Number.isFinite(cfg) && cfg > 1.05) {
          usesCfg = true;
        }
      }
      if (MULTI_REF_NODE_CLASSES.has(ct)) {
        hasMultiRefNode = true;
      }
      if (LAYERED_NODE_CLASSES.has(ct)) {
        isLayered = true;
      }
      if (TILED_VAE_CLASSES.has(ct)) {
        usesTiledVae = true;
      }
      for (const [field, value] of Object.entries(inputs)) {
        if (typeof value !== "string" || !value.trim()) continue;
        if (
          field === "unet_name" ||
          field === "ckpt_name" ||
          (UNET_LOADER_CLASSES.has(ct) && field === "model_name")
        ) {
          estimatedUnetBytes = Math.max(
            estimatedUnetBytes,
            estimateWeightBytesFromQuantTag(value, "unet"),
          );
        } else if (
          field === "clip_name" ||
          field === "clip_name1" ||
          field === "clip_name2" ||
          field === "clip_name3" ||
          (CLIP_LOADER_CLASSES.has(ct) && field === "model_name")
        ) {
          estimatedClipBytes += estimateWeightBytesFromQuantTag(value, "clip");
        }
      }
    }
  }

  return {
    usesCfg,
    isMultiRef: hasMultiRefNode && options.isEditMode !== false,
    isLayered,
    usesTiledVae,
    estimatedUnetBytes,
    estimatedClipBytes,
  };
}

/**
 * Derives the panel resolution K-tiers for a ComfyUI workflow.
 * Returns `undefined` for upscale workflows (whose own upscaler governs scale).
 */
export function deriveComfyResolutionTiers(
  pkg: Pick<HenjiWorkflowPackage, "category" | "binding"> & {
    prompt?: ComfyApiPrompt;
  },
): {
  tiers: ComfyResolutionTier[];
  defaultTier: ComfyResolutionTier;
} | null {
  if (pkg.category === "upscale") {
    return null;
  }

  const size = pkg.binding.inputs.size;
  const declared = (size?.resolutionTiers ?? []).filter(
    (tier): tier is ComfyResolutionTier => VALID_RESOLUTION_TIERS.has(tier),
  );
  if (declared.length > 0) {
    const defaultTier =
      size?.defaultResolutionTier && declared.includes(size.defaultResolutionTier)
        ? size.defaultResolutionTier
        : declared.includes("auto")
          ? "auto"
          : declared[0];
    return { tiers: declared, defaultTier };
  }

  const hints = inspectComfyPromptVramHints(pkg.prompt);
  if (hints.isLayered) {
    return { tiers: ["auto", "0.5K", "1K"], defaultTier: "auto" };
  }

  const minMp = size?.minMegapixels ?? 0;
  const maxMp = size?.megapixels ?? 0;

  if (minMp >= 3.5) {
    return { tiers: ["auto", "2K", "4K"], defaultTier: "auto" };
  }
  if (maxMp > 0 && maxMp <= 2.6) {
    return { tiers: ["auto", "1K", "1.5K"], defaultTier: "auto" };
  }
  if (maxMp >= 10 || hints.usesTiledVae) {
    return { tiers: ["auto", "1K", "1.5K", "2K", "4K"], defaultTier: "auto" };
  }
  return { tiers: ["auto", "1K", "1.5K", "2K"], defaultTier: "auto" };
}

/**
 * Loose hardware crash-prevention ceiling mirroring `ComfyUI-Henjicc/image/vram_budget.py`.
 * Combines GPU VRAM + usable host RAM offloading pool + Tiled VAE awareness so high-RAM
 * systems can run native 2K–4K models without artificial throttling while still blocking
 * OOM / pagefile freezes.
 */
export function computeComfyVramResolutionBudget(input: {
  vramTotalBytes?: number;
  vramReservedBytes?: number;
  ramTotalBytes?: number;
  unetBytes?: number;
  clipBytes?: number;
  usesCfg?: boolean;
  isMultiRef?: boolean;
  isLayered?: boolean;
  usesTiledVae?: boolean;
  hardMaxMegapixels?: number;
}): ComfyVramResolutionBudget {
  const hardCap =
    typeof input.hardMaxMegapixels === "number" &&
    Number.isFinite(input.hardMaxMegapixels) &&
    input.hardMaxMegapixels > 0
      ? input.hardMaxMegapixels
      : undefined;

  const vramTotalBytes =
    typeof input.vramTotalBytes === "number" &&
    Number.isFinite(input.vramTotalBytes) &&
    input.vramTotalBytes > 0
      ? input.vramTotalBytes
      : 0;
  const vramReservedBytes =
    typeof input.vramReservedBytes === "number" &&
    Number.isFinite(input.vramReservedBytes) &&
    input.vramReservedBytes > 0
      ? input.vramReservedBytes
      : 0;
  const ramTotalBytes =
    typeof input.ramTotalBytes === "number" &&
    Number.isFinite(input.ramTotalBytes) &&
    input.ramTotalBytes > 0
      ? input.ramTotalBytes
      : 0;
  const unetBytes =
    typeof input.unetBytes === "number" &&
    Number.isFinite(input.unetBytes) &&
    input.unetBytes > 0
      ? input.unetBytes
      : 0;
  const clipBytes =
    typeof input.clipBytes === "number" &&
    Number.isFinite(input.clipBytes) &&
    input.clipBytes > 0
      ? input.clipBytes
      : 0;

  if (vramTotalBytes <= 0) {
    const baseMp =
      hardCap !== undefined
        ? Math.min(UNKNOWN_VRAM_FALLBACK_MP, hardCap)
        : UNKNOWN_VRAM_FALLBACK_MP;
    return {
      vramTotalBytes: 0,
      vramReservedBytes,
      ramTotalBytes,
      unetBytes,
      clipBytes,
      usesCfg: Boolean(input.usesCfg),
      isMultiRef: Boolean(input.isMultiRef),
      isLayered: Boolean(input.isLayered),
      usesTiledVae: Boolean(input.usesTiledVae),
      safeMegapixels: Math.round(Math.max(MIN_SAFE_MP, baseMp) * 100) / 100,
      maxSide: UNKNOWN_VRAM_FALLBACK_MAX_SIDE,
    };
  }

  const vramGiB = vramTotalBytes / GIB;
  const ramGiB = ramTotalBytes > 0 ? ramTotalBytes / GIB : DEFAULT_RAM_GIB;

  // 1. Total memory pool check (VRAM + usable host RAM for async offloading)
  const usableRamGiB = Math.max(0, ramGiB * 0.65 - 4.0);
  const totalPoolGiB = vramGiB + usableRamGiB;
  const totalWeightsBytes = unetBytes + clipBytes;
  const weightsGiB =
    totalWeightsBytes > 0 ? totalWeightsBytes / GIB : DEFAULT_WEIGHTS_GIB;

  const poolFactor =
    weightsGiB <= totalPoolGiB * 0.85
      ? 1.0
      : Math.max(0.35, (totalPoolGiB * 0.85) / Math.max(0.1, weightsGiB));

  // 2. GPU activation + VAE decode wall
  const osOverheadGiB = Math.min(2.5, Math.max(0.8, vramGiB * 0.1));
  const usableVramGiB = Math.max(2.0, vramGiB - osOverheadGiB);

  const vramCeilingMp = input.usesTiledVae
    ? 0.38 * Math.pow(usableVramGiB, 1.27)
    : 0.24 * Math.pow(usableVramGiB, 1.16);

  // 3. Gentle structural modifiers
  let effectiveMp = vramCeilingMp * poolFactor;
  if (input.usesCfg) effectiveMp *= 0.85;
  if (input.isMultiRef) effectiveMp *= 0.9;
  if (input.isLayered) effectiveMp *= 0.35;

  const ceilingCap =
    hardCap !== undefined
      ? Math.min(MAX_ABSOLUTE_MP, hardCap)
      : MAX_ABSOLUTE_MP;
  const safeMegapixels =
    Math.round(Math.max(MIN_SAFE_MP, Math.min(ceilingCap, effectiveMp)) * 100) /
    100;
  const maxSide = Math.min(
    8192,
    Math.max(
      1024,
      Math.round((Math.sqrt(safeMegapixels * 1_000_000) * 1.75) / 64) * 64,
    ),
  );

  return {
    vramTotalBytes: Math.round(vramTotalBytes),
    vramReservedBytes: Math.round(vramReservedBytes),
    ramTotalBytes: Math.round(ramTotalBytes),
    unetBytes: Math.round(unetBytes),
    clipBytes: Math.round(clipBytes),
    usesCfg: Boolean(input.usesCfg),
    isMultiRef: Boolean(input.isMultiRef),
    isLayered: Boolean(input.isLayered),
    usesTiledVae: Boolean(input.usesTiledVae),
    safeMegapixels,
    maxSide,
  };
}

export interface ResolveComfySizeConstraintOptions {
  telemetry?: ComfySystemTelemetry | null;
  preflightBudget?: ComfyVramResolutionBudget | null;
  isEditMode?: boolean;
  /** User-selected panel resolution tier ("auto" | "0.5K" | "1K" | "1.5K" | "2K" | "4K"). */
  selectedTier?: string;
}

/**
 * Resolves the effective ComfyUI input size constraint by combining:
 * 1. User's chosen panel K-tier (`auto` follows canvas/selection; explicit K-tier scales to target MP)
 * 2. Model's declared `[minMegapixels, megapixels]` quality bounds
 * 3. Loose hardware crash-prevention ceiling (VRAM + RAM offload pool + Tiled VAE)
 * Upscale workflows are never downscaled here.
 */
export function resolveEffectiveComfySizeConstraint(
  pkg: Pick<HenjiWorkflowPackage, "category" | "binding"> & {
    prompt?: ComfyApiPrompt;
  },
  options: ResolveComfySizeConstraintOptions = {},
): (ComfySizeInputBinding & ComfySizeConstraint) | undefined {
  const base = pkg.binding.inputs.size;
  if (pkg.category === "upscale") {
    return base;
  }

  const hints = inspectComfyPromptVramHints(pkg.prompt, {
    isEditMode: options.isEditMode,
  });

  const serverBudget = options.preflightBudget;
  const telemetry = options.telemetry;

  const vramTotalBytes =
    serverBudget?.vramTotalBytes && serverBudget.vramTotalBytes > 0
      ? serverBudget.vramTotalBytes
      : telemetry?.vramTotalBytes;
  const vramReservedBytes =
    serverBudget?.vramReservedBytes !== undefined &&
    serverBudget.vramReservedBytes > 0
      ? serverBudget.vramReservedBytes
      : telemetry?.vramReservedBytes;
  const ramTotalBytes =
    serverBudget?.ramTotalBytes && serverBudget.ramTotalBytes > 0
      ? serverBudget.ramTotalBytes
      : telemetry?.ramTotalBytes;
  const unetBytes =
    serverBudget?.unetBytes && serverBudget.unetBytes > 0
      ? serverBudget.unetBytes
      : hints.estimatedUnetBytes;
  const clipBytes =
    serverBudget?.clipBytes && serverBudget.clipBytes > 0
      ? serverBudget.clipBytes
      : hints.estimatedClipBytes;

  const effectiveIsMultiRef =
    options.isEditMode === false
      ? false
      : (serverBudget?.isMultiRef ?? hints.isMultiRef);

  const hardwareCeiling = computeComfyVramResolutionBudget({
    vramTotalBytes,
    vramReservedBytes,
    ramTotalBytes,
    unetBytes,
    clipBytes,
    usesCfg: serverBudget?.usesCfg ?? hints.usesCfg,
    isMultiRef: effectiveIsMultiRef,
    isLayered: serverBudget?.isLayered ?? hints.isLayered,
    usesTiledVae: serverBudget?.usesTiledVae ?? hints.usesTiledVae,
  });

  const modelMaxMp =
    base?.megapixels && base.megapixels > 0 ? base.megapixels : undefined;
  const modelMinMp =
    base?.minMegapixels && base.minMegapixels > 0
      ? base.minMegapixels
      : undefined;
  const modelMaxSide =
    base?.maxSide && base.maxSide > 0 ? base.maxSide : undefined;

  const effectiveMaxMp =
    modelMaxMp !== undefined
      ? Math.min(modelMaxMp, hardwareCeiling.safeMegapixels)
      : hardwareCeiling.safeMegapixels;

  const effectiveMaxSide =
    modelMaxSide !== undefined
      ? Math.min(modelMaxSide, hardwareCeiling.maxSide)
      : hardwareCeiling.maxSide;

  const rawTier = options.selectedTier?.trim();
  const explicitTierMp =
    rawTier && rawTier !== "auto" && rawTier in COMFY_RESOLUTION_TIER_MP
      ? COMFY_RESOLUTION_TIER_MP[
          rawTier as Exclude<ComfyResolutionTier, "auto">
        ]
      : undefined;

  if (explicitTierMp !== undefined) {
    const clampedTargetMp = Math.min(explicitTierMp, effectiveMaxMp);
    return {
      ...(base ?? { multipleOf: 16 }),
      megapixels: effectiveMaxMp,
      maxSide: effectiveMaxSide,
      targetMegapixels: clampedTargetMp,
    };
  }

  const effectiveMinMp =
    modelMinMp !== undefined ? Math.min(modelMinMp, effectiveMaxMp) : undefined;

  return {
    ...(base ?? { multipleOf: 16 }),
    megapixels: effectiveMaxMp,
    maxSide: effectiveMaxSide,
    ...(effectiveMinMp !== undefined ? { minMegapixels: effectiveMinMp } : {}),
  };
}
