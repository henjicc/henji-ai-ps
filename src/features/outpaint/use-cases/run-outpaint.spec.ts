import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  localItems: new Map<string, string>(),
  queryOutpaintCanvasContext: vi.fn(),
  expandCanvasForOutpaint: vi.fn(),
  finishOutpaintCropSession: vi.fn(),
  writeOutpaintInwardMaskInModal: vi.fn(),
  readCompositePixelsResilient: vi.fn(),
  captureFullCanvasReference: vi.fn(),
  placeImageToSelection: vi.fn(),
  transformLayerByRegistration: vi.fn(),
  applyPhotometricAdjustment: vi.fn(),
  resolveComfyWorkflowPackage: vi.fn(),
  getComfyConnectionConfig: vi.fn(),
}));

vi.mock("../../../globals", () => ({
  photoshop: {},
  os: {},
  uxp: {
    storage: {
      localStorage: {
        getItem: (key: string) => hoisted.localItems.get(key) ?? null,
        setItem: (key: string, value: string) =>
          hoisted.localItems.set(key, value),
        removeItem: (key: string) => hoisted.localItems.delete(key),
      },
      secureStorage: {
        getItem: vi.fn(),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
    },
  },
}));

vi.mock("../../../photoshop/host", () => ({
  app: {
    activeDocument: { id: 101, name: "Canvas.psd", width: 1000, height: 800 },
    documents: [{ id: 101, name: "Canvas.psd", width: 1000, height: 800 }],
  },
  core: {
    executeAsModal: vi.fn(async (fn: (ctx: unknown) => Promise<unknown>) =>
      fn({}),
    ),
  },
  action: { batchPlay: vi.fn() },
  imaging: {},
}));

vi.mock("../../../photoshop/modal", () => ({
  runInModal: vi.fn(
    async (_name: string, fn: (ctx: unknown) => Promise<unknown>) => fn({}),
  ),
}));

vi.mock("../../../photoshop/commands/outpaint-crop", () => ({
  queryOutpaintCanvasContext: hoisted.queryOutpaintCanvasContext,
  expandCanvasForOutpaint: hoisted.expandCanvasForOutpaint,
  finishOutpaintCropSession: hoisted.finishOutpaintCropSession,
  writeOutpaintInwardMaskInModal: hoisted.writeOutpaintInwardMaskInModal,
}));

vi.mock("../../../photoshop/queries/imaging-capture", async () => {
  const actual = await vi.importActual<
    typeof import("../../../photoshop/queries/imaging-capture")
  >("../../../photoshop/queries/imaging-capture");
  return {
    ...actual,
    readCompositePixelsResilient: hoisted.readCompositePixelsResilient,
  };
});

vi.mock("../../../photoshop/queries/full-canvas-reference", () => ({
  captureFullCanvasReference: hoisted.captureFullCanvasReference,
}));

vi.mock("../../../photoshop/commands/layer", () => ({
  placeImageToSelection: hoisted.placeImageToSelection,
  transformLayerByRegistration: hoisted.transformLayerByRegistration,
}));

vi.mock("../../../photoshop/commands/photometric", () => ({
  applyPhotometricAdjustment: hoisted.applyPhotometricAdjustment,
}));

vi.mock("../../../infrastructure/comfyui", async () => {
  const actual = await vi.importActual<
    typeof import("../../../infrastructure/comfyui")
  >("../../../infrastructure/comfyui");
  return {
    ...actual,
    resolveComfyWorkflowPackage: hoisted.resolveComfyWorkflowPackage,
    getComfyConnectionConfig: hoisted.getComfyConnectionConfig,
    getComfyWorkflowModelOverrides: vi.fn(() => undefined),
    getCachedComfyCapabilities: vi.fn(() => null),
  };
});

import { decodePngToRgba } from "../../../core/media/png-decoder";
import { inspectImageBytes } from "../../../core/media/image-inspection";
import { registerImages, type RegistrationFrame } from "../../../core/registration";
import {
  encodeCompressedPng,
  parseDataUrl,
  uint8ArrayToDataUrl,
} from "../../../infrastructure/comfyui/png-encoder";
import { estimateOutpaintPrice } from "../../../infrastructure/ai-sdk/price-estimate";
import { ModelManager } from "../../../core/models/model-manager";
import {
  saveComfyUiConfigState,
  setAutoAlignmentEnabled,
  setColorCorrectionEnabled,
  setProviderEnabled,
  setTaskHistoryPersistenceEnabled,
} from "../../../infrastructure/storage";
import { FAL_OUTPAINT_MODEL_ID } from "../../../models/outpaint";
import { TAB_OUTPAINT, useTaskStore } from "../../../store/task-store";
import { useOutpaintStore } from "../../../store/outpaint-store";
import type { SdkGenerationBridge } from "../../../infrastructure/ai-sdk";
import type { ComfyUiGenerationBridge } from "../../../infrastructure/comfyui";
import type { HenjiWorkflowPackage } from "../../../core/types/comfyui";
import {
  computeFalNativeOutpaintSizing,
  runOutpaintGeneration,
} from "./run-outpaint";

function makeTexturedRgb(
  width: number,
  height: number,
  options?: { greenBorder?: boolean },
): Uint8Array {
  const rgb = new Uint8Array(width * height * 3);
  let state = 0x12345678;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 3;
      if (
        options?.greenBorder &&
        (x < 6 || y < 6 || x >= width - 6 || y >= height - 6)
      ) {
        rgb[idx] = 20;
        rgb[idx + 1] = 235;
        rgb[idx + 2] = 30;
        continue;
      }
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const checker = ((Math.floor(x / 13) + Math.floor(y / 11)) & 1) * 65;
      const rings = Math.round(
        40 * Math.sin(Math.hypot(x - width * 0.45, y - height * 0.5) * 0.21),
      );
      const diag = Math.abs(y - (0.42 * x + 12)) < 3 ? 80 : 0;
      const noise = (state >>> 29) * 3;
      const v = Math.max(20, Math.min(235, 70 + checker + rings + diag + noise));
      rgb[idx] = v;
      rgb[idx + 1] = Math.max(15, Math.min(235, Math.round(v * 0.86 + x * 0.12)));
      rgb[idx + 2] = Math.max(15, Math.min(235, Math.round(v * 0.72 + y * 0.15)));
    }
  }
  return rgb;
}

function makeShiftedColoredPngDataUrl(
  baseRgb: Uint8Array,
  width: number,
  height: number,
  shiftX: number,
  shiftY: number,
  colorOffset: [number, number, number],
): string {
  const out = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const sx = Math.max(0, Math.min(width - 1, x + shiftX));
      const sy = Math.max(0, Math.min(height - 1, y + shiftY));
      const src = (sy * width + sx) * 3;
      const dst = (y * width + x) * 3;
      out[dst] = Math.max(0, Math.min(255, baseRgb[src] + colorOffset[0]));
      out[dst + 1] = Math.max(
        0,
        Math.min(255, baseRgb[src + 1] + colorOffset[1]),
      );
      out[dst + 2] = Math.max(
        0,
        Math.min(255, baseRgb[src + 2] + colorOffset[2]),
      );
    }
  }
  const png = encodeCompressedPng(out, width, height, 3, 2);
  return uint8ArrayToDataUrl(png, "image/png");
}

function createMockSdkBridge(
  generateImpl: (req: {
    legacyModelId: string;
    payload: Record<string, unknown>;
    requestId: string;
    isCancelled?: () => boolean;
  }) => Promise<string[]>,
): SdkGenerationBridge {
  return {
    supports: vi.fn(() => true),
    assertCanSubmit: vi.fn(async () => undefined),
    generate: vi.fn(generateImpl),
  } as unknown as SdkGenerationBridge;
}

describe("runOutpaintGeneration", () => {
  beforeEach(() => {
    hoisted.localItems.clear();
    vi.clearAllMocks();
    ModelManager.clearDynamicModels("comfyui");
    useTaskStore.setState({ tasks: {}, sessions: {}, activeDocumentId: 101 });
    useOutpaintStore.getState().reset();
    setAutoAlignmentEnabled(true);
    setColorCorrectionEnabled(true);
    setTaskHistoryPersistenceEnabled(false);
    setProviderEnabled("fal", true);
    setProviderEnabled("kie", true);
    hoisted.finishOutpaintCropSession.mockResolvedValue(undefined);
    hoisted.writeOutpaintInwardMaskInModal.mockResolvedValue(undefined);
    hoisted.transformLayerByRegistration.mockResolvedValue(undefined);
    hoisted.applyPhotometricAdjustment.mockResolvedValue(true);
    hoisted.captureFullCanvasReference.mockResolvedValue(null);
  });

  afterEach(() => {
    ModelManager.clearDynamicModels("comfyui");
  });

  it("runs whole-canvas cloud edit with adaptive magenta padding, validMask Layer 1 alignment, global photometric, and inward mask", async () => {
    const origW = 240;
    const origH = 180;
    const expansion = { top: 40, right: 60, bottom: 40, left: 60 };
    const targetW = origW + expansion.left + expansion.right; // 360
    const targetH = origH + expansion.top + expansion.bottom; // 260

    hoisted.queryOutpaintCanvasContext.mockResolvedValue({
      documentId: 101,
      documentName: "GreenScene.psd",
      width: origW,
      height: origH,
      resolution: 72,
      isArtboard: false,
      activeArtboardId: null,
      activeArtboardName: null,
      activeArtboardRect: null,
      workingWidth: origW,
      workingHeight: origH,
      historyCount: 1,
    });

    hoisted.expandCanvasForOutpaint.mockResolvedValue({
      documentId: 101,
      isArtboard: false,
      artboardId: null,
      previousBounds: {
        left: 0,
        top: 0,
        right: origW,
        bottom: origH,
        width: origW,
        height: origH,
      },
      expandedBounds: {
        left: 0,
        top: 0,
        right: targetW,
        bottom: targetH,
        width: targetW,
        height: targetH,
      },
      originalRectInExpanded: {
        left: expansion.left,
        top: expansion.top,
        right: expansion.left + origW,
        bottom: expansion.top + origH,
        width: origW,
        height: origH,
      },
      expansion,
      expanded: true,
    });

    // Compose the expanded canvas pixels: textured image with neon-green border inside originalRect
    const origRgb = makeTexturedRgb(origW, origH, { greenBorder: true });
    const canvasRgb = new Uint8Array(targetW * targetH * 3).fill(255);
    for (let y = 0; y < origH; y += 1) {
      for (let x = 0; x < origW; x += 1) {
        const s = (y * origW + x) * 3;
        const d = ((y + expansion.top) * targetW + (x + expansion.left)) * 3;
        canvasRgb[d] = origRgb[s];
        canvasRgb[d + 1] = origRgb[s + 1];
        canvasRgb[d + 2] = origRgb[s + 2];
      }
    }

    hoisted.readCompositePixelsResilient.mockResolvedValue({
      width: targetW,
      height: targetH,
      components: 3,
      data: canvasRgb,
      sourceType: "Uint8Array",
      sourceBounds: { left: 0, top: 0, right: targetW, bottom: targetH },
      level: 0,
      strategy: "direct",
    });

    // Model returns a PNG shifted by (3, -2) px and with a clear warm color cast on the original region.
    const generatedDataUrl = makeShiftedColoredPngDataUrl(
      canvasRgb,
      targetW,
      targetH,
      3,
      -2,
      [14, -10, -16],
    );

    let capturedPayload: Record<string, unknown> | null = null;
    const sdkBridge = createMockSdkBridge(async (req) => {
      capturedPayload = req.payload;
      return [generatedDataUrl];
    });

    let nextLayerId = 500;
    hoisted.placeImageToSelection.mockImplementation(
      async (
        imageUrl: string,
        _bounds: unknown,
        _layerName: string,
        _feather: number,
        _docId: number,
        _maskMode: string,
        _revealLayerId: unknown,
        _defer: boolean,
        finalizeBeforeCommit?: (layerId: number) => Promise<void>,
        revealOptions?: {
          prepareBeforeModal?: (payload: {
            bytes: Uint8Array;
            media: ReturnType<typeof inspectImageBytes>;
            documentBounds: { width: number; height: number };
          }) => Promise<void>;
          onModalEntered?: (ctx: {
            executionContext: unknown;
            markSelectionCleared: () => void;
          }) => void;
        },
      ) => {
        const parsed = parseDataUrl(imageUrl);
        expect(parsed).not.toBeNull();
        const media = inspectImageBytes(parsed!.bytes, parsed!.mimeType);
        await revealOptions?.prepareBeforeModal?.({
          bytes: parsed!.bytes,
          media,
          documentBounds: { width: targetW, height: targetH },
        });
        revealOptions?.onModalEntered?.({
          executionContext: { mockModal: true },
          markSelectionCleared: vi.fn(),
        });
        const layerId = ++nextLayerId;
        await finalizeBeforeCommit?.(layerId);
        return layerId;
      },
    );

    const result = await runOutpaintGeneration({
      modelId: "kie-gpt-image-2-6",
      mode: "whole",
      expansion,
      prompt: "lush garden background",
      sdkGenerationBridge: sdkBridge,
    });

    expect(result.status).toBe("completed");
    expect(result.placedLayerIds).toEqual([501]);
    expect(hoisted.expandCanvasForOutpaint).toHaveBeenCalledTimes(1);

    // 1. Adaptive padding switched to bright solid magenta because the source border was neon green.
    expect(capturedPayload).not.toBeNull();
    expect(String(capturedPayload!.prompt ?? "")).toMatch(/magenta/i);
    const sentUpload = (capturedPayload!._imagesToUpload as string[])?.[0];
    expect(sentUpload).toMatch(/^data:image\/png;base64,/);
    const decodedInput = decodePngToRgba(parseDataUrl(sentUpload)!.bytes);
    expect(decodedInput).not.toBeNull();
    // Top-left corner (0,0) is in the expanded region -> bright magenta (255, 0, 255).
    expect(Array.from(decodedInput!.rgba.subarray(0, 3))).toEqual([255, 0, 255]);

    // 2. Layer 1 global registration & Stage 1+2 global photometric ran on validMask and were applied.
    expect(hoisted.transformLayerByRegistration).toHaveBeenCalledTimes(1);
    const appliedTransform = hoisted.transformLayerByRegistration.mock
      .calls[0][1] as { tx: number; ty: number };
    expect(Math.abs(appliedTransform.tx - 3)).toBeLessThan(1.5);
    expect(Math.abs(appliedTransform.ty - -2)).toBeLessThan(1.5);
    expect(hoisted.applyPhotometricAdjustment).toHaveBeenCalledTimes(1);

    // 3. Inward-feathered mask written: expansion corners = 255, original center = 0.
    expect(hoisted.writeOutpaintInwardMaskInModal).toHaveBeenCalledTimes(1);
    const maskCall = hoisted.writeOutpaintInwardMaskInModal.mock.calls[0][0] as {
      maskData: Uint8Array;
      width: number;
      height: number;
    };
    expect(maskCall.maskData[0]).toBe(255);
    const centerIdx =
      Math.floor(maskCall.height / 2) * maskCall.width +
      Math.floor(maskCall.width / 2);
    expect(maskCall.maskData[centerIdx]).toBe(0);

    // 4. Task Store recorded TAB_OUTPAINT task as completed & already placed.
    const storedTask = useTaskStore.getState().tasks[result.taskId];
    expect(storedTask?.tabType).toBe(TAB_OUTPAINT);
    expect(storedTask?.status).toBe("completed");
    expect(storedTask?.hasPendingPlacement).toBe(false);
    expect(storedTask?.lastPlacedLayerId).toBe(501);
  });

  it("proportionally scales native fal-image-apps-v2-outpaint when any expansion exceeds 700px and skips duplicate canvas expansion after crop tool", async () => {
    const sizing = computeFalNativeOutpaintSizing(2000, 1500, {
      left: 1400,
      right: 700,
      top: 0,
      bottom: 0,
    });
    expect(sizing).toEqual({
      sentWidth: 1000,
      sentHeight: 750,
      expandLeft: 700,
      expandRight: 350,
      expandTop: 0,
      expandBottom: 0,
      scale: 0.5,
      scaledForLimit: true,
    });

    const origW = 2000;
    const origH = 1500;
    const expansion = { left: 1400, right: 700, top: 0, bottom: 0 };
    const targetW = origW + expansion.left + expansion.right; // 4100
    const targetH = origH;

    hoisted.queryOutpaintCanvasContext.mockResolvedValue({
      documentId: 101,
      documentName: "AlreadyCropped.psd",
      width: targetW,
      height: targetH,
      resolution: 72,
      isArtboard: false,
      activeArtboardId: null,
      activeArtboardName: null,
      activeArtboardRect: null,
      workingWidth: targetW,
      workingHeight: targetH,
      historyCount: 2,
    });

    const cleanRgb = new Uint8Array(1000 * 750 * 3).fill(140);
    hoisted.readCompositePixelsResilient.mockResolvedValue({
      width: 1000,
      height: 750,
      components: 3,
      data: cleanRgb,
      sourceType: "Uint8Array",
      sourceBounds: { left: 1400, top: 0, right: 3400, bottom: 1500 },
      level: 0,
      strategy: "direct",
    });

    const capturedRequests: Array<{
      legacyModelId: string;
      payload: Record<string, unknown>;
    }> = [];
    const sdkBridge = createMockSdkBridge(async (req) => {
      capturedRequests.push(req);
      const tinyOut = encodeCompressedPng(
        new Uint8Array(32 * 16 * 3).fill(140),
        32,
        16,
        3,
        1,
      );
      return [uint8ArrayToDataUrl(tinyOut, "image/png")];
    });

    hoisted.placeImageToSelection.mockImplementation(
      async (
        _url: string,
        _bounds: unknown,
        _name: string,
        _feather: number,
        _docId: number,
        _maskMode: string,
        _revealLayer: unknown,
        _defer: boolean,
        finalizeBeforeCommit?: (layerId: number) => Promise<void>,
      ) => {
        await finalizeBeforeCommit?.(701);
        return 701;
      },
    );

    const res = await runOutpaintGeneration({
      modelId: FAL_OUTPAINT_MODEL_ID,
      mode: "strip", // Native outpaint always collapses to whole mode safely.
      expansion,
      alreadyExpandedByCrop: true,
      originalRect: {
        left: 1400,
        top: 0,
        right: 3400,
        bottom: 1500,
        width: 2000,
        height: 1500,
      },
      prompt: "wide mountain panorama",
      sdkGenerationBridge: sdkBridge,
    });

    expect(res.status).toBe("completed");
    expect(res.plan.effectiveMode).toBe("whole");
    expect(res.plan.totalCalls).toBe(1);
    expect(hoisted.expandCanvasForOutpaint).not.toHaveBeenCalled();
    expect(hoisted.finishOutpaintCropSession).toHaveBeenCalledTimes(1);

    const capturedRequest = capturedRequests[0];
    expect(capturedRequest?.legacyModelId).toBe(FAL_OUTPAINT_MODEL_ID);
    const sdkParams = capturedRequest?.payload._sdkParams as Record<
      string,
      unknown
    >;
    expect(sdkParams.expandLeft).toBe(700);
    expect(sdkParams.expandRight).toBe(350);
    expect(sdkParams.expandTop).toBe(0);
    expect(sdkParams.expandBottom).toBe(0);
    expect(sdkParams.zoomOutPercentage).toBe(0);
    expect(sdkParams.prompt).toBe("wide mountain panorama");

    // Clean original source image sent to Fal is 1000x750 with zero neon padding.
    const uploadedDataUrl = (
      capturedRequest?.payload._imagesToUpload as string[]
    )[0];
    const decoded = decodePngToRgba(parseDataUrl(uploadedDataUrl)!.bytes);
    expect(decoded?.width).toBe(1000);
    expect(decoded?.height).toBe(750);
    expect(Array.from(decoded!.rgba.subarray(0, 3))).toEqual([140, 140, 140]);

    // Pricing check: native fal outpaint scales by target MP × $0.035/MP, edit models multiply by totalCalls.
    const nativeEstEn = await estimateOutpaintPrice({
      modelId: FAL_OUTPAINT_MODEL_ID,
      targetWidth: 2000,
      targetHeight: 1000, // 2 MP -> $0.07
      totalCalls: 1,
      language: "en",
    });
    expect(nativeEstEn?.text).toBe("≈ $0.07");

    const singleEditEn = await estimateOutpaintPrice({
      modelId: "kie-gpt-image-2-6",
      totalCalls: 1,
      language: "en",
    });
    const tripleEditEn = await estimateOutpaintPrice({
      modelId: "kie-gpt-image-2-6",
      totalCalls: 3,
      language: "en",
    });
    expect(singleEditEn?.text).toMatch(/^≈ \$\d/);
    expect(tripleEditEn?.text).toMatch(/^≈ \$\d/);
    expect(tripleEditEn?.text).not.toBe(singleEditEn?.text);
  });

  it("routes ComfyUI dual-mode workflows with sourceMedia and precise comfyMask (255 expanded, 0 core)", async () => {
    saveComfyUiConfigState({ enabled: true, baseUrl: "http://127.0.0.1:8188" });
    const mockPkg: HenjiWorkflowPackage = {
      schemaVersion: 1,
      id: "outpaint-dual-flux",
      name: "Flux Dual Outpaint",
      revision: 1,
      updatedAt: "2026-01-01T00:00:00Z",
      contentHash: "test-hash",
      category: "edit",
      supportedModes: ["edit", "generate"],
      bindingSource: "contract_nodes",
      prompt: {
        "1": { class_type: "HenjiccSuperLoader", inputs: { media: "{}" } },
      },
      binding: {
        inputs: {
          sourceImage: { nodeId: "1", field: "media", kind: "super_loader" },
          mask: { nodeId: "1", field: "media", kind: "super_loader" },
          prompt: { nodeId: "1", field: "media", kind: "super_loader" },
          size: { superLoaderNodeId: "1", multipleOf: 16, maxSide: 1024 },
        },
        params: [],
        outputs: [{ nodeId: "2", role: "edit_result" }],
      },
      requirements: { nodeClasses: [], modelRefs: [] },
    };

    ModelManager.setDynamicModels("comfyui", [
      {
        id: "comfyui:outpaint-dual-flux",
        name: "Flux Dual Outpaint",
        provider: "ComfyUI",
        providerId: "comfyui",
        capabilities: { edit: true, generate: true, ref_images: false },
        createPayload: (opts) => ({
          _comfyWorkflowId: "outpaint-dual-flux",
          _comfyIsEditMode: true,
          prompt: opts.prompt,
          width: opts.width,
          height: opts.height,
        }),
      },
    ]);

    hoisted.resolveComfyWorkflowPackage.mockResolvedValue(mockPkg);
    hoisted.getComfyConnectionConfig.mockResolvedValue({
      baseUrl: "http://127.0.0.1:8188",
    });

    const origW = 400;
    const origH = 400;
    const expansion = { left: 0, right: 200, top: 0, bottom: 0 };
    const targetW = 600;
    const targetH = 400;

    hoisted.queryOutpaintCanvasContext.mockResolvedValue({
      documentId: 101,
      documentName: "ComfyDoc.psd",
      width: origW,
      height: origH,
      resolution: 72,
      isArtboard: false,
      activeArtboardId: null,
      activeArtboardName: null,
      activeArtboardRect: null,
      workingWidth: origW,
      workingHeight: origH,
      historyCount: 1,
    });
    hoisted.expandCanvasForOutpaint.mockResolvedValue({
      documentId: 101,
      isArtboard: false,
      artboardId: null,
      previousBounds: {
        left: 0,
        top: 0,
        right: origW,
        bottom: origH,
        width: origW,
        height: origH,
      },
      expandedBounds: {
        left: 0,
        top: 0,
        right: targetW,
        bottom: targetH,
        width: targetW,
        height: targetH,
      },
      originalRectInExpanded: {
        left: 0,
        top: 0,
        right: origW,
        bottom: origH,
        width: origW,
        height: origH,
      },
      expansion,
      expanded: true,
    });

    hoisted.readCompositePixelsResilient.mockResolvedValue({
      width: 608,
      height: 400,
      components: 3,
      data: new Uint8Array(608 * 400 * 3).fill(120),
      sourceType: "Uint8Array",
      sourceBounds: { left: 0, top: 0, right: targetW, bottom: targetH },
      level: 0,
      strategy: "direct",
    });

    const executeSpy = vi.fn(async (_req: unknown) => ({
      promptId: "p-1",
      resultUrls: [
        uint8ArrayToDataUrl(
          encodeCompressedPng(new Uint8Array(16 * 16 * 3).fill(120), 16, 16, 3, 1),
          "image/png",
        ),
      ],
      outputs: [],
    }));
    const comfyBridge = {
      execute: executeSpy,
    } as unknown as ComfyUiGenerationBridge;

    hoisted.placeImageToSelection.mockImplementation(
      async (
        _url: string,
        _bounds: unknown,
        _name: string,
        _feather: number,
        _docId: number,
        _maskMode: string,
        _reveal: unknown,
        _defer: boolean,
        finalize?: (id: number) => Promise<void>,
      ) => {
        await finalize?.(801);
        return 801;
      },
    );

    const res = await runOutpaintGeneration({
      modelId: "comfyui:outpaint-dual-flux",
      mode: "whole",
      expansion,
      prompt: "continue brick wall",
      comfyUiGenerationBridge: comfyBridge,
    });

    expect(res.status).toBe("completed");
    expect(executeSpy).toHaveBeenCalledTimes(1);
    const req = executeSpy.mock.calls[0][0] as {
      sourceMedia: { kind: string; pixels: Uint8Array; width: number; height: number; channels: number };
      maskMedia: { kind: string; pixels: Uint8Array; width: number; height: number; channels: number };
      payload: { prompt: string };
    };
    expect(req.sourceMedia.kind).toBe("raw");
    expect(req.sourceMedia.channels).toBe(4);
    expect(req.maskMedia.kind).toBe("raw");
    expect(req.maskMedia.channels).toBe(1);
    // Original left core pixel -> 0 (protected); expanded right pixel -> 255 (generated).
    const coreIdx =
      Math.floor(req.maskMedia.height / 2) * req.maskMedia.width + 20;
    const extIdx =
      Math.floor(req.maskMedia.height / 2) * req.maskMedia.width +
      (req.maskMedia.width - 10);
    expect(req.maskMedia.pixels[coreIdx]).toBe(0);
    expect(req.maskMedia.pixels[extIdx]).toBe(255);
    expect(req.payload.prompt).toContain("continue brick wall");
  });

  it("executes L-shaped 2-edge strip plan serially across stages so Stage 1 re-captures Stage 0 output and absorbs the corner", async () => {
    const origW = 3000;
    const origH = 2000;
    const expansion = { left: 0, right: 800, top: 0, bottom: 800 };
    const targetW = origW + expansion.right; // 3800
    const targetH = origH + expansion.bottom; // 2800

    hoisted.queryOutpaintCanvasContext.mockResolvedValue({
      documentId: 101,
      documentName: "HighResLShape.psd",
      width: origW,
      height: origH,
      resolution: 300,
      isArtboard: false,
      activeArtboardId: null,
      activeArtboardName: null,
      activeArtboardRect: null,
      workingWidth: origW,
      workingHeight: origH,
      historyCount: 1,
    });
    hoisted.expandCanvasForOutpaint.mockResolvedValue({
      documentId: 101,
      isArtboard: false,
      artboardId: null,
      previousBounds: {
        left: 0,
        top: 0,
        right: origW,
        bottom: origH,
        width: origW,
        height: origH,
      },
      expandedBounds: {
        left: 0,
        top: 0,
        right: targetW,
        bottom: targetH,
        width: targetW,
        height: targetH,
      },
      originalRectInExpanded: {
        left: 0,
        top: 0,
        right: origW,
        bottom: origH,
        width: origW,
        height: origH,
      },
      expansion,
      expanded: true,
    });

    const timeline: string[] = [];
    const capturedDocRects: Array<{
      left: number;
      top: number;
      right: number;
      bottom: number;
      width: number;
      height: number;
    }> = [];

    hoisted.readCompositePixelsResilient.mockImplementation(
      async (
        _docId: number,
        bounds: {
          left: number;
          top: number;
          right: number;
          bottom: number;
          width: number;
          height: number;
        },
        targetSize: { width: number; height: number },
      ) => {
        timeline.push(`capture:${bounds.left},${bounds.top},${bounds.width}x${bounds.height}`);
        capturedDocRects.push({ ...bounds });
        return {
          width: targetSize.width,
          height: targetSize.height,
          components: 3,
          data: new Uint8Array(targetSize.width * targetSize.height * 3).fill(110),
          sourceType: "Uint8Array",
          sourceBounds: {
            left: bounds.left,
            top: bounds.top,
            right: bounds.right,
            bottom: bounds.bottom,
          },
          level: 0,
          strategy: "direct",
        };
      },
    );

    hoisted.captureFullCanvasReference.mockResolvedValue(
      "data:image/jpeg;base64,FULLCANVASREF",
    );

    const generatedRefsPerCall: string[][] = [];
    const sdkBridge = createMockSdkBridge(async (req) => {
      timeline.push(`generate:${req.requestId.split(":").pop()}`);
      const uploads = (req.payload._imagesToUpload as string[]) ?? [];
      generatedRefsPerCall.push(uploads);
      const tiny = encodeCompressedPng(
        new Uint8Array(16 * 16 * 3).fill(110),
        16,
        16,
        3,
        1,
      );
      return [uint8ArrayToDataUrl(tiny, "image/png")];
    });

    let layerSeq = 900;
    hoisted.placeImageToSelection.mockImplementation(
      async (
        _url: string,
        bounds: { left: number; top: number; width: number; height: number },
        _name: string,
        _feather: number,
        _docId: number,
        _maskMode: string,
        _reveal: unknown,
        _defer: boolean,
        finalize?: (id: number) => Promise<void>,
      ) => {
        timeline.push(`place:${bounds.left},${bounds.top},${bounds.width}x${bounds.height}`);
        const id = ++layerSeq;
        await finalize?.(id);
        return id;
      },
    );

    const res = await runOutpaintGeneration({
      modelId: "kie-gpt-image-2-6",
      mode: "auto",
      controls: { resolution: "1K" },
      expansion,
      sdkGenerationBridge: sdkBridge,
    });

    expect(res.status).toBe("completed");
    expect(res.plan.effectiveMode).toBe("strip");
    expect(res.plan.stages.length).toBe(2);

    // Stage 0 jobs must finish placement BEFORE any Stage 1 capture runs.
    const stage0Count = res.plan.stages[0].length;
    const lastStage0PlaceIdx = timeline
      .map((entry, idx) => (entry.startsWith("place:") ? idx : -1))
      .filter((idx) => idx >= 0)[stage0Count - 1];
    const firstStage1CaptureIdx = timeline
      .map((entry, idx) => (entry.startsWith("capture:") ? idx : -1))
      .filter((idx) => idx >= 0)[stage0Count];
    expect(lastStage0PlaceIdx).toBeGreaterThanOrEqual(0);
    expect(firstStage1CaptureIdx).toBeGreaterThan(lastStage0PlaceIdx);

    // Stage 1 bottom strip covers the full expanded right corner x=[..., 3800], y=[..., 2800].
    const stage1Captures = capturedDocRects.slice(stage0Count);
    expect(stage1Captures.some((r) => r.right === targetW && r.bottom === targetH)).toBe(
      true,
    );

    // Multi-ref cloud edit model received the red-box full-canvas context reference as Image 2.
    expect(hoisted.captureFullCanvasReference).toHaveBeenCalled();
    expect(
      generatedRefsPerCall.every(
        (uploads) =>
          uploads.length >= 2 &&
          uploads[1] === "data:image/jpeg;base64,FULLCANVASREF",
      ),
    ).toBe(true);
  });

  it("allows global registration to pass on 2x all-sides outpaint (25% valid area) via useValidMaskCoverage", () => {
    const fullW = 480;
    const fullH = 360;
    const origW = 240;
    const origH = 180;
    const offX = 120;
    const offY = 90;

    const origRgb = makeTexturedRgb(origW, origH);
    const refData = new Uint8Array(fullW * fullH * 3);
    const validMask = new Uint8Array(fullW * fullH);
    for (let y = 0; y < origH; y += 1) {
      for (let x = 0; x < origW; x += 1) {
        const s = (y * origW + x) * 3;
        const dx = offX + x;
        const dy = offY + y;
        const d = (dy * fullW + dx) * 3;
        refData[d] = origRgb[s];
        refData[d + 1] = origRgb[s + 1];
        refData[d + 2] = origRgb[s + 2];
        if (x >= 3 && x < origW - 3 && y >= 3 && y < origH - 3) {
          validMask[dy * fullW + dx] = 255;
        }
      }
    }

    // Moving frame shifts original by (4, -3) and puts arbitrary unrelated pixels in the 75% expanded area.
    const movData = new Uint8Array(fullW * fullH * 3);
    for (let y = 0; y < fullH; y += 1) {
      for (let x = 0; x < fullW; x += 1) {
        const dst = (y * fullW + x) * 3;
        const sx = x + 4;
        const sy = y - 3;
        if (
          sx >= offX &&
          sx < offX + origW &&
          sy >= offY &&
          sy < offY + origH
        ) {
          const src = (sy * fullW + sx) * 3;
          movData[dst] = refData[src];
          movData[dst + 1] = refData[src + 1];
          movData[dst + 2] = refData[src + 2];
        } else {
          movData[dst] = (x * 5 + y * 3) & 255;
          movData[dst + 1] = 128;
          movData[dst + 2] = (x * 7) & 255;
        }
      }
    }

    const refFrame: RegistrationFrame = {
      width: fullW,
      height: fullH,
      data: refData,
      components: 3,
      validMask,
    };
    const movFrame: RegistrationFrame = {
      width: fullW,
      height: fullH,
      data: movData,
      components: 3,
    };

    const withValidCoverage = registerImages(refFrame, movFrame, {
      computePhotometric: false,
      useValidMaskCoverage: true,
    });
    expect(withValidCoverage.success, JSON.stringify(withValidCoverage.diagnostics)).toBe(
      true,
    );
    expect(
      withValidCoverage.diagnostics.acceptanceMode,
      JSON.stringify(withValidCoverage.diagnostics),
    ).toBe("global");
    expect(withValidCoverage.diagnostics.coverage).toBeGreaterThan(0.3);
    const t = withValidCoverage.transform!;
    const cx = offX + origW / 2 - 4;
    const cy = offY + origH / 2 + 3;
    const mappedX = t.a * cx + (t.c ?? -t.b) * cy + t.tx;
    const mappedY = t.b * cx + (t.d ?? t.a) * cy + t.ty;
    expect(mappedX).toBeCloseTo(offX + origW / 2, 0);
    expect(mappedY).toBeCloseTo(offY + origH / 2, 0);
    expect(withValidCoverage.diagnostics.scale).toBeCloseTo(1, 1);
  });

  it("cancels sibling strips immediately via stageAborted when one strip in a concurrent stage fails", async () => {
    const origW = 2000;
    const origH = 1600;
    // Left + right simultaneous expansion schedules 2 concurrent strips in Stage 0.
    const expansion = { left: 600, right: 600, top: 0, bottom: 0 };
    const targetW = origW + expansion.left + expansion.right;
    const targetH = origH;

    hoisted.queryOutpaintCanvasContext.mockResolvedValue({
      documentId: 101,
      documentName: "ConcurrentStrips.psd",
      width: origW,
      height: origH,
      resolution: 72,
      isArtboard: false,
      activeArtboardId: null,
      activeArtboardName: null,
      activeArtboardRect: null,
      workingWidth: origW,
      workingHeight: origH,
      historyCount: 1,
    });
    hoisted.expandCanvasForOutpaint.mockResolvedValue({
      documentId: 101,
      isArtboard: false,
      artboardId: null,
      previousBounds: {
        left: 0,
        top: 0,
        right: origW,
        bottom: origH,
        width: origW,
        height: origH,
      },
      expandedBounds: {
        left: 0,
        top: 0,
        right: targetW,
        bottom: targetH,
        width: targetW,
        height: targetH,
      },
      originalRectInExpanded: {
        left: expansion.left,
        top: 0,
        right: expansion.left + origW,
        bottom: origH,
        width: origW,
        height: origH,
      },
      expansion,
      expanded: true,
    });
    hoisted.readCompositePixelsResilient.mockImplementation(
      async (
        _docId: number,
        bounds: { left: number; top: number; right: number; bottom: number },
        targetSize: { width: number; height: number },
      ) => ({
        width: targetSize.width,
        height: targetSize.height,
        components: 3,
        data: new Uint8Array(targetSize.width * targetSize.height * 3).fill(120),
        sourceType: "Uint8Array",
        sourceBounds: { ...bounds },
        level: 0,
        strategy: "direct",
      }),
    );

    let siblingObservedCancel = false;
    let callCount = 0;
    const sdkBridge = createMockSdkBridge(async (req) => {
      const idx = ++callCount;
      if (idx === 1) {
        // First strip fails quickly
        await new Promise((r) => setTimeout(r, 10));
        throw new Error("Upstream strip failed");
      }
      // Second sibling polls `isCancelled` and must observe stageAborted promptly!
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (req.isCancelled?.()) {
          siblingObservedCancel = true;
          throw new Error("Cancelled");
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error("Sibling never observed stageAborted");
    });

    await expect(
      runOutpaintGeneration({
        modelId: "kie-gpt-image-2-6",
        mode: "strip",
        controls: { resolution: "1K" },
        expansion,
        sdkGenerationBridge: sdkBridge,
      }),
    ).rejects.toThrow("Upstream strip failed");

    expect(callCount).toBeGreaterThanOrEqual(2);
    expect(siblingObservedCancel).toBe(true);
    const tasks = Object.values(useTaskStore.getState().tasks);
    expect(tasks[0]?.status).toBe("failed");
    expect(tasks[0]?.errorMessage).toBe("Upstream strip failed");
  });
});
