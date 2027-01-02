import { normalizeModelUiControlValues } from "../../core/models/model-ui-controls";
import type {
  GenPayload,
  GenerateOptions,
  Model,
  ModelCapabilities,
  ModelUiControl,
  ModelUiControlOption,
  ModelUiControlValue,
} from "../../core/types";
import { parseAspectRatioValue } from "../../core/types/artboard";
import type { ComfyApiPrompt } from "../../core/types/comfyui";
import { t } from "../../i18n";
import {
  analyzeComfyApiPrompt,
  isComfyApiPrompt,
} from "../comfyui/graph-analyzer";
import { RunningHubError } from "./errors";
import {
  RUNNINGHUB_INSTANCE_TYPE_CONTROL_ID,
  RUNNINGHUB_PROVIDER_ID,
  toRunningHubModelId,
  type RunningHubNodeInfo,
  type RunningHubStoredEntry,
  type RunningHubSubmitInstanceType,
  type RunningHubSubmitNodeInfo,
} from "./types";

const MAX_CONTROLS = 24;

// Same reserved keys guarded in extension controls so dynamic controls never shadow core GenerateOptions.
const RESERVED_CONTROL_IDS = new Set([
  "prompt",
  "width",
  "height",
  "isEditMode",
  "selectionImage",
  "referenceImages",
  "watermark",
  "optimizePrompt",
  "quantity",
  "quantityPrefix",
  "negativePrompt",
  "steps",
  "maxSize",
  "resolution",
  "quality",
  "googleSearch",
  "channel",
  "resolvedAspectRatio",
  RUNNINGHUB_INSTANCE_TYPE_CONTROL_ID,
  "__proto__",
  "prototype",
  "constructor",
]);

export interface RunningHubImageSlot {
  nodeId: string;
  fieldName: string;
  defaultValue: string;
}

export interface RunningHubControlBinding {
  controlId: string;
  nodeId: string;
  fieldName: string;
  isInteger?: boolean;
  defaultValue: ModelUiControlValue;
  rawDefaultValue: string;
}

export interface RunningHubPromptBinding {
  nodeId: string;
  fieldName: string;
  defaultValue: string;
}

export interface RunningHubWorkflowSizeTarget {
  nodeId: string;
  widthField: "width";
  heightField: "height";
  defaultWidth: number;
  defaultHeight: number;
}

export interface RunningHubMappedSchema {
  imageSlots: RunningHubImageSlot[];
  primaryPrompt?: RunningHubPromptBinding;
  /** Uniquely identified empty-latent width/height target for workflow ratio mapping. */
  sizeTarget?: RunningHubWorkflowSizeTarget;
  controls: ModelUiControl[];
  controlBindings: RunningHubControlBinding[];
  /** Preserved raw fields (e.g. AUDIO, VIDEO, unknown types) kept untouched with defaults. */
  preservedFields: RunningHubSubmitNodeInfo[];
  /** Base defaults for app entries so all declared nodeInfoList entries keep defaults. */
  baseAppNodeInfoList?: RunningHubNodeInfo[];
  /** Original workflow prompt for link protection. */
  workflowPrompt?: ComfyApiPrompt;
}

const RUNNINGHUB_INSTANCE_TYPE_CONTROL: ModelUiControl = {
  id: RUNNINGHUB_INSTANCE_TYPE_CONTROL_ID,
  labelKey: "rh_label_instance_type",
  type: "segments",
  placement: "advanced",
  defaultValue: "default",
  options: [
    { value: "default", labelKey: "rh_instance_default" },
    { value: "plus", labelKey: "rh_instance_plus" },
    { value: "ultra", labelKey: "rh_instance_ultra" },
  ],
};

const EMPTY_LATENT_IMAGE_CLASSES = new Set<string>([
  "EmptyLatentImage",
  "EmptySD3LatentImage",
  "EmptyFlux2LatentImage",
  "EmptyHiDreamO1LatentImage",
  "EmptyQwenImageLayeredLatentImage",
  "EmptyChromaLatentImage",
  "SD3EmptyLatentImage",
]);

function isEmptyLatentImageClass(classType: string): boolean {
  return (
    EMPTY_LATENT_IMAGE_CLASSES.has(classType) ||
    /^Empty[A-Za-z0-9]*LatentImage$/.test(classType)
  );
}

function normalizeRunningHubSubmitInstanceType(
  raw: unknown,
): RunningHubSubmitInstanceType | undefined {
  return raw === "plus" || raw === "ultra" ? raw : undefined;
}

function detectUniqueWorkflowEmptyLatentSizeTarget(
  prompt: ComfyApiPrompt,
): RunningHubWorkflowSizeTarget | undefined {
  const candidates = Object.entries(prompt).filter(([, node]) =>
    isEmptyLatentImageClass(node.class_type),
  );
  if (candidates.length !== 1) return undefined;
  const [nodeId, node] = candidates[0];
  if (!isPlainObject(node.inputs)) return undefined;
  if (
    isWorkflowLink(prompt, nodeId, "width") ||
    isWorkflowLink(prompt, nodeId, "height")
  ) {
    return undefined;
  }
  const rawW = node.inputs.width;
  const rawH = node.inputs.height;
  if (
    typeof rawW !== "number" ||
    !Number.isFinite(rawW) ||
    rawW <= 0 ||
    typeof rawH !== "number" ||
    !Number.isFinite(rawH) ||
    rawH <= 0
  ) {
    return undefined;
  }
  return {
    nodeId,
    widthField: "width",
    heightField: "height",
    defaultWidth: rawW,
    defaultHeight: rawH,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWorkflowLink(
  prompt: ComfyApiPrompt | undefined,
  nodeId: string,
  fieldName: string,
): boolean {
  if (!prompt) return false;
  const node = prompt[nodeId];
  if (!node || !isPlainObject(node.inputs)) return false;
  return Array.isArray(node.inputs[fieldName]);
}

function safeControlId(
  nodeId: string,
  fieldName: string,
  usedIds: Set<string>,
): string {
  const cleaned = `rh_${nodeId}_${fieldName}`
    .replace(/[^a-zA-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 56);
  let candidate = cleaned || `rh_field_${usedIds.size + 1}`;
  if (RESERVED_CONTROL_IDS.has(candidate)) {
    candidate = `rh_${candidate}`;
  }
  let suffix = 2;
  const base = candidate;
  while (usedIds.has(candidate) || RESERVED_CONTROL_IDS.has(candidate)) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function preferredFieldLabel(item: RunningHubNodeInfo): string {
  const desc = item.description?.trim();
  if (desc) return desc;
  const descEn = item.descriptionEn?.trim();
  if (descEn) return descEn;
  return item.fieldName;
}

/**
 * Parses RunningHub `fieldData` for LIST controls:
 * 1. Object array: `[{ name, index, description }, ..., { default, description }]`
 *    (entries containing `default` are ignored per RunningHub contract)
 * 2. ComfyUI tuple array: `[[...options], { ... }]`
 * 3. Plain string/number array: `["a", "b"]`
 */
export function parseRunningHubListOptions(
  fieldDataRaw: string | undefined,
): ModelUiControlOption[] {
  if (!fieldDataRaw || !fieldDataRaw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(fieldDataRaw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return [];

  const options: ModelUiControlOption[] = [];
  const seen = new Set<string>();

  const pushOption = (value: string, label: string, tooltip?: string) => {
    const cleanVal = value.trim();
    if (!cleanVal || seen.has(cleanVal)) return;
    seen.add(cleanVal);
    const cleanLabel = label.trim() || cleanVal;
    const cleanTip = tooltip?.trim();
    options.push({
      value: cleanVal,
      label: cleanLabel,
      ...(cleanTip ? { tooltip: cleanTip } : {}),
    });
  };

  // Shape 2: ComfyUI [[...], {...}]
  if (Array.isArray(parsed[0])) {
    for (const item of parsed[0]) {
      if (typeof item === "string" || typeof item === "number") {
        const str = String(item);
        pushOption(str, str);
      }
    }
    return options;
  }

  // Shape 1 & 3: object array or flat scalar array
  for (const item of parsed) {
    if (typeof item === "string" || typeof item === "number") {
      const str = String(item);
      pushOption(str, str);
      continue;
    }
    if (!isPlainObject(item)) continue;
    // Ignore metadata entries carrying `default` (e.g. `{"default":"flux-kontext-pro","description":"忽略"}`).
    if (Object.prototype.hasOwnProperty.call(item, "default")) continue;

    const rawIndex =
      item.index !== undefined && item.index !== null
        ? String(item.index).trim()
        : "";
    const rawName =
      item.name !== undefined && item.name !== null
        ? String(item.name).trim()
        : "";
    const rawDesc =
      item.description !== undefined && item.description !== null
        ? String(item.description).replace(/\s+/g, " ").trim()
        : "";
    const usableDesc = rawDesc && rawDesc !== "忽略" ? rawDesc : "";

    const value = rawIndex || rawName;
    if (!value) continue;
    const label = usableDesc || rawName || rawIndex;
    const tooltip =
      usableDesc && usableDesc.length > 20 ? usableDesc : undefined;
    pushOption(value, label, tooltip);
  }

  return options;
}

interface ParsedNumericSpec {
  min?: number;
  max?: number;
  step?: number;
  defaultVal?: number;
}

function parseNumericFieldData(
  fieldDataRaw: string | undefined,
): ParsedNumericSpec {
  if (!fieldDataRaw || !fieldDataRaw.trim()) return {};
  try {
    const parsed = JSON.parse(fieldDataRaw) as unknown;
    const cfg =
      Array.isArray(parsed) && isPlainObject(parsed[1])
        ? parsed[1]
        : isPlainObject(parsed)
          ? parsed
          : null;
    if (!cfg) return {};
    const num = (v: unknown) =>
      typeof v === "number" && Number.isFinite(v) ? v : undefined;
    const min = num(cfg.min);
    const max = num(cfg.max);
    const step = num(cfg.step);
    const defaultVal = num(cfg.default);
    return {
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(step !== undefined && step > 0 ? { step } : {}),
      ...(defaultVal !== undefined ? { defaultVal } : {}),
    };
  } catch {
    return {};
  }
}

function isMultilineStringFieldData(fieldDataRaw: string | undefined): boolean {
  if (!fieldDataRaw || !fieldDataRaw.trim()) return false;
  try {
    const parsed = JSON.parse(fieldDataRaw) as unknown;
    if (Array.isArray(parsed) && isPlainObject(parsed[1])) {
      return parsed[1].multiline === true;
    }
    if (isPlainObject(parsed)) {
      return parsed.multiline === true;
    }
  } catch {
    // ignore
  }
  return false;
}

function scorePromptCandidate(item: RunningHubNodeInfo, index: number): number {
  const fname = item.fieldName.toLowerCase();
  const desc = `${item.description ?? ""} ${item.descriptionEn ?? ""}`.toLowerCase();
  if (
    fname.includes("negative") ||
    fname === "neg" ||
    desc.includes("负面") ||
    desc.includes("反向") ||
    desc.includes("negative")
  ) {
    return -100;
  }

  let score = 0;
  if (fname === "prompt" || fname === "positive" || fname === "positive_prompt") {
    score += 100;
  } else if (fname.includes("prompt") || fname === "text") {
    score += 60;
  }
  if (isMultilineStringFieldData(item.fieldData)) {
    score += 25;
  }
  if (
    desc.includes("提示词") ||
    desc.includes("prompt") ||
    desc.includes("文本输入") ||
    desc.includes("text input")
  ) {
    score += 20;
  }
  // Prefer earlier fields on tie.
  return score - index * 0.01;
}

function parseBooleanDefault(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return lower === "true" || lower === "1" || lower === "yes";
}

function mapAppEntrySchema(
  nodeInfoList: readonly RunningHubNodeInfo[],
): RunningHubMappedSchema {
  const imageSlots: RunningHubImageSlot[] = [];
  const controls: ModelUiControl[] = [];
  const controlBindings: RunningHubControlBinding[] = [];
  const preservedFields: RunningHubSubmitNodeInfo[] = [];
  const usedIds = new Set<string>();

  // Identify the single primary prompt STRING candidate first.
  let bestPromptIndex = -1;
  let bestPromptScore = -50;
  nodeInfoList.forEach((item, idx) => {
    const ftype = (item.fieldType ?? "").trim().toUpperCase();
    if (ftype !== "STRING") return;
    const score = scorePromptCandidate(item, idx);
    if (score > bestPromptScore) {
      bestPromptScore = score;
      bestPromptIndex = idx;
    }
  });

  let primaryPrompt: RunningHubPromptBinding | undefined;

  nodeInfoList.forEach((item, idx) => {
    const ftype = (item.fieldType ?? "").trim().toUpperCase();

    if (ftype === "IMAGE") {
      imageSlots.push({
        nodeId: item.nodeId,
        fieldName: item.fieldName,
        defaultValue: item.fieldValue ?? "",
      });
      return;
    }

    if (idx === bestPromptIndex) {
      primaryPrompt = {
        nodeId: item.nodeId,
        fieldName: item.fieldName,
        defaultValue: item.fieldValue ?? "",
      };
      return;
    }

    if (ftype === "AUDIO" || ftype === "VIDEO") {
      preservedFields.push({
        nodeId: item.nodeId,
        fieldName: item.fieldName,
        fieldValue: item.fieldValue ?? "",
      });
      return;
    }

    if (controls.length >= MAX_CONTROLS) {
      preservedFields.push({
        nodeId: item.nodeId,
        fieldName: item.fieldName,
        fieldValue: item.fieldValue ?? "",
      });
      return;
    }

    const label = preferredFieldLabel(item);

    if (ftype === "LIST") {
      const options = parseRunningHubListOptions(item.fieldData);
      const controlId = safeControlId(item.nodeId, item.fieldName, usedIds);
      const rawDefault = item.fieldValue ?? "";
      if (options.length > 0) {
        const finalOptions = [...options];
        let defaultVal = rawDefault;
        if (!defaultVal) {
          defaultVal = finalOptions[0].value;
        } else if (!finalOptions.some((opt) => opt.value === defaultVal)) {
          finalOptions.unshift({ value: defaultVal, label: defaultVal });
        }
        controls.push({
          id: controlId,
          labelKey: "",
          label,
          type: "picker",
          placement: "primary",
          defaultValue: defaultVal,
          options: finalOptions,
          preserveUnknownValue: true,
        });
        controlBindings.push({
          controlId,
          nodeId: item.nodeId,
          fieldName: item.fieldName,
          defaultValue: defaultVal,
          rawDefaultValue: rawDefault,
        });
      } else {
        controls.push({
          id: controlId,
          labelKey: "",
          label,
          type: "textfield",
          placement: "primary",
          defaultValue: rawDefault,
        });
        controlBindings.push({
          controlId,
          nodeId: item.nodeId,
          fieldName: item.fieldName,
          defaultValue: rawDefault,
          rawDefaultValue: rawDefault,
        });
      }
      return;
    }

    if (ftype === "INT" || ftype === "FLOAT" || ftype === "NUMBER") {
      const isInt = ftype === "INT";
      const spec = parseNumericFieldData(item.fieldData);
      const parsedVal = Number(item.fieldValue);
      let defaultVal = Number.isFinite(parsedVal)
        ? parsedVal
        : (spec.defaultVal ?? spec.min ?? 0);
      if (isInt) defaultVal = Math.round(defaultVal);
      if (spec.min !== undefined) defaultVal = Math.max(spec.min, defaultVal);
      if (spec.max !== undefined) defaultVal = Math.min(spec.max, defaultVal);
      const validBounds =
        spec.min === undefined || spec.max === undefined || spec.min <= spec.max;
      const controlId = safeControlId(item.nodeId, item.fieldName, usedIds);
      controls.push({
        id: controlId,
        labelKey: "",
        label,
        type: "number",
        placement: "primary",
        defaultValue: defaultVal,
        ...(validBounds && spec.min !== undefined ? { min: spec.min } : {}),
        ...(validBounds && spec.max !== undefined ? { max: spec.max } : {}),
        ...(spec.step !== undefined
          ? { step: spec.step }
          : isInt
            ? { step: 1 }
            : {}),
      });
      controlBindings.push({
        controlId,
        nodeId: item.nodeId,
        fieldName: item.fieldName,
        isInteger: isInt,
        defaultValue: defaultVal,
        rawDefaultValue: item.fieldValue ?? String(defaultVal),
      });
      return;
    }

    if (ftype === "BOOLEAN" || ftype === "BOOL" || ftype === "SWITCH") {
      const defaultVal = parseBooleanDefault(item.fieldValue ?? "");
      const controlId = safeControlId(item.nodeId, item.fieldName, usedIds);
      controls.push({
        id: controlId,
        labelKey: "",
        label,
        type: "toggle",
        placement: "primary",
        defaultValue: defaultVal,
      });
      controlBindings.push({
        controlId,
        nodeId: item.nodeId,
        fieldName: item.fieldName,
        defaultValue: defaultVal,
        rawDefaultValue: item.fieldValue ?? String(defaultVal),
      });
      return;
    }

    if (ftype === "STRING") {
      const defaultVal = item.fieldValue ?? "";
      const controlId = safeControlId(item.nodeId, item.fieldName, usedIds);
      controls.push({
        id: controlId,
        labelKey: "",
        label,
        type: "textfield",
        placement: "primary",
        defaultValue: defaultVal,
      });
      controlBindings.push({
        controlId,
        nodeId: item.nodeId,
        fieldName: item.fieldName,
        defaultValue: defaultVal,
        rawDefaultValue: defaultVal,
      });
      return;
    }

    // Unrecognized fieldType: keep default without breaking the app.
    preservedFields.push({
      nodeId: item.nodeId,
      fieldName: item.fieldName,
      fieldValue: item.fieldValue ?? "",
    });
  });

  return {
    imageSlots,
    ...(primaryPrompt ? { primaryPrompt } : {}),
    controls,
    controlBindings,
    preservedFields,
    baseAppNodeInfoList: [...nodeInfoList],
  };
}

function mapWorkflowEntrySchema(
  entry: RunningHubStoredEntry,
): RunningHubMappedSchema {
  const workflowPrompt = entry.workflowPrompt;
  if (!workflowPrompt || !isComfyApiPrompt(workflowPrompt)) {
    return {
      imageSlots: [],
      controls: [],
      controlBindings: [],
      preservedFields: [],
    };
  }

  const pkg = analyzeComfyApiPrompt(workflowPrompt, {
    id: entry.id,
    name: entry.name,
  });

  const imageSlots: RunningHubImageSlot[] = [];
  const seenImageSlot = new Set<string>();
  const addImageSlot = (nodeId: string, fieldName: string) => {
    if (isWorkflowLink(workflowPrompt, nodeId, fieldName)) return;
    const key = `${nodeId}:${fieldName}`;
    if (seenImageSlot.has(key)) return;
    const raw = workflowPrompt[nodeId]?.inputs?.[fieldName];
    seenImageSlot.add(key);
    imageSlots.push({
      nodeId,
      fieldName,
      defaultValue: typeof raw === "string" ? raw : "",
    });
  };

  if (pkg.binding.inputs.sourceImage) {
    addImageSlot(
      pkg.binding.inputs.sourceImage.nodeId,
      pkg.binding.inputs.sourceImage.field,
    );
  }
  for (const ref of pkg.binding.inputs.referenceImages ?? []) {
    addImageSlot(ref.nodeId, ref.field);
  }

  let primaryPrompt: RunningHubPromptBinding | undefined;
  if (
    pkg.binding.inputs.prompt &&
    pkg.binding.inputs.prompt.kind === "text" &&
    !isWorkflowLink(
      workflowPrompt,
      pkg.binding.inputs.prompt.nodeId,
      pkg.binding.inputs.prompt.field,
    )
  ) {
    const p = pkg.binding.inputs.prompt;
    const raw = workflowPrompt[p.nodeId]?.inputs?.[p.field];
    primaryPrompt = {
      nodeId: p.nodeId,
      fieldName: p.field,
      defaultValue: typeof raw === "string" ? raw : "",
    };
  }

  const controls: ModelUiControl[] = [];
  const controlBindings: RunningHubControlBinding[] = [];
  const usedIds = new Set<string>();

  if (
    pkg.binding.inputs.negativePrompt &&
    !isWorkflowLink(
      workflowPrompt,
      pkg.binding.inputs.negativePrompt.nodeId,
      pkg.binding.inputs.negativePrompt.field,
    )
  ) {
    const neg = pkg.binding.inputs.negativePrompt;
    const raw = workflowPrompt[neg.nodeId]?.inputs?.[neg.field];
    const defaultVal = typeof raw === "string" ? raw : "";
    const controlId = safeControlId(neg.nodeId, neg.field, usedIds);
    controls.push({
      id: controlId,
      labelKey: "label_negative_prompt",
      type: "textfield",
      placement: "advanced",
      defaultValue: defaultVal,
    });
    controlBindings.push({
      controlId,
      nodeId: neg.nodeId,
      fieldName: neg.field,
      defaultValue: defaultVal,
      rawDefaultValue: defaultVal,
    });
  }

  const sizeTarget = detectUniqueWorkflowEmptyLatentSizeTarget(workflowPrompt);
  const usedNodeFields = new Set<string>();
  if (sizeTarget) {
    usedNodeFields.add(`${sizeTarget.nodeId}:${sizeTarget.widthField}`);
    usedNodeFields.add(`${sizeTarget.nodeId}:${sizeTarget.heightField}`);
  }
  for (const param of pkg.binding.params) {
    if (controls.length >= MAX_CONTROLS) break;
    if (param.type === "lora_stack") continue;
    if (isWorkflowLink(workflowPrompt, param.nodeId, param.field)) continue;
    if (usedNodeFields.has(`${param.nodeId}:${param.field}`)) continue;

    const raw = workflowPrompt[param.nodeId]?.inputs?.[param.field];
    if (Array.isArray(raw)) continue;

    usedNodeFields.add(`${param.nodeId}:${param.field}`);
    const controlId = safeControlId(param.nodeId, param.field, usedIds);
    const hasOptions = Array.isArray(param.options) && param.options.length > 0;
    const type: ModelUiControl["type"] =
      (param.type === "picker" || param.type === "segments") && !hasOptions
        ? "textfield"
        : param.type;

    const options =
      hasOptions && (type === "picker" || type === "segments")
        ? param.options!.map((opt) => ({
            value: opt.value,
            label: opt.label ?? opt.value,
          }))
        : undefined;

    controls.push({
      id: controlId,
      labelKey: "",
      label: param.label,
      type,
      placement: param.placement,
      defaultValue: param.defaultValue,
      ...(param.min !== undefined ? { min: param.min } : {}),
      ...(param.max !== undefined ? { max: param.max } : {}),
      ...(param.step !== undefined ? { step: param.step } : {}),
      ...(options ? { options, preserveUnknownValue: true } : {}),
    });

    const isInt =
      (type === "number" || type === "slider") &&
      param.step === 1 &&
      typeof param.defaultValue === "number" &&
      Number.isInteger(param.defaultValue);

    controlBindings.push({
      controlId,
      nodeId: param.nodeId,
      fieldName: param.field,
      isInteger: isInt,
      defaultValue: param.defaultValue,
      rawDefaultValue:
        raw === undefined || raw === null ? String(param.defaultValue) : String(raw),
    });
  }

  // Expose non-linked scalar sampler steps/cfg in advanced controls if not already present.
  const SAMPLER_CLASSES = new Set([
    "KSampler",
    "KSamplerAdvanced",
    "BasicScheduler",
    "CFGGuider",
  ]);
  for (const [nodeId, node] of Object.entries(workflowPrompt)) {
    if (controls.length >= MAX_CONTROLS) break;
    if (!SAMPLER_CLASSES.has(node.class_type)) continue;
    for (const spec of [
      { field: "steps", label: "Steps", min: 1, max: 150, step: 1, isInt: true },
      { field: "cfg", label: "CFG", min: 0, max: 30, step: 0.5, isInt: false },
    ] as const) {
      if (controls.length >= MAX_CONTROLS) break;
      const nfKey = `${nodeId}:${spec.field}`;
      if (usedNodeFields.has(nfKey)) continue;
      if (isWorkflowLink(workflowPrompt, nodeId, spec.field)) continue;
      const raw = node.inputs?.[spec.field];
      if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
      usedNodeFields.add(nfKey);
      const controlId = safeControlId(nodeId, spec.field, usedIds);
      const defaultValue = spec.isInt ? Math.round(raw) : raw;
      controls.push({
        id: controlId,
        labelKey: "",
        label: spec.label,
        type: "number",
        placement: "advanced",
        defaultValue,
        min: spec.min,
        max: spec.max,
        step: spec.step,
      });
      controlBindings.push({
        controlId,
        nodeId,
        fieldName: spec.field,
        isInteger: spec.isInt,
        defaultValue,
        rawDefaultValue: String(raw),
      });
    }
  }

  return {
    imageSlots,
    ...(primaryPrompt ? { primaryPrompt } : {}),
    ...(sizeTarget ? { sizeTarget } : {}),
    controls,
    controlBindings,
    preservedFields: [],
    workflowPrompt,
  };
}

export function mapRunningHubEntrySchema(
  entry: RunningHubStoredEntry,
): RunningHubMappedSchema {
  if (entry.kind === "app") {
    return mapAppEntrySchema(entry.appNodeInfoList ?? []);
  }
  return mapWorkflowEntrySchema(entry);
}

/**
 * Compiles a cached RunningHub AI app or workflow entry into a standard plugin `Model`
 * rendered via the existing `uiControls` and `capabilities` pipeline.
 */
export function compileRunningHubEntryToModel(
  entry: RunningHubStoredEntry,
): Model {
  const schema = mapRunningHubEntrySchema(entry);
  const imageCount = schema.imageSlots.length;
  const hasImages = imageCount > 0;
  const supportsAspectRatio =
    entry.kind === "workflow" && Boolean(schema.sizeTarget);
  const allControls: ModelUiControl[] = [
    ...schema.controls,
    RUNNINGHUB_INSTANCE_TYPE_CONTROL,
  ];

  const capabilities: ModelCapabilities = {
    edit: hasImages,
    generate: true,
    ref_images: imageCount > 1,
    ref_images_generate: hasImages,
    ...(imageCount > 1 ? { maxRefImages: imageCount - 1 } : {}),
    ...(hasImages ? { maxRefImagesGenerate: imageCount } : {}),
    // Prompt left empty falls back to the app/workflow default value.
    promptOptional: true,
    aspect_ratio: supportsAspectRatio,
    auto_size: false,
    multi_image: false,
    resolution: false,
  };

  const defaultParams: Record<string, unknown> = Object.fromEntries(
    allControls.map((ctrl) => [ctrl.id, ctrl.defaultValue]),
  );

  const model: Model = {
    id: toRunningHubModelId(entry.kind, entry.id),
    name: entry.name,
    provider: "RunningHub",
    providerId: RUNNINGHUB_PROVIDER_ID,
    sortFamily: RUNNINGHUB_PROVIDER_ID,
    capabilities,
    ...(!supportsAspectRatio ? { supportedRatios: [] } : {}),
    defaultParams,
    uiControls: allControls,
    createPayload(options: GenerateOptions): GenPayload {
      const inputImages: string[] = [];
      if (options.isEditMode && options.selectionImage) {
        inputImages.push(options.selectionImage);
      }
      if (Array.isArray(options.referenceImages)) {
        for (const img of options.referenceImages) {
          if (typeof img === "string" && img.trim()) {
            inputImages.push(img);
          }
        }
      }

      const rawControlValues: Record<string, ModelUiControlValue> = {};
      for (const ctrl of allControls) {
        const val = options[ctrl.id];
        if (
          typeof val === "string" ||
          typeof val === "number" ||
          typeof val === "boolean"
        ) {
          rawControlValues[ctrl.id] = val;
        }
      }
      const normalizedControls = normalizeModelUiControlValues(
        model,
        rawControlValues,
        {
          isEditMode: Boolean(options.isEditMode),
          hasImageInputs: inputImages.length > 0,
        },
      );
      const instanceType = normalizeRunningHubSubmitInstanceType(
        normalizedControls[RUNNINGHUB_INSTANCE_TYPE_CONTROL_ID],
      );
      const explicitRatio =
        typeof options.resolvedAspectRatio === "string" &&
        parseAspectRatioValue(options.resolvedAspectRatio) !== null
          ? options.resolvedAspectRatio.trim()
          : undefined;

      return {
        _rhEntryKey: entry.key,
        _rhEntryKind: entry.kind,
        _rhEntryId: entry.id,
        _rhControlValues: normalizedControls,
        ...(instanceType ? { _rhInstanceType: instanceType } : {}),
        ...(explicitRatio ? { _rhAspectRatio: explicitRatio } : {}),
        _rhIsEditMode: Boolean(options.isEditMode),
        _imagesToUpload: inputImages,
        prompt: options.prompt ?? "",
        width: options.width,
        height: options.height,
      };
    },
  };

  return model;
}

/**
 * Computes 8-aligned target dimensions for a workflow empty-latent node while
 * preserving the workflow's original total pixel budget (never passing raw
 * large canvas pixel dimensions). Returns `null` when detached + original ratio
 * so the workflow keeps its built-in width and height.
 */
export function computeRunningHubWorkflowSize(
  sizeTarget: RunningHubWorkflowSizeTarget,
  payload: GenPayload,
): { width: number; height: number } | null {
  const rawRatio =
    typeof payload._rhAspectRatio === "string"
      ? payload._rhAspectRatio
      : typeof payload.aspectRatio === "string"
        ? payload.aspectRatio
        : undefined;
  let ratio = parseAspectRatioValue(rawRatio);

  if (ratio === null) {
    if (payload._rhIsEditMode !== true) {
      return null;
    }
    const srcW = typeof payload.width === "number" ? payload.width : 0;
    const srcH = typeof payload.height === "number" ? payload.height : 0;
    if (
      !Number.isFinite(srcW) ||
      !Number.isFinite(srcH) ||
      srcW <= 0 ||
      srcH <= 0
    ) {
      return null;
    }
    ratio = srcW / srcH;
  }

  const baseArea = Math.max(
    64 * 64,
    sizeTarget.defaultWidth * sizeTarget.defaultHeight,
  );
  const width = Math.max(8, Math.round(Math.sqrt(baseArea * ratio) / 8) * 8);
  const height = Math.max(8, Math.round(Math.sqrt(baseArea / ratio) / 8) * 8);
  return { width, height };
}

export interface RunningHubSubmitPlan {
  imagesToUpload: Array<{
    slotIndex: number;
    nodeId: string;
    fieldName: string;
    dataUrl: string;
  }>;
  instanceType?: RunningHubSubmitInstanceType;
  buildNodeInfoList: (
    uploadedFileNamesBySlot: ReadonlyMap<number, string>,
  ) => RunningHubSubmitNodeInfo[];
}

/**
 * Validates required image inputs and produces the upload + `nodeInfoList` build plan.
 * - Throws before submit if the entry has IMAGE inputs but zero images were provided.
 * - If fewer images than IMAGE fields are provided, remaining IMAGE fields keep defaults.
 * - If prompt is blank, keeps the app/workflow default prompt.
 * - Never modifies array-valued link fields in workflows.
 */
export function buildRunningHubSubmitPlan(
  entry: RunningHubStoredEntry,
  payload: GenPayload,
): RunningHubSubmitPlan {
  const schema = mapRunningHubEntrySchema(entry);
  const inputImages = Array.isArray(payload._imagesToUpload)
    ? payload._imagesToUpload.filter(
        (img): img is string => typeof img === "string" && img.trim().length > 0,
      )
    : [];

  if (schema.imageSlots.length > 0 && inputImages.length === 0) {
    throw new RunningHubError("image_required", t("rh_error_image_required"));
  }

  const imagesToUpload: RunningHubSubmitPlan["imagesToUpload"] = [];
  const uploadCount = Math.min(inputImages.length, schema.imageSlots.length);
  for (let i = 0; i < uploadCount; i += 1) {
    const slot = schema.imageSlots[i];
    imagesToUpload.push({
      slotIndex: i,
      nodeId: slot.nodeId,
      fieldName: slot.fieldName,
      dataUrl: inputImages[i],
    });
  }

  const controlValues = isPlainObject(payload._rhControlValues)
    ? (payload._rhControlValues as Record<string, ModelUiControlValue>)
    : {};
  const instanceType = normalizeRunningHubSubmitInstanceType(
    payload._rhInstanceType ??
      controlValues[RUNNINGHUB_INSTANCE_TYPE_CONTROL_ID],
  );
  const userPrompt = typeof payload.prompt === "string" ? payload.prompt : "";

  const formatControlVal = (
    binding: RunningHubControlBinding,
    raw: ModelUiControlValue | undefined,
  ): string => {
    const value = raw === undefined ? binding.defaultValue : raw;
    if (typeof value === "boolean") {
      return value ? "true" : "false";
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(binding.isInteger ? Math.round(value) : value);
    }
    return String(value);
  };

  const buildNodeInfoList = (
    uploadedFileNamesBySlot: ReadonlyMap<number, string>,
  ): RunningHubSubmitNodeInfo[] => {
    if (entry.kind === "app") {
      const overrides = new Map<string, string>();
      for (let i = 0; i < schema.imageSlots.length; i += 1) {
        const slot = schema.imageSlots[i];
        const uploaded = uploadedFileNamesBySlot.get(i);
        if (uploaded) {
          overrides.set(`${slot.nodeId}:${slot.fieldName}`, uploaded);
        }
      }
      if (schema.primaryPrompt && userPrompt.trim().length > 0) {
        overrides.set(
          `${schema.primaryPrompt.nodeId}:${schema.primaryPrompt.fieldName}`,
          userPrompt,
        );
      }
      for (const binding of schema.controlBindings) {
        overrides.set(
          `${binding.nodeId}:${binding.fieldName}`,
          formatControlVal(binding, controlValues[binding.controlId]),
        );
      }

      const result: RunningHubSubmitNodeInfo[] = [];
      for (const item of schema.baseAppNodeInfoList ?? []) {
        const key = `${item.nodeId}:${item.fieldName}`;
        result.push({
          nodeId: item.nodeId,
          fieldName: item.fieldName,
          fieldValue: overrides.has(key)
            ? overrides.get(key)!
            : (item.fieldValue ?? ""),
        });
      }
      return result;
    }

    // Workflow mode: only send non-link overrides.
    const result: RunningHubSubmitNodeInfo[] = [];
    const pushOverride = (
      nodeId: string,
      fieldName: string,
      fieldValue: string,
    ) => {
      if (isWorkflowLink(schema.workflowPrompt, nodeId, fieldName)) return;
      result.push({ nodeId, fieldName, fieldValue });
    };

    for (let i = 0; i < schema.imageSlots.length; i += 1) {
      const slot = schema.imageSlots[i];
      const uploaded = uploadedFileNamesBySlot.get(i);
      if (uploaded) {
        pushOverride(slot.nodeId, slot.fieldName, uploaded);
      }
    }

    if (schema.primaryPrompt && userPrompt.trim().length > 0) {
      pushOverride(
        schema.primaryPrompt.nodeId,
        schema.primaryPrompt.fieldName,
        userPrompt,
      );
    }

    for (const binding of schema.controlBindings) {
      const formatted = formatControlVal(
        binding,
        controlValues[binding.controlId],
      );
      if (formatted !== binding.rawDefaultValue) {
        pushOverride(binding.nodeId, binding.fieldName, formatted);
      }
    }

    if (schema.sizeTarget) {
      const targetSize = computeRunningHubWorkflowSize(
        schema.sizeTarget,
        payload,
      );
      if (targetSize) {
        if (targetSize.width !== Math.round(schema.sizeTarget.defaultWidth)) {
          pushOverride(
            schema.sizeTarget.nodeId,
            schema.sizeTarget.widthField,
            String(targetSize.width),
          );
        }
        if (targetSize.height !== Math.round(schema.sizeTarget.defaultHeight)) {
          pushOverride(
            schema.sizeTarget.nodeId,
            schema.sizeTarget.heightField,
            String(targetSize.height),
          );
        }
      }
    }

    return result;
  };

  return {
    imagesToUpload,
    ...(instanceType ? { instanceType } : {}),
    buildNodeInfoList,
  };
}
