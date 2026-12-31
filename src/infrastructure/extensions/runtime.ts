/* eslint-disable @typescript-eslint/no-explicit-any */

import { ModelManager } from "../../core/models/model-manager";
import type { GenPayload, Model, ModelCapabilities } from "../../core/types";
import type { Tool, ToolResult } from "../../core/types/tool";
import { photoshop } from "../../globals";
import { ToolManager } from "../../tools";
import { emitToast } from "../../webview-bridge/host/connection";
import { scheduleSnapshotBroadcast } from "../../webview-bridge/host/snapshot";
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
  HjpsToolContrib,
  LoadedExtensionPayload,
} from "./types";

export const EXTENSION_ID_PREFIX = "ext:";

export interface ExtensionDesktopBridge {
  call<T = unknown>(method: string, ...args: unknown[]): Promise<T>;
}

interface ActiveExtensionRecord {
  payload: LoadedExtensionPayload;
  providerId: string;
  providerName: string;
  module: ExtensionModule;
  context: ExtensionContext;
}

const activeExtensions = new Map<string, ActiveExtensionRecord>();
const providerNameById = new Map<string, string>();
let activeBridge: ExtensionDesktopBridge | null = null;
let lastRevision = "";
let hotReloadTimer: ReturnType<typeof setInterval> | null = null;

export function isExtensionModelId(modelId: string | undefined): boolean {
  return typeof modelId === "string" && modelId.startsWith(EXTENSION_ID_PREFIX);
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
): ModelCapabilities {
  if (!raw) {
    return {
      generate: true,
      edit: true,
      ref_images: true,
      ref_images_generate: true,
      maxRefImages: 4,
      maxRefImagesGenerate: 4,
    };
  }
  if (Array.isArray(raw)) {
    const set = new Set(raw.map((s) => String(s).trim().toLowerCase()));
    const canGenerate =
      set.has("generate") ||
      set.has("text-to-image") ||
      set.has("t2i") ||
      set.size === 0;
    const canEdit =
      set.has("edit") || set.has("image-to-image") || set.has("i2i");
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
      promptOptional: set.has("prompt_optional"),
    };
  }
  return {
    generate: raw.generate ?? true,
    edit: raw.edit ?? true,
    ref_images: raw.ref_images ?? true,
    ref_images_generate: raw.ref_images_generate ?? true,
    maxRefImages: raw.maxRefImages ?? 4,
    maxRefImagesGenerate: raw.maxRefImagesGenerate ?? 4,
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
      emitToast(String(message ?? ""), tone, "ai-gen-panel");
    },
  };
}

function buildDynamicModel(
  record: ActiveExtensionRecord,
  spec: HjpsModelContrib,
): Model {
  const fullId = `${EXTENSION_ID_PREFIX}${record.payload.id}:${spec.id}`;
  const caps = normalizeModelCapabilities(spec.capabilities);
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

/** Execute an extension-backed image model from `runGeneration`. */
export async function executeExtensionImageGeneration(
  fullModelId: string,
  payload: GenPayload,
  opts: { requestId?: string; isCancelled?: () => boolean },
): Promise<string[]> {
  const rest = fullModelId.slice(EXTENSION_ID_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) {
    throw new Error(`无效的扩展模型 ID：${fullModelId}`);
  }
  const extId = rest.slice(0, sep);
  const modelSpecId = rest.slice(sep + 1);
  const record = activeExtensions.get(extId);
  if (!record) {
    throw new Error(`扩展「${extId}」未启用或未加载`);
  }
  if (typeof record.module.generateImage !== "function") {
    throw new Error(`扩展「${record.payload.manifest.name}」未实现 generateImage`);
  }

  const req: ExtensionGenerateImageRequest = {
    modelId: modelSpecId,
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
    params: (payload._extRawOptions ?? {}) as Record<string, unknown>,
    requestId: opts.requestId,
    isCancelled: opts.isCancelled,
  };

  const out = await record.module.generateImage(record.context, req);
  return normalizeGenerateOutput(out);
}

/** Clear every currently mounted extension (primarily used by reload & tests). */
export function clearLoadedExtensions(): void {
  for (const [extId, rec] of activeExtensions.entries()) {
    ModelManager.clearDynamicModels(rec.providerId);
    ToolManager.clearDynamicTools(`${EXTENSION_ID_PREFIX}${extId}`);
  }
  activeExtensions.clear();
  providerNameById.clear();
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
  clearLoadedExtensions();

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
        ModelManager.setDynamicModels(
          providerId,
          models.map((m) => buildDynamicModel(rec, m)),
        );
      }

      const tools: Tool[] = [];
      for (const toolSpec of item.manifest?.contributes?.tools ?? []) {
        tools.push(buildDynamicTool(rec, toolSpec, false));
      }
      for (const cmdSpec of item.manifest?.contributes?.commands ?? []) {
        tools.push(buildDynamicTool(rec, cmdSpec, true));
      }
      if (tools.length > 0) {
        ToolManager.setDynamicTools(`${EXTENSION_ID_PREFIX}${extId}`, tools);
      }
      loadedCount += 1;
    } catch (err) {
      console.warn(
        `[Extensions] failed to load extension ${item?.id}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  scheduleSnapshotBroadcast();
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
