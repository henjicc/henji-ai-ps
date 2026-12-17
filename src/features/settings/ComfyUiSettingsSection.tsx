import { useEffect, useRef, useState } from "react";
import type { ComfyPreflightResult } from "../../core/types/comfyui";
import {
  deleteComfyWorkflow,
  listComfyWorkflowRecords,
  openAndImportLocalComfyWorkflowJson,
  runComfyWorkflowPreflight,
  syncComfyModelsToManager,
  syncRemoteComfyWorkflows,
  testComfyUiConnection,
  toggleComfyWorkflowEnabled,
  type ComfyWorkflowRecord,
} from "../../infrastructure/comfyui";
import {
  getComfyUiConfig,
  getComfyUiToken,
  saveComfyUiConfig,
  saveComfyUiToken,
} from "../../infrastructure/storage";
import { t } from "../../i18n";
import { SpSwitch } from "../../shared/components/SpSwitch";
import { SpTextfield } from "../../shared/components/SpTextfield";

interface FeedbackMessage {
  kind: "info" | "error";
  text: string;
}

function formatPreflightSummary(result: ComfyPreflightResult): FeedbackMessage {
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

export const ComfyUiSettingsSection = () => {
  const initialConfig = getComfyUiConfig();
  const [enabled, setEnabled] = useState(initialConfig.enabled);
  const [baseUrl, setBaseUrl] = useState(initialConfig.baseUrl);
  const [token, setToken] = useState("");
  const [records, setRecords] = useState<ComfyWorkflowRecord[]>([]);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);
  const [preflightById, setPreflightById] = useState<
    Record<string, FeedbackMessage>
  >({});

  const savedTokenRef = useRef("");
  const tokenSaveSeqRef = useRef(0);

  // Local-only hydration on mount: zero network requests.
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [loadedToken, loadedRecords] = await Promise.all([
          getComfyUiToken(),
          listComfyWorkflowRecords(),
        ]);
        if (!active) return;
        savedTokenRef.current = loadedToken;
        setToken(loadedToken);
        setRecords(loadedRecords);
      } catch (error) {
        if (!active) return;
        setFeedback({
          kind: "error",
          text: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const persistServerUrl = (candidate: string): string => {
    const saved = saveComfyUiConfig({ baseUrl: candidate });
    setBaseUrl(saved.baseUrl);
    return saved.baseUrl;
  };

  const handleToggleEnabled = (nextEnabled: boolean) => {
    setFeedback(null);
    try {
      const saved = saveComfyUiConfig({ enabled: nextEnabled });
      setEnabled(saved.enabled);
      syncComfyModelsToManager();
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleBaseUrlBlur = () => {
    try {
      persistServerUrl(baseUrl);
      setFeedback(null);
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleTokenChange = async (nextValue: string) => {
    const seq = tokenSaveSeqRef.current + 1;
    tokenSaveSeqRef.current = seq;
    setToken(nextValue);
    setFeedback(null);
    try {
      await saveComfyUiToken(nextValue);
      if (tokenSaveSeqRef.current === seq) {
        savedTokenRef.current = nextValue.trim();
      }
    } catch {
      if (tokenSaveSeqRef.current === seq) {
        setToken(savedTokenRef.current);
        setFeedback({ kind: "error", text: t("error_save_failed") });
      }
    }
  };

  const handleTestConnection = async () => {
    setFeedback(null);
    setBusyAction("test");
    try {
      const savedUrl = persistServerUrl(baseUrl);
      const caps = await testComfyUiConnection({
        baseUrl: savedUrl,
        token: token.trim() || undefined,
      });
      const modeLabel = caps.bridgeAvailable
        ? t("comfy_status_connected_bridge")
        : t("comfy_status_connected_vanilla");
      const versionSuffix = caps.comfyuiVersion
        ? ` · v${caps.comfyuiVersion}`
        : "";
      setFeedback({ kind: "info", text: `${modeLabel}${versionSuffix}` });
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncWorkflows = async () => {
    setFeedback(null);
    setBusyAction("sync");
    try {
      const savedUrl = persistServerUrl(baseUrl);
      const { records: nextRecords, syncedCount } =
        await syncRemoteComfyWorkflows({
          baseUrl: savedUrl,
          token: token.trim() || undefined,
        });
      setRecords(nextRecords);
      setFeedback({
        kind: "info",
        text: t("comfy_status_synced", { count: syncedCount }),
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

  const handleImportJson = async () => {
    setFeedback(null);
    setBusyAction("import");
    try {
      const imported = await openAndImportLocalComfyWorkflowJson();
      if (!imported) return;
      const nextRecords = await listComfyWorkflowRecords();
      setRecords(nextRecords);
      setFeedback({
        kind: "info",
        text: t("comfy_status_imported", { name: imported.pkg.name }),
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

  const handleToggleWorkflow = async (
    workflowId: string,
    nextEnabled: boolean,
  ) => {
    setFeedback(null);
    try {
      const nextRecords = await toggleComfyWorkflowEnabled(
        workflowId,
        nextEnabled,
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
      const savedUrl = persistServerUrl(baseUrl);
      const result = await runComfyWorkflowPreflight(workflowId, {
        baseUrl: savedUrl,
        token: token.trim() || undefined,
      });
      setPreflightById((prev) => ({
        ...prev,
        [workflowId]: formatPreflightSummary(result),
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

  const handleDeleteWorkflow = async (workflowId: string) => {
    setFeedback(null);
    try {
      const nextRecords = await deleteComfyWorkflow(workflowId);
      setRecords(nextRecords);
      setPreflightById((prev) => {
        if (!(workflowId in prev)) return prev;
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
    <div className="panel-stack">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          padding: "8px 12px",
          background: "var(--uxp-host-widget-background-color)",
          borderRadius: "4px",
        }}
      >
        <span style={{ fontSize: "12px", fontWeight: 500 }}>
          {t("comfy_enable")}
        </span>
        <SpSwitch checked={enabled} onChange={handleToggleEnabled} />
      </div>

      <div onBlur={handleBaseUrlBlur}>
        <sp-label>{t("comfy_server_url")}</sp-label>
        <SpTextfield
          value={baseUrl}
          placeholder="http://127.0.0.1:8188"
          onChange={setBaseUrl}
          style={{ width: "100%" }}
        />
      </div>

      <div>
        <sp-label>{t("comfy_token")}</sp-label>
        <SpTextfield
          value={token}
          password
          showToggle
          placeholder={t("comfy_placeholder_token")}
          onChange={(v) => void handleTokenChange(v)}
          style={{ width: "100%" }}
        />
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center" }}>
        <sp-button
          variant="secondary"
          disabled={isBusy}
          style={{ marginRight: "8px", marginBottom: "6px" }}
          onClick={() => void handleTestConnection()}
        >
          {t("comfy_btn_test")}
        </sp-button>
        <sp-button
          variant="secondary"
          disabled={isBusy}
          style={{ marginRight: "8px", marginBottom: "6px" }}
          onClick={() => void handleSyncWorkflows()}
        >
          {t("comfy_btn_sync")}
        </sp-button>
        <sp-button
          variant="secondary"
          disabled={isBusy}
          style={{ marginBottom: "6px" }}
          onClick={() => void handleImportJson()}
        >
          {t("comfy_btn_import")}
        </sp-button>
      </div>

      {feedback && (
        <sp-body
          role={feedback.kind === "error" ? "alert" : "status"}
          size="XS"
          style={{
            color: feedback.kind === "error" ? "#e5534b" : "#45c867",
            display: "block",
          }}
        >
          {feedback.text}
        </sp-body>
      )}

      <sp-divider />

      <div className="panel-stack">
        <sp-label>{t("comfy_workflows_title")}</sp-label>
        {records.length === 0 ? (
          <sp-body size="XS" style={{ color: "#888", display: "block" }}>
            {t("comfy_workflows_empty")}
          </sp-body>
        ) : (
          <div className="panel-stack">
            {records.map((record) => {
              const wfId = record.pkg.id;
              const preflight = preflightById[wfId];
              return (
                <div
                  key={wfId}
                  style={{
                    padding: "8px 10px",
                    background: "var(--uxp-host-widget-background-color)",
                    borderRadius: "4px",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      marginBottom: "6px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        minWidth: 0,
                        marginRight: "8px",
                      }}
                    >
                      <span
                        style={{
                          fontSize: "12px",
                          fontWeight: 500,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {record.pkg.name}
                      </span>
                      <span style={{ fontSize: "10px", color: "#888" }}>
                        {record.pkg.category} ·{" "}
                        {record.source === "synced"
                          ? t("comfy_source_synced")
                          : t("comfy_source_imported")}
                      </span>
                    </div>
                    <SpSwitch
                      checked={record.enabled}
                      onChange={(next) => void handleToggleWorkflow(wfId, next)}
                    />
                  </div>

                  <div style={{ display: "flex", alignItems: "center" }}>
                    <sp-action-button
                      size="s"
                      disabled={isBusy}
                      style={{ marginRight: "6px" }}
                      onClick={() => void handlePreflight(wfId)}
                    >
                      {t("comfy_btn_preflight")}
                    </sp-action-button>
                    <sp-action-button
                      size="s"
                      disabled={isBusy}
                      onClick={() => void handleDeleteWorkflow(wfId)}
                    >
                      {t("btn_delete")}
                    </sp-action-button>
                  </div>

                  {preflight && (
                    <sp-body
                      role={preflight.kind === "error" ? "alert" : "status"}
                      size="XS"
                      style={{
                        color:
                          preflight.kind === "error" ? "#e5534b" : "#45c867",
                        display: "block",
                        marginTop: "6px",
                      }}
                    >
                      {preflight.text}
                    </sp-body>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
