import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  ExternalLink,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { getAvailableLanguages, t, type LangCode } from "../../i18n";
import type {
  ConcreteLlmProviderId,
  PromptOptimizationReasoningEffort,
} from "../../core/prompt-optimization";
import type {
  ComfyImportResult,
  ComfySyncResult,
  ComfyTestResult,
  DiscoverLlmModelsRpcResult,
  HostSnapshot,
  PreflightRpcResult,
  SerializedComfyWorkflowRecord,
  SerializedManagedLlmModel,
  SerializedManagedLlmProvider,
  SerializedModelSummary,
  SerializedProviderInfo,
  UnifiedSettingsStateResult,
} from "../../webview-bridge/protocol";
import { rpc } from "../../webview-bridge/client";
import {
  PsButton,
  PsCheckbox,
  PsInput,
  PsModelSelect,
  PsProviderIcon,
  PsSegmented,
  PsSelect,
  PsSwitch,
  PsTooltip,
  renderModelProviderIcon,
  type PsSelectOption,
} from "../components/ui";
import { ComfyPreflightCard } from "../components/ComfyPreflightCard";

const ABOUT_EXTERNAL_LINKS = [
  { labelKey: "about_link_homepage", url: "https://www.henjihenji.com/" },
  {
    labelKey: "about_link_github",
    url: "https://github.com/henjicc/henji-ai-ps",
  },
  {
    labelKey: "about_link_bilibili",
    url: "https://space.bilibili.com/39337803",
  },
] as const;

function openExternalUrl(url: string): void {
  void rpc("app.openExternal", { url });
}

const LLM_PROVIDER_RECOMMEND_ORDER: readonly string[] = [
  "deepseek",
  "google-ai-studio",
  "apimart",
  "kie",
  "grsai",
  "bigmodel",
  "mimo",
  "siliconflow",
  "modelscope",
  "fal",
  "volcengine",
  "bailian",
  "minimax",
  "groq",
  "kimi",
  "custom",
];

function providerRecommendRank(providerId: string): number {
  const idx = LLM_PROVIDER_RECOMMEND_ORDER.indexOf(providerId);
  return idx >= 0 ? idx : LLM_PROVIDER_RECOMMEND_ORDER.length;
}

export type SettingsTab = "providers" | "defaults" | "general";
export type ProviderFilter = "all" | "image" | "llm" | "local";

interface FeedbackMessage {
  kind: "info" | "error";
  text: string;
}

interface UnifiedProviderEntry {
  id: string;
  name: string;
  group: "cloud" | "local" | "llm";
  hasImage: boolean;
  hasLlm: boolean;
  isLocal: boolean;
  isCustom: boolean;
  enabled: boolean;
  hasKey: boolean;
  apiKeyUrl: string;
  imageProvider?: SerializedProviderInfo;
  llmProvider?: SerializedManagedLlmProvider;
  imageModels: SerializedModelSummary[];
  llmModels: SerializedManagedLlmModel[];
}

function formatPreflightSummary(result: PreflightRpcResult): FeedbackMessage {
  if (result.ok) {
    return { kind: "info", text: t("comfy_preflight_ok") };
  }
  const parts: string[] = [];
  if (result.missingNodes.length > 0) {
    parts.push(
      t("comfy_preflight_missing_nodes", {
        nodes: result.missingNodes.join(", "),
      }),
    );
  }
  if (result.missingModels.length > 0) {
    parts.push(
      t("comfy_preflight_missing_models", {
        models: result.missingModels.map((m) => m.requested).join(", "),
      }),
    );
  }
  return { kind: "error", text: parts.join(" · ") };
}

function ProviderGlyph({ providerId }: { providerId: string }) {
  if (providerId === "custom") {
    return (
      <span className="ps-prop-icon">
        <Code2 size={14} />
      </span>
    );
  }
  return (
    <span className="ps-prop-icon">
      <PsProviderIcon providerId={providerId} size={15} />
    </span>
  );
}

function ComfyDetailView({
  snapshot,
  initialToken,
  initialRecords,
  onRecordsChange,
  onTokenSaved,
  onTestSuccess,
}: {
  snapshot: HostSnapshot;
  initialToken: string;
  initialRecords: SerializedComfyWorkflowRecord[];
  onRecordsChange: (records: SerializedComfyWorkflowRecord[]) => void;
  onTokenSaved: (token: string) => void;
  onTestSuccess?: () => void;
}) {
  const [baseUrl, setBaseUrl] = useState(snapshot.settings.comfyConfig.baseUrl);
  const [token, setToken] = useState(initialToken);
  const [records, setRecords] =
    useState<SerializedComfyWorkflowRecord[]>(initialRecords);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);
  const [preflightById, setPreflightById] = useState<
    Record<string, FeedbackMessage>
  >({});
  const [preflightResultById, setPreflightResultById] = useState<
    Record<string, PreflightRpcResult | undefined>
  >({});

  const savedTokenRef = useRef(initialToken);
  const tokenRef = useRef(initialToken);
  const tokenSeqRef = useRef(0);
  const tokenSaveTimerRef = useRef<number | null>(null);
  const initialEnabledRef = useRef(snapshot.settings.comfyConfig.enabled);
  const initialUrlRef = useRef(snapshot.settings.comfyConfig.baseUrl);
  tokenRef.current = token;

  useEffect(() => {
    setBaseUrl(snapshot.settings.comfyConfig.baseUrl);
  }, [snapshot.settings.comfyConfig.baseUrl]);

  useEffect(() => {
    setRecords(initialRecords);
  }, [initialRecords]);

  useEffect(() => {
    setToken(initialToken);
    savedTokenRef.current = initialToken;
  }, [initialToken]);

  useEffect(() => {
    if (!initialEnabledRef.current || !initialUrlRef.current.trim()) return;
    let active = true;
    void rpc<{ changed: boolean; records: SerializedComfyWorkflowRecord[] }>(
      "comfy.autoSync",
    )
      .then((res) => {
        if (!active || !res?.changed) return;
        setRecords(res.records);
        onRecordsChange(res.records);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleBaseUrlBlur = async () => {
    try {
      const saved = await rpc<{ baseUrl: string }>("comfy.saveConfig", {
        baseUrl,
      });
      if (saved?.baseUrl) setBaseUrl(saved.baseUrl);
      setFeedback(null);
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const persistTokenNow = useCallback(
    async (value: string) => {
      if (tokenSaveTimerRef.current !== null) {
        window.clearTimeout(tokenSaveTimerRef.current);
        tokenSaveTimerRef.current = null;
      }
      const trimmed = value.trim();
      if (trimmed === savedTokenRef.current) return;
      const seq = tokenSeqRef.current + 1;
      tokenSeqRef.current = seq;
      try {
        await rpc("comfy.saveToken", { token: value });
        if (tokenSeqRef.current === seq) {
          savedTokenRef.current = trimmed;
          onTokenSaved(trimmed);
        }
      } catch {
        if (tokenSeqRef.current === seq) {
          setToken(savedTokenRef.current);
          setFeedback({ kind: "error", text: t("error_save_failed") });
        }
      }
    },
    [onTokenSaved],
  );

  const handleTokenChange = (nextValue: string) => {
    setToken(nextValue);
    tokenRef.current = nextValue;
    setFeedback(null);
    if (tokenSaveTimerRef.current !== null) {
      window.clearTimeout(tokenSaveTimerRef.current);
    }
    tokenSaveTimerRef.current = window.setTimeout(() => {
      tokenSaveTimerRef.current = null;
      void persistTokenNow(nextValue);
    }, 350);
  };

  useEffect(() => {
    return () => {
      if (tokenSaveTimerRef.current !== null) {
        window.clearTimeout(tokenSaveTimerRef.current);
        tokenSaveTimerRef.current = null;
        if (tokenRef.current.trim() !== savedTokenRef.current) {
          void rpc("comfy.saveToken", { token: tokenRef.current }).catch(
            () => {},
          );
        }
      }
    };
  }, []);

  const handleTest = async () => {
    setFeedback(null);
    setBusyAction("test");
    try {
      const caps = await rpc<ComfyTestResult>("comfy.testConnection", {
        baseUrl,
        token,
      });
      const modeLabel = caps.bridgeAvailable
        ? t("comfy_status_connected_bridge")
        : t("comfy_status_connected_vanilla");
      const versionSuffix = caps.comfyuiVersion
        ? ` · v${caps.comfyuiVersion}`
        : "";
      setFeedback({ kind: "info", text: `${modeLabel}${versionSuffix}` });
      const refreshed = await rpc<{
        token: string;
        records: SerializedComfyWorkflowRecord[];
      }>("comfy.getState");
      setRecords(refreshed.records);
      onRecordsChange(refreshed.records);
      onTestSuccess?.();
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSync = async () => {
    setFeedback(null);
    setBusyAction("sync");
    try {
      const res = await rpc<ComfySyncResult>("comfy.syncWorkflows", {
        baseUrl,
        token,
      });
      setRecords(res.records);
      onRecordsChange(res.records);
      setFeedback({
        kind: "info",
        text: t("comfy_status_synced", { count: res.syncedCount }),
      });
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleImport = async () => {
    setFeedback(null);
    setBusyAction("import");
    try {
      const res = await rpc<ComfyImportResult>("comfy.importJson");
      setRecords(res.records);
      onRecordsChange(res.records);
      if (res.importedName) {
        setFeedback({
          kind: "info",
          text: t("comfy_status_imported", { name: res.importedName }),
        });
      }
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleFreeMemory = async () => {
    setFeedback(null);
    setBusyAction("free");
    try {
      await rpc("comfy.freeMemory", { baseUrl, token });
      setFeedback({
        kind: "info",
        text: t("comfy_status_vram_freed"),
      });
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleWorkflow = async (workflowId: string, next: boolean) => {
    setFeedback(null);
    try {
      const nextRecords = await rpc<SerializedComfyWorkflowRecord[]>(
        "comfy.toggleWorkflow",
        { workflowId, enabled: next },
      );
      setRecords(nextRecords);
      onRecordsChange(nextRecords);
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handlePreflight = async (workflowId: string) => {
    setBusyAction(`preflight:${workflowId}`);
    try {
      const result = await rpc<PreflightRpcResult>("comfy.preflight", {
        workflowId,
        baseUrl,
        token,
      });
      setPreflightById((prev) => ({
        ...prev,
        [workflowId]: formatPreflightSummary(result),
      }));
      setPreflightResultById((prev) => ({
        ...prev,
        [workflowId]: result.ok ? undefined : result,
      }));
    } catch (error) {
      setPreflightResultById((prev) => ({ ...prev, [workflowId]: undefined }));
      setPreflightById((prev) => ({
        ...prev,
        [workflowId]: {
          kind: "error",
          text: error instanceof Error ? error.message : String(error),
        },
      }));
    } finally {
      setBusyAction(null);
    }
  };

  const handleApplyOverrides = async (
    workflowId: string,
    overrides: Record<string, string>,
  ) => {
    setBusyAction(`preflight:${workflowId}`);
    try {
      await rpc("comfy.saveModelOverrides", { workflowId, overrides });
      const recheck = await rpc<PreflightRpcResult>("comfy.preflight", {
        workflowId,
        baseUrl,
        token,
      });
      setPreflightById((prev) => ({
        ...prev,
        [workflowId]: formatPreflightSummary(recheck),
      }));
      setPreflightResultById((prev) => ({
        ...prev,
        [workflowId]: recheck.ok ? undefined : recheck,
      }));
    } catch (error) {
      setPreflightById((prev) => ({
        ...prev,
        [workflowId]: {
          kind: "error",
          text: error instanceof Error ? error.message : String(error),
        },
      }));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDelete = async (workflowId: string) => {
    setFeedback(null);
    try {
      const nextRecords = await rpc<SerializedComfyWorkflowRecord[]>(
        "comfy.deleteWorkflow",
        { workflowId },
      );
      setRecords(nextRecords);
      onRecordsChange(nextRecords);
      setPreflightById((prev) => {
        const next = { ...prev };
        delete next[workflowId];
        return next;
      });
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const isBusy = busyAction !== null;
  const enabledCount = records.filter((r) => r.enabled).length;

  return (
    <div className="ps-scroll">
      <div className="ps-inspector-block">
        <div className="ps-field" data-tour-target="comfy-server-url">
          <span className="ps-label">{t("comfy_server_url")}</span>
          <PsInput
            value={baseUrl}
            placeholder="http://127.0.0.1:8188"
            onChange={setBaseUrl}
            onBlur={() => void handleBaseUrlBlur()}
          />
        </div>

        <div className="ps-field">
          <span className="ps-label">{t("comfy_token")}</span>
          <PsInput
            value={token}
            password
            showToggle
            placeholder={t("comfy_placeholder_token")}
            onChange={handleTokenChange}
            onBlur={() => void persistTokenNow(tokenRef.current)}
          />
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
          <PsButton
            variant="secondary"
            size="sm"
            disabled={isBusy}
            tourTarget="comfy-test-btn"
            onClick={() => void handleTest()}
          >
            {t("comfy_btn_test")}
          </PsButton>
          <PsButton
            variant="secondary"
            size="sm"
            disabled={isBusy}
            tourTarget="comfy-sync-btn"
            onClick={() => void handleSync()}
          >
            {t("comfy_btn_sync")}
          </PsButton>
          <PsButton
            variant="secondary"
            size="sm"
            disabled={isBusy}
            onClick={() => void handleImport()}
          >
            {t("comfy_btn_import")}
          </PsButton>
          <PsButton
            variant="secondary"
            size="sm"
            disabled={isBusy}
            onClick={() => void handleFreeMemory()}
          >
            {t("comfy_btn_free_vram")}
          </PsButton>
        </div>

        <div className="ps-field">
          <PsCheckbox
            checked={snapshot.settings.showComfyTelemetry}
            onChange={(enabled) =>
              void rpc("settings.setShowComfyTelemetry", { enabled })
            }
          >
            {t("checkbox_show_comfy_telemetry")}
          </PsCheckbox>
        </div>

        {feedback && (
          <div className={`ps-feedback ${feedback.kind}`} role="status">
            {feedback.text}
          </div>
        )}
      </div>

      <div className="ps-inspector-hd">
        <span>{t("comfy_workflows_title")}</span>
        <span className="ps-accordion-count">
          {enabledCount}/{records.length}
        </span>
      </div>

      {records.length === 0 ? (
        <div className="ps-prop-empty">{t("comfy_workflows_empty")}</div>
      ) : (
        records.map((record) => {
          const preflight = preflightById[record.id];
          return (
            <div key={record.id} className="ps-prop-wf-row">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                }}
              >
                <div
                  style={{
                    minWidth: 0,
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                    flexWrap: "wrap",
                  }}
                >
                  <div className="ps-prop-model-name">{record.name}</div>
                  <span
                    className="ps-chip"
                    style={{
                      fontSize: "10px",
                      padding: "1px 6px",
                      lineHeight: "15px",
                      opacity: 0.85,
                    }}
                  >
                    {(record.supportedModes?.length
                      ? record.supportedModes
                      : [record.category]
                    )
                      .map((mode) => t(`comfy_cat_${mode}`))
                      .join(" · ")}
                  </span>
                </div>
                <PsSwitch
                  checked={record.enabled}
                  onChange={(next) => void handleToggleWorkflow(record.id, next)}
                />
              </div>
              <div style={{ display: "flex", gap: "6px" }}>
                <PsButton
                  variant="secondary"
                  size="sm"
                  disabled={isBusy}
                  onClick={() => void handlePreflight(record.id)}
                >
                  {t("comfy_btn_preflight")}
                </PsButton>
                <PsButton
                  variant="quiet"
                  className="ps-task-icon-btn"
                  tooltip={t("btn_delete")}
                  disabled={isBusy}
                  onClick={() => void handleDelete(record.id)}
                >
                  <Trash2 size={12} />
                </PsButton>
              </div>
              {preflightResultById[record.id] ? (
                <ComfyPreflightCard
                  result={preflightResultById[record.id]!}
                  submitLabel={t("comfy_preflight_apply_save")}
                  busy={isBusy}
                  onApply={(overrides) =>
                    handleApplyOverrides(record.id, overrides)
                  }
                  onDismiss={() =>
                    setPreflightResultById((prev) => ({
                      ...prev,
                      [record.id]: undefined,
                    }))
                  }
                />
              ) : (
                preflight && (
                  <div className={`ps-feedback ${preflight.kind}`}>
                    {preflight.text}
                  </div>
                )
              )}
            </div>
          );
        })
      )}
    </div>
  );
}

export function SettingsPanelView({
  snapshot,
  initialTab = "providers",
  initialProviderFilter = "all",
  initialSelectedProviderId = null,
  navigationNonce = 0,
  onClose,
  onOpenOnboarding,
  onSelectedProviderChange,
  onComfyTestSuccess,
  onSettingsTabUserSwitch,
}: {
  snapshot: HostSnapshot;
  initialTab?: SettingsTab;
  initialProviderFilter?: ProviderFilter;
  initialSelectedProviderId?: string | null;
  navigationNonce?: number;
  onClose: () => void;
  onOpenOnboarding?: () => void;
  onSelectedProviderChange?: (providerId: string | null) => void;
  onComfyTestSuccess?: () => void;
  onSettingsTabUserSwitch?: (tab: SettingsTab) => void;
}) {
  const [settingsTab, setSettingsTab] = useState<SettingsTab>(initialTab);
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>(
    initialProviderFilter,
  );
  const [providerSearch, setProviderSearch] = useState("");
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(
    initialSelectedProviderId,
  );
  const [detailSubTab, setDetailSubTab] = useState<"image" | "llm">("image");
  const [detailModelSearch, setDetailModelSearch] = useState("");
  const [expandedOtherModelsProviderId, setExpandedOtherModelsProviderId] =
    useState<string | null>(null);
  const [searchCollapsedOtherModels, setSearchCollapsedOtherModels] =
    useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<
    Record<string, boolean>
  >({});

  const [unified, setUnified] = useState<UnifiedSettingsStateResult | null>(
    null,
  );
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [baseUrls, setBaseUrls] = useState<Record<string, string>>({});
  const [discoveredByProvider, setDiscoveredByProvider] = useState<
    Record<string, Array<{ id: string; label: string }>>
  >({});
  const [customModelDraft, setCustomModelDraft] = useState("");
  const [fetchingModels, setFetchingModels] = useState(false);
  const [detailFeedback, setDetailFeedback] = useState<FeedbackMessage | null>(
    null,
  );
  const [newRatio, setNewRatio] = useState("");
  const [focusApiKeyNonce, setFocusApiKeyNonce] = useState(0);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [copyingDiagnostics, setCopyingDiagnostics] = useState(false);
  const [updateFeedback, setUpdateFeedback] = useState<FeedbackMessage | null>(
    null,
  );

  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const savedKeysRef = useRef<Record<string, string>>({});
  const keysRef = useRef<Record<string, string>>({});
  const keySeqRef = useRef<Record<string, number>>({});
  const keySaveTimersRef = useRef<Record<string, number>>({});
  const isFirstNavRef = useRef(true);
  keysRef.current = keys;

  useEffect(() => {
    setExpandedOtherModelsProviderId(null);
    setSearchCollapsedOtherModels(false);
  }, [selectedProviderId]);

  useEffect(() => {
    setSearchCollapsedOtherModels(false);
  }, [detailModelSearch]);

  useEffect(() => {
    if (!selectedProviderId || focusApiKeyNonce === 0) return;
    const raf = window.requestAnimationFrame(() => {
      apiKeyInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [selectedProviderId, focusApiKeyNonce]);

  useEffect(() => {
    if (isFirstNavRef.current) {
      isFirstNavRef.current = false;
      return;
    }
    setSettingsTab(initialTab);
    setProviderFilter(initialProviderFilter);
    setSelectedProviderId(initialSelectedProviderId);
    if (initialTab === "providers" && !initialSelectedProviderId) {
      setCollapsedGroups((prev) =>
        prev.cloud ? { ...prev, cloud: false } : prev,
      );
    }
  }, [
    initialTab,
    initialProviderFilter,
    initialSelectedProviderId,
    navigationNonce,
  ]);

  const loadUnifiedState = useCallback(
    async (options?: {
      isActive?: () => boolean;
      syncKeys?: boolean;
      syncBaseUrls?: boolean;
    }) => {
      try {
        const loaded = await rpc<UnifiedSettingsStateResult>(
          "settings.getUnifiedState",
        );
        if (options?.isActive && !options.isActive()) return;
        setUnified(loaded);
        if (options?.syncKeys !== false) {
          savedKeysRef.current = { ...loaded.providerKeys };
          setKeys(loaded.providerKeys);
        }
        if (options?.syncBaseUrls !== false) {
          const urls: Record<string, string> = {};
          for (const p of loaded.llmProviders) {
            urls[p.id] = p.baseUrl;
          }
          setBaseUrls(urls);
        }
      } catch {
        // Ignore transient disconnect errors during reload.
      }
    },
    [],
  );

  useEffect(() => {
    let active = true;
    void loadUnifiedState({ isActive: () => active });
    return () => {
      active = false;
    };
  }, [loadUnifiedState]);

  const allImageModels = unified?.allImageModels ?? snapshot.allModels;

  const providerEntries = useMemo<UnifiedProviderEntry[]>(() => {
    const imageModelsByProvider = new Map<string, SerializedModelSummary[]>();
    for (const model of allImageModels) {
      const pid = model.providerId.toLowerCase();
      if (pid === "comfyui") continue;
      const list = imageModelsByProvider.get(pid) ?? [];
      list.push(model);
      imageModelsByProvider.set(pid, list);
    }

    const llmById = new Map<string, SerializedManagedLlmProvider>(
      (unified?.llmProviders ?? []).map((p) => [p.id, p]),
    );

    const entries: UnifiedProviderEntry[] = [];
    const seen = new Set<string>();
    const hasLoadedKeys = unified !== null;

    // 1. Cloud image & dual providers (one shared key + toggle per provider)
    for (const imgProv of snapshot.providers) {
      const pid = imgProv.id.toLowerCase();
      seen.add(pid);
      const llmProv = llmById.get(pid);
      const keyStr = (keys[pid] ?? "").trim();
      const hasKey = hasLoadedKeys ? Boolean(keyStr) : Boolean(imgProv.hasKey);
      entries.push({
        id: pid,
        name: t(imgProv.labelKey),
        group: "cloud",
        hasImage: true,
        hasLlm: Boolean(llmProv),
        isLocal: false,
        isCustom: false,
        enabled: hasKey && imgProv.enabled,
        hasKey,
        apiKeyUrl: imgProv.apiKeyUrl,
        imageProvider: imgProv,
        llmProvider: llmProv,
        imageModels: imageModelsByProvider.get(pid) ?? [],
        llmModels: llmProv?.models ?? [],
      });
    }

    // 2. Local ComfyUI engine
    entries.push({
      id: "comfyui",
      name: "ComfyUI",
      group: "local",
      hasImage: true,
      hasLlm: false,
      isLocal: true,
      isCustom: false,
      enabled: snapshot.settings.comfyConfig.enabled,
      hasKey: false,
      apiKeyUrl: "",
      imageModels: [],
      llmModels: [],
    });

    // 3. Dedicated LLM providers for prompt polish
    for (const llmProv of unified?.llmProviders ?? []) {
      if (seen.has(llmProv.id)) continue;
      const keyStr = (keys[llmProv.id] ?? "").trim();
      const hasKey = hasLoadedKeys ? Boolean(keyStr) : Boolean(llmProv.hasKey);
      entries.push({
        id: llmProv.id,
        name: llmProv.displayName,
        group: "llm",
        hasImage: false,
        hasLlm: true,
        isLocal: false,
        isCustom: llmProv.id === "custom",
        enabled: hasKey && llmProv.enabled,
        hasKey,
        apiKeyUrl: llmProv.apiKeyUrl,
        llmProvider: llmProv,
        imageModels: [],
        llmModels: llmProv.models,
      });
    }

    return entries;
  }, [
    allImageModels,
    keys,
    snapshot.providers,
    snapshot.settings.comfyConfig.enabled,
    unified,
  ]);

  const filteredProviders = useMemo(() => {
    const q = providerSearch.trim().toLowerCase();
    return providerEntries.filter((entry) => {
      if (providerFilter === "image" && !entry.hasImage) return false;
      if (providerFilter === "llm" && !entry.hasLlm) return false;
      if (providerFilter === "local" && !entry.isLocal) return false;
      if (!q) return true;
      if (
        entry.name.toLowerCase().includes(q) ||
        entry.id.toLowerCase().includes(q)
      ) {
        return true;
      }
      if (
        entry.imageModels.some(
          (m) =>
            m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
        )
      ) {
        return true;
      }
      if (
        entry.llmModels.some(
          (m) =>
            m.label.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
        )
      ) {
        return true;
      }
      if (
        entry.isLocal &&
        (unified?.comfyRecords ?? []).some((r) =>
          r.name.toLowerCase().includes(q),
        )
      ) {
        return true;
      }
      return false;
    });
  }, [providerEntries, providerFilter, providerSearch, unified?.comfyRecords]);

  const selectedProvider = useMemo(
    () =>
      selectedProviderId
        ? (providerEntries.find((e) => e.id === selectedProviderId) ?? null)
        : null,
    [providerEntries, selectedProviderId],
  );

  const openProviderDetail = (
    entry: UnifiedProviderEntry,
    options?: { focusApiKey?: boolean },
  ) => {
    setSelectedProviderId(entry.id);
    onSelectedProviderChange?.(entry.id);
    setDetailModelSearch("");
    setDetailFeedback(null);
    setCustomModelDraft("");
    if (entry.hasImage && entry.hasLlm) {
      setDetailSubTab(providerFilter === "llm" ? "llm" : "image");
    } else if (entry.hasLlm) {
      setDetailSubTab("llm");
    } else {
      setDetailSubTab("image");
    }
    if (options?.focusApiKey) {
      setFocusApiKeyNonce((n) => n + 1);
    }
  };

  const handleToggleProviderEnabled = async (
    entry: UnifiedProviderEntry,
    next: boolean,
  ) => {
    setDetailFeedback(null);
    // Cloud providers without an API key stay off; toggling them on jumps into
    // their credential view and focuses the API key input so the user can fill it.
    if (!entry.isLocal && !entry.hasKey) {
      if (next) {
        if (selectedProviderId === entry.id) {
          setFocusApiKeyNonce((n) => n + 1);
        } else {
          openProviderDetail(entry, { focusApiKey: true });
        }
      }
      return;
    }
    try {
      if (entry.isLocal) {
        await rpc("comfy.saveConfig", { enabled: next, byUser: true });
      } else if (entry.imageProvider) {
        await rpc("models.setProviderEnabled", {
          providerId: entry.id,
          enabled: next,
        });
      } else if (entry.llmProvider) {
        await rpc("settings.setLlmProviderEnabled", {
          providerId: entry.id,
          enabled: next,
        });
      }
      await loadUnifiedState({ syncKeys: false, syncBaseUrls: false });
    } catch (error) {
      setDetailFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const persistProviderKeyNow = useCallback(
    async (providerId: string, nextValue: string) => {
      const existingTimer = keySaveTimersRef.current[providerId];
      if (existingTimer !== undefined) {
        window.clearTimeout(existingTimer);
        delete keySaveTimersRef.current[providerId];
      }
      const trimmed = nextValue.trim();
      if (trimmed === (savedKeysRef.current[providerId] ?? "")) return;
      const seq = (keySeqRef.current[providerId] ?? 0) + 1;
      keySeqRef.current[providerId] = seq;
      try {
        await rpc("settings.saveProviderApiKey", {
          providerId,
          value: nextValue,
        });
        if (keySeqRef.current[providerId] === seq) {
          savedKeysRef.current[providerId] = trimmed;
          await loadUnifiedState({ syncKeys: false, syncBaseUrls: false });
        }
      } catch {
        if (keySeqRef.current[providerId] === seq) {
          setKeys((prev) => ({
            ...prev,
            [providerId]: savedKeysRef.current[providerId] ?? "",
          }));
          setDetailFeedback({ kind: "error", text: t("error_save_failed") });
        }
      }
    },
    [loadUnifiedState],
  );

  const handleProviderKeyChange = (providerId: string, nextValue: string) => {
    setDetailFeedback(null);
    setKeys((prev) => ({ ...prev, [providerId]: nextValue }));
    keysRef.current = { ...keysRef.current, [providerId]: nextValue };
    const existingTimer = keySaveTimersRef.current[providerId];
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
    }
    keySaveTimersRef.current[providerId] = window.setTimeout(() => {
      delete keySaveTimersRef.current[providerId];
      void persistProviderKeyNow(providerId, nextValue);
    }, 350);
  };

  useEffect(() => {
    const timers = keySaveTimersRef.current;
    return () => {
      for (const [providerId, timer] of Object.entries(timers)) {
        window.clearTimeout(timer);
        delete timers[providerId];
        const latest = keysRef.current[providerId] ?? "";
        if (latest.trim() !== (savedKeysRef.current[providerId] ?? "")) {
          void rpc("settings.saveProviderApiKey", {
            providerId,
            value: latest,
          }).catch(() => {});
        }
      }
    };
  }, []);

  const handleBaseUrlBlur = async (providerId: ConcreteLlmProviderId) => {
    setDetailFeedback(null);
    try {
      const saved = await rpc<{ baseUrl: string }>(
        "settings.saveLlmProviderBaseUrl",
        {
          providerId,
          baseUrl: baseUrls[providerId] ?? "",
        },
      );
      setBaseUrls((prev) => ({ ...prev, [providerId]: saved.baseUrl }));
      await loadUnifiedState({ syncKeys: false, syncBaseUrls: false });
    } catch (error) {
      setDetailFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleToggleImageModel = async (modelId: string) => {
    setDetailFeedback(null);
    try {
      await rpc("models.toggleVisibility", { modelId });
      await loadUnifiedState({ syncKeys: false, syncBaseUrls: false });
    } catch (error) {
      setDetailFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleBatchImageModels = async (
    providerId: string,
    visible: boolean,
    modelIds: string[],
  ) => {
    if (modelIds.length === 0) return;
    setDetailFeedback(null);
    try {
      await rpc("models.setProviderModelsVisibility", {
        providerId,
        visible,
        modelIds,
      });
      await loadUnifiedState({ syncKeys: false, syncBaseUrls: false });
    } catch (error) {
      setDetailFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleToggleLlmModel = async (
    providerId: ConcreteLlmProviderId,
    model: { id: string; label: string; isDiscoveredOnly?: boolean },
    nextEnabled: boolean,
  ) => {
    setDetailFeedback(null);
    try {
      if (model.isDiscoveredOnly && nextEnabled) {
        await rpc("settings.addLlmModels", {
          providerId,
          models: [{ id: model.id, label: model.label, supportsVision: true }],
        });
      }
      await rpc("settings.setLlmModelEnabled", {
        providerId,
        modelId: model.id,
        enabled: nextEnabled,
      });
      await loadUnifiedState({ syncKeys: false, syncBaseUrls: false });
    } catch (error) {
      setDetailFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleAddCustomModel = async (providerId: ConcreteLlmProviderId) => {
    const id = customModelDraft.trim();
    if (!id) return;
    setDetailFeedback(null);
    try {
      await rpc("settings.addLlmModels", {
        providerId,
        models: [{ id, label: id, supportsVision: true }],
      });
      setCustomModelDraft("");
      await loadUnifiedState({ syncKeys: false, syncBaseUrls: false });
    } catch (error) {
      setDetailFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleRemoveCustomModel = async (
    providerId: ConcreteLlmProviderId,
    modelId: string,
  ) => {
    setDetailFeedback(null);
    try {
      await rpc("settings.removeLlmModel", { providerId, modelId });
      await loadUnifiedState({ syncKeys: false, syncBaseUrls: false });
    } catch (error) {
      setDetailFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleFetchLlmModels = async (llmProvider: SerializedManagedLlmProvider) => {
    if (fetchingModels) return;
    setDetailFeedback(null);
    setFetchingModels(true);
    try {
      const currentBaseUrl = baseUrls[llmProvider.id] ?? llmProvider.baseUrl;
      if (llmProvider.requiresBaseUrl || llmProvider.optionalBaseUrl) {
        await rpc("settings.saveLlmProviderBaseUrl", {
          providerId: llmProvider.id,
          baseUrl: currentBaseUrl,
        });
      }
      const res = await rpc<DiscoverLlmModelsRpcResult>(
        "promptOpt.discoverModels",
        {
          providerId: llmProvider.id,
          baseUrl:
            llmProvider.requiresBaseUrl || llmProvider.optionalBaseUrl
              ? currentBaseUrl
              : undefined,
          apiKey: keys[llmProvider.id] ?? "",
        },
        30_000,
      );
      setDiscoveredByProvider((prev) => ({
        ...prev,
        [llmProvider.id]: res.models,
      }));
      setDetailFeedback({
        kind: "info",
        text: t("prompt_opt_models_fetched", { count: res.models.length }),
      });
    } catch (error) {
      setDetailFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setFetchingModels(false);
    }
  };

  const { settings } = snapshot;

  const readyLlmOptions = useMemo(() => {
    const options: PsSelectOption[] = [
      { value: "none", label: t("prompt_opt_provider_none") },
      { value: "auto", label: t("prompt_opt_provider_auto") },
    ];
    const readyProviders = (unified?.llmProviders ?? [])
      .filter(
        (p) =>
          p.enabled && p.hasKey && (!p.requiresBaseUrl || p.baseUrl.trim()),
      )
      .sort((a, b) => providerRecommendRank(a.id) - providerRecommendRank(b.id));
    const modelTier = (m: { recommended?: boolean; supportsVision: boolean }) =>
      m.supportsVision ? (m.recommended ? 0 : 1) : 2;
    for (const p of readyProviders) {
      const models = p.models
        .filter((m) => m.enabled)
        .sort((a, b) => modelTier(a) - modelTier(b));
      for (const m of models) {
        options.push({
          value: `${p.id}::${m.id}`,
          label: m.label,
          triggerLabel: `${p.displayName} - ${m.label}`,
          group: p.displayName,
          groupKey: p.id,
          supportsVision: m.supportsVision,
        });
      }
    }
    const cfg = unified?.promptOptConfig ?? settings.promptOptimization.config;
    if (cfg.providerId !== "none" && cfg.providerId !== "auto" && cfg.modelId) {
      const currentVal = `${cfg.providerId}::${cfg.modelId}`;
      if (!options.some((opt) => opt.value === currentVal)) {
        const providerName =
          unified?.llmProviders.find((p) => p.id === cfg.providerId)
            ?.displayName ?? cfg.providerId;
        options.push({
          value: currentVal,
          label: cfg.modelId,
          triggerLabel: `${providerName} - ${cfg.modelId}`,
          group: providerName,
          groupKey: cfg.providerId,
        });
      }
    }
    return options;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    unified?.llmProviders,
    unified?.promptOptConfig,
    settings.promptOptimization.config,
    settings.language,
  ]);

  const activePolishSelection = useMemo(() => {
    const cfg = unified?.promptOptConfig ?? settings.promptOptimization.config;
    if (cfg.providerId === "none") return "none";
    if (cfg.providerId === "auto") return "auto";
    if (!cfg.modelId) return "none";
    return `${cfg.providerId}::${cfg.modelId}`;
  }, [unified?.promptOptConfig, settings.promptOptimization.config]);

  const handlePolishModelSelect = async (value: string) => {
    try {
      if (value === "none") {
        await rpc("promptOpt.saveConfig", { providerId: "none", modelId: "" });
        await loadUnifiedState({ syncKeys: false, syncBaseUrls: false });
        return;
      }
      if (value === "auto") {
        await rpc("promptOpt.saveConfig", { providerId: "auto", modelId: "" });
        await loadUnifiedState({ syncKeys: false, syncBaseUrls: false });
        return;
      }
      const sep = value.indexOf("::");
      if (sep <= 0) return;
      const providerId = value.slice(0, sep) as ConcreteLlmProviderId;
      const modelId = value.slice(sep + 2);
      const providerBaseUrl = baseUrls[providerId] ?? "";
      await rpc("promptOpt.saveConfig", {
        providerId,
        modelId,
        baseUrl: providerBaseUrl,
      });
      await loadUnifiedState({ syncKeys: false, syncBaseUrls: false });
    } catch {
      // Snapshot/state stays unchanged on failure.
    }
  };

  const handleApplyRecommendedPolish = async () => {
    const rec =
      unified?.promptOptRecommended ??
      settings.promptOptimization.recommendedCandidate;
    if (!rec) return;
    try {
      await rpc("promptOpt.saveConfig", {
        providerId: rec.providerId,
        modelId: rec.modelId,
        baseUrl: rec.baseUrl,
        includeVisualContext: true,
      });
      await loadUnifiedState({ syncKeys: false, syncBaseUrls: false });
    } catch {
      // Ignore transient save errors.
    }
  };

  const addRatio = () => {
    const val = newRatio.trim();
    if (!val || settings.ratioPresets.includes(val)) return;
    void rpc("settings.saveRatioPresets", {
      presets: [...settings.ratioPresets, val],
    }).catch(() => {});
    setNewRatio("");
  };

  const deleteRatio = (r: string) => {
    void rpc("settings.saveRatioPresets", {
      presets: settings.ratioPresets.filter((p) => p !== r),
    }).catch(() => {});
  };

  const renderProviderGroup = (
    groupKey: "cloud" | "local" | "llm",
    title: string,
    items: UnifiedProviderEntry[],
  ) => {
    if (items.length === 0) return null;
    const isCollapsed = Boolean(collapsedGroups[groupKey]);
    return (
      <div key={groupKey}>
        <button
          type="button"
          className="ps-accordion-hd"
          aria-expanded={!isCollapsed}
          onClick={() =>
            setCollapsedGroups((prev) => ({
              ...prev,
              [groupKey]: !prev[groupKey],
            }))
          }
        >
          <span className="ps-accordion-hd-left">
            <span
              className={`ps-accordion-chevron${isCollapsed ? " collapsed" : ""}`}
            >
              <ChevronDown size={12} />
            </span>
            <span>{title}</span>
          </span>
          <span className="ps-accordion-count">{items.length}</span>
        </button>
        {!isCollapsed &&
          items.map((entry, idx) => (
            <div
              key={entry.id}
              className={`ps-prop-row${entry.enabled ? "" : " disabled"}`}
              data-tour-target={
                groupKey === "cloud" && idx === 0
                  ? "cloud-first-provider"
                  : undefined
              }
              role="button"
              tabIndex={0}
              onClick={() => openProviderDetail(entry)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  openProviderDetail(entry);
                }
              }}
            >
              <ProviderGlyph providerId={entry.id} />
              <div className="ps-prop-main">
                <span className="ps-prop-name">{entry.name}</span>
              </div>
              <div onClick={(e) => e.stopPropagation()}>
                <PsSwitch
                  checked={entry.enabled}
                  onChange={(next) =>
                    void handleToggleProviderEnabled(entry, next)
                  }
                />
              </div>
              <span className="ps-prop-chevron">
                <ChevronRight size={13} />
              </span>
            </div>
          ))}
      </div>
    );
  };

  // =========================================================================
  // Drill-down Provider Detail View
  // =========================================================================
  if (settingsTab === "providers" && selectedProvider) {
    const isDual = selectedProvider.hasImage && selectedProvider.hasLlm;
    const activeMode: "image" | "llm" = isDual
      ? detailSubTab
      : selectedProvider.hasImage
        ? "image"
        : "llm";
    const llmProv = selectedProvider.llmProvider;
    const modelQuery = detailModelSearch.trim().toLowerCase();

    const filteredImageModels = selectedProvider.imageModels.filter(
      (m) =>
        !modelQuery ||
        m.name.toLowerCase().includes(modelQuery) ||
        m.id.toLowerCase().includes(modelQuery),
    );
    const hasPrimaryInProvider = selectedProvider.imageModels.some(
      (m) => !m.defaultHidden,
    );
    const primaryImageModels = hasPrimaryInProvider
      ? filteredImageModels.filter((m) => !m.defaultHidden)
      : filteredImageModels;
    const otherImageModels = hasPrimaryInProvider
      ? filteredImageModels.filter((m) => Boolean(m.defaultHidden))
      : [];
    const hasModelSearch = modelQuery.length > 0;
    const isOtherModelsOpen = hasModelSearch
      ? !searchCollapsedOtherModels
      : expandedOtherModelsProviderId === selectedProvider.id;
    const enabledOtherImageCount = otherImageModels.filter(
      (m) => !m.hidden,
    ).length;
    const visibleImageModels =
      otherImageModels.length > 0 && isOtherModelsOpen
        ? [...primaryImageModels, ...otherImageModels]
        : primaryImageModels;
    const enabledImageCount = selectedProvider.imageModels.filter(
      (m) => !m.hidden,
    ).length;
    const allVisibleImagesEnabled =
      visibleImageModels.length > 0 &&
      visibleImageModels.every((m) => !m.hidden);
    const renderImageModelRow = (model: SerializedModelSummary) => (
      <div className="ps-prop-model-row" key={model.id}>
        <div className="ps-prop-model-main">
          <span className="ps-prop-model-name">{model.name}</span>
        </div>
        <PsSwitch
          checked={!model.hidden}
          onChange={() => void handleToggleImageModel(model.id)}
        />
      </div>
    );

    const mergedLlmModels: Array<{
      id: string;
      label: string;
      supportsVision: boolean;
      enabled: boolean;
      removable: boolean;
      isDiscoveredOnly?: boolean;
    }> = [];
    if (llmProv) {
      const seen = new Set<string>();
      for (const m of llmProv.models) {
        seen.add(m.id.toLowerCase());
        mergedLlmModels.push(m);
      }
      for (const d of discoveredByProvider[llmProv.id] ?? []) {
        if (seen.has(d.id.toLowerCase())) continue;
        seen.add(d.id.toLowerCase());
        mergedLlmModels.push({
          id: d.id,
          label: d.label,
          supportsVision: true,
          enabled: false,
          removable: false,
          isDiscoveredOnly: true,
        });
      }
    }

    const filteredLlmModels = mergedLlmModels.filter(
      (m) =>
        !modelQuery ||
        m.label.toLowerCase().includes(modelQuery) ||
        m.id.toLowerCase().includes(modelQuery),
    );
    const enabledLlmCount = (llmProv?.models ?? []).filter(
      (m) => m.enabled,
    ).length;

    return (
      <div className="ps-shell">
        <div className="ps-detail-bar">
          <button
            type="button"
            className="ps-detail-back"
            aria-label={t("settings_back")}
            onClick={() => {
              setSelectedProviderId(null);
              onSelectedProviderChange?.(null);
              setDetailFeedback(null);
            }}
          >
            <ChevronLeft size={16} />
          </button>
          <div className="ps-detail-title">
            <ProviderGlyph providerId={selectedProvider.id} />
            <span className="ps-detail-title-text">
              {selectedProvider.name}
            </span>
          </div>
          <PsSwitch
            checked={selectedProvider.enabled}
            onChange={(next) =>
              void handleToggleProviderEnabled(selectedProvider, next)
            }
          />
        </div>

        {selectedProvider.isLocal ? (
          <ComfyDetailView
            snapshot={snapshot}
            initialToken={unified?.comfyToken ?? ""}
            initialRecords={unified?.comfyRecords ?? []}
            onRecordsChange={(records) =>
              setUnified((prev) =>
                prev ? { ...prev, comfyRecords: records } : prev,
              )
            }
            onTokenSaved={(token) =>
              setUnified((prev) =>
                prev ? { ...prev, comfyToken: token } : prev,
              )
            }
            onTestSuccess={onComfyTestSuccess}
          />
        ) : (
          <div className="ps-scroll">
            {/* Unified Credential & Endpoint Inspector Block */}
            <div className="ps-inspector-block">
              <div className="ps-field" data-tour-target="provider-api-key">
                <div className="ps-field-header">
                  <span className="ps-label ps-label-strong">
                    {t("prompt_opt_label_api_key")}
                    {selectedProvider.apiKeyUrl && (
                      <button
                        type="button"
                        className="ps-link-icon"
                        aria-label={selectedProvider.name}
                        onClick={() =>
                          void rpc("app.openExternal", {
                            url: selectedProvider.apiKeyUrl,
                          })
                        }
                      >
                        <ExternalLink size={11} />
                      </button>
                    )}
                  </span>
                </div>
                <PsInput
                  inputRef={apiKeyInputRef}
                  value={keys[selectedProvider.id] ?? ""}
                  password
                  showToggle
                  placeholder={t("placeholder_api_key")}
                  onChange={(value) =>
                    handleProviderKeyChange(selectedProvider.id, value)
                  }
                  onBlur={() =>
                    void persistProviderKeyNow(
                      selectedProvider.id,
                      keysRef.current[selectedProvider.id] ?? "",
                    )
                  }
                />
              </div>

              {activeMode === "llm" &&
                llmProv &&
                (llmProv.requiresBaseUrl || llmProv.optionalBaseUrl) && (
                  <div className="ps-field">
                    <span className="ps-label">
                      {t("prompt_opt_label_base_url")}
                    </span>
                    <PsInput
                      value={baseUrls[llmProv.id] ?? llmProv.baseUrl}
                      placeholder={llmProv.baseUrlPlaceholder}
                      onChange={(value) =>
                        setBaseUrls((prev) => ({
                          ...prev,
                          [llmProv.id]: value,
                        }))
                      }
                      onBlur={() => void handleBaseUrlBlur(llmProv.id)}
                    />
                  </div>
                )}

              {detailFeedback && (
                <div
                  className={`ps-feedback ${detailFeedback.kind}`}
                  role="status"
                >
                  {detailFeedback.text}
                </div>
              )}
            </div>

            {/* Capability Sub-Tabs (Dual Providers) or Section Header */}
            {isDual ? (
              <div className="ps-subtab-strip tinted">
                <button
                  type="button"
                  className={`ps-subtab${activeMode === "image" ? " active" : ""}`}
                  onClick={() => {
                    setDetailSubTab("image");
                    setDetailModelSearch("");
                  }}
                >
                  {t("settings_subtab_image_models", {
                    enabled: enabledImageCount,
                    total: selectedProvider.imageModels.length,
                  })}
                </button>
                <button
                  type="button"
                  className={`ps-subtab${activeMode === "llm" ? " active" : ""}`}
                  onClick={() => {
                    setDetailSubTab("llm");
                    setDetailModelSearch("");
                  }}
                >
                  {t("settings_subtab_llm_models", {
                    enabled: enabledLlmCount,
                    total: llmProv?.models.length ?? 0,
                  })}
                </button>
              </div>
            ) : (
              <div className="ps-inspector-hd">
                <span>
                  {activeMode === "image"
                    ? t("settings_section_image_models")
                    : t("settings_section_llm_models")}
                </span>
                <span className="ps-accordion-count">
                  {activeMode === "image"
                    ? `${enabledImageCount}/${selectedProvider.imageModels.length}`
                    : `${enabledLlmCount}/${llmProv?.models.length ?? 0}`}
                </span>
              </div>
            )}

            {/* Model Filter + Batch / Fetch Bar */}
            <div className="ps-settings-search-strip">
              <div className="ps-search-box">
                <Search size={12} />
                <input
                  value={detailModelSearch}
                  placeholder={t("settings_search_models")}
                  onChange={(e) => setDetailModelSearch(e.target.value)}
                />
              </div>
              {activeMode === "image" ? (
                <PsButton
                  variant="secondary"
                  size="sm"
                  disabled={visibleImageModels.length === 0}
                  onClick={() =>
                    void handleBatchImageModels(
                      selectedProvider.id,
                      !allVisibleImagesEnabled,
                      visibleImageModels.map((m) => m.id),
                    )
                  }
                >
                  {allVisibleImagesEnabled
                    ? t("settings_btn_disable_all")
                    : t("settings_btn_enable_all")}
                </PsButton>
              ) : (
                llmProv &&
                (llmProv.supportsModelDiscovery ||
                  Boolean(
                    (baseUrls[llmProv.id] ?? llmProv.baseUrl).trim(),
                  )) && (
                  <PsButton
                    variant="secondary"
                    size="sm"
                    disabled={fetchingModels}
                    onClick={() => void handleFetchLlmModels(llmProv)}
                  >
                    <RefreshCw size={11} />
                    {t("prompt_opt_btn_fetch_models")}
                  </PsButton>
                )
              )}
            </div>

            {/* Manual Add Model Input for Custom OpenAI-Compatible Provider */}
            {activeMode === "llm" && llmProv?.id === "custom" && (
              <div
                style={{
                  display: "flex",
                  gap: "6px",
                  padding: "4px 10px 8px",
                  borderBottom: "1px solid var(--ps-divider)",
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <PsInput
                    value={customModelDraft}
                    placeholder={t("settings_placeholder_add_model")}
                    onChange={setCustomModelDraft}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        void handleAddCustomModel(llmProv.id);
                      }
                    }}
                  />
                </div>
                <PsButton
                  variant="primary"
                  size="md"
                  disabled={!customModelDraft.trim()}
                  onClick={() => void handleAddCustomModel(llmProv.id)}
                >
                  {t("btn_add")}
                </PsButton>
              </div>
            )}

            {/* Model Rows */}
            {activeMode === "image" ? (
              filteredImageModels.length === 0 ? (
                <div className="ps-prop-empty">{t("settings_empty_models")}</div>
              ) : (
                <>
                  {primaryImageModels.map(renderImageModelRow)}
                  {otherImageModels.length > 0 && (
                    <div className="ps-model-subgroup">
                      <button
                        type="button"
                        className="ps-accordion-hd"
                        aria-expanded={isOtherModelsOpen}
                        onClick={() => {
                          if (hasModelSearch) {
                            setSearchCollapsedOtherModels((prev) => !prev);
                          } else {
                            setExpandedOtherModelsProviderId((prev) =>
                              prev === selectedProvider.id
                                ? null
                                : selectedProvider.id,
                            );
                          }
                        }}
                      >
                        <span className="ps-accordion-hd-left">
                          <span
                            className={`ps-accordion-chevron${isOtherModelsOpen ? "" : " collapsed"}`}
                          >
                            <ChevronDown size={12} />
                          </span>
                          <span>{t("settings_group_other_models")}</span>
                        </span>
                        <span className="ps-accordion-count">
                          {enabledOtherImageCount > 0
                            ? `${enabledOtherImageCount}/${otherImageModels.length}`
                            : otherImageModels.length}
                        </span>
                      </button>
                      {isOtherModelsOpen &&
                        otherImageModels.map(renderImageModelRow)}
                    </div>
                  )}
                </>
              )
            ) : filteredLlmModels.length === 0 ? (
              <div className="ps-prop-empty">
                {llmProv?.id === "custom"
                  ? t("settings_empty_custom_models")
                  : t("settings_empty_models")}
              </div>
            ) : (
              filteredLlmModels.map((model) => (
                <div className="ps-prop-model-row" key={model.id}>
                  <div className="ps-prop-model-main">
                    <span className="ps-prop-model-name">{model.label}</span>
                  </div>
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                    }}
                  >
                    {model.removable && llmProv && (
                      <button
                        type="button"
                        className="ps-btn ps-btn-quiet ps-btn-danger-icon"
                        aria-label={t("btn_delete")}
                        onClick={() =>
                          void handleRemoveCustomModel(llmProv.id, model.id)
                        }
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                    {llmProv && (
                      <PsSwitch
                        checked={model.enabled}
                        onChange={(next) =>
                          void handleToggleLlmModel(llmProv.id, model, next)
                        }
                      />
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // Top-Level 3-Tab Settings Center (General | Default Models | Providers)
  // =========================================================================
  const cloudItems = filteredProviders.filter((e) => e.group === "cloud");
  const localItems = filteredProviders.filter((e) => e.group === "local");
  const llmItems = filteredProviders.filter((e) => e.group === "llm");

  const resolvedPolish = unified?.promptOptResolved ?? {
    ready: settings.promptOptimization.ready,
    providerName: settings.promptOptimization.effectiveProviderName,
    modelId: settings.promptOptimization.effectiveModelId,
  };
  const recommendedPolish =
    unified?.promptOptRecommended ??
    settings.promptOptimization.recommendedCandidate ??
    null;
  const activePolishConfig =
    unified?.promptOptConfig ?? settings.promptOptimization.config;

  return (
    <div className="ps-shell">
      <div className="ps-tab-bar">
        <button
          type="button"
          className="ps-detail-back ps-tab-bar-back"
            aria-label={t("settings_back")}
          data-tour-target="settings-close"
          onClick={onClose}
        >
          <ChevronLeft size={16} />
        </button>
        <button
          type="button"
          className={`ps-tab${settingsTab === "general" ? " active" : ""}`}
          onClick={() => {
            setSettingsTab("general");
            onSettingsTabUserSwitch?.("general");
          }}
        >
          {t("tab_settings_general")}
        </button>
        <button
          type="button"
          className={`ps-tab${settingsTab === "defaults" ? " active" : ""}`}
          onClick={() => {
            setSettingsTab("defaults");
            onSettingsTabUserSwitch?.("defaults");
          }}
        >
          {t("tab_settings_defaults")}
        </button>
        <button
          type="button"
          className={`ps-tab${settingsTab === "providers" ? " active" : ""}`}
          onClick={() => {
            setSettingsTab("providers");
            onSettingsTabUserSwitch?.("providers");
          }}
        >
          {t("tab_settings_providers")}
        </button>
      </div>

      {/* Unified Providers (Properties / Camera Raw Inspector Style) */}
      {settingsTab === "providers" && (
        <>
          <div className="ps-settings-search-strip">
            <div className="ps-search-box">
              <Search size={12} />
              <input
                value={providerSearch}
                placeholder={t("settings_search_providers")}
                onChange={(e) => setProviderSearch(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="ps-icon-action-btn"
              aria-label={t("settings_custom_add_provider")}
              onClick={() => {
                const customEntry = providerEntries.find(
                  (e) => e.id === "custom",
                );
                if (customEntry) openProviderDetail(customEntry);
              }}
            >
              <Plus size={13} />
            </button>
          </div>

          <div className="ps-subtab-strip">
            {(
              [
                ["all", "settings_filter_all"],
                ["image", "settings_filter_image"],
                ["llm", "settings_filter_llm"],
                ["local", "settings_filter_local"],
              ] as const
            ).map(([filterKey, labelKey]) => (
              <button
                key={filterKey}
                type="button"
                className={`ps-subtab${providerFilter === filterKey ? " active" : ""}`}
                onClick={() => setProviderFilter(filterKey)}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>

          <div className="ps-scroll" data-tour-target="settings-providers-scroll">
            {renderProviderGroup(
              "cloud",
              t("settings_group_cloud_image"),
              cloudItems,
            )}
            {renderProviderGroup(
              "local",
              t("settings_group_local"),
              localItems,
            )}
            {renderProviderGroup("llm", t("settings_group_llm"), llmItems)}
            {filteredProviders.length === 0 && (
              <div className="ps-prop-empty">
                {t("settings_empty_providers")}
              </div>
            )}
          </div>
        </>
      )}

      {/* Defaults & Prompt Polish */}
      {settingsTab === "defaults" && (
        <div className="ps-scroll">
          <div className="ps-inspector-hd">
            <span>{t("label_default_create_model")}</span>
          </div>
          <div className="ps-inspector-block">
            <div className="ps-field">
              <PsModelSelect
                value={settings.defaultModelId ?? ""}
                models={snapshot.visibleModels}
                onChange={(modelId) =>
                  void rpc("models.setDefault", { modelId })
                }
              />
            </div>
            {snapshot.visibleModels.length === 0 && (
              <p className="ps-hint">{t("info_no_available_models")}</p>
            )}
          </div>

          <div className="ps-inspector-hd">
            <span>{t("settings_section_prompt_polish")}</span>
            <button
              type="button"
              className="ps-inspector-link"
              onClick={() => {
                setSettingsTab("providers");
                setSelectedProviderId(null);
                setProviderFilter("llm");
              }}
            >
              {t("settings_manage_providers")}
            </button>
          </div>
          <div className="ps-inspector-block">
            <div className="ps-field">
              <span className="ps-label">{t("prompt_opt_label_model")}</span>
              <PsSelect
                value={activePolishSelection}
                options={readyLlmOptions}
                searchable
                groupFilterable
                renderGroupIcon={renderModelProviderIcon}
                onChange={(value) => void handlePolishModelSelect(value)}
              />
            </div>

            {activePolishSelection === "none" && (
              <div className="ps-status-row" role="status">
                {recommendedPolish ? (
                  <>
                    <span className="ps-status-row-left warn">
                      <span className="ps-status-dot warn" />
                      <span>
                        {t("prompt_opt_recommended_pick", {
                          provider: recommendedPolish.providerName,
                          model: recommendedPolish.modelLabel,
                        })}
                      </span>
                    </span>
                    <PsButton
                      variant="primary"
                      size="sm"
                      onClick={() => void handleApplyRecommendedPolish()}
                    >
                      {t("prompt_opt_btn_use_recommended")}
                    </PsButton>
                  </>
                ) : (
                  <>
                    <span className="ps-status-row-left warn">
                      <span className="ps-status-dot warn" />
                      <span>{t("prompt_opt_status_unconfigured")}</span>
                    </span>
                    <PsButton
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setSettingsTab("providers");
                        setSelectedProviderId(null);
                        setProviderFilter("llm");
                      }}
                    >
                      {t("settings_go_configure")}
                    </PsButton>
                  </>
                )}
              </div>
            )}

            {activePolishSelection === "auto" && (
              <div className="ps-status-row" role="status">
                {resolvedPolish.ready &&
                resolvedPolish.providerName &&
                resolvedPolish.modelId ? (
                  <span className="ps-status-row-left ready">
                    <span className="ps-status-dot ready" />
                    <span>
                      {t("prompt_opt_status_active", {
                        provider: resolvedPolish.providerName,
                        model: resolvedPolish.modelId,
                      })}
                    </span>
                  </span>
                ) : (
                  <>
                    <span className="ps-status-row-left warn">
                      <span className="ps-status-dot warn" />
                      <span>{t("prompt_opt_status_unconfigured")}</span>
                    </span>
                    <PsButton
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setSettingsTab("providers");
                        setSelectedProviderId(null);
                        setProviderFilter("llm");
                      }}
                    >
                      {t("settings_go_configure")}
                    </PsButton>
                  </>
                )}
              </div>
            )}

            <div className="ps-field">
              <span className="ps-label">
                {t("prompt_opt_label_reasoning")}
              </span>
              <PsSegmented
                value={activePolishConfig.reasoningEffort ?? "medium"}
                options={[
                  { value: "off", label: t("prompt_opt_reasoning_off") },
                  { value: "low", label: t("prompt_opt_reasoning_low") },
                  { value: "medium", label: t("prompt_opt_reasoning_medium") },
                  { value: "high", label: t("prompt_opt_reasoning_high") },
                ]}
                onChange={(value) => {
                  const effort = value as PromptOptimizationReasoningEffort;
                  void rpc("promptOpt.saveConfig", {
                    reasoningEffort: effort,
                  }).then(() => loadUnifiedState());
                }}
              />
            </div>

            <div className="ps-field">
              <PsCheckbox
                checked={activePolishConfig.includeVisualContext}
                onChange={(checked) => {
                  void rpc("promptOpt.saveConfig", {
                    includeVisualContext: checked,
                  }).then(() => loadUnifiedState());
                }}
              >
                {t("prompt_opt_checkbox_visual")}
              </PsCheckbox>
            </div>
          </div>
        </div>
      )}

      {/* Clean Photoshop General Preferences */}
      {settingsTab === "general" && (
        <div className="ps-scroll">
          <div className="ps-inspector-hd">
            <span>{t("settings_section_appearance")}</span>
          </div>
          <div className="ps-inspector-block">
            <div className="ps-field">
              <span className="ps-label">{t("label_language")}</span>
              <PsSelect
                value={settings.language}
                options={getAvailableLanguages().map((l) => ({
                  value: l.code,
                  label: l.name,
                }))}
                onChange={(lang) =>
                  void rpc("app.setLanguage", { lang: lang as LangCode })
                }
              />
            </div>

            <div className="ps-field">
              <PsCheckbox
                checked={settings.showPriceEstimate}
                onChange={(enabled) =>
                  void rpc("settings.setShowPriceEstimate", { enabled })
                }
              >
                {t("checkbox_show_price_estimate")}
              </PsCheckbox>
            </div>
          </div>

          <div className="ps-inspector-hd">
            <span>{t("settings_section_canvas_placement")}</span>
          </div>
          <div className="ps-inspector-block">
            <div className="ps-field">
              <PsCheckbox
                checked={settings.adjustRatio}
                onChange={(enabled) =>
                  void rpc("settings.setAdjustRatio", { enabled })
                }
              >
                {t("checkbox_adjust_ratio")}
              </PsCheckbox>
            </div>

            <div className="ps-field">
              <PsCheckbox
                checked={settings.autoAlignment}
                onChange={(enabled) =>
                  void rpc("settings.setAutoAlignment", { enabled })
                }
              >
                {t("checkbox_auto_alignment")}
              </PsCheckbox>
            </div>

            <div className="ps-field">
              <PsCheckbox
                checked={settings.colorCorrection}
                onChange={(enabled) =>
                  void rpc("settings.setColorCorrection", { enabled })
                }
              >
                {t("checkbox_color_correction")}
              </PsCheckbox>
            </div>

            <div className="ps-field">
              <span className="ps-label">{t("label_ratio_presets")}</span>
              <div className="ps-chip-list">
                {settings.ratioPresets.map((r) => (
                  <span className="ps-chip" key={r}>
                    {r}
                    <button
                      type="button"
                      className="ps-chip-x"
                      aria-label={t("btn_delete")}
                      onClick={() => deleteRatio(r)}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
              <div style={{ display: "flex", gap: "6px", marginTop: "4px" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <PsInput
                    value={newRatio}
                    placeholder={t("placeholder_new_ratio")}
                    onChange={setNewRatio}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") addRatio();
                    }}
                  />
                </div>
                <PsButton variant="primary" size="md" onClick={addRatio}>
                  {t("btn_add")}
                </PsButton>
                <PsButton
                  variant="secondary"
                  size="md"
                  onClick={() => void rpc("settings.resetRatioPresets")}
                >
                  {t("btn_reset")}
                </PsButton>
              </div>
            </div>
          </div>

          <div className="ps-inspector-hd">
            <span>{t("settings_section_tasks_cache")}</span>
          </div>
          <div className="ps-inspector-block">
            <div className="ps-field">
              <span className="ps-label">
                {t("history_cache_usage", {
                  size: String(
                    Math.ceil(snapshot.historyHealth.cacheBytes / 1024 / 1024),
                  ),
                })}
              </span>
              <PsSelect
                value={String(settings.taskHistoryCacheLimitMb)}
                options={[256, 512, 1024, 2048, 4096].map((v) => ({
                  value: String(v),
                  label: `${v} MB`,
                }))}
                onChange={(v) =>
                  void rpc("settings.setTaskHistoryCacheLimitMb", {
                    mb: Number(v),
                  })
                }
              />
            </div>

            <div className="ps-field">
              <PsCheckbox
                checked={settings.persistTaskHistory}
                onChange={(enabled) =>
                  void rpc("settings.setTaskHistoryPersistence", { enabled })
                }
              >
                {t("checkbox_persist_task_history")}
              </PsCheckbox>
            </div>

            {settings.persistTaskHistory && (
              <div className="ps-field">
                <span className="ps-label">
                  {t("label_task_history_retention")}
                </span>
                <PsSelect
                  value={String(settings.taskHistoryRetentionHours)}
                  options={[
                    { value: "1", label: t("option_retention_1h") },
                    { value: "6", label: t("option_retention_6h") },
                    { value: "12", label: t("option_retention_12h") },
                    { value: "24", label: t("option_retention_24h") },
                    { value: "72", label: t("option_retention_3d") },
                    { value: "168", label: t("option_retention_7d") },
                    { value: "720", label: t("option_retention_30d") },
                  ]}
                  onChange={(v) =>
                    void rpc("settings.setTaskHistoryRetentionHours", {
                      hours: Number(v),
                    })
                  }
                />
              </div>
            )}
          </div>

          <div className="ps-inspector-hd">
            <span>{t("settings_section_about_update")}</span>
          </div>
          <div className="ps-inspector-block">
            <div
              className="ps-status-row"
              style={{ justifyContent: "space-between" }}
            >
              {onOpenOnboarding ? (
                <PsTooltip content={t("onboarding_version_tip")}>
                  <button
                    type="button"
                    className="ps-version-replay-btn"
                    onClick={onOpenOnboarding}
                  >
                    {t("update_current_version")} · v{snapshot.pluginVersion}
                  </button>
                </PsTooltip>
              ) : (
                <span className="ps-label" style={{ margin: 0 }}>
                  {t("update_current_version")} · v{snapshot.pluginVersion}
                </span>
              )}
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                <PsButton
                  variant="secondary"
                  size="sm"
                  disabled={checkingUpdate}
                  onClick={() => {
                    setCheckingUpdate(true);
                    setUpdateFeedback(null);
                    void rpc<{ hasUpdate: boolean; latestVersion: string }>(
                      "update.check",
                      { silent: false, force: true },
                    )
                      .then((res) => {
                        if (res?.hasUpdate) {
                          setUpdateFeedback({
                            kind: "info",
                            text: t("update_status_available", {
                              version: res.latestVersion,
                            }),
                          });
                        } else {
                          setUpdateFeedback({
                            kind: "info",
                            text: t("update_status_latest"),
                          });
                        }
                      })
                      .catch((error) => {
                        setUpdateFeedback({
                          kind: "error",
                          text: t("update_status_failed", {
                            reason:
                              error instanceof Error
                                ? error.message
                                : String(error),
                          }),
                        });
                      })
                      .finally(() => setCheckingUpdate(false));
                  }}
                >
                  {checkingUpdate
                    ? t("update_btn_checking")
                    : t("update_btn_check")}
                </PsButton>
                <PsButton
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    openExternalUrl("https://henjihenji.com/t/henji-ai-ps/")
                  }
                >
                  {t("update_btn_website")}
                </PsButton>
                {onOpenOnboarding && (
                  <PsButton
                    variant="secondary"
                    size="sm"
                    onClick={onOpenOnboarding}
                  >
                    {t("onboarding_btn_reopen")}
                  </PsButton>
                )}
                <PsButton
                  variant="secondary"
                  size="sm"
                  disabled={copyingDiagnostics}
                  onClick={() => {
                    setCopyingDiagnostics(true);
                    setUpdateFeedback(null);
                    void rpc<{ count: number }>("diagnostics.copyLog")
                      .then((res) => {
                        setUpdateFeedback({
                          kind: "info",
                          text: t("diagnostics_copy_ok", {
                            count: res?.count ?? 0,
                          }),
                        });
                      })
                      .catch(() => {
                        setUpdateFeedback({
                          kind: "error",
                          text: t("diagnostics_copy_failed"),
                        });
                      })
                      .finally(() => setCopyingDiagnostics(false));
                  }}
                >
                  {t("diagnostics_btn_copy")}
                </PsButton>
              </div>
            </div>

            {snapshot.updateState?.hasUpdate &&
              snapshot.updateState.latestVersion && (
                <div className="ps-field" style={{ gap: "6px" }}>
                  <div className="ps-status-row" role="status">
                    <span className="ps-status-row-left ready">
                      <span className="ps-status-dot ready" />
                      <span>
                        {t("update_status_available", {
                          version: snapshot.updateState.latestVersion,
                        })}
                      </span>
                    </span>
                  </div>
                  {snapshot.updateState.notes.trim() && (
                    <div
                      className="ps-hint"
                      style={{
                        whiteSpace: "pre-line",
                        maxHeight: "96px",
                        overflowY: "auto",
                      }}
                    >
                      {snapshot.updateState.notes.trim().slice(0, 360)}
                    </div>
                  )}
                  <div style={{ display: "flex", gap: "6px" }}>
                    <PsButton
                      variant="primary"
                      size="sm"
                      onClick={() =>
                        void rpc("app.openExternal", {
                          url: snapshot.updateState.downloadUrl,
                        })
                      }
                    >
                      {t("update_btn_download")}
                    </PsButton>
                    {snapshot.updateState.ignoredVersion !==
                      snapshot.updateState.latestVersion && (
                      <PsButton
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          void rpc("update.ignoreVersion", {
                            version: snapshot.updateState.latestVersion,
                          })
                        }
                      >
                        {t("update_btn_ignore")}
                      </PsButton>
                    )}
                  </div>
                </div>
              )}

            {snapshot.updateState?.comfyNode?.hasUpdate && (
              <div
                className="ps-status-row"
                style={{ justifyContent: "space-between" }}
              >
                <span className="ps-status-row-left warn">
                  <span className="ps-status-dot warn" />
                  <span>
                    {t("update_node_available", {
                      version: snapshot.updateState.comfyNode.latestVersion,
                    })}
                  </span>
                </span>
                <PsButton
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    void rpc("app.openExternal", {
                      url:
                        snapshot.updateState.comfyNode?.releaseUrl ||
                        "https://henjihenji.com/t/henji-ai-ps/#comfyui",
                    })
                  }
                >
                  {t("update_btn_download")}
                </PsButton>
              </div>
            )}

            {updateFeedback && (
              <div
                className={
                  updateFeedback.kind === "error"
                    ? "ps-hint ps-hint-error"
                    : "ps-hint"
                }
              >
                {updateFeedback.text}
              </div>
            )}

            <div
              className="ps-status-row"
              style={{
                borderTop: "1px solid var(--ps-divider)",
                paddingTop: "8px",
              }}
            >
              <span className="ps-hint">{t("about_author_license")}</span>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "5px",
                }}
              >
                {ABOUT_EXTERNAL_LINKS.map((item, index) => (
                  <span
                    key={item.labelKey}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {index > 0 && (
                      <span
                        aria-hidden="true"
                        style={{
                          color: "var(--ps-text-subtle)",
                          opacity: 0.6,
                        }}
                      >
                        ·
                      </span>
                    )}
                    <button
                      type="button"
                      className="ps-inspector-link"
                      onClick={() => openExternalUrl(item.url)}
                    >
                      {t(item.labelKey)}
                    </button>
                  </span>
                ))}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
