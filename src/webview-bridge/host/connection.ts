import { registerWebViewImageDecoder } from "../../core/media/in-memory-frame";
import type { DecodedRgbaImage } from "../../core/media/png-decoder";
import { uint8ArrayToBase64 } from "../../infrastructure/comfyui/png-encoder";
import type { HostToWebViewMessage, PanelId, ToastTone } from "../protocol";

export interface UxpWebViewElement extends HTMLElement {
  postMessage: (message: unknown) => void;
}

export interface WebViewHostCallbacks {
  onReady?: () => void;
  onLoadError?: (reason?: string) => void;
}

export const connectedWebViews = new Map<PanelId, UxpWebViewElement>();

export const readyWebViews = new Set<PanelId>();

export const webViewCallbacks = new Map<
  PanelId,
  { webview: UxpWebViewElement; callbacks: WebViewHostCallbacks }
>();

export const detachedWebViewSources = new WeakSet<object>();

interface PendingImageDecode {
  panelId: PanelId;
  resolve: (value: DecodedRgbaImage | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_WEBVIEW_IMAGE_DECODE_TIMEOUT_MS = 2500;

const MAX_WEBVIEW_IMAGE_DECODE_INPUT_BYTES = 64 * 1024 * 1024;

export const MAX_WEBVIEW_IMAGE_DECODE_OUTPUT_BYTES = 144 * 1024 * 1024;

export const pendingImageDecodes = new Map<string, PendingImageDecode>();

let imageDecodeCounter = 0;

export function cancelPendingImageDecodesForPanel(panelId: PanelId): void {
  for (const [id, pending] of pendingImageDecodes) {
    if (pending.panelId !== panelId) continue;
    clearTimeout(pending.timer);
    pendingImageDecodes.delete(id);
    pending.resolve(null);
  }
}

/** Whether the target WebView panel is connected and has completed its handshake. */
export function isWebViewImageDecoderReady(
  panelId: PanelId = "ai-gen-panel",
): boolean {
  return connectedWebViews.has(panelId) && readyWebViews.has(panelId);
}

/**
 * Ask the attached WebView to decode (and optionally downscale) an encoded
 * raster image via browser-native `createImageBitmap` + 2D Canvas.
 * Resolves to `null` safely when the WebView is not ready, errors, or times out.
 */
export function decodeImageFrameInWebView(
  bytes: Uint8Array,
  mimeType: string,
  maxEdge?: number,
  timeoutMs = DEFAULT_WEBVIEW_IMAGE_DECODE_TIMEOUT_MS,
): Promise<DecodedRgbaImage | null> {
  const panelId: PanelId = "ai-gen-panel";
  const webview = connectedWebViews.get(panelId);
  if (
    !webview ||
    !readyWebViews.has(panelId) ||
    !bytes ||
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_WEBVIEW_IMAGE_DECODE_INPUT_BYTES
  ) {
    return Promise.resolve(null);
  }

  let dataBase64: string;
  try {
    dataBase64 = uint8ArrayToBase64(bytes);
  } catch {
    return Promise.resolve(null);
  }

  const id = `imgdec_${++imageDecodeCounter}_${Date.now()}`;
  const effectiveTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_WEBVIEW_IMAGE_DECODE_TIMEOUT_MS;

  return new Promise<DecodedRgbaImage | null>((resolve) => {
    const timer = setTimeout(() => {
      pendingImageDecodes.delete(id);
      resolve(null);
    }, effectiveTimeoutMs);

    pendingImageDecodes.set(id, { panelId, resolve, timer });

    try {
      webview.postMessage({
        kind: "host-decode-image-req",
        id,
        mimeType: mimeType || "image/png",
        dataBase64,
        ...(typeof maxEdge === "number" &&
        Number.isFinite(maxEdge) &&
        maxEdge > 0
          ? { maxEdge: Math.round(maxEdge) }
          : {}),
      } satisfies HostToWebViewMessage);
    } catch {
      clearTimeout(timer);
      pendingImageDecodes.delete(id);
      resolve(null);
    }
  });
}

export function emitToast(
  message: string,
  tone: ToastTone = "info",
  targetPanelId?: PanelId,
): void {
  const msg: HostToWebViewMessage = { kind: "toast", tone, message };
  if (targetPanelId) {
    const target = connectedWebViews.get(targetPanelId);
    if (target) {
      sendTo(target, msg);
      return;
    }
  }
  broadcast(msg);
}

export function broadcast(message: HostToWebViewMessage): boolean {
  let allOk = true;
  for (const [, webview] of connectedWebViews) {
    try {
      webview.postMessage(message);
    } catch (error) {
      allOk = false;
      console.warn("[WebViewBridge] postMessage failed:", error);
    }
  }
  return allOk;
}

export function sendTo(
  webview: UxpWebViewElement,
  message: HostToWebViewMessage,
): boolean {
  try {
    webview.postMessage(message);
    return true;
  } catch (error) {
    console.warn("[WebViewBridge] postMessage failed:", error);
    return false;
  }
}

registerWebViewImageDecoder({
  isReady: () => isWebViewImageDecoderReady("ai-gen-panel"),
  decode: decodeImageFrameInWebView,
});
