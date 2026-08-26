import { describe, expect, it, vi } from "vitest";
import type { Model } from "../types";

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
        getItem: vi.fn(),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
    },
  },
  photoshop: {},
}));

import { runGeneration } from "./run-generation";

describe("runGeneration provider gate", () => {
  it("rejects an internal or disabled provider before creating a request", async () => {
    const generate = vi.fn();
    const model: Model = {
      id: "ppio-test",
      name: "PPIO Test",
      provider: "PPIO",
      providerId: "ppio",
      capabilities: {},
      createPayload: vi.fn(() => ({})),
      generate,
    };

    await expect(
      runGeneration({
        model,
        prompt: "test",
        isEditMode: false,
        snapRatio: false,
      }),
    ).rejects.toThrow("供应商已关闭");
    expect(model.createPayload).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });
});
