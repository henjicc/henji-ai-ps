import "./shared/styles/global.css";
import "./shared/styles/icons.css";
import "./shared/styles/components.css";
import React from "react";
import ReactDOM from "react-dom/client";

import { App } from "./main";
import { initUXP } from "./api/uxp";
import { initLanguageFromHost } from "./i18n";
import { getSavedLanguage } from "./infrastructure/storage";
import { useAppStore } from "./store/app-store";

console.clear(); // Clear logs on each reload

// Resolve UI language: saved preference wins, else fall back to the PS locale.
// Sync the store so the whole tree renders in the right language from frame 1.
const savedLang = getSavedLanguage();
const initialLang =
  savedLang === "zh" || savedLang === "en" ? savedLang : initLanguageFromHost();
useAppStore.getState().setLanguage(initialLang);

ReactDOM.createRoot(document.getElementById("app") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
initUXP();
