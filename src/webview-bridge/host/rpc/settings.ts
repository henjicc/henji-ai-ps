import { ModelManager } from "../../../core/models/model-manager";
import {
  type ConcreteLlmProviderId,
  PROMPT_OPTIMIZATION_PROVIDER_IDS,
} from "../../../core/prompt-optimization";
import { t } from "../../../i18n";
import { warmProviderEndpointIfConfigured } from "../../../infrastructure/ai-sdk/endpoint-warmup";
import {
  findRecommendedPromptOptCandidate,
  listManagedLlmProviders,
  resolveEffectivePromptOptimizationTarget,
} from "../../../infrastructure/ai-sdk/llm-prompt-optimizer";
import { listComfyWorkflowRecords } from "../../../infrastructure/comfyui";
import {
  KEY_REUSABLE_LLM_PROVIDERS,
  addCustomLlmModels,
  getApiKey,
  getComfyUiToken,
  getDefaultPresets,
  getPromptOptimizationConfig,
  getProviderConfig,
  getProviders,
  getUnifiedProviderApiKey,
  removeCustomLlmModel,
  saveApiKey,
  saveRatioPresets,
  saveUnifiedProviderApiKey,
  setAdjustRatioEnabled,
  setAutoAlignmentEnabled,
  setColorCorrectionEnabled,
  setLlmModelEnabled,
  setLlmProviderBaseUrl,
  setLlmProviderEnabled,
  setMaskMode,
  setPromptPresetClickAction,
  setProviderEnabled,
  setShowComfyTelemetry,
  setShowPriceEstimate,
  setTaskHistoryCacheLimitMb,
  setTaskHistoryPersistenceEnabled,
  setTaskHistoryRetentionHours,
} from "../../../infrastructure/storage";
import { useTaskStore } from "../../../store/task-store";
import type { UnifiedSettingsStateResult } from "../../protocol";
import { serializeComfyRecords, serializeModelSummary } from "../serializers";
import { scheduleSnapshotBroadcast } from "../snapshot";
import { syncComfySharedConfigBeforeRead } from "./comfy";
import type { RpcHandlers } from "./types";

export const settingsRpcHandlers: RpcHandlers = {
  "settings.setMaskMode": async (args) => {
    setMaskMode(String(args?.mode ?? "auto"));
    scheduleSnapshotBroadcast();
    return null;
  },
  "settings.getApiKeys": async () => {
    const keys: Record<string, string> = {};
    for (const p of getProviders()) {
      keys[p.id] = (await getApiKey(p.id)) || "";
    }
    return keys;
  },
  "settings.saveApiKey": async (args) => {
    const pid = String(args?.providerId ?? "")
      .trim()
      .toLowerCase();
    const value = String(args?.value ?? "");
    const hadKeyBefore = Boolean((await getUnifiedProviderApiKey(pid)).trim());
    await saveApiKey(pid, value);
    const hasKeyNow = Boolean(value.trim());
    if (hasKeyNow && !hadKeyBefore && getProviderConfig(pid)) {
      setProviderEnabled(pid, true);
      ModelManager.handleProviderAvailabilityChange();
    } else if (!hasKeyNow && hadKeyBefore && getProviderConfig(pid)) {
      ModelManager.handleProviderAvailabilityChange();
    }
    scheduleSnapshotBroadcast();
    if (hasKeyNow) {
      void warmProviderEndpointIfConfigured(pid);
    }
    return null;
  },
  "settings.getUnifiedState": async () => {
    await syncComfySharedConfigBeforeRead({
      triggerBackgroundWorkflowSync: true,
    });
    const imageProviders = getProviders();
    const providerLabelById = new Map(
      imageProviders.map((p) => [p.id, t(p.labelKey)]),
    );
    const [llmProviders, comfyToken, comfyRecords] = await Promise.all([
      listManagedLlmProviders(),
      getComfyUiToken(),
      listComfyWorkflowRecords(),
    ]);

    const allProviderIds = new Set<string>([
      ...imageProviders.map((p) => p.id),
      ...llmProviders.map((p) => p.id),
    ]);
    const providerKeys: Record<string, string> = {};
    await Promise.all(
      [...allProviderIds].map(async (pid) => {
        providerKeys[pid] = await getUnifiedProviderApiKey(pid);
      }),
    );

    const allImageModels = ModelManager.getAllModels()
      .filter((m) => {
        const pid = (m.providerId || m.provider).toLowerCase();
        return pid !== "comfyui" && pid !== "runninghub";
      })
      .map((m) => serializeModelSummary(m, providerLabelById, true));

    const promptOptConfig = getPromptOptimizationConfig();
    const resolved =
      await resolveEffectivePromptOptimizationTarget(promptOptConfig);
    const promptOptRecommended =
      findRecommendedPromptOptCandidate(llmProviders);

    const result: UnifiedSettingsStateResult = {
      providerKeys,
      allImageModels,
      comfyToken,
      comfyRecords: serializeComfyRecords(comfyRecords),
      llmProviders,
      promptOptConfig,
      promptOptRecommended,
      promptOptResolved: {
        ready: resolved.ok,
        ...(resolved.ok
          ? {
              providerId: resolved.providerId,
              providerName: resolved.providerName,
              modelId: resolved.modelId,
              keySource: resolved.keySource,
            }
          : {}),
      },
    };
    return result;
  },
  "settings.saveProviderApiKey": async (args) => {
    const pid = String(args?.providerId ?? "")
      .trim()
      .toLowerCase();
    const value = String(args?.value ?? "");
    const hadKeyBefore = Boolean((await getUnifiedProviderApiKey(pid)).trim());
    await saveUnifiedProviderApiKey(pid, value);
    const hasKeyNow = Boolean(value.trim());
    const isConcreteLlm =
      pid !== "none" &&
      pid !== "auto" &&
      (PROMPT_OPTIMIZATION_PROVIDER_IDS as readonly string[]).includes(pid);
    if (hasKeyNow && !hadKeyBefore) {
      if (getProviderConfig(pid)) {
        setProviderEnabled(pid, true);
        ModelManager.handleProviderAvailabilityChange();
      } else if (isConcreteLlm) {
        setLlmProviderEnabled(pid as ConcreteLlmProviderId, true);
      }
    } else if (!hasKeyNow && hadKeyBefore && getProviderConfig(pid)) {
      ModelManager.handleProviderAvailabilityChange();
    }
    scheduleSnapshotBroadcast();
    if (hasKeyNow) {
      void warmProviderEndpointIfConfigured(pid);
    }
    return null;
  },
  "settings.setLlmProviderEnabled": async (args) => {
    const pid = String(args?.providerId ?? "")
      .trim()
      .toLowerCase() as ConcreteLlmProviderId;
    const enabled = Boolean(args?.enabled);
    if (enabled) {
      const key = await getUnifiedProviderApiKey(pid);
      if (!key.trim()) return null;
    }
    setLlmProviderEnabled(pid, enabled);
    if (KEY_REUSABLE_LLM_PROVIDERS.has(pid)) {
      ModelManager.handleProviderAvailabilityChange();
    }
    scheduleSnapshotBroadcast();
    if (enabled) {
      void warmProviderEndpointIfConfigured(pid);
    }
    return null;
  },
  "settings.saveLlmProviderBaseUrl": async (args) => {
    const pid = String(args?.providerId ?? "") as ConcreteLlmProviderId;
    const saved = setLlmProviderBaseUrl(pid, String(args?.baseUrl ?? ""));
    scheduleSnapshotBroadcast();
    return { baseUrl: saved };
  },
  "settings.setLlmModelEnabled": async (args) => {
    setLlmModelEnabled(
      String(args?.providerId ?? "") as ConcreteLlmProviderId,
      String(args?.modelId ?? ""),
      Boolean(args?.enabled),
    );
    scheduleSnapshotBroadcast();
    return null;
  },
  "settings.addLlmModels": async (args) => {
    const pid = String(args?.providerId ?? "") as ConcreteLlmProviderId;
    const rawModels: unknown[] = Array.isArray(args?.models)
      ? (args.models as unknown[])
      : [];
    const sanitized = rawModels
      .filter(
        (
          item: unknown,
        ): item is { id: string; label?: string; supportsVision?: boolean } =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as { id?: unknown }).id === "string",
      )
      .map((item) => ({
        id: item.id,
        label: item.label ?? item.id,
        supportsVision: item.supportsVision,
      }));
    const saved = addCustomLlmModels(pid, sanitized);
    scheduleSnapshotBroadcast();
    return saved;
  },
  "settings.removeLlmModel": async (args) => {
    const pid = String(args?.providerId ?? "") as ConcreteLlmProviderId;
    const saved = removeCustomLlmModel(pid, String(args?.modelId ?? ""));
    scheduleSnapshotBroadcast();
    return saved;
  },
  "settings.setAdjustRatio": async (args) => {
    setAdjustRatioEnabled(Boolean(args?.enabled));
    scheduleSnapshotBroadcast();
    return null;
  },
  "settings.setAutoAlignment": async (args) => {
    setAutoAlignmentEnabled(Boolean(args?.enabled));
    scheduleSnapshotBroadcast();
    return null;
  },
  "settings.setColorCorrection": async (args) => {
    setColorCorrectionEnabled(Boolean(args?.enabled));
    scheduleSnapshotBroadcast();
    return null;
  },
  "settings.setShowPriceEstimate": async (args) => {
    setShowPriceEstimate(Boolean(args?.enabled));
    scheduleSnapshotBroadcast();
    return null;
  },
  "settings.setPromptPresetClickAction": async (args) => {
    setPromptPresetClickAction(args?.action);
    scheduleSnapshotBroadcast();
    return null;
  },
  "settings.setShowComfyTelemetry": async (args) => {
    setShowComfyTelemetry(Boolean(args?.enabled));
    scheduleSnapshotBroadcast();
    return null;
  },
  "settings.setTaskHistoryCacheLimitMb": async (args) => {
    setTaskHistoryCacheLimitMb(Number(args?.mb));
    useTaskStore.getState().applyTaskHistoryPersistenceSettings();
    scheduleSnapshotBroadcast();
    return null;
  },
  "settings.setTaskHistoryPersistence": async (args) => {
    setTaskHistoryPersistenceEnabled(Boolean(args?.enabled));
    useTaskStore.getState().applyTaskHistoryPersistenceSettings();
    scheduleSnapshotBroadcast();
    return null;
  },
  "settings.setTaskHistoryRetentionHours": async (args) => {
    setTaskHistoryRetentionHours(Number(args?.hours));
    useTaskStore.getState().applyTaskHistoryPersistenceSettings(true);
    scheduleSnapshotBroadcast();
    return null;
  },
  "settings.saveRatioPresets": async (args) => {
    saveRatioPresets(Array.isArray(args?.presets) ? args.presets : []);
    scheduleSnapshotBroadcast();
    return null;
  },
  "settings.resetRatioPresets": async () => {
    const def = getDefaultPresets();
    saveRatioPresets(def);
    scheduleSnapshotBroadcast();
    return def;
  },
};
