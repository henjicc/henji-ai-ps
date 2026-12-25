/* eslint-disable @typescript-eslint/no-explicit-any */

import { setArtboardPsdWarningListener } from "../features/task-center/place-result";
import { t } from "../i18n";
import { base64ToUint8Array } from "../infrastructure/comfyui/png-encoder";
import {
  MAX_WEBVIEW_IMAGE_DECODE_OUTPUT_BYTES,
  type UxpWebViewElement,
  type WebViewHostCallbacks,
  cancelPendingImageDecodesForPanel,
  connectedWebViews,
  detachedWebViewSources,
  emitToast,
  pendingImageDecodes,
  readyWebViews,
  sendTo,
  webViewCallbacks,
} from "./host/connection";
import { handleRpc } from "./host/rpc";
import {
  ensureStoreSubscriptions,
  pushLatestSnapshotTo,
} from "./host/snapshot";
import { readHostThemePayload } from "./host/theme";
import type { PanelId, WebViewToHostMessage } from "./protocol";

export { decodeImageToRgba } from "../core/media/in-memory-frame";
export type { DecodedRgbaImage } from "../core/media/png-decoder";
export {
  decodeImageFrameInWebView,
  isWebViewImageDecoderReady,
  type UxpWebViewElement,
  type WebViewHostCallbacks,
} from "./host/connection";
export { readHostThemePayload } from "./host/theme";
export {
  buildHostSnapshot,
  notifyCanvasStateChanged,
  scheduleSnapshotBroadcast,
} from "./host/snapshot";
export { isAllowedExternalUrl } from "./host/rpc/app";

const handledRpcIds = new Set<string>();

let boundWindow: Window | null = null;

const initialPushTimers = new Map<PanelId, ReturnType<typeof setTimeout>>();

function clearInitialPushTimer(panelId: PanelId | null): void {
  if (!panelId) return;
  const timer = initialPushTimers.get(panelId);
  if (timer !== undefined) {
    clearTimeout(timer);
    initialPushTimers.delete(panelId);
  }
}

function pushInitialStateTo(webview: UxpWebViewElement): void {
  sendTo(webview, { kind: "theme", payload: readHostThemePayload() });
  pushLatestSnapshotTo(webview);
}

function extractLoadErrorReason(event: unknown): string | undefined {
  if (typeof event === "string") {
    const trimmed = event.trim();
    return trimmed || undefined;
  }
  if (!event || typeof event !== "object") return undefined;
  const record = event as Record<string, unknown>;
  for (const key of ["message", "error", "reason", "description"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  if (typeof record.code === "number" || typeof record.code === "string") {
    return `code ${record.code}`;
  }
  return undefined;
}

function dispatchWebViewMessage(
  fallbackPanelId: PanelId | null,
  rawMsg: unknown,
): void {
  const msg = rawMsg as WebViewToHostMessage | undefined;
  if (!msg || typeof msg !== "object" || !("kind" in msg)) return;

  const targetPanelId =
    "panelId" in msg && msg.panelId ? msg.panelId : fallbackPanelId;
  const webview = targetPanelId ? connectedWebViews.get(targetPanelId) : null;
  if (!webview) return;

  if (msg.kind === "ready") {
    clearInitialPushTimer(targetPanelId);
    if (targetPanelId) {
      readyWebViews.add(targetPanelId);
    }
    const entry = targetPanelId ? webViewCallbacks.get(targetPanelId) : null;
    if (entry && entry.webview === webview) {
      entry.callbacks.onReady?.();
    }
    pushInitialStateTo(webview);
    return;
  }

  if (msg.kind === "host-decode-image-res") {
    const pending = pendingImageDecodes.get(msg.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingImageDecodes.delete(msg.id);
    if (
      !msg.ok ||
      typeof msg.width !== "number" ||
      typeof msg.height !== "number" ||
      msg.width <= 0 ||
      msg.height <= 0 ||
      typeof msg.rgbaBase64 !== "string"
    ) {
      pending.resolve(null);
      return;
    }
    try {
      const expectedBytes = msg.width * msg.height * 4;
      if (expectedBytes > MAX_WEBVIEW_IMAGE_DECODE_OUTPUT_BYTES) {
        pending.resolve(null);
        return;
      }
      const rgba = base64ToUint8Array(msg.rgbaBase64, expectedBytes);
      if (rgba.byteLength !== expectedBytes) {
        pending.resolve(null);
        return;
      }
      const sourceWidth =
        typeof msg.sourceWidth === "number" && msg.sourceWidth > 0
          ? msg.sourceWidth
          : msg.width;
      const sourceHeight =
        typeof msg.sourceHeight === "number" && msg.sourceHeight > 0
          ? msg.sourceHeight
          : msg.height;
      pending.resolve({
        width: msg.width,
        height: msg.height,
        rgba,
        sourceWidth,
        sourceHeight,
      });
    } catch {
      pending.resolve(null);
    }
    return;
  }

  if (msg.kind === "rpc-req") {
    if (handledRpcIds.has(msg.id)) return;
    handledRpcIds.add(msg.id);
    if (handledRpcIds.size > 500) {
      const oldest = handledRpcIds.values().next().value;
      if (oldest) handledRpcIds.delete(oldest);
    }
    void handleRpc(msg.method, msg.args)
      .then((result) => {
        sendTo(webview, { kind: "rpc-res", id: msg.id, ok: true, result });
      })
      .catch((error) => {
        sendTo(webview, {
          kind: "rpc-res",
          id: msg.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
}

function ensureWindowMessageListener(): void {
  if (typeof window === "undefined" || boundWindow === window) return;
  boundWindow = window;
  window.addEventListener("message", (event: any) => {
    // Ignore zombie messages emitted by an already detached/replaced WebView.
    if (
      event?.source != null &&
      typeof event.source === "object" &&
      detachedWebViewSources.has(event.source)
    ) {
      return;
    }
    // Allow messages directly from a registered local WebView handle; otherwise reject
    // explicit remote HTTP(S) origins while keeping UXP's varied local origins
    // (empty, "null", plugin:, uxp:, file:, or plugin-id virtual hosts) compatible across OSes.
    const isRegisteredSource =
      event?.source != null &&
      Array.from(connectedWebViews.values()).some(
        (wv) =>
          wv === event.source || (wv as any)?.contentWindow === event.source,
      );
    if (!isRegisteredSource) {
      const origin =
        typeof event?.origin === "string"
          ? event.origin.trim().toLowerCase()
          : "";
      if (origin.startsWith("http://") || origin.startsWith("https://")) {
        return;
      }
    }
    dispatchWebViewMessage(null, event?.message ?? event?.data);
  });
}

/**
 * Attach a UXP `<webview>` element to the typed host bridge.
 * Listens on BOTH the `<webview>` element and `window` so messages from
 * `window.uxpHost.postMessage` are received across all UXP runtime versions.
 */
export function attachWebViewHost(
  panelId: PanelId,
  webview: UxpWebViewElement,
  callbacks?: WebViewHostCallbacks,
): () => void {
  ensureStoreSubscriptions();
  ensureWindowMessageListener();
  setArtboardPsdWarningListener(() => {
    emitToast(t("toast_artboard_psd_limit_warn"), "info", "ai-gen-panel");
  });
  detachedWebViewSources.delete(webview);
  const initialContentWin = (webview as any)?.contentWindow;
  if (initialContentWin && typeof initialContentWin === "object") {
    detachedWebViewSources.delete(initialContentWin);
  }
  if (
    connectedWebViews.get(panelId) &&
    connectedWebViews.get(panelId) !== webview
  ) {
    readyWebViews.delete(panelId);
    cancelPendingImageDecodesForPanel(panelId);
  }
  connectedWebViews.set(panelId, webview);
  if (callbacks) {
    webViewCallbacks.set(panelId, { webview, callbacks });
  } else {
    webViewCallbacks.delete(panelId);
  }

  let detached = false;

  const onLoadStop = () => {
    if (detached || connectedWebViews.get(panelId) !== webview) return;
    clearInitialPushTimer(panelId);
    console.log(`[WebViewBridge] loadstop: ${panelId}`);
    pushInitialStateTo(webview);
  };
  const onLoadError = (event: any) => {
    if (detached || connectedWebViews.get(panelId) !== webview) return;
    console.error(`[WebViewBridge] loaderror (${panelId}):`, event);
    callbacks?.onLoadError?.(extractLoadErrorReason(event));
  };
  const handleMessage = (event: any) => {
    if (detached || connectedWebViews.get(panelId) !== webview) return;
    dispatchWebViewMessage(panelId, event?.message ?? event?.data);
  };

  webview.addEventListener("message", handleMessage);
  webview.addEventListener("loadstop", onLoadStop);
  webview.addEventListener("loaderror", onLoadError);

  // Also attempt an initial push in case the static <webview> finished loading
  // before the host script attached.
  clearInitialPushTimer(panelId);
  const initialPushTimer = setTimeout(() => {
    initialPushTimers.delete(panelId);
    if (detached || connectedWebViews.get(panelId) !== webview) return;
    pushInitialStateTo(webview);
  }, 150);
  initialPushTimers.set(panelId, initialPushTimer);

  return () => {
    if (detached) return;
    detached = true;
    clearInitialPushTimer(panelId);
    webview.removeEventListener("message", handleMessage);
    webview.removeEventListener("loadstop", onLoadStop);
    webview.removeEventListener("loaderror", onLoadError);
    detachedWebViewSources.add(webview);
    const contentWin = (webview as any)?.contentWindow;
    if (contentWin && typeof contentWin === "object") {
      detachedWebViewSources.add(contentWin);
    }
    if (connectedWebViews.get(panelId) === webview) {
      connectedWebViews.delete(panelId);
      readyWebViews.delete(panelId);
      cancelPendingImageDecodesForPanel(panelId);
    }
    if (webViewCallbacks.get(panelId)?.webview === webview) {
      webViewCallbacks.delete(panelId);
    }
  };
}
