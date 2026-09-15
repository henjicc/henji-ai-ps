import { create } from "zustand";
import type { UpscaleSource } from "../photoshop/queries/upscale-source";

export interface UpscaleResult {
  taskId?: string;
  url: string;
  source: UpscaleSource;
  name: string;
}

// Keep the latest paid result available when switching tools; media stays in memory only.
export const useUpscaleStore = create<{
  result: UpscaleResult | null;
  setResult: (result: UpscaleResult) => void;
}>((set) => ({ result: null, setResult: (result) => set({ result }) }));
