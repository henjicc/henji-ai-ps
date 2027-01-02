// Headless host bundle entry for the MyGo native GPU companion (Route B).
// MUST import `./headless-preload` first so global polyfills and `__HENJI_DESKTOP_HOST__`
// exist before `src/globals.ts` evaluates.
import { headlessPreload } from "./headless-preload";

import { registerWebViewImageDecoder } from "../core/media/in-memory-frame";
import { photoshop } from "../globals";
import { initLanguageFromHost } from "../i18n";
import { warmConfiguredProviderEndpoints } from "../infrastructure/ai-sdk";
import { hydrateComfyUiWorkflows } from "../infrastructure/comfyui";
import { hydrateRunningHubEntries } from "../infrastructure/runninghub";
import {
  hydrateExtensions,
  startExtensionHotReload,
} from "../infrastructure/extensions/runtime";
import { getSavedLanguage } from "../infrastructure/storage";
import { applyPendingPluginResetIfNeeded } from "../infrastructure/storage/plugin-reset";
import { useAppStore } from "../store/app-store";
import {
  clearPersistedTaskHistory,
  getPersistedResultMeta,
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
import {
  applyExternalPrefsRefresh,
  flushCompanionPersistence,
  syncCompanionLocaleFromHost,
} from "./host-entry";
import type { DesktopBridgeStatus, DesktopPsEventPayload } from "./types";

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

function createNativeUiAdapter(): UxpWebViewElement {
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const emit = (type: string, detail: unknown) => {
    const set = listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      fn(detail);
    }
  };

  headlessPreload.env.setUIMessageHandler((msg) => {
    emit("message", { message: msg, data: msg });
  });

  return {
    postMessage(message: unknown) {
      globalThis.__NATIVE__.postToUI(JSON.stringify(message));
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
  } as unknown as UxpWebViewElement;
}

async function bootHeadlessHost(): Promise<void> {
  const { env, bridge, uxpCtrl, psCtrl } = headlessPreload;

  // Register Go-native image decoder (PNG/JPEG/WebP/GIF -> RGBA) directly in-process.
  registerWebViewImageDecoder({
    inProcess: true,
    isReady: () => true,
    decode: (bytes, mimeType, maxEdge) =>
      env.decodeImageNative(bytes, mimeType, maxEdge),
  });

  env.setFlushHandler(() => flushCompanionPersistence());

  bridge.on<DesktopBridgeStatus>("ps:status", (status) => {
    uxpCtrl.updateHostVersion(status);
    if (status.theme) env.setTheme(status.theme);
    if (status.locale) syncCompanionLocaleFromHost(status.locale);
    if (!status.connected) {
      psCtrl.dispatchPsEvent("close", null);
    }
  });

  bridge.on<DesktopPsEventPayload>("ps:event", (payload) => {
    if (payload.state?.theme) env.setTheme(payload.state.theme);
    if (payload.state?.locale) syncCompanionLocaleFromHost(payload.state.locale);
    psCtrl.dispatchPsEvent(payload.event, payload.state, payload.descriptor);
  });

  try {
    await applyPendingPluginResetIfNeeded({
      clearTaskHistory: clearPersistedTaskHistory,
    });
  } catch (error) {
    console.warn(
      "[HeadlessHost] startup reset failed:",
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
  void hydrateExtensions(bridge);
  startExtensionHotReload(bridge, 2500, async ({ extensionsReloaded }) => {
    const res = await uxpCtrl.syncExternalPrefs();
    applyExternalPrefsRefresh(res, { bridge, extensionsReloaded });
  });
  void warmConfiguredProviderEndpoints();
  void initializeTaskHistoryPersistence().catch((error) => {
    console.warn(
      "[HeadlessHost] task history initialization failed:",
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

  const adapter = createNativeUiAdapter();
  attachWebViewHost("ai-gen-panel", adapter);

  useTaskStore.getState().syncOpenDocuments();
  notifyCanvasStateChanged();

  // Stripped by esbuild in production builds (`MODE=package|zip`); enables real QuickJS
  // heap-limit and snapshot-recovery verification inside `installer/internal/jsruntime`.
  if (process.env.NODE_ENV !== "production") {
    (
      globalThis as unknown as { __HENJI_TEST_HOOKS__?: unknown }
    ).__HENJI_TEST_HOOKS__ = {
      useTaskStore,
      persistTaskHistoryImmediately,
      getPersistedResultMeta,
      scheduleSnapshotBroadcast,
    };
  }
}

void bootHeadlessHost()
  .then(() => {
    globalThis.__NATIVE__.notifyBoot(true, "");
  })
  .catch((err) => {
    const msg =
      err instanceof Error ? err.stack || err.message : String(err);
    globalThis.__NATIVE__.notifyBoot(false, msg);
  });
