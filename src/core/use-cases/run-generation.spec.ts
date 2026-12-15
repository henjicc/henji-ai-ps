import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Model } from "../types";

const {
  localItems,
  secureGetItem,
  getSelectionBounds,
  getSelectionCapture,
  getDocumentSize,
  setSelection,
  selectAll,
  clearSelection,
  captureRegistrationReference,
} = vi.hoisted(() => ({
  localItems: new Map<string, string>(),
  secureGetItem: vi.fn(),
  getSelectionBounds: vi.fn(),
  getSelectionCapture: vi.fn(),
  getDocumentSize: vi.fn(),
  setSelection: vi.fn(),
  selectAll: vi.fn(),
  clearSelection: vi.fn(),
  captureRegistrationReference: vi.fn(),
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
  getSelectionBounds,
  getSelectionCapture,
  getDocumentSize,
}));

vi.mock("../../photoshop/commands/selection", () => ({
  setSelection,
  selectAll,
  clearSelection,
}));

vi.mock("../../photoshop/queries/registration", () => ({
  captureActiveRegistrationReference: captureRegistrationReference,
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
  getSelectionBounds.mockReset().mockResolvedValue({
    top: 0,
    left: 0,
    right: 1600,
    bottom: 900,
    width: 1600,
    height: 900,
  });
  getSelectionCapture.mockReset();
  getDocumentSize.mockReset().mockReturnValue({ width: 1600, height: 900 });
  setSelection.mockReset();
  selectAll.mockReset();
  clearSelection.mockReset();
  captureRegistrationReference.mockReset().mockResolvedValue(null);
});

describe("runGeneration provider gate", () => {
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "uses SDK-valid ratios despite stale picker values (edit=%s, snap=%s)",
    async (isEditMode, snapRatio) => {
      const registered = MODELS.find(
        (item) => item.id === "kie-gpt-image-2-5",
      )!;
      const model: Model = { ...registered, supportedRatios: ["5:4"] };
      getSelectionBounds.mockResolvedValue({
        top: 0,
        left: 0,
        right: 1000,
        bottom: 800,
        width: 1000,
        height: 800,
      });
      const bodies: Record<string, unknown>[] = [];
      getSelectionCapture.mockResolvedValue({
        base64: "https://images.fixture/input.png",
        registrationReference: null,
      });
      const bridge = new SdkGenerationBridge({
        client: createPhotoshopGenerationClient(
          createUxpRuntimeContext({
            fetcher: async (_url, init) => {
              bodies.push(JSON.parse(String(init?.body)));
              return new Response(
                JSON.stringify({
                  code: 200,
                  data: {
                    state: "success",
                    resultJson: JSON.stringify({
                      resultUrls: ["https://result.fixture/out.png"],
                    }),
                  },
                }),
              );
            },
            readGenerationCredential: () => "fixture-key",
            readEncodedMedia: async () => {
              throw new Error("unexpected media read");
            },
          }),
        ),
      });
      try {
        await runGeneration({
          model,
          prompt: "fixture",
          isEditMode,
          snapRatio,
          controls: { resolution: "4K" },
          sdkGenerationBridge: bridge,
        });
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toMatchObject({
          input: { aspect_ratio: "4:3", resolution: "4K" },
        });
        if (snapRatio) {
          const [top, left, bottom, right] = setSelection.mock.calls[0];
          expect((right - left) / (bottom - top)).toBeCloseTo(4 / 3, 2);
        } else expect(setSelection).not.toHaveBeenCalled();
      } finally {
        bridge.dispose();
      }
    },
  );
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

  it("routes all ten active KIE models through SDK with zero legacy calls", async () => {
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
    expect(transportCalls).toHaveLength(10);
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

  it("does not submit an Edit request when the selection capture is empty", async () => {
    const model = MODELS.find((item) => item.id === "apimart-gpt-image-2");
    expect(model).toBeDefined();
    getSelectionBounds
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        top: 0,
        left: 0,
        right: 1600,
        bottom: 900,
        width: 1600,
        height: 900,
      });
    getSelectionCapture.mockResolvedValue({
      base64: null,
      registrationReference: null,
    });
    const generate = vi.fn();
    const bridge = {
      supports: vi.fn(() => true),
      generate,
    } as unknown as SdkGenerationBridge;

    await expect(
      runGeneration({
        model: model!,
        prompt: "fixture prompt",
        isEditMode: true,
        snapRatio: false,
        targetDocumentId: 42,
        sdkGenerationBridge: bridge,
      }),
    ).rejects.toThrow("无法读取当前选区");

    expect(getSelectionCapture).toHaveBeenCalledWith(
      model!.maxInputImageDimension,
      expect.any(Number),
      42,
    );
    expect(generate).not.toHaveBeenCalled();
    expect(clearSelection).toHaveBeenCalledWith(42);
  });

  it("keeps every Edit selection operation bound to the task document", async () => {
    const model = MODELS.find((item) => item.id === "apimart-gpt-image-2");
    expect(model).toBeDefined();
    getSelectionCapture.mockResolvedValue({
      base64: "data:image/jpeg;base64,fixture",
      registrationReference: null,
    });
    const generate = vi.fn(async () => ["https://result.example/edit.png"]);
    const bridge = {
      supports: vi.fn(() => true),
      generate,
    } as unknown as SdkGenerationBridge;

    await expect(
      runGeneration({
        model: model!,
        prompt: "fixture prompt",
        isEditMode: true,
        snapRatio: true,
        targetDocumentId: 42,
        sdkGenerationBridge: bridge,
      }),
    ).resolves.toMatchObject({
      resultUrls: ["https://result.example/edit.png"],
    });

    expect(getSelectionBounds).toHaveBeenCalledWith(42);
    expect(getDocumentSize).toHaveBeenCalledWith(42);
    expect(setSelection).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
      42,
    );
    expect(getSelectionCapture).toHaveBeenCalledWith(
      model!.maxInputImageDimension,
      expect.any(Number),
      42,
    );
    expect(captureRegistrationReference).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Number),
      42,
    );
    expect(selectAll).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledOnce();
  });

  it("blocks before selection capture when the provider API key is missing", async () => {
    const model = MODELS.find((item) => item.id === "kie-z-image-turbo")!;
    const fetcher = vi.fn();
    const bridge = new SdkGenerationBridge({
      runtimeDependencies: {
        fetcher,
        readGenerationCredential: async () => null,
        readEncodedMedia: async () => {
          throw new Error("should not read media");
        },
      },
      isProviderEnabled: () => true,
    });

    try {
      await expect(
        runGeneration({
          model,
          prompt: "fixture prompt",
          isEditMode: true,
          snapRatio: true,
          targetDocumentId: 42,
          sdkGenerationBridge: bridge,
        }),
      ).rejects.toMatchObject({ code: "api_key_missing" });

      expect(getSelectionBounds).not.toHaveBeenCalled();
      expect(selectAll).not.toHaveBeenCalled();
      expect(setSelection).not.toHaveBeenCalled();
      expect(getSelectionCapture).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      bridge.dispose();
    }
  });

  it("re-checks provider availability after capture before submitting to the bridge", async () => {
    const model = MODELS.find((item) => item.id === "apimart-gpt-image-2")!;
    getSelectionCapture.mockImplementationOnce(async () => {
      localItems.set("provider_enabled_apimart", "false");
      return {
        base64: "data:image/jpeg;base64,fixture",
        registrationReference: null,
      };
    });
    const generate = vi.fn();
    const bridge = {
      supports: vi.fn(() => true),
      assertCanSubmit: vi.fn(async () => undefined),
      generate,
    } as unknown as SdkGenerationBridge;

    await expect(
      runGeneration({
        model,
        prompt: "fixture prompt",
        isEditMode: true,
        snapRatio: false,
        targetDocumentId: 42,
        sdkGenerationBridge: bridge,
      }),
    ).rejects.toThrow("供应商已关闭");

    expect(generate).not.toHaveBeenCalled();
  });

  it("stops without calling selectAll when reading selection bounds fails", async () => {
    const model = MODELS.find((item) => item.id === "apimart-gpt-image-2")!;
    getSelectionBounds.mockRejectedValueOnce(new Error("Selection unavailable"));
    const generate = vi.fn();
    const bridge = {
      supports: vi.fn(() => true),
      assertCanSubmit: vi.fn(async () => undefined),
      generate,
    } as unknown as SdkGenerationBridge;

    await expect(
      runGeneration({
        model,
        prompt: "fixture prompt",
        isEditMode: true,
        snapRatio: true,
        targetDocumentId: 42,
        sdkGenerationBridge: bridge,
      }),
    ).rejects.toThrow("Selection unavailable");

    expect(selectAll).not.toHaveBeenCalled();
    expect(clearSelection).not.toHaveBeenCalled();
    expect(getSelectionCapture).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("stops submission on snapRatio reread failure and only clears auto-created selection", async () => {
    const model = MODELS.find((item) => item.id === "apimart-gpt-image-2")!;
    const generate = vi.fn();
    const bridge = {
      supports: vi.fn(() => true),
      assertCanSubmit: vi.fn(async () => undefined),
      generate,
    } as unknown as SdkGenerationBridge;

    // Case 1: User already had a selection -> reread fails -> must NOT call clearSelection
    getSelectionBounds
      .mockReset()
      .mockResolvedValueOnce({
        top: 0,
        left: 0,
        right: 1000,
        bottom: 800,
        width: 1000,
        height: 800,
      })
      .mockResolvedValueOnce(null);

    await expect(
      runGeneration({
        model,
        prompt: "fixture prompt",
        isEditMode: true,
        snapRatio: true,
        targetDocumentId: 42,
        sdkGenerationBridge: bridge,
      }),
    ).rejects.toThrow("无法读取当前选区");
    expect(clearSelection).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();

    // Case 2: Confirmed no selection -> auto selectAll -> reread after snap fails -> clears ONLY auto selection
    getSelectionBounds
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        top: 0,
        left: 0,
        right: 1000,
        bottom: 800,
        width: 1000,
        height: 800,
      })
      .mockResolvedValueOnce(null);

    await expect(
      runGeneration({
        model,
        prompt: "fixture prompt",
        isEditMode: true,
        snapRatio: true,
        targetDocumentId: 42,
        sdkGenerationBridge: bridge,
      }),
    ).rejects.toThrow("无法读取当前选区");
    expect(clearSelection).toHaveBeenCalledOnce();
    expect(clearSelection).toHaveBeenCalledWith(42);
    expect(generate).not.toHaveBeenCalled();
  });

  it("never captures or attaches selectionImage in Generate mode", async () => {
    const registered = MODELS.find((item) => item.id === "apimart-gpt-image-2")!;
    const createPayloadSpy = vi.spyOn(registered, "createPayload");
    const generate = vi.fn(async () => ["https://result.example/gen.png"]);
    const bridge = {
      supports: vi.fn(() => true),
      assertCanSubmit: vi.fn(async () => undefined),
      generate,
    } as unknown as SdkGenerationBridge;

    await runGeneration({
      model: registered,
      prompt: "text to image",
      isEditMode: false,
      snapRatio: false,
      targetDocumentId: 42,
      sdkGenerationBridge: bridge,
    });

    expect(getSelectionCapture).not.toHaveBeenCalled();
    expect(createPayloadSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        isEditMode: false,
        selectionImage: null,
      }),
    );
    createPayloadSpy.mockRestore();
  });
});
