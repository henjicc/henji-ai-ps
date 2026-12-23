import {
  type ConcreteLlmProviderId,
  PROMPT_OPTIMIZATION_PROVIDER_IDS,
} from "../../../core/prompt-optimization";
import {
  cancelPromptOptimizationRequest,
  runPromptOptimization,
} from "../../../features/prompt-optimization/run-prompt-optimization";
import { warmProviderEndpointIfConfigured } from "../../../infrastructure/ai-sdk/endpoint-warmup";
import {
  discoverPromptOptimizationModels,
  getPromptOptimizationProviderPresets,
  resolveEffectivePromptOptimizationTarget,
} from "../../../infrastructure/ai-sdk/llm-prompt-optimizer";
import {
  KEY_REUSABLE_LLM_PROVIDERS,
  getApiKey,
  getLlmApiKey,
  getPromptOptimizationConfig,
  getUnifiedProviderApiKey,
  saveLlmApiKey,
  savePromptOptimizationConfig,
  setLlmProviderEnabled,
} from "../../../infrastructure/storage";
import { useAppStore } from "../../../store/app-store";
import type {
  DiscoverLlmModelsRpcResult,
  OptimizePromptRpcArgs,
  PromptOptSettingsStateResult,
} from "../../protocol";
import { broadcast } from "../connection";
import { scheduleSnapshotBroadcast } from "../snapshot";
import type { RpcHandlers } from "./types";

export const promptOptimizationRpcHandlers: RpcHandlers = {
  "promptOpt.getState": async () => {
    const config = getPromptOptimizationConfig();
    const presets = getPromptOptimizationProviderPresets();
    const dedicatedKeys: Record<string, string> = {};
    await Promise.all(
      presets.map(async (preset) => {
        dedicatedKeys[preset.id] = (await getLlmApiKey(preset.id)) || "";
      }),
    );
    const reusableMainKeyProviders: ConcreteLlmProviderId[] = [];
    for (const providerId of KEY_REUSABLE_LLM_PROVIDERS) {
      const key = (await getApiKey(providerId))?.trim();
      if (key) reusableMainKeyProviders.push(providerId);
    }
    const resolved = await resolveEffectivePromptOptimizationTarget(config);
    const result: PromptOptSettingsStateResult = {
      config,
      presets,
      dedicatedKeys,
      reusableMainKeyProviders,
      ready: resolved.ok,
      ...(resolved.ok
        ? {
            effectiveProviderId: resolved.providerId,
            effectiveProviderName: resolved.providerName,
            effectiveModelId: resolved.modelId,
            effectiveKeySource: resolved.keySource,
          }
        : {}),
    };
    return result;
  },
  "promptOpt.saveConfig": async (args) => {
    const saved = savePromptOptimizationConfig(args ?? {});
    scheduleSnapshotBroadcast();
    return saved;
  },
  "promptOpt.saveApiKey": async (args) => {
    const pid = String(args?.providerId ?? "")
      .trim()
      .toLowerCase();
    const value = String(args?.value ?? "");
    const hadKeyBefore = Boolean((await getUnifiedProviderApiKey(pid)).trim());
    await saveLlmApiKey(pid, value);
    const hasKeyNow = Boolean(value.trim());
    const isConcreteLlm =
      pid !== "none" &&
      pid !== "auto" &&
      (PROMPT_OPTIMIZATION_PROVIDER_IDS as readonly string[]).includes(pid);
    if (hasKeyNow && !hadKeyBefore && isConcreteLlm) {
      setLlmProviderEnabled(pid as ConcreteLlmProviderId, true);
    }
    scheduleSnapshotBroadcast();
    if (hasKeyNow) {
      void warmProviderEndpointIfConfigured(pid);
    }
    return null;
  },
  "promptOpt.discoverModels": async (args) => {
    const providerId = String(args?.providerId ?? "") as ConcreteLlmProviderId;
    const baseUrl =
      typeof args?.baseUrl === "string" ? args.baseUrl : undefined;
    const apiKeyOverride =
      typeof args?.apiKey === "string" ? args.apiKey : undefined;
    const items = await discoverPromptOptimizationModels({
      providerId,
      baseUrl,
      apiKeyOverride,
    });
    const result: DiscoverLlmModelsRpcResult = {
      models: items.map((item) => ({
        id: item.modelId,
        label:
          item.displayName && item.displayName !== item.modelId
            ? `${item.displayName} (${item.modelId})`
            : item.modelId,
      })),
    };
    return result;
  },
  "promptOpt.optimize": async (args) => {
    const input = args as unknown as OptimizePromptRpcArgs;
    const requestId = String(input?.requestId ?? `po_${Date.now()}`);
    const uiLanguage = useAppStore.getState().language === "en" ? "en" : "zh";
    let lastPushAt = 0;
    let trailingTimer: ReturnType<typeof setTimeout> | null = null;
    let latestState = { reasoning: "", content: "" };

    const pushDelta = () => {
      lastPushAt = Date.now();
      broadcast({
        kind: "prompt-opt-stream",
        payload: {
          requestId,
          phase: "delta",
          reasoning: latestState.reasoning,
          content: latestState.content,
        },
      });
    };

    broadcast({
      kind: "prompt-opt-stream",
      payload: {
        requestId,
        phase: "started",
        reasoning: "",
        content: "",
      },
    });

    try {
      return await runPromptOptimization({
        requestId,
        modelId: String(input?.modelId ?? ""),
        prompt: String(input?.prompt ?? ""),
        isEditMode: Boolean(input?.isEditMode),
        isLayerDecomposition: Boolean(input?.isLayerDecomposition),
        controls: input?.controls,
        referenceLabels: Array.isArray(input?.referenceLabels)
          ? input.referenceLabels.filter(
              (item): item is string => typeof item === "string",
            )
          : [],
        referenceImages: Array.isArray(input?.referenceImages)
          ? input.referenceImages.filter(
              (item): item is string => typeof item === "string",
            )
          : undefined,
        hasCanvasSelection: Boolean(input?.hasCanvasSelection),
        includeFullCanvasRef: Boolean(input?.includeFullCanvasRef),
        uiLanguage,
        onStream: (state) => {
          latestState = state;
          const elapsed = Date.now() - lastPushAt;
          if (elapsed >= 40) {
            if (trailingTimer !== null) {
              clearTimeout(trailingTimer);
              trailingTimer = null;
            }
            pushDelta();
          } else if (trailingTimer === null) {
            trailingTimer = setTimeout(() => {
              trailingTimer = null;
              pushDelta();
            }, 40 - elapsed);
          }
        },
      });
    } finally {
      if (trailingTimer !== null) {
        clearTimeout(trailingTimer);
        trailingTimer = null;
      }
      broadcast({
        kind: "prompt-opt-stream",
        payload: {
          requestId,
          phase: "done",
          reasoning: latestState.reasoning,
          content: latestState.content,
        },
      });
    }
  },
  "promptOpt.cancel": async (args) => {
    const requestId = String(args?.requestId ?? "");
    if (requestId) cancelPromptOptimizationRequest(requestId);
    return null;
  },
};
