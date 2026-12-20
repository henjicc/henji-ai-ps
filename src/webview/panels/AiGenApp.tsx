import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Settings } from "lucide-react";
import { t } from "../../i18n";
import { rpc, useHostBridge } from "../../webview-bridge/client";
import { PsButton, PsSpinner, PsToastHost } from "../components/ui";
import {
  OnboardingCoachmark,
  type CoachmarkPreferredPlacement,
} from "../components/OnboardingCoachmark";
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
type OnboardingTourFlow = "cloud" | "local";

interface OnboardingTourState {
  flow: OnboardingTourFlow;
  step: 0 | 1 | 2;
}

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
  const [settingsInitialProviderId, setSettingsInitialProviderId] = useState<
    string | null
  >(null);
  const [settingsSelectedProviderId, setSettingsSelectedProviderId] = useState<
    string | null
  >(null);
  const [settingsNavNonce, setSettingsNavNonce] = useState(0);
  const [tour, setTour] = useState<OnboardingTourState | null>(null);
  const [attention, setAttention] = useState<TaskAttentionState>(
    INITIAL_TASK_ATTENTION,
  );
  const [pendingRef, setPendingRef] = useState<PendingAddRefImage | null>(null);
  const refSeqRef = useRef(0);

  useEffect(() => {
    if (!pendingApplyTask) return;
    setShowSettings(false);
    setSettingsSelectedProviderId(null);
    setTour(null);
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
    if (tour && next !== "edit" && next !== "generate") {
      setTour(null);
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
      tourFlow: OnboardingTourFlow | null = null,
    ) => {
      const targetProviderId = tourFlow === "local" ? "comfyui" : null;
      setShowPromptOptSetupModal(false);
      setSettingsInitialTab(initialTab);
      setSettingsInitialFilter(initialFilter);
      setSettingsInitialProviderId(targetProviderId);
      setSettingsSelectedProviderId(targetProviderId);
      setSettingsNavNonce((n) => n + 1);
      setTour(tourFlow ? { flow: tourFlow, step: 0 } : null);
      setShowSettings(true);
    },
    [],
  );

  const handleRequirePromptOptSetup = useCallback(() => {
    setShowPromptOptSetupModal(true);
  }, []);

  const handleOpenOnboardingFromSettings = useCallback(() => {
    setShowSettings(false);
    setSettingsSelectedProviderId(null);
    setTour(null);
    setManualOnboardingOpen(true);
  }, []);

  const handleSettingsClose = useCallback(() => {
    setShowSettings(false);
    setSettingsSelectedProviderId(null);
    if (tour && tour.step === 1) {
      setTab("edit");
      setLastEditorTab("edit");
      setTour({ flow: tour.flow, step: 2 });
    } else if (tour) {
      setTour(null);
    }
  }, [tour]);

  const handleSettingsSelectedProviderChange = useCallback(
    (providerId: string | null) => {
      setSettingsSelectedProviderId(providerId);
      if (providerId && providerId !== "comfyui") {
        setTour((prev) =>
          prev && prev.flow === "cloud" && prev.step === 0
            ? { flow: "cloud", step: 1 }
            : prev,
        );
      }
    },
    [],
  );

  const handleComfyTestSuccess = useCallback(() => {
    setTour((prev) =>
      prev && prev.flow === "local" && prev.step === 0
        ? { flow: "local", step: 1 }
        : prev,
    );
  }, []);

  const handleSettingsTabUserSwitch = useCallback((nextTab: SettingsTab) => {
    if (nextTab !== "providers") {
      setTour(null);
    }
  }, []);

  const handleTourPrev = useCallback(() => {
    if (!tour) return;
    if (tour.step === 0) {
      setShowSettings(false);
      setSettingsSelectedProviderId(null);
      setTour(null);
      setManualOnboardingOpen(true);
      return;
    }
    const isLocal = tour.flow === "local";
    const targetProviderId = isLocal ? "comfyui" : null;
    setSettingsInitialTab("providers");
    setSettingsInitialFilter(isLocal ? "local" : "image");
    setSettingsInitialProviderId(targetProviderId);
    setSettingsSelectedProviderId(targetProviderId);
    setSettingsNavNonce((n) => n + 1);
    setShowSettings(true);
    setTour({
      flow: tour.flow,
      step: tour.step === 2 ? 1 : 0,
    });
  }, [tour]);

  const handleTourNext = useCallback(() => {
    if (!tour) return;
    if (tour.step === 0) {
      if (tour.flow === "local" && settingsSelectedProviderId !== "comfyui") {
        setSettingsInitialTab("providers");
        setSettingsInitialFilter("local");
        setSettingsInitialProviderId("comfyui");
        setSettingsSelectedProviderId("comfyui");
        setSettingsNavNonce((n) => n + 1);
        setShowSettings(true);
      }
      setTour({ flow: tour.flow, step: 1 });
      return;
    }
    if (tour.step === 1) {
      setShowSettings(false);
      setSettingsSelectedProviderId(null);
      setTab("edit");
      setLastEditorTab("edit");
      setTour({ flow: tour.flow, step: 2 });
      return;
    }
    setTour(null);
  }, [settingsSelectedProviderId, tour]);

  const handleTourClose = useCallback(() => {
    setTour(null);
  }, []);

  const latestUpdateVersion = snapshot?.updateState?.latestVersion ?? null;
  const showUpdatePopupModal = Boolean(
    snapshot &&
      !showSettings &&
      !showOnboardingView &&
      !tour &&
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

  const hasSnapshot = snapshot !== null;
  const comfyEnabled = snapshot?.settings.comfyConfig.enabled ?? false;
  const comfyBaseUrl = snapshot?.settings.comfyConfig.baseUrl ?? "";

  useEffect(() => {
    if (!hasSnapshot) return;
    const triggerAutoSync = () => {
      void rpc("comfy.autoSync").catch(() => {});
    };
    if (comfyEnabled && comfyBaseUrl.trim()) {
      triggerAutoSync();
    }
    const handleVisibility = () => {
      if (!document.hidden) triggerAutoSync();
    };
    window.addEventListener("focus", triggerAutoSync);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("focus", triggerAutoSync);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [hasSnapshot, comfyEnabled, comfyBaseUrl]);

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

  const activeCoachmark: {
    stepKey: string;
    stepIndex: number;
    totalSteps: number;
    targets: readonly string[];
    message: string;
    prevLabel: string;
    nextLabel: string;
    preferredPlacement: CoachmarkPreferredPlacement;
  } | null = (() => {
    if (
      !tour ||
      showOnboardingView ||
      showPromptOptSetupModal ||
      eraseState?.active ||
      eraseState?.adjustingSelection
    ) {
      return null;
    }

    if (tour.flow === "cloud") {
      if (tour.step === 0) {
        return {
          stepKey: "cloud-0",
          stepIndex: 0,
          totalSteps: 3,
          targets: ["cloud-first-provider", "settings-providers-scroll"],
          message: t("onboarding_tour_cloud_1"),
          prevLabel: t("onboarding_tour_back_guide"),
          nextLabel: t("onboarding_tour_next"),
          preferredPlacement: "bottom",
        };
      }
      if (tour.step === 1) {
        const inCloudDetail = Boolean(
          showSettings &&
            settingsSelectedProviderId &&
            settingsSelectedProviderId !== "comfyui",
        );
        if (inCloudDetail) {
          return {
            stepKey: "cloud-1-detail",
            stepIndex: 1,
            totalSteps: 3,
            targets: ["provider-api-key"],
            message: t("onboarding_tour_cloud_2_detail"),
            prevLabel: t("onboarding_tour_prev"),
            nextLabel: t("onboarding_tour_next"),
            preferredPlacement: "bottom",
          };
        }
        return {
          stepKey: "cloud-1-close",
          stepIndex: 1,
          totalSteps: 3,
          targets: ["settings-close"],
          message: t("onboarding_tour_cloud_2_close"),
          prevLabel: t("onboarding_tour_prev"),
          nextLabel: t("onboarding_tour_next"),
          preferredPlacement: "bottom",
        };
      }
      return {
        stepKey: "cloud-2",
        stepIndex: 2,
        totalSteps: 3,
        targets: ["main-generate-btn", "main-model-select"],
        message: t("onboarding_tour_cloud_3"),
        prevLabel: t("onboarding_tour_prev"),
        nextLabel: t("onboarding_tour_done"),
        preferredPlacement: "top",
      };
    }

    if (tour.step === 0) {
      return {
        stepKey: "local-0",
        stepIndex: 0,
        totalSteps: 3,
        targets: ["comfy-test-btn", "comfy-server-url", "settings-close"],
        message: t("onboarding_tour_local_1"),
        prevLabel: t("onboarding_tour_back_guide"),
        nextLabel: t("onboarding_tour_next"),
        preferredPlacement: "bottom",
      };
    }
    if (tour.step === 1) {
      return {
        stepKey: "local-1",
        stepIndex: 1,
        totalSteps: 3,
        targets: ["comfy-sync-btn", "settings-close"],
        message: t("onboarding_tour_local_2"),
        prevLabel: t("onboarding_tour_prev"),
        nextLabel: t("onboarding_tour_next"),
        preferredPlacement: "bottom",
      };
    }
    return {
      stepKey: "local-2",
      stepIndex: 2,
      totalSteps: 3,
      targets: ["main-model-select", "main-generate-btn"],
      message: t("onboarding_tour_local_3"),
      prevLabel: t("onboarding_tour_prev"),
      nextLabel: t("onboarding_tour_done"),
      preferredPlacement: "bottom",
    };
  })();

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
                    openSettingsAt("providers", "image", "cloud");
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
                    openSettingsAt("providers", "local", "local");
                  }}
                >
                  <span className="ps-onboarding-icon-tile comfy" aria-hidden>
                    <svg viewBox="0 0 24 24" width={20} height={20} fillRule="evenodd">
                      <g transform="translate(2.929 2.344) scale(0.8046)">
                        <path
                          fillRule="evenodd"
                          fill="currentColor"
                          d="M5.485 23.76c-.568 0-1.026-.207-1.325-.598-.307-.402-.387-.964-.22-1.54l.672-2.315a.605.605 0 00-.1-.536.622.622 0 00-.494-.243H2.085c-.568 0-1.026-.207-1.325-.598-.307-.403-.387-.964-.22-1.54l2.31-7.917.255-.87c.343-1.18 1.592-2.14 2.786-2.14h2.313c.276 0 .519-.18.595-.442l.764-2.633C9.906 1.208 11.155.249 12.35.249l4.945-.008h3.62c.568 0 1.027.206 1.325.597.307.402.387.964.22 1.54l-1.035 3.566c-.343 1.178-1.593 2.137-2.787 2.137l-4.956.01H11.37a.618.618 0 00-.594.441l-1.928 6.604a.605.605 0 00.1.537c.118.153.3.243.495.243l3.275-.006h3.61c.568 0 1.026.206 1.325.598.307.402.387.964.22 1.54l-1.036 3.565c-.342 1.179-1.592 2.138-2.786 2.138l-4.957.01h-3.61z"
                        />
                      </g>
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
          initialSelectedProviderId={settingsInitialProviderId}
          navigationNonce={settingsNavNonce}
          onClose={handleSettingsClose}
          onOpenOnboarding={handleOpenOnboardingFromSettings}
          onSelectedProviderChange={handleSettingsSelectedProviderChange}
          onComfyTestSuccess={handleComfyTestSuccess}
          onSettingsTabUserSwitch={handleSettingsTabUserSwitch}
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

      {activeCoachmark && (
        <OnboardingCoachmark
          stepKey={activeCoachmark.stepKey}
          stepIndex={activeCoachmark.stepIndex}
          totalSteps={activeCoachmark.totalSteps}
          targets={activeCoachmark.targets}
          message={activeCoachmark.message}
          prevLabel={activeCoachmark.prevLabel}
          nextLabel={activeCoachmark.nextLabel}
          preferredPlacement={activeCoachmark.preferredPlacement}
          onPrev={handleTourPrev}
          onNext={handleTourNext}
          onClose={handleTourClose}
        />
      )}

      <PsToastHost />
    </div>
  );
}
