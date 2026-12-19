import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Settings } from "lucide-react";
import { t } from "../../i18n";
import { rpc, useHostBridge } from "../../webview-bridge/client";
import { PsButton, PsSpinner, PsToastHost } from "../components/ui";
import {
  clearTaskAttention,
  computeTaskBadgeSummary,
  INITIAL_TASK_ATTENTION,
  reconcileTaskAttention,
  type TaskAttentionState,
} from "../utils/taskBadge";
import { EditView } from "./EditView";
import { GenerateView } from "./GenerateView";
import {
  EraseDrawingOverlay,
  EraseSelectionAdjustOverlay,
  ToolsView,
} from "./ToolsView";
import {
  SettingsPanelView,
  type ProviderFilter,
  type SettingsTab,
} from "./SettingsPanelView";
import { TaskMiniDockView, TasksTabView } from "./TaskCenterApp";

type MainTab = "edit" | "generate" | "tools" | "tasks";

export interface PendingAddRefImage {
  seq: number;
  target: "edit" | "generate";
  url: string;
  name?: string;
}

export function AiGenApp() {
  const snapshot = useHostBridge((s) => s.snapshot);
  const pendingApplyTask = useHostBridge((s) => s.pendingApplyTask);
  const [tab, setTab] = useState<MainTab>("edit");
  const [lastEditorTab, setLastEditorTab] = useState<"edit" | "generate">(
    "edit",
  );
  const [showSettings, setShowSettings] = useState(false);
  const [showPromptOptSetupModal, setShowPromptOptSetupModal] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] =
    useState<SettingsTab>("providers");
  const [settingsInitialFilter, setSettingsInitialFilter] =
    useState<ProviderFilter>("all");
  const [attention, setAttention] = useState<TaskAttentionState>(
    INITIAL_TASK_ATTENTION,
  );
  const [pendingRef, setPendingRef] = useState<PendingAddRefImage | null>(null);
  const refSeqRef = useRef(0);

  useEffect(() => {
    if (!pendingApplyTask) return;
    setShowSettings(false);
    setTab(pendingApplyTask.tabType);
    setLastEditorTab(pendingApplyTask.tabType);
  }, [pendingApplyTask]);

  const eraseState = snapshot?.eraseState;
  const overlayOpen = Boolean(
    showSettings || eraseState?.active || eraseState?.adjustingSelection,
  );
  const viewingTasksTab = !overlayOpen && tab === "tasks";

  useEffect(() => {
    if (!snapshot) return;
    setAttention((prev) =>
      reconcileTaskAttention(prev, snapshot.tasks, viewingTasksTab),
    );
  }, [snapshot, viewingTasksTab]);

  const badgeSummary = useMemo(
    () => computeTaskBadgeSummary(attention, snapshot?.tasks ?? []),
    [attention, snapshot?.tasks],
  );

  const selectTab = (next: MainTab) => {
    setTab(next);
    if (next === "edit" || next === "generate") {
      setLastEditorTab(next);
    }
    if (next === "tasks") {
      setAttention(clearTaskAttention);
    }
  };

  const openSettingsAt = useCallback(
    (
      initialTab: SettingsTab = "providers",
      initialFilter: ProviderFilter = "all",
    ) => {
      setShowPromptOptSetupModal(false);
      setSettingsInitialTab(initialTab);
      setSettingsInitialFilter(initialFilter);
      setShowSettings(true);
    },
    [],
  );

  const handleRequirePromptOptSetup = useCallback(() => {
    setShowPromptOptSetupModal(true);
  }, []);

  useEffect(() => {
    if (!showPromptOptSetupModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setShowPromptOptSetupModal(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showPromptOptSetupModal]);

  const handleUseAsReference = useCallback(
    (url: string, name?: string) => {
      const seq = ++refSeqRef.current;
      setPendingRef({ seq, target: lastEditorTab, url, name });
      setShowSettings(false);
      setTab(lastEditorTab);
    },
    [lastEditorTab],
  );

  const handleConsumePendingRef = useCallback((seq: number) => {
    setPendingRef((prev) => (prev?.seq === seq ? null : prev));
  }, []);

  useEffect(() => {
    if (
      !snapshot?.settings.comfyConfig.enabled ||
      !snapshot.settings.comfyConfig.baseUrl.trim()
    ) {
      return;
    }
    const triggerAutoSync = () => {
      void rpc("comfy.autoSync").catch(() => {});
    };
    triggerAutoSync();
    const handleVisibility = () => {
      if (!document.hidden) triggerAutoSync();
    };
    window.addEventListener("focus", triggerAutoSync);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("focus", triggerAutoSync);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [
    snapshot?.settings.comfyConfig.enabled,
    snapshot?.settings.comfyConfig.baseUrl,
  ]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void rpc("update.check", { silent: true }).catch(() => {});
    }, 8000);
    return () => clearTimeout(timer);
  }, []);

  if (!snapshot) {
    return <div className="ps-shell" />;
  }

  const miniDock =
    tab !== "tasks" ? (
      <TaskMiniDockView
        summary={badgeSummary}
        onOpenTasks={() => selectTab("tasks")}
        onDismiss={() => setAttention(clearTaskAttention)}
      />
    ) : null;

  return (
    <div className="ps-shell">
      <div
        className="ps-shell"
        style={{ display: overlayOpen ? "none" : "flex" }}
      >
        <div className="ps-tab-bar">
          <button
            type="button"
            className={`ps-tab${tab === "edit" ? " active" : ""}`}
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              selectTab("edit");
            }}
          >
            {t("tab_edit")}
          </button>
          <button
            type="button"
            className={`ps-tab${tab === "generate" ? " active" : ""}`}
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              selectTab("generate");
            }}
          >
            {t("tab_generate")}
          </button>
          <button
            type="button"
            className={`ps-tab${tab === "tools" ? " active" : ""}`}
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              selectTab("tools");
            }}
          >
            {t("tab_tools")}
          </button>
          <button
            type="button"
            className={`ps-tab ps-tab-with-badge${tab === "tasks" ? " active" : ""}`}
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              selectTab("tasks");
            }}
          >
            <span>{t("tab_tasks")}</span>
            {badgeSummary.badgeKind === "running" && (
              <span className="ps-tab-badge running">
                <PsSpinner
                  size={10}
                  strokeWidth={1.4}
                  className="ps-tab-badge-spinner"
                />
                {badgeSummary.badgeCount}
              </span>
            )}
            {badgeSummary.badgeKind === "failed" && (
              <span className="ps-tab-badge failed">
                {badgeSummary.badgeCount}
              </span>
            )}
            {badgeSummary.badgeKind === "completed" && (
              <span className="ps-tab-badge completed">
                +{badgeSummary.badgeCount}
              </span>
            )}
          </button>
          <div className="ps-tab-spacer" />
          <span style={{ position: "relative", display: "inline-flex" }}>
            <PsButton
              variant="quiet"
              title={t("title_settings")}
              onClick={() =>
                openSettingsAt(
                  snapshot.updateState?.hasActiveUpdate
                    ? "general"
                    : "providers",
                  "all",
                )
              }
            >
              <Settings size={15} />
            </PsButton>
            {snapshot.updateState?.hasActiveUpdate && (
              <span
                aria-hidden
                style={{
                  position: "absolute",
                  top: "3px",
                  right: "3px",
                  width: "6px",
                  height: "6px",
                  borderRadius: "50%",
                  background: "#09A8F7",
                  pointerEvents: "none",
                }}
              />
            )}
          </span>
        </div>

        <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: tab === "edit" ? "flex" : "none",
              flexDirection: "column",
            }}
          >
            <EditView
              snapshot={snapshot}
              active={!overlayOpen && tab === "edit"}
              pendingRefImage={
                pendingRef?.target === "edit" ? pendingRef : null
              }
              onConsumePendingRef={handleConsumePendingRef}
              onRequirePromptOptSetup={handleRequirePromptOptSetup}
              miniDock={miniDock}
            />
          </div>
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: tab === "generate" ? "flex" : "none",
              flexDirection: "column",
            }}
          >
            <GenerateView
              snapshot={snapshot}
              active={!overlayOpen && tab === "generate"}
              pendingRefImage={
                pendingRef?.target === "generate" ? pendingRef : null
              }
              onConsumePendingRef={handleConsumePendingRef}
              onRequirePromptOptSetup={handleRequirePromptOptSetup}
              miniDock={miniDock}
            />
          </div>
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: tab === "tools" ? "flex" : "none",
              flexDirection: "column",
            }}
          >
            <ToolsView
              snapshot={snapshot}
              onRequirePromptOptSetup={handleRequirePromptOptSetup}
              miniDock={miniDock}
            />
          </div>
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: tab === "tasks" ? "flex" : "none",
              flexDirection: "column",
            }}
          >
            <TasksTabView
              snapshot={snapshot}
              onUseAsReference={handleUseAsReference}
            />
          </div>
        </div>
      </div>

      {showSettings && (
        <SettingsPanelView
          snapshot={snapshot}
          initialTab={settingsInitialTab}
          initialProviderFilter={settingsInitialFilter}
          onClose={() => setShowSettings(false)}
        />
      )}

      {snapshot.eraseState.active && (
        <EraseDrawingOverlay busy={snapshot.eraseState.busy} />
      )}

      {snapshot.eraseState.adjustingSelection && (
        <EraseSelectionAdjustOverlay busy={snapshot.eraseState.busy} />
      )}

      {showPromptOptSetupModal && (
        <div
          className="ps-dialog-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="prompt-opt-setup-title"
          onClick={() => setShowPromptOptSetupModal(false)}
        >
          <div
            className="ps-dialog-card"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="ps-dialog-title" id="prompt-opt-setup-title">
              {t("prompt_opt_setup_title")}
            </div>
            <div className="ps-dialog-body">{t("prompt_opt_setup_desc")}</div>
            <div className="ps-dialog-actions">
              <PsButton
                variant="secondary"
                size="sm"
                onClick={() => setShowPromptOptSetupModal(false)}
              >
                {t("btn_cancel")}
              </PsButton>
              <PsButton
                variant="primary"
                size="sm"
                onClick={() => {
                  if (snapshot.settings.promptOptimization.recommendedCandidate) {
                    openSettingsAt("defaults", "all");
                  } else {
                    openSettingsAt("providers", "llm");
                  }
                }}
              >
                {t("prompt_opt_setup_action")}
              </PsButton>
            </div>
          </div>
        </div>
      )}

      <PsToastHost />
    </div>
  );
}
