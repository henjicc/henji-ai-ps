import { describe, expect, it, vi } from "vitest";
import { createProxiedFetch } from "./net-proxy";
import { createDesktopPhotoshop } from "./ps-shim";
import type { DesktopInitInfo, DesktopPrefSyncDiff, MyGoBridge } from "./types";
import { createDesktopUxpAndOs, dispatchExternalPrefsRefresh } from "./uxp-shim";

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
    const calls: Array<{ url: string; headers: Headers; method: string; cache?: RequestCache }> = [];
    const fakeNativeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      calls.push({ url, headers, method: init?.method ?? "GET", cache: init?.cache });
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
      expect(calls[0].cache).toBe("no-store");
      expect(calls[0].headers.get("X-Henji-Proxy-Token")).toBe("secret-tok");
      expect(calls[0].headers.get("X-Henji-Target-Url")).toBe(
        "https://api.example.com/v1/gen",
      );
      expect(calls[0].headers.get("Authorization")).toBe("Bearer k");
      expect(res.url).toBe("https://cdn.example.com/final.png");

      // Upstream transport errors returned via X-Henji-Proxy-Error must throw a real
      // TypeError with `.code` so SDK endpoint failover and ComfyUI offline detection trigger.
      const failingFetch = vi.fn(async () =>
        new Response("dial tcp: connection refused", {
          status: 502,
          headers: {
            "x-henji-proxy-error": "dial tcp 127.0.0.1:8188: connectex: connection refused",
            "x-henji-proxy-error-code": "ECONNREFUSED",
          },
        }),
      );
      const failingProxied = createProxiedFetch(failingFetch, {
        proxyBaseUrl: "http://127.0.0.1:45678",
        proxyToken: "secret-tok",
      });
      await expect(
        failingProxied("http://127.0.0.1:8188/system_stats"),
      ).rejects.toMatchObject({
        name: "TypeError",
        code: "ECONNREFUSED",
      });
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
        if (method === "DesktopHost.SecretClear") {
          secretMap.clear();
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
            clear: () => Promise<void>;
          };
        };
      }
    ).storage;

    expect(storage.localStorage.getItem("ui_language")).toBe("zh");
    storage.localStorage.setItem("default_model", "kie-gpt-image-2");
    expect(storage.localStorage.getItem("default_model")).toBe("kie-gpt-image-2");
    expect(rpcCalls.some((c) => c.method === "DesktopHost.PrefSet")).toBe(true);

    const countSecretGets = () =>
      rpcCalls.filter((c) => c.method === "DesktopHost.SecretGet").length;

    // Missing keys are cached as null after one IPC lookup (avoids repeated LSASS calls).
    expect(await storage.secureStorage.getItem("api_key_missing")).toBeNull();
    expect(await storage.secureStorage.getItem("api_key_missing")).toBeNull();
    expect(countSecretGets()).toBe(1);

    const keyBytes = new TextEncoder().encode("sk-test-key");
    await storage.secureStorage.setItem("api_key_kie", keyBytes);
    const readBack = await storage.secureStorage.getItem("api_key_kie");
    expect(readBack).not.toBeNull();
    expect(new TextDecoder().decode(readBack!)).toBe("sk-test-key");
    // Cache returns a defensive copy and does not hit Go IPC after setItem.
    readBack![0] = 0;
    const readAgain = await storage.secureStorage.getItem("api_key_kie");
    expect(new TextDecoder().decode(readAgain!)).toBe("sk-test-key");
    expect(countSecretGets()).toBe(1);

    await storage.secureStorage.removeItem("api_key_kie");
    expect(await storage.secureStorage.getItem("api_key_kie")).toBeNull();
    expect(countSecretGets()).toBe(1);

    await storage.secureStorage.setItem("api_key_other", keyBytes);
    await storage.secureStorage.clear();
    expect(await storage.secureStorage.getItem("api_key_other")).toBeNull();
    expect(countSecretGets()).toBe(2);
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

    // 2. Capture selection via imaging.getPixels (forwards document dimensions for pyramid previews)
    const cap = await ps.imaging.getPixels({
      documentID: 10,
      sourceBounds: { left: 100, top: 100, right: 300, bottom: 300 },
      applyAlpha: true,
    });
    const capCall = rpcCalls.find((c) => c.method === "DesktopHost.PsCapturePixels");
    expect(capCall?.args[0]).toMatchObject({
      documentId: 10,
      documentWidth: 800,
      documentHeight: 600,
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

  it("serializes synchronous DOM setters before subsequent batchPlay and supports full layer/doc/history/crop APIs", async () => {
    const timeline: string[] = [];
    const domOps: Array<Record<string, unknown>> = [];
    const init = createFakeInit();
    init.psState!.currentToolId = "cropTool";
    init.psState!.foregroundColor = { red: 10, green: 20, blue: 30 };
    init.psState!.documents[0].historyCount = 3;
    init.psState!.documents[0].activeHistoryIndex = 2;

    const bridge: MyGoBridge = {
      async call<T>(method: string, ...args: unknown[]): Promise<T> {
        if (method === "DesktopHost.PsDomOp") {
          const op = args[0] as Record<string, unknown>;
          domOps.push(op);
          timeline.push(`start:${String(op.op)}`);
          // Simulate slow async round-trip on layerSetProps so FIFO queueing is actually tested.
          if (op.op === "layerSetProps") {
            await new Promise((r) => setTimeout(r, 15));
          }
          timeline.push(`end:${String(op.op)}`);
          if (op.op === "createPixelLayer" || op.op === "createLayerGroup" || op.op === "layerDuplicate") {
            const nextState = structuredClone(init.psState!);
            nextState.documents[0].layers.unshift({
              id: 77,
              name: String(op.name ?? "Layer 77"),
              kind: op.op === "createLayerGroup" ? "group" : "pixel",
              visible: true,
              opacity: 100,
              blendMode: String(op.blendMode ?? "normal"),
              bounds: { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 },
            });
            nextState.documents[0].activeLayerIds = [77];
            return { layerId: 77, state: nextState } as T;
          }
          if (op.op === "createDocument") {
            const nextState = structuredClone(init.psState!);
            nextState.documents.push({
              id: 20,
              title: String(op.name ?? "NewDoc"),
              name: String(op.name ?? "NewDoc"),
              width: Number(op.width ?? 512),
              height: Number(op.height ?? 512),
              resolution: 72,
              depth: 8,
              mode: "RGB",
              path: "",
              selection: null,
              activeLayerIds: [],
              layers: [],
            });
            nextState.activeDocumentId = 20;
            return { documentId: 20, state: nextState } as T;
          }
          return {} as T;
        }
        if (method === "DesktopHost.PsBatchPlay") {
          timeline.push("start:batchPlay");
          timeline.push("end:batchPlay");
          return { results: [{}], state: null } as T;
        }
        return {} as T;
      },
      on: () => () => {},
    };

    const ctrl = createDesktopPhotoshop(bridge, init.psState);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ps = ctrl.photoshop as any;

    expect(ps.app.currentTool).toEqual({ id: "cropTool" });
    expect(ps.app.foregroundColor.rgb).toEqual({ red: 10, green: 20, blue: 30 });
    expect(ps.app.activeDocument.historyStates).toHaveLength(3);
    expect(ps.app.activeDocument.activeHistoryState).toEqual({ index: 2 });

    // Sync setters MUST finish in order before the subsequent awaited batchPlay begins.
    const bgLayer = ps.app.activeDocument.layers[0];
    bgLayer.visible = false;
    bgLayer.blendMode = ps.constants.BlendMode.MULTIPLY;
    ps.app.foregroundColor = new ps.app.SolidColor(255, 255, 255);
    await ps.action.batchPlay([{ _obj: "get", _target: [{ _ref: "application" }] }]);

    expect(timeline).toEqual([
      "start:layerSetProps",
      "end:layerSetProps",
      "start:layerSetProps",
      "end:layerSetProps",
      "start:setForegroundColor",
      "end:setForegroundColor",
      "start:batchPlay",
      "end:batchPlay",
    ]);

    // Layer creation, movement, duplication, transform, selection & saveAs.png
    const doc = ps.app.activeDocument;
    const pixelLayer = await doc.createPixelLayer({
      name: "MaskPaint",
      opacity: 50,
      blendMode: ps.constants.BlendMode.NORMAL,
    });
    expect(pixelLayer?.id).toBe(77);
    await pixelLayer.move(bgLayer, ps.constants.ElementPlacement.PLACEBEFORE);
    await pixelLayer.scale(50, 50, ps.constants.AnchorPosition.MIDDLECENTER);
    await pixelLayer.translate(12, -8);
    const dupLayer = await pixelLayer.duplicate(doc);
    expect(dupLayer?.id).toBe(77);
    const group = await doc.createLayerGroup({ name: "Group 1" });
    expect(group?.kind).toBe("group");
    await doc.selection.contract(2);
    await doc.selection.smooth(3);
    await doc.selection.selectAll();
    await doc.saveAs.png({ nativePath: "C:\\Users\\demo\\out.png" }, {}, true);

    const newDoc = await ps.app.documents.add({
      width: 512,
      height: 512,
      name: "GenDoc",
      mode: ps.constants.NewDocumentMode.RGB,
      fill: ps.constants.DocumentFill.TRANSPARENT,
    });
    expect(newDoc?.id).toBe(20);

    // Crop event forwards exact descriptor payload from HenjiBridge.8li v0.3.0
    const received: Array<{ event: string; descriptor: unknown }> = [];
    ps.action.addNotificationListener(["crop"], (event: string, descriptor?: unknown) => {
      received.push({ event, descriptor });
    });
    const cropDesc = {
      to: { left: -100, top: 0, right: 900, bottom: 600 },
      angle: 0,
      delete: true,
    };
    ctrl.dispatchPsEvent("crop", init.psState, cropDesc);
    expect(received).toEqual([{ event: "crop", descriptor: cropDesc }]);

    expect(domOps.map((o) => o.op)).toContain("layerMove");
    expect(domOps.map((o) => o.op)).toContain("layerScale");
    expect(domOps.map((o) => o.op)).toContain("layerTranslate");
    expect(domOps.map((o) => o.op)).toContain("selectionContract");
    expect(domOps.map((o) => o.op)).toContain("selectionSmooth");
    expect(domOps.map((o) => o.op)).toContain("selectionSelectAll");
    expect(domOps.map((o) => o.op)).toContain("saveAsPng");
  });

  it("synthesizes document and canvas events when noisy PS events arrive alongside state changes", () => {
    const bridge: MyGoBridge = {
      async call<T>(): Promise<T> {
        return {} as T;
      },
      on: () => () => {},
    };

    const ctrl = createDesktopPhotoshop(bridge, {
      version: "22.5.9",
      theme: "dark",
      activeDocumentId: null,
      documents: [],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ps = ctrl.photoshop as any;
    const events: string[] = [];
    ps.action.addNotificationListener(
      ["open", "close", "select", "make", "newDocument", "set"],
      (ev: string) => events.push(ev),
    );

    const openDocState = createFakeInit().psState!;
    openDocState.documents[0].selection = null;

    // 1. Noisy trailing event when a new document opened -> must still notify document sync ("select").
    ctrl.dispatchPsEvent("hostFocusChanged", openDocState);
    expect(events).toEqual(["select"]);
    expect(ps.app.activeDocument?.id).toBe(10);

    // 2. Identical state with noisy event -> must NOT trigger spurious refreshes.
    ctrl.dispatchPsEvent("hostFocusChanged", structuredClone(openDocState));
    expect(events).toEqual(["select"]);

    // 3. Noisy trailing event when selection bounds changed -> must still notify canvas change ("set").
    const withSel = structuredClone(openDocState);
    withSel.documents[0].selection = [113, 0, 958, 658];
    ctrl.dispatchPsEvent("toolModalStateChanged", withSel);
    expect(events).toEqual(["select", "set"]);

    // 4. Document closed with noisy event -> must notify "close".
    ctrl.dispatchPsEvent("MRUFileListChanged", {
      version: "22.5.9",
      theme: "dark",
      activeDocumentId: null,
      documents: [],
    });
    expect(events).toEqual(["select", "set", "close"]);
  });

  it("allows re-entrant nested core.executeAsModal without deadlocking while serializing top-level modals", async () => {
    const bridge: MyGoBridge = {
      async call<T>(): Promise<T> {
        return {} as T;
      },
      on: () => () => {},
    };
    const ctrl = createDesktopPhotoshop(bridge, createFakeInit().psState);
    const core = (
      ctrl.photoshop as {
        core: { executeAsModal: <T>(op: () => Promise<T>) => Promise<T> };
      }
    ).core;

    const trace: string[] = [];
    const first = core.executeAsModal(async () => {
      trace.push("outer1:start");
      const innerVal = await core.executeAsModal(async () => {
        trace.push("inner1:start");
        await new Promise((r) => setTimeout(r, 10));
        trace.push("inner1:end");
        return "nested-ok";
      });
      expect(innerVal).toBe("nested-ok");
      // Recovery nested modal after an inner error must also succeed.
      await expect(
        core.executeAsModal(async () => {
          throw new Error("inner-fail");
        }),
      ).rejects.toThrow("inner-fail");
      await core.executeAsModal(async () => {
        trace.push("recovery1");
      });
      trace.push("outer1:end");
      return "first-done";
    });
    const second = core.executeAsModal(async () => {
      trace.push("outer2");
      return "second-done";
    });

    await expect(Promise.all([first, second])).resolves.toEqual([
      "first-done",
      "second-done",
    ]);
    expect(trace).toEqual([
      "outer1:start",
      "inner1:start",
      "inner1:end",
      "recovery1",
      "outer1:end",
      "outer2",
    ]);
  });

  it("keeps held Document and Layer proxies live across mutating batchPlay calls (artboard + placeEvent)", async () => {
    const init = createFakeInit();
    let step = 0;
    const bridge: MyGoBridge = {
      async call<T>(method: string): Promise<T> {
        if (method === "DesktopHost.PsBatchPlay") {
          step += 1;
          const nextState = structuredClone(init.psState!);
          if (step === 1) {
            // Step 1: makeNewArtboard creates artboard id=200
            nextState.documents[0].width = 1952;
            nextState.documents[0].height = 1024;
            nextState.documents[0].layers = [
              {
                id: 200,
                name: "Artboard 2",
                kind: "group",
                visible: true,
                opacity: 100,
                isArtboard: true,
                layers: [],
                bounds: { left: 928, top: 0, right: 1952, bottom: 1024, width: 1024, height: 1024 },
              },
              {
                id: 100,
                name: "Artboard 1",
                kind: "group",
                visible: true,
                opacity: 100,
                isArtboard: true,
                layers: [init.psState!.documents[0].layers[0]],
                bounds: { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 },
              },
            ];
            nextState.documents[0].activeLayerIds = [200];
          } else {
            // Step 2: placeEvent adds smartObject id=201 inside artboard id=200
            nextState.documents[0].width = 1952;
            nextState.documents[0].height = 1024;
            nextState.documents[0].layers = [
              {
                id: 200,
                name: "Artboard 2",
                kind: "group",
                visible: true,
                opacity: 100,
                isArtboard: true,
                layers: [
                  {
                    id: 201,
                    name: "Placed Image",
                    kind: "smartObject",
                    visible: true,
                    opacity: 100,
                    bounds: { left: 928, top: 0, right: 1952, bottom: 1024, width: 1024, height: 1024 },
                  },
                ],
                bounds: { left: 928, top: 0, right: 1952, bottom: 1024, width: 1024, height: 1024 },
              },
            ];
            nextState.documents[0].activeLayerIds = [201];
          }
          return { results: [{}], state: nextState } as T;
        }
        return {} as T;
      },
      on: () => () => {},
    };

    const ctrl = createDesktopPhotoshop(bridge, init.psState);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ps = ctrl.photoshop as any;

    // Caller captures `target` BEFORE batchPlay (exact pattern used by artboard.ts & place-file-layer.ts)
    const target = ps.app.activeDocument;
    expect(target.layers.map((l: { id: number }) => l.id)).toEqual([1]);

    await ps.action.batchPlay([{ _obj: "make", _target: [{ _ref: "artboardSection" }] }]);
    expect(target).toBe(ps.app.activeDocument);
    expect(target.width).toBe(1952);
    expect(target.activeLayers[0]?.id).toBe(200);
    const artboardProxy = target.layers[0];
    expect(artboardProxy.id).toBe(200);
    expect(artboardProxy.layers).toHaveLength(0);

    await ps.action.batchPlay([{ _obj: "placeEvent", null: { _path: "/tmp/mock-img.png" } }]);
    expect(target.activeLayers[0]?.id).toBe(201);
    // Even the held `artboardProxy` reflects its newly nested child layer live!
    expect(artboardProxy.layers?.map((l: { id: number }) => l.id)).toEqual([201]);
  });

  it("syncs external prefs.json diffs into prefMap without self-write feedback loops and refreshes UI", async () => {
    const rpcCalls: Array<{ method: string; args: unknown[] }> = [];
    let nextDiff: DesktopPrefSyncDiff = { changed: false };
    let secretLookupCount = 0;
    let resolveDelayedPoll: ((d: DesktopPrefSyncDiff) => void) | null = null;

    const bridge: MyGoBridge = {
      async call<T>(method: string, ...args: unknown[]): Promise<T> {
        rpcCalls.push({ method, args });
        if (method === "DesktopHost.PrefPollChanges") {
          if (resolveDelayedPoll) {
            return await new Promise<T>((resolve) => {
              const fn = resolveDelayedPoll!;
              resolveDelayedPoll = (d) => {
                fn(d);
                resolve(d as T);
              };
            });
          }
          const cur = nextDiff;
          nextDiff = { changed: false };
          return cur as T;
        }
        if (method === "DesktopHost.SecretGet") {
          secretLookupCount += 1;
          return "" as T;
        }
        return undefined as T;
      },
      on: () => () => {},
    };

    const init = createFakeInit();
    init.prefs = {
      provider_enabled_fal: "false",
      hidden_models: '["old-model"]',
      keep_me: "1",
      remove_me: "bye",
    };

    const ctrl = createDesktopUxpAndOs(bridge, init);
    const storage = ctrl.uxp.storage as {
      localStorage: Storage;
      secureStorage: { getItem: (k: string) => Promise<Uint8Array | null> };
    };

    // Prime secret cache for fal and unrelated kie.
    await storage.secureStorage.getItem("api_key_fal");
    await storage.secureStorage.getItem("api_key_kie");
    expect(secretLookupCount).toBe(2);

    // 1. External edits from Manager (provider toggle + model toggle + ext config + key removal).
    nextDiff = {
      changed: true,
      set: {
        provider_enabled_fal: "true",
        hidden_models: '["ext:acme:m1"]',
        ext_cfg_acme: '{"endpoint":"https://example.com"}',
      },
      removed: ["remove_me"],
    };

    const syncRes = await ctrl.syncExternalPrefs();
    expect(syncRes.changed).toBe(true);
    expect(syncRes.changedKeys.sort()).toEqual([
      "ext_cfg_acme",
      "hidden_models",
      "provider_enabled_fal",
    ]);
    expect(syncRes.removedKeys).toEqual(["remove_me"]);

    // prefMap reflects all external updates without echoing any PrefSet / PrefRemove back to Go.
    expect(storage.localStorage.getItem("provider_enabled_fal")).toBe("true");
    expect(storage.localStorage.getItem("hidden_models")).toBe('["ext:acme:m1"]');
    expect(storage.localStorage.getItem("ext_cfg_acme")).toBe('{"endpoint":"https://example.com"}');
    expect(storage.localStorage.getItem("keep_me")).toBe("1");
    expect(storage.localStorage.getItem("remove_me")).toBeNull();
    expect(
      rpcCalls.filter(
        (c) =>
          c.method === "DesktopHost.PrefSet" ||
          c.method === "DesktopHost.PrefRemove" ||
          c.method === "DesktopHost.PrefClear",
      ),
    ).toHaveLength(0);

    // Only fal's secret cache entry was invalidated, not unrelated kie.
    await storage.secureStorage.getItem("api_key_kie");
    expect(secretLookupCount).toBe(2);
    await storage.secureStorage.getItem("api_key_fal");
    expect(secretLookupCount).toBe(3);

    // 2. Refresh dispatcher notifies model manager, snapshot broadcast, and extension hydration.
    const onModel = vi.fn();
    const onBroadcast = vi.fn();
    const onHydrate = vi.fn();
    dispatchExternalPrefsRefresh(syncRes, {
      extensionsReloaded: false,
      onModelAvailabilityChange: onModel,
      onBroadcastSnapshot: onBroadcast,
      onHydrateExtensions: onHydrate,
    });
    expect(onModel).toHaveBeenCalledTimes(1);
    expect(onBroadcast).toHaveBeenCalledTimes(1);
    expect(onHydrate).toHaveBeenCalledTimes(1);

    // When ExtRevision already reloaded extensions in the same tick, do not double-hydrate.
    onHydrate.mockClear();
    dispatchExternalPrefsRefresh(syncRes, {
      extensionsReloaded: true,
      onModelAvailabilityChange: onModel,
      onBroadcastSnapshot: onBroadcast,
      onHydrateExtensions: onHydrate,
    });
    expect(onHydrate).not.toHaveBeenCalled();

    // 3. In-flight local write during poll must not be clobbered by stale poll response.
    resolveDelayedPoll = () => {};
    const pendingPoll = ctrl.syncExternalPrefs();
    storage.localStorage.setItem("hidden_models", '["local-newest"]');
    resolveDelayedPoll({
      changed: true,
      set: { hidden_models: '["stale-external"]', other_ext: "yes" },
    });
    const racedRes = await pendingPoll;
    expect(storage.localStorage.getItem("hidden_models")).toBe('["local-newest"]');
    expect(storage.localStorage.getItem("other_ext")).toBe("yes");
    expect(racedRes.changedKeys).toEqual(["other_ext"]);

    // 4. Secret-only invalidation (e.g. Manager edited API key of already-enabled provider)
    //    clears ONLY the targeted secretCache entry and refreshes model availability.
    resolveDelayedPoll = null;
    const lookupsBefore = secretLookupCount;
    nextDiff = {
      changed: true,
      invalidatedSecrets: ["api_key_fal", "llm_api_key_fal"],
    };
    const secretOnlyRes = await ctrl.syncExternalPrefs();
    expect(secretOnlyRes.changed).toBe(true);
    expect(secretOnlyRes.changedKeys).toEqual([]);
    expect(secretOnlyRes.invalidatedSecrets).toEqual([
      "api_key_fal",
      "llm_api_key_fal",
    ]);

    // Unrelated kie remains cached; fal reloads from OS credential store.
    await storage.secureStorage.getItem("api_key_kie");
    expect(secretLookupCount).toBe(lookupsBefore);
    await storage.secureStorage.getItem("api_key_fal");
    expect(secretLookupCount).toBe(lookupsBefore + 1);

    onModel.mockClear();
    onBroadcast.mockClear();
    dispatchExternalPrefsRefresh(secretOnlyRes, {
      extensionsReloaded: false,
      onModelAvailabilityChange: onModel,
      onBroadcastSnapshot: onBroadcast,
    });
    expect(onModel).toHaveBeenCalledTimes(1);
    expect(onBroadcast).toHaveBeenCalledTimes(1);

    // 5. shown_extension_models external update triggers model refresh & snapshot broadcast.
    onModel.mockClear();
    onBroadcast.mockClear();
    nextDiff = {
      changed: true,
      set: { shown_extension_models: '["ext:acme:legacy"]' },
    };
    const shownExtRes = await ctrl.syncExternalPrefs();
    expect(shownExtRes.changedKeys).toEqual(["shown_extension_models"]);
    expect(storage.localStorage.getItem("shown_extension_models")).toBe(
      '["ext:acme:legacy"]',
    );
    dispatchExternalPrefsRefresh(shownExtRes, {
      extensionsReloaded: false,
      onModelAvailabilityChange: onModel,
      onBroadcastSnapshot: onBroadcast,
    });
    expect(onModel).toHaveBeenCalledTimes(1);
    expect(onBroadcast).toHaveBeenCalledTimes(1);
  });
});
