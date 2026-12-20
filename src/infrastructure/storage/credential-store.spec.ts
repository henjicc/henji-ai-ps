import { beforeEach, describe, expect, it, vi } from "vitest";

const { secureGetItem, secureSetItem, secureRemoveItem } = vi.hoisted(() => ({
  secureGetItem: vi.fn(),
  secureSetItem: vi.fn(),
  secureRemoveItem: vi.fn(),
}));

vi.mock("../../globals", () => ({
  os: {
    platform: () => "darwin",
  },
  uxp: {
    storage: {
      formats: { utf8: Symbol("utf8") },
      secureStorage: {
        getItem: secureGetItem,
        setItem: secureSetItem,
        removeItem: secureRemoveItem,
      },
    },
  },
}));

import {
  MACOS_CREDENTIAL_FILE_NAME,
  clearMacOsCredentialStore,
  getCredential,
  isMacOsHost,
  removeCredential,
  resetCredentialStoreCacheForTests,
  setCredential,
} from "./credential-store";

function createMockDataFolder() {
  const files = new Map<string, string>();
  const makeFile = (name: string) => ({
    name,
    isFile: true,
    async read() {
      const val = files.get(name);
      if (val === undefined) throw new Error("ENOENT: file not found");
      return val;
    },
    async write(content: string) {
      files.set(name, content);
    },
    async delete() {
      files.delete(name);
    },
  });
  return {
    files,
    folder: {
      async getEntries() {
        return Array.from(files.keys()).map((name) => makeFile(name));
      },
      async createFile(name: string) {
        if (!files.has(name)) files.set(name, "");
        return makeFile(name);
      },
    },
  };
}

describe("macOS PluginData credential store", () => {
  beforeEach(() => {
    resetCredentialStoreCacheForTests();
    secureGetItem.mockReset();
    secureSetItem.mockReset();
    secureRemoveItem.mockReset();
  });

  it("detects macOS vs Windows platform accurately", () => {
    expect(isMacOsHost("darwin")).toBe(true);
    expect(isMacOsHost("macOS")).toBe(true);
    expect(isMacOsHost("win32")).toBe(false);
    expect(isMacOsHost("")).toBe(false);
  });

  it("persists, reads, updates, removes, and clears keys in PluginData without ever touching macOS Keychain secureStorage", async () => {
    const { files, folder } = createMockDataFolder();
    const deps = {
      platform: "darwin",
      getDataFolder: async () => folder,
    };

    expect(await getCredential("api_key_kie", deps)).toBeNull();

    // Concurrent writes serialize cleanly without clobbering each other
    await Promise.all([
      setCredential("api_key_kie", "sk-kie-test-123", deps),
      setCredential("api_key_apimart", "sk-apimart-中文-456", deps),
      setCredential("llm_api_key_deepseek", "sk-ds-789", deps),
    ]);

    expect(await getCredential("api_key_kie", deps)).toBe("sk-kie-test-123");
    expect(await getCredential("api_key_apimart", deps)).toBe(
      "sk-apimart-中文-456",
    );
    expect(await getCredential("llm_api_key_deepseek", deps)).toBe("sk-ds-789");

    // Raw file does not contain plaintext API key strings
    const rawFile = files.get(MACOS_CREDENTIAL_FILE_NAME) ?? "";
    expect(rawFile).toContain('"version": 1');
    expect(rawFile).not.toContain("sk-kie-test-123");
    expect(rawFile).not.toContain("sk-ds-789");

    await removeCredential("api_key_kie", deps);
    expect(await getCredential("api_key_kie", deps)).toBeNull();
    expect(await getCredential("api_key_apimart", deps)).toBe(
      "sk-apimart-中文-456",
    );

    const cleared = await clearMacOsCredentialStore({
      getDataFolder: async () => folder,
    });
    expect(cleared).toBe(true);
    expect(files.has(MACOS_CREDENTIAL_FILE_NAME)).toBe(false);
    expect(await getCredential("api_key_apimart", deps)).toBeNull();

    // Keychain-backed uxp.storage.secureStorage MUST NEVER be invoked on macOS
    expect(secureGetItem).not.toHaveBeenCalled();
    expect(secureSetItem).not.toHaveBeenCalled();
    expect(secureRemoveItem).not.toHaveBeenCalled();
  });

  it("keeps using uxp.storage.secureStorage on Windows", async () => {
    const store = new Map<string, Uint8Array>();
    const secure = {
      getItem: vi.fn(async (k: string) => store.get(k) ?? null),
      setItem: vi.fn(async (k: string, v: Uint8Array) => {
        store.set(k, v);
      }),
      removeItem: vi.fn(async (k: string) => {
        store.delete(k);
      }),
    };
    const deps = { platform: "win32", secureStorage: secure };

    await setCredential("api_key_kie", "sk-win-123", deps);
    expect(secure.setItem).toHaveBeenCalledTimes(1);
    expect(await getCredential("api_key_kie", deps)).toBe("sk-win-123");
    await removeCredential("api_key_kie", deps);
    expect(await getCredential("api_key_kie", deps)).toBeNull();
  });
});
