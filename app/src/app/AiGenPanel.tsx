import { useState } from "react";
import { EditPanel } from "../features/edit/EditPanel";
import { SettingsView } from "../features/settings/SettingsView";

/**
 * Main panel root. Phase 4 increment: Edit feature + Settings (multi-provider
 * keys, language, ratio presets). Generate / Tools tabs and the task center are
 * added in later increments.
 *
 * EditPanel stays mounted while Settings is open (hidden via display) so its
 * state — selected model, prompt, results — survives the round trip.
 */
export const AiGenPanel = () => {
  const [showSettings, setShowSettings] = useState(false);

  return (
    <>
      <div style={{ display: showSettings ? "none" : "block" }}>
        <EditPanel onOpenSettings={() => setShowSettings(true)} />
      </div>
      {showSettings && <SettingsView onClose={() => setShowSettings(false)} />}
    </>
  );
};
