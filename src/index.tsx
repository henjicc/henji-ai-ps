import "./webview-bridge/host.css";

import { initUXP } from "./api/uxp";
import { warmConfiguredProviderEndpoints } from "./infrastructure/ai-sdk";
import { hydrateComfyUiWorkflows } from "./infrastructure/comfyui";
import { initLanguageFromHost, t } from "./i18n";
import { getSavedLanguage } from "./infrastructure/storage";
import { applyPendingPluginResetIfNeeded } from "./infrastructure/storage/plugin-reset";
import { clearPersistedTaskHistory } from "./store/task-persistence";
import { useAppStore } from "./store/app-store";
import {
  initializeTaskHistoryPersistence,
  useTaskStore,
} from "./store/task-store";
import { photoshop } from "./globals";
import {
  attachWebViewHost,
  notifyCanvasStateChanged,
  type UxpWebViewElement,
  type WebViewHostCallbacks,
} from "./webview-bridge/host";
import type { PanelId } from "./webview-bridge/protocol";

export type WebViewBootStatus = "booting" | "ready" | "failed";

export const WEBVIEW_BOOT_TIMEOUT_MS = 5_000;

const DEFAULT_WEBVIEW_ID = "wv-ai-gen-panel";
const DEFAULT_WEBVIEW_SRC = "plugin:/webview-ui/ai-gen-panel.html";
const DEFAULT_WEBVIEW_STYLE =
  "display: block; width: 100%; height: 100%; flex: 1; border: 0;";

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

export interface WebViewFallbackElements {
  fallbackEl: HTMLElement | null;
  retryBtn: HTMLButtonElement | null;
  titleEl: HTMLElement | null;
  stepCcEl: HTMLElement | null;
  stepRuntimeEl: HTMLElement | null;
  stepRestartEl: HTMLElement | null;
}

export interface WebViewPanelControllerOptions {
  panelId: PanelId;
  webview: UxpWebViewElement;
  elements: WebViewFallbackElements;
  doc?: Document;
  timeoutMs?: number;
  attach?: (
    panelId: PanelId,
    webview: UxpWebViewElement,
    callbacks?: WebViewHostCallbacks,
  ) => () => void;
  translate?: (key: string) => string;
  subscribeLanguage?: (listener: () => void) => () => void;
}

export interface WebViewPanelController {
  getStatus: () => WebViewBootStatus;
  getWebView: () => UxpWebViewElement;
  retry: () => void;
  dispose: () => void;
}

function showWebViewElement(el: UxpWebViewElement): void {
  el.style.display = "block";
}

function hideWebViewElement(el: UxpWebViewElement): void {
  // Hide native WebView surface when failed so its OS airspace cannot cover UXP fallback DOM.
  el.style.display = "none";
}

export function createWebViewPanelController(
  options: WebViewPanelControllerOptions,
): WebViewPanelController {
  const {
    panelId,
    webview,
    elements,
    doc = document,
    timeoutMs = WEBVIEW_BOOT_TIMEOUT_MS,
    attach = attachWebViewHost,
    translate = (key: string) => t(key),
    subscribeLanguage = (listener: () => void) => {
      let lastLang = useAppStore.getState().language;
      return useAppStore.subscribe((state) => {
        if (state.language !== lastLang) {
          lastLang = state.language;
          listener();
        }
      });
    },
  } = options;

  const webViewSpec = {
    id: webview.id || DEFAULT_WEBVIEW_ID,
    src: webview.getAttribute("src") || DEFAULT_WEBVIEW_SRC,
    width: webview.getAttribute("width") || "100%",
    height: webview.getAttribute("height") || "100%",
    uxpAllowInspector: webview.getAttribute("uxpAllowInspector"),
    style: webview.getAttribute("style") || DEFAULT_WEBVIEW_STYLE,
  };

  let status: WebViewBootStatus = "booting";
  let currentWebView: UxpWebViewElement = webview;
  let detachHost: (() => void) | null = null;
  let bootTimer: ReturnType<typeof setTimeout> | null = null;
  let attemptId = 0;
  let disposed = false;

  const clearBootTimer = () => {
    if (bootTimer !== null) {
      clearTimeout(bootTimer);
      bootTimer = null;
    }
  };

  const renderFallbackTexts = () => {
    if (elements.titleEl) {
      elements.titleEl.textContent = translate("webview_fallback_title");
    }
    if (elements.stepCcEl) {
      elements.stepCcEl.textContent = translate("webview_fallback_step_cc");
    }
    if (elements.stepRuntimeEl) {
      elements.stepRuntimeEl.textContent = translate(
        "webview_fallback_step_runtime",
      );
    }
    if (elements.stepRestartEl) {
      elements.stepRestartEl.textContent = translate(
        "webview_fallback_step_restart",
      );
    }
    if (elements.retryBtn) {
      elements.retryBtn.textContent = translate("webview_fallback_retry");
    }
  };

  const showFallback = () => {
    renderFallbackTexts();
    if (elements.fallbackEl) {
      elements.fallbackEl.hidden = false;
      elements.fallbackEl.style.display = "flex";
    }
    if (elements.retryBtn) {
      elements.retryBtn.disabled = false;
    }
  };

  const hideFallback = () => {
    if (elements.fallbackEl) {
      elements.fallbackEl.hidden = true;
      elements.fallbackEl.style.display = "none";
    }
  };

  const createReplacementWebView = (): UxpWebViewElement => {
    const next = doc.createElement("webview") as UxpWebViewElement;
    next.id = webViewSpec.id;
    next.setAttribute("src", webViewSpec.src);
    next.setAttribute("width", webViewSpec.width);
    next.setAttribute("height", webViewSpec.height);
    if (webViewSpec.uxpAllowInspector !== null) {
      next.setAttribute("uxpAllowInspector", webViewSpec.uxpAllowInspector);
    }
    next.setAttribute("style", webViewSpec.style);
    next.style.display = "block";
    next.style.width = "100%";
    next.style.height = "100%";
    next.style.flex = "1";
    next.style.border = "0";
    return next;
  };

  const enterReady = (attempt: number) => {
    if (disposed || attempt !== attemptId) return;
    clearBootTimer();
    status = "ready";
    showWebViewElement(currentWebView);
    hideFallback();
    if (elements.retryBtn) {
      elements.retryBtn.disabled = false;
    }
  };

  const enterFailed = (attempt: number, reason?: string) => {
    if (disposed || attempt !== attemptId || status === "ready") return;
    clearBootTimer();
    if (status === "failed") return;
    status = "failed";
    console.warn(
      `[WebViewHost] Panel "${panelId}" failed to boot${reason ? ` (${reason})` : ""}; showing native fallback.`,
    );
    hideWebViewElement(currentWebView);
    showFallback();
  };

  const startAttempt = (targetWebView: UxpWebViewElement) => {
    clearBootTimer();
    detachHost?.();
    detachHost = null;

    currentWebView = targetWebView;
    status = "booting";
    const attempt = ++attemptId;

    showWebViewElement(targetWebView);
    hideFallback();
    if (elements.retryBtn) {
      elements.retryBtn.disabled = true;
    }

    detachHost = attach(panelId, targetWebView, {
      onReady: () => enterReady(attempt),
      onLoadError: (reason) => enterFailed(attempt, reason ?? "loaderror"),
    });

    if (!disposed && attempt === attemptId && status === "booting") {
      bootTimer = setTimeout(() => {
        bootTimer = null;
        enterFailed(attempt, `timeout after ${timeoutMs}ms`);
      }, timeoutMs);
    }
  };

  const retry = () => {
    if (disposed || status === "booting") return;

    status = "booting";
    if (elements.retryBtn) {
      elements.retryBtn.disabled = true;
    }
    clearBootTimer();
    detachHost?.();
    detachHost = null;

    const previousWebView = currentWebView;
    const parent =
      previousWebView.parentNode ?? elements.fallbackEl?.parentNode ?? null;
    if (previousWebView.parentNode) {
      previousWebView.parentNode.removeChild(previousWebView);
    }

    try {
      const nextWebView = createReplacementWebView();
      if (parent) {
        if (elements.fallbackEl && elements.fallbackEl.parentNode === parent) {
          parent.insertBefore(nextWebView, elements.fallbackEl);
        } else {
          parent.appendChild(nextWebView);
        }
      }
      startAttempt(nextWebView);
    } catch (error) {
      const attempt = ++attemptId;
      status = "booting";
      enterFailed(
        attempt,
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  const unsubscribeLang = subscribeLanguage(() => {
    if (!disposed && status === "failed") {
      renderFallbackTexts();
    }
  });

  elements.retryBtn?.addEventListener("click", retry);
  startAttempt(webview);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    attemptId += 1;
    clearBootTimer();
    detachHost?.();
    detachHost = null;
    elements.retryBtn?.removeEventListener("click", retry);
    unsubscribeLang();
  };

  return {
    getStatus: () => status,
    getWebView: () => currentWebView,
    retry,
    dispose,
  };
}

let activePanelController: WebViewPanelController | null = null;
let hostBootstrapped = false;
let registeredDocListener: ((event: string) => void) | null = null;
let unloadBound = false;
let mountGeneration = 0;

const onDomContentLoaded = () => {
  void mount();
};

export function unmount(): void {
  mountGeneration += 1;
  activePanelController?.dispose();
  activePanelController = null;
  if (typeof document !== "undefined") {
    document.removeEventListener("DOMContentLoaded", onDomContentLoaded);
  }
  if (registeredDocListener) {
    try {
      photoshop.action.removeNotificationListener?.(
        CANVAS_WATCH_EVENTS,
        registeredDocListener,
      );
    } catch {
      // Ignore host teardown errors when Photoshop is unloading the plugin.
    }
    registeredDocListener = null;
  }
  if (unloadBound && typeof window !== "undefined") {
    window.removeEventListener("beforeunload", unmount);
    window.removeEventListener("unload", unmount);
    unloadBound = false;
  }
}

export async function mount(): Promise<void> {
  if (typeof document === "undefined") return;
  const aiGenWebView = document.getElementById(
    DEFAULT_WEBVIEW_ID,
  ) as UxpWebViewElement | null;
  if (!aiGenWebView) {
    document.addEventListener("DOMContentLoaded", onDomContentLoaded, {
      once: true,
    });
    return;
  }

  const generation = ++mountGeneration;

  // Dispose any prior controller instance on re-mount to avoid timer/listener leaks.
  activePanelController?.dispose();
  activePanelController = null;

  // Apply any pending desktop-manager reset request before reading saved language,
  // ComfyUI workflows, task history, or attaching the WebView snapshot bridge.
  try {
    await applyPendingPluginResetIfNeeded({
      clearTaskHistory: clearPersistedTaskHistory,
    });
  } catch (error) {
    console.warn(
      "[PluginReset] startup reset failed",
      error instanceof Error ? error.message : String(error),
    );
  }
  if (generation !== mountGeneration) return;

  // Resolve UI language: saved preference wins, else fall back to the PS locale.
  const savedLang = getSavedLanguage();
  const initialLang =
    savedLang === "zh" || savedLang === "en"
      ? savedLang
      : initLanguageFromHost();
  useAppStore.getState().setLanguage(initialLang);

  if (!hostBootstrapped) {
    hostBootstrapped = true;
    initUXP();
    void hydrateComfyUiWorkflows();
    void warmConfiguredProviderEndpoints();

    // Track open documents + active document for the cross-document Task Center.
    void initializeTaskHistoryPersistence().catch((error) => {
      console.warn(
        "[TaskHistory] initialization failed",
        error instanceof Error ? error.message : String(error),
      );
      useTaskStore.getState().syncOpenDocuments();
    });
  }

  if (!registeredDocListener) {
    try {
      const listener = (event: string) => {
        if (DOCUMENT_SYNC_EVENTS.has(event)) {
          useTaskStore.getState().syncOpenDocuments();
        }
        notifyCanvasStateChanged();
      };
      photoshop.action.addNotificationListener(CANVAS_WATCH_EVENTS, listener);
      registeredDocListener = listener;
    } catch (e) {
      console.warn("[TaskCenter] document notification listener failed", e);
    }
  }

  activePanelController = createWebViewPanelController({
    panelId: "ai-gen-panel",
    webview: aiGenWebView,
    elements: {
      fallbackEl: document.getElementById("wv-fallback-ai-gen"),
      retryBtn: document.getElementById(
        "wv-retry-ai-gen",
      ) as HTMLButtonElement | null,
      titleEl: document.getElementById("wv-fallback-title"),
      stepCcEl: document.getElementById("wv-fallback-step-1"),
      stepRuntimeEl: document.getElementById("wv-fallback-step-2"),
      stepRestartEl: document.getElementById("wv-fallback-step-3"),
    },
  });

  if (!unloadBound && typeof window !== "undefined") {
    unloadBound = true;
    window.addEventListener("beforeunload", unmount);
    window.addEventListener("unload", unmount);
  }
}

if (typeof document !== "undefined") {
  console.clear(); // Clear logs on each reload
  void mount();
}
