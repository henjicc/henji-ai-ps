import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  localStore: new Map<string, string>(),
  apiKeys: new Map<string, string>([["fal", "test-fal-key"]]),
  app: {
    documents: [] as Array<Record<string, unknown>>,
    activeDocument: null as Record<string, unknown> | null,
  },
}));

vi.mock("../../globals", () => ({
  os: { platform: () => "win32", arch: () => "x64" },
  photoshop: {},
  uxp: {
    host: { version: "27.0.0" },
    versions: { uxp: "8.0.0" },
    shell: { openExternal: vi.fn() },
    storage: {
      localStorage: {
        getItem: (key: string) => hoisted.localStore.get(key) ?? null,
        setItem: (key: string, value: string) =>
          hoisted.localStore.set(key, value),
        removeItem: (key: string) => hoisted.localStore.delete(key),
      },
      secureStorage: {
        getItem: vi.fn(async (key: string) => {
          for (const [providerId, apiKey] of hoisted.apiKeys.entries()) {
            if (key.toLowerCase().includes(providerId)) return apiKey;
          }
          return null;
        }),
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

vi.mock("../../photoshop/host", () => ({
  app: hoisted.app,
  core: { executeAsModal: vi.fn(async (cb: () => Promise<void>) => cb()) },
  action: {
    batchPlay: vi.fn(async () => [{}]),
    addNotificationListener: vi.fn(),
    removeNotificationListener: vi.fn(),
  },
  constants: {},
  imaging: {},
  fs: {},
  formats: {},
}));

import { LAYER_DECOMPOSITION_MODELS } from "../../features/tools/layer-decomposition/models";
import {
  clearLoadedExtensions,
  hydrateExtensions,
  type ExtensionDesktopBridge,
} from "../../infrastructure/extensions/runtime";
import { resetCredentialStoreCacheForTests } from "../../infrastructure/storage/credential-store";
import {
  getDefaultModel,
  getEraseModelId,
  getProviders,
  getToolParams,
  saveToolParams,
  saveUnifiedProviderApiKey,
  setDefaultModel,
  setEraseModelId,
  setProviderEnabled,
} from "../../infrastructure/storage";
import { useOutpaintStore } from "../../store/outpaint-store";
import {
  attachWebViewHost,
  buildHostSnapshot,
  type UxpWebViewElement,
} from "../host";
import type { HostToWebViewMessage, OutpaintStateResult } from "../protocol";
import { handleRpc } from "./rpc";

const IMG_EXT_ID = "ext:suite-ext:vendor/img:v1";
const UPSCALE_EXT_ID = "ext:suite-ext:vendor/upscale:4x";
const OUTPAINT_EXT_ID = "ext:suite-ext:vendor/outpaint:v1";
const ERASE_EXT_ID = "ext:suite-ext:vendor/erase:v1";

function createSuiteBridge(revision: string, enabled: boolean): ExtensionDesktopBridge {
  return {
    async call(method: string) {
      if (method === "DesktopHost.ExtListLoaded") {
        return {
          revision,
          extensions: enabled
            ? [
                {
                  id: "suite-ext",
                  hasWebSession: false,
                  manifest: {
                    schemaVersion: 1,
                    id: "suite-ext",
                    name: "Suite Ext",
                    version: "1.0.0",
                    contributes: {
                      provider: { id: "suite-ext", name: "Suite Ext" },
                      models: [
                        {
                          id: "vendor/img:v1",
                          name: "Ext Image",
                          kind: "image",
                          capabilities: ["generate", "edit"],
                        },
                        {
                          id: "vendor/upscale:4x",
                          name: "Ext Upscale",
                          kind: "upscale",
                        },
                        {
                          id: "vendor/outpaint:v1",
                          name: "Ext Outpaint",
                          kind: "outpaint",
                        },
                        {
                          id: "vendor/erase:v1",
                          name: "Ext Erase",
                          kind: "erase",
                        },
                      ],
                    },
                  },
                },
              ]
            : [],
        } as never;
      }
      return null as never;
    },
  };
}

function createFakeWebView() {
  const posted: HostToWebViewMessage[] = [];
  const webview = {
    postMessage(msg: HostToWebViewMessage) {
      posted.push(msg);
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as UxpWebViewElement;
  return { webview, posted };
}

describe("extension model selection persistence across startup and reload", () => {
  beforeEach(() => {
    hoisted.localStore.clear();
    clearLoadedExtensions();
    useOutpaintStore.getState().reset();
    setProviderEnabled("fal", true);
  });

  afterEach(() => {
    clearLoadedExtensions();
    useOutpaintStore.getState().reset();
    hoisted.localStore.clear();
    hoisted.apiKeys.clear();
    hoisted.apiKeys.set("fal", "test-fal-key");
    resetCredentialStoreCacheForTests();
  });

  it("preserves saved extension model choices when read before extensions load and restores them once loaded or re-enabled", async () => {
    setDefaultModel(IMG_EXT_ID);
    setEraseModelId(ERASE_EXT_ID);
    saveToolParams("image-upscale", { modelId: UPSCALE_EXT_ID });
    saveToolParams("outpaint", { modelId: OUTPAINT_EXT_ID });
    useOutpaintStore.getState().setModelId(OUTPAINT_EXT_ID);

    const { webview, posted } = createFakeWebView();
    const detach = attachWebViewHost("ai-gen-panel", webview);

    try {
      // 1. Before extensions load: reads fall back temporarily without mutating saved preferences or store.
      const snapBefore = await buildHostSnapshot();
      expect(snapBefore.settings.defaultModelId).not.toBe(IMG_EXT_ID);
      expect(snapBefore.settings.eraseModelId).not.toBe(ERASE_EXT_ID);
      expect(getDefaultModel()).toBe(IMG_EXT_ID);
      expect(getEraseModelId()).toBe(ERASE_EXT_ID);

      const upscaleBefore = (await handleRpc("upscale.getInit", {})) as {
        modelId: string;
      };
      expect(upscaleBefore.modelId).not.toBe(UPSCALE_EXT_ID);
      expect(getToolParams("image-upscale").modelId).toBe(UPSCALE_EXT_ID);

      const outpaintBefore = (await handleRpc(
        "outpaint.getState",
        {},
      )) as OutpaintStateResult;
      expect(outpaintBefore.defaultModelId).not.toBe(OUTPAINT_EXT_ID);
      expect(getToolParams("outpaint").modelId).toBe(OUTPAINT_EXT_ID);
      expect(useOutpaintStore.getState().modelId).toBe(OUTPAINT_EXT_ID);

      // Invalid/unloaded selection calls must not overwrite saved choices with a fallback model.
      await handleRpc("upscale.selectModel", { modelId: UPSCALE_EXT_ID });
      expect(getToolParams("image-upscale").modelId).toBe(UPSCALE_EXT_ID);
      await handleRpc("erase.setModelId", { modelId: ERASE_EXT_ID });
      expect(getEraseModelId()).toBe(ERASE_EXT_ID);

      // Running with an unloaded extension model must reject/fail rather than silently switching models.
      await expect(
        handleRpc("upscale.run", {
          modelId: UPSCALE_EXT_ID,
          params: {},
          destination: "new-document",
          reuse: false,
        }),
      ).rejects.toThrow("未启用或未加载");
      await expect(
        handleRpc("create.run", {
          modelId: IMG_EXT_ID,
          prompt: "test",
          attachCanvas: false,
          referenceImages: [],
          controls: {},
        }),
      ).rejects.toThrow("未启用或未加载");
      hoisted.app.activeDocument = { id: 1, width: 512, height: 512 };
      try {
        await expect(
          handleRpc("erase.startDrawing", {
            modelId: ERASE_EXT_ID,
            options: {},
          }),
        ).rejects.toThrow("未启用或未加载");
      } finally {
        hoisted.app.activeDocument = null;
      }
      const outpaintRunFail = (await handleRpc("outpaint.run", {
        modelId: OUTPAINT_EXT_ID,
        expansion: { top: 0, right: 100, bottom: 0, left: 0 },
      })) as { status: string; errorMessage?: string };
      expect(outpaintRunFail.status).toBe("failed");
      expect(outpaintRunFail.errorMessage).toContain("未启用或未加载");
      expect(getToolParams("outpaint").modelId).toBe(OUTPAINT_EXT_ID);

      // 2. Load extensions: saved selections recover automatically and push refresh notifications.
      posted.length = 0;
      await hydrateExtensions(createSuiteBridge("rev-1", true));

      await vi.waitFor(() => {
        const snapMsg = posted.find(
          (m): m is Extract<HostToWebViewMessage, { kind: "snapshot" }> =>
            m.kind === "snapshot" &&
            m.payload.upscaleModels.some((u) => u.id === UPSCALE_EXT_ID),
        );
        expect(snapMsg).toBeDefined();
        expect(snapMsg?.payload.settings.defaultModelId).toBe(IMG_EXT_ID);
        expect(snapMsg?.payload.settings.eraseModelId).toBe(ERASE_EXT_ID);

        const outpaintMsg = posted.find(
          (
            m,
          ): m is Extract<
            HostToWebViewMessage,
            { kind: "outpaint-state-changed" }
          > =>
            m.kind === "outpaint-state-changed" &&
            m.payload.models.some((o) => o.id === OUTPAINT_EXT_ID),
        );
        expect(outpaintMsg).toBeDefined();
        expect(outpaintMsg?.payload.defaultModelId).toBe(OUTPAINT_EXT_ID);
      });

      const upscaleAfter = (await handleRpc("upscale.getInit", {})) as {
        modelId: string;
      };
      expect(upscaleAfter.modelId).toBe(UPSCALE_EXT_ID);

      const outpaintAfter = (await handleRpc(
        "outpaint.getState",
        {},
      )) as OutpaintStateResult;
      expect(outpaintAfter.defaultModelId).toBe(OUTPAINT_EXT_ID);

      // 3. Disable extension temporarily, read states, then re-enable: choices still survive and recover.
      await hydrateExtensions(createSuiteBridge("rev-2", false));
      await buildHostSnapshot();
      await handleRpc("upscale.getInit", {});
      await handleRpc("outpaint.getState", {});
      expect(getDefaultModel()).toBe(IMG_EXT_ID);
      expect(getEraseModelId()).toBe(ERASE_EXT_ID);
      expect(getToolParams("image-upscale").modelId).toBe(UPSCALE_EXT_ID);
      expect(getToolParams("outpaint").modelId).toBe(OUTPAINT_EXT_ID);

      posted.length = 0;
      await hydrateExtensions(createSuiteBridge("rev-3", true));

      await vi.waitFor(() => {
        expect(
          posted.some(
            (m) =>
              m.kind === "snapshot" &&
              m.payload.settings.defaultModelId === IMG_EXT_ID &&
              m.payload.settings.eraseModelId === ERASE_EXT_ID &&
              m.payload.upscaleModels.some((u) => u.id === UPSCALE_EXT_ID),
          ),
        ).toBe(true);
        expect(
          posted.some(
            (m) =>
              m.kind === "outpaint-state-changed" &&
              m.payload.defaultModelId === OUTPAINT_EXT_ID,
          ),
        ).toBe(true);
      });
    } finally {
      detach();
    }
  });

  it("aligns layerDecomp.getInit with filtered/sorted snapshot layerModels without mutating saved preference", async () => {
    const modelsByProvider = new Map<string, (typeof LAYER_DECOMPOSITION_MODELS)[number]>();
    for (const model of LAYER_DECOMPOSITION_MODELS) {
      const pid = model.providerId.toLowerCase();
      if (!modelsByProvider.has(pid)) {
        modelsByProvider.set(pid, model);
      }
    }
    const enabledModel = modelsByProvider.get("fal");
    const disabledModel = [...modelsByProvider.values()].find(
      (m) => m.providerId.toLowerCase() !== "fal",
    );
    expect(enabledModel).toBeDefined();
    expect(disabledModel).toBeDefined();

    const enabledProvider = enabledModel!.providerId.toLowerCase();
    const disabledProvider = disabledModel!.providerId.toLowerCase();

    for (const p of getProviders()) {
      setProviderEnabled(p.id, false);
    }
    hoisted.apiKeys.clear();
    hoisted.apiKeys.set(enabledProvider, "test-enabled-key");
    // Keep disabledProvider toggled on without an API key (matches defaultEnabled=true without key).
    setProviderEnabled(enabledProvider, true);
    setProviderEnabled(disabledProvider, true);

    saveToolParams("layer-decomposition", { modelId: disabledModel!.id });

    const snap = await buildHostSnapshot();
    expect(snap.layerModels.length).toBeGreaterThan(0);
    expect(snap.layerModels.some((m) => m.id === disabledModel!.id)).toBe(false);

    const initWithFallback = (await handleRpc("layerDecomp.getInit", {})) as {
      modelId: string;
    };
    expect(initWithFallback.modelId).toBe(snap.layerModels[0].id);
    expect(getToolParams("layer-decomposition").modelId).toBe(disabledModel!.id);

    // Disable all providers -> returns empty string and preserves saved preference.
    setProviderEnabled(enabledProvider, false);
    const snapEmpty = await buildHostSnapshot();
    expect(snapEmpty.layerModels).toEqual([]);
    const initEmpty = (await handleRpc("layerDecomp.getInit", {})) as {
      modelId: string;
    };
    expect(initEmpty.modelId).toBe("");
    expect(getToolParams("layer-decomposition").modelId).toBe(disabledModel!.id);

    // Supply key for the saved model's provider -> restores saved model.
    await saveUnifiedProviderApiKey(disabledProvider, "test-restored-key");
    const initRestored = (await handleRpc("layerDecomp.getInit", {})) as {
      modelId: string;
    };
    expect(initRestored.modelId).toBe(disabledModel!.id);
  });
});
