/* eslint-disable @typescript-eslint/no-explicit-any */

import type { GenPayload, Model, ModelCapabilities } from "../../core/types";
import type { Tool, ToolResult } from "../../core/types/tool";
import { photoshop } from "../../globals";
import { getHiddenModels } from "../storage";
import type {
  ExtFetchInit,
  ExtFetchResult,
  ExtListLoadedResponse,
  ExtensionContext,
  ExtensionGenerateImageOutput,
  ExtensionGenerateImageRequest,
  ExtensionModule,
  ExtensionPhotoshopAPI,
  HjpsModelContrib,
  HjpsModelKind,
  HjpsToolContrib,
  LoadedExtensionPayload,
} from "./types";

export const EXTENSION_ID_PREFIX = "ext:";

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
  readonly providerId: string;
  readonly providerName: string;
  readonly spec: HjpsModelContrib;
  readonly model: Model;
}

interface ActiveExtensionRecord {
  payload: LoadedExtensionPayload;
  providerId: string;
  providerName: string;
  module: ExtensionModule;
  context: ExtensionContext;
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

function isExtensionModelHidden(id: string): boolean {
  try {
    return getHiddenModels([], false).includes(id);
  } catch {
    return false;
  }
}

function emitExtensionToast(
  message: string,
  tone: "info" | "success" | "error",
): void {
  void import("../../webview-bridge/host/connection")
    .then(({ emitToast }) => {
      emitToast(message, tone, "ai-gen-panel");
    })
    .catch(() => {});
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
  return list.filter((entry) => !isExtensionModelHidden(entry.id));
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
  if (!options?.includeHidden && isExtensionModelHidden(entry.id)) {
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

/**
 * Lightweight ESM -> CommonJS transform so extension authors (and AI agents) can write
 * either `module.exports = { ... }` or `export default { ... }` / `export async function ...`.
 */
export function transpileSimpleEsmToCjs(source: string): string {
  let code = String(source || "");
  code = code.replace(
    /^\s*export\s+default\s+/gm,
    "module.exports = ",
  );
  code = code.replace(
    /^\s*export\s+async\s+function\s+([A-Za-z_$][\w$]*)/gm,
    "exports.$1 = async function $1",
  );
  code = code.replace(
    /^\s*export\s+function\s+([A-Za-z_$][\w$]*)/gm,
    "exports.$1 = function $1",
  );
  code = code.replace(
    /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gm,
    "exports.$1 =",
  );
  return code;
}

export function compileExtensionModule(
  extId: string,
  source: string,
): ExtensionModule {
  const cjs = transpileSimpleEsmToCjs(source);
  const mod: { exports: any } = { exports: {} };
  const fn = new Function(
    "module",
    "exports",
    `"use strict";\n${cjs}\n`,
  );
  fn(mod, mod.exports);
  const exported =
    mod.exports && typeof mod.exports === "object" && mod.exports.default
      ? mod.exports.default
      : mod.exports;
  if (!exported || typeof exported !== "object") {
    throw new Error(`扩展「${extId}」未导出有效对象`);
  }
  return exported as ExtensionModule;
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

function buildScopedPhotoshopApi(
  perms: readonly string[] | undefined,
): ExtensionPhotoshopAPI | undefined {
  if (!Array.isArray(perms) || perms.length === 0) return undefined;
  const allowSet = new Set(perms.map((p) => String(p).trim().toLowerCase()));
  const allowBatchPlay =
    allowSet.has("*") ||
    allowSet.has("batchplay") ||
    allowSet.has("write") ||
    allowSet.has("layers") ||
    allowSet.has("document");

  const api: ExtensionPhotoshopAPI = {
    getActiveDocument() {
      const doc: any = photoshop?.app?.activeDocument;
      if (!doc) return null;
      const rawLayers = Array.isArray(doc.layers) ? doc.layers : [];
      return {
        id: Number(doc.id ?? 0),
        title: String(doc.title ?? doc.name ?? ""),
        width: Number(doc.width ?? 0),
        height: Number(doc.height ?? 0),
        layers: rawLayers.map((l: any) => ({
          id: Number(l?.id ?? 0),
          name: String(l?.name ?? ""),
          visible: Boolean(l?.visible ?? true),
        })),
      };
    },
  };

  if (allowBatchPlay) {
    api.batchPlay = async (descriptors, options) => {
      return await photoshop.core.executeAsModal(
        async () => {
          return (await photoshop.action.batchPlay(
            descriptors as any,
            (options ?? {}) as any,
          )) as unknown[];
        },
        { commandName: "痕迹 AI 扩展操作" },
      );
    };
  }

  return api;
}

function buildExtensionContext(
  payload: LoadedExtensionPayload,
  bridge: ExtensionDesktopBridge,
): ExtensionContext {
  const extId = payload.id;
  const configDefaults: Record<string, string> = {};
  for (const field of payload.manifest.settings ?? []) {
    if (!field.secret && field.id && typeof field.default === "string") {
      configDefaults[field.id] = field.default;
    }
  }
  const mergedConfig = Object.freeze({
    ...configDefaults,
    ...(payload.config ?? {}),
  });

  const kvPrefix = `henji_ext_kv_${extId}_`;
  const psApi = buildScopedPhotoshopApi(payload.manifest.permissions?.photoshop);

  const doFetch = async (
    url: string,
    init?: ExtFetchInit,
  ): Promise<ExtFetchResult> => {
    const headers: Record<string, string> = { ...(init?.headers ?? {}) };
    let bodyText = "";
    if (typeof init?.body === "string") {
      bodyText = init.body;
    } else if (init?.body && typeof init.body === "object") {
      bodyText = JSON.stringify(init.body);
      const hasCT = Object.keys(headers).some(
        (k) => k.toLowerCase() === "content-type",
      );
      if (!hasCT) headers["Content-Type"] = "application/json";
    }
    const raw = await bridge.call<{
      status: number;
      statusText: string;
      headers: Record<string, string>;
      bodyText?: string;
      bodyBase64?: string;
      isBinary?: boolean;
    }>("DesktopHost.ExtFetch", {
      extId,
      url,
      method: init?.method ?? "GET",
      headers,
      bodyText,
      bodyBase64: init?.bodyBase64 ?? "",
      timeoutMs: init?.timeoutMs ?? 90_000,
      useSessionCookies: Boolean(init?.useSessionCookies),
      useOAuthToken: Boolean(init?.useOAuthToken),
      responseType: init?.responseType ?? "auto",
    });
    const text = raw?.bodyText ?? "";
    const status = Number(raw?.status ?? 0);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: raw?.statusText ?? "",
      headers: raw?.headers ?? {},
      text,
      base64: raw?.bodyBase64 ?? "",
      isBinary: Boolean(raw?.isBinary),
      json<T = unknown>() {
        return JSON.parse(text) as T;
      },
    };
  };

  return {
    id: extId,
    manifest: payload.manifest,
    config: mergedConfig,
    hasWebSession: Boolean(payload.hasWebSession),
    secrets: {
      async get(key: string) {
        return (
          (await bridge.call<string>("DesktopHost.ExtGetSecret", extId, key)) ??
          ""
        );
      },
      async set(key: string, value: string) {
        await bridge.call("DesktopHost.ExtSetSecret", extId, key, value);
      },
    },
    storage: {
      get(key: string) {
        try {
          return globalThis.localStorage?.getItem(kvPrefix + key) ?? null;
        } catch {
          return null;
        }
      },
      set(key: string, value: string) {
        try {
          globalThis.localStorage?.setItem(kvPrefix + key, String(value));
        } catch {
          // Ignore quota errors in sandboxed KV
        }
      },
      remove(key: string) {
        try {
          globalThis.localStorage?.removeItem(kvPrefix + key);
        } catch {
          // Ignore
        }
      },
    },
    http: {
      fetch: doFetch,
      async fetchJson<T = unknown>(url: string, init?: ExtFetchInit) {
        const res = await doFetch(url, init);
        if (!res.ok) {
          throw new Error(
            `HTTP ${res.status}: ${res.text.slice(0, 240) || res.statusText}`,
          );
        }
        return res.json<T>();
      },
    },
    ...(psApi ? { ps: psApi } : {}),
    toast(message, kind = "info") {
      const tone = kind === "warning" ? "info" : kind;
      emitExtensionToast(String(message ?? ""), tone);
    },
  };
}

function buildDynamicModel(
  record: ActiveExtensionRecord,
  spec: HjpsModelContrib,
  kind: HjpsModelKind,
): Model {
  const fullId = `${record.providerId}:${spec.id}`;
  const caps = normalizeModelCapabilities(spec.capabilities, kind);
  return {
    id: fullId,
    name: spec.name || spec.id,
    provider: record.providerName,
    providerId: record.providerId,
    apiModelId: spec.id,
    capabilities: caps,
    supportedRatios: spec.supportedRatios,
    resolutionOptions: spec.resolutionOptions,
    qualityOptions: spec.qualityOptions,
    defaultParams: spec.defaultParams,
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
        _extRawOptions: { ...options },
      };
    },
  };
}

function buildDynamicTool(
  record: ActiveExtensionRecord,
  spec: HjpsToolContrib,
  isCommand: boolean,
): Tool {
  const fullId = `${EXTENSION_ID_PREFIX}${record.payload.id}:${spec.id}`;
  return {
    id: fullId,
    name: spec.name || spec.id,
    description: spec.description || "",
    parameters: Array.isArray(spec.parameters) ? spec.parameters : [],
    async execute(params): Promise<ToolResult> {
      const handler = isCommand
        ? (record.module.runCommand ?? record.module.runTool)
        : (record.module.runTool ?? record.module.runCommand);
      if (typeof handler !== "function") {
        return {
          success: false,
          message: `扩展「${record.payload.manifest.name}」未实现工具执行函数`,
        };
      }
      const raw = await handler(
        record.context,
        spec.id,
        params as Record<string, unknown>,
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

/** Execute an extension-backed image/tool model (`image` / `upscale` / `outpaint` / `erase`). */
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
  const record = activeExtensions.get(parsed.extId);
  if (!record) {
    throw new Error(`扩展「${parsed.extId}」未启用或未加载`);
  }
  if (typeof record.module.generateImage !== "function") {
    throw new Error(`扩展「${record.payload.manifest.name}」未实现 generateImage`);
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
    isCancelled: opts.isCancelled,
  };

  const out = await record.module.generateImage(record.context, req);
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

/** Clear every currently mounted extension (primarily used by reload & tests). */
export function clearLoadedExtensions(): void {
  resetLoadedExtensions(false);
}

/** Load and mount every enabled `.hjps` extension from the Go desktop host. */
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
      if (!extId || !item.code) continue;
      const mod = compileExtensionModule(extId, item.code);
      const ctx = buildExtensionContext(item, b);
      const providerId = `${EXTENSION_ID_PREFIX}${extId}`;
      const providerName =
        item.manifest?.contributes?.provider?.name?.trim() ||
        item.manifest?.name?.trim() ||
        extId;

      const rec: ActiveExtensionRecord = {
        payload: item,
        providerId,
        providerName,
        module: mod,
        context: ctx,
      };
      activeExtensions.set(extId, rec);

      const models = item.manifest?.contributes?.models ?? [];
      if (models.length > 0) {
        providerNameById.set(providerId, providerName);
        const imageModels: Model[] = [];
        for (const m of models) {
          if (!m || typeof m.id !== "string" || !m.id.trim()) continue;
          const kind = normalizeExtensionModelKind(m.kind);
          const built = buildDynamicModel(rec, m, kind);
          const registered: ExtensionRegisteredModel = {
            id: built.id,
            specId: m.id,
            extId,
            name: built.name,
            kind,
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
      for (const toolSpec of item.manifest?.contributes?.tools ?? []) {
        tools.push(buildDynamicTool(rec, toolSpec, false));
      }
      for (const cmdSpec of item.manifest?.contributes?.commands ?? []) {
        tools.push(buildDynamicTool(rec, cmdSpec, true));
      }
      if (tools.length > 0) {
        const toolManager = await ensureToolManager();
        toolManager.setDynamicTools(`${EXTENSION_ID_PREFIX}${extId}`, tools);
      }
      loadedCount += 1;
    } catch (err) {
      console.warn(
        `[Extensions] failed to load extension ${item?.id}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  notifyExtensionsChanged();
  await notifySnapshotBroadcast();
  return loadedCount;
}

/** Lightweight revision check so Manager installs/toggles/config saves take effect live without restarting PS. */
export function startExtensionHotReload(
  bridge: ExtensionDesktopBridge,
  intervalMs = 2500,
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
    void bridge
      .call<string>("DesktopHost.ExtRevision")
      .then((rev) => {
        if (typeof rev === "string" && rev !== lastRevision) {
          return hydrateExtensions(bridge);
        }
        return undefined;
      })
      .catch(() => {})
      .finally(() => {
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
