import { create } from "zustand";

export const useHistoryHealth = create<{
  issue: "save" | "restore" | "partial" | null;
}>()(() => ({ issue: null }));

export function reportHistoryIssue(
  issue: "save" | "restore" | "partial" | null,
) {
  useHistoryHealth.setState({ issue });
}
