import { create } from "zustand";

export const useHistoryHealth = create<{
  issue: "save" | "restore" | "partial" | null;
  cacheBytes: number;
}>()(() => ({ issue: null, cacheBytes: 0 }));

export function reportHistoryIssue(
  issue: "save" | "restore" | "partial" | null,
) {
  useHistoryHealth.setState({ issue });
}
