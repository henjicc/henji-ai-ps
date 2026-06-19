import { create } from "zustand";
import {
  getLanguage,
  setLanguage as applyLanguage,
  type LangCode,
} from "../i18n";

/**
 * Cross-cutting UI state. Kept intentionally small — feature-local state lives
 * in its feature. Task / cross-document task state is added in Phase 4 when the
 * task-center feature defines its exact shape.
 */
interface AppState {
  /** Active UI language (mirrors the i18n module's current language). */
  language: LangCode;
  setLanguage: (lang: LangCode) => void;

  /** Selected model id per tab (null until initialized from ModelManager). */
  editModelId: string | null;
  genModelId: string | null;
  setEditModelId: (id: string) => void;
  setGenModelId: (id: string) => void;
}

export const useAppStore = create<AppState>((set) => ({
  language: getLanguage(),
  setLanguage: (lang) => {
    applyLanguage(lang);
    set({ language: lang });
  },

  editModelId: null,
  genModelId: null,
  setEditModelId: (id) => set({ editModelId: id }),
  setGenModelId: (id) => set({ genModelId: id }),
}));
