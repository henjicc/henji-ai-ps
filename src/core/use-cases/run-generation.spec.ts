import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Model } from "../types";

const { localItems, secureGetItem } = vi.hoisted(() => ({
  localItems: new Map<string, string>(),
  secureGetItem: vi.fn(),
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
        getItem: secureGetItem,
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
    },
  },
  photoshop: {},
}));

vi.mock("../../photoshop/queries/selection", () => ({
  getSelectionBounds: vi.fn(async () => ({
    top: 0,
    left: 0,
    right: 1600,
    bottom: 900,
    width: 1600,
    height: 900,
  })),
  getSelectionCapture: vi.fn(),
  getDocumentSize: vi.fn(() => ({ width: 1600, height: 900 })),
}));

vi.mock("../../photoshop/commands/selection", () => ({
  setSelection: vi.fn(),
  selectAll: vi.fn(),
  clearSelection: vi.fn(),
}));

vi.mock("../../photoshop/queries/registration", () => ({
  captureActiveRegistrationReference: vi.fn(async () => null),
}));

import { runGeneration } from "./run-generation";
import { MODELS } from "../../models";
import { SdkGenerationBridge } from "../../infrastructure/ai-sdk/generation-client";
import { listSdkGenerationBindings } from "../../infrastructure/ai-sdk/generation-registry";
import { createUxpRuntimeContext } from "../../infrastructure/ai-sdk/runtime";
import { createPhotoshopGenerationClient } from "../../infrastructure/ai-sdk/application-profile";

beforeEach(() => {
  localItems.clear();
  secureGetItem.mockReset();
});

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

  it("routes all nine active KIE models through SDK with zero legacy calls", async () => {
    const transportCalls: Array<{ url: string; init?: RequestInit }> = [];
    const runtime = createUxpRuntimeContext({
      fetcher: async (url, init) => {
        transportCalls.push({ url, init });
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              state: "success",
              resultJson: JSON.stringify({
                resultUrls: ["https://result.example/integration.png"],
              }),
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      readGenerationCredential: async (providerId) =>
        providerId === "kie" ? "fixture-key" : null,
      readEncodedMedia: async () => {
        throw new Error("media should not be read");
      },
    });
    const bridge = new SdkGenerationBridge({
      client: createPhotoshopGenerationClient(runtime),
    });
    const legacyCalls = new Map<string, ReturnType<typeof vi.fn>>();
    const kieBindings = listSdkGenerationBindings().filter((binding) =>
      binding.legacyModelId.startsWith("kie-"),
    );
    for (const binding of kieBindings) {
      const registered = MODELS.find(
        (candidate) => candidate.id === binding.legacyModelId,
      );
      expect(registered).toBeDefined();
      const legacyGenerate = vi.fn(registered!.generate);
      legacyCalls.set(binding.legacyModelId, legacyGenerate);
      const model: Model = { ...registered!, generate: legacyGenerate };

      const result = await runGeneration({
        model,
        prompt: "fixture prompt",
        controls: { resolution: "2K", qualityHigh: true },
        isEditMode: false,
        snapRatio: false,
        requestId: `plugin-task-${binding.legacyModelId}`,
        sdkGenerationBridge: bridge,
      });

      expect(result).toMatchObject({
        resultUrls: ["https://result.example/integration.png"],
        prompt: "fixture prompt",
        registrationReference: null,
      });
      expect(result.bounds).toMatchObject({ width: 1600, height: 900 });
    }

    expect(
      [...legacyCalls.values()].every((spy) => spy.mock.calls.length === 0),
    ).toBe(true);
    expect(secureGetItem).not.toHaveBeenCalled();
    expect(transportCalls).toHaveLength(9);
    expect(
      transportCalls.every(
        (call) => call.url === "https://api.kie.ai/api/v1/jobs/createTask",
      ),
    ).toBe(true);
    bridge.dispose();
  });

  it("keeps the remaining fourteen generation models on one legacy execution", async () => {
    secureGetItem.mockResolvedValue(new Uint8Array([107, 101, 121]));
    const legacyModels = MODELS.filter(
      (model) =>
        !listSdkGenerationBindings().some(
          (binding) => binding.legacyModelId === model.id,
        ),
    );
    expect(legacyModels).toHaveLength(14);

    for (const registered of legacyModels) {
      localItems.set(`provider_enabled_${registered.providerId}`, "true");
      const generate = vi.fn(async () => ["https://result.example/legacy.png"]);
      const model: Model = { ...registered, generate };

      await expect(
        runGeneration({
          model,
          prompt: "fixture prompt",
          controls: { resolution: "2K" },
          isEditMode: false,
          snapRatio: false,
        }),
      ).resolves.toMatchObject({
        resultUrls: ["https://result.example/legacy.png"],
      });
      expect(generate).toHaveBeenCalledTimes(1);
    }
  });
});
