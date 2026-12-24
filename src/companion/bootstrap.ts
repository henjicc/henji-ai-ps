import { installDesktopNetProxy } from "./net-proxy";
import { createDesktopPhotoshop } from "./ps-shim";
import type {
  DesktopBridgeStatus,
  DesktopInitInfo,
  DesktopPsEventPayload,
  MyGoBridge,
} from "./types";
import { createDesktopUxpAndOs, installDesktopClipboard } from "./uxp-shim";

declare global {
  interface Window {
    mygo?: MyGoBridge;
  }
}

type ThemeName = "darkest" | "dark" | "medium" | "light";

const THEME_PALETTES: Record<
  ThemeName,
  {
    bg: string;
    bgHover: string;
    bgGroup: string;
    widgetBg: string;
    text: string;
    textSec: string;
    border: string;
  }
> = {
  darkest: {
    bg: "#262626",
    bgHover: "#333333",
    bgGroup: "#1e1e1e",
    widgetBg: "#1b1b1b",
    text: "#e6e6e6",
    textSec: "#a0a0a0",
    border: "#3c3c3c",
  },
  dark: {
    bg: "#383838",
    bgHover: "#454545",
    bgGroup: "#2f2f2f",
    widgetBg: "#2a2a2a",
    text: "#ebebeb",
    textSec: "#b2b2b2",
    border: "#4c4c4c",
  },
  medium: {
    bg: "#b8b8b8",
    bgHover: "#a8a8a8",
    bgGroup: "#c4c4c4",
    widgetBg: "#d4d4d4",
    text: "#222222",
    textSec: "#555555",
    border: "#9a9a9a",
  },
  light: {
    bg: "#f0f0f0",
    bgHover: "#e2e2e2",
    bgGroup: "#e6e6e6",
    widgetBg: "#ffffff",
    text: "#1f1f1f",
    textSec: "#666666",
    border: "#cfcfcf",
  },
};

function installThemeShim(initialTheme: ThemeName) {
  let current: ThemeName = initialTheme;
  const listeners = new Set<() => void>();

  const applyCssVars = (theme: ThemeName) => {
    const p = THEME_PALETTES[theme] ?? THEME_PALETTES.darkest;
    const root = document.documentElement;
    root.setAttribute("data-companion-theme", theme);
    root.style.setProperty("--uxp-host-background-color", p.bg);
    root.style.setProperty("--uxp-host-background-color-hover", p.bgHover);
    root.style.setProperty("--uxp-host-background-color-group", p.bgGroup);
    root.style.setProperty("--uxp-host-widget-background-color", p.widgetBg);
    root.style.setProperty("--uxp-host-text-color", p.text);
    root.style.setProperty("--uxp-host-text-color-secondary", p.textSec);
    root.style.setProperty("--uxp-host-border-color", p.border);
  };

  applyCssVars(current);
  (document as unknown as { theme?: unknown }).theme = {
    getCurrent: () => current,
    onUpdated: {
      addListener: (cb: () => void) => listeners.add(cb),
      removeListener: (cb: () => void) => listeners.delete(cb),
    },
  };

  return {
    setTheme(next?: string) {
      const normalized: ThemeName =
        next === "darkest" ||
        next === "dark" ||
        next === "medium" ||
        next === "light"
          ? next
          : current;
      if (normalized === current) return;
      current = normalized;
      applyCssVars(current);
      for (const cb of listeners) cb();
    },
  };
}

function updateHeaderStatus(status: DesktopBridgeStatus): void {
  const dot = document.getElementById("ps-dot");
  const label = document.getElementById("ps-status");
  const banner = document.getElementById("ps-banner");
  if (dot) {
    dot.className = status.connected
      ? "dot on"
      : status.bridgeOutdated || status.displaced
        ? "dot warn"
        : "dot";
  }
  if (label) {
    if (status.connected) {
      label.textContent = status.psVersion ? `PS ${status.psVersion}` : "已连接";
    } else if (status.bridgeOutdated) {
      label.textContent = "桥版本过旧";
    } else if (status.displaced) {
      label.textContent = "连接已接管";
    } else {
      label.textContent = "等待 Photoshop";
    }
  }
  if (banner) {
    if (status.error) {
      banner.textContent = status.error;
      banner.hidden = false;
    } else {
      banner.textContent = "";
      banner.hidden = true;
    }
  }
}

async function boot(): Promise<void> {
  const bridge = window.mygo;
  if (!bridge) {
    throw new Error("MyGo desktop bridge is unavailable");
  }

  const closeBtn = document.getElementById("btn-close");
  closeBtn?.addEventListener("click", () => {
    bridge.window?.close?.();
  });

  const init = await bridge.call<DesktopInitInfo>("DesktopHost.Init");
  installDesktopNetProxy({
    proxyBaseUrl: init.proxyBaseUrl,
    proxyToken: init.proxyToken,
  });
  installDesktopClipboard(bridge);

  const themeCtrl = installThemeShim(
    init.bridgeStatus.theme || init.psState?.theme || "darkest",
  );
  updateHeaderStatus(init.bridgeStatus);

  const uxpCtrl = createDesktopUxpAndOs(bridge, init);
  const psCtrl = createDesktopPhotoshop(bridge, init.psState);

  (
    globalThis as typeof globalThis & { __HENJI_DESKTOP_HOST__?: unknown }
  ).__HENJI_DESKTOP_HOST__ = {
    uxp: uxpCtrl.uxp,
    os: uxpCtrl.os,
    photoshop: psCtrl.photoshop,
  };

  bridge.on<DesktopBridgeStatus>("ps:status", (status) => {
    uxpCtrl.updateHostVersion(status);
    updateHeaderStatus(status);
    if (status.theme) themeCtrl.setTheme(status.theme);
    if (!status.connected) {
      psCtrl.applyFullState(null);
      psCtrl.dispatchPsEvent("close", null);
    }
  });

  bridge.on<DesktopPsEventPayload>("ps:event", (payload) => {
    if (payload.state?.theme) themeCtrl.setTheme(payload.state.theme);
    psCtrl.dispatchPsEvent(payload.event, payload.state, payload.descriptor);
  });

  const iframe = document.getElementById(
    "wv-ai-gen-panel",
  ) as HTMLIFrameElement | null;
  if (!iframe) {
    throw new Error("Missing #wv-ai-gen-panel iframe");
  }

  // Dynamically import the host runtime AFTER __HENJI_DESKTOP_HOST__ is installed
  // so `src/globals.ts` and `src/photoshop/host.ts` bind to our desktop shims!
  const { startCompanionHostRuntime } = await import("./host-entry");
  await startCompanionHostRuntime(iframe);
  iframe.src = "./webview-ui/ai-gen-panel.html";
}

void boot().catch((err) => {
  console.error("[Companion] boot failed:", err);
  const banner = document.getElementById("ps-banner");
  if (banner) {
    banner.textContent = err instanceof Error ? err.message : String(err);
    banner.hidden = false;
  }
});
