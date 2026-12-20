import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { localItems } = vi.hoisted(() => ({
  localItems: new Map<string, string>(),
}));

vi.mock("../../globals", () => ({
  photoshop: {},
  os: {},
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
}));

import { MODELS } from "../index";
import { ModelManager } from "../../core/models/model-manager";
import { setProviderEnabled, saveComfyUiConfigState } from "../../infrastructure/storage";
import { ToolManager } from "../../tools";
import { useOutpaintStore } from "../../store/outpaint-store";
import {
  FAL_OUTPAINT_MODEL_ID,
  OUTPAINT_EXCLUDED_VECTOR_MODEL_IDS,
  OUTPAINT_NATIVE_MODELS,
  falImageAppsV2Outpaint,
  falOutpaintGenerationBinding,
  falOutpaintPack,
  getOutpaintSelectableModels,
  isOutpaintEligibleEditModel,
} from "./index";

describe("outpaint native model, tool registration, and selectable model filtering", () => {
  beforeEach(() => {
    localItems.clear();
    ModelManager.clearDynamicModels("comfyui");
    useOutpaintStore.getState().reset();
  });

  afterEach(() => {
    ModelManager.clearDynamicModels("comfyui");
  });

  it("maps fal-image-apps-v2-outpaint payloads cleanly into the upstream SDK request builder without helper leakage", async () => {
    const directionalPayload = falImageAppsV2Outpaint.createPayload({
      image: "https://upload.fixture/canvas.png",
      expandLeft: 180.6,
      expandRight: 950, // clamped to 700
      expandTop: -10, // clamped to 0
      expandBottom: 120,
      prompt: "  continue studio backdrop  ",
    });

    const sdkParams = await falOutpaintGenerationBinding.toSdkParams(
      directionalPayload,
    );
    const body = await falOutpaintPack.models[0].request!.builder!(sdkParams);

    expect(body).toEqual({
      image_url: "https://upload.fixture/canvas.png",
      expand_left: 181,
      expand_right: 700,
      expand_top: 0,
      expand_bottom: 120,
      zoom_out_percentage: 0,
      prompt: "continue studio backdrop",
    });
    expect("_imagesToUpload" in body).toBe(false);
    expect("_sdkParams" in body).toBe(false);

    // Pure zoom-out omits directional sides and uses explicit zoomOutPercentage.
    const zoomPayload = falImageAppsV2Outpaint.createPayload({
      image: "https://upload.fixture/canvas.png",
      zoomOutPercentage: 35,
    });
    const zoomBody = await falOutpaintPack.models[0].request!.builder!(
      await falOutpaintGenerationBinding.toSdkParams(zoomPayload),
    );
    expect(zoomBody).toEqual({
      image_url: "https://upload.fixture/canvas.png",
      expand_left: 0,
      expand_right: 0,
      expand_top: 0,
      expand_bottom: 0,
      zoom_out_percentage: 35,
    });
    expect(zoomBody.prompt).toBeUndefined();

    // Fail-closed validation matches SDK limits.
    expect(() =>
      falImageAppsV2Outpaint.createPayload({
        image: "https://upload.fixture/canvas.png",
        expandLeft: 0,
        expandRight: 0,
        expandTop: 0,
        expandBottom: 0,
        zoomOutPercentage: 0,
      }),
    ).toThrow(/at least one side expansion/i);

    expect(() =>
      falImageAppsV2Outpaint.createPayload({
        image: "https://upload.fixture/canvas.png",
        expandLeft: 100,
        prompt: "x".repeat(501),
      }),
    ).toThrow(/500/);

    expect(() =>
      falImageAppsV2Outpaint.createPayload({
        image: "   ",
        expandLeft: 100,
      }),
    ).toThrow(/source image/i);
  });

  it("keeps fal-image-apps-v2-outpaint isolated from Create Tab MODELS while listing native + editEnabled non-vector + ComfyUI dual-mode models", () => {
    expect(MODELS.some((m) => m.id === FAL_OUTPAINT_MODEL_ID)).toBe(false);
    expect(OUTPAINT_NATIVE_MODELS.every((m) => !("generate" in m))).toBe(true);

    saveComfyUiConfigState({ enabled: true, baseUrl: "http://127.0.0.1:8188" });
    ModelManager.setDynamicModels("comfyui", [
      {
        id: "comfyui:dual-mode-edit",
        name: "Dual Mode Workflow",
        provider: "ComfyUI",
        providerId: "comfyui",
        capabilities: { edit: true, generate: true },
        createPayload: () => ({}),
      },
      {
        id: "comfyui:text-only-gen",
        name: "Text Only Workflow",
        provider: "ComfyUI",
        providerId: "comfyui",
        capabilities: { edit: false, generate: true },
        createPayload: () => ({}),
      },
    ]);

    const selectable = getOutpaintSelectableModels();
    const ids = new Set(selectable.map((m) => m.id));

    expect(selectable[0]?.id).toBe(FAL_OUTPAINT_MODEL_ID);
    expect(selectable[0]?.isNativeOutpaint).toBe(true);
    expect(ids.has("comfyui:dual-mode-edit")).toBe(true);
    expect(ids.has("comfyui:text-only-gen")).toBe(false);

    // Every vector-only model is excluded even when edit === true.
    for (const vectorId of OUTPAINT_EXCLUDED_VECTOR_MODEL_IDS) {
      expect(ids.has(vectorId)).toBe(false);
      const raw = MODELS.find((m) => m.id === vectorId);
      if (raw) {
        expect(isOutpaintEligibleEditModel(raw)).toBe(false);
      }
    }

    // No text-to-image-only model leaks in.
    for (const item of selectable) {
      if (item.editModel) {
        expect(item.editModel.capabilities.edit).not.toBe(false);
      }
    }

    // Disabling Fal hides fal-image-apps-v2-outpaint from selectable list.
    setProviderEnabled("fal", false);
    const withoutFal = getOutpaintSelectableModels();
    expect(withoutFal.some((m) => m.id === FAL_OUTPAINT_MODEL_ID)).toBe(false);
  });

  it("registers the custom outpaint tool and manages outpaint store crop lifecycle cleanly", () => {
    const tool = ToolManager.getTool("outpaint");
    expect(tool).toBeDefined();
    expect(tool?.custom).toBe(true);
    expect(tool?.hideRunButton).toBe(true);

    const store = useOutpaintStore.getState();
    store.setModelId(FAL_OUTPAINT_MODEL_ID);
    store.setManualExpansion({ left: -20, right: 120.4 });
    expect(useOutpaintStore.getState().manualExpansion).toEqual({
      top: 0,
      right: 120,
      bottom: 0,
      left: 0,
    });

    store.startCropSession({
      documentId: 7,
      baseline: { width: 800, height: 600, resolution: 72, isArtboard: false },
    });
    expect(useOutpaintStore.getState().isCropSessionActive).toBe(true);
    expect(useOutpaintStore.getState().cropSessionDocId).toBe(7);

    store.recordCropCommitted({
      top: 10,
      right: 20,
      bottom: 30,
      left: 40,
      source: "crop",
      originalRect: { left: 40, top: 10, right: 840, bottom: 610, width: 800, height: 600 },
    });
    expect(useOutpaintStore.getState().cropCommitted).toBe(true);
    expect(useOutpaintStore.getState().detectedExpansion?.source).toBe("crop");

    store.cancelCropSession();
    expect(useOutpaintStore.getState().isCropSessionActive).toBe(false);
    expect(useOutpaintStore.getState().detectedExpansion).toBeNull();
    // Preserves selected model across crop cancellation.
    expect(useOutpaintStore.getState().modelId).toBe(FAL_OUTPAINT_MODEL_ID);
  });
});
