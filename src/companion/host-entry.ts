import { initLanguageFromHost, setLanguage } from "../i18n";
import { warmConfiguredProviderEndpoints } from "../infrastructure/ai-sdk";
import { hydrateComfyUiWorkflows } from "../infrastructure/comfyui";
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
  type UxpWebViewElement,
} from "../webview-bridge/host";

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

export async function flushCompanionPersistence(): Promise<void> {
  try {
    await persistTaskHistoryImmediately(useTaskStore.getState().tasks);
  } catch {
    // Best-effort flush on window close.
  }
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

export async function startCompanionHostRuntime(
  iframe: HTMLIFrameElement,
): Promise<void> {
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
