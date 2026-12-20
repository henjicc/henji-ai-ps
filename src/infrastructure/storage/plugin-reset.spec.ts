import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockState } = vi.hoisted(() => ({
  mockState: {
    localItems: new Map<string, string>(),
    secureItems: new Map<string, Uint8Array>(),
    dataFolder: null as FakeFolder | null,
    sharedFiles: new Map<string, string>(),
    platform: "win32",
    homedir: "C:\\Users\\demo",
  },
}));

interface FakeFile {
  name: string;
  isFile: true;
  isFolder: false;
  content: string | ArrayBuffer;
  read: () => Promise<string | ArrayBuffer>;
  write: (data: string | ArrayBuffer) => Promise<number>;
  delete: () => Promise<number>;
  getMetadata: () => Promise<{ size: number }>;
}

interface FakeFolder {
  name: string;
  nativePath?: string;
  isFile: false;
  isFolder: true;
  children: Map<string, FakeFile | FakeFolder>;
  getEntries: () => Promise<Array<FakeFile | FakeFolder>>;
  getEntry: (name: string) => Promise<FakeFile | FakeFolder>;
  createFile: (name: string) => Promise<FakeFile>;
  createFolder: (name: string) => Promise<FakeFolder>;
  delete: () => Promise<number>;
}

function createFakeFile(
  parent: FakeFolder,
  name: string,
  initialContent: string | ArrayBuffer = "",
): FakeFile {
  const file: FakeFile = {
    name,
    isFile: true,
    isFolder: false,
    content: initialContent,
    async read() {
      return file.content;
    },
    async write(data: string | ArrayBuffer) {
      file.content = data;
      return typeof data === "string" ? data.length : data.byteLength;
    },
    async delete() {
      parent.children.delete(name);
      return 0;
    },
    async getMetadata() {
      const size =
        typeof file.content === "string"
          ? file.content.length
          : file.content.byteLength;
      return { size };
    },
  };
  parent.children.set(name, file);
  return file;
}

function createFakeFolder(
  name: string,
  parent?: FakeFolder,
  nativePath?: string,
): FakeFolder {
  const folder: FakeFolder = {
    name,
    nativePath,
    isFile: false,
    isFolder: true,
    children: new Map(),
    async getEntries() {
      return Array.from(folder.children.values());
    },
    async getEntry(childName: string) {
      const entry = folder.children.get(childName);
      if (!entry) {
        throw new Error(`Could not find an entry of '${name}/${childName}'`);
      }
      return entry;
    },
    async createFile(childName: string) {
      const existing = folder.children.get(childName);
      if (existing && existing.isFile) return existing;
      return createFakeFile(folder, childName, "");
    },
    async createFolder(childName: string) {
      const existing = folder.children.get(childName);
      if (existing && existing.isFolder) return existing;
      return createFakeFolder(childName, folder);
    },
    async delete() {
      parent?.children.delete(name);
      return 0;
    },
  };
  if (parent) {
    parent.children.set(name, folder);
  }
  return folder;
}

vi.mock("../../globals", () => ({
  uxp: {
    storage: {
      localStorage: {
        getItem: (key: string) => mockState.localItems.get(key) ?? null,
        setItem: (key: string, value: string) => {
          mockState.localItems.set(key, value);
        },
        removeItem: (key: string) => {
          mockState.localItems.delete(key);
        },
        clear: () => {
          mockState.localItems.clear();
        },
      },
      secureStorage: {
        getItem: async (key: string) => mockState.secureItems.get(key) ?? null,
        setItem: async (key: string, value: Uint8Array) => {
          mockState.secureItems.set(key, value);
        },
        removeItem: async (key: string) => {
          mockState.secureItems.delete(key);
        },
      },
      localFileSystem: {
        getDataFolder: async () => {
          if (!mockState.dataFolder) {
            throw new Error("No data folder mounted");
          }
          return mockState.dataFolder;
        },
        getEntryWithUrl: async (url: string) => {
          const content = mockState.sharedFiles.get(url);
          if (content === undefined) {
            throw new Error(`Entry not found: ${url}`);
          }
          return {
            name: "plugin-reset.json",
            isFile: true,
            isFolder: false,
            read: async () => content,
          };
        },
      },
      formats: {
        utf8: Symbol("utf8"),
        binary: Symbol("binary"),
      },
    },
  },
  os: {
    platform: () => mockState.platform,
    homedir: () => mockState.homedir,
  },
}));

import { analyzeComfyApiPrompt } from "../comfyui/graph-analyzer";
import {
  nativePathToUxpFileUrl,
  resolveSharedInstallerFileCandidates,
} from "../comfyui/shared-sync";
import {
  COMFY_WORKFLOWS_FOLDER_NAME,
  ComfyWorkflowRepository,
  createMemoryWorkflowFileStorage,
  createUxpWorkflowFileStorage,
} from "../comfyui/workflow-repository";
import { getProviders } from "./index";
import {
  applyPendingPluginResetIfNeeded,
  collectKnownSecureStorageKeys,
  parsePluginResetJson,
  PLUGIN_LAST_RESET_AT_KEY,
  PLUGIN_RESET_FILE_NAME,
  type LocalStorageLike,
  type SecureStorageLike,
} from "./plugin-reset";

function makeWorkflowPkg(id: string, name: string) {
  return analyzeComfyApiPrompt(
    {
      "1": { class_type: "CLIPTextEncode", inputs: { text: "test" } },
      "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
    },
    { id, name, updatedAt: "2026-12-01T00:00:00.000Z" },
  );
}

function encodeSecret(text: string): Uint8Array {
  return new Uint8Array(Array.from(text, (ch) => ch.charCodeAt(0)));
}

function createMapLocalStorage(
  initial: Record<string, string> = {},
  options: { withClear?: boolean; withKeyEnum?: boolean } = {},
): LocalStorageLike & { dump(): Record<string, string> } {
  const map = new Map<string, string>(Object.entries(initial));
  const storage: LocalStorageLike & { dump(): Record<string, string> } = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
  if (options.withClear) {
    storage.clear = () => {
      map.clear();
    };
  }
  if (options.withKeyEnum) {
    Object.defineProperty(storage, "length", {
      get: () => map.size,
      enumerable: true,
    });
    storage.key = (index: number) => Array.from(map.keys())[index] ?? null;
  }
  return storage;
}

describe("startup plugin-reset.json self-cleanup", () => {
  beforeEach(() => {
    mockState.localItems.clear();
    mockState.secureItems.clear();
    mockState.sharedFiles.clear();
    mockState.platform = "win32";
    mockState.homedir = "C:\\Users\\demo";
    mockState.dataFolder = createFakeFolder(
      "PluginData",
      undefined,
      "C:\\Users\\demo\\AppData\\Roaming\\Adobe\\UXP\\PluginsStorage\\PHSP\\26\\External\\henji\\PluginData",
    );
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("enforces watermark idempotency per PS instance without deleting plugin-reset.json", async () => {
    let resetFileText = JSON.stringify({
      schemaVersion: 1,
      requestedAt: 1766245959000,
      scopes: { settingsAndCache: true, apiKeys: false },
    });
    const readResetFileText = vi.fn(async () => resetFileText);

    const ps2025Local = createMapLocalStorage(
      { ui_language: "en", default_model: "kie-gpt-image-2" },
      { withClear: true },
    );
    const ps2026Local = createMapLocalStorage(
      { ui_language: "zh", default_model: "fal-flux" },
      { withClear: true },
    );

    const clearHistory = vi.fn(async () => {});
    const clearWorkflows = vi.fn(async () => ({
      removedCount: 0,
      remainingCount: 0,
    }));

    // First startup on PS 2025 consumes the reset command.
    const first = await applyPendingPluginResetIfNeeded({
      readResetFileText,
      localStorage: ps2025Local,
      clearTaskHistory: clearHistory,
      clearSyncedWorkflows: clearWorkflows,
    });
    expect(first).toMatchObject({
      applied: true,
      reason: "applied",
      requestedAt: 1766245959000,
      clearedSettingsAndCache: true,
      clearedApiKeys: false,
      watermarkUpdated: true,
    });
    expect(ps2025Local.dump()).toEqual({
      [PLUGIN_LAST_RESET_AT_KEY]: "1766245959000",
    });
    expect(clearHistory).toHaveBeenCalledTimes(1);

    // User saves new preferences; re-running with the same requestedAt is a no-op.
    ps2025Local.setItem("ui_language", "en");
    const repeat = await applyPendingPluginResetIfNeeded({
      readResetFileText,
      localStorage: ps2025Local,
      clearTaskHistory: clearHistory,
      clearSyncedWorkflows: clearWorkflows,
    });
    expect(repeat.applied).toBe(false);
    expect(repeat.reason).toBe("already_applied");
    expect(ps2025Local.getItem("ui_language")).toBe("en");
    expect(clearHistory).toHaveBeenCalledTimes(1);

    // A second PS version on the same machine consumes the same shared file once.
    const ps2026Run = await applyPendingPluginResetIfNeeded({
      readResetFileText,
      localStorage: ps2026Local,
      clearTaskHistory: clearHistory,
      clearSyncedWorkflows: clearWorkflows,
    });
    expect(ps2026Run.applied).toBe(true);
    expect(ps2026Local.dump()).toEqual({
      [PLUGIN_LAST_RESET_AT_KEY]: "1766245959000",
    });

    // A strictly newer requestedAt executes again on PS 2025 and advances watermark.
    resetFileText = JSON.stringify({
      schemaVersion: 1,
      requestedAt: 1766245959999,
      scopes: { settingsAndCache: true, apiKeys: false },
    });
    const newer = await applyPendingPluginResetIfNeeded({
      readResetFileText,
      localStorage: ps2025Local,
      clearTaskHistory: clearHistory,
      clearSyncedWorkflows: clearWorkflows,
    });
    expect(newer.applied).toBe(true);
    expect(ps2025Local.dump()).toEqual({
      [PLUGIN_LAST_RESET_AT_KEY]: "1766245959999",
    });
  });

  it("settingsAndCache-only clears localStorage, task-history v1/v2/v3, and synced workflows while preserving API keys and imported workflows", async () => {
    const dataFolder = mockState.dataFolder!;
    // Seed legacy and current task-history folders (including nested subdir in v3).
    const v3 = createFakeFolder("task-history-v3", dataFolder);
    createFakeFile(v3, "history.json", '{"version":3,"tasks":[]}');
    const nested = createFakeFolder("nested-assets", v3);
    createFakeFile(nested, "t1_result_0.bin", new ArrayBuffer(8));
    const v2 = createFakeFolder("task-history-v2", dataFolder);
    createFakeFile(v2, "old.bin", new ArrayBuffer(4));
    const v1 = createFakeFolder("task-history-v1", dataFolder);
    createFakeFile(v1, "legacy.json", "{}");

    // Seed ComfyUI workflows: one user-imported + one synced.
    const repo = new ComfyWorkflowRepository({
      storage: createUxpWorkflowFileStorage(),
      now: () => "2026-12-20T00:00:00.000Z",
    });
    await repo.upsert(makeWorkflowPkg("wf_user_custom", "My Custom Flow"), {
      source: "imported",
    });
    await repo.upsert(makeWorkflowPkg("wf_synced_cache", "Manager Synced Flow"), {
      source: "synced",
    });

    // Seed localStorage (current + legacy + dynamic keys) and secureStorage API keys.
    mockState.localItems.set("ui_language", "en");
    mockState.localItems.set("default_model", "kie-gpt-image-2");
    mockState.localItems.set("default_edit_model", "legacy-edit");
    mockState.localItems.set("default_gen_model", "legacy-gen");
    mockState.localItems.set("create_mask_mode", "auto");
    mockState.localItems.set("edit_mask_mode", "hidden");
    mockState.localItems.set("provider_enabled_kie", "false");
    mockState.localItems.set("llm_provider_enabled_deepseek", "false");
    mockState.localItems.set("tool_params_quick-save", '{"quality":9}');
    mockState.localItems.set("comfyui_config", '{"enabled":true,"baseUrl":"http://127.0.0.1:8188"}');

    mockState.secureItems.set("api_key_kie", encodeSecret("sk-kie-keep"));
    mockState.secureItems.set("api_key_comfyui", encodeSecret("comfy-keep"));
    mockState.secureItems.set("llm_api_key_deepseek", encodeSecret("sk-ds-keep"));

    // Place plugin-reset.json in the standard Windows shared path.
    const resetUrl = nativePathToUxpFileUrl(
      "C:/Users/demo/AppData/Roaming/HenjiAI-PS-Installer/plugin-reset.json",
    );
    mockState.sharedFiles.set(
      resetUrl,
      JSON.stringify({
        schemaVersion: 1,
        requestedAt: 1766246000000,
        scopes: { settingsAndCache: true, apiKeys: false },
      }),
    );

    const res = await applyPendingPluginResetIfNeeded();
    expect(res).toMatchObject({
      applied: true,
      reason: "applied",
      clearedSettingsAndCache: true,
      clearedApiKeys: false,
      watermarkUpdated: true,
    });

    // localStorage only keeps the watermark.
    expect(Object.fromEntries(mockState.localItems.entries())).toEqual({
      [PLUGIN_LAST_RESET_AT_KEY]: "1766246000000",
    });

    // task-history-v1/v2/v3 are all removed, while comfyui-workflows-v1 stays intact.
    expect(dataFolder.children.has("task-history-v3")).toBe(false);
    expect(dataFolder.children.has("task-history-v2")).toBe(false);
    expect(dataFolder.children.has("task-history-v1")).toBe(false);
    expect(dataFolder.children.has(COMFY_WORKFLOWS_FOLDER_NAME)).toBe(true);

    // Only synced workflow removed; user-imported workflow preserved.
    const remainingWorkflows = await repo.list();
    expect(remainingWorkflows.map((r) => [r.pkg.id, r.source])).toEqual([
      ["wf_user_custom", "imported"],
    ]);

    // API keys and ComfyUI token remain untouched.
    expect(mockState.secureItems.has("api_key_kie")).toBe(true);
    expect(mockState.secureItems.has("api_key_comfyui")).toBe(true);
    expect(mockState.secureItems.has("llm_api_key_deepseek")).toBe(true);
  });

  it("clears known static, legacy, dynamic, and enumerated localStorage keys when clear() is unavailable, and does not create workflow files when absent", async () => {
    const localWithoutClear = createMapLocalStorage(
      {
        default_model: "kie-gpt-image-2",
        default_edit_model: "old-edit",
        default_gen_model: "old-gen",
        create_mask_mode: "hidden",
        edit_mask_mode: "auto",
        provider_enabled_apimart: "false",
        llm_provider_enabled_kimi: "false",
        tool_params_image_custom_extra: '{"x":1}',
        "tool_params_image-upscale": '{"scale":2}',
        henji_onboarding_dismissed_v1: "1",
        [PLUGIN_LAST_RESET_AT_KEY]: "1000",
      },
      { withClear: false, withKeyEnum: true },
    );
    const workflowStorage = createMemoryWorkflowFileStorage();
    const workflowRepo = new ComfyWorkflowRepository({ storage: workflowStorage });

    const res = await applyPendingPluginResetIfNeeded({
      readResetFileText: async () =>
        JSON.stringify({
          schemaVersion: 1,
          requestedAt: 2000,
          scopes: { settingsAndCache: true, apiKeys: false },
        }),
      localStorage: localWithoutClear,
      clearTaskHistory: async () => {},
      clearSyncedWorkflows: () => workflowRepo.clearSyncedWorkflows(),
    });

    expect(res.applied).toBe(true);
    expect(localWithoutClear.dump()).toEqual({
      [PLUGIN_LAST_RESET_AT_KEY]: "2000",
    });
    // No workflows.json or backup should be created when no workflow file existed.
    expect(workflowStorage.snapshotFiles()).toEqual({});
  });

  it("apiKeys-only clears all secureStorage keys (cloud + comfyui + LLM) and calls clear() when available, while preserving localStorage settings", async () => {
    const local = createMapLocalStorage(
      {
        ui_language: "en",
        default_model: "volcengine-seedream",
        comfyui_config: '{"enabled":true,"baseUrl":"http://127.0.0.1:8188"}',
      },
      { withClear: true },
    );

    const secureMap = new Map<string, Uint8Array>();
    for (const key of collectKnownSecureStorageKeys()) {
      secureMap.set(key, encodeSecret(`secret-for-${key}`));
    }
    secureMap.set("api_key_extra_unknown", encodeSecret("extra-secret"));

    const removedKeys: string[] = [];
    const clearSpy = vi.fn(async () => {
      secureMap.clear();
    });
    const secure: SecureStorageLike = {
      removeItem: vi.fn(async (key: string) => {
        removedKeys.push(key);
        // Simulate UXP throwing NotFoundError for a missing/uninitialized key.
        if (key === "llm_api_key_groq") {
          throw new Error("Entry not found");
        }
        secureMap.delete(key);
      }),
      clear: clearSpy,
    };

    const clearHistorySpy = vi.fn(async () => {});
    const clearWorkflowsSpy = vi.fn(async () => ({
      removedCount: 0,
      remainingCount: 0,
    }));

    const res = await applyPendingPluginResetIfNeeded({
      readResetFileText: async () =>
        JSON.stringify({
          schemaVersion: 1,
          requestedAt: 1766247000000,
          scopes: { settingsAndCache: false, apiKeys: true },
        }),
      localStorage: local,
      secureStorage: secure,
      clearTaskHistory: clearHistorySpy,
      clearSyncedWorkflows: clearWorkflowsSpy,
    });

    expect(res).toMatchObject({
      applied: true,
      reason: "applied",
      clearedSettingsAndCache: false,
      clearedApiKeys: true,
      watermarkUpdated: true,
    });

    // Every configured cloud provider + comfyui + LLM keys were explicitly removed.
    for (const provider of getProviders()) {
      expect(removedKeys).toContain(`api_key_${provider.id}`);
    }
    expect(removedKeys).toContain("api_key_comfyui");
    expect(removedKeys).toContain("llm_api_key_deepseek");
    expect(removedKeys).toContain("llm_api_key_custom");
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(secureMap.size).toBe(0);

    // Ordinary settings, task history, and workflows remain untouched.
    expect(local.dump()).toEqual({
      ui_language: "en",
      default_model: "volcengine-seedream",
      comfyui_config: '{"enabled":true,"baseUrl":"http://127.0.0.1:8188"}',
      [PLUGIN_LAST_RESET_AT_KEY]: "1766247000000",
    });
    expect(clearHistorySpy).not.toHaveBeenCalled();
    expect(clearWorkflowsSpy).not.toHaveBeenCalled();
  });

  it("resolves portable PS / macOS candidate paths for plugin-reset.json and consumes portable fallback", async () => {
    const portableCandidates = resolveSharedInstallerFileCandidates(
      {
        platform: "win32",
        homedir: "C:\\Users\\demo",
        dataFolderNativePath:
          "D:\\PortablePS\\AppData\\Roaming\\Adobe\\UXP\\PluginsStorage\\PHSP\\26\\External\\henji\\PluginData",
      },
      PLUGIN_RESET_FILE_NAME,
    );
    expect(portableCandidates.map((c) => c.filePath)).toEqual([
      "C:/Users/demo/AppData/Roaming/HenjiAI-PS-Installer/plugin-reset.json",
      "D:/PortablePS/AppData/Roaming/HenjiAI-PS-Installer/plugin-reset.json",
    ]);

    const macCandidates = resolveSharedInstallerFileCandidates(
      {
        platform: "darwin",
        homedir: "/Users/demo",
      },
      PLUGIN_RESET_FILE_NAME,
    );
    expect(macCandidates.map((c) => c.filePath)).toEqual([
      "/Users/demo/Library/Application Support/HenjiAI-PS-Installer/plugin-reset.json",
    ]);

    // Simulate portable PS where plugin-reset.json only exists under the portable roaming root.
    mockState.dataFolder = createFakeFolder(
      "PluginData",
      undefined,
      "D:\\PortablePS\\AppData\\Roaming\\Adobe\\UXP\\PluginsStorage\\PHSP\\26\\External\\henji\\PluginData",
    );
    mockState.localItems.set("ui_language", "en");
    mockState.sharedFiles.set(
      nativePathToUxpFileUrl(
        "D:/PortablePS/AppData/Roaming/HenjiAI-PS-Installer/plugin-reset.json",
      ),
      JSON.stringify({
        schemaVersion: 1,
        requestedAt: 1766248000000,
        scopes: { settingsAndCache: true, apiKeys: false },
      }),
    );

    const res = await applyPendingPluginResetIfNeeded();
    expect(res.applied).toBe(true);
    expect(mockState.localItems.get("ui_language")).toBeUndefined();
    expect(mockState.localItems.get(PLUGIN_LAST_RESET_AT_KEY)).toBe(
      "1766248000000",
    );
  });

  it("safely ignores missing or invalid reset files and advances watermark despite non-core cleanup warnings", async () => {
    expect(parsePluginResetJson("not-json")).toBeNull();
    expect(
      parsePluginResetJson(
        JSON.stringify({
          schemaVersion: 2,
          requestedAt: 1766245959000,
          scopes: { settingsAndCache: true, apiKeys: false },
        }),
      ),
    ).toBeNull();
    expect(
      parsePluginResetJson(
        JSON.stringify({
          schemaVersion: 1,
          requestedAt: -1,
          scopes: { settingsAndCache: true, apiKeys: false },
        }),
      ),
    ).toBeNull();
    expect(
      parsePluginResetJson(
        JSON.stringify({
          schemaVersion: 1,
          requestedAt: 1766245959000,
          scopes: { settingsAndCache: "yes", apiKeys: false },
        }),
      ),
    ).toBeNull();

    const local = createMapLocalStorage(
      { ui_language: "en" },
      { withClear: true },
    );

    // Invalid JSON -> silent skip, state untouched.
    const invalidRes = await applyPendingPluginResetIfNeeded({
      readResetFileText: async () => "{corrupted",
      localStorage: local,
    });
    expect(invalidRes).toMatchObject({ applied: false, reason: "invalid_json" });
    expect(local.getItem("ui_language")).toBe("en");

    // Read error -> silent skip, never throws.
    const readErrRes = await applyPendingPluginResetIfNeeded({
      readResetFileText: async () => {
        throw new Error("Permission denied");
      },
      localStorage: local,
    });
    expect(readErrRes).toMatchObject({ applied: false, reason: "no_file" });
    expect(local.getItem("ui_language")).toBe("en");

    // Partial failure in task history / workflow cleanup must NOT block startup or trap watermark in retry loop.
    const partialRes = await applyPendingPluginResetIfNeeded({
      readResetFileText: async () =>
        JSON.stringify({
          schemaVersion: 1,
          requestedAt: 1766249000000,
          scopes: { settingsAndCache: true, apiKeys: false },
        }),
      localStorage: local,
      clearTaskHistory: async () => {
        throw new Error("File locked");
      },
      clearSyncedWorkflows: async () => {
        throw new Error("Corrupted workflows.json");
      },
    });
    expect(partialRes.applied).toBe(true);
    expect(partialRes.watermarkUpdated).toBe(true);
    expect(partialRes.warnings.length).toBeGreaterThanOrEqual(2);
    expect(local.dump()).toEqual({
      [PLUGIN_LAST_RESET_AT_KEY]: "1766249000000",
    });
  });

  it("treats macOS Keychain errSecItemNotFound (-25300) as benign not-found during apiKeys reset", async () => {
    const local = createMapLocalStorage({ ui_language: "zh-CN" }, { withClear: true });
    const removed: string[] = [];
    const res = await applyPendingPluginResetIfNeeded({
      readResetFileText: async () =>
        JSON.stringify({
          schemaVersion: 1,
          requestedAt: 1766250000000,
          scopes: { settingsAndCache: false, apiKeys: true },
        }),
      localStorage: local,
      secureStorage: {
        async removeItem(key: string) {
          removed.push(key);
          if (key === "api_key_kie") {
            return;
          }
          const err = new Error("Keychain errSecItemNotFound (-25300)");
          (err as Error & { code?: string }).code = "-25300";
          throw err;
        },
      },
    });
    expect(res.applied).toBe(true);
    expect(res.clearedApiKeys).toBe(true);
    expect(res.warnings).toEqual([]);
    expect(removed).toContain("api_key_kie");
    expect(removed).toContain("api_key_comfyui");
    expect(local.getItem(PLUGIN_LAST_RESET_AT_KEY)).toBe("1766250000000");
  });

  it("clears macOS PluginData credentials file without touching UXP Keychain secureStorage", async () => {
    const local = createMapLocalStorage();
    let deleted = false;
    const credFile = {
      name: "credentials.v1.json",
      isFile: true,
      async delete() {
        deleted = true;
      },
    };
    const res = await applyPendingPluginResetIfNeeded({
      platform: "darwin",
      readResetFileText: async () =>
        JSON.stringify({
          schemaVersion: 1,
          requestedAt: 1766260000000,
          scopes: { settingsAndCache: false, apiKeys: true },
        }),
      localStorage: local,
      getDataFolder: async () => ({
        name: "PluginData",
        isFolder: true,
        async getEntries() {
          return deleted ? [] : [credFile];
        },
      }),
    });
    expect(res.applied).toBe(true);
    expect(res.clearedApiKeys).toBe(true);
    expect(res.warnings).toEqual([]);
    expect(deleted).toBe(true);
    expect(local.getItem(PLUGIN_LAST_RESET_AT_KEY)).toBe("1766260000000");
  });
});
