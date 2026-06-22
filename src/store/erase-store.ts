import { create } from "zustand";

/**
 * Drives the image-erase drawing mode: while `active`, `AiGenPanel` swaps its
 * whole UI for the full-page `EraseDrawingView` so the user can't accidentally
 * touch other tabs/controls while the red mask layer is live in the document.
 */
interface EraseStoreState {
  active: boolean;
  modelId: string | null;
  documentId: number | null;
  documentName: string;
  redLayerId: number | null;
  /** True while confirm/cancel is in flight (export, layer cleanup). */
  busy: boolean;
  startDrawing: (input: {
    modelId: string;
    documentId: number;
    documentName: string;
    redLayerId: number;
  }) => void;
  setBusy: (busy: boolean) => void;
  exitDrawing: () => void;
}

export const useEraseStore = create<EraseStoreState>((set) => ({
  active: false,
  modelId: null,
  documentId: null,
  documentName: "",
  redLayerId: null,
  busy: false,

  startDrawing: ({ modelId, documentId, documentName, redLayerId }) =>
    set({ active: true, modelId, documentId, documentName, redLayerId, busy: false }),

  setBusy: (busy) => set({ busy }),

  exitDrawing: () =>
    set({
      active: false,
      modelId: null,
      documentId: null,
      documentName: "",
      redLayerId: null,
      busy: false,
    }),
}));
