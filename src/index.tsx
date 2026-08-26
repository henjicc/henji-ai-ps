import "./shared/styles/global.css";
import "./shared/styles/icons.css";
import "./shared/styles/components.css";
import React from "react";
import ReactDOM from "react-dom/client";

import { App } from "./main";
import { initUXP } from "./api/uxp";
import { initLanguageFromHost } from "./i18n";
import { getSavedLanguage } from "./infrastructure/storage";
import { initializeProviderNodes } from "./infrastructure/network/provider-node-selector";
import { useAppStore } from "./store/app-store";
import {
  initializeTaskHistoryPersistence,
  useTaskStore,
} from "./store/task-store";
import { photoshop } from "./globals";

console.clear(); // Clear logs on each reload

function mount() {
  const container = document.getElementById("app");
  const aiGenPanelNode = document.querySelector('uxp-panel[panelid="ai-gen-panel"]');
  const taskCenterPanelNode = document.querySelector(
    'uxp-panel[panelid="task-center-panel"]',
  );
  if (!container || !aiGenPanelNode || !taskCenterPanelNode) {
    // vite-uxp-plugin strips `type="module"` from the bundle's <script> tag
    // (UXP doesn't support native ESM), so it runs as a normal blocking
    // script placed in <head> — i.e. *before* <body> is parsed on a true
    // first load. Defer to DOMContentLoaded in that case.
    document.addEventListener("DOMContentLoaded", mount, { once: true });
    return;
  }

  // Resolve UI language: saved preference wins, else fall back to the PS locale.
  // Sync the store so the whole tree renders in the right language from frame 1.
  const savedLang = getSavedLanguage();
  const initialLang =
    savedLang === "zh" || savedLang === "en" ? savedLang : initLanguageFromHost();
  useAppStore.getState().setLanguage(initialLang);

  ReactDOM.createRoot(container).render(
    <React.StrictMode>
      <App
        aiGenPanelNode={aiGenPanelNode}
        taskCenterPanelNode={taskCenterPanelNode}
      />
    </React.StrictMode>,
  );
  initUXP();
  void initializeProviderNodes();

  // Track open documents + active document for the cross-document Task Center.
  void initializeTaskHistoryPersistence().catch((error) => {
    console.warn(
      "[TaskHistory] initialization failed",
      error instanceof Error ? error.message : String(error),
    );
    useTaskStore.getState().syncOpenDocuments();
  });
  try {
    photoshop.action.addNotificationListener(
      ["open", "close", "select", "make", "newDocument"],
      () => useTaskStore.getState().syncOpenDocuments(),
    );
  } catch (e) {
    console.warn("[TaskCenter] document notification listener failed", e);
  }
}

mount();
