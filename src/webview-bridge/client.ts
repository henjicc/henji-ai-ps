import { create } from "zustand";
import { setLanguage } from "../i18n";
import type {
  ApplyTaskParamsPayload,
  HostDecodeImageRequestPayload,
  HostDecodeImageSuccessPayload,
  HostSnapshot,
  HostToWebViewMessage,
  PanelId,
  PromptOptStreamPayload,
  PsThemePayload,
  ToastTone,
  WebViewToHostMessage,
} from "./protocol";

interface UxpHostBridge {
  postMessage: (message: unknown) => void;
}

declare global {
  interface Window {
    uxpHost?: UxpHostBridge;
    __HENJI_PANEL__?: PanelId;
  }
}

export interface BridgeToast {
  id: number;
  tone: ToastTone;
  message: string;
}

interface BridgeClientState {
  connected: boolean;
  theme: PsThemePayload | null;
  snapshot: HostSnapshot | null;
  upscaleStage: string;
  layerStage: string;
  toast: BridgeToast | null;
  pendingApplyTask: ApplyTaskParamsPayload | null;
}

export const useHostBridge = create<BridgeClientState>(() => ({
  connected: false,
  theme: null,
  snapshot: null,
  upscaleStage: "",
  layerStage: "",
  toast: null,
  pendingApplyTask: null,
}));

let toastCounter = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

export function showToast(message: string, tone: ToastTone = "info"): void {
  if (!message) return;
  if (toastTimer !== null) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  const id = ++toastCounter;
  useHostBridge.setState({ toast: { id, tone, message } });
  toastTimer = setTimeout(
    () => {
      toastTimer = null;
      if (useHostBridge.getState().toast?.id === id) {
        useHostBridge.setState({ toast: null });
      }
    },
    tone === "error" ? 4200 : 2600,
  );
}

export function dismissToast(): void {
  if (toastTimer !== null) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  useHostBridge.setState({ toast: null });
}

export function clearPendingApplyTask(seq: number): void {
  if (useHostBridge.getState().pendingApplyTask?.seq === seq) {
    useHostBridge.setState({ pendingApplyTask: null });
  }
}

const pendingCalls = new Map<
  string,
  {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();

let callCounter = 0;
let initialized = false;
let currentPanelId: PanelId = "ai-gen-panel";

type PromptOptStreamListener = (payload: PromptOptStreamPayload) => void;
const promptOptStreamListeners = new Set<PromptOptStreamListener>();

export type HostDecodeImageHandler = (
  request: HostDecodeImageRequestPayload,
) => Promise<HostDecodeImageSuccessPayload>;

let hostDecodeImageHandler: HostDecodeImageHandler | null = null;

export function registerHostImageDecoder(
  handler: HostDecodeImageHandler | null,
): void {
  hostDecodeImageHandler = handler;
}

export function subscribePromptOptStream(
  listener: PromptOptStreamListener,
): () => void {
  promptOptStreamListeners.add(listener);
  return () => {
    promptOptStreamListeners.delete(listener);
  };
}

function postToHost(message: WebViewToHostMessage): void {
  if (window.uxpHost && typeof window.uxpHost.postMessage === "function") {
    window.uxpHost.postMessage(message);
  } else if (window.parent && window.parent !== window) {
    window.parent.postMessage(message, "*");
  }
}

export function applyThemePayload(payload: PsThemePayload): void {
  const root = document.documentElement;
  root.setAttribute("data-ps-theme", payload.theme);
  const { tokens } = payload;
  if (tokens.background) {
    root.style.setProperty("--ps-host-bg", tokens.background);
  }
  if (tokens.backgroundHover) {
    root.style.setProperty("--ps-host-bg-hover", tokens.backgroundHover);
  }
  if (tokens.backgroundGroup) {
    root.style.setProperty("--ps-host-bg-group", tokens.backgroundGroup);
  }
  if (tokens.widgetBackground) {
    root.style.setProperty("--ps-host-widget-bg", tokens.widgetBackground);
  }
  if (tokens.text) {
    root.style.setProperty("--ps-host-text", tokens.text);
  }
  if (tokens.textSecondary) {
    root.style.setProperty("--ps-host-text-secondary", tokens.textSecondary);
  }
  if (tokens.border) {
    root.style.setProperty("--ps-host-border", tokens.border);
  }
}

export function initWebViewBridge(panelId: PanelId): void {
  if (initialized) return;
  initialized = true;
  currentPanelId = panelId;

  window.addEventListener("message", (event: MessageEvent) => {
    const msg = event.data as HostToWebViewMessage | null | undefined;
    if (!msg || typeof msg !== "object" || !("kind" in msg)) return;

    if (msg.kind === "theme") {
      applyThemePayload(msg.payload);
      useHostBridge.setState({ theme: msg.payload });
      return;
    }

    if (msg.kind === "snapshot") {
      setLanguage(msg.payload.settings.language);
      useHostBridge.setState({
        connected: true,
        snapshot: msg.payload,
      });
      return;
    }

    if (msg.kind === "tool-stage") {
      if (msg.tool === "upscale") {
        useHostBridge.setState({ upscaleStage: msg.stage });
      } else {
        useHostBridge.setState({ layerStage: msg.stage });
      }
      return;
    }

    if (msg.kind === "toast") {
      showToast(msg.message, msg.tone);
      return;
    }

    if (msg.kind === "apply-task-params") {
      useHostBridge.setState({ pendingApplyTask: msg.payload });
      return;
    }

    if (msg.kind === "prompt-opt-stream") {
      for (const listener of promptOptStreamListeners) {
        listener(msg.payload);
      }
      return;
    }

    if (msg.kind === "host-decode-image-req") {
      const handler = hostDecodeImageHandler;
      if (!handler) {
        postToHost({
          kind: "host-decode-image-res",
          panelId: currentPanelId,
          id: msg.id,
          ok: false,
          error: "WebView image decoder is not registered",
        });
        return;
      }
      void handler({
        mimeType: msg.mimeType,
        dataBase64: msg.dataBase64,
        ...(msg.maxEdge !== undefined ? { maxEdge: msg.maxEdge } : {}),
      })
        .then((decoded) => {
          postToHost({
            kind: "host-decode-image-res",
            panelId: currentPanelId,
            id: msg.id,
            ok: true,
            ...decoded,
          });
        })
        .catch((error) => {
          postToHost({
            kind: "host-decode-image-res",
            panelId: currentPanelId,
            id: msg.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      return;
    }

    if (msg.kind === "rpc-res") {
      const pending = pendingCalls.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingCalls.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(msg.error || "Host RPC failed"));
      }
    }
  });

  // Notify host that the WebView is ready; retry briefly in case host listener
  // mounts slightly after the initial HTML load.
  const announceReady = () => postToHost({ kind: "ready", panelId });
  announceReady();
  const retryTimer = setInterval(() => {
    if (useHostBridge.getState().connected) {
      clearInterval(retryTimer);
      return;
    }
    announceReady();
  }, 250);
  setTimeout(() => clearInterval(retryTimer), 10_000);
}

export function rpc<T = void>(
  method: string,
  args?: unknown,
  timeoutMs = 120_000,
): Promise<T> {
  const id = `rpc_${++callCounter}_${Date.now()}`;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCalls.delete(id);
      reject(new Error(`Host RPC timeout: ${method}`));
    }, timeoutMs);
    pendingCalls.set(id, {
      resolve: (value) => resolve(value as T),
      reject,
      timer,
    });
    postToHost({
      kind: "rpc-req",
      panelId: currentPanelId,
      id,
      method,
      args,
    });
  });
}
