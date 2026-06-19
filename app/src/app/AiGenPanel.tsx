import { useState } from "react";
import { EditPanel } from "../features/edit/EditPanel";
import { SettingsView } from "../features/settings/SettingsView";
import { TaskCenter } from "../features/task-center/TaskCenter";

/**
 * Main panel root. Phase 4: Edit feature + Settings + cross-document Task
 * Center. Generate / Tools tabs are added in later increments.
 *
 * EditPanel + TaskCenter stay mounted while Settings is open (hidden via
 * display) so their state survives the round trip.
 */
export const AiGenPanel = () => {
  const [showSettings, setShowSettings] = useState(false);

  return (
    <>
      <div style={{ display: showSettings ? "none" : "block" }}>
        <EditPanel onOpenSettings={() => setShowSettings(true)} />
        <TaskCenter />
      </div>
      {showSettings && <SettingsView onClose={() => setShowSettings(false)} />}
    </>
  );
};
