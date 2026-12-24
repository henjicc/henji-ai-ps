import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodePng } from "../infrastructure/comfyui/png-encoder";
import { createDesktopPhotoshop } from "./ps-shim";
import type { DesktopInitInfo, MyGoBridge } from "./types";
import { createDesktopUxpAndOs } from "./uxp-shim";

/**
 * End-to-end Stage 6.2 spike test:
 * Exercises the real shared business modules (`readSelectionBounds` -> `getSelectionCapture`
 * -> mock remote generation fetch -> `placeImageToSelection`) running strictly on top of
 * our desktop `uxp`/`photoshop` shims (zero UXP host runtime).
 */
describe("Stage 6.2 companion end-to-end spike: selection -> generate -> place", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("captures selection via imaging bridge, fetches generated PNG, and places via single-step placeCompound", async () => {
    const placeCompoundCalls: Array<Record<string, unknown>> = [];
    const captureCalls: Array<Record<string, unknown>> = [];

    const initialState: NonNullable<DesktopInitInfo["psState"]> = {
      version: "22.5.9",
      theme: "darkest",
      activeDocumentId: 101,
      documents: [
        {
          id: 101,
          title: "spike.psd",
          name: "spike.psd",
          width: 800,
          height: 600,
          resolution: 72,
          depth: 8,
          mode: "RGB",
          selection: [100, 120, 356, 376],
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
    };

    const bridge: MyGoBridge = {
      async call<T>(method: string, ...args: unknown[]): Promise<T> {
        if (method === "DesktopHost.PsBatchPlay") {
          const descriptors = args[0] as Array<{
            _obj?: string;
            _target?: Array<{ _property?: string }>;
          }>;
          if (
            descriptors[0]?._obj === "get" &&
            descriptors[0]?._target?.[0]?._property === "selection"
          ) {
            return {
              results: [
                {
                  selection: {
                    left: { _unit: "pixelsUnit", _value: 100 },
                    top: { _unit: "pixelsUnit", _value: 120 },
                    right: { _unit: "pixelsUnit", _value: 356 },
                    bottom: { _unit: "pixelsUnit", _value: 376 },
                  },
                },
              ],
              state: null,
            } as T;
          }
          // Artboard context query -> non-artboard document
          return { results: [{ _obj: "error", message: "not artboard" }], state: null } as T;
        }
        if (method === "DesktopHost.PsCapturePixels") {
          captureCalls.push(args[0] as Record<string, unknown>);
          // 4x4 bright blue sRGB sample
          const rgb = new Uint8Array(4 * 4 * 3);
          for (let i = 0; i < 4 * 4; i++) {
            rgb[i * 3] = 20;
            rgb[i * 3 + 1] = 100;
            rgb[i * 3 + 2] = 220;
          }
          return {
            width: 4,
            height: 4,
            components: 3,
            sourceBounds: { left: 100, top: 120, right: 356, bottom: 376 },
            dataBase64: Buffer.from(rgb).toString("base64"),
            hasSelection: true,
          } as T;
        }
        if (method === "DesktopHost.PsPlaceCompound") {
          placeCompoundCalls.push(args[0] as Record<string, unknown>);
          const next = structuredClone(initialState);
          next.documents[0].layers.unshift({
            id: 202,
            name: "Spike Result",
            kind: "smartObject",
            visible: true,
            opacity: 100,
            bounds: {
              left: 100,
              top: 120,
              right: 356,
              bottom: 376,
              width: 256,
              height: 256,
            },
          });
          next.documents[0].activeLayerIds = [202];
          return {
            layerId: 202,
            layerName: "Spike Result",
            nativeWidth: 16,
            nativeHeight: 16,
            rect: [100, 120, 356, 376],
            state: next,
          } as T;
        }
        return {} as T;
      },
      on: () => () => {},
    };

    const init: DesktopInitInfo = {
      platform: "win32",
      arch: "x64",
      locale: "zh-CN",
      homeDir: "C:\\Users\\demo",
      dataDir: "C:\\Users\\demo\\data",
      tempDir: "C:\\Users\\demo\\tmp",
      sharedInstallerDir: "C:\\Users\\demo\\shared",
      prefs: { layer_color: "violet" },
      proxyBaseUrl: "http://127.0.0.1:45678",
      proxyToken: "tok",
      bridgeStatus: { connected: true, psVersion: "22.5.9", theme: "darkest" },
      psState: initialState,
    };

    const uxpCtrl = createDesktopUxpAndOs(bridge, init);
    const psCtrl = createDesktopPhotoshop(bridge, initialState);

    const prevDesktopHost = (
      globalThis as { __HENJI_DESKTOP_HOST__?: unknown }
    ).__HENJI_DESKTOP_HOST__;
    const prevFetch = globalThis.fetch;

    // Produce a real valid 16x16 PNG as mock model output.
    const genRgba = new Uint8Array(16 * 16 * 4);
    for (let i = 0; i < 16 * 16; i++) {
      genRgba[i * 4] = 240;
      genRgba[i * 4 + 1] = 80;
      genRgba[i * 4 + 2] = 40;
      genRgba[i * 4 + 3] = 255;
    }
    const generatedPng = encodePng(genRgba, 16, 16, 4);

    try {
      (
        globalThis as { __HENJI_DESKTOP_HOST__?: unknown }
      ).__HENJI_DESKTOP_HOST__ = {
        uxp: uxpCtrl.uxp,
        os: uxpCtrl.os,
        photoshop: psCtrl.photoshop,
      };
      globalThis.fetch = vi.fn(async () => {
        const body = generatedPng.buffer.slice(
          generatedPng.byteOffset,
          generatedPng.byteOffset + generatedPng.byteLength,
        ) as ArrayBuffer;
        return new Response(body, {
          status: 200,
          headers: {
            "content-type": "image/png",
            "content-length": String(generatedPng.byteLength),
          },
        });
      }) as unknown as typeof fetch;

      const { getSelectionBounds, getSelectionCapture } = await import(
        "../photoshop/queries/selection"
      );
      const { placeImageToSelection } = await import(
        "../photoshop/commands/layer"
      );

      // 1. Read selection bounds from desktop Photoshop bridge
      const bounds = await getSelectionBounds(101);
      expect(bounds).toEqual({
        left: 100,
        top: 120,
        right: 356,
        bottom: 376,
        width: 256,
        height: 256,
      });

      // 2. Capture selection via direct imaging bridge -> JPEG data URL + registration reference
      const capture = await getSelectionCapture(1024, 256, 101, undefined, bounds!);
      expect(capture.base64).toMatch(/^data:image\/jpeg;base64,/);
      expect(capture.registrationReference).not.toBeNull();
      expect(captureCalls).toHaveLength(1);

      // 3. Place generated image back onto selection via single-step placeCompound
      const placedLayerId = await placeImageToSelection(
        "https://cdn.example.com/generated.png",
        bounds,
        "Spike Result",
        6,
        101,
        "selection",
      );
      expect(placedLayerId).toBe(202);
      expect(placeCompoundCalls).toHaveLength(1);
      expect(placeCompoundCalls[0]).toMatchObject({
        documentId: 101,
        layerName: "Spike Result",
        layerColor: "violet",
        maskMode: "selection",
        feather: 6,
        bounds: [100, 120, 356, 376],
      });
    } finally {
      (
        globalThis as { __HENJI_DESKTOP_HOST__?: unknown }
      ).__HENJI_DESKTOP_HOST__ = prevDesktopHost;
      globalThis.fetch = prevFetch;
    }
  });
});
