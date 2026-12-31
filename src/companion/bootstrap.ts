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
  const banner = document.getElementById("ps-banner");
  const bannerText = document.getElementById("ps-banner-text");
  const reconnectBtn = document.getElementById("btn-reconnect");
  if (typeof status.collapsed === "boolean") {
    if (!status.collapsed) {
      document.documentElement.classList.remove("expanding");
      document.body.classList.remove("expanding");
    }
    document.documentElement.classList.toggle("collapsed", status.collapsed);
    document.body.classList.toggle("collapsed", status.collapsed);
  }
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

const NON_TEXT_INPUT_TYPES = new Set([
  "checkbox",
  "radio",
  "range",
  "button",
  "submit",
  "reset",
  "color",
  "file",
  "hidden",
  "image",
]);

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag === "TEXTAREA") {
    const ta = el as HTMLTextAreaElement;
    return !ta.disabled && !ta.readOnly;
  }
  if (tag === "INPUT") {
    const inp = el as HTMLInputElement;
    return (
      !inp.disabled &&
      !inp.readOnly &&
      !NON_TEXT_INPUT_TYPES.has((inp.type || "text").toLowerCase())
    );
  }
  return (el as HTMLElement).isContentEditable === true;
}

function findTextInputTarget(target: EventTarget | null): HTMLElement | null {
  if (!target || !(target as Node).nodeType) return null;
  const el =
    (target as Node).nodeType === 1
      ? (target as Element)
      : (target as Node).parentElement;
  if (!el) return null;
  if (el.closest(".ps-prompt-action-btn, .ps-ref-remove, .ps-chip-x")) {
    return null;
  }
  const direct = el.closest(
    'textarea, input, [contenteditable]:not([contenteditable="false"])',
  );
  if (direct && isEditableElement(direct)) {
    return direct as HTMLElement;
  }
  const label = el.closest("label");
  if (label && label.control && isEditableElement(label.control)) {
    return label.control as HTMLElement;
  }
  const promptShell = el.closest(".ps-prompt-shell");
  if (promptShell) {
    const editor = promptShell.querySelector<HTMLElement>(
      '[contenteditable="true"], .ProseMirror',
    );
    if (editor && isEditableElement(editor)) {
      return editor;
    }
  }
  return null;
}

function isKeepTextInputActiveTarget(target: EventTarget | null): boolean {
  if (!target || !(target as Node).nodeType) return false;
  const el =
    (target as Node).nodeType === 1
      ? (target as Element)
      : (target as Node).parentElement;
  if (!el) return false;
  return Boolean(
    el.closest(".ps-mention-menu, .ps-input-eye, .ps-select-search-wrap"),
  );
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

  const collapseBtn = document.getElementById("btn-collapse");
  let togglingCollapse = false;
  const applyCollapsedClass = (on: boolean) => {
    document.documentElement.classList.remove("expanding");
    document.body.classList.remove("expanding");
    document.documentElement.classList.toggle("collapsed", on);
    document.body.classList.toggle("collapsed", on);
  };
  const setCollapsedMode = async (next: boolean) => {
    if (togglingCollapse) return;
    togglingCollapse = true;
    const prev = document.body.classList.contains("collapsed");
    if (next) {
      applyCollapsedClass(true);
    } else if (prev) {
      // Hide the 52px ball before the OS window widens so WebView2 never flashes a stretched icon.
      document.documentElement.classList.add("expanding");
      document.body.classList.add("expanding");
    }
    try {
      const actual = await bridge.call<boolean>("DesktopHost.SetCollapsed", next);
      applyCollapsedClass(Boolean(actual));
    } catch {
      applyCollapsedClass(prev);
    } finally {
      togglingCollapse = false;
    }
  };
  collapseBtn?.addEventListener("click", () => {
    void setCollapsedMode(true);
  });

  const floatingBall = document.getElementById("floating-ball");
  if (floatingBall) {
    let pointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let dragged = false;
    let rafPending = false;
    const DRAG_THRESHOLD_PX = 5;

    floatingBall.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      pointerId = ev.pointerId;
      startX = ev.screenX;
      startY = ev.screenY;
      dragged = false;
      try {
        floatingBall.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore capture failure on synthetic pointers.
      }
      void bridge.call("DesktopHost.BeginBallDrag").catch(() => {});
    });

    floatingBall.addEventListener("pointermove", (ev) => {
      if (pointerId === null || ev.pointerId !== pointerId) return;
      if (!dragged) {
        const dist = Math.hypot(ev.screenX - startX, ev.screenY - startY);
        if (dist < DRAG_THRESHOLD_PX) return;
        dragged = true;
      }
      if (!rafPending) {
        rafPending = true;
        window.requestAnimationFrame(() => {
          rafPending = false;
          if (pointerId !== null && dragged) {
            void bridge.call("DesktopHost.UpdateBallDrag").catch(() => {});
          }
        });
      }
    });

    const finishBallPointer = (ev: PointerEvent, cancelled: boolean) => {
      if (pointerId === null || ev.pointerId !== pointerId) return;
      const wasDragged = dragged;
      pointerId = null;
      dragged = false;
      try {
        if (floatingBall.hasPointerCapture(ev.pointerId)) {
          floatingBall.releasePointerCapture(ev.pointerId);
        }
      } catch {
        // Ignore release errors.
      }
      if (wasDragged || cancelled) {
        void bridge.call("DesktopHost.EndBallDrag").catch(() => {});
      } else {
        void bridge.call("DesktopHost.EndBallDrag").catch(() => {});
        void setCollapsedMode(false);
      }
    };

    floatingBall.addEventListener("pointerup", (ev) =>
      finishBallPointer(ev, false),
    );
    floatingBall.addEventListener("pointercancel", (ev) =>
      finishBallPointer(ev, true),
    );
  }

  const reconnectBtn = document.getElementById("btn-reconnect");
  reconnectBtn?.addEventListener("click", () => {
    void bridge.call("DesktopHost.ReconnectBridge").catch(() => {});
  });

  // Smart non-activating focus management:
  // Photoshop hides selection marching ants whenever its main window loses foreground activation.
  // The companion stays WS_EX_NOACTIVATE for buttons/tabs/dropdowns/sliders so marching ants
  // remain visible, activates on demand when clicking text inputs (PromptEditor, inputs), and
  // returns focus to Photoshop as soon as the user leaves text editing.
  let panelIframe: HTMLIFrameElement | null = null;
  let textInputActive = false;
  let restoreFocusTimer: number | null = null;
  const cancelRestoreTimer = () => {
    if (restoreFocusTimer !== null) {
      window.clearTimeout(restoreFocusTimer);
      restoreFocusTimer = null;
    }
  };
  const scheduleRestorePhotoshopFocus = (delayMs = 40) => {
    cancelRestoreTimer();
    restoreFocusTimer = window.setTimeout(() => {
      restoreFocusTimer = null;
      if (textInputActive) return;
      void bridge.call("DesktopHost.RestorePhotoshopFocus").catch(() => {});
    }, delayMs);
  };

  window.addEventListener("blur", () => {
    // Only reset when focus actually left the entire companion window (not moving into the inner iframe).
    window.setTimeout(() => {
      if (!window.document.hasFocus()) {
        textInputActive = false;
        cancelRestoreTimer();
      }
    }, 0);
  });

  const hasOpenOverlayMenu = (): boolean => {
    const docs = [window.document, panelIframe?.contentDocument].filter(
      (d): d is Document => Boolean(d),
    );
    return docs.some((d) =>
      Boolean(
        d.querySelector(
          ".ps-mention-menu, .ps-select-menu, .ps-lightbox-backdrop, .ps-dialog-backdrop, .ps-tour-layer",
        ),
      ),
    );
  };

  const bindFocusDelegation = (targetWin: Window) => {
    const doc = targetWin.document;
    let activatingInput = false;
    let pendingEditable: HTMLElement | null = null;

    const activateEditable = (editable: HTMLElement) => {
      cancelRestoreTimer();
      textInputActive = true;
      pendingEditable = editable;
      if (activatingInput) return;
      activatingInput = true;
      const runActivation = () => {
        const targetEl = pendingEditable;
        pendingEditable = null;
        if (!targetEl || !textInputActive) {
          activatingInput = false;
          return;
        }
        void bridge
          .call<boolean>("DesktopHost.ActivateTextInput")
          .then((activated) => {
            if (!textInputActive) return;
            const latestTarget = pendingEditable ?? targetEl;
            // Only force DOM focus when the OS window actually transitioned from
            // WS_EX_NOACTIVATE background to foreground; when already active, let
            // the browser handle caret placement natively without cursor flicker.
            if (!activated) return;
            if (targetWin !== window && panelIframe) {
              panelIframe.focus({ preventScroll: true });
              targetWin.focus();
            }
            if (latestTarget.isConnected && doc.activeElement !== latestTarget) {
              latestTarget.focus({ preventScroll: true });
            }
          })
          .catch(() => {})
          .finally(() => {
            if (pendingEditable && textInputActive && !window.document.hasFocus()) {
              runActivation();
            } else {
              pendingEditable = null;
              activatingInput = false;
            }
          });
      };
      runActivation();
    };

    targetWin.addEventListener(
      "pointerdown",
      (ev) => {
        const editable = findTextInputTarget(ev.target);
        if (editable) {
          activateEditable(editable);
          return;
        }
        if (isKeepTextInputActiveTarget(ev.target)) {
          cancelRestoreTimer();
          return;
        }
        if (textInputActive || window.document.hasFocus()) {
          const activeEl = doc.activeElement;
          if (activeEl instanceof HTMLElement && isEditableElement(activeEl)) {
            activeEl.blur();
          }
          pendingEditable = null;
          textInputActive = false;
          scheduleRestorePhotoshopFocus(50);
        }
      },
      true,
    );

    targetWin.addEventListener(
      "focusin",
      (ev) => {
        const editable = findTextInputTarget(ev.target);
        if (!editable) return;
        if (textInputActive && window.document.hasFocus()) {
          cancelRestoreTimer();
          return;
        }
        activateEditable(editable);
      },
      true,
    );

    targetWin.addEventListener(
      "keydown",
      (ev) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === "Escape") {
          if (hasOpenOverlayMenu()) {
            return;
          }
          const activeEl = doc.activeElement;
          if (activeEl instanceof HTMLElement && isEditableElement(activeEl)) {
            activeEl.blur();
          }
          pendingEditable = null;
          textInputActive = false;
          cancelRestoreTimer();
          void bridge.call("DesktopHost.RestorePhotoshopFocus").catch(() => {});
          return;
        }
        if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
          const activeEl = doc.activeElement;
          if (activeEl instanceof HTMLElement && isEditableElement(activeEl)) {
            activeEl.blur();
            pendingEditable = null;
            textInputActive = false;
            scheduleRestorePhotoshopFocus(60);
          }
        }
      },
      true,
    );
  };

  bindFocusDelegation(window);

  window.addEventListener("beforeunload", () => {
    if (closing) return;
    closing = true;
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
    flushPrefs: uxpCtrl.flushPrefs,
    syncExternalPrefs: uxpCtrl.syncExternalPrefs,
  };

  let syncHostLocale: ((locale?: string) => void) | null = null;

  bridge.on<DesktopBridgeStatus>("ps:status", (status) => {
    uxpCtrl.updateHostVersion(status);
    updateHeaderStatus(status);
    if (status.theme) themeCtrl.setTheme(status.theme);
    if (status.locale) syncHostLocale?.(status.locale);
    if (!status.connected) {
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
  panelIframe = iframe;

  // Dynamically import the host runtime AFTER __HENJI_DESKTOP_HOST__ is installed
  // so `src/globals.ts` and `src/photoshop/host.ts` bind to our desktop shims!
  const {
    startCompanionHostRuntime,
    flushCompanionPersistence,
    syncCompanionLocaleFromHost,
  } = await import("./host-entry");
  flushBeforeClose = flushCompanionPersistence;
  syncHostLocale = syncCompanionLocaleFromHost;
  iframe.addEventListener("load", () => {
    try {
      if (iframe.contentWindow) {
        bindFocusDelegation(iframe.contentWindow);
      }
    } catch {
      // Ignore if iframe is not same-origin.
    }
  });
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
