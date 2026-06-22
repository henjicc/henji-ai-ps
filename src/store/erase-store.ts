import { create } from "zustand";
import type { PsSolidColor } from "../photoshop/commands/erase-mask";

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
  /** Tool/color the user had active before drawing mode took over; restored
   *  on confirm or cancel (see `restorePreviousToolState`). */
  prevForegroundColor: PsSolidColor | null;
  prevToolId: string | null;
  /** True while confirm/cancel is in flight (export, layer cleanup). */
  busy: boolean;
  startDrawing: (input: {
    modelId: string;
    documentId: number;
    documentName: string;
    redLayerId: number;
    prevForegroundColor: PsSolidColor | null;
    prevToolId: string | null;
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
  prevForegroundColor: null,
  prevToolId: null,
  busy: false,

  startDrawing: ({
    modelId,
    documentId,
    documentName,
    redLayerId,
    prevForegroundColor,
    prevToolId,
  }) =>
    set({
      active: true,
      modelId,
      documentId,
      documentName,
      redLayerId,
      prevForegroundColor,
      prevToolId,
      busy: false,
    }),

  setBusy: (busy) => set({ busy }),

  exitDrawing: () =>
    set({
      active: false,
      modelId: null,
      documentId: null,
      documentName: "",
      redLayerId: null,
      prevForegroundColor: null,
      prevToolId: null,
      busy: false,
    }),
}));
