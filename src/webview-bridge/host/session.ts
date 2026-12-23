import type { UpdateCheckResult } from "../../infrastructure/updater";

/** Values shared between RPC domains and the snapshot for one plugin session. */
export const hostSession: {
  latestUpdateResult: UpdateCheckResult | null;
  lastKnownComfyNodeVersion: string | null;
} = {
  latestUpdateResult: null,
  lastKnownComfyNodeVersion: null,
};
