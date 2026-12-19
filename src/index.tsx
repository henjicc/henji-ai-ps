import "./webview-bridge/host.css";

import { initUXP } from "./api/uxp";
import { warmConfiguredProviderEndpoints } from "./infrastructure/ai-sdk";
import { hydrateComfyUiWorkflows } from "./infrastructure/comfyui";
import { initLanguageFromHost } from "./i18n";
import { getSavedLanguage } from "./infrastructure/storage";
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
} from "./webview-bridge/host";

console.clear(); // Clear logs on each reload

function mount() {
  const aiGenWebView = document.getElementById(
    "wv-ai-gen-panel",
  ) as UxpWebViewElement | null;
  if (!aiGenWebView) {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
    return;
  }

  // Resolve UI language: saved preference wins, else fall back to the PS locale.
  const savedLang = getSavedLanguage();
  const initialLang =
    savedLang === "zh" || savedLang === "en"
      ? savedLang
      : initLanguageFromHost();
  useAppStore.getState().setLanguage(initialLang);

  initUXP();
  void hydrateComfyUiWorkflows();
  void warmConfiguredProviderEndpoints();

  attachWebViewHost("ai-gen-panel", aiGenWebView);

  // Track open documents + active document for the cross-document Task Center.
  void initializeTaskHistoryPersistence().catch((error) => {
    console.warn(
      "[TaskHistory] initialization failed",
      error instanceof Error ? error.message : String(error),
    );
    useTaskStore.getState().syncOpenDocuments();
  });
  try {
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
    photoshop.action.addNotificationListener(
      CANVAS_WATCH_EVENTS,
      (event: string) => {
        if (DOCUMENT_SYNC_EVENTS.has(event)) {
          useTaskStore.getState().syncOpenDocuments();
        }
        notifyCanvasStateChanged();
      },
    );
  } catch (e) {
    console.warn("[TaskCenter] document notification listener failed", e);
  }
}

mount();
