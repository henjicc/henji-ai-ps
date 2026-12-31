import { NO_DOCUMENT_ID } from "../types/artboard";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  captureFullCanvasReference,
  captureComfyCanvasAndMask,
  captureComfyLayer,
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
  captureFullCanvasReference: vi.fn(),
  captureComfyCanvasAndMask: vi.fn(),
  captureComfyLayer: vi.fn(),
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

vi.mock("../../photoshop/queries/full-canvas-reference", () => ({
  captureFullCanvasReference,
}));

vi.mock("../../photoshop/queries/comfy-capture", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../photoshop/queries/comfy-capture")>();
  return {
    ...actual,
    captureComfyCanvasAndMask,
    captureComfyLayer,
  };
});

import { deflateSync } from "node:zlib";
import {
  collectModelOptions,
  resolveEffectiveComfySizeConstraint,
  runGeneration,
} from "./run-generation";
import { computeComfyModelSize } from "../../photoshop/queries/comfy-capture";
import { MODELS } from "../../models";
import { SdkGenerationBridge } from "../../infrastructure/ai-sdk/generation-client";
import { listSdkGenerationBindings } from "../../infrastructure/ai-sdk/generation-registry";
import { createUxpRuntimeContext } from "../../infrastructure/ai-sdk/runtime";
import { createPhotoshopGenerationClient } from "../../infrastructure/ai-sdk/application-profile";
import {
  ComfyUiClient,
  ComfyWorkflowRepository,
  compileWorkflowToModel,
  configureComfyUiRuntimeForTests,
  crc32,
  createMemoryWorkflowFileStorage,
  decodePngToGrayscale,
  encodePng,
  importLocalComfyWorkflowJson,
  resetComfyUiRuntimeForTests,
  runComfyWorkflowPreflight,
  type ComfyUiGenerationBridge,
} from "../../infrastructure/comfyui";
import { saveComfyUiConfig } from "../../infrastructure/storage";
import { ProviderConcurrencyScheduler } from "../scheduler/provider-concurrency";
import { ModelManager } from "../models/model-manager";
import {
  clearLoadedExtensions,
  hydrateExtensions,
  type ExtensionDesktopBridge,
} from "../../infrastructure/extensions/runtime";
import {
  HENJI_BRIDGE_SCHEMA_VERSION,
  type HenjiWorkflowPackage,
} from "../types/comfyui";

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
  captureFullCanvasReference.mockReset().mockResolvedValue(null);
  captureComfyCanvasAndMask.mockReset();
  captureComfyLayer.mockReset();
  resetComfyUiRuntimeForTests();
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

  it("routes all active KIE models through SDK with zero legacy calls", async () => {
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
    expect(kieBindings.length).toBeGreaterThan(0);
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
    expect(transportCalls).toHaveLength(kieBindings.length);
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

  it("does not submit an Edit request when the selection capture is empty and avoids flashing selectAll/clearSelection", async () => {
    const model = MODELS.find((item) => item.id === "apimart-gpt-image-2");
    expect(model).toBeDefined();
    getSelectionBounds.mockReset().mockResolvedValueOnce(null);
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
      undefined,
      {
        left: 0,
        top: 0,
        right: 1600,
        bottom: 900,
        width: 1600,
        height: 900,
      },
    );
    expect(selectAll).not.toHaveBeenCalled();
    expect(clearSelection).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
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
      undefined,
      expect.objectContaining({ width: 1600, height: 900 }),
    );
    expect(captureRegistrationReference).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Number),
      42,
    );
    expect(selectAll).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledOnce();
  });

  it("generates without touching Photoshop when no document is open", async () => {
    const model = MODELS.find((item) => item.id === "apimart-gpt-image-2")!;
    getSelectionBounds.mockClear();
    getDocumentSize.mockClear();
    const generate = vi.fn(async () => ["https://result.example/new.png"]);
    const input = {
      model,
      prompt: "fixture prompt",
      snapRatio: false,
      targetDocumentId: NO_DOCUMENT_ID,
      outputDestination: "new-document" as const,
      sdkGenerationBridge: {
        supports: vi.fn(() => true),
        generate,
      } as unknown as SdkGenerationBridge,
    };

    await expect(
      runGeneration({ ...input, isEditMode: false }),
    ).resolves.toMatchObject({
      resultUrls: ["https://result.example/new.png"],
      registrationReference: null,
      selectionSnapshot: { hadUserSelection: false },
    });
    await expect(runGeneration({ ...input, isEditMode: true })).rejects.toThrow();
    expect(generate).toHaveBeenCalledOnce();
    expect(getSelectionBounds).not.toHaveBeenCalled();
    expect(getDocumentSize).not.toHaveBeenCalled();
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

    // Case 2: Confirmed no selection -> computes snapped full-canvas bounds in memory
    // without flashing selectAll, setSelection, or clearSelection
    getSelectionBounds.mockReset().mockResolvedValueOnce(null);
    getSelectionCapture.mockResolvedValueOnce({
      base64: "data:image/jpeg;base64,fixture",
      registrationReference: null,
    });
    generate.mockResolvedValueOnce(["https://result.example/full-canvas.png"]);

    await expect(
      runGeneration({
        model,
        prompt: "fixture prompt",
        isEditMode: true,
        snapRatio: true,
        targetDocumentId: 42,
        sdkGenerationBridge: bridge,
      }),
    ).resolves.toMatchObject({
      resultUrls: ["https://result.example/full-canvas.png"],
    });
    expect(selectAll).not.toHaveBeenCalled();
    expect(setSelection).toHaveBeenCalledOnce(); // only from Case 1
    expect(clearSelection).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledOnce();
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

  it("executes ComfyUI prompt-optional edit workflow with Crop & Stitch, bound layer capture, and live progress", async () => {
    saveComfyUiConfig({ enabled: true, baseUrl: "http://127.0.0.1:8188" });

    const pkg: HenjiWorkflowPackage = {
      schemaVersion: HENJI_BRIDGE_SCHEMA_VERSION,
      id: "rmbg-edit",
      name: "RMBG Edit",
      revision: 1,
      updatedAt: "2026-01-01T00:00:00Z",
      contentHash: "hash-rmbg",
      category: "edit",
      bindingSource: "contract_nodes",
      prompt: {
        "1": { class_type: "LoadImage", inputs: { image: "src.png" } },
        "2": { class_type: "LoadImage", inputs: { image: "depth.png" } },
        "3": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
      },
      binding: {
        inputs: {
          sourceImage: { nodeId: "1", field: "image", kind: "load_image" },
          mask: {
            nodeId: "1",
            field: "image",
            kind: "load_image_alpha",
          },
          layers: [
            {
              id: "depth",
              nodeId: "2",
              field: "image",
              label: "Depth Map",
              required: true,
            },
          ],
          size: { multipleOf: 16 },
        },
        params: [],
        outputs: [{ nodeId: "3", role: "edit_result", layerName: "Result" }],
        cropStitch: { enabled: true, contextPaddingRatio: 0.25, minPaddingPx: 64 },
      },
      requirements: {
        nodeClasses: ["LoadImage", "SaveImage"],
        modelRefs: [],
      },
    };

    configureComfyUiRuntimeForTests({
      records: [
        {
          pkg,
          enabled: true,
          hidden: false,
          source: "imported",
          importedAt: "2026-01-01T00:00:00Z",
        },
      ],
    });

    const comfyModel = compileWorkflowToModel(pkg);
    expect(comfyModel.capabilities.promptOptional).toBe(true);

    // Missing required bound layer rejects cleanly before capture.
    await expect(
      runGeneration({
        model: comfyModel,
        prompt: "",
        isEditMode: true,
        snapRatio: false,
        targetDocumentId: 9,
      }),
    ).rejects.toThrow("Depth Map");

    const revealMask = {
      width: 2,
      height: 2,
      bounds: { left: 10, top: 10, width: 20, height: 20 },
      documentWidth: 256,
      documentHeight: 256,
      expandPixels: 0,
      data: new Uint8Array([255, 255, 255, 255]),
    };
    const cropBounds = {
      left: 0,
      top: 0,
      right: 64,
      bottom: 64,
      width: 64,
      height: 64,
    };
    captureComfyCanvasAndMask.mockResolvedValue({
      image: {
        width: 64,
        height: 64,
        channels: 4,
        format: "raw-rgba8",
        data: new Uint8Array(64 * 64 * 4),
      },
      mask: {
        width: 64,
        height: 64,
        channels: 1,
        format: "raw-gray8",
        data: new Uint8Array(64 * 64).fill(255),
      },
      registrationReference: {
        width: 16,
        height: 16,
        components: 3,
        data: new Uint8Array(16 * 16 * 3),
      },
      cropPlan: {
        documentWidth: 256,
        documentHeight: 256,
        selectionBounds: {
          left: 10,
          top: 10,
          right: 30,
          bottom: 30,
          width: 20,
          height: 20,
        },
        cropBounds,
        modelInputSize: { width: 64, height: 64 },
        featherRadius: 15,
        maskExpandPixels: 0,
        revealMask,
      },
    });
    captureComfyLayer.mockResolvedValue({
      width: 64,
      height: 64,
      channels: 4,
      format: "raw-rgba8",
      data: new Uint8Array(64 * 64 * 4).fill(128),
    });

    const livePatches: object[] = [];
    const onPrepared = vi.fn();
    const onToolResult = vi.fn();
    const execute = vi.fn(async (req) => {
      req.onLiveUpdate?.({
        phase: "executing",
        step: 5,
        maxSteps: 10,
        currentNodeTitle: "KSampler",
      });
      return {
        promptId: "pid-1",
        resultUrls: ["data:image/png;base64,AAAA"],
        outputs: [
          {
            nodeId: "3",
            resultIndex: 0,
            role: "edit_result" as const,
            layerName: "Result",
          },
        ],
      };
    });

    const result = await runGeneration({
      model: comfyModel,
      prompt: "",
      isEditMode: true,
      snapRatio: false,
      feather: 15,
      controls: { modelParams: { __layer__depth: "77" } },
      requestId: "task-comfy-1",
      onLiveState: (patch) => livePatches.push(patch),
      targetDocumentId: 9,
      onPrepared,
      onToolResult,
      comfyUiGenerationBridge: { execute } as unknown as ComfyUiGenerationBridge,
    });

    expect(captureComfyCanvasAndMask).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: 9,
        captureMask: true,
        captureRegistration: true,
        featherRadius: 15,
      }),
    );
    expect(captureComfyLayer).toHaveBeenCalledWith({
      documentId: 9,
      layerId: 77,
      cropBounds,
      targetSize: { width: 64, height: 64 },
    });
    expect(onPrepared).toHaveBeenCalledWith(
      cropBounds,
      expect.objectContaining({ width: 16, height: 16 }),
      revealMask,
    );
    expect(onToolResult).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "comfyui-outputs",
        workflowId: "rmbg-edit",
      }),
    );
    expect(Object.assign({}, ...livePatches)).toMatchObject({
      phase: "executing",
      step: 5,
      maxSteps: 10,
      currentNodeTitle: "KSampler",
    });
    expect(result.comfyToolResult?.outputs).toHaveLength(1);
    expect(result.revealMask).toEqual(revealMask);
  });

  it("rejects UI workflow JSON on import, runs vanilla preflight, and decodes stored/compressed PNG masks", async () => {
    const repo = new ComfyWorkflowRepository({
      storage: createMemoryWorkflowFileStorage(),
    });
    const fakeClient = new ComfyUiClient({
      fetchImpl: async (url) => {
        if (url.endsWith("/henjicc/ps/capabilities")) {
          return new Response("Not Found", { status: 404 });
        }
        if (url.endsWith("/system_stats")) {
          return new Response(
            JSON.stringify({ system: { comfyui_version: "0.3.10" } }),
            { status: 200 },
          );
        }
        if (url.includes("/object_info/")) {
          const cls = decodeURIComponent(url.split("/object_info/")[1]);
          if (cls === "CheckpointLoaderSimple") {
            return new Response(
              JSON.stringify({
                CheckpointLoaderSimple: {
                  input: {
                    required: {
                      ckpt_name: [["sdxl/base.safetensors"]],
                    },
                  },
                },
              }),
              { status: 200 },
            );
          }
          if (cls === "SaveImage") {
            return new Response(
              JSON.stringify({
                SaveImage: {
                  output_node: true,
                  input: { required: { images: ["IMAGE"] } },
                },
              }),
              { status: 200 },
            );
          }
          return new Response("Not Found", { status: 404 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    configureComfyUiRuntimeForTests({ client: fakeClient, repository: repo });

    await expect(
      importLocalComfyWorkflowJson(JSON.stringify({ nodes: [], links: [] })),
    ).rejects.toThrow(/Export \(API\)/i);

    const apiPrompt = {
      "1": {
        class_type: "CheckpointLoaderSimple",
        inputs: { ckpt_name: "sdxl\\base.safetensors" },
      },
      "2": {
        class_type: "MissingCustomNode",
        inputs: { model: ["1", 0] },
      },
      "3": {
        class_type: "SaveImage",
        inputs: { images: ["2", 0], filename_prefix: "out" },
      },
    };
    const imported = await importLocalComfyWorkflowJson(
      JSON.stringify(apiPrompt),
      "my-flow.json",
    );
    expect(imported.pkg.name).toBe("my-flow");

    const preflight = await runComfyWorkflowPreflight(imported.pkg.id, {
      baseUrl: "http://127.0.0.1:8188",
    });
    expect(preflight.ok).toBe(false);
    expect(preflight.missingNodes).toEqual(["MissingCustomNode"]);
    expect(preflight.pathRemaps).toEqual({
      "sdxl\\base.safetensors": "sdxl/base.safetensors",
    });

    // Verify stored-DEFLATE PNG decode roundtrip.
    const rawGray = new Uint8Array([0, 64, 192, 255]);
    const storedPng = encodePng(rawGray, 2, 2, 1);
    expect(decodePngToGrayscale(storedPng)).toEqual({
      width: 2,
      height: 2,
      data: rawGray,
    });

    // Verify compressed (dynamic/fixed Huffman + Sub filter) PNG decode.
    const scanlines = new Uint8Array([
      1, 10, 20, // Filter=Sub -> pixels 10, 30
      2, 5, 10, // Filter=Up  -> pixels 15, 40
    ]);
    const compressed = new Uint8Array(deflateSync(scanlines));
    const makeChunk = (type: string, data: Uint8Array) => {
      const buf = new Uint8Array(12 + data.length);
      const dv = new DataView(buf.buffer);
      dv.setUint32(0, data.length, false);
      for (let i = 0; i < 4; i++) buf[4 + i] = type.charCodeAt(i);
      buf.set(data, 8);
      dv.setUint32(8 + data.length, crc32(buf, 4, 4 + data.length), false);
      return buf;
    };
    const ihdr = new Uint8Array(13);
    const ihdrView = new DataView(ihdr.buffer);
    ihdrView.setUint32(0, 2, false);
    ihdrView.setUint32(4, 2, false);
    ihdr[8] = 8; // 8-bit
    ihdr[9] = 0; // grayscale
    const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const c1 = makeChunk("IHDR", ihdr);
    const c2 = makeChunk("IDAT", compressed);
    const c3 = makeChunk("IEND", new Uint8Array(0));
    const compressedPng = new Uint8Array(
      sig.length + c1.length + c2.length + c3.length,
    );
    compressedPng.set(sig, 0);
    compressedPng.set(c1, sig.length);
    compressedPng.set(c2, sig.length + c1.length);
    compressedPng.set(c3, sig.length + c1.length + c2.length);

    expect(decodePngToGrayscale(compressedPng)).toEqual({
      width: 2,
      height: 2,
      data: new Uint8Array([10, 30, 15, 40]),
    });
  });

  it("skips PS canvas/mask capture and normalizes edit_result -> generated_layer when running a dual-mode workflow in Generate mode", async () => {
    saveComfyUiConfig({ enabled: true, baseUrl: "http://127.0.0.1:8188" });

    const dualPkg: HenjiWorkflowPackage = {
      schemaVersion: 1,
      id: "dual-ideogram",
      name: "Dual Ideogram",
      revision: 1,
      updatedAt: "2026-12-19T00:00:00Z",
      contentHash: "def456",
      category: "edit",
      supportedModes: ["edit", "generate"],
      bindingSource: "contract_nodes",
      prompt: {
        "1": {
          class_type: "HenjiccSuperLoader",
          inputs: {
            media: JSON.stringify({
              version: 1,
              profile: "general",
              items: [],
              prompt: [],
            }),
          },
        },
        "2": {
          class_type: "HenjiccLayerInput",
          inputs: { image: "", role_name: "Depth", required: false },
        },
        "3": {
          class_type: "HenjiccOutput",
          inputs: { images: ["1", 5], output_mode: "edit_result" },
        },
      },
      binding: {
        inputs: {
          prompt: { nodeId: "1", field: "media", kind: "super_loader" },
          sourceImage: { nodeId: "1", field: "media", kind: "super_loader" },
          mask: { nodeId: "1", field: "media", kind: "super_loader" },
          layers: [
            {
              id: "depth",
              nodeId: "2",
              field: "image",
              label: "Depth",
              required: false,
            },
          ],
          size: { superLoaderNodeId: "1", multipleOf: 32 },
        },
        params: [],
        outputs: [
          {
            nodeId: "3",
            role: "edit_result",
            postProcess: "align_and_blend",
          },
        ],
        cropStitch: { enabled: true, contextPaddingRatio: 0.35, minPaddingPx: 64 },
      },
      requirements: {
        nodeClasses: ["HenjiccSuperLoader", "HenjiccLayerInput", "HenjiccOutput"],
        modelRefs: [],
      },
    };

    configureComfyUiRuntimeForTests({
      records: [
        {
          pkg: dualPkg,
          enabled: true,
          hidden: false,
          source: "synced",
          importedAt: "2026-12-19T00:00:00Z",
        },
      ],
    });

    const comfyModel = compileWorkflowToModel(dualPkg);
    expect(comfyModel.capabilities.generate).toBe(true);
    expect(comfyModel.capabilities.edit).toBe(true);

    captureComfyCanvasAndMask.mockClear();
    captureComfyLayer.mockResolvedValue({
      width: 64,
      height: 64,
      channels: 4,
      format: "raw-rgba8",
      data: new Uint8Array(64 * 64 * 4).fill(64),
    });

    const execute = vi.fn(async () => ({
      promptId: "pid-dual-t2i",
      resultUrls: ["data:image/png;base64,BBBB"],
      outputs: [
        {
          nodeId: "3",
          resultIndex: 0,
          role: "edit_result" as const,
          postProcess: "align_and_blend" as const,
        },
      ],
    }));

    const result = await runGeneration({
      model: comfyModel,
      prompt: "editorial studio portrait",
      isEditMode: false,
      snapRatio: false,
      controls: { modelParams: { __layer__depth: "88" } },
      requestId: "task-dual-gen",
      targetDocumentId: 9,
      comfyUiGenerationBridge: { execute } as unknown as ComfyUiGenerationBridge,
    });

    expect(captureComfyCanvasAndMask).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceMedia: undefined,
        maskMedia: undefined,
        layerMedia: expect.objectContaining({ depth: expect.any(Object) }),
        payload: expect.objectContaining({
          _comfyIsEditMode: false,
          prompt: "editorial studio portrait",
        }),
      }),
    );
    expect(result.comfyToolResult?.outputs).toEqual([
      {
        nodeId: "3",
        resultIndex: 0,
        role: "generated_layer",
        postProcess: "raw",
      },
    ]);
  });

  it("attaches red-box full-canvas reference last and appends framing note only to outgoing payload on partial Edit selections", async () => {
    const model = MODELS.find((item) => item.id === "kie-nano-banana-2")!;
    const partialBounds = {
      left: 200,
      top: 150,
      right: 600,
      bottom: 550,
      width: 400,
      height: 400,
    };
    getSelectionBounds.mockResolvedValue(partialBounds);
    getDocumentSize.mockReturnValue({ width: 1600, height: 900 });
    getSelectionCapture.mockResolvedValue({
      base64: "https://images.fixture/selection-crop.jpg",
      registrationReference: null,
    });
    captureFullCanvasReference.mockResolvedValue(
      "https://images.fixture/full-canvas-redbox.jpg",
    );

    const capturedPayloads: Array<Record<string, unknown>> = [];
    const sdkGenerationBridge = {
      supports: () => true,
      assertCanSubmit: async () => {},
      generate: vi.fn(async (req: { payload: Record<string, unknown> }) => {
        capturedPayloads.push(req.payload);
        return ["https://images.fixture/result.png"];
      }),
    } as unknown as SdkGenerationBridge;

    const result = await runGeneration({
      model,
      prompt: "把手里的杯子换成红苹果",
      referenceImages: ["https://images.fixture/manual-ref.png"],
      isEditMode: true,
      snapRatio: false,
      includeFullCanvasRef: true,
      requestId: "task-full-canvas-ref",
      targetDocumentId: 42,
      sdkGenerationBridge,
    });

    expect(captureFullCanvasReference).toHaveBeenCalledWith(
      partialBounds,
      { width: 1600, height: 900 },
      1536,
      42,
      undefined,
    );
    expect(capturedPayloads).toHaveLength(1);
    const inputObj = (capturedPayloads[0].input ??
      capturedPayloads[0]) as Record<string, unknown>;
    const sentPrompt = String(inputObj.prompt ?? "");
    expect(sentPrompt).toContain("把手里的杯子换成红苹果");
    expect(sentPrompt).toContain("图3");
    expect(sentPrompt).toContain("图1");
    expect(sentPrompt.length).toBeGreaterThan("把手里的杯子换成红苹果".length);
    expect(capturedPayloads[0]._imagesToUpload).toEqual([
      "https://images.fixture/selection-crop.jpg",
      "https://images.fixture/manual-ref.png",
      "https://images.fixture/full-canvas-redbox.jpg",
    ]);
    // User-facing returned prompt remains clean for Task Center history/reuse
    expect(result.prompt).toBe("把手里的杯子换成红苹果");
  });

  it("skips full-canvas reference when selection already covers the full document", async () => {
    const model = MODELS.find((item) => item.id === "kie-nano-banana-2")!;
    getSelectionBounds.mockResolvedValue({
      left: 0,
      top: 0,
      right: 1600,
      bottom: 900,
      width: 1600,
      height: 900,
    });
    getDocumentSize.mockReturnValue({ width: 1600, height: 900 });
    getSelectionCapture.mockResolvedValue({
      base64: "https://images.fixture/full-doc.jpg",
      registrationReference: null,
    });

    const capturedPayloads: Array<Record<string, unknown>> = [];
    const sdkGenerationBridge = {
      supports: () => true,
      assertCanSubmit: async () => {},
      generate: vi.fn(async (req: { payload: Record<string, unknown> }) => {
        capturedPayloads.push(req.payload);
        return ["https://images.fixture/result.png"];
      }),
    } as unknown as SdkGenerationBridge;

    await runGeneration({
      model,
      prompt: "调成电影暖色调",
      isEditMode: true,
      snapRatio: false,
      includeFullCanvasRef: true,
      requestId: "task-full-canvas-skip",
      sdkGenerationBridge,
    });

    expect(captureFullCanvasReference).not.toHaveBeenCalled();
    expect(capturedPayloads).toHaveLength(1);
    const inputObj = (capturedPayloads[0].input ??
      capturedPayloads[0]) as Record<string, unknown>;
    expect(String(inputObj.prompt ?? "")).toBe("调成电影暖色调");
  });
});

describe("resolveEffectiveComfySizeConstraint (VRAM+RAM safety guard & K-tiers)", () => {
  const gib = 1024 ** 3;
  const standardT2iPkg = {
    category: "generate" as const,
    prompt: {
      "1": {
        class_type: "UNETLoader",
        inputs: { unet_name: "fast_model_bf16.safetensors" },
      },
      "2": {
        class_type: "KSampler",
        inputs: { cfg: 1.0 },
      },
      "3": {
        class_type: "VAEDecode",
        inputs: {},
      },
    },
    binding: {
      inputs: {
        size: {
          widthTarget: { nodeId: "7", field: "width" },
          heightTarget: { nodeId: "7", field: "height" },
          multipleOf: 16,
          megapixels: 2.4,
          resolutionTiers: ["auto" as const, "1K" as const, "1.5K" as const],
          defaultResolutionTier: "auto" as const,
        },
      },
      params: [],
      outputs: [],
    },
  };

  it("combines loose VRAM+RAM+TiledVAE ceiling with model quality bounds and K-tiers", () => {
    // 1. Standard model with 2.4 MP ceiling on 24 GB + 64 GB RAM: auto caps 16.8 MP portrait to <=2.4 MP
    const autoStandard = resolveEffectiveComfySizeConstraint(standardT2iPkg, {
      telemetry: { vramTotalBytes: 24 * gib, ramTotalBytes: 64 * gib },
      isEditMode: false,
      selectedTier: "auto",
    });
    expect(autoStandard?.megapixels).toBe(2.4);
    const sizedAuto = computeComfyModelSize(
      { width: 3152, height: 5328 },
      autoStandard,
    );
    expect(sizedAuto.width * sizedAuto.height).toBeLessThanOrEqual(2_400_000);
    expect(sizedAuto.width * sizedAuto.height).toBeGreaterThan(2_000_000);

    // 2. Explicit 1K tier scales proportionally down to ~1 MP
    const tier1k = resolveEffectiveComfySizeConstraint(standardT2iPkg, {
      telemetry: { vramTotalBytes: 24 * gib, ramTotalBytes: 64 * gib },
      isEditMode: false,
      selectedTier: "1K",
    });
    const sized1k = computeComfyModelSize({ width: 2048, height: 2048 }, tier1k);
    expect(sized1k).toEqual({ width: 1024, height: 1024 });

    // 3. Tiled-VAE 4K model with 4 MP floor on 24 GB + 64 GB RAM unlocks full 4K (16.8 MP)
    const tiled4kPkg = {
      category: "edit" as const,
      prompt: {
        "1": {
          class_type: "UNETLoader",
          inputs: { unet_name: "h3_w4a8.safetensors" },
        },
        "2": {
          class_type: "VAEDecodeTiled",
          inputs: {},
        },
      },
      binding: {
        inputs: {
          size: {
            multipleOf: 32,
            minMegapixels: 4.0,
            megapixels: 16.8,
            maxSide: 6272,
            resolutionTiers: ["auto" as const, "2K" as const, "4K" as const],
            defaultResolutionTier: "auto" as const,
          },
        },
        params: [],
        outputs: [],
      },
    };
    const autoFloor = resolveEffectiveComfySizeConstraint(tiled4kPkg, {
      telemetry: { vramTotalBytes: 24 * gib, ramTotalBytes: 64 * gib },
      isEditMode: false,
      selectedTier: "auto",
    });
    const lifted = computeComfyModelSize({ width: 1024, height: 1024 }, autoFloor);
    expect(lifted.width * lifted.height).toBeGreaterThanOrEqual(3_900_000);

    const tier4k = resolveEffectiveComfySizeConstraint(tiled4kPkg, {
      telemetry: { vramTotalBytes: 24 * gib, ramTotalBytes: 64 * gib },
      isEditMode: false,
      selectedTier: "4K",
    });
    const sized4k = computeComfyModelSize({ width: 2048, height: 2048 }, tier4k);
    expect(sized4k).toEqual({ width: 4096, height: 4096 });

    // 4. Low-memory 8 GB VRAM + 16 GB RAM with 38 GB weights safely dampens 4K request
    const lowPool4k = resolveEffectiveComfySizeConstraint(tiled4kPkg, {
      preflightBudget: {
        vramTotalBytes: 8 * gib,
        ramTotalBytes: 16 * gib,
        unetBytes: Math.round(12.2 * gib),
        clipBytes: Math.round(25.8 * gib),
        usesTiledVae: true,
        safeMegapixels: 1.63,
        maxSide: 2240,
      },
      isEditMode: false,
      selectedTier: "4K",
    });
    expect(lowPool4k?.targetMegapixels).toBeLessThanOrEqual(2.0);
  });

  it("compiles ComfyUI workflows with K-tier resolutionOptions defaulting to auto", () => {
    const compiled = compileWorkflowToModel({
      schemaVersion: HENJI_BRIDGE_SCHEMA_VERSION,
      id: "wf_tiers",
      name: "Tier Demo",
      revision: 1,
      updatedAt: "2026-12-20T00:00:00Z",
      contentHash: "a".repeat(64),
      category: "generate",
      bindingSource: "contract_nodes",
      prompt: standardT2iPkg.prompt,
      binding: standardT2iPkg.binding,
      requirements: { nodeClasses: [], modelRefs: [] },
    });
    expect(compiled.capabilities.resolution).toBe(true);
    expect(compiled.resolutionOptions).toEqual(["auto", "1K", "1.5K"]);
    expect(compiled.defaultParams?.resolution).toBe("auto");
  });

  it("never downscales upscale workflows", () => {
    const upscaleConstraint = resolveEffectiveComfySizeConstraint(
      {
        category: "upscale",
        binding: {
          inputs: { size: { multipleOf: 16 } },
          params: [],
          outputs: [],
        },
      },
      { telemetry: { vramTotalBytes: 8 * gib } },
    );
    expect(upscaleConstraint?.megapixels).toBeUndefined();
    expect(upscaleConstraint?.maxSide).toBeUndefined();
  });

  it("computes selectionSnapshot.isPartialSelection accurately for partial, empty, and full-canvas selections", async () => {
    const model = MODELS.find((item) => item.id === "apimart-gpt-image-2")!;
    const bridge = {
      supports: vi.fn(() => true),
      assertCanSubmit: vi.fn(async () => undefined),
      generate: vi.fn(async () => ["https://result.example/out.png"]),
    } as unknown as SdkGenerationBridge;
    getDocumentSize.mockReturnValue({ width: 1600, height: 900 });

    // Partial selection
    getSelectionBounds.mockResolvedValueOnce({
      left: 100,
      top: 50,
      right: 700,
      bottom: 500,
      width: 600,
      height: 450,
    });
    const partialRes = await runGeneration({
      model,
      prompt: "partial",
      isEditMode: false,
      snapRatio: false,
      sdkGenerationBridge: bridge,
    });
    expect(partialRes.selectionSnapshot?.hadUserSelection).toBe(true);
    expect(partialRes.selectionSnapshot?.isPartialSelection).toBe(true);

    // No selection
    getSelectionBounds.mockResolvedValueOnce(null);
    const emptyRes = await runGeneration({
      model,
      prompt: "empty",
      isEditMode: false,
      snapRatio: false,
      sdkGenerationBridge: bridge,
    });
    expect(emptyRes.selectionSnapshot?.hadUserSelection).toBe(false);
    expect(emptyRes.selectionSnapshot?.isPartialSelection).toBe(false);

    // Full-canvas selection (1px edge tolerance)
    getSelectionBounds.mockResolvedValueOnce({
      left: 1,
      top: 1,
      right: 1599,
      bottom: 899,
      width: 1598,
      height: 898,
    });
    const fullRes = await runGeneration({
      model,
      prompt: "full",
      isEditMode: false,
      snapRatio: false,
      sdkGenerationBridge: bridge,
    });
    expect(fullRes.selectionSnapshot?.hadUserSelection).toBe(true);
    expect(fullRes.selectionSnapshot?.isPartialSelection).toBe(false);
  });

  it("fans out count=6 cloud requests with single PS capture, 4-slot provider concurrency cap, live state updates, and partial failure survival", async () => {
    const model = MODELS.find((item) => item.id === "apimart-gpt-image-2")!;
    const scheduler = new ProviderConcurrencyScheduler();
    getSelectionCapture.mockResolvedValue({
      base64: "data:image/jpeg;base64,captured-once",
      registrationReference: null,
    });

    let activeCount = 0;
    let peakActive = 0;
    const seenRequestIds: string[] = [];
    const seenQuantities: unknown[] = [];
    const streamedSlots: Array<{ slotIndex: number; urls: string[] }> = [];
    const failedSlots: number[] = [];
    let captureCompleteCount = 0;

    const bridge = {
      supports: vi.fn(() => true),
      assertCanSubmit: vi.fn(async () => undefined),
      generate: vi.fn(
        async (req: {
          requestId: string;
          payload: Record<string, unknown>;
        }) => {
          activeCount += 1;
          peakActive = Math.max(peakActive, activeCount);
          seenRequestIds.push(req.requestId);
          seenQuantities.push(req.payload.n);
          await new Promise((resolve) => setTimeout(resolve, 10));
          activeCount -= 1;
          if (req.requestId.endsWith("#2")) {
            throw new Error("slot 2 failed");
          }
          return [`https://result.example/${req.requestId}.png`];
        },
      ),
    } as unknown as SdkGenerationBridge;

    const livePatches: object[] = [];
    const result = await runGeneration({
      model,
      prompt: "six batch",
      isEditMode: true,
      snapRatio: false,
      count: 6,
      requestId: "batch-task-1",
      onLiveState: (patch) => livePatches.push(patch),
      targetDocumentId: 42,
      sdkGenerationBridge: bridge,
      concurrencyScheduler: scheduler,
      onCaptureComplete: () => {
        captureCompleteCount += 1;
      },
      onSubtaskResult: (info) => {
        streamedSlots.push({ slotIndex: info.slotIndex, urls: info.urls });
      },
      onSubtaskError: ({ slotIndex }) => {
        failedSlots.push(slotIndex);
      },
    });

    expect(captureCompleteCount).toBe(1);
    expect(getSelectionCapture).toHaveBeenCalledTimes(1);
    expect(peakActive).toBeLessThanOrEqual(4);
    expect(peakActive).toBe(4);
    expect(seenRequestIds).toEqual([
      "batch-task-1#0",
      "batch-task-1#1",
      "batch-task-1#2",
      "batch-task-1#3",
      "batch-task-1#4",
      "batch-task-1#5",
    ]);
    expect(seenQuantities.every((q) => q === 1)).toBe(true);
    expect(failedSlots).toEqual([2]);
    expect(streamedSlots).toHaveLength(5);
    expect(result.resultUrls).toHaveLength(5);
    expect(Object.assign({}, ...livePatches)).toMatchObject({
      providerId: "apimart",
      completedCount: 5,
      failedCount: 1,
      targetCount: 6,
    });
  });

  it("serializes ComfyUI count=3 visual fan-out with concurrency=1 and maps global output resultIndex", async () => {
    saveComfyUiConfig({ enabled: true, baseUrl: "http://127.0.0.1:8188" });
    const visualPkg: HenjiWorkflowPackage = {
      schemaVersion: HENJI_BRIDGE_SCHEMA_VERSION,
      id: "visual-t2i",
      name: "Visual T2I",
      revision: 1,
      updatedAt: "2026-01-01T00:00:00Z",
      contentHash: "hash-visual",
      category: "generate",
      bindingSource: "contract_nodes",
      prompt: {
        "1": { class_type: "SaveImage", inputs: { images: ["0", 0] } },
      },
      binding: {
        inputs: {},
        params: [],
        outputs: [{ nodeId: "1", role: "generated_layer" }],
      },
      requirements: { nodeClasses: ["SaveImage"], modelRefs: [] },
    };
    configureComfyUiRuntimeForTests({
      records: [
        {
          pkg: visualPkg,
          enabled: true,
          hidden: false,
          source: "imported",
          importedAt: "2026-01-01T00:00:00Z",
        },
      ],
    });
    const comfyModel = compileWorkflowToModel(visualPkg);
    const scheduler = new ProviderConcurrencyScheduler();
    let active = 0;
    let peak = 0;
    let seq = 0;

    const execute = vi.fn(async (_req: { requestId: string }) => {
      active += 1;
      peak = Math.max(peak, active);
      const id = seq++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return {
        promptId: `pid-${id}`,
        resultUrls: [`data:image/png;base64,IMG_${id}`],
        outputs: [
          { nodeId: "1", resultIndex: 0, role: "generated_layer" as const },
        ],
      };
    });

    const result = await runGeneration({
      model: comfyModel,
      prompt: "batch comfy",
      isEditMode: false,
      snapRatio: false,
      count: 3,
      requestId: "comfy-batch-1",
      targetDocumentId: 9,
      concurrencyScheduler: scheduler,
      comfyUiGenerationBridge: { execute } as unknown as ComfyUiGenerationBridge,
    });

    expect(peak).toBe(1);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(result.resultUrls).toEqual([
      "data:image/png;base64,IMG_0",
      "data:image/png;base64,IMG_1",
      "data:image/png;base64,IMG_2",
    ]);
    expect(
      result.comfyToolResult?.outputs.map((item) => item.resultIndex),
    ).toEqual([0, 1, 2]);
  });
});

describe("runGeneration extension models", () => {
  afterEach(() => {
    clearLoadedExtensions();
  });

  async function mountTestExtension(code: string) {
    const fetchPayloads: unknown[] = [];
    const bridge: ExtensionDesktopBridge = {
      async call(method: string, ...args: unknown[]) {
        if (method === "DesktopHost.ExtListLoaded") {
          return {
            revision: "rev-ext-test",
            extensions: [
              {
                id: "demo-ext",
                installDir: "/ext/demo-ext",
                hasWebSession: false,
                config: { endpoint: "https://api.example.com/gen" },
                manifest: {
                  schemaVersion: 1,
                  id: "demo-ext",
                  name: "Demo Extension",
                  version: "1.0.0",
                  entry: "connector.js",
                  permissions: { network: ["api.example.com"] },
                  contributes: {
                    provider: { id: "demo-ext", name: "Demo Extension" },
                    models: [
                      {
                        id: "img-v1",
                        name: "Demo Ext Model",
                        capabilities: ["generate", "edit", "ref_images"],
                      },
                    ],
                  },
                },
                code,
              },
            ],
          } as never;
        }
        if (method === "DesktopHost.ExtFetch") {
          fetchPayloads.push(args[0]);
          return {
            status: 200,
            statusText: "200 OK",
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({ ok: true }),
            isBinary: false,
          } as never;
        }
        return null as never;
      },
    };
    await hydrateExtensions(bridge);
    const model = ModelManager.getModel("ext:demo-ext:img-v1");
    expect(model).toBeDefined();
    return { model: model!, fetchPayloads };
  }

  it("runs text-to-image for an extension model without SDK binding or assertCanSubmit", async () => {
    const { model, fetchPayloads } = await mountTestExtension(`
      export async function generateImage(ctx, req) {
        await ctx.http.fetchJson(ctx.config.endpoint, {
          method: "POST",
          body: {
            modelId: req.modelId,
            prompt: req.prompt,
            isEditMode: req.isEditMode,
            inputImages: req.inputImages,
          },
        });
        return ["data:image/png;base64,AA=="];
      }
    `);

    const sdkBridge = {
      supports: vi.fn(() => false),
      assertCanSubmit: vi.fn(async () => {
        throw new Error("assertCanSubmit must not be called for extension models");
      }),
      generate: vi.fn(async () => {
        throw new Error("sdkBridge.generate must not be called for extension models");
      }),
    } as unknown as SdkGenerationBridge;

    const result = await runGeneration({
      model,
      prompt: "draw a mountain",
      isEditMode: false,
      snapRatio: false,
      requestId: "ext-t2i-1",
      sdkGenerationBridge: sdkBridge,
    });

    expect(result.resultUrls).toEqual(["data:image/png;base64,AA=="]);
    expect(result.prompt).toBe("draw a mountain");
    expect(result.bounds).toMatchObject({ width: 1600, height: 900 });
    expect(sdkBridge.supports).not.toHaveBeenCalled();
    expect(sdkBridge.assertCanSubmit).not.toHaveBeenCalled();
    expect(sdkBridge.generate).not.toHaveBeenCalled();
    expect(fetchPayloads).toHaveLength(1);
    expect(
      JSON.parse(String((fetchPayloads[0] as { bodyText: string }).bodyText)),
    ).toEqual({
      modelId: "img-v1",
      prompt: "draw a mountain",
      isEditMode: false,
      inputImages: [],
    });
  });

  it("passes captured selection image and reference images to extension model in edit mode", async () => {
    const { model, fetchPayloads } = await mountTestExtension(`
      export async function generateImage(ctx, req) {
        await ctx.http.fetchJson(ctx.config.endpoint, {
          method: "POST",
          body: {
            isEditMode: req.isEditMode,
            inputImages: req.inputImages,
          },
        });
        return ["https://result.example/ext-edit.png"];
      }
    `);

    getSelectionCapture.mockResolvedValue({
      base64: "data:image/jpeg;base64,SEL_IMG",
      registrationReference: null,
    });

    const sdkBridge = {
      supports: vi.fn(() => false),
      assertCanSubmit: vi.fn(async () => {
        throw new Error("assertCanSubmit must not be called for extension models");
      }),
      generate: vi.fn(async () => {
        throw new Error("sdkBridge.generate must not be called for extension models");
      }),
    } as unknown as SdkGenerationBridge;

    const result = await runGeneration({
      model,
      prompt: "make sky golden",
      referenceImages: ["data:image/png;base64,REF_IMG"],
      isEditMode: true,
      snapRatio: false,
      targetDocumentId: 7,
      requestId: "ext-edit-1",
      sdkGenerationBridge: sdkBridge,
    });

    expect(result.resultUrls).toEqual(["https://result.example/ext-edit.png"]);
    expect(getSelectionCapture).toHaveBeenCalledTimes(1);
    expect(sdkBridge.supports).not.toHaveBeenCalled();
    expect(sdkBridge.assertCanSubmit).not.toHaveBeenCalled();
    expect(sdkBridge.generate).not.toHaveBeenCalled();
    expect(fetchPayloads).toHaveLength(1);
    expect(
      JSON.parse(String((fetchPayloads[0] as { bodyText: string }).bodyText)),
    ).toEqual({
      isEditMode: true,
      inputImages: [
        "data:image/jpeg;base64,SEL_IMG",
        "data:image/png;base64,REF_IMG",
      ],
    });
  });

  it("still throws sdk_binding_missing for a built-in model without SDK binding", async () => {
    const registered = MODELS.find(
      (candidate) => candidate.id === "apimart-gpt-image-2",
    )!;
    const missingBindingModel: Model = {
      ...registered,
      id: "apimart-missing-binding-fixture",
    };

    const sdkBridge = {
      supports: vi.fn(() => false),
      assertCanSubmit: vi.fn(async () => undefined),
      generate: vi.fn(async () => []),
    } as unknown as SdkGenerationBridge;

    await expect(
      runGeneration({
        model: missingBindingModel,
        prompt: "built-in check",
        isEditMode: false,
        snapRatio: false,
        sdkGenerationBridge: sdkBridge,
      }),
    ).rejects.toMatchObject({ code: "sdk_binding_missing" });
    expect(sdkBridge.assertCanSubmit).not.toHaveBeenCalled();
    expect(sdkBridge.generate).not.toHaveBeenCalled();
  });
});
