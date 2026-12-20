import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Settings } from "lucide-react";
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
  const [manualOnboardingOpen, setManualOnboardingOpen] = useState(false);
  const [localOnboardingDismissed, setLocalOnboardingDismissed] =
    useState(false);
  const [snoozedUpdateVersion, setSnoozedUpdateVersion] = useState<
    string | null
  >(null);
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
    setManualOnboardingOpen(false);
    setTab(pendingApplyTask.tabType);
    setLastEditorTab(pendingApplyTask.tabType);
  }, [pendingApplyTask]);

  const eraseState = snapshot?.eraseState;
  const overlayOpen = Boolean(
    showSettings || eraseState?.active || eraseState?.adjustingSelection,
  );
  const showOnboardingView = Boolean(
    snapshot &&
      !overlayOpen &&
      (manualOnboardingOpen ||
        (!localOnboardingDismissed &&
          !snapshot.onboardingDismissed &&
          !snapshot.hasAnyConfiguredEngine)),
  );
  const viewingTasksTab = !overlayOpen && !showOnboardingView && tab === "tasks";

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

  const handleDismissOnboarding = useCallback(() => {
    setManualOnboardingOpen(false);
    setLocalOnboardingDismissed(true);
    void rpc("onboarding.dismiss").catch(() => {});
  }, []);

  const selectTab = (next: MainTab) => {
    if (showOnboardingView) {
      handleDismissOnboarding();
    }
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

  const handleOpenOnboardingFromSettings = useCallback(() => {
    setShowSettings(false);
    setManualOnboardingOpen(true);
  }, []);

  const latestUpdateVersion = snapshot?.updateState?.latestVersion ?? null;
  const showUpdatePopupModal = Boolean(
    snapshot &&
      !showSettings &&
      !showOnboardingView &&
      !showPromptOptSetupModal &&
      !eraseState?.active &&
      !eraseState?.adjustingSelection &&
      latestUpdateVersion &&
      snoozedUpdateVersion !== latestUpdateVersion &&
      snapshot.updateState?.hasActiveUpdate,
  );

  useEffect(() => {
    if (!showPromptOptSetupModal && !showOnboardingView && !showUpdatePopupModal) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Do not steal Escape when a higher-z-index lightbox is open above dialogs.
      if (document.querySelector(".ps-lightbox-backdrop")) return;
      if (showPromptOptSetupModal) setShowPromptOptSetupModal(false);
      else if (showUpdatePopupModal)
        setSnoozedUpdateVersion(latestUpdateVersion);
      else if (showOnboardingView) handleDismissOnboarding();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    handleDismissOnboarding,
    latestUpdateVersion,
    showOnboardingView,
    showPromptOptSetupModal,
    showUpdatePopupModal,
  ]);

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
                  background: "var(--ps-accent)",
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
              active={!overlayOpen && !showOnboardingView && tab === "edit"}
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
              active={!overlayOpen && !showOnboardingView && tab === "generate"}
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
              active={!overlayOpen && !showOnboardingView && tab === "tools"}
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

          {showOnboardingView && (
            <div className="ps-onboarding-empty">
              <div className="ps-onboarding-hero">
                <div className="ps-onboarding-brand" aria-hidden>
                  <svg viewBox="0 0 760 880" width={24} height={24}>
                    <path
                      fill="#09A8F7"
                      d="M140,662 L218,740 L535,740 L455,660 L251,660 L220,629 L220,251 L251,220 L455,220 L535,140 L218,140 L140,218 Z M160,880 L760,880 L680,800 L193,800 L80,687 L80,193 L193,80 L680,80 L760,0 L160,0 L0,160 L0,720 Z M620,740 L733,740 L433,440 L733,140 L620,140 L320,440 Z"
                    />
                  </svg>
                </div>
                <div>
                  <div className="ps-onboarding-title">
                    {t("onboarding_title")}
                  </div>
                  <div className="ps-onboarding-sub">
                    {t("onboarding_subtitle")}
                  </div>
                </div>
              </div>

              <div className="ps-onboarding-entries">
                <button
                  type="button"
                  className="ps-onboarding-entry is-accent"
                  onClick={() => {
                    handleDismissOnboarding();
                    openSettingsAt("providers", "image");
                  }}
                >
                  <span className="ps-onboarding-icon-tile cloud" aria-hidden>
                    <svg viewBox="0 0 28 28" width={22} height={22}>
                      <path
                        d="M8.5 19.5h11a4 4 0 0 0 .5-7.95 5.8 5.8 0 0 0-11.05-1.55 4.5 4.5 0 0 0-.45 9.5Z"
                        fill="none"
                        stroke="#3B9EFF"
                        strokeWidth="1.9"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                      <path
                        d="M14.2 12.2l-1.5 3h2.4l-1.3 2.8"
                        fill="none"
                        stroke="#09A8F7"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </span>
                  <span className="ps-onboarding-entry-text">
                    <span className="ps-onboarding-entry-title">
                      {t("onboarding_cloud_title")}
                    </span>
                    <span className="ps-onboarding-entry-desc">
                      {t("onboarding_cloud_desc")}
                    </span>
                  </span>
                  <ChevronRight
                    size={14}
                    className="ps-onboarding-entry-arrow"
                  />
                </button>

                <button
                  type="button"
                  className="ps-onboarding-entry"
                  onClick={() => {
                    handleDismissOnboarding();
                    openSettingsAt("providers", "local");
                  }}
                >
                  <span className="ps-onboarding-icon-tile comfy" aria-hidden>
                    <svg viewBox="0 0 28 28" width={22} height={22}>
                      <rect
                        x="4.5"
                        y="6.5"
                        width="7.5"
                        height="5.8"
                        rx="1.6"
                        fill="none"
                        stroke="#09A8F7"
                        strokeWidth="1.7"
                      />
                      <rect
                        x="4.5"
                        y="15.7"
                        width="7.5"
                        height="5.8"
                        rx="1.6"
                        fill="none"
                        stroke="#5DA9F6"
                        strokeWidth="1.7"
                      />
                      <rect
                        x="16.2"
                        y="10.8"
                        width="7.3"
                        height="6.4"
                        rx="1.8"
                        fill="none"
                        stroke="#45C867"
                        strokeWidth="1.7"
                      />
                      <path
                        d="M12 9.4 C14.2 9.4 14.2 13 16.2 13 M12 18.6 C14.2 18.6 14.2 15 16.2 15"
                        fill="none"
                        stroke="#8CA0B5"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                      />
                    </svg>
                  </span>
                  <span className="ps-onboarding-entry-text">
                    <span className="ps-onboarding-entry-title">
                      {t("onboarding_local_title")}
                    </span>
                    <span className="ps-onboarding-entry-desc">
                      {t("onboarding_local_desc")}
                    </span>
                  </span>
                  <ChevronRight
                    size={14}
                    className="ps-onboarding-entry-arrow"
                  />
                </button>
              </div>

              <div className="ps-onboarding-footer">
                <button
                  type="button"
                  className="ps-onboarding-link"
                  onClick={() =>
                    void rpc("app.openExternal", {
                      url: snapshot.updateState.downloadUrl,
                    }).catch(() => {})
                  }
                >
                  {t("onboarding_installer_action")}
                </button>
                <span className="ps-onboarding-sep" aria-hidden>
                  ·
                </span>
                <button
                  type="button"
                  className="ps-onboarding-link"
                  onClick={handleDismissOnboarding}
                >
                  {t("onboarding_btn_later")}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {showSettings && (
        <SettingsPanelView
          snapshot={snapshot}
          initialTab={settingsInitialTab}
          initialProviderFilter={settingsInitialFilter}
          onClose={() => setShowSettings(false)}
          onOpenOnboarding={handleOpenOnboardingFromSettings}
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

      {showUpdatePopupModal && snapshot.updateState.latestVersion && (
        <div
          className="ps-dialog-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="update-popup-title"
          onClick={() =>
            setSnoozedUpdateVersion(snapshot.updateState.latestVersion)
          }
        >
          <div
            className="ps-dialog-card"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="ps-dialog-title" id="update-popup-title">
              {t("update_popup_title", {
                version: snapshot.updateState.latestVersion,
              })}
            </div>
            <div className="ps-dialog-body">{t("update_popup_hint")}</div>
            {snapshot.updateState.notes.trim() && (
              <div className="ps-update-notes-box">
                {snapshot.updateState.notes.trim().slice(0, 400)}
              </div>
            )}
            <div className="ps-dialog-actions">
              <PsButton
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSnoozedUpdateVersion(snapshot.updateState.latestVersion);
                  void rpc("update.ignoreVersion", {
                    version: snapshot.updateState.latestVersion,
                  }).catch(() => {});
                }}
              >
                {t("update_btn_ignore")}
              </PsButton>
              <PsButton
                variant="secondary"
                size="sm"
                onClick={() =>
                  setSnoozedUpdateVersion(snapshot.updateState.latestVersion)
                }
              >
                {t("update_popup_btn_later")}
              </PsButton>
              <PsButton
                variant="primary"
                size="sm"
                onClick={() => {
                  setSnoozedUpdateVersion(snapshot.updateState.latestVersion);
                  void rpc("app.openExternal", {
                    url: snapshot.updateState.downloadUrl,
                  }).catch(() => {});
                }}
              >
                {t("update_popup_btn_download")}
              </PsButton>
            </div>
          </div>
        </div>
      )}

      <PsToastHost />
    </div>
  );
}
