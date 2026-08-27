import { createGenerationClient } from "@henjicc/ai-sdk/generation";
import { describe, expect, it, vi } from "vitest";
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
import kieZImageTurbo from "../../models/kie/z_image_turbo";
import { SdkGenerationBridge } from "../../infrastructure/ai-sdk/generation-client";
import { createUxpRuntimeContext } from "../../infrastructure/ai-sdk/runtime";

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

  it("routes KIE Z-Image through the SDK and never executes the legacy provider", async () => {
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
      client: createGenerationClient({ runtime }),
    });
    const legacyGenerate = vi.fn(kieZImageTurbo.generate);
    const model: Model = { ...kieZImageTurbo, generate: legacyGenerate };

    const result = await runGeneration({
      model,
      prompt: "fixture prompt",
      isEditMode: false,
      snapRatio: false,
      requestId: "plugin-task-integration",
      sdkGenerationBridge: bridge,
    });

    expect(result).toMatchObject({
      resultUrls: ["https://result.example/integration.png"],
      prompt: "fixture prompt",
      registrationReference: null,
    });
    expect(result.bounds).toMatchObject({ width: 1600, height: 900 });
    expect(legacyGenerate).not.toHaveBeenCalled();
    expect(secureGetItem).not.toHaveBeenCalled();
    expect(transportCalls).toHaveLength(1);
    expect(transportCalls[0].url).toBe(
      "https://api.kie.ai/api/v1/jobs/createTask",
    );
    expect(JSON.parse(String(transportCalls[0].init?.body))).toEqual({
      model: "z-image",
      input: { prompt: "fixture prompt", aspect_ratio: "16:9" },
    });
    bridge.dispose();
  });
});
