import { beforeEach, describe, expect, it, vi } from "vitest";

const { localItems } = vi.hoisted(() => ({
  localItems: new Map<string, string>(),
}));

vi.mock("../../globals", () => ({
  uxp: {
    storage: {
      localStorage: {
        getItem: (key: string) => localItems.get(key) ?? null,
        setItem: (key: string, value: string) => localItems.set(key, value),
        removeItem: (key: string) => localItems.delete(key),
      },
      secureStorage: {
        getItem: vi.fn(async () => null),
        setItem: vi.fn(async () => undefined),
        removeItem: vi.fn(async () => undefined),
      },
    },
  },
  os: {},
}));

import {
  getComfyUiConfig,
  getComfyUiConfigState,
  hasStoredComfyUiConfig,
  saveComfyUiConfig,
  saveComfyUiConfigState,
} from "../storage";
import { ComfyUiClient } from "./client";
import {
  configureSharedComfySyncForTests,
  createMemorySharedComfySyncFileAdapter,
  nativePathToUxpFileUrl,
  parseSharedComfySyncJson,
  probeLocalComfyAutoEnable,
  reconcileSharedComfyConfig,
  resetSharedComfySyncForTests,
  resolveSharedComfySyncCandidates,
  syncComfyConfigFromSharedFile,
  writeSharedComfyEndpoint,
} from "./shared-sync";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ComfyUI shared-sync state machine and fallback probe", () => {
  beforeEach(() => {
    localItems.clear();
    resetSharedComfySyncForTests();
  });

  it("auto-enables ComfyUI and adopts endpoint on first sync without setting enabledByUser", async () => {
    expect(hasStoredComfyUiConfig()).toBe(false);

    const adapter = createMemorySharedComfySyncFileAdapter(
      JSON.stringify({
        schemaVersion: 1,
        endpoint: "http://127.0.0.1:8189/",
        endpointUpdatedAt: 1000,
        autoEnableAt: 1000,
        updatedBy: "installer",
      }),
    );
    const readSpy = vi.spyOn(adapter, "readText");
    let now = 5_000;
    configureSharedComfySyncForTests({ fileAdapter: adapter, now: () => now });

    const first = await syncComfyConfigFromSharedFile();
    expect(first.found).toBe(true);
    expect(first.changed).toBe(true);
    expect(first.enabledChanged).toBe(true);
    expect(first.endpointChanged).toBe(true);
    expect(first.autoEnabled).toBe(true);
    expect(hasStoredComfyUiConfig()).toBe(true);
    expect(getComfyUiConfig()).toEqual({
      enabled: true,
      baseUrl: "http://127.0.0.1:8189",
    });
    expect(getComfyUiConfigState()).toEqual({
      enabled: true,
      baseUrl: "http://127.0.0.1:8189",
      endpointUpdatedAt: 1000,
      appliedAutoEnableAt: 1000,
    });
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Within throttle window (~3s), disk is not re-read.
    now += 1_500;
    const throttled = await syncComfyConfigFromSharedFile();
    expect(throttled.throttled).toBe(true);
    expect(throttled.changed).toBe(false);
    expect(readSpy).toHaveBeenCalledTimes(1);

    // After throttle window, same autoEnableAt does not re-trigger changes.
    now += 3_000;
    const second = await syncComfyConfigFromSharedFile();
    expect(second.throttled).toBeUndefined();
    expect(second.changed).toBe(false);
    expect(readSpy).toHaveBeenCalledTimes(2);
  });

  it("never re-enables after user manually disabled, but re-enables on a newer explicit installer sync", async () => {
    // User manually turns ComfyUI off at t=2000.
    saveComfyUiConfigState({ enabled: false }, { byUser: true, now: 2000 });
    expect(getComfyUiConfigState()).toMatchObject({
      enabled: false,
      enabledByUser: true,
      enabledUpdatedAt: 2000,
    });

    // Older or equal autoEnableAt (1500, then 2000) must NOT override user disable.
    const olderAdapter = createMemorySharedComfySyncFileAdapter(
      JSON.stringify({
        schemaVersion: 1,
        endpoint: "http://127.0.0.1:8188",
        endpointUpdatedAt: 1500,
        autoEnableAt: 1500,
        updatedBy: "installer",
      }),
    );
    const olderRes = await syncComfyConfigFromSharedFile({
      force: true,
      fileAdapter: olderAdapter,
    });
    expect(olderRes.config.enabled).toBe(false);
    expect(olderRes.enabledChanged).toBe(false);
    expect(olderRes.config.appliedAutoEnableAt).toBe(1500);

    const equalRes = reconcileSharedComfyConfig(getComfyUiConfigState(), {
      schemaVersion: 1,
      autoEnableAt: 2000,
      updatedBy: "installer",
    });
    expect(equalRes.next.enabled).toBe(false);
    expect(equalRes.enabledChanged).toBe(false);
    expect(equalRes.next.appliedAutoEnableAt).toBe(2000);

    // Preserving metadata across legacy saveComfyUiConfig calls.
    saveComfyUiConfig({ baseUrl: "http://127.0.0.1:8188" });
    expect(getComfyUiConfigState().enabledByUser).toBe(true);
    expect(getComfyUiConfigState().enabledUpdatedAt).toBe(2000);

    // A strictly newer explicit sync from installer (autoEnableAt=3000 > 2000) re-enables
    // while keeping enabledByUser untouched.
    const newerAdapter = createMemorySharedComfySyncFileAdapter(
      JSON.stringify({
        schemaVersion: 1,
        endpoint: "http://127.0.0.1:8188",
        endpointUpdatedAt: 3000,
        autoEnableAt: 3000,
        updatedBy: "installer",
      }),
    );
    const newerRes = await syncComfyConfigFromSharedFile({
      force: true,
      fileAdapter: newerAdapter,
    });
    expect(newerRes.config.enabled).toBe(true);
    expect(newerRes.autoEnabled).toBe(true);
    expect(newerRes.config.appliedAutoEnableAt).toBe(3000);
    expect(newerRes.config.enabledByUser).toBe(true);
    expect(newerRes.config.enabledUpdatedAt).toBe(2000);
  });

  it("merges endpoints via LWW and writes back PS endpoint while preserving autoEnableAt and excluding secrets", async () => {
    saveComfyUiConfigState(
      { enabled: true, baseUrl: "http://127.0.0.1:8190" },
      { now: 5000 },
    );

    // Older shared endpoint does not overwrite newer local endpoint.
    const stale = reconcileSharedComfyConfig(getComfyUiConfigState(), {
      schemaVersion: 1,
      endpoint: "http://127.0.0.1:8188",
      endpointUpdatedAt: 4000,
      updatedBy: "installer",
    });
    expect(stale.endpointChanged).toBe(false);
    expect(stale.next.baseUrl).toBe("http://127.0.0.1:8190");

    // Newer shared endpoint wins LWW.
    const fresher = reconcileSharedComfyConfig(getComfyUiConfigState(), {
      schemaVersion: 1,
      endpoint: "http://127.0.0.1:8192/",
      endpointUpdatedAt: 6000,
      updatedBy: "installer",
    });
    expect(fresher.endpointChanged).toBe(true);
    expect(fresher.next.baseUrl).toBe("http://127.0.0.1:8192");
    expect(fresher.next.endpointUpdatedAt).toBe(6000);

    // Reverse write-back preserves existing autoEnableAt and never leaks extra/secret fields.
    const adapter = createMemorySharedComfySyncFileAdapter(
      JSON.stringify({
        schemaVersion: 1,
        endpoint: "http://127.0.0.1:8188",
        endpointUpdatedAt: 1000,
        autoEnableAt: 2500,
        updatedBy: "installer",
        apiKey: "should-never-be-kept",
        token: "should-never-be-kept",
      }),
    );
    const wrote = await writeSharedComfyEndpoint(
      "http://127.0.0.1:8195/",
      7000,
      { fileAdapter: adapter },
    );
    expect(wrote).toBe(true);

    const writtenRaw = adapter.getText() ?? "";
    expect(writtenRaw).not.toContain("apiKey");
    expect(writtenRaw).not.toContain("token");
    expect(JSON.parse(writtenRaw)).toEqual({
      schemaVersion: 1,
      endpoint: "http://127.0.0.1:8195",
      endpointUpdatedAt: 7000,
      autoEnableAt: 2500,
      updatedBy: "ps-plugin",
    });
  });

  it("blocks invalid or credential-bearing URLs and resolves deduplicated UXP file:/ paths safely", async () => {
    for (const badUrl of [
      "ftp://127.0.0.1:8188",
      "javascript:alert(1)",
      "http://user:pass@127.0.0.1:8188",
      "https://secret@comfy.example.com",
    ]) {
      expect(
        parseSharedComfySyncJson(
          JSON.stringify({
            schemaVersion: 1,
            endpoint: badUrl,
            endpointUpdatedAt: 9999,
          }),
        ),
      ).toBeNull();

      const reconciled = reconcileSharedComfyConfig(getComfyUiConfigState(), {
        schemaVersion: 1,
        endpoint: badUrl,
        endpointUpdatedAt: 9999,
      });
      expect(reconciled.endpointChanged).toBe(false);
      expect(reconciled.next.baseUrl).toBe("http://127.0.0.1:8188");

      const adapter = createMemorySharedComfySyncFileAdapter(null);
      expect(
        await writeSharedComfyEndpoint(badUrl, 9999, { fileAdapter: adapter }),
      ).toBe(false);
      expect(adapter.getText()).toBeNull();
    }

    // Deduplicate Windows primary + UXP roaming secondary candidate.
    const winDedup = resolveSharedComfySyncCandidates({
      platform: "win32",
      homedir: "C:\\Users\\demo",
      dataFolderNativePath:
        "c:\\users\\demo\\AppData\\Roaming\\Adobe\\UXP\\PluginsStorage\\PHSP\\26\\PluginData",
    });
    expect(winDedup).toHaveLength(1);
    expect(winDedup[0].filePath).toBe(
      "C:/Users/demo/AppData/Roaming/HenjiAI-PS-Installer/comfyui-sync.json",
    );

    // Keep secondary candidate when roaming root differs from homedir.
    const winSplit = resolveSharedComfySyncCandidates({
      platform: "win32",
      homedir: "C:\\Users\\demo",
      dataFolderNativePath:
        "D:\\RoamingProfile\\Adobe\\UXP\\PluginsStorage\\PHSP\\26\\PluginData",
    });
    expect(winSplit).toHaveLength(2);
    expect(winSplit[1].filePath).toBe(
      "D:/RoamingProfile/HenjiAI-PS-Installer/comfyui-sync.json",
    );

    // macOS primary + safe UXP file:/ encoding for spaces, non-ASCII, # and ?.
    const macCandidates = resolveSharedComfySyncCandidates({
      platform: "darwin",
      homedir: "/Users/demo",
    });
    expect(macCandidates).toHaveLength(1);
    expect(nativePathToUxpFileUrl(macCandidates[0].filePath)).toBe(
      "file:/Users/demo/Library/Application%20Support/HenjiAI-PS-Installer/comfyui-sync.json",
    );
    expect(
      nativePathToUxpFileUrl(
        "C:\\Users\\demo\\测试 目录#1?2\\HenjiAI-PS-Installer\\comfyui-sync.json",
      ),
    ).toBe(
      "file:/C:/Users/demo/%E6%B5%8B%E8%AF%95%20%E7%9B%AE%E5%BD%95%231%3F2/HenjiAI-PS-Installer/comfyui-sync.json",
    );
  });

  it("only auto-enables on pure initial localhost probe when bridge + workflows exist and user did not write config", async () => {
    // 1. Vanilla ComfyUI (no bridge) on 8188 + bridge with 0 workflows on 8000 => must NOT auto-enable.
    const vanillaFetch = vi.fn(async (url: string) => {
      if (url === "http://127.0.0.1:8188/henjicc/ps/capabilities") {
        return jsonResponse({}, 404);
      }
      if (url === "http://127.0.0.1:8188/system_stats") {
        return jsonResponse({ system: { comfyui_version: "0.3.0" } });
      }
      if (url === "http://127.0.0.1:8000/henjicc/ps/capabilities") {
        return jsonResponse({
          bridgeAvailable: true,
          workflowSync: true,
          protocolVersion: 1,
        });
      }
      if (url === "http://127.0.0.1:8000/henjicc/ps/workflows") {
        return jsonResponse({ workflows: [] });
      }
      throw new Error("Connection refused");
    });

    const emptyProbe = await probeLocalComfyAutoEnable({
      client: new ComfyUiClient({ fetchImpl: vanillaFetch }),
      sharedFileFound: false,
    });
    expect(emptyProbe).toEqual({ autoEnabled: false, baseUrl: null });
    expect(hasStoredComfyUiConfig()).toBe(false);

    // Same session: second call is a no-op without issuing more fetches.
    const fetchCallsBeforeSecond = vanillaFetch.mock.calls.length;
    expect(
      await probeLocalComfyAutoEnable({
        client: new ComfyUiClient({ fetchImpl: vanillaFetch }),
        sharedFileFound: false,
      }),
    ).toEqual({ autoEnabled: false, baseUrl: null });
    expect(vanillaFetch).toHaveBeenCalledTimes(fetchCallsBeforeSecond);

    // 2. Fresh session: 8188 offline, 8000 has bridge + workflowSync + >= 1 workflow => auto-enables 8000.
    resetSharedComfySyncForTests();
    const readyFetch = vi.fn(async (url: string) => {
      if (url.startsWith("http://127.0.0.1:8188")) {
        throw new Error("Connection refused");
      }
      if (url === "http://127.0.0.1:8000/henjicc/ps/capabilities") {
        return jsonResponse({
          bridgeAvailable: true,
          workflowSync: true,
          protocolVersion: 1,
        });
      }
      if (url === "http://127.0.0.1:8000/henjicc/ps/workflows") {
        return jsonResponse({ workflows: [{ id: "wf-1", name: "Test" }] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const onAutoEnabled = vi.fn();
    const okProbe = await probeLocalComfyAutoEnable({
      client: new ComfyUiClient({ fetchImpl: readyFetch }),
      sharedFileFound: false,
      onAutoEnabled,
    });
    expect(okProbe).toEqual({
      autoEnabled: true,
      baseUrl: "http://127.0.0.1:8000",
    });
    expect(getComfyUiConfig()).toEqual({
      enabled: true,
      baseUrl: "http://127.0.0.1:8000",
    });
    expect(getComfyUiConfigState().enabledByUser).toBeUndefined();
    expect(onAutoEnabled).toHaveBeenCalledWith("http://127.0.0.1:8000");

    // 3. Fresh session: user writes comfyui_config while probe is in flight => must NOT clobber user choice.
    localItems.clear();
    resetSharedComfySyncForTests();
    const racingFetch = vi.fn(async (url: string) => {
      if (url === "http://127.0.0.1:8188/henjicc/ps/capabilities") {
        saveComfyUiConfigState({ enabled: false }, { byUser: true, now: 8000 });
        return jsonResponse({
          bridgeAvailable: true,
          workflowSync: true,
          protocolVersion: 1,
        });
      }
      if (url === "http://127.0.0.1:8188/henjicc/ps/workflows") {
        return jsonResponse({ workflows: [{ id: "wf-1", name: "Test" }] });
      }
      throw new Error("Connection refused");
    });

    const raced = await probeLocalComfyAutoEnable({
      client: new ComfyUiClient({ fetchImpl: racingFetch }),
      sharedFileFound: false,
    });
    expect(raced).toEqual({ autoEnabled: false, baseUrl: null });
    expect(getComfyUiConfigState()).toMatchObject({
      enabled: false,
      enabledByUser: true,
      enabledUpdatedAt: 8000,
    });
  });
});
