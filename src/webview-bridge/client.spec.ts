import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyThemePayload,
  clearPendingApplyTask,
  dismissToast,
  initWebViewBridge,
  registerHostImageDecoder,
  rpc,
  showToast,
  useHostBridge,
} from "./client";
import { decodeImageInWebView } from "../webview/bridge/imageDecoder";

function createFakeDomEnvironment() {
  const attrs = new Map<string, string>();
  const styleProps = new Map<string, string>();
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const posted: unknown[] = [];

  const fakeWindow = {
    uxpHost: {
      postMessage: (msg: unknown) => posted.push(msg),
    },
    addEventListener: (type: string, cb: (event: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
    dispatchMessage: (data: unknown) => {
      for (const cb of listeners.get("message") ?? []) {
        cb({ data });
      }
    },
  };

  const fakeDocument = {
    documentElement: {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      style: {
        setProperty: (k: string, v: string) => styleProps.set(k, v),
        getPropertyValue: (k: string) => styleProps.get(k) ?? "",
      },
    },
  };

  return { attrs, styleProps, posted, fakeWindow, fakeDocument };
}

describe("webview-bridge client", () => {
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;

  beforeEach(() => {
    vi.useFakeTimers();
    dismissToast();
    useHostBridge.setState({
      connected: false,
      theme: null,
      snapshot: null,
      upscaleStage: "",
      layerStage: "",
      toast: null,
      pendingApplyTask: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    if (origWindow === undefined) {
      // @ts-expect-error restoring test global
      delete globalThis.window;
    } else {
      globalThis.window = origWindow;
    }
    if (origDocument === undefined) {
      // @ts-expect-error restoring test global
      delete globalThis.document;
    } else {
      globalThis.document = origDocument;
    }
  });

  it("applies Photoshop theme attribute and host CSS tokens", () => {
    const { attrs, styleProps, fakeDocument } = createFakeDomEnvironment();
    globalThis.document = fakeDocument as unknown as Document;

    applyThemePayload({
      theme: "darkest",
      tokens: {
        background: "#323232",
        backgroundHover: "#3f3f3f",
        backgroundGroup: "",
        widgetBackground: "#262626",
        text: "#e6e6e6",
        textSecondary: "#a8a8a8",
        border: "#444444",
      },
    });

    expect(attrs.get("data-ps-theme")).toBe("darkest");
    expect(styleProps.get("--ps-host-bg")).toBe("#323232");
    expect(styleProps.get("--ps-host-text")).toBe("#e6e6e6");
    expect(styleProps.has("--ps-host-bg-group")).toBe(false);
  });

  it("manages toast display, dismissal, and auto-timeout", () => {
    showToast("Parameters copied", "success");
    expect(useHostBridge.getState().toast?.message).toBe("Parameters copied");
    expect(useHostBridge.getState().toast?.tone).toBe("success");

    vi.advanceTimersByTime(2600);
    expect(useHostBridge.getState().toast).toBeNull();

    showToast("Failure", "error");
    vi.advanceTimersByTime(3000);
    expect(useHostBridge.getState().toast?.message).toBe("Failure");
    dismissToast();
    expect(useHostBridge.getState().toast).toBeNull();
  });

  it("roundtrips RPC requests and handles toast + apply-task-params messages", async () => {
    const { posted, fakeWindow, fakeDocument } = createFakeDomEnvironment();
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;
    globalThis.document = fakeDocument as unknown as Document;

    initWebViewBridge("ai-gen-panel");
    expect(posted[0]).toEqual({ kind: "ready", panelId: "ai-gen-panel" });

    const call = rpc<{ ok: boolean }>("settings.getApiKeys");
    const req = posted.find(
      (m): m is { kind: string; id: string; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { kind?: string }).kind === "rpc-req",
    );
    expect(req?.method).toBe("settings.getApiKeys");

    fakeWindow.dispatchMessage({
      kind: "rpc-res",
      id: req!.id,
      ok: true,
      result: { ok: true },
    });
    await expect(call).resolves.toEqual({ ok: true });

    fakeWindow.dispatchMessage({
      kind: "apply-task-params",
      payload: {
        seq: 7,
        tabType: "create",
        attachCanvas: true,
        modelId: "apimart-gpt-image-26",
        prompt: "studio lighting",
        controls: { resolution: "2K" },
        maskMode: "auto",
        feather: 15,
      },
    });
    expect(useHostBridge.getState().pendingApplyTask?.seq).toBe(7);
    clearPendingApplyTask(7);
    expect(useHostBridge.getState().pendingApplyTask).toBeNull();

    fakeWindow.dispatchMessage({
      kind: "toast",
      tone: "info",
      message: "Applied",
    });
    expect(useHostBridge.getState().toast?.message).toBe("Applied");

    // Host -> WebView reverse image decode request (success & error handling)
    const decoder = vi.fn(async () => ({
      width: 2,
      height: 2,
      sourceWidth: 8,
      sourceHeight: 8,
      rgbaBase64: "AAAAAAAAAAAAAAAAAAAAAA==",
    }));
    registerHostImageDecoder(decoder);
    fakeWindow.dispatchMessage({
      kind: "host-decode-image-req",
      id: "imgdec_1",
      mimeType: "image/jpeg",
      dataBase64: "/9j/",
      maxEdge: 1024,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(decoder).toHaveBeenCalledWith({
      mimeType: "image/jpeg",
      dataBase64: "/9j/",
      maxEdge: 1024,
    });
    const okRes = posted.find(
      (m): m is Record<string, unknown> =>
        typeof m === "object" &&
        m !== null &&
        (m as { kind?: string; id?: string }).kind === "host-decode-image-res" &&
        (m as { id?: string }).id === "imgdec_1",
    );
    expect(okRes).toEqual({
      kind: "host-decode-image-res",
      panelId: "ai-gen-panel",
      id: "imgdec_1",
      ok: true,
      width: 2,
      height: 2,
      sourceWidth: 8,
      sourceHeight: 8,
      rgbaBase64: "AAAAAAAAAAAAAAAAAAAAAA==",
    });

    registerHostImageDecoder(null);
    fakeWindow.dispatchMessage({
      kind: "host-decode-image-req",
      id: "imgdec_2",
      mimeType: "image/webp",
      dataBase64: "UklGRg==",
    });
    const failRes = posted.find(
      (m): m is Record<string, unknown> =>
        typeof m === "object" &&
        m !== null &&
        (m as { kind?: string; id?: string }).kind === "host-decode-image-res" &&
        (m as { id?: string }).id === "imgdec_2",
    );
    expect(failRes).toMatchObject({
      kind: "host-decode-image-res",
      panelId: "ai-gen-panel",
      id: "imgdec_2",
      ok: false,
    });
  });

  it("decodes via createImageBitmap + OffscreenCanvas with maxEdge scaling and closes bitmap", async () => {
    const origCreateImageBitmap = globalThis.createImageBitmap;
    const origOffscreenCanvas = globalThis.OffscreenCanvas;
    const closeSpy = vi.fn();
    const drawImageSpy = vi.fn();
    const fakeRgba = new Uint8ClampedArray([
      10, 20, 30, 255,
      40, 50, 60, 255,
    ]);

    try {
      globalThis.createImageBitmap = vi.fn(async () => ({
        width: 400,
        height: 200,
        close: closeSpy,
      })) as unknown as typeof createImageBitmap;

      class FakeOffscreenCanvas {
        width: number;
        height: number;
        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
        }
        getContext() {
          return {
            imageSmoothingEnabled: false,
            imageSmoothingQuality: "low",
            clearRect: vi.fn(),
            drawImage: drawImageSpy,
            getImageData: () => ({ data: fakeRgba }),
          };
        }
      }
      globalThis.OffscreenCanvas =
        FakeOffscreenCanvas as unknown as typeof OffscreenCanvas;

      const decoded = await decodeImageInWebView({
        mimeType: "image/jpeg",
        dataBase64: btoa("fake-jpeg"),
        maxEdge: 2,
      });

      expect(decoded.width).toBe(2);
      expect(decoded.height).toBe(1);
      expect(decoded.sourceWidth).toBe(400);
      expect(decoded.sourceHeight).toBe(200);
      expect(drawImageSpy).toHaveBeenCalledWith(expect.anything(), 0, 0, 2, 1);
      expect(closeSpy).toHaveBeenCalledOnce();
      const raw = atob(decoded.rgbaBase64);
      expect(Array.from(raw, (ch) => ch.charCodeAt(0))).toEqual([
        10, 20, 30, 255,
        40, 50, 60, 255,
      ]);
    } finally {
      globalThis.createImageBitmap = origCreateImageBitmap;
      globalThis.OffscreenCanvas = origOffscreenCanvas;
    }
  });
});
