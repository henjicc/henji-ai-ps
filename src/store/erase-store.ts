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
  /** Selected values for the chosen model's `options` (see `EraseModel.options`),
   *  picked in the idle panel before entering either mode. */
  modelOptions: Record<string, string>;
  documentId: number | null;
  documentName: string;
  documentWidth: number | null;
  documentHeight: number | null;
  /** True while confirm/cancel is in flight (export, layer cleanup). */
  busy: boolean;

  startDrawing: (input: {
    modelId: string;
    modelOptions: Record<string, string>;
    documentId: number;
    documentName: string;
    documentWidth?: number | null;
    documentHeight?: number | null;
    redLayerId: number;
    prevForegroundColor: PsSolidColor | null;
    prevToolId: string | null;
  }) => void;
  startAdjustingSelection: (input: {
    modelId: string;
    modelOptions: Record<string, string>;
    documentId: number;
    documentName: string;
    documentWidth?: number | null;
    documentHeight?: number | null;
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
  modelOptions: {},
  documentId: null,
  documentName: "",
  documentWidth: null,
  documentHeight: null,
  busy: false,
} as const;

export const useEraseStore = create<EraseStoreState>((set) => ({
  ...IDLE_STATE,

  startDrawing: ({
    modelId,
    modelOptions,
    documentId,
    documentName,
    documentWidth = null,
    documentHeight = null,
    redLayerId,
    prevForegroundColor,
    prevToolId,
  }) =>
    set({
      ...IDLE_STATE,
      active: true,
      modelId,
      modelOptions,
      documentId,
      documentName,
      documentWidth,
      documentHeight,
      redLayerId,
      prevForegroundColor,
      prevToolId,
    }),

  startAdjustingSelection: ({
    modelId,
    modelOptions,
    documentId,
    documentName,
    documentWidth = null,
    documentHeight = null,
    baseStencilLayerId,
  }) =>
    set({
      ...IDLE_STATE,
      adjustingSelection: true,
      modelId,
      modelOptions,
      documentId,
      documentName,
      documentWidth,
      documentHeight,
      baseStencilLayerId,
    }),

  setBusy: (busy) => set({ busy }),

  exit: () => set({ ...IDLE_STATE }),
}));
