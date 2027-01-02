import {
  addRunningHubEntriesFromInput,
  buildRunningHubState,
  fetchRunningHubBalance,
  refreshRunningHubEntries,
  removeRunningHubEntry,
  saveRunningHubKeyAndRefresh,
  saveRunningHubSiteAndRefresh,
  toggleRunningHubEntry,
} from "../../../infrastructure/runninghub";
import { scheduleSnapshotBroadcast } from "../snapshot";
import type { RpcHandlers } from "./types";

export const runningHubRpcHandlers: RpcHandlers = {
  "runninghub.getState": async () => {
    return buildRunningHubState();
  },
  "runninghub.saveSite": async (args) => {
    const state = await saveRunningHubSiteAndRefresh(args?.site);
    scheduleSnapshotBroadcast();
    return state;
  },
  "runninghub.saveKey": async (args) => {
    const state = await saveRunningHubKeyAndRefresh(
      args?.site,
      String(args?.key ?? ""),
    );
    scheduleSnapshotBroadcast();
    return state;
  },
  "runninghub.addEntries": async (args) => {
    const state = await addRunningHubEntriesFromInput(
      String(args?.input ?? ""),
    );
    scheduleSnapshotBroadcast();
    return state;
  },
  "runninghub.removeEntry": async (args) => {
    const state = await removeRunningHubEntry(String(args?.key ?? ""));
    scheduleSnapshotBroadcast();
    return state;
  },
  "runninghub.toggleEntry": async (args) => {
    const state = await toggleRunningHubEntry(
      String(args?.key ?? ""),
      Boolean(args?.enabled),
    );
    scheduleSnapshotBroadcast();
    return state;
  },
  "runninghub.refresh": async (args) => {
    const key =
      typeof args?.key === "string" && args.key.trim()
        ? args.key.trim()
        : undefined;
    const state = await refreshRunningHubEntries(key);
    scheduleSnapshotBroadcast();
    return state;
  },
  "runninghub.getBalance": async () => {
    return fetchRunningHubBalance();
  },
};
