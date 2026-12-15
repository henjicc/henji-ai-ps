import { describe, expect, it, vi } from "vitest";

import {
  createGenerationCredentialStore,
  createScopedCredentialReader,
  createUxpRuntimeContext,
  validateEncodedMedia,
} from "./runtime";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
]);

describe("UXP SDK runtime baseline", () => {
  it("does not call network while creating and inspecting the runtime", () => {
    const fetcher = vi.fn(() => Promise.reject(new Error("network disabled")));
    const runtime = createUxpRuntimeContext({
      fetcher,
      readGenerationCredential: () => "fixture-key",
      readEncodedMedia: async () => ({
        bytes: PNG_BYTES,
        mimeType: "image/png",
        filename: "fixture.png",
      }),
    });

    expect(runtime.transport).toBeDefined();
    expect(runtime.credentials).toBeDefined();
    expect(runtime.media).toBeDefined();
    expect(fetcher).toHaveBeenCalledTimes(0);
  });

  it("exposes only the generation credential scope", async () => {
    const reader = vi.fn(() => "private-key");
    const credentials = createGenerationCredentialStore(reader);

    await expect(credentials.get("generation", "kie")).resolves.toBe(
      "private-key",
    );
    await expect(credentials.get("llm", "deepseek")).resolves.toBeUndefined();
    expect(reader).toHaveBeenCalledOnce();
    expect(reader).toHaveBeenCalledWith("kie");
  });

  it("rejects raw pixels mislabeled as encoded PNG", () => {
    expect(() =>
      validateEncodedMedia({
        bytes: new Uint8Array([255, 0, 0, 255]),
        mimeType: "image/png",
        filename: "selection.png",
      }),
    ).toThrow("non-PNG bytes");
  });

  it("evicts rejected reads and does not repopulate after clear", async () => {
    let calls = 0;
    let resolveInFlight: ((value: string | null) => void) | undefined;
    const reader = createScopedCredentialReader((providerId) => {
      calls += 1;
      if (providerId === "sync-throw" && calls === 1) {
        throw new Error("storage locked");
      }
      if (providerId === "async-reject" && calls === 3) {
        return Promise.reject(new Error("read failed"));
      }
      if (providerId === "in-flight" && calls === 5) {
        return new Promise<string | null>((resolve) => {
          resolveInFlight = resolve;
        });
      }
      return `key-${calls}`;
    });

    await expect(reader.read("sync-throw")).rejects.toThrow("storage locked");
    await expect(reader.read("sync-throw")).resolves.toBe("key-2");

    await expect(reader.read("async-reject")).rejects.toThrow("read failed");
    await expect(reader.read("async-reject")).resolves.toBe("key-4");

    const pending = reader.read("in-flight");
    await Promise.resolve();
    reader.clear();
    resolveInFlight?.("stale-key");
    await expect(pending).resolves.toBe("stale-key");
    await expect(reader.read("in-flight")).resolves.toBe("key-6");
  });
});
