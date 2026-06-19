import { AiGenPanel } from "./app/AiGenPanel";
import { ModelManagerPanel } from "./app/ModelManagerPanel";
import { useAppStore } from "./store/app-store";

// Panel entrypoint ids. These MUST match the ids declared in uxp.config.ts and
// the original plugin so Photoshop recognizes this as the same plugin.
const AI_GEN_PANEL = "ai-gen-panel";
const MODEL_MANAGER_PANEL = "model-manager-panel";

/**
 * Root component. Bolt mounts a single React tree into #app; each UXP panel is
 * rendered as a sibling <uxp-panel> element and Photoshop shows the one whose
 * panelid matches the active entrypoint.
 */
export const App = () => {
  // Subscribe to language so a switch re-renders the whole tree (re-runs t()).
  useAppStore((s) => s.language);

  return (
    <>
      <uxp-panel panelid={AI_GEN_PANEL}>
        <AiGenPanel />
      </uxp-panel>

      <uxp-panel panelid={MODEL_MANAGER_PANEL}>
        <ModelManagerPanel />
      </uxp-panel>
    </>
  );
};
