import {
  HENJI_BRIDGE_SCHEMA_VERSION,
  type ComfyApiPrompt,
  type ComfyBlendMode,
  type ComfyCropStitchConfig,
  type ComfyImageInputBinding,
  type ComfyLayerInputBinding,
  type ComfyLoraStackItem,
  type ComfyMaskInputBinding,
  type ComfyModelRef,
  type ComfyOutputBinding,
  type ComfyOutputRole,
  type ComfyParamBinding,
  type ComfyParamControlType,
  type ComfyPostProcessMode,
  type ComfyPromptInputBinding,
  type ComfyPromptNode,
  type ComfySeedInputBinding,
  type ComfySizeInputBinding,
  type ComfyWorkflowBinding,
  type ComfyWorkflowCategory,
  type ComfyWorkflowRequirements,
  type HenjiWorkflowPackage,
} from "../../core/types/comfyui";
import { canonicalWorkflowHash } from "./hash";

export interface GraphAnalyzerShowNodeOverride {
  nodeId: string;
  field?: string;
  label?: string;
  placement?: "primary" | "advanced";
  order?: number;
  min?: number;
  max?: number;
  step?: number;
}

export interface GraphAnalyzerHideNodeOverride {
  nodeId: string;
  field?: string;
}

export interface GraphAnalyzerOutputRoleOverride {
  role: ComfyOutputRole;
  layerName?: string;
  blendMode?: ComfyBlendMode;
  opacity?: number;
  postProcess?: ComfyPostProcessMode;
}

export interface GraphAnalyzerLayerInputOverride {
  nodeId: string;
  field?: string;
  label?: string;
  required?: boolean;
  id?: string;
}

export interface GraphAnalyzerOverrides {
  name?: string;
  category?: ComfyWorkflowCategory;
  supportedModes?: ComfyWorkflowCategory[];
  showNodes?: Array<string | GraphAnalyzerShowNodeOverride>;
  hideNodes?: Array<string | GraphAnalyzerHideNodeOverride>;
  outputRoles?: Record<string, GraphAnalyzerOutputRoleOverride>;
  layerInputs?:
    | GraphAnalyzerLayerInputOverride[]
    | Record<
        string,
        boolean | string | Omit<GraphAnalyzerLayerInputOverride, "nodeId">
      >;
  cropStitch?: ComfyCropStitchConfig;
  size?: Partial<ComfySizeInputBinding>;
}

export interface AnalyzeComfyPromptOptions {
  name?: string;
  id?: string;
  revision?: number;
  updatedAt?: string;
  uiWorkflow?: Record<string, unknown> | null;
  overrides?: GraphAnalyzerOverrides;
  objectInfo?: Record<string, unknown>;
}

export interface ObjectInfoFieldSpec {
  options?: string[];
  min?: number;
  max?: number;
  step?: number;
  kind?: "combo" | "int" | "float" | "boolean" | "string";
}

interface IncomingEdge {
  inputField: string;
  sourceNodeId: string;
  sourceSlot: number;
}

interface OutgoingEdge {
  sourceSlot: number;
  targetNodeId: string;
  targetField: string;
}

interface GraphIndex {
  prompt: ComfyApiPrompt;
  sortedNodeIds: string[];
  incoming: Map<string, IncomingEdge[]>;
  outgoing: Map<string, OutgoingEdge[]>;
}

const VALID_CATEGORIES = new Set<ComfyWorkflowCategory>([
  "edit",
  "generate",
  "erase",
  "upscale",
  "outpaint",
  "layer_decomposition",
  "tool",
]);

const VALID_OUTPUT_ROLES = new Set<ComfyOutputRole>([
  "edit_result",
  "generated_layer",
  "rgba_cutout",
  "ps_mask",
  "ps_selection",
  "layer_stack",
  "svg_vector",
]);

const VALID_BLEND_MODES = new Set<ComfyBlendMode>([
  "normal",
  "multiply",
  "screen",
  "overlay",
  "softLight",
  "hardLight",
  "colorDodge",
  "linearDodge",
  "colorBurn",
  "linearBurn",
  "darken",
  "lighten",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
]);

const VALID_POST_PROCESS_MODES = new Set<ComfyPostProcessMode>([
  "auto",
  "align_and_blend",
  "pixel_exact",
  "raw",
]);

const MODEL_LOADER_FIELDS = new Set<string>([
  "ckpt_name",
  "unet_name",
  "clip_name",
  "clip_name1",
  "clip_name2",
  "clip_name3",
  "vae_name",
  "lora_name",
  "control_net_name",
  "model_name",
  "style_model_name",
  "clip_vision_name",
  "upscale_model_name",
  "ipadapter_file",
  "bbox_detector",
  "segm_detector",
]);

const SUPER_OUTPUT_NAMES = [
  "media",
  "prompt",
  "has_images",
  "first_last",
  "preset",
  "primary_image",
  "primary_mask",
  "has_mask",
] as const;

const SUPER_OUTPUT_ALIASES: Record<string, string> = {
  "Preset size": "preset",
  "Primary image": "primary_image",
  "Primary mask": "primary_mask",
  "Has mask": "has_mask",
};

const SAMPLER_OR_GUIDER_CLASSES = new Set<string>([
  "KSampler",
  "KSamplerAdvanced",
  "SamplerCustom",
  "SamplerCustomAdvanced",
  "CFGGuider",
  "BasicGuider",
  "DualCFGGuider",
  "FluxGuidance",
  "TextEncodeQwenImageEdit",
  "TextEncodeQwenImageEditPlus",
  "TextEncodeQwenImage21",
  "TextEncodeFibo2",
  "TextEncodeMOSSImageEdit",
  "TextEncodeMingImageEdit",
  "MiniMaxH3ImageConditioning",
  "SenseNovaConditioning",
]);

const DIRECT_PROMPT_ENCODER_CLASSES = new Set<string>([
  "TextEncodeQwenImageEdit",
  "TextEncodeQwenImageEditPlus",
  "TextEncodeQwenImage21",
  "TextEncodeFibo2",
  "TextEncodeMingImageEdit",
  "MiniMaxH3ImageConditioning",
]);

const EMPTY_LATENT_CLASSES = new Set<string>([
  "EmptyLatentImage",
  "EmptySD3LatentImage",
  "EmptyFlux2LatentImage",
  "EmptyHiDreamO1LatentImage",
  "EmptyQwenImageLayeredLatentImage",
  "MiniMaxH3ImageConditioning",
  "EmptyHunyuanLatentVideo",
  "EmptyMochiLatentVideo",
  "EmptyLTXVLatentVideo",
  "EmptyCosmosLatentVideo",
  "EmptyChromaLatentImage",
  "SD3EmptyLatentImage",
]);

const SEED_NODE_FIELDS: Record<string, string[]> = {
  KSampler: ["seed"],
  KSamplerAdvanced: ["noise_seed"],
  SamplerCustom: ["noise_seed"],
  RandomNoise: ["noise_seed"],
  Ideogram46MagicPrompt: ["seed"],
  FaceDetailer: ["seed"],
  DetailerForEach: ["seed"],
  UltimateSDUpscale: ["seed"],
  UltimateSDUpscaleNoUpscale: ["seed"],
};

const DENOISE_NODE_CLASSES = new Set<string>([
  "KSampler",
  "KSamplerAdvanced",
  "BasicScheduler",
  "UltimateSDUpscale",
  "UltimateSDUpscaleNoUpscale",
  "FaceDetailer",
  "DetailerForEach",
]);

const LORA_NODE_CLASSES = new Set<string>([
  "LoraLoader",
  "LoraLoaderModelOnly",
]);

export const COMFY_LORA_STACK_CLASSES = new Set<string>([
  "LoadLoraModel",
  "LoadLoraTextEncoder",
]);

export const RGTHREE_LORA_CLASS = "Power Lora Loader (rgthree)";
export const COMFY_LORA_FIELD_RE = /^loras\.(\d+)\.(lora_name|strength|enabled)$/;
export const RGTHREE_LORA_FIELD_RE = /^lora_(\d+)$/;

const INTERNAL_SKIP_PARAM_FIELDS = new Set<string>([
  "filename_prefix",
  "media",
  "upload",
  "control_after_generate",
  "output_mode",
  "layer_name",
  "layer_names",
  "layer_order",
  "svg_text",
  "role_name",
  "save_to_disk",
  "vram_auto",
  "min_megapixels",
]);

const LAYER_INPUT_CANDIDATE_CLASSES = new Set<string>([
  "LoadImage",
  "LoadImageOutput",
  "LoadImageMask",
]);

const SVG_SAVE_OUTPUT_CLASSES = new Set<string>(["SaveSVGNode", "SaveSVG"]);
const SVG_PREVIEW_OUTPUT_CLASSES = new Set<string>(["PreviewSVG"]);
const SVG_OUTPUT_CLASSES = new Set<string>([
  ...SVG_SAVE_OUTPUT_CLASSES,
  ...SVG_PREVIEW_OUTPUT_CLASSES,
]);

const SAVE_OUTPUT_CLASSES = new Set<string>([
  "SaveImage",
  "SaveImageAdvanced",
  "SaveImageWebsocket",
  "ImageSave",
  ...SVG_SAVE_OUTPUT_CLASSES,
]);

const PREVIEW_OUTPUT_CLASSES = new Set<string>([
  "PreviewImage",
  "MaskPreview",
  ...SVG_PREVIEW_OUTPUT_CLASSES,
]);

const VIDEO_OUTPUT_CLASSES = new Set<string>([
  "SaveVideo",
  "PreviewVideo",
  "SaveWEBM",
  "VHS_VideoCombine",
  "SaveAnimatedPNG",
  "SaveAnimatedWEBP",
  "ADE_AnimateDiffCombine",
  "HenjiccH3VideoOutput",
  "CreateVideo",
]);

const AUDIO_OUTPUT_CLASSES = new Set<string>([
  "SaveAudio",
  "SaveAudioMP3",
  "SaveAudioOpus",
  "SaveAudioFLAC",
  "PreviewAudio",
  "VHS_AudioCombine",
  "HenjiccAudioMix",
]);

const MODEL3D_OUTPUT_CLASSES = new Set<string>([
  "SaveGLB",
  "Save3D",
  "Preview3D",
  "PreviewUI3D",
  "PreviewUI3DAdvanced",
  "SaveMesh",
  "SaveVoxel",
  "SaveSplat",
]);

const VIDEO_OUTPUT_PATTERN =
  /(?:^|_)(?:(?:Save|Preview|Export|Write)(?:Video|Webm|Mp4|Gif|Animated|Movie)|VideoCombine|VideoOutput)(?:$|_)/i;
const AUDIO_OUTPUT_PATTERN =
  /(?:^|_)(?:(?:Save|Preview|Export|Write)(?:Audio|Sound|Music|Wav|Mp3|Flac|Opus)|AudioOutput)(?:$|_)/i;
const MODEL3D_OUTPUT_PATTERN =
  /(?:^|_)(?:(?:Save|Preview|Export|Write)(?:GLB|3D|Mesh|OBJ|PLY|Voxel|Splat)|PreviewUI3D)(?:$|_)/i;

const ALL_VANILLA_OUTPUT_CLASSES = new Set<string>([
  ...SAVE_OUTPUT_CLASSES,
  ...PREVIEW_OUTPUT_CLASSES,
]);

const MULTIPLE_OF_32_CLASSES = new Set<string>([
  "Ideogram4Scheduler",
  "Ideogram46MagicPrompt",
  "Ideogram46Snapback",
  "MiniMaxH3ImageConditioning",
  "EmptyHiDreamO1LatentImage",
  "SenseNovaConditioning",
  "HiDreamO1ReferenceImages",
  "ReferenceMultiLatent",
  "TextEncodeFibo2",
  "TextEncodeMOSSImageEdit",
  "MOSSImageControl",
  "TextEncodeMingImageEdit",
  "TextEncodeQwenImage21",
]);

const MULTIPLE_OF_32_MODEL_PATTERN =
  /(?:ideogram[-_ ]?4|minimax[-_ ]?h3|h3[-_ ]?image|sensenova|hidream[-_ ]?o1|moss[-_ ]?image|ming[-_ ]?image|fibo[-_ ]?2|qwen[-_ ]?image[-_ ]?2\.?1|flux[-_ ]?3)/i;

const MULTIPLE_OF_16_CLASSES = new Set<string>([
  "EmptySD3LatentImage",
  "EmptyFlux2LatentImage",
  "FluxGuidance",
  "ModelSamplingFlux",
  "ModelSamplingSD3",
  "ModelSamplingAuraFlow",
  "TextEncodeQwenImageEdit",
  "TextEncodeQwenImageEditPlus",
  "CLIPTextEncodeFlux",
  "CLIPTextEncodeSD3",
  "EmptyChromaLatentImage",
]);

const MULTIPLE_OF_16_MODEL_PATTERN =
  /(?:flux|sd3|qwen|aura|lumina|chroma|hidream|z[-_]?image|wan)/i;

const PRIMITIVE_CLASSES = new Set<string>([
  "PrimitiveString",
  "PrimitiveStringMultiline",
  "PrimitiveInt",
  "PrimitiveFloat",
  "PrimitiveBoolean",
  "PrimitiveNode",
  "INTConstant",
  "FloatConstant",
  "BooleanConstant",
  "StringLiteral",
]);

const MASK_SINK_CLASSES = new Set<string>([
  "SetLatentNoiseMask",
  "GrowMask",
  "FeatherMask",
  "InvertMask",
  "MaskComposite",
  "MaskPreview",
  "DifferentialDiffusion",
  "CropMask",
  "ThresholdMask",
]);

const INPAINT_CLASSES = new Set<string>([
  "VAEEncodeForInpaint",
  "InpaintModelConditioning",
  "SetLatentNoiseMask",
]);

const UPSCALE_CLASSES = new Set<string>([
  "ImageUpscaleWithModel",
  "UpscaleModelLoader",
  "UltimateSDUpscale",
  "UltimateSDUpscaleNoUpscale",
]);

const CUTOUT_OR_MATTING_PATTERN =
  /(?:rmbg|rembg|birefnet|inspyrenet|removebackground|imageremovebackground|joinimagewithalpha|segmentanything|\bsam\b|sam2|matting|cutout)/i;

const REF_IMAGE_CONSUMER_PATTERN =
  /(?:^ipadapter|^stylemodelapply|^controlnetapply|^clipvisionencode|redux)/i;

// Quantity/batch-count fields are converged onto the unified bottom 1-6 draw slider.
const EXCLUDED_BATCH_COUNT_FIELD_PATTERN =
  /^(batch_size|batch_count|num_images|image_count)$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Detects ComfyUI UI-format workflow JSON (saved via "Save" instead of "Save (API Format)").
 */
export function isUiWorkflowJson(data: unknown): boolean {
  if (!isPlainObject(data)) return false;
  return Array.isArray(data.nodes) && Array.isArray(data.links);
}

export function isComfyApiPrompt(data: unknown): data is ComfyApiPrompt {
  if (!isPlainObject(data) || isUiWorkflowJson(data)) return false;
  const entries = Object.entries(data);
  if (entries.length === 0) return false;
  return entries.every(
    ([, node]) =>
      isPlainObject(node) &&
      typeof node.class_type === "string" &&
      node.class_type.trim().length > 0 &&
      isPlainObject(node.inputs),
  );
}

function compareNodeIds(a: string, b: string): number {
  const numA = Number(a);
  const numB = Number(b);
  const aIsNum = Number.isFinite(numA) && String(numA) === a;
  const bIsNum = Number.isFinite(numB) && String(numB) === b;
  if (aIsNum && bIsNum) return numA - numB;
  if (aIsNum) return -1;
  if (bIsNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseLink(value: unknown): { sourceNodeId: string; slot: number } | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [rawNodeId, rawSlot] = value;
  if (
    (typeof rawNodeId !== "string" && typeof rawNodeId !== "number") ||
    typeof rawSlot !== "number" ||
    !Number.isInteger(rawSlot) ||
    rawSlot < 0
  ) {
    return null;
  }
  return { sourceNodeId: String(rawNodeId), slot: rawSlot };
}

function buildGraphIndex(prompt: ComfyApiPrompt): GraphIndex {
  const sortedNodeIds = Object.keys(prompt).sort(compareNodeIds);
  const incoming = new Map<string, IncomingEdge[]>();
  const outgoing = new Map<string, OutgoingEdge[]>();

  for (const nodeId of sortedNodeIds) {
    incoming.set(nodeId, []);
    outgoing.set(nodeId, []);
  }

  for (const targetNodeId of sortedNodeIds) {
    const node = prompt[targetNodeId];
    const inputEntries = Object.entries(node.inputs).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const [inputField, value] of inputEntries) {
      const link = parseLink(value);
      if (!link || !prompt[link.sourceNodeId]) continue;
      incoming.get(targetNodeId)!.push({
        inputField,
        sourceNodeId: link.sourceNodeId,
        sourceSlot: link.slot,
      });
      outgoing.get(link.sourceNodeId)!.push({
        sourceSlot: link.slot,
        targetNodeId,
        targetField: inputField,
      });
    }
  }

  return { prompt, sortedNodeIds, incoming, outgoing };
}

/**
 * Parses a ComfyUI `/object_info` input spec (supports both legacy `[string[], cfg]`
 * and ComfyUI V3 `["COMBO", { options: string[] }]` formats).
 */
export function extractObjectInfoFieldSpec(
  objectInfo: Record<string, unknown> | undefined,
  classType: string,
  inputName: string,
): ObjectInfoFieldSpec | null {
  if (!objectInfo) return null;
  const nodeDef = objectInfo[classType];
  if (!isPlainObject(nodeDef) || !isPlainObject(nodeDef.input)) return null;
  const required = isPlainObject(nodeDef.input.required)
    ? nodeDef.input.required
    : undefined;
  const optional = isPlainObject(nodeDef.input.optional)
    ? nodeDef.input.optional
    : undefined;
  const spec = required?.[inputName] ?? optional?.[inputName];
  if (!Array.isArray(spec) || spec.length === 0) return null;

  const first = spec[0];
  const cfg = isPlainObject(spec[1]) ? spec[1] : undefined;

  if (Array.isArray(first)) {
    const options = first
      .filter((item): item is string | number => typeof item === "string" || typeof item === "number")
      .map((item) => String(item));
    return { kind: "combo", options };
  }

  if (first === "COMBO") {
    const rawOptions = Array.isArray(cfg?.options) ? cfg.options : [];
    const options = rawOptions
      .filter((item): item is string | number => typeof item === "string" || typeof item === "number")
      .map((item) => String(item));
    return { kind: "combo", options };
  }

  const min = typeof cfg?.min === "number" && Number.isFinite(cfg.min) ? cfg.min : undefined;
  const max = typeof cfg?.max === "number" && Number.isFinite(cfg.max) ? cfg.max : undefined;
  const step = typeof cfg?.step === "number" && Number.isFinite(cfg.step) ? cfg.step : undefined;

  if (first === "INT") return { kind: "int", min, max, step };
  if (first === "FLOAT") return { kind: "float", min, max, step };
  if (first === "BOOLEAN") return { kind: "boolean" };
  if (first === "STRING") return { kind: "string" };
  return null;
}

function fieldKey(nodeId: string, field: string): string {
  return `${nodeId}:${field}`;
}

function slugify(value: string, fallback: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_\u4e00-\u9fff]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

function isStringPassThroughNode(classType: string): boolean {
  return (
    /^PrimitiveString/i.test(classType) ||
    /^StringConcat/i.test(classType) ||
    /^StringReplace/i.test(classType) ||
    /^StringFunction/i.test(classType) ||
    classType === "PrimitiveNode" ||
    classType === "StringLiteral" ||
    classType === "Text Multiline" ||
    classType === "Ideogram46MagicPrompt" ||
    classType === "Flux3LayoutPrompt" ||
    classType === "MOSSImageLayoutPrompt" ||
    classType === "BuildJsonPromptIdeogram" ||
    classType === "ComfySwitchNode" ||
    /^ShowText/i.test(classType)
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function readPsOptionControlKind(node: ComfyPromptNode | undefined): string {
  if (!node || node.class_type !== "HenjiccPSOption") return "";
  const raw = node.inputs?.control;
  if (typeof raw === "string") return raw;
  if (isPlainObject(raw) && typeof raw.control === "string") return raw.control;
  return "";
}

function readPsOptionControlField(
  node: ComfyPromptNode,
  subField: string,
): unknown {
  const flatKey = `control.${subField}`;
  if (flatKey in node.inputs) return node.inputs[flatKey];
  if (isPlainObject(node.inputs.control) && subField in node.inputs.control) {
    return node.inputs.control[subField];
  }
  return undefined;
}

function traceUpstreamStringLiteral(
  graph: GraphIndex,
  startNodeId: string,
  visited = new Set<string>(),
): { nodeId: string; field: string } | null {
  if (visited.has(startNodeId)) return null;
  visited.add(startNodeId);
  const node = graph.prompt[startNodeId];
  if (!node) return null;

  if (node.class_type === "HenjiccPSOption") {
    if (readPsOptionControlKind(node) === "text") {
      const val = readPsOptionControlField(node, "value");
      if (typeof val === "string") {
        return { nodeId: startNodeId, field: "control.value" };
      }
    }
    return null;
  }

  const candidateFields =
    node.class_type === "ComfySwitchNode"
      ? ["on_true", "on_false"]
      : [
          "prompt",
          "text",
          "value",
          "string",
          "string_a",
          "text_a",
          "t5xxl",
          "clip_l",
          "text_g",
          "text_l",
        ];

  for (const field of candidateFields) {
    if (!(field in node.inputs)) continue;
    const val = node.inputs[field];
    if (typeof val === "string") {
      return { nodeId: startNodeId, field };
    }
    const link = parseLink(val);
    if (link && graph.prompt[link.sourceNodeId]) {
      const upstream = graph.prompt[link.sourceNodeId];
      if (
        isStringPassThroughNode(upstream.class_type) ||
        (upstream.class_type === "HenjiccPSOption" &&
          readPsOptionControlKind(upstream) === "text")
      ) {
        const found = traceUpstreamStringLiteral(
          graph,
          link.sourceNodeId,
          visited,
        );
        if (found) return found;
      }
    }
  }

  return null;
}

function traceUpstreamNumericLiteral(
  graph: GraphIndex,
  nodeId: string,
  field: string,
  visited = new Set<string>(),
): { nodeId: string; field: string } | null {
  const node = graph.prompt[nodeId];
  if (!node || !(field in node.inputs)) return null;
  const val = node.inputs[field];
  if (typeof val === "number" && Number.isFinite(val)) {
    return { nodeId, field };
  }
  const link = parseLink(val);
  if (!link || visited.has(link.sourceNodeId)) return null;
  visited.add(link.sourceNodeId);
  const upstream = graph.prompt[link.sourceNodeId];
  if (!upstream) return null;

  if (upstream.class_type === "HenjiccPSOption") {
    const optVal = readPsOptionControlField(upstream, "value");
    if (typeof optVal === "number" && Number.isFinite(optVal)) {
      return { nodeId: link.sourceNodeId, field: "control.value" };
    }
    return null;
  }

  const candidates = isSwitchClass(upstream.class_type)
    ? ["on_false", "on_true"]
    : ["value", "seed", "noise_seed", "int", "number", "width", "height"];
  for (const candidate of candidates) {
    if (!(candidate in upstream.inputs)) continue;
    const found = traceUpstreamNumericLiteral(
      graph,
      link.sourceNodeId,
      candidate,
      visited,
    );
    if (found) return found;
  }
  return null;
}

function isTextEncoderClass(classType: string): boolean {
  return (
    DIRECT_PROMPT_ENCODER_CLASSES.has(classType) ||
    /TextEncode/i.test(classType) ||
    classType === "CLIPTextEncode" ||
    classType === "MiniMaxH3ImageConditioning"
  );
}

function isConditioningPassThrough(classType: string): boolean {
  return (
    /^Conditioning/i.test(classType) ||
    classType === "FluxGuidance" ||
    classType === "InpaintModelConditioning" ||
    /^ControlNetApply/i.test(classType) ||
    classType === "ReferenceLatent" ||
    classType === "ReferenceMultiLatent" ||
    classType === "HiDreamO1ReferenceImages" ||
    classType === "MOSSImageControl" ||
    classType === "SenseNovaConditioning" ||
    classType === "FluxKontextMultiReferenceLatentMethod" ||
    classType === "StyleModelApply" ||
    classType === "DifferentialDiffusion"
  );
}

function traceConditioningToPrompt(
  graph: GraphIndex,
  startNodeId: string,
  branch: "positive" | "negative",
  visited = new Set<string>(),
): { nodeId: string; field: string } | null {
  if (visited.has(startNodeId)) return null;
  visited.add(startNodeId);
  const node = graph.prompt[startNodeId];
  if (!node) return null;

  if (isTextEncoderClass(node.class_type)) {
    return traceUpstreamStringLiteral(graph, startNodeId);
  }

  if (isStringPassThroughNode(node.class_type)) {
    return traceUpstreamStringLiteral(graph, startNodeId);
  }

  if (!isConditioningPassThrough(node.class_type)) {
    return null;
  }

  // Respect positive/negative branch separation on dual-conditioning nodes.
  const fieldsToFollow: string[] = [];
  if (branch in node.inputs) {
    fieldsToFollow.push(branch);
  } else {
    for (const candidate of [
      "conditioning",
      "conditioning_1",
      "conditioning_2",
      "conditioning_to",
      "conditioning_from",
      "cond",
    ]) {
      if (candidate in node.inputs) fieldsToFollow.push(candidate);
    }
  }

  for (const field of fieldsToFollow) {
    const link = parseLink(node.inputs[field]);
    if (!link) continue;
    const found = traceConditioningToPrompt(
      graph,
      link.sourceNodeId,
      branch,
      visited,
    );
    if (found) return found;
  }

  return null;
}

function inferPrompts(
  graph: GraphIndex,
  existingPrompt: ComfyPromptInputBinding | undefined,
  existingNegative: { nodeId: string; field: string } | undefined,
): {
  prompt?: ComfyPromptInputBinding;
  negativePrompt?: { nodeId: string; field: string };
} {
  let promptBinding = existingPrompt;
  let negativeBinding = existingNegative;

  if (promptBinding && negativeBinding) {
    return { prompt: promptBinding, negativePrompt: negativeBinding };
  }

  // 1. Direct Qwen/prompt-bearing encoders first
  for (const nodeId of graph.sortedNodeIds) {
    const node = graph.prompt[nodeId];
    if (!DIRECT_PROMPT_ENCODER_CLASSES.has(node.class_type)) continue;
    if (!promptBinding) {
      const target = traceUpstreamStringLiteral(graph, nodeId);
      if (target) {
        promptBinding = {
          nodeId: target.nodeId,
          field: target.field,
          kind: "text",
        };
      }
    }
    if (!negativeBinding && "negative_prompt" in node.inputs) {
      const rawNeg = node.inputs.negative_prompt;
      if (typeof rawNeg === "string") {
        negativeBinding = { nodeId, field: "negative_prompt" };
      } else {
        const negLink = parseLink(rawNeg);
        if (
          negLink &&
          graph.prompt[negLink.sourceNodeId] &&
          isStringPassThroughNode(graph.prompt[negLink.sourceNodeId].class_type)
        ) {
          const negTarget = traceUpstreamStringLiteral(
            graph,
            negLink.sourceNodeId,
          );
          if (
            negTarget &&
            (!promptBinding ||
              fieldKey(negTarget.nodeId, negTarget.field) !==
                fieldKey(promptBinding.nodeId, promptBinding.field))
          ) {
            negativeBinding = negTarget;
          }
        }
      }
    }
  }

  // 2. Trace backwards from samplers and guiders
  const entryNodes = graph.sortedNodeIds.filter((id) =>
    SAMPLER_OR_GUIDER_CLASSES.has(graph.prompt[id].class_type),
  );

  for (const nodeId of entryNodes) {
    const node = graph.prompt[nodeId];
    const followEdges: Array<{ field: string; branch: "positive" | "negative" }> =
      [];

    if (node.class_type === "SamplerCustomAdvanced") {
      const guiderLink = parseLink(node.inputs.guider);
      if (guiderLink && graph.prompt[guiderLink.sourceNodeId]) {
        const guider = graph.prompt[guiderLink.sourceNodeId];
        if (!promptBinding) {
          const posLink =
            parseLink(guider.inputs.positive) ??
            parseLink(guider.inputs.conditioning);
          if (posLink) {
            const target = traceConditioningToPrompt(
              graph,
              posLink.sourceNodeId,
              "positive",
            );
            if (target) {
              promptBinding = { ...target, kind: "text" };
            }
          }
        }
        if (!negativeBinding) {
          const negLink = parseLink(guider.inputs.negative);
          if (negLink) {
            const target = traceConditioningToPrompt(
              graph,
              negLink.sourceNodeId,
              "negative",
            );
            if (
              target &&
              (!promptBinding ||
                fieldKey(target.nodeId, target.field) !==
                  fieldKey(promptBinding.nodeId, promptBinding.field))
            ) {
              negativeBinding = target;
            }
          }
        }
      }
      continue;
    }

    if ("positive" in node.inputs) {
      followEdges.push({ field: "positive", branch: "positive" });
    } else if (
      (node.class_type === "BasicGuider" || node.class_type === "FluxGuidance") &&
      "conditioning" in node.inputs
    ) {
      followEdges.push({ field: "conditioning", branch: "positive" });
    }
    if ("negative" in node.inputs) {
      followEdges.push({ field: "negative", branch: "negative" });
    }

    for (const edge of followEdges) {
      const link = parseLink(node.inputs[edge.field]);
      if (!link) continue;
      if (edge.branch === "positive" && !promptBinding) {
        const target = traceConditioningToPrompt(
          graph,
          link.sourceNodeId,
          "positive",
        );
        if (target) {
          promptBinding = { ...target, kind: "text" };
        }
      } else if (edge.branch === "negative" && !negativeBinding) {
        const target = traceConditioningToPrompt(
          graph,
          link.sourceNodeId,
          "negative",
        );
        if (
          target &&
          (!promptBinding ||
            fieldKey(target.nodeId, target.field) !==
              fieldKey(promptBinding.nodeId, promptBinding.field))
        ) {
          negativeBinding = target;
        }
      }
    }
  }

  // 3. Fallback: standalone text encoders if no sampler edge existed
  if (!promptBinding) {
    const encoders = graph.sortedNodeIds.filter((id) =>
      isTextEncoderClass(graph.prompt[id].class_type),
    );
    for (const encoderId of encoders) {
      const title = graph.prompt[encoderId]._meta?.title?.toLowerCase() ?? "";
      const target = traceUpstreamStringLiteral(graph, encoderId);
      if (!target) continue;
      if (/\bneg(?:ative)?\b|反向|负面/.test(title)) {
        if (!negativeBinding) negativeBinding = target;
      } else if (!promptBinding) {
        promptBinding = { ...target, kind: "text" };
      } else if (
        !negativeBinding &&
        fieldKey(target.nodeId, target.field) !==
          fieldKey(promptBinding.nodeId, promptBinding.field)
      ) {
        negativeBinding = target;
      }
    }
  }

  return { prompt: promptBinding, negativePrompt: negativeBinding };
}

interface DownstreamHit {
  targetNodeId: string;
  targetClass: string;
  targetField: string;
  viaMaskTransform: boolean;
  viaVaeEncode: boolean;
}

function collectDownstreamHits(
  graph: GraphIndex,
  startNodeId: string,
  startSlot: number,
): DownstreamHit[] {
  const hits: DownstreamHit[] = [];
  const queue: Array<{
    nodeId: string;
    slotFilter: number | null;
    viaMaskTransform: boolean;
    viaVaeEncode: boolean;
  }> = [
    {
      nodeId: startNodeId,
      slotFilter: startSlot,
      viaMaskTransform: false,
      viaVaeEncode: false,
    },
  ];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    const visitKey = `${current.nodeId}:${current.slotFilter ?? "*"}:${current.viaMaskTransform ? 1 : 0}:${current.viaVaeEncode ? 1 : 0}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);

    const edges = graph.outgoing.get(current.nodeId) ?? [];
    for (const edge of edges) {
      if (current.slotFilter !== null && edge.sourceSlot !== current.slotFilter) {
        continue;
      }
      const target = graph.prompt[edge.targetNodeId];
      if (!target) continue;

      const nextViaMask =
        current.viaMaskTransform ||
        target.class_type === "ImageToMask" ||
        MASK_SINK_CLASSES.has(target.class_type);
      const nextViaVae =
        current.viaVaeEncode || target.class_type === "VAEEncode";

      hits.push({
        targetNodeId: edge.targetNodeId,
        targetClass: target.class_type,
        targetField: edge.targetField,
        viaMaskTransform: nextViaMask,
        viaVaeEncode: nextViaVae,
      });

      // Continue traversing through image/mask/latent transforms, stop at terminal outputs.
      if (!ALL_VANILLA_OUTPUT_CLASSES.has(target.class_type) && target.class_type !== "HenjiccOutput") {
        queue.push({
          nodeId: edge.targetNodeId,
          slotFilter: null,
          viaMaskTransform: nextViaMask,
          viaVaeEncode: nextViaVae,
        });
      }
    }
  }

  return hits;
}

function isMaskHit(hit: DownstreamHit): boolean {
  if (MASK_SINK_CLASSES.has(hit.targetClass)) return true;
  if (
    (hit.targetClass === "InpaintModelConditioning" ||
      hit.targetClass === "VAEEncodeForInpaint") &&
    hit.targetField === "mask"
  ) {
    return true;
  }
  return hit.targetField === "mask" || hit.targetField === "noise_mask";
}

function scoreSourceImageCandidate(
  hits: DownstreamHit[],
  graph?: GraphIndex,
): {
  sourceScore: number;
  isReference: boolean;
} {
  let sourceScore = 0;
  let isReference = false;
  let hitsVaeEncode = false;
  let hitsSamplerLatent = false;
  let hitsReferenceLatent = false;

  for (const hit of hits) {
    const cls = hit.targetClass;
    const field = hit.targetField;

    if (
      (cls === "VAEEncodeForInpaint" || cls === "InpaintModelConditioning") &&
      field === "pixels"
    ) {
      sourceScore = Math.max(sourceScore, 100);
    } else if (cls === "VAEEncode" && field === "pixels") {
      hitsVaeEncode = true;
    } else if (
      hit.viaVaeEncode &&
      (SAMPLER_OR_GUIDER_CLASSES.has(cls) || cls === "SetLatentNoiseMask") &&
      (field === "latent_image" || field === "samples")
    ) {
      hitsSamplerLatent = true;
    } else if (cls === "ReferenceLatent") {
      hitsReferenceLatent = true;
      isReference = true;
    } else if (cls === "ReferenceMultiLatent") {
      if (field === "images.image0" || field === "images.image_0") {
        sourceScore = Math.max(sourceScore, 85);
      } else if (/^images\.image_?[1-9]\d*$|^images$/i.test(field)) {
        isReference = true;
      }
    } else if (
      cls === "MiniMaxH3ImageConditioning" ||
      cls === "TextEncodeMOSSImageEdit"
    ) {
      if (field === "images.image_0" || field === "images.image0") {
        sourceScore = Math.max(sourceScore, 85);
      } else if (/^images\.image_?[1-9]\d*$/i.test(field)) {
        isReference = true;
      }
    } else if (
      DIRECT_PROMPT_ENCODER_CLASSES.has(cls) ||
      cls === "HiDreamO1ReferenceImages" ||
      cls === "Ideogram46MagicPrompt"
    ) {
      if (
        field === "image" ||
        field === "image1" ||
        field === "images.image_1" ||
        field === "images.image1"
      ) {
        sourceScore = Math.max(sourceScore, 85);
      } else if (/^(?:images\.)?image_?[2-9]\d*$|^ref_image/i.test(field)) {
        isReference = true;
      }
    } else if (cls === "Ideogram46Snapback" && field === "reference") {
      sourceScore = Math.max(sourceScore, 70);
    } else if (cls === "AnimaLLLiteApply" && field === "image") {
      const targetNode = graph?.prompt[hit.targetNodeId];
      if (targetNode && parseLink(targetNode.inputs.mask)) {
        sourceScore = Math.max(sourceScore, 85);
      } else {
        isReference = true;
      }
    } else if (
      cls === "MOSSImageControl" &&
      (field === "color_map" || field === "depth_map")
    ) {
      isReference = true;
    } else if (cls === "ImageUpscaleWithModel" && field === "image") {
      sourceScore = Math.max(sourceScore, 80);
    } else if (
      CUTOUT_OR_MATTING_PATTERN.test(cls) &&
      (field === "image" || field === "images")
    ) {
      sourceScore = Math.max(sourceScore, 75);
    } else if (
      REF_IMAGE_CONSUMER_PATTERN.test(cls) ||
      /^(?:images\.)?image_?[2-9]\d*$|^ref_image/i.test(field)
    ) {
      isReference = true;
    }
  }

  if (hitsVaeEncode) {
    if (hitsSamplerLatent || !hitsReferenceLatent) {
      sourceScore = Math.max(sourceScore, 90);
    } else {
      // LoadImage -> VAEEncode -> ReferenceLatent (Kontext / Edit reference path)
      sourceScore = Math.max(sourceScore, 50);
    }
  }

  return { sourceScore, isReference };
}

function inferImagesAndMasks(
  graph: GraphIndex,
  layerNodeIds: Set<string>,
  existing: {
    sourceImage?: ComfyImageInputBinding;
    mask?: ComfyMaskInputBinding;
    referenceImages?: ComfyImageInputBinding[];
  },
): {
  sourceImage?: ComfyImageInputBinding;
  mask?: ComfyMaskInputBinding;
  referenceImages?: ComfyImageInputBinding[];
} {
  let sourceImage = existing.sourceImage;
  let mask = existing.mask;
  const referenceImages: ComfyImageInputBinding[] = existing.referenceImages
    ? [...existing.referenceImages]
    : [];

  const loadCandidates = graph.sortedNodeIds.filter((id) => {
    if (layerNodeIds.has(id)) return false;
    const cls = graph.prompt[id].class_type;
    return (
      cls === "LoadImage" ||
      cls === "LoadImageMask" ||
      cls === "LoadImageOutput"
    );
  });

  const sourceCandidates: Array<{
    nodeId: string;
    score: number;
    isReference: boolean;
  }> = [];
  const refCandidates: string[] = [];

  for (const nodeId of loadCandidates) {
    const node = graph.prompt[nodeId];

    if (node.class_type === "LoadImageMask") {
      if (!mask) {
        mask = { nodeId, field: "image", kind: "load_image_mask" };
      }
      continue;
    }

    // Slot 0 = IMAGE, Slot 1 = MASK on LoadImage / LoadImageOutput
    const imageHits = collectDownstreamHits(graph, nodeId, 0);
    const maskSlotHits = collectDownstreamHits(graph, nodeId, 1);

    const slot1FeedsMask = maskSlotHits.some(isMaskHit);
    if (slot1FeedsMask && !mask) {
      mask = { nodeId, field: "image", kind: "load_image_alpha" };
    }

    const { sourceScore, isReference } = scoreSourceImageCandidate(
      imageHits,
      graph,
    );
    if (sourceScore > 0) {
      sourceCandidates.push({ nodeId, score: sourceScore, isReference });
    } else if (isReference) {
      refCandidates.push(nodeId);
    } else if (!slot1FeedsMask && imageHits.some((h) => h.viaMaskTransform && isMaskHit(h))) {
      // Dedicated LoadImage -> ImageToMask -> mask sink
      if (!mask) {
        mask = { nodeId, field: "image", kind: "load_image_mask" };
      }
    } else if (imageHits.length > 0 && !slot1FeedsMask) {
      // Generic image transform directly to output (e.g. LoadImage -> ImageScale -> SaveImage)
      sourceCandidates.push({ nodeId, score: 30, isReference: false });
    }
  }

  if (!sourceImage && sourceCandidates.length > 0) {
    sourceCandidates.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : compareNodeIds(a.nodeId, b.nodeId),
    );
    const winner = sourceCandidates[0];
    sourceImage = { nodeId: winner.nodeId, field: "image", kind: "load_image" };

    // Any remaining candidate that feeds reference paths becomes a reference image.
    for (let i = 1; i < sourceCandidates.length; i += 1) {
      const rest = sourceCandidates[i];
      if (rest.isReference) {
        refCandidates.push(rest.nodeId);
      }
    }
  }

  for (const refNodeId of refCandidates) {
    if (sourceImage && refNodeId === sourceImage.nodeId) continue;
    if (referenceImages.some((item) => item.nodeId === refNodeId)) continue;
    referenceImages.push({
      nodeId: refNodeId,
      field: "image",
      kind: "load_image",
      maxCount: 1,
    });
  }

  return {
    sourceImage,
    mask,
    referenceImages: referenceImages.length > 0 ? referenceImages : undefined,
  };
}

function inferMultipleOf(
  graph: GraphIndex,
  requirements: ComfyWorkflowRequirements,
): number {
  for (const cls of requirements.nodeClasses) {
    if (MULTIPLE_OF_32_CLASSES.has(cls)) return 32;
  }
  for (const ref of requirements.modelRefs) {
    if (MULTIPLE_OF_32_MODEL_PATTERN.test(ref.value)) return 32;
  }
  for (const cls of requirements.nodeClasses) {
    if (MULTIPLE_OF_16_CLASSES.has(cls)) return 16;
  }
  for (const ref of requirements.modelRefs) {
    if (MULTIPLE_OF_16_MODEL_PATTERN.test(ref.value)) return 16;
  }
  for (const nodeId of graph.sortedNodeIds) {
    const node = graph.prompt[nodeId];
    if (node.class_type === "DualCLIPLoader" || node.class_type === "CLIPLoader") {
      const typeVal = String(node.inputs.type ?? "");
      if (MULTIPLE_OF_32_MODEL_PATTERN.test(typeVal)) return 32;
      if (MULTIPLE_OF_16_MODEL_PATTERN.test(typeVal)) return 16;
    }
  }
  return 8;
}

function inferSize(
  graph: GraphIndex,
  requirements: ComfyWorkflowRequirements,
  existing: ComfySizeInputBinding | undefined,
  sizeOverride?: Partial<ComfySizeInputBinding>,
): ComfySizeInputBinding | undefined {
  const multipleOf =
    sizeOverride?.multipleOf ??
    existing?.multipleOf ??
    inferMultipleOf(graph, requirements);

  let size: ComfySizeInputBinding | undefined = existing
    ? { ...existing, multipleOf }
    : undefined;

  if (!size || (!size.widthTarget && !size.heightTarget && !size.superLoaderNodeId && !size.resolutionBoardNodeId)) {
    for (const nodeId of graph.sortedNodeIds) {
      const node = graph.prompt[nodeId];
      if (!EMPTY_LATENT_CLASSES.has(node.class_type)) continue;
      const widthTarget = traceUpstreamNumericLiteral(graph, nodeId, "width");
      const heightTarget = traceUpstreamNumericLiteral(graph, nodeId, "height");
      if (widthTarget || heightTarget) {
        size = {
          ...(size ?? {}),
          ...(widthTarget ? { widthTarget } : {}),
          ...(heightTarget ? { heightTarget } : {}),
          multipleOf,
        };
        break;
      }
    }
  }

  if (!size?.referenceSizeTarget) {
    let refTarget: ComfySizeInputBinding["referenceSizeTarget"];
    const hasLayered = graph.sortedNodeIds.some(
      (id) => graph.prompt[id].class_type === "EmptyQwenImageLayeredLatentImage",
    );
    for (const nodeId of graph.sortedNodeIds) {
      const node = graph.prompt[nodeId];
      if (
        node.class_type === "HenjiccQwenReferenceList" &&
        typeof node.inputs.reference_megapixels === "number" &&
        node.inputs.reference_megapixels > 0
      ) {
        refTarget = {
          nodeId,
          field: "reference_megapixels",
          kind: "megapixels",
        };
        break;
      }
      if (
        hasLayered &&
        node.class_type === "ImageScaleToMaxDimension" &&
        typeof node.inputs.largest_size === "number"
      ) {
        refTarget = { nodeId, field: "largest_size", kind: "largest_size" };
        break;
      }
      if (
        node.class_type === "TextEncodeQwenImage21" &&
        typeof node.inputs.resolution === "number" &&
        node.inputs.resolution > 0
      ) {
        refTarget = { nodeId, field: "resolution", kind: "resolution_edge" };
        break;
      }
    }
    if (refTarget) {
      size = { ...(size ?? { multipleOf }), referenceSizeTarget: refTarget };
    }
  }

  if (sizeOverride) {
    size = {
      ...(size ?? { multipleOf }),
      ...sizeOverride,
      multipleOf: sizeOverride.multipleOf ?? size?.multipleOf ?? multipleOf,
    };
  }

  return size;
}

function inferSeeds(graph: GraphIndex): ComfySeedInputBinding[] | undefined {
  const seeds: ComfySeedInputBinding[] = [];
  const seen = new Set<string>();

  for (const nodeId of graph.sortedNodeIds) {
    const node = graph.prompt[nodeId];
    const fields = SEED_NODE_FIELDS[node.class_type];
    if (!fields) continue;
    for (const field of fields) {
      if (!(field in node.inputs)) continue;
      const target = traceUpstreamNumericLiteral(graph, nodeId, field);
      if (!target) continue;
      const key = fieldKey(target.nodeId, target.field);
      if (seen.has(key)) continue;
      seen.add(key);
      seeds.push({
        nodeId: target.nodeId,
        field: target.field,
        mode: "randomize",
      });
    }
  }

  return seeds.length > 0 ? seeds : undefined;
}

function extractRequirements(graph: GraphIndex): ComfyWorkflowRequirements {
  const classSet = new Set<string>();
  const modelRefs: ComfyModelRef[] = [];
  const refSeen = new Set<string>();

  const addRef = (classType: string, field: string, value: unknown) => {
    if (typeof value !== "string" || value.trim().length === 0) return;
    const key = `${classType}\0${field}\0${value}`;
    if (refSeen.has(key)) return;
    refSeen.add(key);
    modelRefs.push({ classType, field, value });
  };

  for (const nodeId of graph.sortedNodeIds) {
    const node = graph.prompt[nodeId];
    classSet.add(node.class_type);

    if (node.class_type === RGTHREE_LORA_CLASS) {
      for (const [field, value] of Object.entries(node.inputs)) {
        if (!RGTHREE_LORA_FIELD_RE.test(field)) continue;
        if (!isPlainObject(value) || value.on !== true) continue;
        const strength = value.strength;
        const strengthTwo = value.strengthTwo;
        if (
          strength === 0 &&
          (strengthTwo === undefined || strengthTwo === null || strengthTwo === 0)
        ) {
          continue;
        }
        if (
          typeof value.lora !== "string" ||
          !value.lora.trim() ||
          value.lora === "None"
        ) {
          continue;
        }
        addRef(node.class_type, `${field}.lora`, value.lora);
      }
      continue;
    }

    if (COMFY_LORA_STACK_CLASSES.has(node.class_type)) {
      for (const [field, value] of Object.entries(node.inputs)) {
        const match = /^loras\.(\d+)\.lora_name$/.exec(field);
        if (!match) continue;
        const idx = match[1];
        if (node.inputs[`loras.${idx}.enabled`] === false) continue;
        if (node.inputs[`loras.${idx}.strength`] === 0) continue;
        addRef(node.class_type, field, value);
      }
      continue;
    }

    for (const [field, value] of Object.entries(node.inputs)) {
      if (LORA_NODE_CLASSES.has(node.class_type) && field === "lora_name") {
        const sm = node.inputs.strength_model;
        const sc =
          node.class_type === "LoraLoader" ? node.inputs.strength_clip : 0;
        if (
          sm === 0 &&
          (node.class_type === "LoraLoaderModelOnly" ||
            sc === 0 ||
            sc === undefined)
        ) {
          continue;
        }
      }
      const isModelField =
        MODEL_LOADER_FIELDS.has(field) ||
        (node.class_type === "ModelPatchLoader" && field === "name") ||
        /^loras\.\d+\.lora_name$/.test(field);
      if (!isModelField) continue;
      addRef(node.class_type, field, value);
    }
  }

  const nodeClasses = Array.from(classSet).sort();
  modelRefs.sort((a, b) => {
    if (a.classType !== b.classType) return a.classType < b.classType ? -1 : 1;
    if (a.field !== b.field) return a.field < b.field ? -1 : 1;
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  });

  return { nodeClasses, modelRefs };
}

export function extractPromptRequirements(
  prompt: ComfyApiPrompt,
): ComfyWorkflowRequirements {
  return extractRequirements(buildGraphIndex(prompt));
}

function collectUpstreamNodes(
  graph: GraphIndex,
  startNodeId: string,
): Array<{ nodeId: string; classType: string; depth: number }> {
  const result: Array<{ nodeId: string; classType: string; depth: number }> = [];
  const visited = new Set<string>([startNodeId]);
  const queue: Array<{ nodeId: string; depth: number }> = [
    { nodeId: startNodeId, depth: 0 },
  ];

  while (queue.length > 0) {
    const { nodeId, depth } = queue.shift()!;
    const edges = graph.incoming.get(nodeId) ?? [];
    for (const edge of edges) {
      if (visited.has(edge.sourceNodeId)) continue;
      visited.add(edge.sourceNodeId);
      const source = graph.prompt[edge.sourceNodeId];
      if (!source) continue;
      result.push({
        nodeId: edge.sourceNodeId,
        classType: source.class_type,
        depth: depth + 1,
      });
      queue.push({ nodeId: edge.sourceNodeId, depth: depth + 1 });
    }
  }

  return result;
}

function canReachAnyTarget(
  graph: GraphIndex,
  startNodeId: string,
  targets: Set<string>,
  excludeNodeId?: string,
): boolean {
  const visited = new Set<string>([startNodeId]);
  const queue = [startNodeId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const edge of graph.outgoing.get(current) ?? []) {
      if (edge.targetNodeId === excludeNodeId) continue;
      if (targets.has(edge.targetNodeId)) return true;
      if (!visited.has(edge.targetNodeId)) {
        visited.add(edge.targetNodeId);
        queue.push(edge.targetNodeId);
      }
    }
  }
  return false;
}

function hasLayerStackOutputBinding(
  graph: GraphIndex,
  outputRoles?: Record<string, GraphAnalyzerOutputRoleOverride>,
): boolean {
  if (outputRoles) {
    for (const [nodeId, spec] of Object.entries(outputRoles)) {
      if (graph.prompt[nodeId] && spec?.role === "layer_stack") {
        return true;
      }
    }
  }
  for (const nodeId of graph.sortedNodeIds) {
    const node = graph.prompt[nodeId];
    if (node.class_type !== "HenjiccOutput") continue;
    const modeInput = node.inputs.output_mode;
    const rawRole =
      (isPlainObject(modeInput) ? modeInput.output_mode : modeInput) ??
      node.inputs.role;
    if (rawRole === "layer_stack") return true;
  }
  return false;
}

function inferCategory(
  graph: GraphIndex,
  inputs: ComfyWorkflowBinding["inputs"],
  superLoaderNode: ComfyPromptNode | undefined,
  categoryOverride?: ComfyWorkflowCategory,
  outputRoles?: Record<string, GraphAnalyzerOutputRoleOverride>,
): ComfyWorkflowCategory {
  if (categoryOverride && VALID_CATEGORIES.has(categoryOverride)) {
    return categoryOverride;
  }
  const rawSuperCategory = superLoaderNode?.inputs.category;
  if (
    typeof rawSuperCategory === "string" &&
    VALID_CATEGORIES.has(rawSuperCategory as ComfyWorkflowCategory)
  ) {
    return rawSuperCategory as ComfyWorkflowCategory;
  }

  const hasPrompt = Boolean(inputs.prompt);
  const hasSourceImage = Boolean(inputs.sourceImage);
  const hasMask = Boolean(inputs.mask);

  let hasUpscale = false;
  let hasInpaint = false;
  let hasLayeredLatent = false;
  for (const nodeId of graph.sortedNodeIds) {
    const cls = graph.prompt[nodeId].class_type;
    if (UPSCALE_CLASSES.has(cls)) hasUpscale = true;
    if (INPAINT_CLASSES.has(cls) || /inpaint|lama/i.test(cls)) hasInpaint = true;
    if (cls === "EmptyQwenImageLayeredLatentImage") hasLayeredLatent = true;
  }

  if (
    hasSourceImage &&
    (hasLayeredLatent || hasLayerStackOutputBinding(graph, outputRoles))
  ) {
    return "layer_decomposition";
  }
  if (hasUpscale && !hasPrompt) return "upscale";
  if (hasMask && hasInpaint && !hasPrompt) return "erase";
  if (hasSourceImage) return "edit";
  return "generate";
}

function inferVanillaOutputs(
  graph: GraphIndex,
  category: ComfyWorkflowCategory,
  overrides?: Record<string, GraphAnalyzerOutputRoleOverride>,
): ComfyOutputBinding[] {
  const allOutputIds = graph.sortedNodeIds.filter((id) =>
    ALL_VANILLA_OUTPUT_CLASSES.has(graph.prompt[id].class_type),
  );
  if (allOutputIds.length === 0) return [];

  const saveIds = new Set(
    allOutputIds.filter((id) => SAVE_OUTPUT_CLASSES.has(graph.prompt[id].class_type)),
  );
  const allOutputSet = new Set(allOutputIds);

  // Exclude intermediate debug PreviewImage nodes when downstream save outputs exist,
  // or pass-through outputs that feed into another output node.
  const selectedIds = allOutputIds.filter((id) => {
    if (overrides?.[id]) return true;
    // If this output node itself feeds another downstream output, it's intermediate.
    if (canReachAnyTarget(graph, id, allOutputSet, id)) {
      return false;
    }

    const cls = graph.prompt[id].class_type;
    if (cls === "PreviewImage" && saveIds.size > 0) {
      // Check if its direct upstream producer branches to a SaveImage output.
      const incomingEdges = graph.incoming.get(id) ?? [];
      const isDebugTap = incomingEdges.some((edge) =>
        canReachAnyTarget(graph, edge.sourceNodeId, saveIds, id),
      );
      if (isDebugTap) return false;
    }
    return true;
  });

  const finalIds = selectedIds.length > 0 ? selectedIds : allOutputIds;

  return finalIds.map((nodeId) => {
    const node = graph.prompt[nodeId];
    const override = overrides?.[nodeId];
    if (override) {
      return {
        nodeId,
        role: override.role,
        ...(override.layerName ? { layerName: override.layerName } : {}),
        ...(override.blendMode ? { blendMode: override.blendMode } : {}),
        ...(override.opacity !== undefined ? { opacity: override.opacity } : {}),
        ...(override.postProcess ? { postProcess: override.postProcess } : {}),
      };
    }

    if (SVG_OUTPUT_CLASSES.has(node.class_type)) {
      return {
        nodeId,
        role: "svg_vector",
        postProcess: "pixel_exact",
      };
    }

    if (node.class_type === "MaskPreview") {
      return {
        nodeId,
        role: "ps_mask",
        postProcess: "pixel_exact",
      };
    }

    const upstream = collectUpstreamNodes(graph, nodeId);
    const samplerDepth = upstream.find((u) =>
      SAMPLER_OR_GUIDER_CLASSES.has(u.classType),
    )?.depth;
    const maskToImageHit = upstream.find((u) => u.classType === "MaskToImage");
    const cutoutHit = upstream.find((u) =>
      CUTOUT_OR_MATTING_PATTERN.test(u.classType),
    );

    if (
      maskToImageHit &&
      (samplerDepth === undefined || maskToImageHit.depth < samplerDepth)
    ) {
      return {
        nodeId,
        role: "ps_mask",
        postProcess: "pixel_exact",
      };
    }

    if (
      cutoutHit &&
      (samplerDepth === undefined || cutoutHit.depth < samplerDepth)
    ) {
      return {
        nodeId,
        role: "rgba_cutout",
        postProcess: "pixel_exact",
      };
    }

    if (category === "layer_decomposition") {
      return {
        nodeId,
        role: "layer_stack",
        postProcess: "pixel_exact",
      };
    }

    if (category === "upscale") {
      return {
        nodeId,
        role: "generated_layer",
        postProcess: "pixel_exact",
      };
    }

    if (category === "edit" || category === "erase" || category === "outpaint") {
      return {
        nodeId,
        role: "edit_result",
        postProcess: "auto",
      };
    }

    return {
      nodeId,
      role: "generated_layer",
      postProcess: "auto",
    };
  });
}

function buildParamFromNodeField(
  nodeId: string,
  node: ComfyPromptNode,
  field: string,
  placement: "primary" | "advanced",
  label: string,
  objectInfo?: Record<string, unknown>,
  dynamicTarget?: { classType: string; inputName: string },
): ComfyParamBinding | null {
  const raw = node.inputs[field];
  if (parseLink(raw)) return null;
  if (
    typeof raw !== "string" &&
    typeof raw !== "number" &&
    typeof raw !== "boolean"
  ) {
    return null;
  }

  const targetClass = dynamicTarget?.classType ?? node.class_type;
  const targetInput = dynamicTarget?.inputName ?? field;
  const spec = extractObjectInfoFieldSpec(objectInfo, targetClass, targetInput);

  let type: ComfyParamControlType;
  const min: number | undefined = spec?.min;
  const max: number | undefined = spec?.max;
  let step: number | undefined = spec?.step;
  let options: Array<{ value: string; label?: string }> | undefined;
  let dynamicEnum: { classType: string; inputName: string } | undefined;

  if (typeof raw === "boolean" || spec?.kind === "boolean") {
    type = "toggle";
  } else if (spec?.kind === "combo") {
    type = "picker";
    dynamicEnum = { classType: targetClass, inputName: targetInput };
    const optionValues = new Set(spec.options ?? []);
    if (typeof raw === "string" && raw.length > 0) optionValues.add(raw);
    options = Array.from(optionValues).map((value) => ({ value, label: value }));
  } else if (typeof raw === "number") {
    if (min !== undefined && max !== undefined) {
      type = "slider";
      step = step ?? (spec?.kind === "int" ? 1 : 0.05);
    } else {
      type = "number";
    }
  } else {
    type = "textfield";
  }

  return {
    id: sanitizeParamId(nodeId, field),
    nodeId,
    field,
    label,
    placement,
    type,
    defaultValue: raw,
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(options ? { options } : {}),
    ...(dynamicEnum ? { dynamicEnum } : {}),
  };
}

function sanitizeParamId(nodeId: string, field: string): string {
  const safe = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `node_${safe(nodeId)}_${safe(field)}`;
}

function normalizeNodeId(nodeId: unknown): string {
  return nodeId === null || nodeId === undefined ? "" : String(nodeId).trim();
}

function normalizeShowEntry(
  entry: string | GraphAnalyzerShowNodeOverride,
): GraphAnalyzerShowNodeOverride | null {
  if (typeof entry === "string" || typeof entry === "number") {
    const nodeId = normalizeNodeId(entry);
    return nodeId ? { nodeId } : null;
  }
  if (isPlainObject(entry)) {
    const nodeId = normalizeNodeId(entry.nodeId);
    if (!nodeId) return null;
    let min = isFiniteNumber(entry.min) ? entry.min : undefined;
    let max = isFiniteNumber(entry.max) ? entry.max : undefined;
    if (min !== undefined && max !== undefined && min >= max) {
      min = undefined;
      max = undefined;
    }
    const step =
      isFiniteNumber(entry.step) && entry.step > 0 ? entry.step : undefined;
    const order = isFiniteNumber(entry.order) ? entry.order : undefined;
    return {
      nodeId,
      ...(typeof entry.field === "string" && entry.field.trim()
        ? { field: entry.field.trim() }
        : {}),
      ...(typeof entry.label === "string" && entry.label.trim()
        ? { label: entry.label.trim() }
        : {}),
      ...(entry.placement === "primary" || entry.placement === "advanced"
        ? { placement: entry.placement }
        : {}),
      ...(order !== undefined ? { order } : {}),
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(step !== undefined ? { step } : {}),
    };
  }
  return null;
}

function normalizeHideEntry(
  entry: string | GraphAnalyzerHideNodeOverride,
): GraphAnalyzerHideNodeOverride | null {
  if (typeof entry === "string" || typeof entry === "number") {
    const nodeId = normalizeNodeId(entry);
    return nodeId ? { nodeId } : null;
  }
  if (isPlainObject(entry)) {
    const nodeId = normalizeNodeId(entry.nodeId);
    if (!nodeId) return null;
    return {
      nodeId,
      ...(typeof entry.field === "string" && entry.field.trim()
        ? { field: entry.field.trim() }
        : {}),
    };
  }
  return null;
}

function collectExposableNodeFields(
  nodeId: string,
  node: ComfyPromptNode,
  boundSpecialFields: Set<string>,
): string[] {
  if (
    COMFY_LORA_STACK_CLASSES.has(node.class_type) ||
    node.class_type === RGTHREE_LORA_CLASS ||
    node.class_type === "HenjiccPSOption"
  ) {
    return [];
  }
  const fields: string[] = [];
  for (const [field, value] of Object.entries(node.inputs)) {
    if (parseLink(value)) continue;
    if (
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    ) {
      continue;
    }
    if (boundSpecialFields.has(fieldKey(nodeId, field))) continue;
    if (MODEL_LOADER_FIELDS.has(field)) continue;
    if (INTERNAL_SKIP_PARAM_FIELDS.has(field) || field.startsWith("output_mode.")) {
      continue;
    }
    if (LAYER_INPUT_CANDIDATE_CLASSES.has(node.class_type) && field === "image") {
      continue;
    }
    fields.push(field);
  }
  return fields;
}

function computeLoraStrengthRange(strengths: number[]): {
  min: number;
  max: number;
  step: number;
} {
  let min = -2;
  let max = 2;
  for (const s of strengths) {
    if (isFiniteNumber(s)) {
      if (s < min) min = s;
      if (s > max) max = s;
    }
  }
  return { min, max, step: 0.05 };
}

function parseComfyGroupLoraRows(
  node: ComfyPromptNode,
): ComfyLoraStackItem[] | null {
  if (parseLink(node.inputs.loras)) return null;
  const rowsByIdx = new Map<number, Record<string, unknown>>();
  for (const [field, value] of Object.entries(node.inputs)) {
    const match = COMFY_LORA_FIELD_RE.exec(field);
    if (!match) continue;
    if (parseLink(value)) return null;
    const idx = Number(match[1]);
    const prop = match[2];
    if (!rowsByIdx.has(idx)) rowsByIdx.set(idx, {});
    rowsByIdx.get(idx)![prop] = value;
  }
  const sortedIndices = Array.from(rowsByIdx.keys()).sort((a, b) => a - b);
  const items: ComfyLoraStackItem[] = [];
  for (const idx of sortedIndices) {
    const row = rowsByIdx.get(idx)!;
    const name = typeof row.lora_name === "string" ? row.lora_name : "";
    if (!name.trim()) continue;
    items.push({
      name,
      strength: isFiniteNumber(row.strength) ? row.strength : 1,
      enabled: typeof row.enabled === "boolean" ? row.enabled : true,
    });
  }
  return items;
}

function parseRgthreeLoraRows(
  node: ComfyPromptNode,
): ComfyLoraStackItem[] | null {
  const entries: Array<{ idx: number; value: Record<string, unknown> }> = [];
  for (const [field, value] of Object.entries(node.inputs)) {
    const match = RGTHREE_LORA_FIELD_RE.exec(field);
    if (!match) continue;
    if (parseLink(value)) return null;
    if (!isPlainObject(value) || typeof value.lora !== "string") continue;
    entries.push({ idx: Number(match[1]), value });
  }
  entries.sort((a, b) => a.idx - b.idx);
  const items: ComfyLoraStackItem[] = [];
  for (const { value } of entries) {
    const lora = value.lora as string;
    if (!lora.trim() || lora === "None") continue;
    items.push({
      name: lora,
      strength: isFiniteNumber(value.strength) ? value.strength : 1,
      enabled: Boolean(value.on),
    });
  }
  return items;
}

function parseOptionChoices(
  raw: unknown,
): Array<{ value: string; label: string }> {
  if (typeof raw !== "string") return [];
  const options: Array<{ value: string; label: string }> = [];
  const seenValues = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    let optLabel: string;
    let optValue: string;
    if (eqIdx >= 0) {
      const lhs = trimmed.slice(0, eqIdx).trim();
      const rhs = trimmed.slice(eqIdx + 1).trim();
      if (rhs) {
        optLabel = lhs || rhs;
        optValue = rhs;
      } else if (lhs) {
        optLabel = lhs;
        optValue = lhs;
      } else {
        continue;
      }
    } else {
      optLabel = trimmed;
      optValue = trimmed;
    }
    if (seenValues.has(optValue)) continue;
    seenValues.add(optValue);
    options.push({ value: optValue, label: optLabel });
  }
  return options;
}

function buildParamFromPsOptionNode(
  nodeId: string,
  node: ComfyPromptNode,
): ComfyParamBinding | null {
  const kind = readPsOptionControlKind(node);
  const rawValue = readPsOptionControlField(node, "value");
  if (parseLink(rawValue)) return null;

  const rawLabel =
    typeof node.inputs.label === "string" ? node.inputs.label.trim() : "";
  const label = rawLabel || node._meta?.title?.trim() || `Option ${nodeId}`;
  const placement: "primary" | "advanced" =
    node.inputs.placement === "advanced" ? "advanced" : "primary";
  const field = "control.value";
  const id = sanitizeParamId(nodeId, field);

  if (kind === "dropdown") {
    const choicesRaw = readPsOptionControlField(node, "choices");
    const options = parseOptionChoices(choicesRaw);
    const rawStr = typeof rawValue === "string" ? rawValue : "";
    const defaultValue = rawStr.length > 0 ? rawStr : (options[0]?.value ?? "");
    if (defaultValue && !options.some((opt) => opt.value === defaultValue)) {
      options.push({ value: defaultValue, label: defaultValue });
    }
    return {
      id,
      nodeId,
      field,
      label,
      placement,
      type: "picker",
      defaultValue,
      options,
    };
  }

  if (kind === "slider") {
    const isInteger = Boolean(readPsOptionControlField(node, "integer"));
    const rawMin = readPsOptionControlField(node, "min");
    const rawMax = readPsOptionControlField(node, "max");
    const rawStep = readPsOptionControlField(node, "step");
    const min = isFiniteNumber(rawMin) ? rawMin : 0;
    const max = isFiniteNumber(rawMax) ? rawMax : 1;
    const baseStep =
      isFiniteNumber(rawStep) && rawStep > 0 ? rawStep : isInteger ? 1 : 0.05;
    const step = isInteger ? Math.max(1, Math.round(baseStep)) : baseStep;
    const baseVal = isFiniteNumber(rawValue) ? rawValue : min;
    const defaultValue = isInteger ? Math.round(baseVal) : baseVal;
    if (min < max) {
      return {
        id,
        nodeId,
        field,
        label,
        placement,
        type: "slider",
        defaultValue,
        min,
        max,
        step,
      };
    }
    return {
      id,
      nodeId,
      field,
      label,
      placement,
      type: "number",
      defaultValue,
    };
  }

  if (kind === "toggle") {
    return {
      id,
      nodeId,
      field,
      label,
      placement,
      type: "toggle",
      defaultValue: Boolean(rawValue),
    };
  }

  if (kind === "text") {
    return {
      id,
      nodeId,
      field,
      label,
      placement,
      type: "textfield",
      defaultValue: typeof rawValue === "string" ? rawValue : "",
    };
  }

  return null;
}

function applyShowRuleToParam(
  param: ComfyParamBinding,
  rule: GraphAnalyzerShowNodeOverride,
): ComfyParamBinding {
  const next: ComfyParamBinding = {
    ...param,
    ...(rule.label ? { label: rule.label } : {}),
    ...(rule.placement ? { placement: rule.placement } : {}),
  };

  const isNumeric = next.type === "slider" || next.type === "number";
  if (isNumeric) {
    const candMin = rule.min !== undefined ? rule.min : next.min;
    const candMax = rule.max !== undefined ? rule.max : next.max;
    const rangeValid =
      candMin === undefined || candMax === undefined || candMin < candMax;
    if (rangeValid) {
      if (rule.min !== undefined) next.min = rule.min;
      if (rule.max !== undefined) next.max = rule.max;
    }
    if (rule.step !== undefined && rule.step > 0) {
      next.step = rule.step;
    }
    if (
      next.type === "number" &&
      next.min !== undefined &&
      next.max !== undefined &&
      next.min < next.max
    ) {
      next.type = "slider";
      if (next.step === undefined) {
        next.step =
          typeof next.defaultValue === "number" &&
          Number.isInteger(next.defaultValue) &&
          Number.isInteger(next.min) &&
          Number.isInteger(next.max)
            ? 1
            : 0.05;
      }
    }
  }

  return next;
}

function inferCuratedParams(
  graph: GraphIndex,
  category: ComfyWorkflowCategory,
  boundSpecialFields: Set<string>,
  overrides?: GraphAnalyzerOverrides,
  objectInfo?: Record<string, unknown>,
): ComfyParamBinding[] {
  const params: ComfyParamBinding[] = [];
  const seen = new Set<string>();

  const addParam = (param: ComfyParamBinding) => {
    if (EXCLUDED_BATCH_COUNT_FIELD_PATTERN.test(param.field)) return;
    const key = fieldKey(param.nodeId, param.field);
    if (seen.has(key)) return;
    seen.add(key);
    params.push(param);
  };

  // 1. Denoise slider on samplers/schedulers
  const denoiseNodes = graph.sortedNodeIds.filter((id) => {
    const node = graph.prompt[id];
    return (
      DENOISE_NODE_CLASSES.has(node.class_type) &&
      typeof node.inputs.denoise === "number" &&
      Number.isFinite(node.inputs.denoise)
    );
  });

  for (const nodeId of denoiseNodes) {
    const node = graph.prompt[nodeId];
    const value = Number(node.inputs.denoise);
    const clamped = Math.max(0, Math.min(1, value));
    const label =
      denoiseNodes.length > 1
        ? `${node._meta?.title || node.class_type} Denoise`
        : "Denoise";
    addParam({
      id: sanitizeParamId(nodeId, "denoise"),
      nodeId,
      field: "denoise",
      label,
      placement:
        category === "edit" || category === "erase" || category === "outpaint"
          ? "primary"
          : "advanced",
      type: "slider",
      defaultValue: clamped,
      min: 0,
      max: 1,
      step: 0.05,
    });
  }

  // 2. LoRA nodes: standard LoraLoader/LoraLoaderModelOnly + ComfyUI stack + rgthree Power Lora Loader
  type LoraEntry =
    | { nodeId: string; node: ComfyPromptNode; kind: "single" }
    | {
        nodeId: string;
        node: ComfyPromptNode;
        kind: "comfy_group" | "rgthree";
        rows: ComfyLoraStackItem[];
      };

  const loraEntries: LoraEntry[] = [];
  for (const nodeId of graph.sortedNodeIds) {
    const node = graph.prompt[nodeId];
    if (LORA_NODE_CLASSES.has(node.class_type)) {
      const hasName = typeof node.inputs.lora_name === "string";
      const hasStrength = isFiniteNumber(node.inputs.strength_model);
      if (hasName || hasStrength) {
        loraEntries.push({ nodeId, node, kind: "single" });
      }
    } else if (COMFY_LORA_STACK_CLASSES.has(node.class_type)) {
      const rows = parseComfyGroupLoraRows(node);
      if (rows !== null) {
        loraEntries.push({ nodeId, node, kind: "comfy_group", rows });
      }
    } else if (node.class_type === RGTHREE_LORA_CLASS) {
      const rows = parseRgthreeLoraRows(node);
      if (rows !== null) {
        loraEntries.push({ nodeId, node, kind: "rgthree", rows });
      }
    }
  }

  const loraTitleCounts = new Map<string, number>();
  if (loraEntries.length > 1) {
    for (const entry of loraEntries) {
      const baseTitle = entry.node._meta?.title?.trim() || "LoRA";
      loraTitleCounts.set(baseTitle, (loraTitleCounts.get(baseTitle) ?? 0) + 1);
    }
  }
  const loraTitleSeq = new Map<string, number>();

  for (const entry of loraEntries) {
    const { nodeId, node } = entry;
    let prefix = "LoRA";
    if (loraEntries.length > 1) {
      const baseTitle = node._meta?.title?.trim() || "LoRA";
      if ((loraTitleCounts.get(baseTitle) ?? 0) > 1) {
        const seq = (loraTitleSeq.get(baseTitle) ?? 0) + 1;
        loraTitleSeq.set(baseTitle, seq);
        prefix = `${baseTitle} ${seq}`;
      } else {
        prefix = baseTitle;
      }
    }

    if (entry.kind === "single") {
      if (typeof node.inputs.lora_name === "string") {
        const spec = extractObjectInfoFieldSpec(
          objectInfo,
          node.class_type,
          "lora_name",
        );
        const optionValues = new Set(spec?.options ?? []);
        if (node.inputs.lora_name.length > 0) {
          optionValues.add(node.inputs.lora_name);
        }
        addParam({
          id: sanitizeParamId(nodeId, "lora_name"),
          nodeId,
          field: "lora_name",
          label: prefix,
          placement: "primary",
          type: "picker",
          defaultValue: node.inputs.lora_name,
          options: Array.from(optionValues).map((value) => ({
            value,
            label: value,
          })),
          dynamicEnum: {
            classType: node.class_type,
            inputName: "lora_name",
          },
        });
      }

      if (isFiniteNumber(node.inputs.strength_model)) {
        const range = computeLoraStrengthRange([node.inputs.strength_model]);
        addParam({
          id: sanitizeParamId(nodeId, "strength_model"),
          nodeId,
          field: "strength_model",
          label: loraEntries.length > 1 ? `${prefix} Strength` : "LoRA Strength",
          placement: "primary",
          type: "slider",
          defaultValue: node.inputs.strength_model,
          min: range.min,
          max: range.max,
          step: range.step,
        });
      }
    } else {
      const range = computeLoraStrengthRange(entry.rows.map((r) => r.strength));
      addParam({
        id: sanitizeParamId(nodeId, "loras"),
        nodeId,
        field: "loras",
        label: prefix,
        placement: "primary",
        type: "lora_stack",
        format: entry.kind,
        defaultValue: JSON.stringify(entry.rows),
        min: range.min,
        max: range.max,
        step: range.step,
        ...(entry.kind === "comfy_group" ? { maxItems: 20 } : {}),
        dynamicEnum: {
          classType: "LoraLoaderModelOnly",
          inputName: "lora_name",
        },
      });
    }
  }

  // 3. Explicit HenjiccPSOption nodes (skip if already bound as prompt/seed/size source)
  for (const nodeId of graph.sortedNodeIds) {
    const node = graph.prompt[nodeId];
    if (node.class_type !== "HenjiccPSOption") continue;
    if (boundSpecialFields.has(fieldKey(nodeId, "control.value"))) continue;
    const param = buildParamFromPsOptionNode(nodeId, node);
    if (param) addParam(param);
  }

  // 4. Primitive* nodes connected to non-prompt / non-size / non-seed fields.
  // "a:b" ids are constants inside a subgraph; the workflow author did not surface them.
  for (const nodeId of graph.sortedNodeIds) {
    if (nodeId.includes(":")) continue;
    const node = graph.prompt[nodeId];
    if (!PRIMITIVE_CLASSES.has(node.class_type)) continue;
    const outEdges = graph.outgoing.get(nodeId) ?? [];
    if (outEdges.length === 0) continue;

    const valueField =
      "value" in node.inputs
        ? "value"
        : "string" in node.inputs
          ? "string"
          : "text" in node.inputs
            ? "text"
            : undefined;
    if (!valueField) continue;
    if (boundSpecialFields.has(fieldKey(nodeId, valueField))) continue;
    if (
      outEdges.some((edge) =>
        EXCLUDED_BATCH_COUNT_FIELD_PATTERN.test(edge.targetField),
      )
    ) {
      continue;
    }

    const firstTarget = outEdges[0];
    const targetNode = graph.prompt[firstTarget.targetNodeId];
    const label = node._meta?.title?.trim() || firstTarget.targetField;
    const param = buildParamFromNodeField(
      nodeId,
      node,
      valueField,
      "advanced",
      label,
      objectInfo,
      targetNode
        ? {
            classType: targetNode.class_type,
            inputName: firstTarget.targetField,
          }
        : undefined,
    );
    if (param) addParam(param);
  }

  // 5. Apply user hideNodes overrides (supports both node ID strings and { nodeId, field })
  const hideRules = (overrides?.hideNodes ?? [])
    .map(normalizeHideEntry)
    .filter((r): r is GraphAnalyzerHideNodeOverride => r !== null);
  const filtered = params.filter((param) => {
    return !hideRules.some(
      (rule) =>
        rule.nodeId === param.nodeId &&
        (rule.field === undefined || rule.field === param.field),
    );
  });

  // 6. Apply user showNodes overrides (supports label, placement, order, min, max, step)
  const showRules = (overrides?.showNodes ?? [])
    .map(normalizeShowEntry)
    .filter((r): r is GraphAnalyzerShowNodeOverride => r !== null);
  const paramOrders = new Map<string, number>();

  for (const rule of showRules) {
    const node = graph.prompt[rule.nodeId];
    if (!node) continue;

    if (rule.field) {
      const existingIdx = filtered.findIndex(
        (p) => p.nodeId === rule.nodeId && p.field === rule.field,
      );
      if (existingIdx >= 0) {
        filtered[existingIdx] = applyShowRuleToParam(filtered[existingIdx], rule);
        if (rule.order !== undefined) {
          paramOrders.set(fieldKey(rule.nodeId, rule.field), rule.order);
        }
        continue;
      }
      if (!(rule.field in node.inputs)) continue;
      const label =
        rule.label ||
        `${node._meta?.title?.trim() || node.class_type}: ${rule.field}`;
      const created = buildParamFromNodeField(
        rule.nodeId,
        node,
        rule.field,
        rule.placement ?? "advanced",
        label,
        objectInfo,
      );
      if (created) {
        filtered.push(applyShowRuleToParam(created, rule));
        if (rule.order !== undefined) {
          paramOrders.set(fieldKey(rule.nodeId, rule.field), rule.order);
        }
      }
    } else {
      let matchedExisting = false;
      for (let i = 0; i < filtered.length; i += 1) {
        if (filtered[i].nodeId !== rule.nodeId) continue;
        matchedExisting = true;
        if (rule.placement || rule.order !== undefined) {
          filtered[i] = applyShowRuleToParam(filtered[i], {
            ...rule,
            label: undefined,
          });
          if (rule.order !== undefined) {
            paramOrders.set(
              fieldKey(filtered[i].nodeId, filtered[i].field),
              rule.order,
            );
          }
        }
      }
      const fields = collectExposableNodeFields(
        rule.nodeId,
        node,
        boundSpecialFields,
      );
      for (const field of fields) {
        if (
          hideRules.some((h) => h.nodeId === rule.nodeId && h.field === field)
        ) {
          continue;
        }
        if (
          filtered.some((p) => p.nodeId === rule.nodeId && p.field === field)
        ) {
          continue;
        }
        const label = `${node._meta?.title?.trim() || node.class_type}: ${field}`;
        const created = buildParamFromNodeField(
          rule.nodeId,
          node,
          field,
          rule.placement ?? "advanced",
          label,
          objectInfo,
        );
        if (created) {
          filtered.push(
            applyShowRuleToParam(created, { ...rule, label: undefined }),
          );
          if (rule.order !== undefined) {
            paramOrders.set(fieldKey(rule.nodeId, field), rule.order);
          }
        }
      }
      if (!matchedExisting && fields.length === 0) continue;
    }
  }

  // 7. Sort params: ordered entries come first ascending by order; unordered keep original order.
  if (paramOrders.size > 0) {
    filtered.sort((a, b) => {
      const ordA = paramOrders.get(fieldKey(a.nodeId, a.field));
      const ordB = paramOrders.get(fieldKey(b.nodeId, b.field));
      const hasA = ordA !== undefined;
      const hasB = ordB !== undefined;
      if (hasA && hasB) return ordA - ordB;
      if (hasA) return -1;
      if (hasB) return 1;
      return 0;
    });
  }

  return filtered;
}

function readDynamicComboValue(
  inputs: Record<string, unknown>,
  subField: string,
): unknown {
  const dotted = inputs[`output_mode.${subField}`];
  if (dotted !== undefined) return dotted;
  const modeVal = inputs.output_mode;
  if (isPlainObject(modeVal) && modeVal[subField] !== undefined) {
    return modeVal[subField];
  }
  return inputs[subField];
}

function parseContractOutputNode(
  nodeId: string,
  node: ComfyPromptNode,
  fallbackRole: ComfyOutputRole,
  override?: GraphAnalyzerOutputRoleOverride,
): ComfyOutputBinding {
  const rawModeInput = node.inputs.output_mode;
  const modeFromInput = isPlainObject(rawModeInput)
    ? rawModeInput.output_mode
    : rawModeInput;
  const rawRole = override?.role ?? modeFromInput ?? node.inputs.role;
  const role: ComfyOutputRole =
    typeof rawRole === "string" &&
    VALID_OUTPUT_ROLES.has(rawRole as ComfyOutputRole)
      ? (rawRole as ComfyOutputRole)
      : fallbackRole;

  const rawLayerName =
    override?.layerName ?? readDynamicComboValue(node.inputs, "layer_name");
  const layerName =
    typeof rawLayerName === "string" && rawLayerName.trim().length > 0
      ? rawLayerName.trim()
      : undefined;

  const rawBlend =
    override?.blendMode ?? readDynamicComboValue(node.inputs, "blend_mode");
  const blendMode =
    typeof rawBlend === "string" &&
    VALID_BLEND_MODES.has(rawBlend as ComfyBlendMode)
      ? (rawBlend as ComfyBlendMode)
      : undefined;

  const rawOpacity =
    override?.opacity ?? readDynamicComboValue(node.inputs, "opacity");
  const opacity =
    typeof rawOpacity === "number" && Number.isFinite(rawOpacity)
      ? Math.max(0, Math.min(100, Math.round(rawOpacity)))
      : undefined;

  const rawPost =
    override?.postProcess ?? readDynamicComboValue(node.inputs, "post_process");
  const postProcess =
    typeof rawPost === "string" &&
    VALID_POST_PROCESS_MODES.has(rawPost as ComfyPostProcessMode)
      ? (rawPost as ComfyPostProcessMode)
      : undefined;

  return {
    nodeId,
    role,
    ...(layerName ? { layerName } : {}),
    ...(blendMode ? { blendMode } : {}),
    ...(opacity !== undefined ? { opacity } : {}),
    ...(postProcess ? { postProcess } : {}),
  };
}

function parseSuperLoaderMediaState(
  node: ComfyPromptNode | undefined,
): Record<string, unknown> | null {
  const raw = node?.inputs?.media;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function superLoaderSlotName(
  parsedMedia: Record<string, unknown> | null,
  slotIndex: number,
): string {
  const names = parsedMedia?._output_names;
  if (Array.isArray(names) && slotIndex < names.length) {
    const raw = names[slotIndex];
    if (typeof raw === "string") {
      return SUPER_OUTPUT_ALIASES[raw] ?? raw;
    }
  }
  return SUPER_OUTPUT_NAMES[slotIndex] ?? "";
}

function normalizeSupportedModes(
  raw: readonly ComfyWorkflowCategory[] | undefined,
): ComfyWorkflowCategory[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<ComfyWorkflowCategory>();
  const modes: ComfyWorkflowCategory[] = [];
  for (const item of raw) {
    if (VALID_CATEGORIES.has(item) && !seen.has(item)) {
      seen.add(item);
      modes.push(item);
    }
  }
  return modes.length > 0 ? modes : undefined;
}

function isSwitchClass(classType: string): boolean {
  return classType === "ComfySwitchNode" || /switch/i.test(classType);
}

function inferSupportedModes(
  graph: GraphIndex,
  inputs: ComfyWorkflowBinding["inputs"],
  category: ComfyWorkflowCategory,
  superLoaderId: string | undefined,
  parsedSuperMedia: Record<string, unknown> | null,
  overrideModes?: ComfyWorkflowCategory[],
): ComfyWorkflowCategory[] | undefined {
  const normalizedOverride = normalizeSupportedModes(overrideModes);
  if (normalizedOverride) return normalizedOverride;

  if (category !== "edit" || !inputs.prompt || !inputs.sourceImage) {
    return undefined;
  }

  if (superLoaderId) {
    for (const edge of graph.outgoing.get(superLoaderId) ?? []) {
      const slotName = superLoaderSlotName(parsedSuperMedia, edge.sourceSlot);
      const target = graph.prompt[edge.targetNodeId];
      if (target && slotName === "has_images" && isSwitchClass(target.class_type)) {
        return ["edit", "generate"];
      }
    }
  }

  for (const nodeId of graph.sortedNodeIds) {
    if (graph.prompt[nodeId].class_type !== "HenjiccQwenReferenceList") continue;
    for (const edge of graph.outgoing.get(nodeId) ?? []) {
      if (edge.sourceSlot !== 1) continue;
      const target = graph.prompt[edge.targetNodeId];
      if (target && isSwitchClass(target.class_type)) {
        return ["edit", "generate"];
      }
    }
  }

  return undefined;
}

function normalizeLayerInputOverrides(
  raw: GraphAnalyzerOverrides["layerInputs"],
): GraphAnalyzerLayerInputOverride[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  const result: GraphAnalyzerLayerInputOverride[] = [];
  for (const [nodeId, spec] of Object.entries(raw)) {
    const id = normalizeNodeId(nodeId);
    if (!id) continue;
    if (spec === true) {
      result.push({ nodeId: id, field: "image", required: true });
    } else if (typeof spec === "string" && spec.trim()) {
      result.push({ nodeId: id, label: spec.trim(), field: "image", required: true });
    } else if (isPlainObject(spec)) {
      result.push({
        nodeId: id,
        ...(typeof spec.id === "string" && spec.id.trim() ? { id: spec.id.trim() } : {}),
        ...(typeof spec.label === "string" && spec.label.trim()
          ? { label: spec.label.trim() }
          : {}),
        field:
          typeof spec.field === "string" && spec.field.trim()
            ? spec.field.trim()
            : "image",
        required: typeof spec.required === "boolean" ? spec.required : true,
      });
    }
  }
  return result;
}

function hasCustomOverrides(overrides?: GraphAnalyzerOverrides): boolean {
  if (!overrides) return false;
  const layerInputsCount = Array.isArray(overrides.layerInputs)
    ? overrides.layerInputs.length
    : isPlainObject(overrides.layerInputs)
      ? Object.keys(overrides.layerInputs).length
      : 0;
  return Boolean(
    overrides.category ||
      (overrides.supportedModes && overrides.supportedModes.length > 0) ||
      (overrides.showNodes && overrides.showNodes.length > 0) ||
      (overrides.hideNodes && overrides.hideNodes.length > 0) ||
      (overrides.outputRoles && Object.keys(overrides.outputRoles).length > 0) ||
      layerInputsCount > 0 ||
      overrides.cropStitch ||
      overrides.size,
  );
}

/**
 * Deterministic ComfyUI API prompt topology analyzer.
 * Supports both Henjicc contract nodes (`HenjiccSuperLoader`, `HenjiccResolutionBoard`,
 * `HenjiccLayerInput`, `HenjiccOutput`) and zero-modification vanilla ComfyUI graphs.
 */
export function analyzeComfyApiPrompt(
  prompt: ComfyApiPrompt,
  options: AnalyzeComfyPromptOptions = {},
): HenjiWorkflowPackage {
  if (isUiWorkflowJson(prompt)) {
    throw new Error(
      "ComfyUI UI workflow JSON detected (contains top-level nodes/links arrays). Please export the workflow in API format (Save API Format).",
    );
  }
  if (!isComfyApiPrompt(prompt)) {
    throw new Error(
      "Invalid ComfyUI API prompt JSON: expected a map of node IDs to { class_type, inputs }.",
    );
  }

  const graph = buildGraphIndex(prompt);
  const requirements = extractRequirements(graph);
  const overrides = options.overrides;

  // --- 1. Detect Henjicc contract nodes ---
  let hasContractNodes = false;
  let superLoaderId: string | undefined;
  let resolutionBoardId: string | undefined;
  const contractLayerIds: string[] = [];
  const contractOutputIds: string[] = [];

  for (const nodeId of graph.sortedNodeIds) {
    const cls = graph.prompt[nodeId].class_type;
    if (cls === "HenjiccSuperLoader" && !superLoaderId) {
      superLoaderId = nodeId;
      hasContractNodes = true;
    } else if (cls === "HenjiccResolutionBoard" && !resolutionBoardId) {
      resolutionBoardId = nodeId;
      hasContractNodes = true;
    } else if (cls === "HenjiccLayerInput") {
      contractLayerIds.push(nodeId);
      hasContractNodes = true;
    } else if (cls === "HenjiccOutput") {
      contractOutputIds.push(nodeId);
      hasContractNodes = true;
    } else if (cls === "HenjiccPSOption") {
      hasContractNodes = true;
    }
  }

  const inputs: ComfyWorkflowBinding["inputs"] = {};
  const layerBindings: ComfyLayerInputBinding[] = [];
  const layerNodeIds = new Set<string>();
  const usedLayerIds = new Set<string>();

  const registerLayer = (
    nodeId: string,
    field: string,
    label: string,
    required: boolean,
    explicitId?: string,
  ) => {
    let baseId = explicitId ? slugify(explicitId, `layer_${nodeId}`) : slugify(label, `layer_${nodeId}`);
    if (usedLayerIds.has(baseId)) {
      baseId = `${baseId}_${nodeId}`;
    }
    usedLayerIds.add(baseId);
    layerNodeIds.add(nodeId);
    layerBindings.push({ id: baseId, nodeId, field, label, required });
  };

  // Contract: HenjiccSuperLoader
  const superLoaderNode = superLoaderId ? graph.prompt[superLoaderId] : undefined;
  let parsedSuperMedia: Record<string, unknown> | null = null;
  if (superLoaderId && superLoaderNode) {
    const hasMultiFieldSchema =
      "prompt" in superLoaderNode.inputs ||
      "source_image" in superLoaderNode.inputs ||
      "mask_image" in superLoaderNode.inputs;
    const superMultiple =
      typeof superLoaderNode.inputs.multiple_of === "number" &&
      superLoaderNode.inputs.multiple_of > 0
        ? Math.round(superLoaderNode.inputs.multiple_of)
        : inferMultipleOf(graph, requirements);
    if (!hasMultiFieldSchema) {
      parsedSuperMedia = parseSuperLoaderMediaState(superLoaderNode);
      const outgoing = graph.outgoing.get(superLoaderId) ?? [];
      const connectedSlots = new Set(
        outgoing.map((edge) =>
          superLoaderSlotName(parsedSuperMedia, edge.sourceSlot),
        ),
      );
      const hasConnections = connectedSlots.size > 0;
      const usesMedia = !hasConnections || connectedSlots.has("media");
      const usesPrompt =
        !hasConnections || connectedSlots.has("prompt") || usesMedia;
      const usesPrimaryImage =
        !hasConnections || connectedSlots.has("primary_image") || usesMedia;
      const usesPrimaryMask =
        !hasConnections ||
        connectedSlots.has("primary_mask") ||
        connectedSlots.has("has_mask") ||
        Boolean(parsedSuperMedia?.mask_path);
      const usesPreset = !hasConnections || connectedSlots.has("preset");

      if (usesPrompt) {
        inputs.prompt = {
          nodeId: superLoaderId,
          field: "media",
          kind: "super_loader",
        };
      }
      if (usesPrimaryImage) {
        inputs.sourceImage = {
          nodeId: superLoaderId,
          field: "media",
          kind: "super_loader",
        };
      }
      if (usesPrimaryMask) {
        inputs.mask = {
          nodeId: superLoaderId,
          field: "media",
          kind: "super_loader",
          ...(parsedSuperMedia?.invert_mask === true ? { invert: true } : {}),
        };
      }
      if (usesMedia) {
        const profile = parsedSuperMedia?.profile;
        const maxRefs =
          profile === "qwen" ? 10 : profile === "general" ? 16 : 8;
        inputs.referenceImages = [
          {
            nodeId: superLoaderId,
            field: "media",
            kind: "super_loader",
            maxCount: maxRefs,
          },
        ];
      }
      if (usesPreset || resolutionBoardId) {
        inputs.size = {
          superLoaderNodeId: superLoaderId,
          multipleOf: superMultiple,
        };
      }
    } else {
      inputs.prompt = {
        nodeId: superLoaderId,
        field: "prompt",
        kind: "super_loader",
      };
      if ("negative_prompt" in superLoaderNode.inputs) {
        inputs.negativePrompt = {
          nodeId: superLoaderId,
          field: "negative_prompt",
        };
      }
      inputs.sourceImage = {
        nodeId: superLoaderId,
        field: "source_image" in superLoaderNode.inputs ? "source_image" : "image",
        kind: "super_loader",
      };
      inputs.mask = {
        nodeId: superLoaderId,
        field: "mask_image" in superLoaderNode.inputs ? "mask_image" : "mask",
        kind: "super_loader",
      };
      const rawMaxRefs = superLoaderNode.inputs.max_reference_images;
      inputs.referenceImages = [
        {
          nodeId: superLoaderId,
          field:
            "reference_images" in superLoaderNode.inputs
              ? "reference_images"
              : "ref_images",
          kind: "super_loader",
          maxCount:
            typeof rawMaxRefs === "number" && rawMaxRefs > 0
              ? Math.round(rawMaxRefs)
              : 8,
        },
      ];
      inputs.size = {
        superLoaderNodeId: superLoaderId,
        ...("width" in superLoaderNode.inputs
          ? { widthTarget: { nodeId: superLoaderId, field: "width" } }
          : {}),
        ...("height" in superLoaderNode.inputs
          ? { heightTarget: { nodeId: superLoaderId, field: "height" } }
          : {}),
        multipleOf: superMultiple,
      };
    }
  }

  // Contract: HenjiccResolutionBoard
  if (resolutionBoardId) {
    const boardNode = graph.prompt[resolutionBoardId];
    const parsedAlignment =
      typeof boardNode.inputs.alignment === "string" &&
      /^\d+$/.test(boardNode.inputs.alignment)
        ? Number(boardNode.inputs.alignment)
        : undefined;
    const profileGrid =
      boardNode.inputs.profile === "qwen21"
        ? 32
        : boardNode.inputs.profile === "general"
          ? 8
          : undefined;
    const boardMultiple =
      typeof boardNode.inputs.multiple_of === "number" &&
      boardNode.inputs.multiple_of > 0
        ? Math.round(boardNode.inputs.multiple_of)
        : parsedAlignment && parsedAlignment > 0
          ? Math.max(parsedAlignment, profileGrid === 32 ? 32 : parsedAlignment)
          : profileGrid ?? inputs.size?.multipleOf ?? inferMultipleOf(graph, requirements);
    const widthField =
      "target_width" in boardNode.inputs
        ? "target_width"
        : "width" in boardNode.inputs
          ? "width"
          : undefined;
    const heightField =
      "target_height" in boardNode.inputs
        ? "target_height"
        : "height" in boardNode.inputs
          ? "height"
          : undefined;
    inputs.size = {
      ...(inputs.size ?? { multipleOf: boardMultiple }),
      resolutionBoardNodeId: resolutionBoardId,
      multipleOf: boardMultiple,
      ...(!inputs.size?.widthTarget && widthField
        ? { widthTarget: { nodeId: resolutionBoardId, field: widthField } }
        : {}),
      ...(!inputs.size?.heightTarget && heightField
        ? { heightTarget: { nodeId: resolutionBoardId, field: heightField } }
        : {}),
      ...(typeof boardNode.inputs.min_side === "number"
        ? { minSide: boardNode.inputs.min_side }
        : {}),
      ...(typeof boardNode.inputs.max_side === "number"
        ? { maxSide: boardNode.inputs.max_side }
        : {}),
      ...(typeof boardNode.inputs.min_megapixels === "number" &&
      boardNode.inputs.min_megapixels > 0
        ? { minMegapixels: boardNode.inputs.min_megapixels }
        : {}),
      ...(typeof boardNode.inputs.megapixels === "number"
        ? { megapixels: boardNode.inputs.megapixels }
        : {}),
    };
  }

  // Contract: HenjiccLayerInput
  for (const nodeId of contractLayerIds) {
    const node = graph.prompt[nodeId];
    const field =
      "layer_image" in node.inputs ? "layer_image" : "image";
    const label =
      (typeof node.inputs.role_name === "string" &&
        node.inputs.role_name.trim()) ||
      (typeof node.inputs.label === "string" && node.inputs.label.trim()) ||
      node._meta?.title?.trim() ||
      `Layer ${nodeId}`;
    const required =
      typeof node.inputs.required === "boolean" ? node.inputs.required : false;
    registerLayer(nodeId, field, label, required);
  }

  // User layer input overrides
  for (const layerOverride of normalizeLayerInputOverrides(overrides?.layerInputs)) {
    const targetNode = graph.prompt[layerOverride.nodeId];
    if (!targetNode || layerNodeIds.has(layerOverride.nodeId)) {
      continue;
    }
    const label =
      layerOverride.label?.trim() ||
      targetNode._meta?.title?.trim() ||
      `Layer ${layerOverride.nodeId}`;
    registerLayer(
      layerOverride.nodeId,
      layerOverride.field ?? "image",
      label,
      layerOverride.required ?? true,
      layerOverride.id,
    );
  }

  if (layerBindings.length > 0) {
    inputs.layers = layerBindings;
  }

  // --- 2. Vanilla graph inference for unbound slots ---
  const inferredPrompts = inferPrompts(
    graph,
    inputs.prompt,
    inputs.negativePrompt,
  );
  if (inferredPrompts.prompt) inputs.prompt = inferredPrompts.prompt;
  if (inferredPrompts.negativePrompt) {
    inputs.negativePrompt = inferredPrompts.negativePrompt;
  }

  const inferredImages = inferImagesAndMasks(graph, layerNodeIds, {
    sourceImage: inputs.sourceImage,
    mask: inputs.mask,
    referenceImages: inputs.referenceImages,
  });
  if (inferredImages.sourceImage) inputs.sourceImage = inferredImages.sourceImage;
  if (inferredImages.mask) inputs.mask = inferredImages.mask;
  if (inferredImages.referenceImages) {
    inputs.referenceImages = inferredImages.referenceImages;
  }

  const inferredSize = inferSize(
    graph,
    requirements,
    inputs.size,
    overrides?.size,
  );
  if (inferredSize) inputs.size = inferredSize;

  const inferredSeeds = inferSeeds(graph);
  if (inferredSeeds) inputs.seeds = inferredSeeds;

  // --- 3. Category, supportedModes, outputs, curated params, cropStitch ---
  const category = inferCategory(
    graph,
    inputs,
    superLoaderNode,
    overrides?.category,
    overrides?.outputRoles,
  );
  const supportedModes = inferSupportedModes(
    graph,
    inputs,
    category,
    superLoaderId,
    parsedSuperMedia,
    overrides?.supportedModes,
  );

  const defaultContractOutputRole: ComfyOutputRole =
    category === "layer_decomposition"
      ? "layer_stack"
      : category === "edit" || category === "erase" || category === "outpaint"
        ? "edit_result"
        : "generated_layer";

  const outputs: ComfyOutputBinding[] =
    contractOutputIds.length > 0
      ? contractOutputIds.map((nodeId) =>
          parseContractOutputNode(
            nodeId,
            graph.prompt[nodeId],
            defaultContractOutputRole,
            overrides?.outputRoles?.[nodeId],
          ),
        )
      : inferVanillaOutputs(graph, category, overrides?.outputRoles);

  // Track fields already bound to prompt/size/seeds so Primitive* param discovery skips them.
  const boundSpecialFields = new Set<string>();
  if (inputs.prompt) {
    boundSpecialFields.add(fieldKey(inputs.prompt.nodeId, inputs.prompt.field));
  }
  if (inputs.negativePrompt) {
    boundSpecialFields.add(
      fieldKey(inputs.negativePrompt.nodeId, inputs.negativePrompt.field),
    );
  }
  if (inputs.size?.widthTarget) {
    boundSpecialFields.add(
      fieldKey(inputs.size.widthTarget.nodeId, inputs.size.widthTarget.field),
    );
  }
  if (inputs.size?.heightTarget) {
    boundSpecialFields.add(
      fieldKey(inputs.size.heightTarget.nodeId, inputs.size.heightTarget.field),
    );
  }
  for (const seed of inputs.seeds ?? []) {
    boundSpecialFields.add(fieldKey(seed.nodeId, seed.field));
  }

  const params = inferCuratedParams(
    graph,
    category,
    boundSpecialFields,
    overrides,
    options.objectInfo,
  );

  const disableDefaultCropStitch =
    category === "layer_decomposition" ||
    category === "outpaint" ||
    (outputs.length > 0 &&
      outputs.every((o) => o.role === "svg_vector" || o.role === "layer_stack"));
  if (inputs.prompt) {
    const promptNode = graph.prompt[inputs.prompt.nodeId];
    const rawText = promptNode?.inputs?.[inputs.prompt.field];
    const isEmptyDefault =
      typeof rawText === "string" && rawText.trim().length === 0;
    const title = String(promptNode?._meta?.title ?? "");
    const titleOptional = /\boptional\b|可选/i.test(title);
    const allLayerStack =
      outputs.length > 0 && outputs.every((o) => o.role === "layer_stack");
    if (
      isEmptyDefault &&
      (titleOptional || allLayerStack || category === "layer_decomposition")
    ) {
      inputs.prompt = { ...inputs.prompt, optional: true };
    }
  }
  const cropStitch: ComfyCropStitchConfig = overrides?.cropStitch ?? {
    enabled:
      !disableDefaultCropStitch &&
      (category === "erase" ||
        (category === "edit" && Boolean(inputs.mask || inputs.sourceImage))),
    contextPaddingRatio: 0.35,
    minPaddingPx: 64,
  };

  const binding: ComfyWorkflowBinding = {
    inputs,
    params,
    outputs,
    cropStitch,
  };

  const bindingSource: HenjiWorkflowPackage["bindingSource"] =
    hasCustomOverrides(overrides)
      ? "custom"
      : hasContractNodes
        ? "contract_nodes"
        : "auto";

  const contentHash = canonicalWorkflowHash(prompt, binding);
  const id = options.id?.trim() || `wf_${contentHash.slice(0, 12)}`;
  const name =
    overrides?.name?.trim() || options.name?.trim() || "ComfyUI Workflow";

  return {
    schemaVersion: HENJI_BRIDGE_SCHEMA_VERSION,
    id,
    name,
    revision: options.revision ?? 1,
    updatedAt: options.updatedAt ?? new Date().toISOString(),
    contentHash,
    category,
    ...(supportedModes ? { supportedModes } : {}),
    bindingSource,
    prompt,
    uiWorkflow: options.uiWorkflow ?? null,
    binding,
    requirements,
  };
}

export type ComfyOutputMediaKind = "image" | "video" | "audio" | "3d" | "none";

export type ComfyIncompatibilityReason =
  | "empty"
  | "video_output"
  | "audio_output"
  | "3d_output"
  | "no_image_output";

export interface PsCompatibilityResult {
  compatible: boolean;
  mediaKind: ComfyOutputMediaKind;
  reason: ComfyIncompatibilityReason | null;
  nonImageNodeIds: string[];
  imageOutputCount: number;
}

function classifyNonImageNodeByObjectInfo(
  classType: string,
  objectInfo?: Record<string, unknown>,
): "video" | "audio" | "3d" | null {
  if (!isPlainObject(objectInfo)) return null;
  const def = objectInfo[classType];
  if (!isPlainObject(def) || def.output_node !== true) return null;
  const inputDef = isPlainObject(def.input) ? def.input : null;
  if (!inputDef) return null;

  const seenTypes = new Set<string>();
  for (const bucketKey of ["required", "optional"] as const) {
    const bucket = inputDef[bucketKey];
    if (!isPlainObject(bucket)) continue;
    for (const spec of Object.values(bucket)) {
      if (!Array.isArray(spec) || spec.length === 0) continue;
      if (typeof spec[0] === "string" && spec[0]) {
        seenTypes.add(spec[0].toUpperCase());
      }
    }
  }

  if (seenTypes.has("VIDEO")) return "video";
  if (seenTypes.has("AUDIO")) return "audio";
  if (
    seenTypes.has("MESH") ||
    seenTypes.has("VOXEL") ||
    seenTypes.has("SPLAT") ||
    seenTypes.has("FILE_3D") ||
    seenTypes.has("3D")
  ) {
    return "3d";
  }
  return null;
}

function classifyNonImageOutputNode(
  graph: GraphIndex,
  nodeId: string,
  objectInfo?: Record<string, unknown>,
): "video" | "audio" | "3d" | null {
  const node = graph.prompt[nodeId];
  if (!node) return null;
  const cls = node.class_type;
  if (cls === "HenjiccOutput" || ALL_VANILLA_OUTPUT_CLASSES.has(cls)) {
    return null;
  }

  const hasOutgoing = (graph.outgoing.get(nodeId) ?? []).length > 0;
  if (cls === "CreateVideo" || cls === "HenjiccH3VideoOutput") {
    return hasOutgoing ? null : "video";
  }
  if (cls === "HenjiccAudioMix") {
    return hasOutgoing ? null : "audio";
  }

  if (VIDEO_OUTPUT_CLASSES.has(cls) || VIDEO_OUTPUT_PATTERN.test(cls)) {
    return "video";
  }
  if (AUDIO_OUTPUT_CLASSES.has(cls) || AUDIO_OUTPUT_PATTERN.test(cls)) {
    return "audio";
  }
  if (MODEL3D_OUTPUT_CLASSES.has(cls) || MODEL3D_OUTPUT_PATTERN.test(cls)) {
    return "3d";
  }

  return classifyNonImageNodeByObjectInfo(cls, objectInfo);
}

/**
 * Determines whether a ComfyUI API prompt produces Photoshop-compatible image/mask
 * outputs or should be blocked from importing/syncing (video, audio, 3D, or no image output).
 */
export function assessPsCompatibility(
  prompt: ComfyApiPrompt,
  options: {
    overrides?: GraphAnalyzerOverrides;
    objectInfo?: Record<string, unknown>;
  } = {},
): PsCompatibilityResult {
  if (!isComfyApiPrompt(prompt)) {
    return {
      compatible: false,
      mediaKind: "none",
      reason: "empty",
      nonImageNodeIds: [],
      imageOutputCount: 0,
    };
  }

  const graph = buildGraphIndex(prompt);
  const overrides = options.overrides;
  const contractOutputIds = graph.sortedNodeIds.filter(
    (id) => graph.prompt[id].class_type === "HenjiccOutput",
  );
  const explicitRoleIds = Object.keys(overrides?.outputRoles ?? {}).filter((id) =>
    Boolean(graph.prompt[id]),
  );

  if (contractOutputIds.length > 0 || explicitRoleIds.length > 0) {
    return {
      compatible: true,
      mediaKind: "image",
      reason: null,
      nonImageNodeIds: [],
      imageOutputCount: Math.max(contractOutputIds.length, explicitRoleIds.length),
    };
  }

  const nonImageKinds = new Set<"video" | "audio" | "3d">();
  const nonImageNodeIds: string[] = [];
  for (const nodeId of graph.sortedNodeIds) {
    const kind = classifyNonImageOutputNode(graph, nodeId, options.objectInfo);
    if (kind) {
      nonImageKinds.add(kind);
      nonImageNodeIds.push(nodeId);
    }
  }

  if (nonImageKinds.size > 0) {
    const primaryKind: "video" | "audio" | "3d" = nonImageKinds.has("video")
      ? "video"
      : nonImageKinds.has("audio")
        ? "audio"
        : "3d";
    return {
      compatible: false,
      mediaKind: primaryKind,
      reason: `${primaryKind}_output`,
      nonImageNodeIds,
      imageOutputCount: 0,
    };
  }

  const vanillaOutputs = inferVanillaOutputs(
    graph,
    "generate",
    overrides?.outputRoles,
  );
  if (vanillaOutputs.length === 0) {
    return {
      compatible: false,
      mediaKind: "none",
      reason: "no_image_output",
      nonImageNodeIds: [],
      imageOutputCount: 0,
    };
  }

  return {
    compatible: true,
    mediaKind: "image",
    reason: null,
    nonImageNodeIds: [],
    imageOutputCount: vanillaOutputs.length,
  };
}
