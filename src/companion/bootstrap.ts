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
    bg: "#323232",
    bgHover: "#3e3e3e",
    bgGroup: "#262626",
    widgetBg: "#1c1c1c",
    text: "#e6e6e6",
    textSec: "#a8a8a8",
    border: "#444444",
  },
  dark: {
    bg: "#535353",
    bgHover: "#606060",
    bgGroup: "#424242",
    widgetBg: "#3d3d3d",
    text: "#e8e8e8",
    textSec: "#bdbdbd",
    border: "#636363",
  },
  medium: {
    bg: "#b8b8b8",
    bgHover: "#a8a8a8",
    bgGroup: "#a6a6a6",
    widgetBg: "#c8c8c8",
    text: "#222222",
    textSec: "#464646",
    border: "#929292",
  },
  light: {
    bg: "#f0f0f0",
    bgHover: "#e2e2e2",
    bgGroup: "#e0e0e0",
    widgetBg: "#ffffff",
    text: "#1f1f1f",
    textSec: "#5c5c5c",
    border: "#cccccc",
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
  const dockBtn = document.getElementById("btn-dock");
  const banner = document.getElementById("ps-banner");
  const bannerText = document.getElementById("ps-banner-text");
  const reconnectBtn = document.getElementById("btn-reconnect");
  if (dot) {
    dot.className = status.connected
      ? "dot on"
      : status.bridgeOutdated || status.displaced
        ? "dot warn"
        : "dot";
  }
  if (dockBtn) {
    const docked = status.dockEdge === "left" || status.dockEdge === "right";
    dockBtn.classList.toggle("docked", docked);
    dockBtn.setAttribute("aria-pressed", docked ? "true" : "false");
    dockBtn.setAttribute(
      "aria-label",
      docked ? "已吸附到 Photoshop，点击取消吸附" : "吸附到 Photoshop 边缘",
    );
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
      if (bannerText) bannerText.textContent = status.error;
      else banner.textContent = status.error;
      if (reconnectBtn) reconnectBtn.hidden = !status.displaced;
      banner.hidden = false;
    } else {
      if (bannerText) bannerText.textContent = "";
      else banner.textContent = "";
      if (reconnectBtn) reconnectBtn.hidden = true;
      banner.hidden = true;
    }
  }
}

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return (el as HTMLElement).isContentEditable === true;
}

async function boot(): Promise<void> {
  const bridge = window.mygo;
  if (!bridge) {
    throw new Error("MyGo desktop bridge is unavailable");
  }

  let flushBeforeClose: (() => Promise<void>) | null = null;
  let closing = false;

  const closeBtn = document.getElementById("btn-close");
  closeBtn?.addEventListener("click", () => {
    if (closing) return;
    closing = true;
    const finish = () => {
      bridge.window?.close?.();
    };
    if (flushBeforeClose) {
      void Promise.race([
        flushBeforeClose().catch(() => {}),
        new Promise<void>((r) => setTimeout(r, 800)),
      ]).finally(finish);
    } else {
      finish();
    }
  });

  const dockBtn = document.getElementById("btn-dock");
  dockBtn?.addEventListener("click", () => {
    void bridge.call("DesktopHost.ToggleDock").catch(() => {});
  });

  const reconnectBtn = document.getElementById("btn-reconnect");
  reconnectBtn?.addEventListener("click", () => {
    void bridge.call("DesktopHost.ReconnectBridge").catch(() => {});
  });

  // Escape outside text inputs returns keyboard focus to Photoshop so PS shortcuts work immediately.
  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !isEditableElement(document.activeElement)) {
      void bridge.call("DesktopHost.FocusPhotoshop").catch(() => {});
    }
  });

  window.addEventListener("beforeunload", () => {
    if (flushBeforeClose) {
      void flushBeforeClose().catch(() => {});
    }
  });

  const init = await bridge.call<DesktopInitInfo>("DesktopHost.Init");
  installDesktopNetProxy({
    proxyBaseUrl: init.proxyBaseUrl,
    proxyToken: init.proxyToken,
  });
  installDesktopClipboard(bridge);

  const themeCtrl = installThemeShim(
    init.bridgeStatus.theme || init.psState?.theme || "dark",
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

  let syncHostLocale: ((locale?: string) => void) | null = null;

  bridge.on<DesktopBridgeStatus>("ps:status", (status) => {
    uxpCtrl.updateHostVersion(status);
    updateHeaderStatus(status);
    if (status.theme) themeCtrl.setTheme(status.theme);
    if (status.locale) syncHostLocale?.(status.locale);
    if (!status.connected) {
      psCtrl.applyFullState(null);
      psCtrl.dispatchPsEvent("close", null);
    }
  });

  bridge.on<DesktopPsEventPayload>("ps:event", (payload) => {
    if (payload.state?.theme) themeCtrl.setTheme(payload.state.theme);
    if (payload.state?.locale) syncHostLocale?.(payload.state.locale);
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
  const {
    startCompanionHostRuntime,
    flushCompanionPersistence,
    syncCompanionLocaleFromHost,
  } = await import("./host-entry");
  flushBeforeClose = flushCompanionPersistence;
  syncHostLocale = syncCompanionLocaleFromHost;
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
