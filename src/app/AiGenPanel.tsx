import { useEffect, useState } from "react";
import { Settings } from "lucide-react";
import { UXPIcon } from "../shared/components/UXPIcon";
import { t } from "../i18n";
import { hydrateComfyUiWorkflows } from "../infrastructure/comfyui";
import { EditPanel } from "../features/edit/EditPanel";
import { GeneratePanel } from "../features/generate/GeneratePanel";
import { ToolsPanel } from "../features/tools/ToolsPanel";
import { SettingsView } from "../features/settings/SettingsView";
import { TaskStatusBar } from "../features/task-center/TaskCenter";
import { showTaskCenterPanel } from "../features/task-center/open-task-center";
import { EraseDrawingView } from "../features/tools/erase/EraseDrawingView";
import { EraseSelectionAdjustView } from "../features/tools/erase/EraseSelectionAdjustView";
import { useEraseStore } from "../store/erase-store";

type Tab = "edit" | "generate" | "tools";

/**
 * Main panel root: Edit / Generate tabs + cross-document Task Center, with
 * Settings and the erase full-page drawing mode as overlays. The main tree
 * stays mounted (hidden via display, never unmounted) so its state — e.g.
 * the Tools tab's selected tool — survives switching in and out of those
 * overlays.
 */
export const AiGenPanel = () => {
  const [tab, setTab] = useState<Tab>("edit");
  const [showSettings, setShowSettings] = useState(false);
  const eraseDrawingActive = useEraseStore((s) => s.active);
  const eraseAdjustingSelection = useEraseStore((s) => s.adjustingSelection);

  useEffect(() => {
    void hydrateComfyUiWorkflows();
  }, []);

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        overflow: "hidden",
        position: "relative",
      }}
    >
      <div
        style={{
          display:
            showSettings || eraseDrawingActive || eraseAdjustingSelection
              ? "none"
              : "flex",
          flexDirection: "column",
          flex: 1,
          overflow: "hidden",
        }}
      >
        <div
          className="tab-header"
          style={{ display: "flex", alignItems: "center" }}
        >
          <div
            className={"sp-tab" + (tab === "edit" ? " selected" : "")}
            onClick={() => setTab("edit")}
          >
            <sp-label>{t("tab_edit")}</sp-label>
          </div>
          <div
            className={"sp-tab" + (tab === "generate" ? " selected" : "")}
            onClick={() => setTab("generate")}
          >
            <sp-label>{t("tab_generate")}</sp-label>
          </div>
          <div
            className={"sp-tab" + (tab === "tools" ? " selected" : "")}
            onClick={() => setTab("tools")}
          >
            <sp-label>{t("tab_tools")}</sp-label>
          </div>
          <div style={{ flex: 1 }} />
          <sp-action-button
            quiet
            onClick={() => setShowSettings(true)}
            title={t("title_settings")}
          >
            <UXPIcon icon={Settings} size={16} />
          </sp-action-button>
        </div>

        {/* position:relative + absolute children gives each tab panel a
            definite bounded height, which is required for the inner
            panel-scroll-area + pinned-button layout to work correctly. */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "hidden",
            position: "relative",
          }}
        >
          <div
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              display: tab === "edit" ? "flex" : "none",
              flexDirection: "column",
            }}
          >
            <EditPanel />
          </div>
          <div
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              display: tab === "generate" ? "flex" : "none",
              flexDirection: "column",
            }}
          >
            <GeneratePanel />
          </div>
          <div
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              display: tab === "tools" ? "block" : "none",
              overflowY: "auto",
            }}
          >
            <ToolsPanel />
          </div>
        </div>

        <TaskStatusBar onOpen={() => void showTaskCenterPanel()} />
      </div>

      {showSettings && (
        <div className="panel-scroll-area" style={{ flex: 1, minHeight: 0 }}>
          <SettingsView onClose={() => setShowSettings(false)} />
        </div>
      )}

      {eraseDrawingActive && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
          }}
        >
          <EraseDrawingView />
        </div>
      )}

      {eraseAdjustingSelection && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
          }}
        >
          <EraseSelectionAdjustView />
        </div>
      )}
    </div>
  );
};
