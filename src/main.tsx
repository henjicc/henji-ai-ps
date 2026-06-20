import { createPortal } from "react-dom";

import { AiGenPanel } from "./app/AiGenPanel";
import { ModelManagerPanel } from "./app/ModelManagerPanel";
import { useAppStore } from "./store/app-store";

/**
 * Root component. The <uxp-panel> elements are static markup in index.html
 * (so UXP can discover them the instant the HTML parses, not after the whole
 * app bundle has loaded/executed — see index.tsx for why that ordering
 * matters). React only portals content into them, it never creates them.
 */
export const App = ({
  aiGenPanelNode,
  modelManagerPanelNode,
}: {
  aiGenPanelNode: Element;
  modelManagerPanelNode: Element;
}) => {
  // Subscribe to language so a switch re-renders the whole tree (re-runs t()).
  useAppStore((s) => s.language);

  return (
    <>
      {createPortal(<AiGenPanel />, aiGenPanelNode)}
      {createPortal(<ModelManagerPanel />, modelManagerPanelNode)}
    </>
  );
};
