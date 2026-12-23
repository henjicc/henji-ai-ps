import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hostMocks = vi.hoisted(() => ({
  localStore: new Map<string, string>(),
  app: {
    documents: [] as Array<Record<string, unknown>>,
    activeDocument: null as Record<string, unknown> | null,
  },
  executeAsModal: vi.fn(async (cb: () => Promise<void>) => cb()),
  batchPlay: vi.fn(async () => [{}]),
  createImageDataFromBuffer: vi.fn(async () => ({
    dispose: vi.fn(async () => undefined),
  })),
  putSelection: vi.fn(async () => undefined),
}));

vi.mock("../globals", () => ({
  os: { platform: () => "win32", arch: () => "x64" },
  photoshop: {},
  uxp: {
    host: { version: "27.0.0" },
    versions: { uxp: "8.0.0" },
    shell: { openExternal: vi.fn() },
    storage: {
      localStorage: {
        getItem: (key: string) => hostMocks.localStore.get(key) ?? null,
        setItem: (key: string, value: string) =>
          hostMocks.localStore.set(key, value),
        removeItem: (key: string) => hostMocks.localStore.delete(key),
      },
      secureStorage: {
        getItem: vi.fn(async () => null),
        setItem: vi.fn(async () => undefined),
        removeItem: vi.fn(async () => undefined),
      },
      localFileSystem: {
        getDataFolder: vi.fn(async () => ({
          name: "data",
          isFile: false,
          isFolder: true,
          getEntries: async () => [],
          createFolder: async () => ({
            name: "task-history-v3",
            isFile: false,
            isFolder: true,
            getEntries: async () => [],
            createFile: async () => ({ write: async () => 0 }),
          }),
        })),
      },
      formats: { binary: Symbol("binary"), utf8: Symbol("utf8") },
    },
  },
}));

vi.mock("../photoshop/host", () => ({
  app: hostMocks.app,
  core: { executeAsModal: hostMocks.executeAsModal },
  action: {
    batchPlay: hostMocks.batchPlay,
    addNotificationListener: vi.fn(),
    removeNotificationListener: vi.fn(),
  },
  constants: {},
  imaging: {
    createImageDataFromBuffer: hostMocks.createImageDataFromBuffer,
    putSelection: hostMocks.putSelection,
  },
  fs: {},
  formats: {},
}));

import { setLanguage, t, translations } from "../i18n";
import { ModelManager } from "../core/models/model-manager";
import { useTaskStore } from "../store/task-store";
import {
  createWebViewPanelController,
  WEBVIEW_BOOT_TIMEOUT_MS,
} from "../index";
import {
  attachWebViewHost,
  decodeImageFrameInWebView,
  isAllowedExternalUrl,
  isWebViewImageDecoderReady,
  type UxpWebViewElement,
  type WebViewHostCallbacks,
} from "./host";
import { rpcHandlers } from "./host/rpc";
import { uint8ArrayToBase64 } from "../infrastructure/comfyui/png-encoder";

type Listener = (event?: unknown) => void;

class FakeElement {
  tagName: string;
  id = "";
  hidden = false;
  disabled = false;
  textContent: string | null = "";
  parentNode: FakeElement | null = null;
  children: FakeElement[] = [];
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, Set<Listener>>();
  posted: unknown[] = [];

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === "id") this.id = value;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: FakeElement, ref: FakeElement | null): FakeElement {
    child.parentNode = this;
    if (!ref) {
      this.children.push(child);
      return child;
    }
    const idx = this.children.indexOf(ref);
    if (idx === -1) {
      this.children.push(child);
    } else {
      this.children.splice(idx, 0, child);
    }
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child);
    if (idx !== -1) {
      this.children.splice(idx, 1);
    }
    child.parentNode = null;
    return child;
  }

  addEventListener(type: string, listener: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event?: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  postMessage(message: unknown): void {
    this.posted.push(message);
  }
}

function createFakeHostDom() {
  const panel = new FakeElement("uxp-panel");
  const webview = new FakeElement("webview");
  webview.id = "wv-ai-gen-panel";
  webview.setAttribute("src", "plugin:/webview-ui/ai-gen-panel.html");
  webview.setAttribute("width", "100%");
  webview.setAttribute("height", "100%");
  webview.setAttribute("uxpAllowInspector", "true");
  webview.setAttribute(
    "style",
    "display: block; width: 100%; height: 100%; flex: 1; border: 0;",
  );
  webview.style.display = "block";

  const fallbackEl = new FakeElement("div");
  fallbackEl.id = "wv-fallback-ai-gen";
  fallbackEl.hidden = true;
  fallbackEl.style.display = "none";

  const titleEl = new FakeElement("div");
  const stepCcEl = new FakeElement("div");
  const stepRuntimeEl = new FakeElement("div");
  const stepRestartEl = new FakeElement("div");
  const retryBtn = new FakeElement("button");
  retryBtn.id = "wv-retry-ai-gen";

  panel.appendChild(webview);
  panel.appendChild(fallbackEl);

  const windowListeners = new Map<string, Set<Listener>>();
  const store = new Map<string, string>();
  const fakeWindow = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
    addEventListener(type: string, cb: Listener) {
      const set = windowListeners.get(type) ?? new Set<Listener>();
      set.add(cb);
      windowListeners.set(type, set);
    },
    removeEventListener(type: string, cb: Listener) {
      windowListeners.get(type)?.delete(cb);
    },
    dispatch(type: string, event?: unknown) {
      for (const cb of [...(windowListeners.get(type) ?? [])]) {
        cb(event);
      }
    },
  };

  const fakeDocument = {
    documentElement: new FakeElement("html"),
    body: new FakeElement("body"),
    createElement(tag: string) {
      return new FakeElement(tag);
    },
  };

  return {
    panel,
    webview,
    fallbackEl,
    titleEl,
    stepCcEl,
    stepRuntimeEl,
    stepRestartEl,
    retryBtn,
    fakeWindow,
    fakeDocument,
  };
}

describe("UXP native WebView host fallback & retry", () => {
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origGetComputedStyle = globalThis.getComputedStyle;

  beforeEach(() => {
    vi.useFakeTimers();
    hostMocks.localStore.clear();
    setLanguage("zh");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    globalThis.getComputedStyle = (() => ({
      getPropertyValue: () => "",
    })) as unknown as typeof getComputedStyle;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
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
    if (origGetComputedStyle === undefined) {
      // @ts-expect-error restoring test global
      delete globalThis.getComputedStyle;
    } else {
      globalThis.getComputedStyle = origGetComputedStyle;
    }
  });

  it("keeps zh and en i18n keys 100% in sync including fallback keys", () => {
    const zhKeys = Object.keys(translations.zh).sort();
    const enKeys = Object.keys(translations.en).sort();
    expect(zhKeys).toEqual(enKeys);

    for (const key of [
      "webview_fallback_title",
      "webview_fallback_step_cc",
      "webview_fallback_step_runtime",
      "webview_fallback_step_restart",
      "webview_fallback_retry",
    ]) {
      expect(translations.zh[key]).toBeTruthy();
      expect(translations.en[key]).toBeTruthy();
    }
  });

  it("attachWebViewHost invokes onReady and onLoadError and stops after detach", async () => {
    const { webview, fakeWindow, fakeDocument } = createFakeHostDom();
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;
    globalThis.document = fakeDocument as unknown as Document;

    const onReady = vi.fn();
    const onLoadError = vi.fn();

    const detach = attachWebViewHost(
      "ai-gen-panel",
      webview as unknown as UxpWebViewElement,
      { onReady, onLoadError },
    );

    webview.dispatch("message", {
      message: { kind: "ready", panelId: "ai-gen-panel" },
    });
    expect(onReady).toHaveBeenCalledTimes(1);

    fakeWindow.dispatch("message", {
      origin: "",
      source: webview,
      data: { kind: "ready", panelId: "ai-gen-panel" },
    });
    expect(onReady).toHaveBeenCalledTimes(2);

    webview.dispatch("loaderror", { message: "WebView2 create failed" });
    expect(onLoadError).toHaveBeenCalledWith("WebView2 create failed");

    detach();

    // Events after detach must not invoke callbacks.
    webview.dispatch("message", {
      message: { kind: "ready", panelId: "ai-gen-panel" },
    });
    webview.dispatch("loaderror", { message: "late error" });
    expect(onReady).toHaveBeenCalledTimes(2);
    expect(onLoadError).toHaveBeenCalledTimes(1);

    // A replaced webview must ignore zombie window messages from the detached old webview.
    const nextWebView = new FakeElement("webview");
    const nextOnReady = vi.fn();
    const detachNext = attachWebViewHost(
      "ai-gen-panel",
      nextWebView as unknown as UxpWebViewElement,
      { onReady: nextOnReady },
    );
    fakeWindow.dispatch("message", {
      origin: "",
      source: webview,
      data: { kind: "ready", panelId: "ai-gen-panel" },
    });
    expect(nextOnReady).not.toHaveBeenCalled();

    detachNext();
    await Promise.resolve();
  });

  it("stays ready without flashing fallback when ready arrives before 5s timeout", () => {
    const dom = createFakeHostDom();
    let capturedCallbacks: WebViewHostCallbacks | undefined;
    const detach = vi.fn();

    const controller = createWebViewPanelController({
      panelId: "ai-gen-panel",
      webview: dom.webview as unknown as UxpWebViewElement,
      elements: {
        fallbackEl: dom.fallbackEl as unknown as HTMLElement,
        retryBtn: dom.retryBtn as unknown as HTMLButtonElement,
        titleEl: dom.titleEl as unknown as HTMLElement,
        stepCcEl: dom.stepCcEl as unknown as HTMLElement,
        stepRuntimeEl: dom.stepRuntimeEl as unknown as HTMLElement,
        stepRestartEl: dom.stepRestartEl as unknown as HTMLElement,
      },
      doc: dom.fakeDocument as unknown as Document,
      attach: (_id, _wv, cb) => {
        capturedCallbacks = cb;
        return detach;
      },
      translate: (key) => t(key),
      subscribeLanguage: () => () => {},
    });

    expect(controller.getStatus()).toBe("booting");
    expect(dom.fallbackEl.hidden).toBe(true);
    expect(dom.webview.style.display).toBe("block");

    vi.advanceTimersByTime(1500);
    capturedCallbacks?.onReady?.();

    expect(controller.getStatus()).toBe("ready");
    expect(dom.fallbackEl.hidden).toBe(true);
    expect(dom.webview.style.display).toBe("block");

    // Advancing past 5s timeout and firing late loaderror must not revert a ready panel.
    vi.advanceTimersByTime(WEBVIEW_BOOT_TIMEOUT_MS + 1000);
    capturedCallbacks?.onLoadError?.("late subresource error");
    expect(controller.getStatus()).toBe("ready");
    expect(dom.fallbackEl.hidden).toBe(true);
    expect(dom.webview.style.display).toBe("block");

    controller.dispose();
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it("shows localized fallback on 5s timeout and recreates webview on retry without race", () => {
    const dom = createFakeHostDom();
    setLanguage("en");

    const attachedWebViews: FakeElement[] = [];
    const callbacksList: WebViewHostCallbacks[] = [];
    const detachSpies: ReturnType<typeof vi.fn>[] = [];

    const controller = createWebViewPanelController({
      panelId: "ai-gen-panel",
      webview: dom.webview as unknown as UxpWebViewElement,
      elements: {
        fallbackEl: dom.fallbackEl as unknown as HTMLElement,
        retryBtn: dom.retryBtn as unknown as HTMLButtonElement,
        titleEl: dom.titleEl as unknown as HTMLElement,
        stepCcEl: dom.stepCcEl as unknown as HTMLElement,
        stepRuntimeEl: dom.stepRuntimeEl as unknown as HTMLElement,
        stepRestartEl: dom.stepRestartEl as unknown as HTMLElement,
      },
      doc: dom.fakeDocument as unknown as Document,
      attach: (_id, wv, cb) => {
        attachedWebViews.push(wv as unknown as FakeElement);
        callbacksList.push(cb ?? {});
        const d = vi.fn();
        detachSpies.push(d);
        return d;
      },
      translate: (key) => t(key),
      subscribeLanguage: () => () => {},
    });

    // Not failed yet at 4999ms.
    vi.advanceTimersByTime(WEBVIEW_BOOT_TIMEOUT_MS - 1);
    expect(controller.getStatus()).toBe("booting");
    expect(dom.fallbackEl.hidden).toBe(true);

    // Fails at 5000ms: hides webview to avoid airspace overlap and shows localized fallback.
    vi.advanceTimersByTime(1);
    expect(controller.getStatus()).toBe("failed");
    expect(dom.webview.style.display).toBe("none");
    expect(dom.fallbackEl.hidden).toBe(false);
    expect(dom.fallbackEl.style.display).toBe("flex");
    expect(dom.titleEl.textContent).toBe("Interface not ready");
    expect(dom.retryBtn.textContent).toBe("Retry");
    expect(dom.retryBtn.disabled).toBe(false);

    // Click Retry twice rapidly: only one recreate & attach should run.
    dom.retryBtn.dispatch("click");
    dom.retryBtn.dispatch("click");

    expect(detachSpies[0]).toHaveBeenCalledTimes(1);
    expect(attachedWebViews).toHaveLength(2);
    const recreated = attachedWebViews[1];
    expect(recreated).not.toBe(dom.webview);
    expect(dom.panel.children[0]).toBe(recreated);
    expect(dom.panel.children[1]).toBe(dom.fallbackEl);
    expect(recreated.id).toBe("wv-ai-gen-panel");
    expect(recreated.getAttribute("src")).toBe(
      "plugin:/webview-ui/ai-gen-panel.html",
    );
    expect(recreated.getAttribute("uxpAllowInspector")).toBe("true");
    expect(recreated.style.display).toBe("block");
    expect(dom.fallbackEl.hidden).toBe(true);
    expect(dom.retryBtn.disabled).toBe(true);
    expect(controller.getStatus()).toBe("booting");

    // Stale callbacks from the detached first webview must be ignored.
    callbacksList[0].onLoadError?.("stale");
    callbacksList[0].onReady?.();
    expect(controller.getStatus()).toBe("booting");

    // New webview succeeds before its 5s timer.
    callbacksList[1].onReady?.();
    expect(controller.getStatus()).toBe("ready");
    expect(recreated.style.display).toBe("block");
    expect(dom.fallbackEl.hidden).toBe(true);

    // Cleanup removes click listener and detaches active webview.
    controller.dispose();
    expect(detachSpies[1]).toHaveBeenCalledTimes(1);
    expect(dom.retryBtn.listeners.get("click")?.size ?? 0).toBe(0);
  });

  it("clears boot timer and listeners on dispose while booting", () => {
    const dom = createFakeHostDom();
    const detach = vi.fn();
    const unsubLang = vi.fn();

    const controller = createWebViewPanelController({
      panelId: "ai-gen-panel",
      webview: dom.webview as unknown as UxpWebViewElement,
      elements: {
        fallbackEl: dom.fallbackEl as unknown as HTMLElement,
        retryBtn: dom.retryBtn as unknown as HTMLButtonElement,
        titleEl: dom.titleEl as unknown as HTMLElement,
        stepCcEl: dom.stepCcEl as unknown as HTMLElement,
        stepRuntimeEl: dom.stepRuntimeEl as unknown as HTMLElement,
        stepRestartEl: dom.stepRestartEl as unknown as HTMLElement,
      },
      doc: dom.fakeDocument as unknown as Document,
      attach: () => detach,
      translate: (key) => t(key),
      subscribeLanguage: () => unsubLang,
    });

    controller.dispose();
    vi.advanceTimersByTime(WEBVIEW_BOOT_TIMEOUT_MS + 5000);

    expect(detach).toHaveBeenCalledTimes(1);
    expect(unsubLang).toHaveBeenCalledTimes(1);
    expect(controller.getStatus()).toBe("booting");
    expect(dom.fallbackEl.hidden).toBe(true);
  });

  it("shows fallback immediately on loaderror during booting and updates copy on language switch", () => {
    const dom = createFakeHostDom();
    let capturedCallbacks: WebViewHostCallbacks | undefined;
    const langListeners = new Set<() => void>();
    const detach = vi.fn();

    const controller = createWebViewPanelController({
      panelId: "ai-gen-panel",
      webview: dom.webview as unknown as UxpWebViewElement,
      elements: {
        fallbackEl: dom.fallbackEl as unknown as HTMLElement,
        retryBtn: dom.retryBtn as unknown as HTMLButtonElement,
        titleEl: dom.titleEl as unknown as HTMLElement,
        stepCcEl: dom.stepCcEl as unknown as HTMLElement,
        stepRuntimeEl: dom.stepRuntimeEl as unknown as HTMLElement,
        stepRestartEl: dom.stepRestartEl as unknown as HTMLElement,
      },
      doc: dom.fakeDocument as unknown as Document,
      attach: (_id, _wv, cb) => {
        capturedCallbacks = cb;
        return detach;
      },
      translate: (key) => t(key),
      subscribeLanguage: (listener) => {
        langListeners.add(listener);
        return () => {
          langListeners.delete(listener);
        };
      },
    });

    capturedCallbacks?.onLoadError?.("createWebView failed");
    expect(controller.getStatus()).toBe("failed");
    expect(dom.webview.style.display).toBe("none");
    expect(dom.fallbackEl.hidden).toBe(false);
    expect(dom.titleEl.textContent).toBe("界面组件未就绪");
    expect(dom.stepCcEl.textContent).toBe("确认已登录 Creative Cloud");
    expect(dom.stepRuntimeEl.textContent).toBe("检查 Edge WebView2 运行库");
    expect(dom.stepRestartEl.textContent).toBe("重启 Photoshop 后再试");
    expect(dom.retryBtn.textContent).toBe("重试");

    setLanguage("en");
    for (const notify of langListeners) {
      notify();
    }
    expect(dom.titleEl.textContent).toBe("Interface not ready");
    expect(dom.retryBtn.textContent).toBe("Retry");

    controller.dispose();
  });

  it("allows author, repository, and Bilibili HTTPS URLs in external allowlist while blocking others", () => {
    expect(isAllowedExternalUrl("https://www.henjihenji.com/")).toBe(
      "https://www.henjihenji.com/",
    );
    expect(isAllowedExternalUrl("https://henjihenji.com/t/henji-ai-ps/")).toBe(
      "https://henjihenji.com/t/henji-ai-ps/",
    );
    expect(isAllowedExternalUrl("https://github.com/henjicc/henji-ai-ps")).toBe(
      "https://github.com/henjicc/henji-ai-ps",
    );
    expect(isAllowedExternalUrl("https://space.bilibili.com/39337803")).toBe(
      "https://space.bilibili.com/39337803",
    );
    expect(isAllowedExternalUrl("http://space.bilibili.com/39337803")).toBeNull();
    expect(isAllowedExternalUrl("https://evil.example.com/")).toBeNull();
  });

  it("tasks.applyParameters restores non-rectangular selection, hides visible result layer without deleting it, and pushes full payload", async () => {
    const { webview, fakeWindow, fakeDocument } = createFakeHostDom();
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;
    globalThis.document = fakeDocument as unknown as Document;

    const resultLayer = { id: 88, name: "AI Edit Result", visible: true };
    const doc = {
      id: 101,
      name: "Poster.psd",
      width: 1000,
      height: 800,
      layers: [resultLayer],
    };
    hostMocks.app.documents = [doc];
    hostMocks.app.activeDocument = doc;
    hostMocks.batchPlay.mockClear();
    hostMocks.createImageDataFromBuffer.mockClear();
    hostMocks.putSelection.mockClear();

    const firstModel = ModelManager.getAllModels()[0];
    expect(firstModel).toBeDefined();
    vi.spyOn(ModelManager, "getModel").mockReturnValue(firstModel);
    const selBounds = {
      left: 50,
      top: 60,
      right: 54,
      bottom: 64,
      width: 4,
      height: 4,
    };
    const maskData = new Uint8Array(16).fill(255);
    maskData[0] = 0;
    maskData[1] = 128;

    useTaskStore.setState({
      tasks: {
        "apply-task-1": {
          taskId: "apply-task-1",
          documentId: 101,
          documentName: "Poster.psd",
          documentWidth: 1000,
          documentHeight: 800,
          tabType: "create",
          attachCanvas: true,
          modelId: firstModel.id,
          prompt: "change hat color",
          generationOptions: { resolution: "2K" },
          status: "completed",
          progress: 100,
          estimatedSeconds: 30,
          createdAt: 1,
          completedAt: 2,
          errorMessage: "",
          resultUrls: ["https://result.example/a.png"],
          selectionBounds: selBounds,
          originalSelectionBounds: selBounds,
          hadUserSelection: true,
          selectionMask: {
            width: 4,
            height: 4,
            bounds: selBounds,
            data: maskData,
          },
          includeFullCanvasRef: true,
          outputDestination: "current",
          outputAspectRatio: "16:9",
          referenceImages: [
            { url: "https://ref.example/hat.png", name: "Hat Layer", layerId: 5 },
          ],
          feather: 12,
          maskMode: "auto",
          lastPlacedLayerId: 88,
          lastPlacedArtboardId: null,
          currentSelectedUrl: "https://result.example/a.png",
          hasPendingPlacement: false,
          isOpen: true,
          eraseStencilLayerId: null,
          registrationReference: null,
          registrationQuality: "precise",
          registrationStatus: null,
          registrationResult: null,
          lastPlacementSettingsKey: null,
        },
      },
      sessions: {},
      activeDocumentId: 101,
    });

    const detach = attachWebViewHost(
      "ai-gen-panel",
      webview as unknown as UxpWebViewElement,
    );
    try {
      webview.dispatch("message", {
        message: {
          kind: "rpc-req",
          panelId: "ai-gen-panel",
          id: "rpc-apply-1",
          method: "tasks.applyParameters",
          args: { taskId: "apply-task-1" },
        },
      });
      await vi.advanceTimersByTimeAsync(10);

      // Selection restored via imaging.putSelection (non-rectangular mask)
      expect(hostMocks.putSelection).toHaveBeenCalledWith(
        expect.objectContaining({
          documentID: 101,
          replace: true,
          targetBounds: { left: 50, top: 60, width: 4, height: 4 },
        }),
      );
      // Visible current-canvas result layer temporarily hidden (not deleted)
      expect(resultLayer.visible).toBe(false);
      expect(doc.layers).toContain(resultLayer);

      const applyMsg = webview.posted.find(
        (m): m is { kind: string; payload: Record<string, unknown> } =>
          Boolean(m && typeof m === "object" && (m as { kind?: string }).kind === "apply-task-params"),
      );
      expect(applyMsg?.payload).toMatchObject({
        tabType: "create",
        attachCanvas: true,
        modelId: firstModel.id,
        prompt: "change hat color",
        outputAspectRatio: "16:9",
        outputDestination: "current",
        includeFullCanvasRef: true,
        feather: 12,
        maskMode: "auto",
        referenceImages: [
          { url: "https://ref.example/hat.png", name: "Hat Layer", layerId: 5 },
        ],
      });

      const rpcRes = webview.posted.find(
        (m): m is { kind: string; id: string; ok: boolean; result: Record<string, unknown> } =>
          Boolean(
            m &&
              typeof m === "object" &&
              (m as { kind?: string; id?: string }).kind === "rpc-res" &&
              (m as { id?: string }).id === "rpc-apply-1",
          ),
      );
      expect(rpcRes?.ok).toBe(true);
      expect(rpcRes?.result).toEqual({
        applied: true,
        selectionRestored: true,
        layerHidden: true,
      });

      const toastMsg = webview.posted.find(
        (m): m is { kind: string; message: string } =>
          Boolean(m && typeof m === "object" && (m as { kind?: string }).kind === "toast"),
      );
      expect(toastMsg?.message).toBe(
        translations.zh.toast_parameters_selection_hidden_applied,
      );
    } finally {
      detach();
      hostMocks.app.documents = [];
      hostMocks.app.activeDocument = null;
      useTaskStore.setState({ tasks: {}, sessions: {}, activeDocumentId: null });
    }
  });

  it("roundtrips decodeImageFrameInWebView after ready and resolves null safely on timeout, mismatch, or detach", async () => {
    const { webview, fakeWindow, fakeDocument } = createFakeHostDom();
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;
    globalThis.document = fakeDocument as unknown as Document;

    const sampleBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

    // Not attached -> immediately returns null.
    expect(isWebViewImageDecoderReady("ai-gen-panel")).toBe(false);
    await expect(
      decodeImageFrameInWebView(sampleBytes, "image/jpeg", 512),
    ).resolves.toBeNull();

    const detach = attachWebViewHost(
      "ai-gen-panel",
      webview as unknown as UxpWebViewElement,
    );
    try {
      // Attached but before ready handshake -> returns null without hanging.
      expect(isWebViewImageDecoderReady("ai-gen-panel")).toBe(false);
      await expect(
        decodeImageFrameInWebView(sampleBytes, "image/jpeg", 512),
      ).resolves.toBeNull();

      // Complete handshake.
      webview.dispatch("message", {
        message: { kind: "ready", panelId: "ai-gen-panel" },
      });
      expect(isWebViewImageDecoderReady("ai-gen-panel")).toBe(true);

      // Successful roundtrip.
      const pendingOk = decodeImageFrameInWebView(sampleBytes, "image/jpeg", 512, 2500);
      const req = webview.posted.find(
        (m): m is { kind: string; id: string; mimeType: string; maxEdge?: number } =>
          Boolean(
            m &&
              typeof m === "object" &&
              (m as { kind?: string }).kind === "host-decode-image-req",
          ),
      );
      expect(req).toBeDefined();
      expect(req!.mimeType).toBe("image/jpeg");
      expect(req!.maxEdge).toBe(512);

      const expectedRgba = new Uint8Array([
        255, 0, 0, 255,
        0, 255, 0, 255,
      ]);
      webview.dispatch("message", {
        message: {
          kind: "host-decode-image-res",
          panelId: "ai-gen-panel",
          id: req!.id,
          ok: true,
          width: 2,
          height: 1,
          sourceWidth: 1600,
          sourceHeight: 800,
          rgbaBase64: uint8ArrayToBase64(expectedRgba),
        },
      });
      // Duplicate message (UXP dual window+webview delivery) is safely ignored.
      webview.dispatch("message", {
        message: {
          kind: "host-decode-image-res",
          panelId: "ai-gen-panel",
          id: req!.id,
          ok: true,
          width: 2,
          height: 1,
          sourceWidth: 1600,
          sourceHeight: 800,
          rgbaBase64: uint8ArrayToBase64(expectedRgba),
        },
      });

      const decoded = await pendingOk;
      expect(decoded).not.toBeNull();
      expect(decoded!.width).toBe(2);
      expect(decoded!.height).toBe(1);
      expect(decoded!.sourceWidth).toBe(1600);
      expect(decoded!.sourceHeight).toBe(800);
      expect(Array.from(decoded!.rgba)).toEqual(Array.from(expectedRgba));

      // Timeout resolves null safely.
      const pendingTimeout = decodeImageFrameInWebView(
        sampleBytes,
        "image/webp",
        1024,
        2500,
      );
      await vi.advanceTimersByTimeAsync(2500);
      await expect(pendingTimeout).resolves.toBeNull();

      // Detach cancels any in-flight decode immediately.
      const pendingDetach = decodeImageFrameInWebView(
        sampleBytes,
        "image/jpeg",
        1024,
        2500,
      );
      detach();
      await expect(pendingDetach).resolves.toBeNull();
      expect(isWebViewImageDecoderReady("ai-gen-panel")).toBe(false);
    } finally {
      detach();
    }
  });

  it("tasks.cancelMany cancels only running tasks, skips terminal ones, and reports cancelledCount", async () => {
    const { webview, fakeWindow, fakeDocument } = createFakeHostDom();
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;
    globalThis.document = fakeDocument as unknown as Document;

    const now = Date.now();
    const baseTask = {
      documentId: 101,
      documentName: "Poster.psd",
      documentWidth: 1000,
      documentHeight: 800,
      tabType: "create" as const,
      attachCanvas: true,
      modelId: "apimart-gpt-image-2",
      prompt: "test",
      progress: 10,
      estimatedSeconds: 30,
      createdAt: now,
      completedAt: null,
      errorMessage: "",
      resultUrls: [],
      selectionBounds: null,
      feather: 0,
      maskMode: "none" as const,
      lastPlacedLayerId: null,
      currentSelectedUrl: null,
      hasPendingPlacement: false,
      isOpen: true,
      eraseStencilLayerId: null,
      registrationReference: null,
      registrationQuality: "precise" as const,
      registrationStatus: null,
      registrationResult: null,
      lastPlacementSettingsKey: null,
    };

    useTaskStore.setState({
      tasks: {
        "run-1": { ...baseTask, taskId: "run-1", status: "running" },
        "run-2": { ...baseTask, taskId: "run-2", status: "running" },
        "done-1": {
          ...baseTask,
          taskId: "done-1",
          status: "completed",
          completedAt: now,
        },
      },
      sessions: {},
      activeDocumentId: 101,
    });

    const detach = attachWebViewHost(
      "ai-gen-panel",
      webview as unknown as UxpWebViewElement,
    );
    try {
      webview.dispatch("message", {
        message: {
          kind: "rpc-req",
          panelId: "ai-gen-panel",
          id: "rpc-cancel-many-1",
          method: "tasks.cancelMany",
          args: { taskIds: ["run-1", "run-2", "run-2", "done-1", "missing"] },
        },
      });
      await vi.advanceTimersByTimeAsync(10);

      const rpcRes = webview.posted.find(
        (m): m is { kind: string; id: string; ok: boolean; result: { cancelledCount: number } } =>
          Boolean(
            m &&
              typeof m === "object" &&
              (m as { kind?: string; id?: string }).kind === "rpc-res" &&
              (m as { id?: string }).id === "rpc-cancel-many-1",
          ),
      );
      expect(rpcRes?.ok).toBe(true);
      expect(rpcRes?.result).toEqual({ cancelledCount: 2 });
      expect(useTaskStore.getState().tasks["run-1"].status).toBe("cancelled");
      expect(useTaskStore.getState().tasks["run-2"].status).toBe("cancelled");
      expect(useTaskStore.getState().tasks["done-1"].status).toBe("completed");
    } finally {
      detach();
      useTaskStore.setState({ tasks: {}, sessions: {}, activeDocumentId: null });
    }
  });

  it("models.resolveUiState returns supportsBatchCount=true for cloud models and suppresses legacy multi_image flag", async () => {
    const { webview, fakeWindow, fakeDocument } = createFakeHostDom();
    globalThis.window = fakeWindow as unknown as Window & typeof globalThis;
    globalThis.document = fakeDocument as unknown as Document;

    const firstModel = ModelManager.getAllModels().find(
      (m) => (m.providerId || m.provider).toLowerCase() !== "comfyui",
    )!;
    vi.spyOn(ModelManager, "getModel").mockReturnValue(firstModel);

    const detach = attachWebViewHost(
      "ai-gen-panel",
      webview as unknown as UxpWebViewElement,
    );
    try {
      webview.dispatch("message", {
        message: {
          kind: "rpc-req",
          panelId: "ai-gen-panel",
          id: "rpc-ui-state-1",
          method: "models.resolveUiState",
          args: {
            modelId: firstModel.id,
            controls: {},
            isEditMode: false,
            hasImageInputs: false,
            count: 3,
          },
        },
      });
      await vi.advanceTimersByTimeAsync(10);

      const rpcRes = webview.posted.find(
        (m): m is { kind: string; id: string; ok: boolean; result: Record<string, unknown> } =>
          Boolean(
            m &&
              typeof m === "object" &&
              (m as { kind?: string; id?: string }).kind === "rpc-res" &&
              (m as { id?: string }).id === "rpc-ui-state-1",
          ),
      );
      expect(rpcRes?.ok).toBe(true);
      expect(rpcRes?.result?.supportsBatchCount).toBe(true);
      expect(
        (rpcRes?.result?.capabilities as { multi_image?: boolean })?.multi_image,
      ).toBe(false);
    } finally {
      detach();
    }
  });

  it("has a host handler for every RPC method the WebView calls", () => {
    const root = path.resolve("src/webview");
    const called = new Set<string>();
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!/\.tsx?$/.test(file) || file.includes(".spec.")) continue;
      const source = readFileSync(path.join(root, file), "utf8");
      for (const match of source.matchAll(
        /\brpc(?:<[^()]*>)?\(\s*"([\w.]+)"/g,
      )) {
        called.add(match[1]);
      }
    }
    expect(called.size).toBeGreaterThan(0);
    expect([...called].filter((method) => !rpcHandlers.has(method))).toEqual([]);
  });
});
