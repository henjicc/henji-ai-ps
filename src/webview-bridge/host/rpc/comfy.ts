import { ModelManager } from "../../../core/models/model-manager";
import {
  deleteComfyWorkflow,
  fetchComfyUiTelemetry,
  freeComfyUiMemory,
  getCachedComfyCapabilities,
  invalidateComfyCapabilitiesCache,
  listComfyWorkflowRecords,
  openAndImportLocalComfyWorkflowJson,
  runComfyWorkflowPreflight,
  saveComfyWorkflowModelOverrides,
  syncComfyConfigFromSharedFile,
  syncComfyModelsToManager,
  syncRemoteComfyWorkflows,
  syncRemoteComfyWorkflowsIfChanged,
  testComfyUiConnection,
  toggleComfyWorkflowEnabled,
  writeSharedComfyEndpoint,
} from "../../../infrastructure/comfyui";
import {
  getComfyUiConfig,
  getComfyUiConfigState,
  getComfyUiToken,
  saveComfyUiConfigState,
  saveComfyUiToken,
} from "../../../infrastructure/storage";
import { serializeComfyRecords } from "../serializers";
import { hostSession } from "../session";
import { scheduleSnapshotBroadcast } from "../snapshot";
import type { RpcHandlers } from "./types";

export async function syncComfySharedConfigBeforeRead(options?: {
  force?: boolean;
  triggerBackgroundWorkflowSync?: boolean;
}): Promise<{
  enabledChanged: boolean;
  endpointChanged: boolean;
  enabled: boolean;
}> {
  const res = await syncComfyConfigFromSharedFile({ force: options?.force });
  if (res.enabledChanged || res.endpointChanged) {
    syncComfyModelsToManager();
    ModelManager.handleProviderAvailabilityChange();
    scheduleSnapshotBroadcast();
    if (
      options?.triggerBackgroundWorkflowSync &&
      (res.autoEnabled || (res.endpointChanged && res.config.enabled))
    ) {
      void syncRemoteComfyWorkflowsIfChanged(undefined, { force: true }).catch(
        () => {},
      );
    }
  }
  return {
    enabledChanged: res.enabledChanged,
    endpointChanged: res.endpointChanged,
    enabled: res.config.enabled,
  };
}

function saveComfyConfigFromHost(
  patch: { enabled?: boolean; baseUrl?: string },
  options?: { byUser?: boolean },
): { enabled: boolean; baseUrl: string } {
  const prev = getComfyUiConfigState();
  const now = Date.now();
  const saved = saveComfyUiConfigState(patch, {
    byUser: options?.byUser,
    now,
  });
  if (patch.baseUrl !== undefined && saved.baseUrl !== prev.baseUrl) {
    void writeSharedComfyEndpoint(
      saved.baseUrl,
      saved.endpointUpdatedAt ?? now,
    );
  }
  return {
    enabled: saved.enabled,
    baseUrl: saved.baseUrl,
  };
}

export const comfyRpcHandlers: RpcHandlers = {
  "comfy.getState": async () => {
    await syncComfySharedConfigBeforeRead({
      triggerBackgroundWorkflowSync: true,
    });
    const [token, records] = await Promise.all([
      getComfyUiToken(),
      listComfyWorkflowRecords(),
    ]);
    return { token, records: serializeComfyRecords(records) };
  },
  "comfy.saveConfig": async (args) => {
    const patch: { enabled?: boolean; baseUrl?: string } = {};
    if (args && typeof args === "object") {
      if ("enabled" in args && args.enabled !== undefined) {
        patch.enabled = Boolean(args.enabled);
      }
      if ("baseUrl" in args && typeof args.baseUrl === "string") {
        patch.baseUrl = args.baseUrl;
      }
    }
    const saved = saveComfyConfigFromHost(patch, {
      byUser: Boolean(args?.byUser),
    });
    if ("baseUrl" in patch) {
      invalidateComfyCapabilitiesCache();
    }
    if ("enabled" in patch) {
      syncComfyModelsToManager();
    }
    scheduleSnapshotBroadcast();
    return saved;
  },
  "comfy.saveToken": async (args) => {
    await saveComfyUiToken(String(args?.token ?? ""));
    invalidateComfyCapabilitiesCache();
    return null;
  },
  "comfy.testConnection": async (args) => {
    const saved = saveComfyConfigFromHost({
      baseUrl: String(args?.baseUrl ?? ""),
    });
    const caps = await testComfyUiConnection({
      baseUrl: saved.baseUrl,
      token: String(args?.token ?? "").trim() || undefined,
    });
    if (caps.nodeVersion && caps.nodeVersion !== "unknown") {
      hostSession.lastKnownComfyNodeVersion = caps.nodeVersion;
    }
    scheduleSnapshotBroadcast();
    return {
      bridgeAvailable: caps.bridgeAvailable,
      nodeVersion: caps.nodeVersion,
      comfyuiVersion: caps.comfyuiVersion,
    };
  },
  "comfy.syncWorkflows": async (args) => {
    const saved = saveComfyConfigFromHost({
      baseUrl: String(args?.baseUrl ?? ""),
    });
    const { records, syncedCount } = await syncRemoteComfyWorkflows({
      baseUrl: saved.baseUrl,
      token: String(args?.token ?? "").trim() || undefined,
    });
    const cachedCaps = getCachedComfyCapabilities(saved.baseUrl);
    if (cachedCaps?.nodeVersion && cachedCaps.nodeVersion !== "unknown") {
      hostSession.lastKnownComfyNodeVersion = cachedCaps.nodeVersion;
    }
    scheduleSnapshotBroadcast();
    return { records: serializeComfyRecords(records), syncedCount };
  },
  "comfy.freeMemory": async (args) => {
    const rawUrl = typeof args?.baseUrl === "string" ? args.baseUrl.trim() : "";
    const rawToken = typeof args?.token === "string" ? args.token.trim() : "";
    if (rawUrl) {
      const saved = saveComfyConfigFromHost({ baseUrl: rawUrl });
      await freeComfyUiMemory({
        baseUrl: saved.baseUrl,
        token: rawToken || undefined,
      });
    } else {
      await freeComfyUiMemory();
    }
    return { ok: true };
  },
  "comfy.getTelemetry": async () => {
    return fetchComfyUiTelemetry(undefined, { timeoutMs: 3_500 });
  },
  "comfy.autoSync": async (args) => {
    const force = Boolean(args?.force);
    const rawMinInterval = args?.minIntervalMs;
    const minIntervalMs =
      typeof rawMinInterval === "number" &&
      Number.isFinite(rawMinInterval) &&
      rawMinInterval >= 0
        ? rawMinInterval
        : undefined;
    const shared = await syncComfySharedConfigBeforeRead({ force });
    const res = await syncRemoteComfyWorkflowsIfChanged(undefined, {
      force: force || shared.enabledChanged || shared.endpointChanged,
      ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
    });
    const cachedCaps = getCachedComfyCapabilities(getComfyUiConfig().baseUrl);
    if (cachedCaps?.nodeVersion && cachedCaps.nodeVersion !== "unknown") {
      hostSession.lastKnownComfyNodeVersion = cachedCaps.nodeVersion;
    }
    if (res.changed || shared.enabledChanged || shared.endpointChanged) {
      scheduleSnapshotBroadcast();
    }
    return {
      changed: res.changed || shared.enabledChanged || shared.endpointChanged,
      records: serializeComfyRecords(res.records),
      syncedCount: res.syncedCount,
    };
  },
  "comfy.importJson": async () => {
    const imported = await openAndImportLocalComfyWorkflowJson();
    const records = await listComfyWorkflowRecords();
    scheduleSnapshotBroadcast();
    return {
      records: serializeComfyRecords(records),
      importedName: imported?.pkg.name,
    };
  },
  "comfy.toggleWorkflow": async (args) => {
    const records = await toggleComfyWorkflowEnabled(
      String(args?.workflowId ?? ""),
      Boolean(args?.enabled),
    );
    scheduleSnapshotBroadcast();
    return serializeComfyRecords(records);
  },
  "comfy.preflight": async (args) => {
    const rawUrl = typeof args?.baseUrl === "string" ? args.baseUrl.trim() : "";
    const rawToken = typeof args?.token === "string" ? args.token.trim() : "";
    const userParams =
      args?.modelParams &&
      typeof args.modelParams === "object" &&
      !Array.isArray(args.modelParams)
        ? (args.modelParams as Record<string, unknown>)
        : undefined;
    const preflightOpts = userParams ? { userParams } : undefined;
    if (rawUrl) {
      const saved = saveComfyConfigFromHost({ baseUrl: rawUrl });
      return runComfyWorkflowPreflight(
        String(args?.workflowId ?? ""),
        {
          baseUrl: saved.baseUrl,
          token: rawToken || undefined,
        },
        preflightOpts,
      );
    }
    return runComfyWorkflowPreflight(
      String(args?.workflowId ?? ""),
      undefined,
      preflightOpts,
    );
  },
  "comfy.saveModelOverrides": async (args) => {
    const rawOverrides =
      args?.overrides && typeof args.overrides === "object"
        ? (args.overrides as Record<string, string>)
        : {};
    await saveComfyWorkflowModelOverrides(
      String(args?.workflowId ?? ""),
      rawOverrides,
    );
    scheduleSnapshotBroadcast();
    return { ok: true };
  },
  "comfy.deleteWorkflow": async (args) => {
    const records = await deleteComfyWorkflow(String(args?.workflowId ?? ""));
    scheduleSnapshotBroadcast();
    return serializeComfyRecords(records);
  },
};
