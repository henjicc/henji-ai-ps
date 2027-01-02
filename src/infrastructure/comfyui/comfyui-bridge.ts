import type { CancelCheck, GenPayload } from "../../core/types";
import {
  comfyModelOverrideKey,
  type ComfyApiPrompt,
  type ComfyBlendMode,
  type ComfyCapabilities,
  type ComfyLiveTaskState,
  type ComfyLoraStackItem,
  type ComfyOutputArtifact,
  type ComfyOutputBinding,
  type ComfyOutputRole,
  type ComfyParamBinding,
  type ComfyPostProcessMode,
  type ComfyPreflightMissingNodesBySource,
  type ComfyPreflightResult,
  type ComfyPromptNode,
  type ComfySizeInputBinding,
  type HenjiWorkflowPackage,
} from "../../core/types/comfyui";
import { t } from "../../i18n";
import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";
import {
  emitTaskDiagnosticPatch,
  emitTaskTraceEvent,
  extractTaskErrorPatch,
} from "../../core/types/task-diagnostic";
import { sanitizeLogValue } from "../ai-sdk/logger";
import {
  ComfyClientError,
  ComfyUiClient,
  createHistoryError,
  normalizeComfyBaseUrl,
  type ComfyConnectionConfig,
  type ComfyHistoryEntry,
  type ComfyRemoteFileRef,
  type ComfyUploadMedia,
} from "./client";
import {
  COMFY_LORA_FIELD_RE,
  extractPromptRequirements,
  RGTHREE_LORA_CLASS,
  RGTHREE_LORA_FIELD_RE,
} from "./graph-analyzer";
import { computeComfyEndpointFingerprint } from "./hash";
import { toComfyModelId } from "./workflow-to-model";

export interface ComfyExecutionRequest {
  workflow: HenjiWorkflowPackage;
  payload: GenPayload;
  requestId: string;
  config: ComfyConnectionConfig;
  sourceMedia?: ComfyUploadMedia;
  maskMedia?: ComfyUploadMedia;
  referenceMedia?: ComfyUploadMedia[];
  layerMedia?: Record<string, ComfyUploadMedia>;
  preflight?: ComfyPreflightResult;
  modelOverrides?: Record<string, string>;
  runPreflight?: boolean;
  capabilities?: ComfyCapabilities;
  /** Rewrites terminal SaveImage nodes to PreviewImage on runtime prompt copies (default true). */
  avoidOutputPollution?: boolean;
  seedGenerator?: () => number;
  isCancelled?: CancelCheck;
  onPending?: (checkpoint: GenerationCheckpoint) => Promise<void>;
  onLiveUpdate?: (state: ComfyLiveTaskState) => void;
  timeoutMs?: number;
}

export interface ComfyExecutionResult {
  promptId: string;
  resultUrls: string[];
  outputs: ComfyOutputArtifact[];
}

export interface ComfyResumeRequest {
  checkpoint: GenerationCheckpoint;
  config: ComfyConnectionConfig;
  requestId?: string;
  capabilities?: ComfyCapabilities;
  isCancelled?: CancelCheck;
  onLiveUpdate?: (state: ComfyLiveTaskState) => void;
  timeoutMs?: number;
}

export interface CompileRuntimePromptInput {
  workflow: HenjiWorkflowPackage;
  payload: GenPayload;
  uploadedSourcePath?: string;
  uploadedMaskPath?: string;
  uploadedReferencePaths?: string[];
  uploadedLayerPaths?: Record<string, string>;
  preflight?: ComfyPreflightResult;
  modelOverrides?: Record<string, string>;
  avoidOutputPollution?: boolean;
  seedGenerator?: () => number;
}

interface CollectedOutputItem {
  nodeId: string;
  role: ComfyOutputRole;
  layerName?: string;
  blendMode?: ComfyBlendMode;
  opacity?: number;
  postProcess?: ComfyPostProcessMode;
  format?: "png" | "svg";
  hasAlpha?: boolean;
  width?: number;
  height?: number;
  remoteFile: {
    filename: string;
    subfolder: string;
    type: "temp" | "output" | "input";
  };
}

const VALID_ROLES = new Set<ComfyOutputRole>([
  "edit_result",
  "generated_layer",
  "rgba_cutout",
  "ps_mask",
  "ps_selection",
  "layer_stack",
  "svg_vector",
]);

const VALID_BLENDS = new Set<ComfyBlendMode>([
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

const VALID_POST_PROCESS = new Set<ComfyPostProcessMode>([
  "auto",
  "align_and_blend",
  "pixel_exact",
  "raw",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPromptLink(value: unknown): boolean {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const [rawNodeId, rawSlot] = value;
  return (
    (typeof rawNodeId === "string" || typeof rawNodeId === "number") &&
    typeof rawSlot === "number" &&
    Number.isInteger(rawSlot) &&
    rawSlot >= 0
  );
}

export function parseLoraStackItems(raw: unknown): ComfyLoraStackItem[] | null {
  if (typeof raw !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const items: ComfyLoraStackItem[] = [];
  for (const entry of parsed) {
    if (
      !isPlainObject(entry) ||
      typeof entry.name !== "string" ||
      typeof entry.strength !== "number" ||
      !Number.isFinite(entry.strength) ||
      typeof entry.enabled !== "boolean"
    ) {
      return null;
    }
    items.push({
      name: entry.name,
      strength: entry.strength,
      enabled: entry.enabled,
    });
  }
  return items;
}

function clampParamNumber(value: number, param: ComfyParamBinding): number {
  let clamped = value;
  if (param.min !== undefined) clamped = Math.max(param.min, clamped);
  if (param.max !== undefined) clamped = Math.min(param.max, clamped);
  return clamped;
}

function isPsOptionIntegerSlider(
  node: ComfyPromptNode,
  field: string,
): boolean {
  if (node.class_type !== "HenjiccPSOption" || field !== "control.value") {
    return false;
  }
  if ("control.integer" in node.inputs) {
    return Boolean(node.inputs["control.integer"]);
  }
  if (isPlainObject(node.inputs.control)) {
    return Boolean(node.inputs.control.integer);
  }
  return false;
}

function writeLoraStackToNode(
  node: ComfyPromptNode,
  param: ComfyParamBinding,
  raw: unknown,
  options: {
    pathRemaps?: Record<string, string>;
  } = {},
): void {
  const format = param.format;
  if (format !== "comfy_group" && format !== "rgthree") return;

  let items = parseLoraStackItems(raw);
  if (items === null) {
    items = parseLoraStackItems(param.defaultValue);
  }
  if (items === null) {
    return;
  }

  if (param.maxItems !== undefined && param.maxItems > 0) {
    items = items.slice(0, param.maxItems);
  }

  const remaps = options.pathRemaps;

  if (format === "comfy_group") {
    if (isPromptLink(node.inputs.loras)) return;

    const linkedIndices = new Set<number>();
    const existingNamesByIdx: Array<{ idx: number; name: string }> = [];
    const existingKeys: string[] = [];

    for (const [key, val] of Object.entries(node.inputs)) {
      const match = COMFY_LORA_FIELD_RE.exec(key);
      if (!match) continue;
      const idx = Number(match[1]);
      const prop = match[2];
      existingKeys.push(key);
      if (isPromptLink(val)) {
        linkedIndices.add(idx);
      } else if (
        prop === "lora_name" &&
        typeof val === "string" &&
        val.trim().length > 0
      ) {
        existingNamesByIdx.push({ idx, name: val });
      }
    }
    existingNamesByIdx.sort((a, b) => a.idx - b.idx);

    const defaultItems = parseLoraStackItems(param.defaultValue) ?? [];
    const fallbackName =
      existingNamesByIdx[0]?.name ??
      defaultItems.find((it) => it.name.trim().length > 0)?.name ??
      param.options?.find((opt) => opt.value.trim().length > 0)?.value ??
      "";

    for (const key of existingKeys) {
      const match = COMFY_LORA_FIELD_RE.exec(key);
      if (!match) continue;
      const idx = Number(match[1]);
      if (linkedIndices.has(idx) || isPromptLink(node.inputs[key])) continue;
      delete node.inputs[key];
    }

    const nextFreeIdx = (start: number): number => {
      let idx = start;
      while (linkedIndices.has(idx)) idx += 1;
      return idx;
    };

    const validItems = items.filter((it) => it.name.trim().length > 0);
    if (validItems.length === 0) {
      const idx = nextFreeIdx(0);
      node.inputs[`loras.${idx}.lora_name`] = remaps?.[fallbackName] ?? fallbackName;
      node.inputs[`loras.${idx}.strength`] = clampParamNumber(0, param);
      node.inputs[`loras.${idx}.enabled`] = false;
      return;
    }

    let slot = 0;
    for (const item of validItems) {
      const idx = nextFreeIdx(slot);
      slot = idx + 1;
      node.inputs[`loras.${idx}.lora_name`] = remaps?.[item.name] ?? item.name;
      node.inputs[`loras.${idx}.strength`] = clampParamNumber(item.strength, param);
      node.inputs[`loras.${idx}.enabled`] = item.enabled;
    }
    return;
  }

  // format === "rgthree"
  const origEntries: Array<{
    idx: number;
    lora: string;
    strength: number;
    strengthTwo?: number;
  }> = [];
  const linkedKeys = new Set<string>();
  const existingKeys: string[] = [];

  for (const [key, val] of Object.entries(node.inputs)) {
    const match = RGTHREE_LORA_FIELD_RE.exec(key);
    if (!match) continue;
    existingKeys.push(key);
    if (isPromptLink(val)) {
      linkedKeys.add(key);
      continue;
    }
    if (isPlainObject(val) && typeof val.lora === "string") {
      origEntries.push({
        idx: Number(match[1]),
        lora: val.lora,
        strength:
          typeof val.strength === "number" && Number.isFinite(val.strength)
            ? val.strength
            : 1,
        ...(typeof val.strengthTwo === "number" &&
        Number.isFinite(val.strengthTwo)
          ? { strengthTwo: val.strengthTwo }
          : {}),
      });
    }
  }
  origEntries.sort((a, b) => a.idx - b.idx);

  for (const key of existingKeys) {
    if (linkedKeys.has(key)) continue;
    delete node.inputs[key];
  }

  const validItems = items.filter(
    (it) => it.name.trim().length > 0 && it.name !== "None",
  );
  const usedOrig = new Set<number>();
  let slot = 1;
  for (const item of validItems) {
    while (linkedKeys.has(`lora_${slot}`)) {
      slot += 1;
    }
    const clampedStrength = clampParamNumber(item.strength, param);
    const mappedName = remaps?.[item.name] ?? item.name;

    let preservedStrengthTwo: number | undefined;
    for (let j = 0; j < origEntries.length; j += 1) {
      if (usedOrig.has(j)) continue;
      const orig = origEntries[j];
      if (
        (orig.lora === item.name || orig.lora === mappedName) &&
        Math.abs(orig.strength - clampedStrength) < 1e-9
      ) {
        usedOrig.add(j);
        preservedStrengthTwo = orig.strengthTwo;
        break;
      }
    }

    node.inputs[`lora_${slot}`] = {
      on: item.enabled,
      lora: mappedName,
      strength: clampedStrength,
      ...(preservedStrengthTwo !== undefined
        ? { strengthTwo: preservedStrengthTwo }
        : {}),
    };
    slot += 1;
  }
}

export function applyUserParamsToPrompt(
  prompt: ComfyApiPrompt,
  params: readonly ComfyParamBinding[],
  userParams: Record<string, unknown>,
  options: {
    modelOverrides?: Record<string, string>;
    pathRemaps?: Record<string, string>;
  } = {},
): void {
  const { modelOverrides, pathRemaps } = options;
  for (const param of params) {
    const raw = userParams[param.id];
    if (raw === undefined) continue;
    const node = prompt[param.nodeId];
    if (!node) continue;

    if (param.type === "lora_stack") {
      writeLoraStackToNode(node, param, raw, { pathRemaps });
      continue;
    }

    const useNestedPsOption =
      node.class_type === "HenjiccPSOption" &&
      param.field === "control.value" &&
      !("control.value" in node.inputs) &&
      isPlainObject(node.inputs.control);

    const existingVal = useNestedPsOption
      ? (node.inputs.control as Record<string, unknown>).value
      : node.inputs[param.field];
    if (isPromptLink(existingVal)) continue;

    const writeField = (val: unknown) => {
      if (useNestedPsOption) {
        (node.inputs.control as Record<string, unknown>).value = val;
      } else {
        node.inputs[param.field] = val;
      }
    };

    if (param.type === "toggle") {
      writeField(Boolean(raw));
    } else if (param.type === "slider" || param.type === "number") {
      const num = Number(raw);
      if (Number.isFinite(num)) {
        let clamped = clampParamNumber(num, param);
        if (isPsOptionIntegerSlider(node, param.field)) {
          clamped = Math.round(clamped);
        }
        writeField(clamped);
      }
    } else {
      let strVal = String(raw);
      const ovKey = comfyModelOverrideKey(node.class_type, param.field, strVal);
      if (modelOverrides?.[ovKey]) {
        strVal = modelOverrides[ovKey];
      }
      if (pathRemaps?.[strVal] !== undefined) {
        strVal = pathRemaps[strVal];
      }
      writeField(strVal);
    }
  }
}

export function buildEffectivePackageForPreflight(
  workflow: HenjiWorkflowPackage,
  options: {
    modelOverrides?: Record<string, string>;
    userParams?: Record<string, unknown>;
  } = {},
): {
  effectivePkg: HenjiWorkflowPackage;
  originalRequestedByEffectiveKey: Map<string, string>;
} {
  const overrides = options.modelOverrides;
  const userParams = options.userParams;
  const hasOverrides = Boolean(overrides && Object.keys(overrides).length > 0);
  const hasUserParams = Boolean(
    userParams && Object.keys(userParams).length > 0,
  );
  const originalRequestedByEffectiveKey = new Map<string, string>();
  if (!hasOverrides && !hasUserParams) {
    return { effectivePkg: workflow, originalRequestedByEffectiveKey };
  }

  const cloned = JSON.parse(JSON.stringify(workflow)) as HenjiWorkflowPackage;

  if (hasOverrides && overrides) {
    for (const node of Object.values(cloned.prompt)) {
      if (node.class_type === RGTHREE_LORA_CLASS) {
        for (const [field, value] of Object.entries(node.inputs)) {
          if (!RGTHREE_LORA_FIELD_RE.test(field) || !isPlainObject(value)) continue;
          if (typeof value.lora !== "string") continue;
          const key = comfyModelOverrideKey(
            node.class_type,
            `${field}.lora`,
            value.lora,
          );
          if (overrides[key]) {
            originalRequestedByEffectiveKey.set(
              comfyModelOverrideKey(
                node.class_type,
                `${field}.lora`,
                overrides[key],
              ),
              value.lora,
            );
            value.lora = overrides[key];
          }
        }
        continue;
      }
      for (const [field, value] of Object.entries(node.inputs)) {
        if (typeof value !== "string") continue;
        const key = comfyModelOverrideKey(node.class_type, field, value);
        if (overrides[key]) {
          originalRequestedByEffectiveKey.set(
            comfyModelOverrideKey(node.class_type, field, overrides[key]),
            value,
          );
          node.inputs[field] = overrides[key];
        }
      }
    }
  }

  if (hasUserParams && userParams) {
    applyUserParamsToPrompt(cloned.prompt, cloned.binding.params, userParams, {
      modelOverrides: overrides,
    });
  }

  cloned.requirements = extractPromptRequirements(cloned.prompt);
  return { effectivePkg: cloned, originalRequestedByEffectiveKey };
}

type MissingNodeSourceKind = "core" | "henjicc" | "thirdParty";

function classifyCnrId(raw: string): MissingNodeSourceKind | null {
  const norm = raw.trim().toLowerCase();
  if (!norm) return null;
  if (norm === "comfy-core") return "core";
  if (norm === "comfyui-henjicc") return "henjicc";
  return "thirdParty";
}

function collectUiWorkflowCnrIds(
  uiWorkflow: Record<string, unknown> | null | undefined,
): Map<string, string> {
  const out = new Map<string, string>();
  if (!isPlainObject(uiWorkflow)) return out;

  const visited = new Set<unknown>();
  const collectNodes = (rawNodes: unknown): void => {
    if (!Array.isArray(rawNodes)) return;
    for (const item of rawNodes) {
      if (!isPlainObject(item)) continue;
      const nodeType = typeof item.type === "string" ? item.type.trim() : "";
      if (!nodeType || out.has(nodeType)) continue;
      const props = isPlainObject(item.properties) ? item.properties : null;
      const cnrId =
        props && typeof props.cnr_id === "string" ? props.cnr_id.trim() : "";
      if (cnrId) {
        out.set(nodeType, cnrId);
      }
    }
  };

  const visitGraph = (graph: unknown): void => {
    if (!isPlainObject(graph) || visited.has(graph)) return;
    visited.add(graph);
    collectNodes(graph.nodes);

    const defs = isPlainObject(graph.definitions) ? graph.definitions : null;
    const subgraphs = defs?.subgraphs;
    if (Array.isArray(subgraphs)) {
      for (const sg of subgraphs) {
        visitGraph(sg);
      }
    } else if (isPlainObject(subgraphs)) {
      for (const sg of Object.values(subgraphs)) {
        visitGraph(sg);
      }
    }
  };

  visitGraph(uiWorkflow);
  return out;
}

export function classifyMissingComfyNodes(
  missingNodes: readonly string[],
  pkg: Pick<HenjiWorkflowPackage, "id" | "prompt" | "uiWorkflow">,
): ComfyPreflightMissingNodesBySource {
  const result: ComfyPreflightMissingNodesBySource = {
    core: [],
    henjicc: [],
    thirdParty: [],
  };
  if (missingNodes.length === 0) return result;

  const promptCnrByClass = new Map<string, string>();
  for (const node of Object.values(pkg.prompt)) {
    if (!node || typeof node.class_type !== "string") continue;
    if (promptCnrByClass.has(node.class_type)) continue;
    const cnrId =
      isPlainObject(node._meta) && typeof node._meta.cnr_id === "string"
        ? node._meta.cnr_id.trim()
        : "";
    if (cnrId) {
      promptCnrByClass.set(node.class_type, cnrId);
    }
  }

  const uiCnrByClass = collectUiWorkflowCnrIds(pkg.uiWorkflow);
  const isOfficialTemplate = pkg.id.startsWith("henji_");
  const seen = new Set<string>();

  for (const rawCls of missingNodes) {
    const cls = rawCls.trim();
    if (!cls || seen.has(cls)) continue;
    seen.add(cls);

    const fromPrompt = promptCnrByClass.get(cls);
    const promptSource = fromPrompt ? classifyCnrId(fromPrompt) : null;
    if (promptSource) {
      result[promptSource].push(cls);
      continue;
    }

    const fromUi = uiCnrByClass.get(cls);
    const uiSource = fromUi ? classifyCnrId(fromUi) : null;
    if (uiSource) {
      result[uiSource].push(cls);
      continue;
    }

    if (cls.startsWith("Henjicc")) {
      result.henjicc.push(cls);
    } else if (isOfficialTemplate) {
      result.core.push(cls);
    } else {
      result.thirdParty.push(cls);
    }
  }

  return result;
}

export function enrichPreflightMissingNodes(
  preflight: ComfyPreflightResult,
  pkg: Pick<HenjiWorkflowPackage, "id" | "prompt" | "uiWorkflow">,
  comfyuiVersion?: string,
): ComfyPreflightResult {
  if (preflight.missingNodes.length === 0) {
    return preflight;
  }
  const missingNodesBySource =
    preflight.missingNodesBySource ??
    classifyMissingComfyNodes(preflight.missingNodes, pkg);
  const resolvedVersion =
    (typeof preflight.comfyuiVersion === "string" &&
      preflight.comfyuiVersion.trim()) ||
    (typeof comfyuiVersion === "string" && comfyuiVersion.trim()) ||
    "";
  return {
    ...preflight,
    missingNodesBySource,
    ...(resolvedVersion ? { comfyuiVersion: resolvedVersion } : {}),
  };
}

export function formatPreflightMissingNodeFixes(
  preflight: Pick<
    ComfyPreflightResult,
    "missingNodesBySource" | "comfyuiVersion"
  >,
): string[] {
  const bySource = preflight.missingNodesBySource;
  if (!bySource) return [];
  const fixes: string[] = [];
  if (bySource.core.length > 0) {
    const version = (preflight.comfyuiVersion ?? "").trim().replace(/^v/i, "");
    fixes.push(
      version
        ? t("comfy_preflight_fix_core_with_version", { version })
        : t("comfy_preflight_fix_core"),
    );
  }
  if (bySource.henjicc.length > 0) {
    fixes.push(t("comfy_preflight_fix_henjicc"));
  }
  if (bySource.thirdParty.length > 0) {
    fixes.push(t("comfy_preflight_fix_third_party"));
  }
  return fixes;
}

export function formatPreflightBlockMessage(preflight: ComfyPreflightResult): string {
  const parts: string[] = [];
  if (preflight.missingNodes.length > 0) {
    parts.push(
      t("comfy_preflight_missing_nodes", {
        nodes: preflight.missingNodes.join(", "),
      }),
    );
    parts.push(...formatPreflightMissingNodeFixes(preflight));
  }
  if (preflight.missingModels.length > 0) {
    parts.push(
      t("comfy_preflight_missing_models", {
        models: preflight.missingModels.map((m) => m.requested).join(", "),
      }),
    );
  }
  return parts.length > 0 ? parts.join(" · ") : t("comfy_preflight_failed");
}

function defaultSeedGenerator(): number {
  return Math.floor(Math.random() * 0x7ffffffe) + 1;
}

function snapDimension(value: number, size: ComfySizeInputBinding): number {
  const step = Math.max(1, Math.round(size.multipleOf || 8));
  let result = Math.max(step, Math.round(value / step) * step);
  if (size.minSide !== undefined && size.minSide > 0) {
    result = Math.max(Math.ceil(size.minSide / step) * step, result);
  }
  if (size.maxSide !== undefined && size.maxSide > 0) {
    result = Math.min(Math.floor(size.maxSide / step) * step, result);
  }
  return Math.max(step, result);
}

function composeRgbaWithAlphaMask(
  source: Extract<ComfyUploadMedia, { kind: "raw" }>,
  mask: Extract<ComfyUploadMedia, { kind: "raw" }>,
  invert = false,
): Extract<ComfyUploadMedia, { kind: "raw" }> | null {
  if (
    source.width !== mask.width ||
    source.height !== mask.height ||
    mask.channels !== 1 ||
    (source.channels !== 3 && source.channels !== 4)
  ) {
    return null;
  }
  const pixelCount = source.width * source.height;
  const rgba = new Uint8Array(pixelCount * 4);
  const srcStride = source.channels;
  for (let i = 0; i < pixelCount; i += 1) {
    const srcOffset = i * srcStride;
    const dstOffset = i * 4;
    rgba[dstOffset] = source.pixels[srcOffset];
    rgba[dstOffset + 1] = source.pixels[srcOffset + 1];
    rgba[dstOffset + 2] = source.pixels[srcOffset + 2];
    const maskGray = mask.pixels[i];
    // ComfyUI LoadImage derives mask = 1.0 - (alpha / 255), so white mask (255) -> alpha 0.
    rgba[dstOffset + 3] = invert ? maskGray : 255 - maskGray;
  }
  return {
    kind: "raw",
    pixels: rgba,
    width: source.width,
    height: source.height,
    channels: 4,
  };
}

/** `LoadImage` reads its mask from alpha, so a grayscale upload would yield an empty mask. */
function maskToAlphaMedia(
  mask: ComfyUploadMedia,
  invert?: boolean,
): ComfyUploadMedia {
  if (mask.kind !== "raw" || mask.channels !== 1) return mask;
  const blank = {
    kind: "raw",
    pixels: new Uint8Array(mask.width * mask.height * 3),
    width: mask.width,
    height: mask.height,
    channels: 3,
  } as const;
  return composeRgbaWithAlphaMask(blank, mask, invert) ?? mask;
}

function isNativeSuperLoaderNode(node: ComfyApiPrompt[string] | undefined): boolean {
  return Boolean(
    node &&
      node.class_type === "HenjiccSuperLoader" &&
      typeof node.inputs.media === "string",
  );
}

function buildHenjiccMediaStateJson(
  existingMediaRaw: string,
  options: {
    sourcePath?: string;
    refPaths: readonly string[];
    maskPath?: string;
    invertMask?: boolean;
    promptText?: string;
    width?: number;
    height?: number;
    taskMode?: "auto" | "generate" | "edit" | "erase";
  },
): string {
  let base: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(existingMediaRaw) as unknown;
    if (isPlainObject(parsed)) {
      base = parsed;
    }
  } catch {
    base = {};
  }

  const profile =
    typeof base.profile === "string" && base.profile.trim().length > 0
      ? base.profile
      : "general";

  const items: Array<{ id: string; path: string; soundtrack: boolean }> = [];
  if (options.sourcePath) {
    items.push({ id: "ps_source", path: options.sourcePath, soundtrack: false });
  }
  for (let i = 0; i < options.refPaths.length; i += 1) {
    const refPath = options.refPaths[i];
    if (!refPath) continue;
    items.push({ id: `ps_ref_${i + 1}`, path: refPath, soundtrack: false });
  }

  const templatePromptFallback = Array.isArray(base.prompt)
    ? base.prompt.filter((part): part is string => typeof part === "string" && part.length > 0)
    : [];
  const state: Record<string, unknown> = {
    version: 1,
    profile,
    items,
    prompt:
      typeof options.promptText === "string" && options.promptText.trim().length > 0
        ? [options.promptText]
        : templatePromptFallback,
  };

  // Preserve compact UI output mapping and reference format so ComfyUI-Henjicc's
  // prepare_media_prompt and prompt compiler stay faithful when executing.
  if (Array.isArray(base._output_names)) {
    state._output_names = base._output_names;
  }
  if (typeof base.ref_format === "string" && base.ref_format.trim().length > 0) {
    state.ref_format = base.ref_format;
  }

  if (options.maskPath) {
    state.mask_path = options.maskPath;
    if (options.invertMask !== undefined) {
      state.invert_mask = Boolean(options.invertMask);
    }
  }

  if (options.taskMode) {
    state.task_mode = options.taskMode;
  }

  if (
    typeof options.width === "number" &&
    typeof options.height === "number" &&
    options.width > 0 &&
    options.height > 0
  ) {
    state.preset = {
      name: "PS",
      width: Math.max(8, Math.min(8192, Math.round(options.width))),
      height: Math.max(8, Math.min(8192, Math.round(options.height))),
    };
  }

  return JSON.stringify(state);
}

/**
 * Pure runtime prompt compiler: clones `workflow.prompt`, applies preflight
 * remaps, injects uploaded media paths, prompts, dimensions, seeds, and user
 * parameters, and optionally rewrites terminal `SaveImage` to `PreviewImage`.
 */
export function compileRuntimePrompt(
  input: CompileRuntimePromptInput,
): ComfyApiPrompt {
  const { workflow, payload } = input;
  const compiled = JSON.parse(JSON.stringify(workflow.prompt)) as ComfyApiPrompt;

  // 0. Apply user-persisted model overrides before preflight pathRemaps
  const overrides = input.modelOverrides;
  if (overrides && Object.keys(overrides).length > 0) {
    for (const node of Object.values(compiled)) {
      for (const [field, value] of Object.entries(node.inputs)) {
        if (typeof value !== "string") continue;
        const key = comfyModelOverrideKey(node.class_type, field, value);
        if (overrides[key]) {
          node.inputs[field] = overrides[key];
        }
      }
    }
  }

  // 1. Apply preflight pathRemaps across all string inputs (including rgthree lora_N.lora)
  const remaps = input.preflight?.pathRemaps;
  if (remaps && Object.keys(remaps).length > 0) {
    for (const node of Object.values(compiled)) {
      for (const [field, value] of Object.entries(node.inputs)) {
        if (typeof value === "string" && remaps[value] !== undefined) {
          node.inputs[field] = remaps[value];
        } else if (
          node.class_type === RGTHREE_LORA_CLASS &&
          RGTHREE_LORA_FIELD_RE.test(field) &&
          isPlainObject(value) &&
          typeof value.lora === "string" &&
          remaps[value.lora] !== undefined
        ) {
          value.lora = remaps[value.lora];
        }
      }
    }
  }

  const { inputs, params, outputs } = workflow.binding;
  const refPaths = input.uploadedReferencePaths ?? [];

  // Pre-compute snapped size once so both native HenjiccSuperLoader and standard nodes share it.
  const hasPayloadSize =
    inputs.size !== undefined &&
    typeof payload.width === "number" &&
    typeof payload.height === "number" &&
    payload.width > 0 &&
    payload.height > 0;
  const snappedWidth =
    hasPayloadSize && inputs.size
      ? snapDimension(payload.width as number, inputs.size)
      : undefined;
  const snappedHeight =
    hasPayloadSize && inputs.size
      ? snapDimension(payload.height as number, inputs.size)
      : undefined;

  // 1b. Native ComfyUI-Henjicc HenjiccSuperLoader (`inputs.media` JSON contract)
  const superLoaderNodeIds = new Set<string>();
  for (const candidateId of [
    inputs.sourceImage?.kind === "super_loader" ? inputs.sourceImage.nodeId : undefined,
    inputs.mask?.kind === "super_loader" ? inputs.mask.nodeId : undefined,
    inputs.prompt?.kind === "super_loader" ? inputs.prompt.nodeId : undefined,
    inputs.size?.superLoaderNodeId,
    ...(inputs.referenceImages ?? [])
      .filter((r) => r.kind === "super_loader")
      .map((r) => r.nodeId),
  ]) {
    if (candidateId && isNativeSuperLoaderNode(compiled[candidateId])) {
      superLoaderNodeIds.add(candidateId);
    }
  }

  for (const nodeId of superLoaderNodeIds) {
    const node = compiled[nodeId];
    const refBinding = (inputs.referenceImages ?? []).find(
      (r) => r.kind === "super_loader" && r.nodeId === nodeId,
    );
    const maxRefs = refBinding?.maxCount ?? refPaths.length;
    const slicedRefs = refPaths.slice(0, maxRefs);
    const explicitTaskMode = payload._comfyTaskMode;
    const taskMode =
      explicitTaskMode === "auto" ||
      explicitTaskMode === "generate" ||
      explicitTaskMode === "edit" ||
      explicitTaskMode === "erase"
        ? explicitTaskMode
        : payload._comfyIsEditMode === true
          ? ("edit" as const)
          : payload._comfyIsEditMode === false
            ? ("generate" as const)
            : undefined;
    node.inputs.media = buildHenjiccMediaStateJson(String(node.inputs.media), {
      sourcePath:
        inputs.sourceImage?.nodeId === nodeId ? input.uploadedSourcePath : undefined,
      refPaths: slicedRefs,
      maskPath:
        inputs.mask?.nodeId === nodeId ? input.uploadedMaskPath : undefined,
      invertMask:
        inputs.mask?.nodeId === nodeId ? inputs.mask.invert : undefined,
      promptText:
        (inputs.prompt?.nodeId === nodeId || !inputs.prompt) &&
        typeof payload.prompt === "string"
          ? payload.prompt
          : undefined,
      width: inputs.size?.superLoaderNodeId === nodeId ? snappedWidth : undefined,
      height: inputs.size?.superLoaderNodeId === nodeId ? snappedHeight : undefined,
      taskMode,
    });
  }

  // 2. Inject source image
  if (
    inputs.sourceImage &&
    input.uploadedSourcePath &&
    !(
      inputs.sourceImage.field === "media" &&
      superLoaderNodeIds.has(inputs.sourceImage.nodeId)
    )
  ) {
    const node = compiled[inputs.sourceImage.nodeId];
    if (node) {
      node.inputs[inputs.sourceImage.field] = input.uploadedSourcePath;
    }
  }

  // 3. Inject mask (skip overwriting source node when sharing load_image_alpha)
  if (
    inputs.mask &&
    input.uploadedMaskPath &&
    !(inputs.mask.field === "media" && superLoaderNodeIds.has(inputs.mask.nodeId))
  ) {
    const sharesSourceNode =
      inputs.mask.kind === "load_image_alpha" &&
      inputs.sourceImage?.nodeId === inputs.mask.nodeId;
    if (!sharesSourceNode) {
      const node = compiled[inputs.mask.nodeId];
      if (node) {
        node.inputs[inputs.mask.field] = input.uploadedMaskPath;
      }
    }
  }

  // 4. Inject reference images
  if (inputs.referenceImages && refPaths.length > 0) {
    let refCursor = 0;
    for (const refBinding of inputs.referenceImages) {
      const node = compiled[refBinding.nodeId];
      if (!node) continue;
      if (refBinding.field === "media" && superLoaderNodeIds.has(refBinding.nodeId)) {
        const limit = refBinding.maxCount ?? refPaths.length;
        refCursor += Math.min(limit, Math.max(0, refPaths.length - refCursor));
        continue;
      }
      if (refBinding.kind === "super_loader") {
        const limit = refBinding.maxCount ?? refPaths.length;
        const slice = refPaths.slice(refCursor, refCursor + limit);
        refCursor += slice.length;
        node.inputs[refBinding.field] = Array.isArray(node.inputs[refBinding.field])
          ? slice
          : JSON.stringify(slice);
      } else if (refCursor < refPaths.length) {
        node.inputs[refBinding.field] = refPaths[refCursor];
        refCursor += 1;
      }
    }
  }

  // 5. Inject layer inputs
  const layerPaths = input.uploadedLayerPaths ?? {};
  for (const layer of inputs.layers ?? []) {
    const uploadedPath = layerPaths[layer.id];
    if (!uploadedPath) {
      if (layer.required) {
        throw new ComfyClientError(
          "protocol_error",
          `Missing required ComfyUI layer input: ${layer.label}`,
        );
      }
      continue;
    }
    const node = compiled[layer.nodeId];
    if (node) {
      node.inputs[layer.field] = uploadedPath;
    }
  }

  // 6. Inject prompt & negativePrompt (a blank prompt keeps the workflow's own text)
  if (
    inputs.prompt &&
    typeof payload.prompt === "string" &&
    payload.prompt.trim() &&
    !(inputs.prompt.field === "media" && superLoaderNodeIds.has(inputs.prompt.nodeId))
  ) {
    const node = compiled[inputs.prompt.nodeId];
    if (node) {
      node.inputs[inputs.prompt.field] = payload.prompt;
    }
  }
  if (inputs.negativePrompt && typeof payload.negativePrompt === "string") {
    const node = compiled[inputs.negativePrompt.nodeId];
    if (node) {
      node.inputs[inputs.negativePrompt.field] = payload.negativePrompt;
    }
  }

  // 7. Inject size targets
  if (inputs.size && snappedWidth !== undefined && snappedHeight !== undefined) {
    if (inputs.size.widthTarget) {
      const node = compiled[inputs.size.widthTarget.nodeId];
      if (node) node.inputs[inputs.size.widthTarget.field] = snappedWidth;
    }
    if (inputs.size.heightTarget) {
      const node = compiled[inputs.size.heightTarget.nodeId];
      if (node) node.inputs[inputs.size.heightTarget.field] = snappedHeight;
    }
    if (
      inputs.size.superLoaderNodeId &&
      !superLoaderNodeIds.has(inputs.size.superLoaderNodeId)
    ) {
      const node = compiled[inputs.size.superLoaderNodeId];
      if (node) {
        if ("width" in node.inputs) node.inputs.width = snappedWidth;
        if ("height" in node.inputs) node.inputs.height = snappedHeight;
      }
    }
    if (inputs.size.resolutionBoardNodeId) {
      const node = compiled[inputs.size.resolutionBoardNodeId];
      if (node) {
        if ("target_width" in node.inputs) node.inputs.target_width = snappedWidth;
        else if ("width" in node.inputs) node.inputs.width = snappedWidth;
        if ("target_height" in node.inputs) node.inputs.target_height = snappedHeight;
        else if ("height" in node.inputs) node.inputs.height = snappedHeight;
        // When preset is not linked from SuperLoader, force custom mode so width/height take effect.
        if (
          "mode" in node.inputs &&
          !Array.isArray(node.inputs.preset)
        ) {
          node.inputs.mode = "custom";
        }
      }
    }
    if (inputs.size.referenceSizeTarget) {
      const refTarget = inputs.size.referenceSizeTarget;
      const node = compiled[refTarget.nodeId];
      if (node && refTarget.field in node.inputs) {
        if (refTarget.kind === "megapixels") {
          const mp = Math.round(((snappedWidth * snappedHeight) / 1_000_000) * 100) / 100;
          node.inputs[refTarget.field] = Math.min(4.2, Math.max(0.4, mp));
        } else if (refTarget.kind === "largest_size") {
          const step = Math.max(16, inputs.size.multipleOf || 16);
          const edge = Math.max(512, Math.min(1024, Math.max(snappedWidth, snappedHeight)));
          node.inputs[refTarget.field] = Math.round(edge / step) * step;
        } else if (refTarget.kind === "resolution_edge") {
          const step = Math.max(32, inputs.size.multipleOf || 32);
          const edge = Math.round(Math.sqrt(snappedWidth * snappedHeight) / step) * step;
          node.inputs[refTarget.field] = Math.max(512, Math.min(4096, edge));
        }
      }
    }
  }

  // 8. Inject randomized seeds
  const nextSeed = input.seedGenerator ?? defaultSeedGenerator;
  for (const seedBinding of inputs.seeds ?? []) {
    if (seedBinding.mode !== "randomize") continue;
    const node = compiled[seedBinding.nodeId];
    if (node) {
      node.inputs[seedBinding.field] = nextSeed();
    }
  }

  // 9. Inject curated user params
  const userParams = isPlainObject(payload._comfyParams)
    ? payload._comfyParams
    : {};
  applyUserParamsToPrompt(compiled, params, userParams, {
    modelOverrides: overrides,
    pathRemaps: remaps,
  });

  // 10. Optional output folder pollution guard (SaveImage -> PreviewImage)
  if (input.avoidOutputPollution !== false) {
    const outputIds = new Set(outputs.map((o) => o.nodeId));
    for (const nodeId of outputIds) {
      const node = compiled[nodeId];
      if (!node || node.class_type !== "SaveImage") continue;
      node.class_type = "PreviewImage";
      delete node.inputs.filename_prefix;
    }
  }

  return compiled;
}

function normalizeRemoteType(
  raw: unknown,
): "temp" | "output" | "input" {
  return raw === "temp" || raw === "input" ? raw : "output";
}

function parseStructuredHenjiccOutput(
  nodeId: string,
  entry: Record<string, unknown>,
  bindingFallback?: ComfyOutputBinding,
): CollectedOutputItem | null {
  const filename =
    typeof entry.filename === "string" && entry.filename.trim()
      ? entry.filename.trim()
      : "";
  if (!filename) return null;

  const subfolder =
    typeof entry.subfolder === "string"
      ? entry.subfolder.replace(/\\/g, "/")
      : "";
  const type = normalizeRemoteType(entry.type);

  const rawRole = entry.role ?? entry.output_mode ?? bindingFallback?.role;
  const role: ComfyOutputRole =
    typeof rawRole === "string" && VALID_ROLES.has(rawRole as ComfyOutputRole)
      ? (rawRole as ComfyOutputRole)
      : "generated_layer";

  const layerName = [
    entry.layerName,
    entry.layer_name,
    bindingFallback?.layerName,
  ]
    .find((v): v is string => typeof v === "string" && v.trim().length > 0)
    ?.trim();

  const rawBlend =
    entry.blendMode ?? entry.blend_mode ?? bindingFallback?.blendMode;
  const blendMode =
    typeof rawBlend === "string" && VALID_BLENDS.has(rawBlend as ComfyBlendMode)
      ? (rawBlend as ComfyBlendMode)
      : undefined;

  const rawOpacity = entry.opacity ?? bindingFallback?.opacity;
  const opacity =
    typeof rawOpacity === "number" && Number.isFinite(rawOpacity)
      ? Math.max(0, Math.min(100, rawOpacity))
      : undefined;

  const rawPost =
    entry.postProcess ?? entry.post_process ?? bindingFallback?.postProcess;
  const postProcess =
    typeof rawPost === "string" &&
    VALID_POST_PROCESS.has(rawPost as ComfyPostProcessMode)
      ? (rawPost as ComfyPostProcessMode)
      : undefined;

  const width =
    typeof entry.width === "number" && entry.width > 0
      ? Math.round(entry.width)
      : undefined;
  const height =
    typeof entry.height === "number" && entry.height > 0
      ? Math.round(entry.height)
      : undefined;
  const format: "png" | "svg" | undefined =
    entry.format === "svg" ||
    role === "svg_vector" ||
    filename.toLowerCase().endsWith(".svg")
      ? "svg"
      : entry.format === "png"
        ? "png"
        : undefined;
  const hasAlpha =
    typeof entry.hasAlpha === "boolean"
      ? entry.hasAlpha
      : format === "svg"
        ? true
        : undefined;

  return {
    nodeId,
    role,
    ...(layerName ? { layerName } : {}),
    ...(blendMode ? { blendMode } : {}),
    ...(opacity !== undefined ? { opacity } : {}),
    ...(postProcess ? { postProcess } : {}),
    ...(format ? { format } : {}),
    ...(hasAlpha !== undefined ? { hasAlpha } : {}),
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    remoteFile: { filename, subfolder, type },
  };
}

/**
 * Extracts structured output items from a completed ComfyUI `/history/{promptId}`
 * entry, preferring `henjicc_outputs` metadata emitted by `HenjiccOutput` nodes
 * before falling back to `binding.outputs` mapped onto vanilla `images`/`gifs`.
 */
export function collectOutputsFromHistory(
  history: ComfyHistoryEntry,
  outputBindings: readonly ComfyOutputBinding[],
): CollectedOutputItem[] {
  const historyOutputs = history.outputs ?? {};
  const bindingByNode = new Map<string, ComfyOutputBinding>(
    outputBindings.map((b) => [b.nodeId, b]),
  );

  // 1. Prefer structured `henjicc_outputs` when present
  const structured: CollectedOutputItem[] = [];
  const orderedNodeIds = [
    ...outputBindings.map((b) => b.nodeId),
    ...Object.keys(historyOutputs).filter((id) => !bindingByNode.has(id)).sort(),
  ];
  const visitedStructured = new Set<string>();

  for (const nodeId of orderedNodeIds) {
    if (visitedStructured.has(nodeId)) continue;
    visitedStructured.add(nodeId);
    const nodeOut = historyOutputs[nodeId];
    if (!nodeOut || !Array.isArray(nodeOut.henjicc_outputs)) continue;
    const fallback = bindingByNode.get(nodeId);
    for (const raw of nodeOut.henjicc_outputs) {
      if (!isPlainObject(raw)) continue;
      const item = parseStructuredHenjiccOutput(nodeId, raw, fallback);
      if (item) structured.push(item);
    }
  }

  if (structured.length > 0) return structured;

  const collectNodeOutputFiles = (
    nodeOut: Record<string, unknown>,
  ): Array<{ filename?: unknown; subfolder?: unknown; type?: unknown }> => [
    ...(Array.isArray(nodeOut.images) ? nodeOut.images : []),
    ...(Array.isArray(nodeOut.gifs) ? nodeOut.gifs : []),
    ...(Array.isArray(nodeOut.svgs) ? nodeOut.svgs : []),
  ];

  // 2. Fallback: map declared `outputBindings` onto vanilla `images` / `gifs` / `svgs`
  const mapped: CollectedOutputItem[] = [];
  for (const binding of outputBindings) {
    const nodeOut = historyOutputs[binding.nodeId];
    if (!nodeOut) continue;
    const files = collectNodeOutputFiles(nodeOut as Record<string, unknown>);
    for (const file of files) {
      if (!file || typeof file.filename !== "string" || !file.filename) continue;
      const isSvg =
        binding.role === "svg_vector" ||
        file.filename.toLowerCase().endsWith(".svg");
      mapped.push({
        nodeId: binding.nodeId,
        role: binding.role,
        ...(binding.layerName ? { layerName: binding.layerName } : {}),
        ...(binding.blendMode ? { blendMode: binding.blendMode } : {}),
        ...(binding.opacity !== undefined ? { opacity: binding.opacity } : {}),
        ...(binding.postProcess ? { postProcess: binding.postProcess } : {}),
        ...(isSvg ? { format: "svg", hasAlpha: true } : {}),
        remoteFile: {
          filename: file.filename,
          subfolder:
            typeof file.subfolder === "string"
              ? file.subfolder.replace(/\\/g, "/")
              : "",
          type: normalizeRemoteType(file.type),
        },
      });
    }
  }

  if (mapped.length > 0) return mapped;

  // 3. Final fallback: collect any `images` / `gifs` / `svgs` across all history output nodes
  const fallbackAll: CollectedOutputItem[] = [];
  for (const nodeId of Object.keys(historyOutputs).sort()) {
    const nodeOut = historyOutputs[nodeId];
    if (!nodeOut) continue;
    const files = collectNodeOutputFiles(nodeOut as Record<string, unknown>);
    for (const file of files) {
      if (!file || typeof file.filename !== "string" || !file.filename) continue;
      const isSvg = file.filename.toLowerCase().endsWith(".svg");
      fallbackAll.push({
        nodeId,
        role: isSvg ? "svg_vector" : "generated_layer",
        ...(isSvg ? { format: "svg", hasAlpha: true } : {}),
        remoteFile: {
          filename: file.filename,
          subfolder:
            typeof file.subfolder === "string"
              ? file.subfolder.replace(/\\/g, "/")
              : "",
          type: normalizeRemoteType(file.type),
        },
      });
    }
  }

  return fallbackAll;
}

function serializeOutputBindings(
  outputs: readonly ComfyOutputBinding[],
): Array<Record<string, string | number>> {
  return outputs.map((o) => ({
    nodeId: o.nodeId,
    role: o.role,
    ...(o.layerName ? { layerName: o.layerName } : {}),
    ...(o.blendMode ? { blendMode: o.blendMode } : {}),
    ...(o.opacity !== undefined ? { opacity: o.opacity } : {}),
    ...(o.postProcess ? { postProcess: o.postProcess } : {}),
  }));
}

function parseCheckpointOutputBindings(raw: unknown): ComfyOutputBinding[] {
  if (!Array.isArray(raw)) return [];
  const result: ComfyOutputBinding[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const nodeId = typeof item.nodeId === "string" ? item.nodeId : "";
    const role = item.role;
    if (!nodeId || typeof role !== "string" || !VALID_ROLES.has(role as ComfyOutputRole)) {
      continue;
    }
    const layerName =
      typeof item.layerName === "string" && item.layerName.trim()
        ? item.layerName.trim()
        : undefined;
    const blendMode =
      typeof item.blendMode === "string" &&
      VALID_BLENDS.has(item.blendMode as ComfyBlendMode)
        ? (item.blendMode as ComfyBlendMode)
        : undefined;
    const opacity =
      typeof item.opacity === "number" && Number.isFinite(item.opacity)
        ? item.opacity
        : undefined;
    const postProcess =
      typeof item.postProcess === "string" &&
      VALID_POST_PROCESS.has(item.postProcess as ComfyPostProcessMode)
        ? (item.postProcess as ComfyPostProcessMode)
        : undefined;
    result.push({
      nodeId,
      role: role as ComfyOutputRole,
      ...(layerName ? { layerName } : {}),
      ...(blendMode ? { blendMode } : {}),
      ...(opacity !== undefined ? { opacity } : {}),
      ...(postProcess ? { postProcess } : {}),
    });
  }
  return result;
}

function buildNodeTitleMap(prompt: ComfyApiPrompt): Record<string, string> {
  const titles: Record<string, string> = {};
  for (const [nodeId, node] of Object.entries(prompt)) {
    titles[nodeId] = node._meta?.title?.trim() || node.class_type;
  }
  return titles;
}

function buildNodeClassMap(prompt: ComfyApiPrompt): Record<string, string> {
  const classes: Record<string, string> = {};
  for (const [nodeId, node] of Object.entries(prompt)) {
    classes[nodeId] = node.class_type;
  }
  return classes;
}

function isHistoryCompleteForResume(entry: ComfyHistoryEntry): boolean {
  if (entry.status?.status_str === "error") return true;
  if (entry.status?.completed === true) return true;
  if (entry.status?.status_str === "success") return true;
  return Boolean(
    entry.outputs &&
      Object.keys(entry.outputs).length > 0 &&
      entry.status?.completed !== false,
  );
}

function extractQueuePromptIds(entries: unknown[][]): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (Array.isArray(entry) && typeof entry[1] === "string") {
      ids.add(entry[1]);
    }
  }
  return ids;
}

const HEAVY_MODEL_INPUT_FIELDS = new Set([
  "ckpt_name",
  "unet_name",
  "clip_name",
  "clip_name1",
  "clip_name2",
  "clip_name3",
]);

const HEAVY_MODEL_CLASS_PATTERN =
  /(?:unet|checkpoint|diffusion|gguf|nunchaku|clip|text.?encode)/i;

export interface ComfyExecutedWorkflowSignature {
  workflowId: string;
  heavyModels: Set<string>;
}

function normalizeModelBasename(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/\\/g, "/");
  if (!cleaned) return "";
  const slash = cleaned.lastIndexOf("/");
  return (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).toLowerCase();
}

/**
 * Extracts normalized basenames of multi-GB diffusion / LLM encoder weights
 * from a resolved ComfyUI prompt. Intentionally excludes small VAEs (~250MB)
 * and LoRAs so switching between unrelated large models (e.g. Krea 2 -> Anima)
 * still unloads VRAM cleanly while shared heavy weights (e.g. Qwen 2.1 <-> Cutout
 * / Ideogram 4.6, Z-Image <-> 2K Upscaler) stay hot in ComfyUI Smart Memory.
 */
export function extractHeavyModelWeights(prompt: ComfyApiPrompt): Set<string> {
  const weights = new Set<string>();
  for (const node of Object.values(prompt)) {
    if (!node || typeof node !== "object" || !node.inputs) continue;
    const isHeavyClass = HEAVY_MODEL_CLASS_PATTERN.test(node.class_type ?? "");
    for (const [field, value] of Object.entries(node.inputs)) {
      if (typeof value !== "string" || !value.trim()) continue;
      if (
        HEAVY_MODEL_INPUT_FIELDS.has(field) ||
        (field === "model_name" && isHeavyClass)
      ) {
        const base = normalizeModelBasename(value);
        if (base) weights.add(base);
      }
    }
  }
  return weights;
}

export function shouldFreeVramOnWorkflowSwitch(
  previous: ComfyExecutedWorkflowSignature | undefined,
  next: ComfyExecutedWorkflowSignature,
): boolean {
  if (!previous || previous.heavyModels.size === 0) {
    return false;
  }
  if (
    previous.workflowId === next.workflowId &&
    previous.heavyModels.size === next.heavyModels.size &&
    Array.from(previous.heavyModels).every((m) => next.heavyModels.has(m))
  ) {
    return false;
  }
  for (const model of next.heavyModels) {
    if (previous.heavyModels.has(model)) {
      return false;
    }
  }
  return true;
}

function resolveEffectivePromptModels(
  workflow: HenjiWorkflowPackage,
  modelOverrides?: Record<string, string>,
  preflight?: ComfyPreflightResult,
): ComfyApiPrompt {
  const hasOverrides =
    modelOverrides !== undefined && Object.keys(modelOverrides).length > 0;
  const remaps = preflight?.pathRemaps;
  const hasRemaps = remaps !== undefined && Object.keys(remaps).length > 0;
  if (!hasOverrides && !hasRemaps) {
    return workflow.prompt;
  }
  const cloned = JSON.parse(JSON.stringify(workflow.prompt)) as ComfyApiPrompt;
  for (const node of Object.values(cloned)) {
    for (const [field, value] of Object.entries(node.inputs)) {
      if (typeof value !== "string") continue;
      let resolved = value;
      if (hasOverrides) {
        const key = comfyModelOverrideKey(node.class_type, field, resolved);
        if (modelOverrides[key]) {
          resolved = modelOverrides[key];
        }
      }
      if (hasRemaps && remaps[resolved] !== undefined) {
        resolved = remaps[resolved];
      }
      node.inputs[field] = resolved;
    }
  }
  return cloned;
}

const DEFAULT_FREE_SETTLE_MS = 120;
const DEFAULT_CANCEL_TIMEOUT_MS = 5_000;

export class ComfyUiGenerationBridge {
  private readonly client: ComfyUiClient;
  private readonly freeSettleMs: number;
  private readonly lastExecutedByEndpoint = new Map<
    string,
    ComfyExecutedWorkflowSignature
  >();

  constructor(options: { client?: ComfyUiClient; freeSettleMs?: number } = {}) {
    this.client = options.client ?? new ComfyUiClient();
    this.freeSettleMs = options.freeSettleMs ?? DEFAULT_FREE_SETTLE_MS;
  }

  getClient(): ComfyUiClient {
    return this.client;
  }

  clearEndpointExecutionHistory(baseUrl?: string): void {
    if (!baseUrl) {
      this.lastExecutedByEndpoint.clear();
      return;
    }
    try {
      this.lastExecutedByEndpoint.delete(normalizeComfyBaseUrl(baseUrl));
    } catch {
      // Ignore malformed URLs during cleanup.
    }
  }

  private assertNotCancelled(isCancelled?: CancelCheck): void {
    if (isCancelled?.()) {
      throw new ComfyClientError("cancelled", "ComfyUI task cancelled");
    }
  }

  private async cancelServerPromptSafely(
    config: ComfyConnectionConfig,
    promptId: string,
    caps: ComfyCapabilities | undefined,
    logLabel: string,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.client.cancelPrompt(config, promptId, caps, {
          timeoutMs: DEFAULT_CANCEL_TIMEOUT_MS,
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, DEFAULT_CANCEL_TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      console.warn(`[ComfyUiBridge] ${logLabel}`, sanitizeLogValue(err));
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async downloadCollectedOutputs(
    config: ComfyConnectionConfig,
    items: CollectedOutputItem[],
    isCancelled?: CancelCheck,
    onLiveUpdate?: (state: ComfyLiveTaskState) => void,
    caps?: ComfyCapabilities,
    requestId?: string,
  ): Promise<{ resultUrls: string[]; outputs: ComfyOutputArtifact[] }> {
    if (items.length === 0) {
      throw new ComfyClientError(
        "protocol_error",
        "ComfyUI execution completed without producing any output images",
      );
    }

    const downloadStart = Date.now();
    let totalBytes = 0;
    let firstWidth: number | undefined;
    let firstHeight: number | undefined;
    onLiveUpdate?.({ phase: "downloading", stage: "downloading", progress: 96 });

    const resultUrls: string[] = new Array(items.length);
    const outputs: ComfyOutputArtifact[] = new Array(items.length);
    const concurrency = Math.min(3, items.length);
    let nextIndex = 0;

    const downloadWorker = async () => {
      while (true) {
        const i = nextIndex;
        if (i >= items.length) return;
        nextIndex += 1;
        this.assertNotCancelled(isCancelled);
        const item = items[i];
        const fileRef: ComfyRemoteFileRef = {
          filename: item.remoteFile.filename,
          subfolder: item.remoteFile.subfolder,
          type: item.remoteFile.type,
        };
        const isSvg =
          item.role === "svg_vector" ||
          item.format === "svg" ||
          item.remoteFile.filename.toLowerCase().endsWith(".svg");
        const downloaded = await this.client.downloadOutput(config, fileRef, {
          isCancelled,
          ...(isSvg ? { svg: true } : {}),
          ...(caps ? { caps } : {}),
        });
        totalBytes += downloaded.bytes.byteLength;
        if (firstWidth === undefined && (item.width ?? downloaded.width)) {
          firstWidth = item.width ?? downloaded.width;
        }
        if (firstHeight === undefined && (item.height ?? downloaded.height)) {
          firstHeight = item.height ?? downloaded.height;
        }

        const resolvedFormat: "png" | "svg" | undefined =
          downloaded.mimeType === "image/svg+xml"
            ? "svg"
            : item.format;
        const resolvedRole: ComfyOutputRole =
          resolvedFormat === "svg" && item.role === "generated_layer"
            ? "svg_vector"
            : item.role;

        resultUrls[i] = downloaded.dataUrl;
        outputs[i] = {
          nodeId: item.nodeId,
          resultIndex: i,
          role: resolvedRole,
          ...(item.layerName ? { layerName: item.layerName } : {}),
          ...(item.blendMode ? { blendMode: item.blendMode } : {}),
          ...(item.opacity !== undefined ? { opacity: item.opacity } : {}),
          ...(item.postProcess ? { postProcess: item.postProcess } : {}),
          ...(resolvedFormat ? { format: resolvedFormat } : {}),
          ...(item.hasAlpha !== undefined
            ? { hasAlpha: item.hasAlpha }
            : resolvedFormat === "svg"
              ? { hasAlpha: true }
              : {}),
          ...(item.width ?? downloaded.width
            ? { width: item.width ?? downloaded.width }
            : {}),
          ...(item.height ?? downloaded.height
            ? { height: item.height ?? downloaded.height }
            : {}),
          remoteFile: { ...item.remoteFile },
        };
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => downloadWorker()));

    if (requestId) {
      emitTaskTraceEvent(requestId, "download", {
        detail: "comfy_outputs",
        durationMs: Math.max(0, Date.now() - downloadStart),
        meta: { count: items.length, bytes: totalBytes },
        patch: {
          outputCount: items.length,
          ...(totalBytes > 0 ? { outputBytes: totalBytes } : {}),
          ...(firstWidth ? { outputWidth: firstWidth } : {}),
          ...(firstHeight ? { outputHeight: firstHeight } : {}),
        },
      });
    }

    return { resultUrls, outputs };
  }

  async execute(request: ComfyExecutionRequest): Promise<ComfyExecutionResult> {
    const { workflow, payload, config, isCancelled, onLiveUpdate } = request;
    this.assertNotCancelled(isCancelled);

    const caps: ComfyCapabilities =
      request.capabilities ??
      (await this.client.probeCapabilities(config, { isCancelled }));

    this.assertNotCancelled(isCancelled);

    const effectiveWorkflow = buildEffectivePackageForPreflight(workflow, {
      modelOverrides: request.modelOverrides,
      userParams: isPlainObject(payload._comfyParams)
        ? payload._comfyParams
        : undefined,
    }).effectivePkg;

    let preflight = request.preflight;
    if (!preflight && request.runPreflight && caps.preflight) {
      preflight = await this.client.runPreflight(config, effectiveWorkflow, {
        isCancelled,
      });
    }

    if (preflight && !preflight.ok) {
      const enriched = enrichPreflightMissingNodes(
        preflight,
        effectiveWorkflow,
        caps.comfyuiVersion,
      );
      throw new ComfyClientError(
        "preflight_failed",
        formatPreflightBlockMessage(enriched),
      );
    }

    this.assertNotCancelled(isCancelled);

    // Smart VRAM unload on workflow switch: only free before loading when the
    // new workflow shares ZERO heavy diffusion/CLIP weights with the previous
    // run on this ComfyUI endpoint and the server queue is currently idle.
    const normalizedUrl = normalizeComfyBaseUrl(config.baseUrl);
    const nextSignature: ComfyExecutedWorkflowSignature = {
      workflowId: workflow.id,
      heavyModels: extractHeavyModelWeights(
        resolveEffectivePromptModels(workflow, request.modelOverrides, preflight),
      ),
    };
    const prevSignature = this.lastExecutedByEndpoint.get(normalizedUrl);
    let freedAtMs: number | null = null;
    if (shouldFreeVramOnWorkflowSwitch(prevSignature, nextSignature)) {
      try {
        const queue = await this.client.getQueue(config, { isCancelled });
        const serverIdle =
          queue.queue_running.length === 0 && queue.queue_pending.length === 0;
        if (serverIdle) {
          // Issue /free before media uploads so ComfyUI's worker loop processes
          // unload_all_models() + cache reset before the new /prompt arrives.
          await this.client.freeMemory(config, {
            unloadModels: true,
            freeMemory: true,
            isCancelled,
          });
          this.lastExecutedByEndpoint.delete(normalizedUrl);
          freedAtMs = Date.now();
        }
      } catch (err) {
        if (err instanceof ComfyClientError && err.code === "cancelled") {
          throw err;
        }
        console.warn(
          "[ComfyUiBridge] Smart VRAM free before workflow switch skipped:",
          sanitizeLogValue(err),
        );
      }
    }

    this.assertNotCancelled(isCancelled);
    onLiveUpdate?.({ phase: "uploading", stage: "uploading", progress: 5 });

    const { inputs } = workflow.binding;

    // Resolve & upload source image (embedding alpha mask when sharing load_image_alpha)
    let uploadedSourcePath: string | undefined;
    let uploadedMaskPath: string | undefined;

    const sourceMedia: ComfyUploadMedia | undefined =
      request.sourceMedia ??
      (typeof payload.selectionImage === "string" && payload.selectionImage.trim()
        ? { kind: "dataUrl", dataUrl: payload.selectionImage }
        : undefined);

    const sharesAlphaMaskNode =
      inputs.mask?.kind === "load_image_alpha" &&
      inputs.sourceImage?.nodeId === inputs.mask.nodeId;

    if (inputs.sourceImage && sourceMedia) {
      let mediaToUpload = sourceMedia;
      if (
        sharesAlphaMaskNode &&
        sourceMedia.kind === "raw" &&
        request.maskMedia?.kind === "raw"
      ) {
        const composed = composeRgbaWithAlphaMask(
          sourceMedia,
          request.maskMedia,
          inputs.mask?.invert,
        );
        if (composed) {
          mediaToUpload = composed;
        }
      }
      const res = await this.client.uploadMedia(config, mediaToUpload, caps, {
        isCancelled,
      });
      uploadedSourcePath = res.inputPath;
    }

    if (inputs.mask && request.maskMedia && !sharesAlphaMaskNode) {
      this.assertNotCancelled(isCancelled);
      const res = await this.client.uploadMedia(
        config,
        inputs.mask.kind === "load_image_alpha"
          ? maskToAlphaMedia(request.maskMedia, inputs.mask.invert)
          : request.maskMedia,
        caps,
        { isCancelled },
      );
      uploadedMaskPath = res.inputPath;
    }

    // Upload reference images
    const uploadedReferencePaths: string[] = [];
    const refMediaList: ComfyUploadMedia[] =
      request.referenceMedia ??
      (Array.isArray(payload.referenceImages)
        ? payload.referenceImages
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .map((dataUrl) => ({ kind: "dataUrl" as const, dataUrl }))
        : []);

    if (inputs.referenceImages && refMediaList.length > 0) {
      for (const refMedia of refMediaList) {
        this.assertNotCancelled(isCancelled);
        const res = await this.client.uploadMedia(config, refMedia, caps, {
          isCancelled,
        });
        uploadedReferencePaths.push(res.inputPath);
      }
    }

    // Upload bound layers
    const uploadedLayerPaths: Record<string, string> = {};
    if (inputs.layers && inputs.layers.length > 0) {
      for (const layer of inputs.layers) {
        this.assertNotCancelled(isCancelled);
        const media = request.layerMedia?.[layer.id];
        if (!media) continue;
        const res = await this.client.uploadMedia(config, media, caps, {
          isCancelled,
        });
        uploadedLayerPaths[layer.id] = res.inputPath;
      }
    }

    this.assertNotCancelled(isCancelled);

    // Compile runtime prompt copy
    const compiledPrompt = compileRuntimePrompt({
      workflow,
      payload,
      uploadedSourcePath,
      uploadedMaskPath,
      uploadedReferencePaths,
      uploadedLayerPaths,
      preflight,
      modelOverrides: request.modelOverrides,
      avoidOutputPollution: request.avoidOutputPollution,
      seedGenerator: request.seedGenerator,
    });

    if (freedAtMs !== null && this.freeSettleMs > 0) {
      const remaining = this.freeSettleMs - (Date.now() - freedAtMs);
      if (remaining > 0) {
        await new Promise((resolve) => setTimeout(resolve, remaining));
      }
      this.assertNotCancelled(isCancelled);
    }

    const clientId = `henjicc_${request.requestId.replace(/[^a-zA-Z0-9_-]/g, "_")}_${Date.now().toString(36)}`;
    emitTaskTraceEvent(request.requestId, "submit", {
      detail: workflow.id,
      dedupeSameStage: true,
      patch: {
        providerId: "comfyui",
        comfyWorkflowId: workflow.id,
      },
    });
    const submitted = await this.client.submitPrompt(
      config,
      compiledPrompt,
      clientId,
      { isCancelled, caps },
    );
    emitTaskDiagnosticPatch(request.requestId, {
      providerId: "comfyui",
      providerTaskId: submitted.promptId,
      comfyPromptId: submitted.promptId,
      comfyWorkflowId: workflow.id,
    });

    if (isCancelled?.()) {
      await this.cancelServerPromptSafely(
        config,
        submitted.promptId,
        caps,
        "cancelPrompt after accept failed",
      );
      throw new ComfyClientError("cancelled", "ComfyUI task cancelled");
    }

    this.lastExecutedByEndpoint.set(normalizedUrl, nextSignature);

    const credentialFingerprint = computeComfyEndpointFingerprint(
      normalizedUrl,
      config.token,
    );

    // Commit minimal polling checkpoint immediately after server acceptance (zero secrets/prompts/media!)
    const checkpoint: GenerationCheckpoint = {
      engine: "comfyui",
      sdkModelId: toComfyModelId(workflow.id),
      taskId: submitted.promptId,
      params: {
        baseUrl: normalizedUrl,
        clientId,
        workflowId: workflow.id,
        outputs: serializeOutputBindings(workflow.binding.outputs),
      },
      providerId: "comfyui",
      credentialFingerprint,
    };

    await request.onPending?.(checkpoint);

    if (isCancelled?.()) {
      await this.cancelServerPromptSafely(
        config,
        submitted.promptId,
        caps,
        "cancelPrompt after onPending failed",
      );
      throw new ComfyClientError("cancelled", "ComfyUI task cancelled");
    }

    let history: ComfyHistoryEntry;
    try {
      history = await this.client.watchExecution(
        config,
        submitted.promptId,
        clientId,
        {
          isCancelled,
          timeoutMs: request.timeoutMs,
          nodeTitles: buildNodeTitleMap(compiledPrompt),
          nodeClasses: buildNodeClassMap(compiledPrompt),
          onState: onLiveUpdate,
        },
      );
    } catch (error) {
      emitTaskDiagnosticPatch(request.requestId, extractTaskErrorPatch(error));
      if (
        (error instanceof ComfyClientError && error.code === "cancelled") ||
        isCancelled?.()
      ) {
        await this.cancelServerPromptSafely(
          config,
          submitted.promptId,
          caps,
          "server cancel failed",
        );
      }
      throw error;
    }

    const collected = collectOutputsFromHistory(
      history,
      workflow.binding.outputs,
    );
    const { resultUrls, outputs } = await this.downloadCollectedOutputs(
      config,
      collected,
      isCancelled,
      onLiveUpdate,
      caps,
      request.requestId,
    );

    return {
      promptId: submitted.promptId,
      resultUrls,
      outputs,
    };
  }

  /**
   * Resumes a previously accepted ComfyUI task from its persisted checkpoint.
   * Verifies endpoint/token fingerprint and NEVER resubmits `/prompt`.
   */
  async resume(request: ComfyResumeRequest): Promise<ComfyExecutionResult> {
    const {
      checkpoint,
      config,
      capabilities,
      isCancelled,
      onLiveUpdate,
    } = request;
    this.assertNotCancelled(isCancelled);

    if (checkpoint.engine !== "comfyui") {
      throw new ComfyClientError(
        "protocol_error",
        `Cannot resume non-ComfyUI checkpoint (engine=${String(checkpoint.engine)})`,
      );
    }

    const promptId = checkpoint.taskId?.trim();
    if (!promptId) {
      throw new ComfyClientError(
        "protocol_error",
        "ComfyUI checkpoint is missing prompt_id",
      );
    }
    if (request.requestId) {
      emitTaskDiagnosticPatch(request.requestId, {
        providerId: "comfyui",
        providerTaskId: promptId,
        comfyPromptId: promptId,
        ...(typeof checkpoint.params?.workflowId === "string"
          ? { comfyWorkflowId: checkpoint.params.workflowId }
          : {}),
      });
    }

    const normalizedUrl = normalizeComfyBaseUrl(config.baseUrl);
    const actualFingerprint = computeComfyEndpointFingerprint(
      normalizedUrl,
      config.token,
    );
    if (
      !checkpoint.credentialFingerprint ||
      checkpoint.credentialFingerprint !== actualFingerprint
    ) {
      throw new ComfyClientError(
        "unauthorized",
        "ComfyUI server endpoint or token no longer matches the checkpoint",
      );
    }

    let caps = capabilities;
    if (!caps) {
      try {
        caps = await this.client.probeCapabilities(config, { isCancelled });
      } catch {
        // Best-effort probe on cold restart; fall back gracefully if unavailable.
        caps = undefined;
      }
    }

    const outputBindings = parseCheckpointOutputBindings(
      checkpoint.params?.outputs,
    );
    const clientId =
      typeof checkpoint.params?.clientId === "string" &&
      checkpoint.params.clientId.trim()
        ? checkpoint.params.clientId.trim()
        : `henjicc_resume_${Date.now().toString(36)}`;

    // 1. Check /history/{promptId} first (might already be complete!)
    let history: ComfyHistoryEntry | null;
    let runningIds: Set<string>;
    let pendingIds: Set<string>;
    try {
      history = await this.client.getHistory(config, promptId, {
        isCancelled,
      });

      if (history && isHistoryCompleteForResume(history)) {
        if (history.status?.status_str === "error") {
          throw createHistoryError(history);
        }
        const collected = collectOutputsFromHistory(history, outputBindings);
        const { resultUrls, outputs } = await this.downloadCollectedOutputs(
          config,
          collected,
          isCancelled,
          onLiveUpdate,
          caps,
          request.requestId,
        );
        return { promptId, resultUrls, outputs };
      }

      // 2. Check /queue to verify task is still active before watching
      const queue = await this.client.getQueue(config, { isCancelled });
      runningIds = extractQueuePromptIds(queue.queue_running);
      pendingIds = extractQueuePromptIds(queue.queue_pending);

      if (!runningIds.has(promptId) && !pendingIds.has(promptId)) {
        // Handle race where task finished between getHistory and getQueue
        history = await this.client.getHistory(config, promptId, {
          isCancelled,
        });
        if (history && isHistoryCompleteForResume(history)) {
          if (history.status?.status_str === "error") {
            throw createHistoryError(history);
          }
          const collected = collectOutputsFromHistory(history, outputBindings);
          const { resultUrls, outputs } = await this.downloadCollectedOutputs(
            config,
            collected,
            isCancelled,
            onLiveUpdate,
            caps,
            request.requestId,
          );
          return { promptId, resultUrls, outputs };
        }

        throw new ComfyClientError("task_lost", t("comfy_error_task_lost"), {
          cause: new Error(
            `ComfyUI task ${promptId} is no longer in queue or history`,
          ),
        });
      }
    } catch (error) {
      if (request.requestId) {
        emitTaskDiagnosticPatch(request.requestId, extractTaskErrorPatch(error));
      }
      if (!(error instanceof ComfyClientError && error.code === "cancelled")) {
        const cause =
          error instanceof Error &&
          (error as { cause?: unknown }).cause instanceof Error
            ? (error as { cause: Error }).cause
            : undefined;
        console.warn(
          "[ComfyUiBridge] resume query failed",
          sanitizeLogValue({
            promptId,
            ...(error instanceof ComfyClientError ? { code: error.code } : {}),
            error,
            ...(cause ? { cause } : {}),
          }),
        );
      }
      throw error;
    }

    onLiveUpdate?.({
      phase: runningIds.has(promptId) ? "executing" : "queued",
      stage: runningIds.has(promptId) ? "executing" : "queued",
      progress: runningIds.has(promptId) ? 15 : 8,
    });

    let completedHistory: ComfyHistoryEntry;
    try {
      completedHistory = await this.client.watchExecution(
        config,
        promptId,
        clientId,
        {
          isCancelled,
          timeoutMs: request.timeoutMs,
          onState: onLiveUpdate,
        },
      );
    } catch (error) {
      if (request.requestId) {
        emitTaskDiagnosticPatch(request.requestId, extractTaskErrorPatch(error));
      }
      if (
        isCancelled?.() ||
        (error instanceof ComfyClientError && error.code === "cancelled")
      ) {
        await this.cancelServerPromptSafely(
          config,
          promptId,
          caps,
          "resume server cancel failed",
        );
      }
      throw error;
    }

    const collected = collectOutputsFromHistory(
      completedHistory,
      outputBindings,
    );
    const { resultUrls, outputs } = await this.downloadCollectedOutputs(
      config,
      collected,
      isCancelled,
      onLiveUpdate,
      caps,
      request.requestId,
    );

    return { promptId, resultUrls, outputs };
  }
}
