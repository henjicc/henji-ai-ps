import type {
  ComfyApiPrompt,
  ComfySizeInputBinding,
  ComfySystemTelemetry,
  ComfyVramResolutionBudget,
  HenjiWorkflowPackage,
} from "../../core/types/comfyui";

const GIB = 1024 ** 3;
const DEFAULT_UNET_GIB = 8.0;
const BASE_GIB_PER_MP = 2.6;
const MIN_SAFE_MP = 0.75;
const UNKNOWN_VRAM_FALLBACK_MP = 2.5;
const UNKNOWN_VRAM_FALLBACK_MAX_SIDE = 2560;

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
  estimatedUnetBytes: number;
}

function estimateWeightBytesFromQuantTag(filename: string): number {
  const lower = filename.toLowerCase();
  if (/(?:^|[_.-])(w4a8|int4|nf4|q4|iq4|q3|fp4)(?:[_.-]|$)/.test(lower)) {
    return Math.round(6.5 * GIB);
  }
  if (/(?:^|[_.-])(int8|fp8|q8|scaled)(?:[_.-]|$)/.test(lower)) {
    return Math.round(8.0 * GIB);
  }
  if (/(?:^|[_.-])(bf16|fp16|f16)(?:[_.-]|$)/.test(lower)) {
    return Math.round(13.0 * GIB);
  }
  if (/(?:^|[_.-])(fp32|f32)(?:[_.-]|$)/.test(lower)) {
    return Math.round(18.0 * GIB);
  }
  return Math.round(DEFAULT_UNET_GIB * GIB);
}

/**
 * Inspects a ComfyUI API prompt purely by node structure & quantization tags
 * (never hardcoding model names) to derive activation multipliers and fallback
 * UNet weight footprint when server-side disk sizes are unavailable.
 */
export function inspectComfyPromptVramHints(
  prompt: ComfyApiPrompt | undefined,
  options: { isEditMode?: boolean } = {},
): ComfyPromptVramHints {
  let usesCfg = false;
  let hasMultiRefNode = false;
  let isLayered = false;
  let estimatedUnetBytes = 0;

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
      for (const [field, value] of Object.entries(inputs)) {
        if (typeof value !== "string" || !value.trim()) continue;
        if (
          field === "unet_name" ||
          field === "ckpt_name" ||
          (UNET_LOADER_CLASSES.has(ct) && field === "model_name")
        ) {
          estimatedUnetBytes = Math.max(
            estimatedUnetBytes,
            estimateWeightBytesFromQuantTag(value),
          );
        }
      }
    }
  }

  return {
    usesCfg,
    isMultiRef: hasMultiRefNode && options.isEditMode !== false,
    isLayered,
    estimatedUnetBytes,
  };
}

/**
 * Physics-grounded VRAM resolution budget matching `ComfyUI-Henjicc/image/vram_budget.py`.
 * Prevents OOM / PCIe thrashing freezes on oversized canvases while unlocking full
 * 2K+ headroom on high-VRAM GPUs with lightweight models.
 */
export function computeComfyVramResolutionBudget(input: {
  vramTotalBytes?: number;
  vramReservedBytes?: number;
  unetBytes?: number;
  clipBytes?: number;
  usesCfg?: boolean;
  isMultiRef?: boolean;
  isLayered?: boolean;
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
      unetBytes,
      clipBytes,
      usesCfg: Boolean(input.usesCfg),
      isMultiRef: Boolean(input.isMultiRef),
      isLayered: Boolean(input.isLayered),
      safeMegapixels: Math.round(Math.max(MIN_SAFE_MP, baseMp) * 100) / 100,
      maxSide: UNKNOWN_VRAM_FALLBACK_MAX_SIDE,
    };
  }

  const vramTotalGiB = vramTotalBytes / GIB;
  const vramReservedGiB = vramReservedBytes / GIB;

  const osReserveGiB = Math.min(3.0, Math.max(1.0, vramTotalGiB * 0.12));
  const effectiveReserveGiB = Math.max(osReserveGiB, vramReservedGiB);
  const usableGiB = Math.max(2.0, vramTotalGiB - effectiveReserveGiB);

  const unetGiB = unetBytes > 0 ? unetBytes / GIB : DEFAULT_UNET_GIB;
  let headroomGiB = Math.max(usableGiB * 0.22, usableGiB - unetGiB * 1.05);

  if (clipBytes > 0 && clipBytes / GIB > usableGiB * 0.85) {
    headroomGiB *= 0.9;
  }

  let giBPerMp = BASE_GIB_PER_MP;
  if (input.usesCfg) giBPerMp *= 1.32;
  if (input.isMultiRef) giBPerMp *= 1.28;
  if (input.isLayered) giBPerMp *= 2.5;

  const rawMp = headroomGiB / giBPerMp;

  let archMaxMp = vramTotalGiB >= 32 ? 6.0 : vramTotalGiB >= 20 ? 4.2 : 3.2;
  if (hardCap !== undefined) {
    archMaxMp = Math.min(archMaxMp, hardCap);
  }

  const safeMegapixels =
    Math.round(Math.max(MIN_SAFE_MP, Math.min(archMaxMp, rawMp)) * 100) / 100;
  const maxSide = Math.min(
    4096,
    Math.max(
      1024,
      Math.round((Math.sqrt(safeMegapixels * 1_000_000) * 1.65) / 64) * 64,
    ),
  );

  return {
    vramTotalBytes: Math.round(vramTotalBytes),
    vramReservedBytes: Math.round(vramReservedBytes),
    unetBytes: Math.round(unetBytes),
    clipBytes: Math.round(clipBytes),
    usesCfg: Boolean(input.usesCfg),
    isMultiRef: Boolean(input.isMultiRef),
    isLayered: Boolean(input.isLayered),
    safeMegapixels,
    maxSide,
  };
}

export interface ResolveComfySizeConstraintOptions {
  telemetry?: ComfySystemTelemetry | null;
  preflightBudget?: ComfyVramResolutionBudget | null;
  isEditMode?: boolean;
}

/**
 * Resolves the effective ComfyUI input size constraint by combining any
 * workflow-declared ceiling with a live GPU VRAM + model-footprint budget.
 * Upscale workflows are never downscaled here.
 */
export function resolveEffectiveComfySizeConstraint(
  pkg: Pick<HenjiWorkflowPackage, "category" | "binding"> & {
    prompt?: ComfyApiPrompt;
  },
  options: ResolveComfySizeConstraintOptions = {},
): ComfySizeInputBinding | undefined {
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
  const unetBytes =
    serverBudget?.unetBytes && serverBudget.unetBytes > 0
      ? serverBudget.unetBytes
      : hints.estimatedUnetBytes;
  const clipBytes = serverBudget?.clipBytes;

  const effectiveIsMultiRef =
    options.isEditMode === false
      ? false
      : (serverBudget?.isMultiRef ?? hints.isMultiRef);

  const dynamicBudget = computeComfyVramResolutionBudget({
    vramTotalBytes,
    vramReservedBytes,
    unetBytes,
    clipBytes,
    usesCfg: serverBudget?.usesCfg ?? hints.usesCfg,
    isMultiRef: effectiveIsMultiRef,
    isLayered: serverBudget?.isLayered ?? hints.isLayered,
    hardMaxMegapixels:
      base?.megapixels && base.megapixels > 0 ? base.megapixels : undefined,
  });

  const effectiveMegapixels =
    base?.megapixels && base.megapixels > 0
      ? Math.min(base.megapixels, dynamicBudget.safeMegapixels)
      : dynamicBudget.safeMegapixels;

  const effectiveMaxSide =
    base?.maxSide && base.maxSide > 0
      ? Math.min(base.maxSide, dynamicBudget.maxSide)
      : dynamicBudget.maxSide;

  return {
    ...(base ?? { multipleOf: 16 }),
    megapixels: effectiveMegapixels,
    maxSide: effectiveMaxSide,
  };
}
