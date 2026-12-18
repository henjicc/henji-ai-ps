import { useEffect, useState } from "react";
import { Settings } from "lucide-react";
import { t } from "../../i18n";
import { useHostBridge } from "../../webview-bridge/client";
import { PsButton, PsToastHost } from "../components/ui";
import { EditView } from "./EditView";
import { GenerateView } from "./GenerateView";
import {
  EraseDrawingOverlay,
  EraseSelectionAdjustOverlay,
  ToolsView,
} from "./ToolsView";
import { SettingsPanelView } from "./SettingsPanelView";
import { TaskStatusBarView } from "./TaskCenterApp";

type MainTab = "edit" | "generate" | "tools";

export function AiGenApp() {
  const snapshot = useHostBridge((s) => s.snapshot);
  const pendingApplyTask = useHostBridge((s) => s.pendingApplyTask);
  const [tab, setTab] = useState<MainTab>("edit");
  const [showSettings, setShowSettings] = useState(false);

  useEffect(() => {
    if (!pendingApplyTask) return;
    setShowSettings(false);
    setTab(pendingApplyTask.tabType);
  }, [pendingApplyTask]);

  if (!snapshot) {
    return <div className="ps-shell" />;
  }

  const { eraseState } = snapshot;
  const overlayOpen =
    showSettings || eraseState.active || eraseState.adjustingSelection;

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
              setTab("edit");
            }}
          >
            {t("tab_edit")}
          </button>
          <button
            type="button"
            className={`ps-tab${tab === "generate" ? " active" : ""}`}
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              setTab("generate");
            }}
          >
            {t("tab_generate")}
          </button>
          <button
            type="button"
            className={`ps-tab${tab === "tools" ? " active" : ""}`}
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              setTab("tools");
            }}
          >
            {t("tab_tools")}
          </button>
          <div className="ps-tab-spacer" />
          <PsButton
            variant="quiet"
            title={t("title_settings")}
            onClick={() => setShowSettings(true)}
          >
            <Settings size={15} />
          </PsButton>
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
            <EditView snapshot={snapshot} active={!overlayOpen && tab === "edit"} />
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
            <ToolsView snapshot={snapshot} />
          </div>
        </div>

        <TaskStatusBarView snapshot={snapshot} />
      </div>

      {showSettings && (
        <SettingsPanelView
          snapshot={snapshot}
          onClose={() => setShowSettings(false)}
        />
      )}

      {eraseState.active && <EraseDrawingOverlay busy={eraseState.busy} />}

      {eraseState.adjustingSelection && (
        <EraseSelectionAdjustOverlay busy={eraseState.busy} />
      )}

      <PsToastHost />
    </div>
  );
}
