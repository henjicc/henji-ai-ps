import { create } from "zustand";
import type { PsSolidColor } from "../photoshop/commands/erase-mask";

/**
 * Drives the image-erase full-page takeover modes: while `active` (drawing) or
 * `adjustingSelection` is true, `AiGenPanel` swaps its whole UI for the
 * matching view so the user can't accidentally touch other tabs/controls
 * while the red mask layer / selection-adjustment session is live.
 */
interface EraseStoreState {
  // Drawing mode (red paint layer).
  active: boolean;
  redLayerId: number | null;
  /** Tool/color the user had active before drawing mode took over; restored
   *  on confirm or cancel (see `restorePreviousToolState`). */
  prevForegroundColor: PsSolidColor | null;
  prevToolId: string | null;

  // Selection-adjustment mode ("使用现有选区").
  adjustingSelection: boolean;
  /** Hidden layer snapshotting the selection as it was on entry; every
   *  expand/contract/smooth preview recomputes from this, never from the
   *  live (already-adjusted) selection, so slider order/history never matters. */
  baseStencilLayerId: number | null;

  // Shared by both modes.
  modelId: string | null;
  documentId: number | null;
  documentName: string;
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
  startAdjustingSelection: (input: {
    modelId: string;
    documentId: number;
    documentName: string;
    baseStencilLayerId: number;
  }) => void;
  setBusy: (busy: boolean) => void;
  exit: () => void;
}

const IDLE_STATE = {
  active: false,
  redLayerId: null,
  prevForegroundColor: null,
  prevToolId: null,
  adjustingSelection: false,
  baseStencilLayerId: null,
  modelId: null,
  documentId: null,
  documentName: "",
  busy: false,
} as const;

export const useEraseStore = create<EraseStoreState>((set) => ({
  ...IDLE_STATE,

  startDrawing: ({
    modelId,
    documentId,
    documentName,
    redLayerId,
    prevForegroundColor,
    prevToolId,
  }) =>
    set({
      ...IDLE_STATE,
      active: true,
      modelId,
      documentId,
      documentName,
      redLayerId,
      prevForegroundColor,
      prevToolId,
    }),

  startAdjustingSelection: ({ modelId, documentId, documentName, baseStencilLayerId }) =>
    set({
      ...IDLE_STATE,
      adjustingSelection: true,
      modelId,
      documentId,
      documentName,
      baseStencilLayerId,
    }),

  setBusy: (busy) => set({ busy }),

  exit: () => set({ ...IDLE_STATE }),
}));
