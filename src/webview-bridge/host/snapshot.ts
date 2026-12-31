/* eslint-disable @typescript-eslint/no-explicit-any */

import { version as PLUGIN_VERSION } from "../../../package.json";
import { ModelManager } from "../../core/models/model-manager";
import { getLayerDecompositionModels } from "../../features/tools/layer-decomposition/models";
import { t } from "../../i18n";
import {
  findRecommendedPromptOptCandidate,
  listManagedLlmProviders,
  resolveEffectivePromptOptimizationTarget,
} from "../../infrastructure/ai-sdk/llm-prompt-optimizer";
import { getUpscaleModels } from "../../infrastructure/ai-sdk/upscale-models";
import { getComfyCatalogRevision } from "../../infrastructure/comfyui/workflow-cache";
import {
  getAutoAlignmentEnabled,
  getColorCorrectionEnabled,
  getComfyUiConfig,
  getDefaultModel,
  getEraseModelId,
  getIgnoredUpdateVersion,
  getLastUpdateCheckAt,
  getMaskMode,
  getPromptOptimizationConfig,
  getPromptPresetClickAction,
  getProviders,
  getRatioPresets,
  getShowComfyTelemetry,
  getShowPriceEstimate,
  getTaskHistoryCacheLimitMb,
  getTaskHistoryPersistenceEnabled,
  getTaskHistoryRetentionHours,
  getUnifiedProviderApiKey,
  isAdjustRatioEnabled,
  isOnboardingDismissed,
  isProviderEnabled,
} from "../../infrastructure/storage";
import { SITE_BASE_URL, SITE_DOWNLOAD_URL } from "../../infrastructure/updater";
import { getEraseModels } from "../../models/erase";
import {
  getEnabledExtensionProviders,
  onExtensionsChanged,
} from "../../infrastructure/extensions/runtime";
import { useAppStore } from "../../store/app-store";
import { useEraseStore } from "../../store/erase-store";
import { useHistoryHealth } from "../../store/history-health";
import { useOutpaintStore } from "../../store/outpaint-store";
import { useTaskLiveStore } from "../../store/task-live-store";
import { onPersistedAssetsChanged } from "../../store/task-persistence";
import { getTasksSorted, useTaskStore } from "../../store/task-store";
import { useUpscaleStore } from "../../store/upscale-store";
import { ToolManager } from "../../tools";
import type { HostSnapshot } from "../protocol";
import { broadcast, connectedWebViews, sendTo } from "./connection";
import type { UxpWebViewElement } from "./connection";
import { serializeModelSummary, serializeTask } from "./serializers";
import { hostSession } from "./session";
import { readHostThemePayload } from "./theme";

const isDevBuild = ["dev", "build"].includes(
  import.meta.env.VITE_BOLT_MODE || "",
);

let pushScheduled = false;

let subscribersBound = false;

let canvasRevision = 0;

let canvasRevisionTimer: ReturnType<typeof setTimeout> | null = null;

/** Trailing debounce telling visible WebView panels to refresh canvas preview. */
export function notifyCanvasStateChanged(): void {
  if (canvasRevisionTimer !== null) {
    clearTimeout(canvasRevisionTimer);
  }
  canvasRevisionTimer = setTimeout(() => {
    canvasRevisionTimer = null;
    canvasRevision += 1;
    scheduleSnapshotBroadcast();
  }, 220);
}

export async function buildHostSnapshot(): Promise<HostSnapshot> {
  const language = useAppStore.getState().language;
  const taskState = useTaskStore.getState();
  const eraseState = useEraseStore.getState();
  const outpaintState = useOutpaintStore.getState();
  const upscaleResult = useUpscaleStore.getState().result;
  const historyHealth = useHistoryHealth.getState();

  const rawProviders = getProviders();
  const providerHasKeyEntries = await Promise.all(
    rawProviders.map(async (p) => {
      const key = await getUnifiedProviderApiKey(p.id);
      return [p.id, Boolean(key.trim())] as const;
    }),
  );
  const providerHasKey = new Map<string, boolean>(providerHasKeyEntries);
  const providers = rawProviders.map((p) => {
    const hasKey = providerHasKey.get(p.id) ?? false;
    return {
      id: p.id,
      labelKey: p.labelKey,
      apiKeyUrl: p.apiKeyUrl,
      hasKey,
      enabled: hasKey && isProviderEnabled(p.id),
    };
  });
  const providerLabelById = new Map(
    providers.map((p) => [p.id, t(p.labelKey)]),
  );
  providerLabelById.set("comfyui", "ComfyUI");

  const comfyCfg = getComfyUiConfig();
  const enabledProviderIds = new Set(
    providers.filter((p) => p.enabled).map((p) => p.id),
  );
  if (comfyCfg.enabled) {
    enabledProviderIds.add("comfyui");
  }
  for (const extProv of getEnabledExtensionProviders()) {
    enabledProviderIds.add(extProv.id);
    providerLabelById.set(extProv.id, extProv.name);
  }

  const hiddenModelIds = new Set(ModelManager.getHiddenModelIds());
  const allModels = ModelManager.getModelsForEnabledProviders()
    .filter((m) => {
      const pid = (m.providerId || m.provider).toLowerCase();
      return enabledProviderIds.has(pid);
    })
    .map((m) => serializeModelSummary(m, providerLabelById, false, hiddenModelIds));
  const visibleModels = allModels.filter((m) => !m.hidden);

  const maskMode = getMaskMode();
  const savedDefaultModel = getDefaultModel();
  const defaultModelId: string | null =
    savedDefaultModel && visibleModels.some((m) => m.id === savedDefaultModel)
      ? savedDefaultModel
      : (visibleModels[0]?.id ?? null);

  const upscaleModels = getUpscaleModels()
    .filter((m) => enabledProviderIds.has(m.providerId.toLowerCase()))
    .map((m) => {
      const providerId = m.providerId.toLowerCase();
      return {
        id: m.id,
        name: m.name,
        provider: providerLabelById.get(providerId) || m.providerId,
        providerId,
      };
    });

  const eraseModels = getEraseModels()
    .filter((m) =>
      enabledProviderIds.has((m.providerId || m.provider).toLowerCase()),
    )
    .map((m) => {
      const providerId = (m.providerId || m.provider).toLowerCase();
      return {
        id: m.id,
        name: m.name,
        provider: providerLabelById.get(providerId) || m.provider,
        providerId,
        options: (m.options ?? []).map((opt) => ({
          id: opt.id,
          labelKey: opt.labelKey,
          default: opt.default,
          choices: opt.choices.map((c) => ({
            value: c.value,
            labelKey: c.labelKey,
          })),
        })),
      };
    });

  const savedEraseModelId = getEraseModelId();
  const eraseModelId: string | null =
    savedEraseModelId && eraseModels.some((m) => m.id === savedEraseModelId)
      ? savedEraseModelId
      : (eraseModels[0]?.id ?? null);

  const sortedTasks = getTasksSorted(taskState.tasks);
  const serializedTasks = await Promise.all(sortedTasks.map(serializeTask));

  // Filter dev-only lab tools out of WebView tools list if not needed; keep
  // all user-facing tools cleanly serialized.
  const tools = ToolManager.getTools()
    .filter(
      (tool) => tool.id !== "registration-lab" && tool.id !== "auto-mask-lab",
    )
    .map((tool) => ({
      id: tool.id,
      name: tool.name,
      custom: Boolean(tool.custom),
      hideRunButton: Boolean(tool.hideRunButton),
      parameters: tool.parameters,
    }));

  const promptOptCfg = getPromptOptimizationConfig();
  const [promptOptResolved, managedLlmProviders] = await Promise.all([
    resolveEffectivePromptOptimizationTarget(promptOptCfg).catch(() => ({
      ok: false as const,
      reason: "not_configured" as const,
    })),
    listManagedLlmProviders().catch(() => []),
  ]);
  const promptOptRecommended =
    findRecommendedPromptOptCandidate(managedLlmProviders);

  const ignoredVersion = getIgnoredUpdateVersion();
  const hasUpdate = Boolean(hostSession.latestUpdateResult?.hasUpdate);
  const hasActiveUpdate = Boolean(
    hasUpdate &&
    hostSession.latestUpdateResult?.latestVersion &&
    hostSession.latestUpdateResult.latestVersion !== ignoredVersion,
  );

  const hasAnyConfiguredEngine =
    providers.some((p) => p.hasKey) || Boolean(comfyCfg.enabled);

  return {
    isDev: isDevBuild,
    pluginVersion: PLUGIN_VERSION,
    onboardingDismissed: isOnboardingDismissed(),
    hasAnyConfiguredEngine,
    updateState: {
      currentVersion: PLUGIN_VERSION,
      latestVersion: hostSession.latestUpdateResult?.latestVersion ?? null,
      hasUpdate,
      hasActiveUpdate,
      ignoredVersion,
      notes: hostSession.latestUpdateResult?.notes ?? "",
      downloadUrl:
        hostSession.latestUpdateResult?.downloadUrl ?? SITE_DOWNLOAD_URL,
      releaseUrl:
        hostSession.latestUpdateResult?.releaseUrl ?? `${SITE_BASE_URL}/`,
      checkedAt:
        hostSession.latestUpdateResult?.checkedAt ??
        (getLastUpdateCheckAt() || null),
      comfyNode: hostSession.latestUpdateResult?.comfyNode ?? null,
    },
    settings: {
      language,
      adjustRatio: isAdjustRatioEnabled(),
      autoAlignment: getAutoAlignmentEnabled(),
      colorCorrection: getColorCorrectionEnabled(),
      showPriceEstimate: getShowPriceEstimate(),
      promptPresetClickAction: getPromptPresetClickAction(),
      showComfyTelemetry: getShowComfyTelemetry(),
      persistTaskHistory: getTaskHistoryPersistenceEnabled(),
      taskHistoryRetentionHours: getTaskHistoryRetentionHours(),
      taskHistoryCacheLimitMb: getTaskHistoryCacheLimitMb(),
      ratioPresets: getRatioPresets(),
      maskMode,
      defaultModelId,
      eraseModelId,
      comfyConfig: {
        enabled: comfyCfg.enabled,
        baseUrl: comfyCfg.baseUrl,
      },
      promptOptimization: {
        config: promptOptCfg,
        ready: promptOptResolved.ok,
        ...(promptOptResolved.ok
          ? {
              effectiveProviderName: promptOptResolved.providerName,
              effectiveModelId: promptOptResolved.modelId,
            }
          : {}),
        recommendedCandidate: promptOptRecommended,
      },
    },
    providers,
    allModels,
    visibleModels,
    tasks: serializedTasks,
    activeDocumentId: taskState.activeDocumentId,
    canvasRevision,
    comfyCatalogRevision: getComfyCatalogRevision(),
    historyHealth: {
      issue: historyHealth.issue,
      cacheBytes: historyHealth.cacheBytes,
    },
    eraseState: {
      active: eraseState.active,
      adjustingSelection: eraseState.adjustingSelection,
      busy: eraseState.busy,
    },
    outpaintState: {
      isCropSessionActive: outpaintState.isCropSessionActive,
      cropSessionDocId: outpaintState.cropSessionDocId,
      cropCommitted: outpaintState.cropCommitted,
      cropError: outpaintState.cropError,
      detectedExpansion: outpaintState.detectedExpansion,
      busy: outpaintState.busy,
    },
    upscaleLastResult: upscaleResult
      ? {
          taskId: upscaleResult.taskId,
          sourceName: upscaleResult.source.name,
        }
      : null,
    layerDecompHasRetry: hostSession.layerDecompHasRetry,
    tools,
    upscaleModels,
    eraseModels,
    layerModels: (() => {
      const modelOrderById = new Map(allModels.map((m, idx) => [m.id, idx]));
      const providerOrderById = new Map(providers.map((p, idx) => [p.id, idx]));
      return [...getLayerDecompositionModels()]
        .filter((m) => enabledProviderIds.has(m.providerId.toLowerCase()))
        .sort((a, b) => {
          const pa = providerOrderById.get(a.providerId) ?? 999;
          const pb = providerOrderById.get(b.providerId) ?? 999;
          if (pa !== pb) return pa - pb;
          return (
            (modelOrderById.get(a.id) ?? 9999) -
            (modelOrderById.get(b.id) ?? 9999)
          );
        })
        .map((m) => ({
          id: m.id,
          name: m.modelName,
          provider: providerLabelById.get(m.providerId) || m.providerName,
          providerId: m.providerId,
          sizes: [...m.sizes],
        }));
    })(),
  };
}

// Guard against QuickJS OOM aborting microtasks mid-build so `.finally` never runs:
// any build that has not settled within this window is treated as dead and replaced.
const SNAPSHOT_BUILD_STALE_MS = 5_000;
const SNAPSHOT_RETRY_DELAYS_MS = [250, 1_000, 3_000] as const;

let activeBuildId = 0;
let activeBuildStartedAt = 0;
let activeBuildWatchdog: ReturnType<typeof setTimeout> | null = null;
let snapshotBuildDirty = false;
let snapshotSeq = 0;
let lastBroadcastSeq = 0;
let snapshotRetryCount = 0;
let snapshotRetryTimer: ReturnType<typeof setTimeout> | null = null;

function clearActiveBuildWatchdog(): void {
  if (activeBuildWatchdog !== null) {
    clearTimeout(activeBuildWatchdog);
    activeBuildWatchdog = null;
  }
}

function clearSnapshotRetryTimer(): void {
  if (snapshotRetryTimer !== null) {
    clearTimeout(snapshotRetryTimer);
    snapshotRetryTimer = null;
  }
}

function isBuildActivelyInFlight(): boolean {
  if (activeBuildId === 0) return false;
  if (Date.now() - activeBuildStartedAt < SNAPSHOT_BUILD_STALE_MS) {
    return true;
  }
  clearActiveBuildWatchdog();
  activeBuildId = 0;
  return false;
}

function scheduleSnapshotRetry(): void {
  if (connectedWebViews.size === 0) return;
  if (snapshotRetryTimer !== null) return;
  if (snapshotRetryCount >= SNAPSHOT_RETRY_DELAYS_MS.length) return;
  const delay = SNAPSHOT_RETRY_DELAYS_MS[snapshotRetryCount++];
  try {
    snapshotRetryTimer = setTimeout(() => {
      snapshotRetryTimer = null;
      runCoalescedSnapshotBroadcast();
    }, delay);
  } catch {
    snapshotRetryTimer = null;
  }
}

function runCoalescedSnapshotBroadcast(): void {
  if (connectedWebViews.size === 0) return;
  if (isBuildActivelyInFlight()) {
    snapshotBuildDirty = true;
    return;
  }
  const seq = ++snapshotSeq;
  activeBuildId = seq;
  activeBuildStartedAt = Date.now();
  snapshotBuildDirty = false;
  clearActiveBuildWatchdog();
  try {
    activeBuildWatchdog = setTimeout(() => {
      if (activeBuildId !== seq) return;
      activeBuildWatchdog = null;
      activeBuildId = 0;
      console.warn(
        "[WebViewBridge] snapshot build stalled; resetting in-flight lock",
      );
      scheduleSnapshotRetry();
    }, SNAPSHOT_BUILD_STALE_MS);
  } catch {
    activeBuildWatchdog = null;
  }

  let succeeded = false;
  try {
    void buildHostSnapshot()
      .then((snapshot) => {
        if (activeBuildId !== seq) return;
        let delivered = true;
        if (seq > lastBroadcastSeq && connectedWebViews.size > 0) {
          delivered = broadcast({ kind: "snapshot", payload: snapshot });
          if (delivered) {
            lastBroadcastSeq = seq;
          }
        }
        if (delivered) {
          succeeded = true;
          snapshotRetryCount = 0;
          clearSnapshotRetryTimer();
        } else {
          scheduleSnapshotRetry();
        }
      })
      .catch((error) => {
        if (activeBuildId !== seq) return;
        console.warn("[WebViewBridge] snapshot build failed:", error);
        scheduleSnapshotRetry();
      })
      .finally(() => {
        if (activeBuildId !== seq) return;
        clearActiveBuildWatchdog();
        activeBuildId = 0;
        if (succeeded && snapshotBuildDirty && connectedWebViews.size > 0) {
          snapshotBuildDirty = false;
          runCoalescedSnapshotBroadcast();
        }
      });
  } catch (error) {
    if (activeBuildId === seq) {
      clearActiveBuildWatchdog();
      activeBuildId = 0;
    }
    console.warn("[WebViewBridge] snapshot build threw synchronously:", error);
    scheduleSnapshotRetry();
  }
}

export function pushLatestSnapshotTo(webview: UxpWebViewElement): void {
  const seq = ++snapshotSeq;
  try {
    void buildHostSnapshot()
      .then((snapshot) => {
        if (seq >= lastBroadcastSeq) {
          if (sendTo(webview, { kind: "snapshot", payload: snapshot })) {
            lastBroadcastSeq = seq;
            snapshotRetryCount = 0;
            clearSnapshotRetryTimer();
          } else {
            scheduleSnapshotRetry();
          }
        }
      })
      .catch((error) => {
        console.warn("[WebViewBridge] initial snapshot failed:", error);
        scheduleSnapshotRetry();
      });
  } catch (error) {
    console.warn("[WebViewBridge] initial snapshot threw synchronously:", error);
    scheduleSnapshotRetry();
  }
}

export function scheduleSnapshotBroadcast(): void {
  if (connectedWebViews.size === 0) return;
  snapshotRetryCount = 0;
  clearSnapshotRetryTimer();
  if (isBuildActivelyInFlight()) {
    snapshotBuildDirty = true;
    return;
  }
  if (pushScheduled) return;
  pushScheduled = true;
  try {
    setTimeout(() => {
      pushScheduled = false;
      runCoalescedSnapshotBroadcast();
    }, 24);
  } catch {
    pushScheduled = false;
  }
}

export function ensureStoreSubscriptions(): void {
  if (subscribersBound) return;
  subscribersBound = true;

  useAppStore.subscribe(() => scheduleSnapshotBroadcast());
  useTaskStore.subscribe(() => scheduleSnapshotBroadcast());
  useTaskLiveStore.subscribe(() => scheduleSnapshotBroadcast());
  useEraseStore.subscribe(() => scheduleSnapshotBroadcast());
  useOutpaintStore.subscribe(() => scheduleSnapshotBroadcast());
  useUpscaleStore.subscribe(() => scheduleSnapshotBroadcast());
  useHistoryHealth.subscribe(() => scheduleSnapshotBroadcast());
  onPersistedAssetsChanged(() => scheduleSnapshotBroadcast());
  ModelManager.addListener(() => scheduleSnapshotBroadcast());
  onExtensionsChanged(() => scheduleSnapshotBroadcast());

  try {
    (document as any).theme?.onUpdated?.addListener?.(() => {
      broadcast({ kind: "theme", payload: readHostThemePayload() });
    });
  } catch {
    // Host theme listener optional on older builds.
  }
}
