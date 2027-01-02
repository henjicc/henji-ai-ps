import { normalizeModelUiControlValues } from "../../core/models/model-ui-controls";
import type {
  GenPayload,
  Model,
  ModelCapabilities,
  ModelUiControl,
  ModelUiControlOption,
  ModelUiControlValue,
} from "../../core/types";
import {
  isToolParamVisible,
  sanitizeToolParamVisibleWhen,
  type Tool,
  type ToolParamDef,
  type ToolParamType,
  type ToolResult,
} from "../../core/types/tool";
import { getHiddenModels, getShownExtensionModels } from "../storage";
import {
  emitTaskDiagnosticPatch,
  emitTaskTraceEvent,
  extractTaskErrorPatch,
} from "../../core/types/task-diagnostic";
import type {
  ExtAllowedFunctionName,
  ExtInvokeRequest,
  ExtListLoadedResponse,
  ExtensionGenerateImageOutput,
  ExtensionGenerateImageRequest,
  HjpsModelContrib,
  HjpsModelControlPlacement,
  HjpsModelControlType,
  HjpsModelKind,
  HjpsToolContrib,
  LoadedExtensionPayload,
} from "./types";

export const EXTENSION_ID_PREFIX = "ext:";
const CANCEL_POLL_INTERVAL_MS = 50;

const MAX_MODEL_CONTROLS = 24;
const MAX_MODEL_CONTROL_ID_LEN = 64;
const MAX_MODEL_CONTROL_LABEL_LEN = 64;
const MAX_MODEL_CONTROL_OPTIONS = 200;
const MAX_MODEL_CONTROL_OPTION_VALUE_LEN = 256;
const MAX_MODEL_CONTROL_OPTION_LABEL_LEN = 64;
const MAX_MODEL_CONTROL_TEXT_DEFAULT_LEN = 500;

const ALLOWED_MODEL_CONTROL_TYPES: ReadonlySet<HjpsModelControlType> = new Set([
  "picker",
  "segments",
  "slider",
  "toggle",
  "textfield",
  "number",
]);

// Built-in `GenerateOptions` keys (src/core/types/index.ts) that extension
// controls must never shadow.
const RESERVED_MODEL_CONTROL_IDS: ReadonlySet<string> = new Set([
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
]);

const DANGEROUS_CONTROL_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "prototype",
  "constructor",
]);

export interface ExtensionDesktopBridge {
  call<T = unknown>(method: string, ...args: unknown[]): Promise<T>;
}

export interface ParsedExtensionModelId {
  readonly extId: string;
  readonly modelId: string;
  readonly providerId: string;
}

export interface ExtensionRegisteredModel {
  readonly id: string;
  readonly specId: string;
  readonly extId: string;
  readonly name: string;
  readonly kind: HjpsModelKind;
  readonly defaultHidden: boolean;
  readonly providerId: string;
  readonly providerName: string;
  readonly spec: HjpsModelContrib;
  readonly model: Model;
}

interface ActiveExtensionRecord {
  payload: LoadedExtensionPayload;
  providerId: string;
  providerName: string;
}

type ExtensionChangeListener = () => void;

const activeExtensions = new Map<string, ActiveExtensionRecord>();
const providerNameById = new Map<string, string>();
const extensionModelsById = new Map<string, ExtensionRegisteredModel>();
const extensionModelsByKind = new Map<
  HjpsModelKind,
  ExtensionRegisteredModel[]
>();
const extensionChangeListeners = new Set<ExtensionChangeListener>();
let loadedModelManager: {
  setDynamicModels: (providerId: string, models: Model[]) => void;
  clearDynamicModels: (providerId: string) => void;
} | null = null;
let loadedToolManager: {
  setDynamicTools: (sourceId: string, tools: Tool[]) => void;
  clearDynamicTools: (sourceId: string) => void;
} | null = null;
let activeBridge: ExtensionDesktopBridge | null = null;
let lastRevision = "";
let hotReloadTimer: ReturnType<typeof setInterval> | null = null;
let callSeq = 0;

function nextCallId(prefix: string): string {
  callSeq += 1;
  return `${prefix}-${Date.now()}-${callSeq}`;
}

async function ensureModelManager() {
  if (!loadedModelManager) {
    const mod = await import("../../core/models/model-manager");
    loadedModelManager = mod.ModelManager;
  }
  return loadedModelManager;
}

async function ensureToolManager() {
  if (!loadedToolManager) {
    const mod = await import("../../tools");
    loadedToolManager = mod.ToolManager;
  }
  return loadedToolManager;
}

function normalizeExtensionDefaultHidden(raw: unknown): boolean {
  return raw === true;
}

export function isExtensionModelDefaultHidden(fullModelId: string): boolean {
  const parsed = parseExtensionModelId(fullModelId);
  if (!parsed) return false;
  const normalizedId = `${parsed.providerId}:${parsed.modelId}`;
  const entry =
    extensionModelsById.get(normalizedId) ??
    extensionModelsById.get(fullModelId);
  return entry?.defaultHidden === true;
}

function isExtensionModelHidden(
  id: string,
  defaultHiddenOverride?: boolean,
): boolean {
  try {
    if (getHiddenModels([], false).includes(id)) return true;
    const defaultHidden =
      defaultHiddenOverride !== undefined
        ? defaultHiddenOverride
        : isExtensionModelDefaultHidden(id);
    if (!defaultHidden) return false;
    return !getShownExtensionModels().includes(id);
  } catch {
    return false;
  }
}

async function notifySnapshotBroadcast(): Promise<void> {
  try {
    const { scheduleSnapshotBroadcast } = await import(
      "../../webview-bridge/host/snapshot"
    );
    scheduleSnapshotBroadcast();
  } catch {
    // Host snapshot bridge may be omitted in isolated unit tests.
  }
}

function notifyExtensionsChanged(): void {
  for (const listener of extensionChangeListeners) {
    try {
      listener();
    } catch {
      // Listener errors must never block extension lifecycle updates.
    }
  }
}

export function onExtensionsChanged(
  listener: ExtensionChangeListener,
): () => void {
  extensionChangeListeners.add(listener);
  return () => {
    extensionChangeListeners.delete(listener);
  };
}

export function normalizeExtensionModelKind(raw: unknown): HjpsModelKind {
  const normalized =
    typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (
    normalized === "upscale" ||
    normalized === "outpaint" ||
    normalized === "erase"
  ) {
    return normalized;
  }
  return "image";
}

/**
 * Parse `ext:<extId>:<modelId>` while allowing `/` and `:` inside `<modelId>`.
 */
export function parseExtensionModelId(
  fullModelId: string | undefined,
): ParsedExtensionModelId | null {
  if (typeof fullModelId !== "string") return null;
  if (!fullModelId.startsWith(EXTENSION_ID_PREFIX)) return null;
  const rest = fullModelId.slice(EXTENSION_ID_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  const extId = rest.slice(0, sep).trim().toLowerCase();
  const modelId = rest.slice(sep + 1);
  if (!extId || !modelId) return null;
  return {
    extId,
    modelId,
    providerId: `${EXTENSION_ID_PREFIX}${extId}`,
  };
}

export function isExtensionModelId(modelId: string | undefined): boolean {
  return parseExtensionModelId(modelId) !== null;
}

export function isExtensionProviderId(providerId: string | undefined): boolean {
  return (
    typeof providerId === "string" &&
    providerId.toLowerCase().startsWith(EXTENSION_ID_PREFIX)
  );
}

export function isExtensionProviderEnabled(
  providerId: string | undefined,
): boolean {
  if (!isExtensionProviderId(providerId)) return false;
  return providerNameById.has(providerId!.toLowerCase());
}

export function getEnabledExtensionProviders(): Array<{
  id: string;
  name: string;
}> {
  return [...providerNameById.entries()].map(([id, name]) => ({ id, name }));
}

export function getExtensionProviderLabel(
  providerId: string,
): string | undefined {
  return providerNameById.get(providerId.toLowerCase());
}

export function getExtensionModelsByKind(
  kind: HjpsModelKind,
  options?: { includeHidden?: boolean },
): ExtensionRegisteredModel[] {
  const list = extensionModelsByKind.get(kind);
  if (!list || list.length === 0) return [];
  if (options?.includeHidden) return [...list];
  let hiddenSet: Set<string>;
  let shownSet: Set<string>;
  try {
    hiddenSet = new Set(getHiddenModels([], false));
    shownSet = new Set(getShownExtensionModels());
  } catch {
    return [...list];
  }
  return list.filter(
    (entry) =>
      !hiddenSet.has(entry.id) &&
      (!entry.defaultHidden || shownSet.has(entry.id)),
  );
}

export function findExtensionModelById(
  fullModelId: string,
  options?: { kind?: HjpsModelKind; includeHidden?: boolean },
): ExtensionRegisteredModel | undefined {
  const parsed = parseExtensionModelId(fullModelId);
  if (!parsed) return undefined;
  const normalizedId = `${parsed.providerId}:${parsed.modelId}`;
  const entry =
    extensionModelsById.get(normalizedId) ??
    extensionModelsById.get(fullModelId);
  if (!entry) return undefined;
  if (options?.kind && entry.kind !== options.kind) return undefined;
  if (
    !options?.includeHidden &&
    isExtensionModelHidden(entry.id, entry.defaultHidden)
  ) {
    return undefined;
  }
  return entry;
}

export function assertExtensionModelEnabled(
  fullModelId: string,
  options?: { kind?: HjpsModelKind },
): ExtensionRegisteredModel {
  const parsed = parseExtensionModelId(fullModelId);
  if (!parsed) {
    throw new Error(`无效的扩展模型 ID：${fullModelId}`);
  }
  if (!activeExtensions.has(parsed.extId)) {
    throw new Error(`扩展「${parsed.extId}」未启用或未加载`);
  }
  const entry = findExtensionModelById(fullModelId, {
    kind: options?.kind,
    includeHidden: true,
  });
  if (!entry) {
    throw new Error(`扩展模型「${fullModelId}」不可用或不支持当前工具`);
  }
  return entry;
}

function normalizeModelCapabilities(
  raw: HjpsModelContrib["capabilities"],
  kind: HjpsModelKind = "image",
): ModelCapabilities {
  if (!raw) {
    return {
      generate: kind === "image",
      edit: true,
      ref_images: true,
      ref_images_generate: true,
      maxRefImages: 4,
      maxRefImagesGenerate: 4,
      ...(kind === "outpaint" ? { promptOptional: true } : {}),
    };
  }
  if (Array.isArray(raw)) {
    const set = new Set(raw.map((s) => String(s).trim().toLowerCase()));
    const canGenerate =
      set.has("generate") ||
      set.has("text-to-image") ||
      set.has("t2i") ||
      (kind === "image" && set.size === 0);
    const canEdit =
      kind === "outpaint" ||
      set.has("edit") ||
      set.has("image-to-image") ||
      set.has("i2i");
    return {
      generate: canGenerate,
      edit: canEdit,
      ref_images: canEdit || set.has("ref_images") || set.has("reference"),
      ref_images_generate:
        set.has("ref_images") || set.has("reference") || canEdit,
      maxRefImages: 4,
      maxRefImagesGenerate: 4,
      resolution: set.has("resolution"),
      quality_select: set.has("quality"),
      promptOptional: set.has("prompt_optional") || kind === "outpaint",
    };
  }
  return {
    generate: raw.generate ?? kind === "image",
    edit: kind === "outpaint" ? true : (raw.edit ?? true),
    ref_images: raw.ref_images ?? true,
    ref_images_generate: raw.ref_images_generate ?? true,
    maxRefImages: raw.maxRefImages ?? 4,
    maxRefImagesGenerate: raw.maxRefImagesGenerate ?? 4,
    ...(kind === "outpaint" && raw.promptOptional === undefined
      ? { promptOptional: true }
      : {}),
    ...raw,
  };
}

async function invokeIsolatedExtension<T>(
  extId: string,
  fnName: ExtAllowedFunctionName,
  argsJson: unknown[],
  opts?: { callId?: string; isCancelled?: () => boolean },
): Promise<T> {
  const bridge = activeBridge;
  if (!bridge) {
    throw new Error(`扩展宿主桥接未就绪，无法调用「${extId}」`);
  }
  if (opts?.isCancelled?.()) {
    throw new Error("Cancelled");
  }

  const callId = opts?.callId?.trim() || nextCallId(`ext-${extId}-${fnName}`);
  const req: ExtInvokeRequest = {
    extId,
    fnName,
    argsJson,
    callId,
  };

  let cancelTimer: ReturnType<typeof setInterval> | null = null;
  let cancelSent = false;
  let settled = false;

  const invokePromise = bridge.call<T>("DesktopHost.ExtInvoke", req);

  if (!opts?.isCancelled) {
    return await invokePromise;
  }

  const isCancelled = opts.isCancelled;
  return await new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      if (cancelTimer !== null) {
        clearInterval(cancelTimer);
        cancelTimer = null;
      }
    };

    const triggerCancel = () => {
      if (cancelSent) return;
      cancelSent = true;
      cleanup();
      void bridge.call("DesktopHost.ExtCancel", callId).catch(() => {});
      if (!settled) {
        settled = true;
        reject(new Error("Cancelled"));
      }
    };

    if (isCancelled()) {
      triggerCancel();
      void invokePromise.catch(() => {});
      return;
    }

    cancelTimer = setInterval(() => {
      if (isCancelled()) {
        triggerCancel();
      }
    }, CANCEL_POLL_INTERVAL_MS);

    invokePromise.then(
      (value) => {
        cleanup();
        if (settled) return;
        if (isCancelled()) {
          settled = true;
          reject(new Error("Cancelled"));
          return;
        }
        settled = true;
        resolve(value);
      },
      (err) => {
        cleanup();
        if (settled) return;
        settled = true;
        if (isCancelled()) {
          reject(new Error("Cancelled"));
          return;
        }
        reject(err);
      },
    );
  });
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001f\u007f]/g;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function truncateRunes(value: string, maxRunes: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxRunes) return value;
  return chars.slice(0, maxRunes).join("");
}

function cleanDisplayString(raw: unknown, maxRunes: number): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replace(CONTROL_CHAR_GLOBAL_RE, "").trim();
  if (!cleaned) return "";
  return truncateRunes(cleaned, maxRunes);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isValidModelControlId(id: string): boolean {
  if (!id || Array.from(id).length > MAX_MODEL_CONTROL_ID_LEN) return false;
  if (CONTROL_CHAR_RE.test(id)) return false;
  if (RESERVED_MODEL_CONTROL_IDS.has(id)) return false;
  if (
    DANGEROUS_CONTROL_KEYS.has(id) ||
    Object.prototype.hasOwnProperty.call(Object.prototype, id)
  ) {
    return false;
  }
  return true;
}

function isValidControlOptionValue(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  if (raw.length === 0 || raw.trim().length === 0) return false;
  if (CONTROL_CHAR_RE.test(raw)) return false;
  if (Array.from(raw).length > MAX_MODEL_CONTROL_OPTION_VALUE_LEN) return false;
  return true;
}

function sanitizeControlOptions(rawOptions: unknown): ModelUiControlOption[] {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) return [];
  const out: ModelUiControlOption[] = [];
  const seenValues = new Set<string>();
  for (const item of rawOptions) {
    let value = "";
    let label = "";
    if (typeof item === "string") {
      if (!isValidControlOptionValue(item)) continue;
      value = item;
      label = cleanDisplayString(item, MAX_MODEL_CONTROL_OPTION_LABEL_LEN);
    } else if (isPlainRecord(item)) {
      const rawVal = ownProp(item, "value");
      if (!isValidControlOptionValue(rawVal)) continue;
      value = rawVal;
      label =
        cleanDisplayString(
          ownProp(item, "label"),
          MAX_MODEL_CONTROL_OPTION_LABEL_LEN,
        ) || cleanDisplayString(rawVal, MAX_MODEL_CONTROL_OPTION_LABEL_LEN);
    } else {
      continue;
    }
    if (seenValues.has(value)) continue;
    seenValues.add(value);
    out.push({ value, label });
    if (out.length >= MAX_MODEL_CONTROL_OPTIONS) break;
  }
  return out;
}

function mapControlTypeToToolParamType(
  type: HjpsModelControlType,
): ToolParamType {
  switch (type) {
    case "picker":
    case "segments":
      return "select";
    case "slider":
      return "slider";
    case "toggle":
      return "checkbox";
    case "textfield":
      return "textfield";
    case "number":
      return "number";
  }
}

interface SanitizedControlCandidate {
  control: ModelUiControl;
  rawVisibleWhen: unknown;
}

function sanitizeExtensionModelControls(
  rawControls: unknown,
): readonly ModelUiControl[] {
  if (!Array.isArray(rawControls) || rawControls.length === 0) return [];

  const candidates: SanitizedControlCandidate[] = [];
  const seenIds = new Set<string>();

  for (const raw of rawControls) {
    if (!isPlainRecord(raw)) continue;

    const rawId = ownProp(raw, "id");
    if (typeof rawId !== "string") continue;
    const id = rawId.trim();
    if (!isValidModelControlId(id) || seenIds.has(id)) continue;

    const rawType = ownProp(raw, "type");
    if (
      typeof rawType !== "string" ||
      !ALLOWED_MODEL_CONTROL_TYPES.has(rawType as HjpsModelControlType)
    ) {
      continue;
    }
    const type = rawType as HjpsModelControlType;

    const label =
      cleanDisplayString(ownProp(raw, "label"), MAX_MODEL_CONTROL_LABEL_LEN) ||
      id;
    const rawPlacement = ownProp(raw, "placement");
    const placement: HjpsModelControlPlacement =
      rawPlacement === "advanced" ? "advanced" : "primary";
    const rawDefault = ownProp(raw, "default");

    let defaultValue: ModelUiControlValue;
    let options: ModelUiControlOption[] | undefined;
    let min: number | undefined;
    let max: number | undefined;
    let step: number | undefined;

    if (type === "picker" || type === "segments") {
      options = sanitizeControlOptions(ownProp(raw, "options"));
      if (options.length === 0) continue;
      defaultValue =
        typeof rawDefault === "string" &&
        options.some((o) => o.value === rawDefault)
          ? rawDefault
          : options[0].value;
    } else if (type === "slider" || type === "number") {
      const rawMin = ownProp(raw, "min");
      const rawMax = ownProp(raw, "max");
      const rawStep = ownProp(raw, "step");
      min = isFiniteNumber(rawMin) ? rawMin : undefined;
      max = isFiniteNumber(rawMax) ? rawMax : undefined;
      step = isFiniteNumber(rawStep) && rawStep > 0 ? rawStep : undefined;

      if (min !== undefined && max !== undefined && min > max) continue;
      if (type === "slider") {
        min = min ?? 0;
        max = max ?? 100;
        if (min >= max) continue;
      }

      let def = isFiniteNumber(rawDefault)
        ? rawDefault
        : min !== undefined
          ? min
          : 0;
      if (min !== undefined && def < min) def = min;
      if (max !== undefined && def > max) def = max;
      defaultValue = def;
    } else if (type === "toggle") {
      defaultValue = rawDefault === true;
    } else {
      defaultValue =
        typeof rawDefault === "string"
          ? truncateRunes(
              rawDefault.replace(CONTROL_CHAR_GLOBAL_RE, ""),
              MAX_MODEL_CONTROL_TEXT_DEFAULT_LEN,
            )
          : "";
    }

    seenIds.add(id);
    candidates.push({
      control: {
        id,
        labelKey: "",
        label,
        type,
        placement,
        defaultValue,
        ...(options ? { options } : {}),
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(step !== undefined ? { step } : {}),
      },
      rawVisibleWhen: ownProp(raw, "visibleWhen"),
    });

    if (candidates.length >= MAX_MODEL_CONTROLS) break;
  }

  if (candidates.length === 0) return [];

  const allValidIds = new Set(candidates.map((c) => c.control.id));
  const toolParamViews: ToolParamDef[] = candidates.map((c) => {
    const peerIds = new Set(allValidIds);
    peerIds.delete(c.control.id);
    const visibleWhen = sanitizeToolParamVisibleWhen(
      c.rawVisibleWhen,
      peerIds,
    );
    return {
      id: c.control.id,
      type: mapControlTypeToToolParamType(
        c.control.type as HjpsModelControlType,
      ),
      default: c.control.defaultValue,
      ...(visibleWhen ? { visibleWhen } : {}),
    };
  });

  return candidates.map((c, index) => {
    const view = toolParamViews[index];
    if (!view.visibleWhen) return c.control;
    return {
      ...c.control,
      visibleWhen: (values) => isToolParamVisible(view, toolParamViews, values),
    };
  });
}

function buildDynamicModel(
  record: ActiveExtensionRecord,
  spec: HjpsModelContrib,
  kind: HjpsModelKind,
  defaultHidden: boolean,
): Model {
  const fullId = `${record.providerId}:${spec.id}`;
  const caps = normalizeModelCapabilities(spec.capabilities, kind);
  // Erase panel does not support generic ModelUiControl rendering or visibleWhen.
  const uiControls =
    kind === "erase" ? [] : sanitizeExtensionModelControls(spec.controls);

  const model: Model = {
    id: fullId,
    name: spec.name || spec.id,
    provider: record.providerName,
    providerId: record.providerId,
    apiModelId: spec.id,
    ...(defaultHidden ? { defaultHidden: true } : {}),
    capabilities: caps,
    supportedRatios: spec.supportedRatios,
    resolutionOptions: spec.resolutionOptions,
    qualityOptions: spec.qualityOptions,
    defaultParams: spec.defaultParams,
    ...(uiControls.length > 0 ? { uiControls } : {}),
    createPayload(options): GenPayload {
      const inputImages: string[] = [];
      if (options.isEditMode && options.selectionImage) {
        inputImages.push(options.selectionImage);
      }
      if (Array.isArray(options.referenceImages)) {
        for (const img of options.referenceImages) {
          if (typeof img === "string" && img.trim()) inputImages.push(img);
        }
      }
      const rawOptions: Record<string, unknown> = { ...options };
      if (uiControls.length > 0) {
        const controlInput: Record<string, ModelUiControlValue> = {};
        for (const ctrl of uiControls) {
          const v = options[ctrl.id];
          if (
            typeof v === "string" ||
            typeof v === "number" ||
            typeof v === "boolean"
          ) {
            controlInput[ctrl.id] = v;
          }
        }
        const normalizedControls = normalizeModelUiControlValues(
          model,
          controlInput,
          {
            isEditMode: Boolean(options.isEditMode),
            hasImageInputs: inputImages.length > 0,
          },
        );
        Object.assign(rawOptions, normalizedControls);
      }
      return {
        prompt: options.prompt,
        aspectRatio: options.resolvedAspectRatio,
        resolution: options.resolution,
        quality: options.quality,
        _imagesToUpload: inputImages,
        _extWidth: options.width,
        _extHeight: options.height,
        _extIsEditMode: Boolean(options.isEditMode),
        _extModelSpecId: spec.id,
        _extTask: kind,
        _extRawOptions: rawOptions,
      };
    },
  };
  return model;
}

function sanitizeExtensionToolParameters(rawParams: unknown): ToolParamDef[] {
  if (!Array.isArray(rawParams) || rawParams.length === 0) return [];
  const rawItems = rawParams.filter(
    (item): item is ToolParamDef =>
      Boolean(item) &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      typeof (item as { id?: unknown }).id === "string" &&
      Boolean((item as { id: string }).id.trim()),
  );
  const validIds = new Set(rawItems.map((p) => p.id));
  return rawItems.map((item) => {
    const visibleWhen = sanitizeToolParamVisibleWhen(
      (item as { visibleWhen?: unknown }).visibleWhen,
      validIds,
    );
    return {
      id: item.id,
      type: item.type,
      ...(item.label !== undefined ? { label: item.label } : {}),
      ...(item.default !== undefined ? { default: item.default } : {}),
      ...(item.options !== undefined ? { options: item.options } : {}),
      ...(item.min !== undefined ? { min: item.min } : {}),
      ...(item.max !== undefined ? { max: item.max } : {}),
      ...(item.step !== undefined ? { step: item.step } : {}),
      ...(item.placeholder !== undefined
        ? { placeholder: item.placeholder }
        : {}),
      ...(visibleWhen ? { visibleWhen } : {}),
    };
  });
}

function buildDynamicTool(
  record: ActiveExtensionRecord,
  spec: HjpsToolContrib,
  isCommand: boolean,
): Tool {
  const fullId = `${EXTENSION_ID_PREFIX}${record.payload.id}:${spec.id}`;
  const fnName: ExtAllowedFunctionName = isCommand ? "runCommand" : "runTool";
  return {
    id: fullId,
    name: spec.name || spec.id,
    description: spec.description || "",
    parameters: sanitizeExtensionToolParameters(spec.parameters),
    async execute(params): Promise<ToolResult> {
      const raw = await invokeIsolatedExtension<unknown>(
        record.payload.id,
        fnName,
        [spec.id, params as Record<string, unknown>],
      );
      if (typeof raw === "string") {
        return { success: true, message: raw };
      }
      if (raw && typeof raw === "object" && "success" in raw) {
        return raw as ToolResult;
      }
      return { success: true, message: "执行完成" };
    },
  };
}

function normalizeGenerateOutput(out: ExtensionGenerateImageOutput): string[] {
  if (!out) return [];
  if (typeof out === "string") return out.trim() ? [out.trim()] : [];
  if (Array.isArray(out)) {
    return out
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
  }
  if (typeof out === "object") {
    const list = out.images ?? out.urls ?? (out.url ? [out.url] : []);
    return Array.isArray(list)
      ? list
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter(Boolean)
      : [];
  }
  return [];
}

/** Execute an extension-backed image/tool model (`image` / `upscale` / `outpaint` / `erase`)
 *  inside the Go-managed isolated JS runtime. */
export async function executeExtensionImageGeneration(
  fullModelId: string,
  payload: GenPayload,
  opts: { requestId?: string; isCancelled?: () => boolean },
): Promise<string[]> {
  if (opts.isCancelled?.()) {
    throw new Error("Cancelled");
  }
  const parsed = parseExtensionModelId(fullModelId);
  if (!parsed) {
    throw new Error(`无效的扩展模型 ID：${fullModelId}`);
  }
  if (!activeExtensions.has(parsed.extId)) {
    throw new Error(`扩展「${parsed.extId}」未启用或未加载`);
  }

  const registered = findExtensionModelById(fullModelId, {
    includeHidden: true,
  });
  const explicitTask =
    payload._extTask === "image" ||
    payload._extTask === "upscale" ||
    payload._extTask === "outpaint" ||
    payload._extTask === "erase"
      ? (payload._extTask as HjpsModelKind)
      : undefined;
  const task: HjpsModelKind = explicitTask ?? registered?.kind ?? "image";
  const maskImage =
    typeof payload._extMaskImage === "string" && payload._extMaskImage.trim()
      ? payload._extMaskImage
      : undefined;

  const req: ExtensionGenerateImageRequest = {
    modelId: parsed.modelId,
    task,
    prompt: String(payload.prompt ?? ""),
    isEditMode: Boolean(payload._extIsEditMode),
    width: typeof payload._extWidth === "number" ? payload._extWidth : undefined,
    height:
      typeof payload._extHeight === "number" ? payload._extHeight : undefined,
    aspectRatio: payload.aspectRatio,
    resolution: payload.resolution,
    quality: payload.quality,
    inputImages: Array.isArray(payload._imagesToUpload)
      ? payload._imagesToUpload
      : [],
    ...(maskImage ? { maskImage } : {}),
    params: (payload._extRawOptions ?? {}) as Record<string, unknown>,
    requestId: opts.requestId,
  };

  if (opts.requestId) {
    if (req.inputImages && req.inputImages.length > 0) {
      emitTaskTraceEvent(opts.requestId, "upload", {
        detail: "extension_inputs",
        dedupeSameStage: true,
        meta: { count: req.inputImages.length },
      });
    }
    emitTaskTraceEvent(opts.requestId, "submit", {
      detail: fullModelId,
      dedupeSameStage: true,
      patch: { providerId: parsed.providerId },
    });
  }

  let out: ExtensionGenerateImageOutput;
  try {
    out = await invokeIsolatedExtension<ExtensionGenerateImageOutput>(
      parsed.extId,
      "generateImage",
      [req],
      {
        callId: opts.requestId,
        isCancelled: opts.isCancelled,
      },
    );
  } catch (error) {
    if (opts.requestId) {
      emitTaskDiagnosticPatch(opts.requestId, extractTaskErrorPatch(error));
    }
    throw error;
  }
  if (opts.isCancelled?.()) {
    throw new Error("Cancelled");
  }
  return normalizeGenerateOutput(out);
}

function resetLoadedExtensions(silent: boolean): void {
  const hadExtensions =
    activeExtensions.size > 0 ||
    providerNameById.size > 0 ||
    extensionModelsById.size > 0;
  for (const [extId, rec] of activeExtensions.entries()) {
    loadedModelManager?.clearDynamicModels(rec.providerId);
    loadedToolManager?.clearDynamicTools(`${EXTENSION_ID_PREFIX}${extId}`);
  }
  activeExtensions.clear();
  providerNameById.clear();
  extensionModelsById.clear();
  extensionModelsByKind.clear();
  if (!silent && hadExtensions) {
    notifyExtensionsChanged();
    void notifySnapshotBroadcast();
  }
}

/** Clear every currently mounted extension metadata entry (primarily used by reload & tests). */
export function clearLoadedExtensions(): void {
  resetLoadedExtensions(false);
}

/** Register metadata, merged models, and tools for every enabled `.hjps` extension.
 *  Extension code never enters the main JS runtime. */
export async function hydrateExtensions(
  bridge?: ExtensionDesktopBridge,
): Promise<number> {
  const b = bridge ?? activeBridge;
  if (!b) return 0;
  activeBridge = b;

  let resp: ExtListLoadedResponse | null = null;
  try {
    resp = await b.call<ExtListLoadedResponse>("DesktopHost.ExtListLoaded");
  } catch (err) {
    console.warn(
      "[Extensions] ExtListLoaded failed:",
      err instanceof Error ? err.message : String(err),
    );
    return 0;
  }

  lastRevision = resp?.revision ?? "";
  resetLoadedExtensions(true);

  const loadedList = Array.isArray(resp?.extensions) ? resp.extensions : [];
  let loadedCount = 0;

  for (const item of loadedList) {
    try {
      const extId = String(item.id || item.manifest?.id || "")
        .trim()
        .toLowerCase();
      if (!extId || !item.manifest) continue;
      const providerId = `${EXTENSION_ID_PREFIX}${extId}`;
      const providerName =
        item.manifest.contributes?.provider?.name?.trim() ||
        item.manifest.name?.trim() ||
        extId;

      const rec: ActiveExtensionRecord = {
        payload: { ...item, id: extId },
        providerId,
        providerName,
      };
      activeExtensions.set(extId, rec);

      const models = Array.isArray(item.models)
        ? item.models
        : (item.manifest.contributes?.models ?? []);
      if (models.length > 0) {
        providerNameById.set(providerId, providerName);
        const imageModels: Model[] = [];
        for (const m of models) {
          if (!m || typeof m.id !== "string" || !m.id.trim()) continue;
          const kind = normalizeExtensionModelKind(m.kind);
          const defaultHidden = normalizeExtensionDefaultHidden(
            (m as { defaultHidden?: unknown }).defaultHidden,
          );
          const built = buildDynamicModel(rec, m, kind, defaultHidden);
          const registered: ExtensionRegisteredModel = {
            id: built.id,
            specId: m.id,
            extId,
            name: built.name,
            kind,
            defaultHidden,
            providerId,
            providerName,
            spec: m,
            model: built,
          };
          extensionModelsById.set(registered.id, registered);
          const bucket = extensionModelsByKind.get(kind);
          if (bucket) {
            bucket.push(registered);
          } else {
            extensionModelsByKind.set(kind, [registered]);
          }
          if (kind === "image") {
            imageModels.push(built);
          }
        }
        if (imageModels.length > 0) {
          const modelManager = await ensureModelManager();
          modelManager.setDynamicModels(providerId, imageModels);
        }
      }

      const tools: Tool[] = [];
      for (const toolSpec of item.manifest.contributes?.tools ?? []) {
        tools.push(buildDynamicTool(rec, toolSpec, false));
      }
      for (const cmdSpec of item.manifest.contributes?.commands ?? []) {
        tools.push(buildDynamicTool(rec, cmdSpec, true));
      }
      if (tools.length > 0) {
        const toolManager = await ensureToolManager();
        toolManager.setDynamicTools(`${EXTENSION_ID_PREFIX}${extId}`, tools);
      }
      loadedCount += 1;
    } catch (err) {
      console.warn(
        `[Extensions] failed to register extension ${item?.id}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  notifyExtensionsChanged();
  await notifySnapshotBroadcast();
  return loadedCount;
}

/** Lightweight revision check so Manager installs/toggles/config/model-cache changes take effect live. */
export function startExtensionHotReload(
  bridge: ExtensionDesktopBridge,
  intervalMs = 2500,
  onTick?: (info: { extensionsReloaded: boolean }) => Promise<void> | void,
): () => void {
  activeBridge = bridge;
  if (hotReloadTimer !== null) {
    clearInterval(hotReloadTimer);
    hotReloadTimer = null;
  }
  let checking = false;
  hotReloadTimer = setInterval(() => {
    if (checking) return;
    checking = true;
    void (async () => {
      let extensionsReloaded = false;
      try {
        const rev = await bridge.call<string>("DesktopHost.ExtRevision");
        if (typeof rev === "string" && rev !== lastRevision) {
          await hydrateExtensions(bridge);
          extensionsReloaded = true;
        }
      } catch {
        // Ignore transient bridge errors; next tick retries.
      }
      if (onTick) {
        try {
          await onTick({ extensionsReloaded });
        } catch {
          // Ignore transient sync errors; next tick retries.
        }
      }
    })().finally(() => {
      checking = false;
    });
  }, intervalMs);

  return () => {
    if (hotReloadTimer !== null) {
      clearInterval(hotReloadTimer);
      hotReloadTimer = null;
    }
  };
}
