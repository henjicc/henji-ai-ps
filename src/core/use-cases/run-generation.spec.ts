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

import { collectModelOptions, runGeneration } from "./run-generation";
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
  it("collects configured Midjourney UI values for payload creation", () => {
    const model = MODELS.find((item) => item.id === "apimart-midjourney");
    expect(model).toBeDefined();
    expect(
      collectModelOptions(
        model!,
        {
          modelParams: {
            midjourneyVersion: "8.1",
            resolution: "2K",
            midjourneyStylize: 360,
            midjourneySpeed: "fast",
            midjourneyRepeat: 3,
          },
        },
        false,
        false,
      ),
    ).toMatchObject({
      midjourneyVersion: "8.1",
      resolution: "2K",
      midjourneyStylize: 360,
      midjourneySpeed: "fast",
      midjourneyRepeat: 3,
    });
  });

  it("rejects an internal or disabled provider before creating a request", async () => {
    const model: Model = {
      id: "modelscope-disabled-test",
      name: "ModelScope Disabled Test",
      provider: "ModelScope",
      providerId: "modelscope",
      capabilities: {},
      createPayload: vi.fn(() => ({})),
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
    const kieBindings = listSdkGenerationBindings().filter((binding) =>
      binding.legacyModelId.startsWith("kie-"),
    );
    for (const binding of kieBindings) {
      const registered = MODELS.find(
        (candidate) => candidate.id === binding.legacyModelId,
      );
      expect(registered).toBeDefined();

      const result = await runGeneration({
        model: registered!,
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
      kieBindings.every((binding) => {
        const model = MODELS.find((item) => item.id === binding.legacyModelId);
        return model !== undefined && !("generate" in model);
      }),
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

  it("fails closed when an active product model loses its SDK binding", async () => {
    const registered = MODELS.find(
      (model) => model.id === "apimart-gpt-image-2",
    );
    expect(registered).toBeDefined();
    const model: Model = { ...registered!, id: "unbound-fixture" };
    const runtime = createUxpRuntimeContext({
      fetcher: async () => {
        throw new Error("missing binding must not reach transport");
      },
      readGenerationCredential: async () => "fixture-key",
      readEncodedMedia: async () => {
        throw new Error("missing binding must not read media");
      },
    });
    const bridge = new SdkGenerationBridge({
      client: createPhotoshopGenerationClient(runtime),
    });

    await expect(
      runGeneration({
        model,
        prompt: "fixture prompt",
        controls: { resolution: "2K" },
        isEditMode: false,
        snapRatio: false,
        sdkGenerationBridge: bridge,
      }),
    ).rejects.toMatchObject({ code: "sdk_binding_missing" });
    expect(secureGetItem).not.toHaveBeenCalled();
    bridge.dispose();
  });
});
