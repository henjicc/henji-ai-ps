import {
  registerWebViewImageDecoder,
  type WebViewImageDecoder,
} from "../core/media/in-memory-frame";
import { ModelManager } from "../core/models/model-manager";
import { initLanguageFromHost, setLanguage } from "../i18n";
import { warmConfiguredProviderEndpoints } from "../infrastructure/ai-sdk";
import { hydrateComfyUiWorkflows } from "../infrastructure/comfyui";
import { hydrateRunningHubEntries } from "../infrastructure/runninghub";
import {
  hydrateExtensions,
  startExtensionHotReload,
} from "../infrastructure/extensions/runtime";
import { getSavedLanguage } from "../infrastructure/storage";
import { applyPendingPluginResetIfNeeded } from "../infrastructure/storage/plugin-reset";
import { photoshop } from "../globals";
import { useAppStore } from "../store/app-store";
import {
  clearPersistedTaskHistory,
  persistTaskHistoryImmediately,
} from "../store/task-persistence";
import {
  initializeTaskHistoryPersistence,
  useTaskStore,
} from "../store/task-store";
import {
  attachWebViewHost,
  notifyCanvasStateChanged,
  scheduleSnapshotBroadcast,
  type UxpWebViewElement,
} from "../webview-bridge/host";
import { notifyOutpaintStateChanged } from "../webview-bridge/host/rpc/outpaint";
import type { MyGoBridge } from "./types";
import {
  dispatchExternalPrefsRefresh,
  type ExternalPrefsSyncResult,
} from "./uxp-shim";

const DOCUMENT_SYNC_EVENTS = new Set([
  "open",
  "close",
  "select",
  "make",
  "newDocument",
]);

const CANVAS_WATCH_EVENTS = [
  "open",
  "close",
  "select",
  "make",
  "newDocument",
  "set",
  "delete",
  "move",
  "addTo",
  "subtractFrom",
  "intersectWith",
  "transform",
  "inverse",
  "expand",
  "contract",
  "feather",
  "smooth",
  "border",
  "grow",
  "similar",
  "show",
  "hide",
  "historyStateChanged",
  "crop",
  "imageSize",
  "canvasSize",
  "paste",
  "placeEvent",
  "flattenImage",
  "mergeLayersNew",
  "mergeVisible",
  "editArtboardEvent",
];

function createIframeWebViewAdapter(iframe: HTMLIFrameElement): UxpWebViewElement {
  const listeners = new Map<string, Set<EventListener>>();
  const emit = (type: string, detail?: unknown) => {
    const set = listeners.get(type);
    if (!set) return;
    for (const fn of set) {
      fn(detail as Event);
    }
  };
  iframe.addEventListener("load", () => emit("loadstop"));
  iframe.addEventListener("error", (ev) => emit("loaderror", ev));

  return {
    get contentWindow() {
      return iframe.contentWindow;
    },
    postMessage(message: unknown) {
      const targetOrigin =
        window.location.origin && window.location.origin !== "null"
          ? window.location.origin
          : "*";
      iframe.contentWindow?.postMessage(message, targetOrigin);
    },
    addEventListener(type: string, listener: EventListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
  } as unknown as UxpWebViewElement;
}

let inFlightCompanionFlush: Promise<void> | null = null;

export async function flushCompanionPersistence(): Promise<void> {
  if (inFlightCompanionFlush) return inFlightCompanionFlush;
  inFlightCompanionFlush = (async () => {
    try {
      const host = (
        globalThis as typeof globalThis & {
          __HENJI_DESKTOP_HOST__?: { flushPrefs?: () => Promise<void> };
        }
      ).__HENJI_DESKTOP_HOST__;
      await Promise.allSettled([
        persistTaskHistoryImmediately(useTaskStore.getState().tasks, {
          waitForAssets: false,
        }),
        host?.flushPrefs?.(),
      ]);
    } catch {
      // Best-effort flush on window close.
    } finally {
      inFlightCompanionFlush = null;
    }
  })();
  return inFlightCompanionFlush;
}

/** Sync default UI language from Photoshop locale if the user has not chosen a manual override. */
export function syncCompanionLocaleFromHost(locale?: string): void {
  if (!locale) return;
  const savedLang = getSavedLanguage();
  if (savedLang === "zh" || savedLang === "en") return;
  const next = locale.toLowerCase().startsWith("zh") ? "zh" : "en";
  if (useAppStore.getState().language !== next) {
    setLanguage(next);
    useAppStore.getState().setLanguage(next);
  }
}

export interface ExternalPrefsRefreshOptions {
  bridge?: MyGoBridge;
  extensionsReloaded?: boolean;
}

/** Refresh model toggles, provider toggles, extension models, and UI snapshot after
 *  external edits to prefs.json have been merged into prefMap. */
export function applyExternalPrefsRefresh(
  syncResult: ExternalPrefsSyncResult,
  options?: ExternalPrefsRefreshOptions,
): void {
  dispatchExternalPrefsRefresh(syncResult, {
    extensionsReloaded: options?.extensionsReloaded,
    onLanguageChange: () => {
      const saved = getSavedLanguage();
      if (saved === "zh" || saved === "en") {
        setLanguage(saved);
        useAppStore.getState().setLanguage(saved);
      }
    },
    onModelAvailabilityChange: () => {
      ModelManager.handleProviderAvailabilityChange();
      void notifyOutpaintStateChanged();
    },
    onHydrateExtensions: () => {
      if (options?.bridge) {
        void hydrateExtensions(options.bridge);
      }
    },
    onBroadcastSnapshot: () => {
      scheduleSnapshotBroadcast();
    },
  });
}

/** Direct in-process Chromium `createImageBitmap` decoder for Desktop Companion
 * host runtime: avoids base64 + iframe postMessage copies and decodes full-res
 * PNG/JPEG/WebP natively in C++. */
function createCompanionInProcessImageDecoder(): WebViewImageDecoder | null {
  if (typeof globalThis.createImageBitmap !== "function") return null;
  const hasOffscreen = typeof globalThis.OffscreenCanvas === "function";
  const hasDocument =
    typeof document !== "undefined" && typeof document.createElement === "function";
  if (!hasOffscreen && !hasDocument) return null;

  return {
    inProcess: true,
    isReady: () => true,
    async decode(bytes, mimeType, maxEdge) {
      const safeBytes =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? (bytes as Uint8Array<ArrayBuffer>)
          : bytes.slice();
      const blob = new Blob([safeBytes], { type: mimeType || "image/png" });
      const bitmap = await createImageBitmap(blob);
      try {
        const sourceWidth = bitmap.width;
        const sourceHeight = bitmap.height;
        if (sourceWidth <= 0 || sourceHeight <= 0) return null;

        let targetWidth = sourceWidth;
        let targetHeight = sourceHeight;
        if (
          typeof maxEdge === "number" &&
          Number.isFinite(maxEdge) &&
          maxEdge > 0 &&
          Math.max(sourceWidth, sourceHeight) > maxEdge
        ) {
          const scale = maxEdge / Math.max(sourceWidth, sourceHeight);
          targetWidth = Math.max(1, Math.round(sourceWidth * scale));
          targetHeight = Math.max(1, Math.round(sourceHeight * scale));
        }

        const canvas = hasOffscreen
          ? new OffscreenCanvas(targetWidth, targetHeight)
          : (() => {
              const el = document.createElement("canvas");
              el.width = targetWidth;
              el.height = targetHeight;
              return el;
            })();
        const ctx = canvas.getContext("2d", {
          willReadFrequently: true,
        }) as
          | OffscreenCanvasRenderingContext2D
          | CanvasRenderingContext2D
          | null;
        if (!ctx) return null;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.clearRect(0, 0, targetWidth, targetHeight);
        ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
        const imageData = ctx.getImageData(0, 0, targetWidth, targetHeight);
        const rgba = new Uint8Array(
          imageData.data.buffer,
          imageData.data.byteOffset,
          imageData.data.byteLength,
        );
        return {
          width: targetWidth,
          height: targetHeight,
          rgba,
          sourceWidth,
          sourceHeight,
        };
      } finally {
        bitmap.close();
      }
    },
  };
}

export async function startCompanionHostRuntime(
  iframe: HTMLIFrameElement,
): Promise<void> {
  const inProcessDecoder = createCompanionInProcessImageDecoder();
  if (inProcessDecoder) {
    registerWebViewImageDecoder(inProcessDecoder);
  }
  try {
    await applyPendingPluginResetIfNeeded({
      clearTaskHistory: clearPersistedTaskHistory,
    });
  } catch (error) {
    console.warn(
      "[Companion] startup reset failed:",
      error instanceof Error ? error.message : String(error),
    );
  }

  const savedLang = getSavedLanguage();
  const initialLang =
    savedLang === "zh" || savedLang === "en"
      ? savedLang
      : initLanguageFromHost();
  useAppStore.getState().setLanguage(initialLang);

  void hydrateComfyUiWorkflows();
  void hydrateRunningHubEntries();
  const bridge = (
    globalThis as typeof globalThis & { mygo?: MyGoBridge }
  ).mygo;
  const syncExternalPrefs = (
    globalThis as typeof globalThis & {
      __HENJI_DESKTOP_HOST__?: {
        syncExternalPrefs?: () => Promise<ExternalPrefsSyncResult>;
      };
    }
  ).__HENJI_DESKTOP_HOST__?.syncExternalPrefs;
  if (bridge) {
    void hydrateExtensions(bridge);
    startExtensionHotReload(
      bridge,
      2500,
      syncExternalPrefs
        ? async ({ extensionsReloaded }) => {
            const res = await syncExternalPrefs();
            applyExternalPrefsRefresh(res, { bridge, extensionsReloaded });
          }
        : undefined,
    );
  }
  void warmConfiguredProviderEndpoints();
  void initializeTaskHistoryPersistence().catch((error) => {
    console.warn(
      "[Companion] task history initialization failed:",
      error instanceof Error ? error.message : String(error),
    );
    useTaskStore.getState().syncOpenDocuments();
  });

  const listener = (event: string) => {
    if (DOCUMENT_SYNC_EVENTS.has(event)) {
      useTaskStore.getState().syncOpenDocuments();
    }
    notifyCanvasStateChanged();
  };
  photoshop.action.addNotificationListener(CANVAS_WATCH_EVENTS, listener);

  const adapter = createIframeWebViewAdapter(iframe);
  attachWebViewHost("ai-gen-panel", adapter);

  // Trigger initial sync for already-open Photoshop documents.
  useTaskStore.getState().syncOpenDocuments();
  notifyCanvasStateChanged();
}
