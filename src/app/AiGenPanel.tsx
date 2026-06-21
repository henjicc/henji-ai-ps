import { useState } from "react";
import { Settings } from "lucide-react";
import { UXPIcon } from "../shared/components/UXPIcon";
import { t } from "../i18n";
import { EditPanel } from "../features/edit/EditPanel";
import { GeneratePanel } from "../features/generate/GeneratePanel";
import { ToolsPanel } from "../features/tools/ToolsPanel";
import { SettingsView } from "../features/settings/SettingsView";
import { TaskCenter } from "../features/task-center/TaskCenter";

type Tab = "edit" | "generate" | "tools";

/**
 * Main panel root: Edit / Generate tabs + cross-document Task Center, with
 * Settings as an overlay. All views stay mounted (hidden via display) so their
 * state survives tab/settings switches.
 */
export const AiGenPanel = () => {
  const [tab, setTab] = useState<Tab>("edit");
  const [showSettings, setShowSettings] = useState(false);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div
        style={{
          display: showSettings ? "none" : "flex",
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

        <div className="panel-scroll-area">
          <div
            style={{ display: tab === "edit" ? "block" : "none", height: "100%" }}
          >
            <EditPanel />
          </div>
          <div
            style={{
              display: tab === "generate" ? "block" : "none",
              height: "100%",
            }}
          >
            <GeneratePanel />
          </div>
          <div style={{ display: tab === "tools" ? "block" : "none" }}>
            <ToolsPanel />
          </div>
        </div>

        <TaskCenter />
      </div>

      {showSettings && (
        <div className="panel-scroll-area" style={{ flex: 1, minHeight: 0 }}>
          <SettingsView onClose={() => setShowSettings(false)} />
        </div>
      )}
    </div>
  );
};
