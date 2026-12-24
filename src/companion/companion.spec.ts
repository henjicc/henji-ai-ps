import { describe, expect, it, vi } from "vitest";
import { createProxiedFetch } from "./net-proxy";
import { createDesktopPhotoshop } from "./ps-shim";
import type { DesktopInitInfo, MyGoBridge } from "./types";
import { createDesktopUxpAndOs } from "./uxp-shim";

function createFakeInit(): DesktopInitInfo {
  return {
    platform: "win32",
    arch: "x64",
    locale: "zh-CN",
    homeDir: "C:\\Users\\demo",
    dataDir: "C:\\Users\\demo\\AppData\\Roaming\\HenjiAI\\companion\\data",
    tempDir: "C:\\Users\\demo\\AppData\\Local\\Temp\\henji-test",
    sharedInstallerDir:
      "C:\\Users\\demo\\AppData\\Roaming\\HenjiAI-PS-Installer",
    prefs: { ui_language: "zh" },
    proxyBaseUrl: "http://127.0.0.1:45678",
    proxyToken: "test-token-123",
    bridgeStatus: { connected: true, psVersion: "22.5.9", theme: "darkest" },
    psState: {
      version: "22.5.9",
      theme: "darkest",
      activeDocumentId: 10,
      documents: [
        {
          id: 10,
          title: "sample.psd",
          name: "sample.psd",
          width: 800,
          height: 600,
          resolution: 72,
          depth: 8,
          mode: "RGB",
          path: "C:\\Users\\demo\\sample.psd",
          selection: [100, 100, 300, 300],
          activeLayerIds: [1],
          layers: [
            {
              id: 1,
              name: "Background",
              kind: "pixel",
              visible: true,
              opacity: 100,
              isBackgroundLayer: true,
              bounds: {
                left: 0,
                top: 0,
                right: 800,
                bottom: 600,
                width: 800,
                height: 600,
              },
            },
          ],
        },
      ],
    },
  };
}

describe("companion desktop adapters", () => {
  it("routes external HTTP requests through Go proxy and restores upstream final URL", async () => {
    const calls: Array<{ url: string; headers: Headers; method: string }> = [];
    const fakeNativeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      calls.push({ url, headers, method: init?.method ?? "GET" });
      return new Response("ok", {
        status: 200,
        headers: {
          "x-henji-final-url": "https://cdn.example.com/final.png",
        },
      });
    });

    const originalWindow = globalThis.window;
    (globalThis as { window?: unknown }).window = {
      location: { href: "http://mygo.localhost/", origin: "http://mygo.localhost" },
    };
    try {
      const proxied = createProxiedFetch(fakeNativeFetch, {
        proxyBaseUrl: "http://127.0.0.1:45678",
        proxyToken: "secret-tok",
      });

      const res = await proxied("https://api.example.com/v1/gen", {
        method: "POST",
        headers: { Authorization: "Bearer k" },
        body: "{}",
      });
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe("http://127.0.0.1:45678/proxy");
      expect(calls[0].headers.get("X-Henji-Proxy-Token")).toBe("secret-tok");
      expect(calls[0].headers.get("X-Henji-Target-Url")).toBe(
        "https://api.example.com/v1/gen",
      );
      expect(calls[0].headers.get("Authorization")).toBe("Bearer k");
      expect(res.url).toBe("https://cdn.example.com/final.png");
    } finally {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it("provides synchronous localStorage, secureStorage via Go Secrets, and sandboxed localFileSystem", async () => {
    const rpcCalls: Array<{ method: string; args: unknown[] }> = [];
    const secretMap = new Map<string, string>();
    const bridge: MyGoBridge = {
      async call<T>(method: string, ...args: unknown[]): Promise<T> {
        rpcCalls.push({ method, args });
        if (method === "DesktopHost.SecretSet") {
          secretMap.set(String(args[0]), String(args[1]));
          return undefined as T;
        }
        if (method === "DesktopHost.SecretGet") {
          return (secretMap.get(String(args[0])) ?? "") as T;
        }
        if (method === "DesktopHost.SecretRemove") {
          secretMap.delete(String(args[0]));
          return undefined as T;
        }
        return undefined as T;
      },
      on: () => () => {},
    };

    const init = createFakeInit();
    const { uxp, os } = createDesktopUxpAndOs(bridge, init);
    expect((os as { platform: () => string }).platform()).toBe("win32");

    const storage = (
      uxp as {
        storage: {
          localStorage: {
            getItem: (k: string) => string | null;
            setItem: (k: string, v: string) => void;
            removeItem: (k: string) => void;
          };
          secureStorage: {
            setItem: (k: string, v: Uint8Array) => Promise<void>;
            getItem: (k: string) => Promise<Uint8Array | null>;
            removeItem: (k: string) => Promise<void>;
          };
        };
      }
    ).storage;

    expect(storage.localStorage.getItem("ui_language")).toBe("zh");
    storage.localStorage.setItem("default_model", "kie-gpt-image-2");
    expect(storage.localStorage.getItem("default_model")).toBe("kie-gpt-image-2");
    expect(rpcCalls.some((c) => c.method === "DesktopHost.PrefSet")).toBe(true);

    const keyBytes = new TextEncoder().encode("sk-test-key");
    await storage.secureStorage.setItem("api_key_kie", keyBytes);
    const readBack = await storage.secureStorage.getItem("api_key_kie");
    expect(readBack).not.toBeNull();
    expect(new TextDecoder().decode(readBack!)).toBe("sk-test-key");
    await storage.secureStorage.removeItem("api_key_kie");
    expect(await storage.secureStorage.getItem("api_key_kie")).toBeNull();
  });

  it("bridges Photoshop state, selection capture via imaging.getPixels, batchPlay, and compound placement", async () => {
    const rpcCalls: Array<{ method: string; args: unknown[] }> = [];
    const init = createFakeInit();
    const bridge: MyGoBridge = {
      async call<T>(method: string, ...args: unknown[]): Promise<T> {
        rpcCalls.push({ method, args });
        if (method === "DesktopHost.PsCapturePixels") {
          // 2x2 solid red RGB image (12 bytes)
          const rgb = new Uint8Array([
            255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0,
          ]);
          return {
            width: 2,
            height: 2,
            components: 3,
            sourceBounds: { left: 100, top: 100, right: 300, bottom: 300 },
            dataBase64: Buffer.from(rgb).toString("base64"),
            hasSelection: true,
          } as T;
        }
        if (method === "DesktopHost.PsBatchPlay") {
          return {
            results: [
              {
                selection: {
                  left: { _unit: "pixelsUnit", _value: 100 },
                  top: { _unit: "pixelsUnit", _value: 100 },
                  right: { _unit: "pixelsUnit", _value: 300 },
                  bottom: { _unit: "pixelsUnit", _value: 300 },
                },
              },
            ],
            state: null,
          } as T;
        }
        if (method === "DesktopHost.PsPlaceCompound") {
          const nextState = structuredClone(init.psState!);
          nextState.documents[0].layers.unshift({
            id: 42,
            name: "AI Result",
            kind: "smartObject",
            visible: true,
            opacity: 100,
            bounds: {
              left: 100,
              top: 100,
              right: 300,
              bottom: 300,
              width: 200,
              height: 200,
            },
          });
          nextState.documents[0].activeLayerIds = [42];
          return {
            layerId: 42,
            layerName: "AI Result",
            nativeWidth: 512,
            nativeHeight: 512,
            rect: [100, 100, 300, 300],
            state: nextState,
          } as T;
        }
        return {} as T;
      },
      on: () => () => {},
    };

    const ctrl = createDesktopPhotoshop(bridge, init.psState);
    const ps = ctrl.photoshop as {
      app: { activeDocument: { id: number; activeLayers: Array<{ id: number; name: string }> } | null };
      action: { batchPlay: (d: unknown[]) => Promise<Array<Record<string, unknown>>> };
      imaging: {
        getPixels: (opts: unknown) => Promise<{
          imageData: { width: number; height: number; components: number; getData: () => Promise<Uint8Array> };
          sourceBounds: { left: number; top: number; right: number; bottom: number };
        }>;
      };
      __henjiPlaceCompound: (req: unknown) => Promise<{ layerId: number }>;
    };

    expect(ps.app.activeDocument?.id).toBe(10);

    // 1. Read selection via batchPlay (read-only should pass withState=false)
    const bpRes = await ps.action.batchPlay([
      {
        _obj: "get",
        _target: [{ _property: "selection" }, { _ref: "document", _id: 10 }],
      },
    ]);
    expect(bpRes[0].selection).toBeTruthy();
    expect(rpcCalls.find((c) => c.method === "DesktopHost.PsBatchPlay")?.args[1]).toBe(
      false,
    );

    // 2. Capture selection via imaging.getPixels
    const cap = await ps.imaging.getPixels({
      documentID: 10,
      sourceBounds: { left: 100, top: 100, right: 300, bottom: 300 },
      applyAlpha: true,
    });
    expect(cap.imageData.width).toBe(2);
    expect((await cap.imageData.getData())[0]).toBe(255);

    // 3. Place generated image via compound single-step placement & verify cache sync
    const placed = await ps.__henjiPlaceCompound({
      documentId: 10,
      imageBase64: "iVBORw0KGgo=",
      extension: "png",
      bounds: [100, 100, 300, 300],
      fitMode: "exact",
      layerName: "AI Result",
      historyName: "Place AI",
      maskMode: "selection",
      clearSelection: true,
    });
    expect(placed.layerId).toBe(42);
    expect(ps.app.activeDocument?.activeLayers[0]?.id).toBe(42);
    expect(ps.app.activeDocument?.activeLayers[0]?.name).toBe("AI Result");
  });
});
