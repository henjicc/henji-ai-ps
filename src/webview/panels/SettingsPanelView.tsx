import { useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, RefreshCw, X } from "lucide-react";
import { getAvailableLanguages, t, type LangCode } from "../../i18n";
import type {
  ConcreteLlmProviderId,
  PromptOptimizationProviderId,
} from "../../core/prompt-optimization";
import type {
  ComfyImportResult,
  ComfySyncResult,
  ComfyTestResult,
  DiscoverLlmModelsRpcResult,
  HostSnapshot,
  PreflightRpcResult,
  PromptOptSettingsStateResult,
  SerializedComfyWorkflowRecord,
} from "../../webview-bridge/protocol";
import { rpc } from "../../webview-bridge/client";
import {
  PsButton,
  PsCheckbox,
  PsDivider,
  PsInput,
  PsModelSelect,
  PsSelect,
  PsSwitch,
} from "../components/ui";
import { ComfyPreflightCard } from "../components/ComfyPreflightCard";

export type SettingsTab = "general" | "models" | "comfyui" | "promptOpt";

interface FeedbackMessage {
  kind: "info" | "error";
  text: string;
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

function ComfyUiTabView({ snapshot }: { snapshot: HostSnapshot }) {
  const [enabled, setEnabled] = useState(snapshot.settings.comfyConfig.enabled);
  const [baseUrl, setBaseUrl] = useState(snapshot.settings.comfyConfig.baseUrl);
  const [token, setToken] = useState("");
  const [records, setRecords] = useState<SerializedComfyWorkflowRecord[]>([]);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);
  const [preflightById, setPreflightById] = useState<
    Record<string, FeedbackMessage>
  >({});
  const [preflightResultById, setPreflightResultById] = useState<
    Record<string, PreflightRpcResult | undefined>
  >({});

  const savedTokenRef = useRef("");
  const tokenSeqRef = useRef(0);
  const initialComfyEnabledRef = useRef(snapshot.settings.comfyConfig.enabled);
  const initialComfyUrlRef = useRef(snapshot.settings.comfyConfig.baseUrl);

  useEffect(() => {
    setEnabled(snapshot.settings.comfyConfig.enabled);
    setBaseUrl(snapshot.settings.comfyConfig.baseUrl);
  }, [
    snapshot.settings.comfyConfig.enabled,
    snapshot.settings.comfyConfig.baseUrl,
  ]);

  useEffect(() => {
    let active = true;
    void rpc<{ token: string; records: SerializedComfyWorkflowRecord[] }>(
      "comfy.getState",
    )
      .then((res) => {
        if (!active) return;
        savedTokenRef.current = res.token;
        setToken(res.token);
        setRecords(res.records);
        if (initialComfyEnabledRef.current && initialComfyUrlRef.current.trim()) {
          void rpc<{ changed: boolean; records: SerializedComfyWorkflowRecord[] }>(
            "comfy.autoSync",
          )
            .then((syncRes) => {
              if (!active || !syncRes?.changed) return;
              setRecords(syncRes.records);
            })
            .catch(() => {});
        }
      })
      .catch((error) => {
        if (!active) return;
        setFeedback({
          kind: "error",
          text: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      active = false;
    };
  }, []);

  const handleToggleEnabled = async (next: boolean) => {
    setFeedback(null);
    setEnabled(next);
    try {
      await rpc("comfy.saveConfig", { enabled: next });
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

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

  const handleTokenChange = async (nextValue: string) => {
    const seq = tokenSeqRef.current + 1;
    tokenSeqRef.current = seq;
    setToken(nextValue);
    setFeedback(null);
    try {
      await rpc("comfy.saveToken", { token: nextValue });
      if (tokenSeqRef.current === seq) {
        savedTokenRef.current = nextValue.trim();
      }
    } catch {
      if (tokenSeqRef.current === seq) {
        setToken(savedTokenRef.current);
        setFeedback({ kind: "error", text: t("error_save_failed") });
      }
    }
  };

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

  const handleToggleWorkflow = async (workflowId: string, next: boolean) => {
    setFeedback(null);
    try {
      const nextRecords = await rpc<SerializedComfyWorkflowRecord[]>(
        "comfy.toggleWorkflow",
        { workflowId, enabled: next },
      );
      setRecords(nextRecords);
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
      setPreflightResultById((prev) => ({
        ...prev,
        [workflowId]: undefined,
      }));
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

  return (
    <div className="ps-panel-body">
      <div className="ps-list-card">
        <span style={{ fontWeight: 500 }}>{t("comfy_enable")}</span>
        <PsSwitch
          checked={enabled}
          onChange={(v) => void handleToggleEnabled(v)}
        />
      </div>

      <div className="ps-field">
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
          onChange={(v) => void handleTokenChange(v)}
        />
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
        <PsButton
          variant="secondary"
          disabled={isBusy}
          onClick={() => void handleTest()}
        >
          {t("comfy_btn_test")}
        </PsButton>
        <PsButton
          variant="secondary"
          disabled={isBusy}
          onClick={() => void handleSync()}
        >
          {t("comfy_btn_sync")}
        </PsButton>
        <PsButton
          variant="secondary"
          disabled={isBusy}
          onClick={() => void handleImport()}
        >
          {t("comfy_btn_import")}
        </PsButton>
      </div>

      {feedback && (
        <div className={`ps-feedback ${feedback.kind}`} role="status">
          {feedback.text}
        </div>
      )}

      <PsDivider />

      <div className="ps-stack" style={{ gap: "8px" }}>
        <span className="ps-label ps-label-strong">
          {t("comfy_workflows_title")}
        </span>
        {records.length === 0 ? (
          <p className="ps-hint">{t("comfy_workflows_empty")}</p>
        ) : (
          records.map((record) => {
            const preflight = preflightById[record.id];
            return (
              <div
                key={record.id}
                className="ps-list-card"
                style={{ flexDirection: "column", alignItems: "stretch", gap: "8px" }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div
                      style={{
                        fontWeight: 500,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {record.name}
                    </div>
                    <div className="ps-hint">
                      {record.category} ·{" "}
                      {record.source === "synced"
                        ? t("comfy_source_synced")
                        : t("comfy_source_imported")}
                    </div>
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
                    variant="secondary"
                    size="sm"
                    disabled={isBusy}
                    onClick={() => void handleDelete(record.id)}
                  >
                    {t("btn_delete")}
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
    </div>
  );
}

function PromptOptTabView({ snapshot }: { snapshot: HostSnapshot }) {
  const [state, setState] = useState<PromptOptSettingsStateResult | null>(null);
  const [providerId, setProviderId] = useState<PromptOptimizationProviderId>(
    snapshot.settings.promptOptimization.config.providerId,
  );
  const [modelId, setModelId] = useState(
    snapshot.settings.promptOptimization.config.modelId,
  );
  const [baseUrl, setBaseUrl] = useState(
    snapshot.settings.promptOptimization.config.baseUrl,
  );
  const [includeVisualContext, setIncludeVisualContext] = useState(
    snapshot.settings.promptOptimization.config.includeVisualContext,
  );
  const [dedicatedKeys, setDedicatedKeys] = useState<Record<string, string>>(
    {},
  );
  const [discoveredByProvider, setDiscoveredByProvider] = useState<
    Record<string, Array<{ id: string; label: string }>>
  >({});
  const [fetchingModels, setFetchingModels] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);

  const savedKeysRef = useRef<Record<string, string>>({});
  const keySeqRef = useRef<Record<string, number>>({});

  const refreshState = async (isActive?: () => boolean) => {
    try {
      const loaded = await rpc<PromptOptSettingsStateResult>(
        "promptOpt.getState",
      );
      if (isActive && !isActive()) return;
      setState(loaded);
      setProviderId(loaded.config.providerId);
      setModelId(loaded.config.modelId);
      setBaseUrl(loaded.config.baseUrl);
      setIncludeVisualContext(loaded.config.includeVisualContext);
      savedKeysRef.current = { ...loaded.dedicatedKeys };
      setDedicatedKeys(loaded.dedicatedKeys);
    } catch (error) {
      if (isActive && !isActive()) return;
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  useEffect(() => {
    let active = true;
    void refreshState(() => active);
    return () => {
      active = false;
    };
  }, []);

  const presets = useMemo(() => state?.presets ?? [], [state?.presets]);
  const activePreset = useMemo(
    () =>
      providerId === "auto"
        ? null
        : (presets.find((item) => item.id === providerId) ?? null),
    [presets, providerId],
  );

  const providerOptions = useMemo(
    () => [
      { value: "auto", label: t("prompt_opt_provider_auto") },
      ...presets.map((preset) => ({
        value: preset.id,
        label: preset.displayName,
      })),
    ],
    [presets],
  );

  const modelOptions = useMemo(() => {
    if (!activePreset) return [];
    const seen = new Set<string>();
    const options: Array<{ value: string; label: string }> = [];
    for (const item of activePreset.recommendedModels) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      options.push({ value: item.id, label: item.label });
    }
    for (const item of discoveredByProvider[activePreset.id] ?? []) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      options.push({ value: item.id, label: item.label });
    }
    const trimmed = modelId.trim();
    if (trimmed && !seen.has(trimmed)) {
      options.unshift({ value: trimmed, label: trimmed });
    }
    return options;
  }, [activePreset, discoveredByProvider, modelId]);

  const handleProviderChange = async (next: string) => {
    const nextProvider = next as PromptOptimizationProviderId;
    const nextPreset =
      nextProvider === "auto"
        ? null
        : (presets.find((item) => item.id === nextProvider) ?? null);
    const nextModel = nextPreset?.defaultModelId ?? "";
    const nextBaseUrl =
      nextPreset && (nextPreset.requiresBaseUrl || nextPreset.optionalBaseUrl)
        ? baseUrl
        : "";
    setFeedback(null);
    setProviderId(nextProvider);
    setModelId(nextModel);
    if (!nextPreset?.requiresBaseUrl && !nextPreset?.optionalBaseUrl) {
      setBaseUrl("");
    }
    try {
      await rpc("promptOpt.saveConfig", {
        providerId: nextProvider,
        modelId: nextModel,
        baseUrl: nextBaseUrl,
      });
      await refreshState();
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleModelChange = async (nextModel: string) => {
    setModelId(nextModel);
    setFeedback(null);
    try {
      await rpc("promptOpt.saveConfig", { modelId: nextModel });
      await refreshState();
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleBaseUrlBlur = async () => {
    setFeedback(null);
    try {
      await rpc("promptOpt.saveConfig", { baseUrl });
      await refreshState();
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleKeyChange = async (
    targetProvider: ConcreteLlmProviderId,
    nextValue: string,
  ) => {
    const seq = (keySeqRef.current[targetProvider] ?? 0) + 1;
    keySeqRef.current[targetProvider] = seq;
    setFeedback(null);
    setDedicatedKeys((prev) => ({ ...prev, [targetProvider]: nextValue }));
    try {
      await rpc("promptOpt.saveApiKey", {
        providerId: targetProvider,
        value: nextValue,
      });
      if (keySeqRef.current[targetProvider] === seq) {
        savedKeysRef.current[targetProvider] = nextValue.trim();
        await refreshState();
      }
    } catch {
      if (keySeqRef.current[targetProvider] === seq) {
        setDedicatedKeys((prev) => ({
          ...prev,
          [targetProvider]: savedKeysRef.current[targetProvider] ?? "",
        }));
        setFeedback({ kind: "error", text: t("error_save_failed") });
      }
    }
  };

  const handleVisualToggle = async (next: boolean) => {
    setIncludeVisualContext(next);
    try {
      await rpc("promptOpt.saveConfig", { includeVisualContext: next });
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleFetchModels = async () => {
    if (!activePreset || fetchingModels) return;
    setFeedback(null);
    setFetchingModels(true);
    try {
      if (activePreset.requiresBaseUrl || activePreset.optionalBaseUrl) {
        await rpc("promptOpt.saveConfig", { baseUrl });
      }
      const res = await rpc<DiscoverLlmModelsRpcResult>(
        "promptOpt.discoverModels",
        {
          providerId: activePreset.id,
          baseUrl:
            activePreset.requiresBaseUrl || activePreset.optionalBaseUrl
              ? baseUrl
              : undefined,
          apiKey: dedicatedKeys[activePreset.id] ?? "",
        },
        30_000,
      );
      setDiscoveredByProvider((prev) => ({
        ...prev,
        [activePreset.id]: res.models,
      }));
      if (activePreset.id === "custom" && !modelId.trim() && res.models[0]) {
        await handleModelChange(res.models[0].id);
      }
      setFeedback({
        kind: "info",
        text: t("prompt_opt_models_fetched", { count: res.models.length }),
      });
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setFetchingModels(false);
    }
  };

  const canReuseMainKey = Boolean(
    activePreset &&
      activePreset.supportsKeyReuse &&
      state?.reusableMainKeyProviders.includes(activePreset.id),
  );

  return (
    <div className="ps-panel-body">
      <div className="ps-field">
        <span className="ps-label">{t("prompt_opt_label_provider")}</span>
        <PsSelect
          value={providerId}
          options={providerOptions}
          onChange={(value) => void handleProviderChange(value)}
        />
      </div>

      {providerId === "auto" && state && (
        state.ready && state.effectiveProviderName && state.effectiveModelId ? (
          <div className="ps-feedback info" role="status">
            {t("prompt_opt_status_active", {
              provider: state.effectiveProviderName,
              model: state.effectiveModelId,
            })}
            {state.effectiveKeySource === "reused"
              ? t("prompt_opt_status_reused_suffix")
              : ""}
          </div>
        ) : (
          <p className="ps-hint">{t("prompt_opt_status_unconfigured")}</p>
        )
      )}

      {activePreset && (
        <>
          <div className="ps-field">
            <div className="ps-field-header">
              <span className="ps-label">
                {t("prompt_opt_label_api_key")}
                {activePreset.apiKeyUrl && (
                  <button
                    type="button"
                    className="ps-link-icon"
                    aria-label={activePreset.displayName}
                    onClick={() =>
                      void rpc("app.openExternal", {
                        url: activePreset.apiKeyUrl,
                      })
                    }
                  >
                    <ExternalLink size={11} />
                  </button>
                )}
              </span>
            </div>
            <PsInput
              value={dedicatedKeys[activePreset.id] ?? ""}
              password
              showToggle
              placeholder={
                canReuseMainKey
                  ? t("prompt_opt_placeholder_reuse_key")
                  : t("placeholder_api_key")
              }
              onChange={(value) => void handleKeyChange(activePreset.id, value)}
            />
          </div>

          {(activePreset.requiresBaseUrl || activePreset.optionalBaseUrl) && (
            <div className="ps-field">
              <span className="ps-label">{t("prompt_opt_label_base_url")}</span>
              <PsInput
                value={baseUrl}
                placeholder={activePreset.baseUrlPlaceholder}
                onChange={setBaseUrl}
                onBlur={() => void handleBaseUrlBlur()}
              />
            </div>
          )}

          <div className="ps-field">
            <span className="ps-label">{t("prompt_opt_label_model")}</span>
            <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                {activePreset.id === "custom" ? (
                  modelOptions.length > 0 ? (
                    <PsSelect
                      value={modelId}
                      options={modelOptions}
                      onChange={(value) => void handleModelChange(value)}
                    />
                  ) : (
                    <PsInput
                      value={modelId}
                      placeholder={t("prompt_opt_placeholder_model_id")}
                      onChange={setModelId}
                      onBlur={() => void handleModelChange(modelId)}
                    />
                  )
                ) : (
                  <PsSelect
                    value={modelId || activePreset.defaultModelId}
                    options={modelOptions}
                    onChange={(value) => void handleModelChange(value)}
                  />
                )}
              </div>
              <PsButton
                variant="secondary"
                disabled={fetchingModels}
                onClick={() => void handleFetchModels()}
              >
                <RefreshCw size={12} />
                {t("prompt_opt_btn_fetch_models")}
              </PsButton>
            </div>
            {activePreset.id === "custom" && modelOptions.length > 0 && (
              <div style={{ marginTop: "6px" }}>
                <PsInput
                  value={modelId}
                  placeholder={t("prompt_opt_placeholder_model_id")}
                  onChange={setModelId}
                  onBlur={() => void handleModelChange(modelId)}
                />
              </div>
            )}
          </div>
        </>
      )}

      <PsDivider />

      <div className="ps-field">
        <PsCheckbox
          checked={includeVisualContext}
          onChange={(checked) => void handleVisualToggle(checked)}
        >
          {t("prompt_opt_checkbox_visual")}
        </PsCheckbox>
      </div>

      {feedback && (
        <div className={`ps-feedback ${feedback.kind}`} role="status">
          {feedback.text}
        </div>
      )}
    </div>
  );
}

export function SettingsPanelView({
  snapshot,
  initialTab = "general",
  onClose,
}: {
  snapshot: HostSnapshot;
  initialTab?: SettingsTab;
  onClose: () => void;
}) {
  const [settingsTab, setSettingsTab] = useState<SettingsTab>(initialTab);

  useEffect(() => {
    setSettingsTab(initialTab);
  }, [initialTab]);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const savedKeysRef = useRef<Record<string, string>>({});
  const saveSeqRef = useRef<Record<string, number>>({});
  const [saveError, setSaveError] = useState("");
  const [newRatio, setNewRatio] = useState("");

  useEffect(() => {
    let active = true;
    void rpc<Record<string, string>>("settings.getApiKeys")
      .then((loaded) => {
        if (!active) return;
        savedKeysRef.current = { ...loaded };
        setKeys(loaded);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const handleKeyChange = async (providerId: string, value: string) => {
    const seq = (saveSeqRef.current[providerId] ?? 0) + 1;
    saveSeqRef.current[providerId] = seq;
    setSaveError("");
    setKeys((prev) => ({ ...prev, [providerId]: value }));
    try {
      await rpc("settings.saveApiKey", { providerId, value });
      if (saveSeqRef.current[providerId] === seq) {
        savedKeysRef.current[providerId] = value.trim();
      }
    } catch {
      if (saveSeqRef.current[providerId] === seq) {
        setKeys((prev) => ({
          ...prev,
          [providerId]: savedKeysRef.current[providerId] ?? "",
        }));
        setSaveError(t("error_save_failed"));
      }
    }
  };

  const enabledProviders = snapshot.providers.filter((p) => p.enabled);
  const { settings } = snapshot;

  const addRatio = () => {
    const val = newRatio.trim();
    if (!val || settings.ratioPresets.includes(val)) return;
    void rpc("settings.saveRatioPresets", {
      presets: [...settings.ratioPresets, val],
    });
    setNewRatio("");
  };

  const deleteRatio = (r: string) => {
    void rpc("settings.saveRatioPresets", {
      presets: settings.ratioPresets.filter((p) => p !== r),
    });
  };

  return (
    <div className="ps-shell">
      <div className="ps-tab-bar">
        <button
          type="button"
          className={`ps-tab${settingsTab === "general" ? " active" : ""}`}
          onClick={() => setSettingsTab("general")}
        >
          {t("tab_settings_general")}
        </button>
        <button
          type="button"
          className={`ps-tab${settingsTab === "models" ? " active" : ""}`}
          onClick={() => setSettingsTab("models")}
        >
          {t("tab_settings_models")}
        </button>
        <button
          type="button"
          className={`ps-tab${settingsTab === "comfyui" ? " active" : ""}`}
          onClick={() => setSettingsTab("comfyui")}
        >
          {t("tab_settings_comfyui")}
        </button>
        <button
          type="button"
          className={`ps-tab${settingsTab === "promptOpt" ? " active" : ""}`}
          onClick={() => setSettingsTab("promptOpt")}
        >
          {t("tab_settings_prompt_opt")}
        </button>
        <div className="ps-tab-spacer" />
        <PsButton variant="quiet" title={t("btn_close")} onClick={onClose}>
          <X size={15} />
        </PsButton>
      </div>

      <div className="ps-scroll">
        {settingsTab === "general" && (
          <div className="ps-panel-body">
            <span className="ps-label ps-label-strong">
              {t("label_api_keys")}
            </span>
            {saveError && (
              <div className="ps-feedback error" role="alert">
                {saveError}
              </div>
            )}
            {enabledProviders.map((p) => (
              <div className="ps-field" key={p.id}>
                <div className="ps-field-header">
                  <span className="ps-label">
                    {t("label_provider_api_key", { provider: t(p.labelKey) })}
                    <button
                      type="button"
                      className="ps-link-icon"
                      onClick={() =>
                        void rpc("app.openExternal", { url: p.apiKeyUrl })
                      }
                    >
                      <ExternalLink size={11} />
                    </button>
                  </span>
                </div>
                <PsInput
                  value={keys[p.id] ?? ""}
                  password
                  showToggle
                  placeholder={t("placeholder_api_key")}
                  onChange={(v) => void handleKeyChange(p.id, v)}
                />
              </div>
            ))}

            <PsDivider />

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
                checked={settings.adjustRatio}
                onChange={(enabled) =>
                  void rpc("settings.setAdjustRatio", { enabled })
                }
              >
                {t("checkbox_adjust_ratio")}
              </PsCheckbox>
              <p className="ps-hint">{t("info_ratio_lock")}</p>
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

            <PsDivider />

            <span className="ps-label ps-label-strong">
              {t("label_task_history")}
            </span>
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
              <p className="ps-hint">{t("history_cache_limit_hint")}</p>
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
              <p className="ps-hint">{t("info_persist_task_history")}</p>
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
                <p className="ps-hint">{t("info_task_history_retention")}</p>
              </div>
            )}

            <PsDivider />

            <span className="ps-label ps-label-strong">
              {t("label_placement_settings")}
            </span>
            <div className="ps-field">
              <PsCheckbox
                checked={settings.autoAlignment}
                onChange={(enabled) =>
                  void rpc("settings.setAutoAlignment", { enabled })
                }
              >
                {t("checkbox_auto_alignment")}
              </PsCheckbox>
              <p className="ps-hint">{t("info_auto_alignment")}</p>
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
              <p className="ps-hint">{t("info_color_correction")}</p>
            </div>

            <PsDivider />

            <div className="ps-field">
              <span className="ps-label ps-label-strong">
                {t("label_ratio_presets")}
              </span>
              <div className="ps-chip-list">
                {settings.ratioPresets.map((r) => (
                  <span className="ps-chip" key={r}>
                    {r}
                    <button
                      type="button"
                      className="ps-chip-x"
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
                      if (e.key === "Enter") addRatio();
                    }}
                  />
                </div>
                <PsButton variant="primary" onClick={addRatio}>
                  {t("btn_add")}
                </PsButton>
                <PsButton
                  variant="secondary"
                  onClick={() => void rpc("settings.resetRatioPresets")}
                >
                  {t("btn_reset")}
                </PsButton>
              </div>
            </div>
          </div>
        )}

        {settingsTab === "models" && (
          <div className="ps-panel-body">
            <div className="ps-stack" style={{ gap: "8px" }}>
              <span className="ps-label ps-label-strong">
                {t("label_provider_management")}
              </span>
              <p className="ps-hint">{t("info_provider_management")}</p>
              {snapshot.providers.map((provider) => (
                <div className="ps-list-card" key={provider.id}>
                  <span style={{ fontWeight: 500 }}>{t(provider.labelKey)}</span>
                  <PsSwitch
                    checked={provider.enabled}
                    onChange={(enabled) =>
                      void rpc("models.setProviderEnabled", {
                        providerId: provider.id,
                        enabled,
                      })
                    }
                  />
                </div>
              ))}
            </div>

            <PsDivider />

            <div className="ps-stack" style={{ gap: "10px" }}>
              <span className="ps-label ps-label-strong">
                {t("label_default_models")}
              </span>
              <div className="ps-field">
                <span className="ps-label">{t("label_default_edit_model")}</span>
                <PsModelSelect
                  value={settings.defaultEditModelId}
                  models={snapshot.visibleEditModels}
                  onChange={(modelId) =>
                    void rpc("models.setDefaultEdit", { modelId })
                  }
                />
              </div>
              <div className="ps-field">
                <span className="ps-label">{t("label_default_gen_model")}</span>
                <PsModelSelect
                  value={settings.defaultGenModelId}
                  models={snapshot.visibleGenModels}
                  onChange={(modelId) =>
                    void rpc("models.setDefaultGen", { modelId })
                  }
                />
              </div>
              {snapshot.visibleEditModels.length === 0 &&
                snapshot.visibleGenModels.length === 0 && (
                  <p className="ps-hint">{t("info_no_available_models")}</p>
                )}
            </div>

            <PsDivider />

            <div className="ps-stack" style={{ gap: "8px" }}>
              <span className="ps-label ps-label-strong">
                {t("label_model_visibility")}
              </span>
              <p className="ps-hint">{t("info_model_visibility")}</p>
              {snapshot.allModels.map((model) => (
                <div className="ps-list-card" key={model.id}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 500 }}>{model.name}</div>
                    <div className="ps-hint">{model.provider}</div>
                  </div>
                  <PsSwitch
                    checked={!model.hidden}
                    onChange={() =>
                      void rpc("models.toggleVisibility", { modelId: model.id })
                    }
                  />
                </div>
              ))}
              {snapshot.allModels.length === 0 && (
                <p className="ps-hint">{t("info_no_available_models")}</p>
              )}
            </div>
          </div>
        )}

        {settingsTab === "comfyui" && <ComfyUiTabView snapshot={snapshot} />}
        {settingsTab === "promptOpt" && (
          <PromptOptTabView snapshot={snapshot} />
        )}
      </div>
    </div>
  );
}
