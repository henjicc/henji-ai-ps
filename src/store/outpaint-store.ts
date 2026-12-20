import { create } from "zustand";
import type {
  OutpaintAnchor,
  OutpaintExpansion,
  OutpaintMode,
  OutpaintPresetId,
  OutpaintRect,
} from "../core/outpaint";

export type OutpaintSizingMode = "crop" | "preset" | "manual";

export type OutpaintExpansionSource = "crop" | "manual";

export interface OutpaintCropBaseline {
  width: number;
  height: number;
  resolution: number;
  isArtboard: boolean;
  artboardId?: number;
  artboardRect?: OutpaintRect | null;
  historyCount?: number;
  prevToolId?: string | null;
}

export interface OutpaintDetectedExpansion extends OutpaintExpansion {
  source: OutpaintExpansionSource;
  originalRect?: OutpaintRect;
  keptSourceRect?: OutpaintRect;
  hasCrop?: boolean;
}

export interface OutpaintStoreState {
  // Sizing, strategy & configuration state
  sizingMode: OutpaintSizingMode;
  executionMode: OutpaintMode;
  presetId: OutpaintPresetId | null;
  anchor: OutpaintAnchor;
  manualExpansion: OutpaintExpansion;

  // Model & prompt selection
  modelId: string | null;
  modelOptions: Record<string, string | number | boolean>;
  prompt: string;

  // Interactive Photoshop Crop Tool session state
  isCropSessionActive: boolean;
  cropSessionDocId: number | null;
  cropBaseline: OutpaintCropBaseline | null;
  cropCommitted: boolean;
  cropError: string | null;

  // Detected or manually derived expansion delta
  detectedExpansion: OutpaintDetectedExpansion | null;

  // True while modal canvas expansion / crop teardown / submission is running
  busy: boolean;

  // Actions
  setSizingMode: (mode: OutpaintSizingMode) => void;
  setExecutionMode: (mode: OutpaintMode) => void;
  setPresetId: (presetId: OutpaintPresetId | null) => void;
  setAnchor: (anchor: OutpaintAnchor) => void;
  setManualExpansion: (patch: Partial<OutpaintExpansion>) => void;
  setModelId: (modelId: string | null) => void;
  setModelOptions: (options: Record<string, string | number | boolean>) => void;
  setPrompt: (prompt: string) => void;
  setBusy: (busy: boolean) => void;

  startCropSession: (input: {
    documentId: number;
    baseline: OutpaintCropBaseline;
  }) => void;
  recordCropCommitted: (expansion: OutpaintDetectedExpansion) => void;
  setDetectedExpansion: (expansion: OutpaintDetectedExpansion | null) => void;
  setCropError: (error: string | null) => void;
  cancelCropSession: () => void;
  resetExpansion: () => void;
  reset: () => void;
}

const ZERO_EXPANSION: OutpaintExpansion = {
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
};

function sanitizeSide(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.round(value));
}

function sanitizeExpansion(
  current: OutpaintExpansion,
  patch: Partial<OutpaintExpansion>,
): OutpaintExpansion {
  return {
    top: sanitizeSide(patch.top, current.top),
    right: sanitizeSide(patch.right, current.right),
    bottom: sanitizeSide(patch.bottom, current.bottom),
    left: sanitizeSide(patch.left, current.left),
  };
}

const INITIAL_SESSION_STATE = {
  isCropSessionActive: false,
  cropSessionDocId: null as number | null,
  cropBaseline: null as OutpaintCropBaseline | null,
  cropCommitted: false,
  cropError: null as string | null,
  busy: false,
};

const INITIAL_STATE = {
  sizingMode: "preset" as OutpaintSizingMode,
  executionMode: "auto" as OutpaintMode,
  presetId: null as OutpaintPresetId | null,
  anchor: "center" as OutpaintAnchor,
  manualExpansion: { ...ZERO_EXPANSION },
  modelId: null as string | null,
  modelOptions: {} as Record<string, string | number | boolean>,
  prompt: "",
  ...INITIAL_SESSION_STATE,
  detectedExpansion: null as OutpaintDetectedExpansion | null,
};

/**
 * Zustand store driving the Tools Tab "扩图 (Outpaint)" interactive state:
 * sizing mode, execution strategy, ratio/scale presets, 9-grid anchor,
 * four-side deltas, model selection, and live Photoshop Crop Tool session state.
 */
export const useOutpaintStore = create<OutpaintStoreState>((set) => ({
  ...INITIAL_STATE,

  setSizingMode: (sizingMode) => set({ sizingMode, cropError: null }),

  setExecutionMode: (executionMode) => set({ executionMode }),

  setPresetId: (presetId) => set({ presetId }),

  setAnchor: (anchor) => set({ anchor }),

  setManualExpansion: (patch) =>
    set((state) => ({
      manualExpansion: sanitizeExpansion(state.manualExpansion, patch),
    })),

  setModelId: (modelId) => set({ modelId }),

  setModelOptions: (modelOptions) => set({ modelOptions: { ...modelOptions } }),

  setPrompt: (prompt) => set({ prompt }),

  setBusy: (busy) => set({ busy }),

  startCropSession: ({ documentId, baseline }) =>
    set({
      sizingMode: "crop",
      isCropSessionActive: true,
      cropSessionDocId: documentId,
      cropBaseline: { ...baseline },
      cropCommitted: false,
      cropError: null,
      detectedExpansion: null,
      busy: false,
    }),

  recordCropCommitted: (expansion) =>
    set({
      cropCommitted: true,
      cropError: null,
      detectedExpansion: {
        ...expansion,
        top: sanitizeSide(expansion.top, 0),
        right: sanitizeSide(expansion.right, 0),
        bottom: sanitizeSide(expansion.bottom, 0),
        left: sanitizeSide(expansion.left, 0),
      },
    }),

  setDetectedExpansion: (expansion) =>
    set({
      detectedExpansion: expansion
        ? {
            ...expansion,
            top: sanitizeSide(expansion.top, 0),
            right: sanitizeSide(expansion.right, 0),
            bottom: sanitizeSide(expansion.bottom, 0),
            left: sanitizeSide(expansion.left, 0),
          }
        : null,
    }),

  setCropError: (cropError) => set({ cropError }),

  cancelCropSession: () =>
    set((state) => ({
      ...INITIAL_SESSION_STATE,
      detectedExpansion:
        state.detectedExpansion?.source === "crop"
          ? null
          : state.detectedExpansion,
    })),

  resetExpansion: () =>
    set({
      presetId: null,
      manualExpansion: { ...ZERO_EXPANSION },
      detectedExpansion: null,
      cropCommitted: false,
      cropError: null,
    }),

  reset: () =>
    set({
      ...INITIAL_STATE,
      manualExpansion: { ...ZERO_EXPANSION },
      modelOptions: {},
    }),
}));

export type {
  OutpaintAnchor,
  OutpaintExpansion,
  OutpaintMode,
  OutpaintPresetId,
  OutpaintRect,
};
