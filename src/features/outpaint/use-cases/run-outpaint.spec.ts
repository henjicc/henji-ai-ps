import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  localItems: new Map<string, string>(),
  queryOutpaintCanvasContext: vi.fn(),
  expandCanvasForOutpaint: vi.fn(),
  finishOutpaintCropSession: vi.fn(),
  writeOutpaintInwardMaskInModal: vi.fn(),
  readCompositePixelsResilient: vi.fn(),
  captureFullCanvasReference: vi.fn(),
  fitLayerToRegion: vi.fn(),
  placeImageToSelection: vi.fn(),
  transformLayerByRegistration: vi.fn(),
  applyPhotometricAdjustment: vi.fn(),
  captureStablePlacedLayerFrame: vi.fn(),
  queryArtboardContext: vi.fn(),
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

vi.mock("../../../photoshop/queries/artboards", () => ({
  queryArtboardContext: hoisted.queryArtboardContext,
}));

vi.mock("../../../photoshop/queries/registration", () => ({
  captureStablePlacedLayerFrame: hoisted.captureStablePlacedLayerFrame,
}));

vi.mock("../../../photoshop/commands/layer", () => ({
  fitLayerToRegion: hoisted.fitLayerToRegion,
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

import {
  clearLoadedExtensions,
  hydrateExtensions,
  type ExtensionDesktopBridge,
} from "../../../infrastructure/extensions/runtime";
import { decodePngToRgba } from "../../../core/media/png-decoder";
import { inspectImageBytes } from "../../../core/media/image-inspection";
import {
  registerImages,
  registrationPlacement,
  type RegistrationFrame,
} from "../../../core/registration";
import {
  AsyncMutex,
  providerConcurrencyScheduler,
} from "../../../core/scheduler/provider-concurrency";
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
  clearDiagnostics,
  getDiagnosticEntries,
} from "../../../infrastructure/diagnostics/ring-buffer";
import {
  computeFalNativeOutpaintSizing,
  computeRequiredCoverageRegion,
  doesTransformCoverRegion,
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
    providerConcurrencyScheduler.resetForTests();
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
    hoisted.fitLayerToRegion.mockResolvedValue(undefined);
    hoisted.transformLayerByRegistration.mockResolvedValue(undefined);
    hoisted.applyPhotometricAdjustment.mockResolvedValue(true);
    hoisted.captureStablePlacedLayerFrame.mockResolvedValue(null);
    hoisted.captureFullCanvasReference.mockResolvedValue(null);
    clearDiagnostics();
  });

  afterEach(() => {
    providerConcurrencyScheduler.resetForTests();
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

    // Model returns a 4:3 PNG matching the superset sendRect (with 4% outer bleed: 388x291,
    // regionOffsetInSend = (14, 15)) shifted by (3, -2) px and with a clear warm color cast.
    const sendW = 388;
    const sendH = 291;
    const sendCanvasRgb = new Uint8Array(sendW * sendH * 3).fill(255);
    for (let y = 0; y < origH; y += 1) {
      for (let x = 0; x < origW; x += 1) {
        const s = (y * origW + x) * 3;
        const d =
          ((y + expansion.top + 15) * sendW + (x + expansion.left + 14)) * 3;
        sendCanvasRgb[d] = origRgb[s];
        sendCanvasRgb[d + 1] = origRgb[s + 1];
        sendCanvasRgb[d + 2] = origRgb[s + 2];
      }
    }
    const generatedDataUrl = makeShiftedColoredPngDataUrl(
      sendCanvasRgb,
      sendW,
      sendH,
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
      controls: {
        modelParams: { gptBackground: "transparent" },
      },
      sdkGenerationBridge: sdkBridge,
    });

    expect(result.status).toBe("completed");
    expect(result.placedLayerIds).toEqual([501]);
    expect(hoisted.expandCanvasForOutpaint).toHaveBeenCalledTimes(1);

    // 1. Superset outer rect matches exact discrete 4:3 (360x270), forces opaque background,
    // and least-present 6-hue vivid padding switched to bright solid magenta.
    expect(capturedPayload).not.toBeNull();
    expect(String(capturedPayload!.prompt ?? "")).toMatch(/magenta/i);
    const sdkParams = capturedPayload!._sdkParams as Record<string, unknown>;
    expect(sdkParams?.kieGpt26AspectRatio).toBe("4:3");
    expect(sdkParams?.kieGpt26Background).toBe("opaque");
    const sentUpload = (capturedPayload!._imagesToUpload as string[])?.[0];
    expect(sentUpload).toMatch(/^data:image\/png;base64,/);
    const decodedInput = decodePngToRgba(parseDataUrl(sentUpload)!.bytes);
    expect(decodedInput).not.toBeNull();
    expect(decodedInput!.width).toBe(388);
    expect(decodedInput!.height).toBe(291);
    // Top-left corner (0,0) is in the expanded region -> bright magenta (255, 0, 255).
    expect(Array.from(decodedInput!.rgba.subarray(0, 3))).toEqual([255, 0, 255]);

    // 2. Smart Object fitted strictly with `cover` onto docSendRegion (with 4% outer bleed), and Layer 1 global registration
    // + Stage 1+2 global photometric ran on validMask and were applied safely with 100% coverage.
    expect(hoisted.fitLayerToRegion).toHaveBeenCalledWith(
      501,
      expect.objectContaining({ left: -14, top: -15, width: 388, height: 291 }),
      101,
      "cover",
    );
    expect(hoisted.transformLayerByRegistration).toHaveBeenCalledTimes(1);
    const appliedTransform = hoisted.transformLayerByRegistration.mock
      .calls[0][1] as { a: number; b: number; c?: number; d?: number; tx: number; ty: number };
    const appliedFrame = hoisted.transformLayerByRegistration.mock
      .calls[0][2] as { width: number; height: number };
    const appliedRegion = hoisted.transformLayerByRegistration.mock
      .calls[0][3] as { left: number; top: number; right: number; bottom: number; width: number; height: number };
    const placedMetrics = registrationPlacement(
      appliedTransform,
      appliedFrame,
      appliedRegion,
    );
    expect(Math.abs(placedMetrics.offsetX - 3)).toBeLessThan(1.5);
    expect(Math.abs(placedMetrics.offsetY - -2)).toBeLessThan(1.5);
    expect(
      doesTransformCoverRegion(
        appliedRegion,
        appliedTransform,
        { left: 0, top: 0, right: targetW, bottom: targetH, width: targetW, height: targetH },
        appliedFrame,
        appliedRegion,
      ),
    ).toBe(true);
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
    // ComfyUI uses Strategy B mirror-blur fill (zero neon green [0, 255, 0] bleed).
    const extRgbaOff = extIdx * 4;
    expect(
      req.sourceMedia.pixels[extRgbaOff] === 0 &&
        req.sourceMedia.pixels[extRgbaOff + 1] === 255 &&
        req.sourceMedia.pixels[extRgbaOff + 2] === 0,
    ).toBe(false);
    expect(req.sourceMedia.pixels[extRgbaOff]).toBeGreaterThan(100);
    expect(req.sourceMedia.pixels[extRgbaOff + 1]).toBeGreaterThan(100);
    expect(req.sourceMedia.pixels[extRgbaOff + 2]).toBeGreaterThan(100);
    expect(req.sourceMedia.pixels[extRgbaOff + 3]).toBe(255);
    expect(req.payload.prompt).toMatch(/blurred mirrored/i);
    expect(req.payload.prompt).not.toMatch(/bright solid green/i);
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

  it("blocks registration transforms that would shrink or expose blank canvas via hard coverage guard (Bug #5)", async () => {
    const req = { left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 };
    const exactPlaced = { ...req };
    const paddedPlaced = { left: -40, top: -40, right: 1040, bottom: 840, width: 1080, height: 880 };

    // Pure shrink (0.9x) on exactPlaced pulls all 4 sides inward -> rejected
    expect(
      doesTransformCoverRegion(exactPlaced, { a: 0.9, b: 0, tx: 50, ty: 40 }, req),
    ).toBe(false);
    // Small shift (+12, -8) with superset paddedPlaced margin -> fully covered
    expect(
      doesTransformCoverRegion(paddedPlaced, { a: 1, b: 0, tx: 12, ty: -8 }, req),
    ).toBe(true);
    // Translation (+10, 0) on exactPlaced leaves 10px blank on left -> rejected
    expect(
      doesTransformCoverRegion(exactPlaced, { a: 1, b: 0, tx: 10, ty: 0 }, req),
    ).toBe(false);

    // End-to-end check: model shrinks original image to 0.84x (picture-in-picture) ->
    // registration detects ~1.19x? No, model zooms IN 1.18x -> registration tries to shrink layer by 0.85x,
    // which would expose blank margins; coverage guard MUST reject transformLayerByRegistration!
    const origW = 240;
    const origH = 240;
    const expansion = { left: 40, right: 40, top: 40, bottom: 40 };
    const targetW = 320; // 1:1 exact match for kie-gpt-image-2-6 -> sendRect === docRegion
    const targetH = 320;

    hoisted.queryOutpaintCanvasContext.mockResolvedValue({
      documentId: 101,
      documentName: "ShrinkGuard.psd",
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
      previousBounds: { left: 0, top: 0, right: origW, bottom: origH, width: origW, height: origH },
      expandedBounds: { left: 0, top: 0, right: targetW, bottom: targetH, width: targetW, height: targetH },
      originalRectInExpanded: { left: 40, top: 40, right: 280, bottom: 280, width: origW, height: origH },
      expansion,
      expanded: true,
    });

    const origRgb = makeTexturedRgb(origW, origH);
    const canvasRgb = new Uint8Array(targetW * targetH * 3).fill(180);
    for (let y = 0; y < origH; y += 1) {
      for (let x = 0; x < origW; x += 1) {
        const s = (y * origW + x) * 3;
        const d = ((y + 40) * targetW + (x + 40)) * 3;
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

    // Generate a moving image zoomed IN by 1.15x around center so aligning it requires shrinking by ~0.87x
    const zoomedOut = new Uint8Array(targetW * targetH * 3);
    const cx = targetW / 2;
    const cy = targetH / 2;
    for (let y = 0; y < targetH; y += 1) {
      for (let x = 0; x < targetW; x += 1) {
        const sx = Math.max(0, Math.min(targetW - 1, Math.round(cx + (x - cx) / 1.15)));
        const sy = Math.max(0, Math.min(targetH - 1, Math.round(cy + (y - cy) / 1.15)));
        const s = (sy * targetW + sx) * 3;
        const d = (y * targetW + x) * 3;
        zoomedOut[d] = canvasRgb[s];
        zoomedOut[d + 1] = canvasRgb[s + 1];
        zoomedOut[d + 2] = canvasRgb[s + 2];
      }
    }
    const zoomedDataUrl = uint8ArrayToDataUrl(
      encodeCompressedPng(zoomedOut, targetW, targetH, 3, 2),
      "image/png",
    );

    const sdkBridge = createMockSdkBridge(async () => [zoomedDataUrl]);
    hoisted.placeImageToSelection.mockImplementation(
      async (
        imageUrl: string,
        _bounds: unknown,
        _name: string,
        _feather: number,
        _docId: number,
        _maskMode: string,
        _reveal: unknown,
        _defer: boolean,
        finalize?: (id: number) => Promise<void>,
        opts?: {
          prepareBeforeModal?: (p: {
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
        const parsed = parseDataUrl(imageUrl)!;
        const media = inspectImageBytes(parsed.bytes, parsed.mimeType);
        await opts?.prepareBeforeModal?.({
          bytes: parsed.bytes,
          media,
          documentBounds: { width: targetW, height: targetH },
        });
        opts?.onModalEntered?.({
          executionContext: {},
          markSelectionCleared: vi.fn(),
        });
        await finalize?.(999);
        return 999;
      },
    );

    const res = await runOutpaintGeneration({
      modelId: "kie-gpt-image-2-6",
      mode: "whole",
      expansion,
      sdkGenerationBridge: sdkBridge,
    });
    expect(res.status).toBe("completed");
    // Coverage guard intercepted the shrinking transform (requiredBoost > 1.08) -> never applied!
    expect(hoisted.fitLayerToRegion).toHaveBeenCalledWith(
      999,
      expect.objectContaining({ width: 346, height: 346 }),
      101,
      "cover",
    );
    expect(hoisted.transformLayerByRegistration).not.toHaveBeenCalled();
  });

  it("aligns and color-corrects s0-left-0 and s0-right-0 strips with translation + anisotropic scale without false coverage_guard_rejected", async () => {
    // Reproduces the 3146x5327 dual-side strip layout where s0-left-0 & s0-right-0
    // previously hit coverage_guard_rejected because the guard required covering
    // the masked-out interior overlap side.
    const origW = 1946;
    const origH = 5327;
    const expansion = { left: 600, right: 600, top: 0, bottom: 0 };
    const targetW = origW + expansion.left + expansion.right; // 3146
    const targetH = origH; // 5327

    // Verify requiredCoverageRegion shrinks only the unexpanded interior side.
    const leftReq = computeRequiredCoverageRegion(
      { left: 0, top: 0, right: 2400, bottom: 5327, width: 2400, height: 5327 },
      {
        region: { left: 0, top: 0, right: 2400, bottom: 5327, width: 2400, height: 5327 },
        validOrigRect: { left: 600, top: 0, right: 2400, bottom: 5327, width: 1800, height: 5327 },
        featherWidth: 45,
      },
    );
    expect(leftReq.left).toBe(0);
    expect(leftReq.right).toBe(600 + 45 + 4);
    expect(leftReq.top).toBe(0);
    expect(leftReq.bottom).toBe(5327);

    hoisted.queryOutpaintCanvasContext.mockResolvedValue({
      documentId: 101,
      documentName: "PortraitDualStrip.psd",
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
      previousBounds: { left: 0, top: 0, right: origW, bottom: origH, width: origW, height: origH },
      expandedBounds: { left: 0, top: 0, right: targetW, bottom: targetH, width: targetW, height: targetH },
      originalRectInExpanded: { left: 600, top: 0, right: 600 + origW, bottom: origH, width: origW, height: origH },
      expansion,
      expanded: true,
    });

    // Generate deterministic high-texture original content mapped consistently by doc coordinates.
    const sampleDocPixel = (docX: number, docY: number): [number, number, number] => {
      if (docX < expansion.left || docX >= expansion.left + origW) {
        return [255, 255, 255];
      }
      const x = Math.floor((docX - expansion.left) / 6);
      const y = Math.floor(docY / 6);
      const checker = ((Math.floor(x / 11) + Math.floor(y / 13)) & 1) * 55;
      const wave = Math.round(38 * Math.sin(Math.hypot(x - 160, y - 420) * 0.16));
      const stripe = Math.abs(((x * 3 + y * 5) % 41) - 20) < 3 ? 60 : 0;
      const hash = (Math.imul(x * 73856093 ^ y * 19349663, 2654435761) >>> 28) * 3;
      const v = Math.max(25, Math.min(225, 65 + checker + wave + stripe + hash));
      return [
        v,
        Math.max(20, Math.min(225, Math.round(v * 0.85 + (x % 60) * 0.4))),
        Math.max(20, Math.min(225, Math.round(v * 0.74 + (y % 60) * 0.35))),
      ];
    };

    hoisted.readCompositePixelsResilient.mockImplementation(
      async (
        _docId: number,
        bounds: { left: number; top: number; right: number; bottom: number; width: number; height: number },
        targetSize: { width: number; height: number },
      ) => {
        const data = new Uint8Array(targetSize.width * targetSize.height * 3);
        for (let y = 0; y < targetSize.height; y += 1) {
          const docY = bounds.top + ((y + 0.5) / targetSize.height) * bounds.height;
          for (let x = 0; x < targetSize.width; x += 1) {
            const docX = bounds.left + ((x + 0.5) / targetSize.width) * bounds.width;
            const [r, g, b] = sampleDocPixel(docX, docY);
            const off = (y * targetSize.width + x) * 3;
            data[off] = r;
            data[off + 1] = g;
            data[off + 2] = b;
          }
        }
        return {
          width: targetSize.width,
          height: targetSize.height,
          components: 3,
          data,
          sourceType: "Uint8Array",
          sourceBounds: { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom },
          level: 0,
          strategy: "direct",
        };
      },
    );

    // Mock AI output for each strip: decode the uploaded PNG, apply realistic translation +
    // anisotropic scale (sx=1.025, sy=0.985, shift=(+6, -5) in preview space) and warm cast!
    const sdkBridge = createMockSdkBridge(async (req) => {
      const uploadUrl = (req.payload._imagesToUpload as string[])[0];
      const decoded = decodePngToRgba(parseDataUrl(uploadUrl)!.bytes)!;
      const w = Math.min(360, decoded.width);
      const h = Math.max(1, Math.round((w * decoded.height) / decoded.width));
      const out = new Uint8Array(w * h * 3);
      const cx = w / 2;
      const cy = h / 2;
      // Moving image has slight anisotropic distortion + translation + color cast.
      const isRight = req.requestId.includes("right");
      const sxDist = isRight ? 1.03 : 0.975;
      const syDist = isRight ? 0.985 : 1.02;
      const dxDist = isRight ? -5 : 6;
      const dyDist = isRight ? 4 : -4;
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const ux = (cx + (x - cx) * sxDist + dxDist) * (decoded.width / w);
          const uy = (cy + (y - cy) * syDist + dyDist) * (decoded.height / h);
          const sx = Math.max(0, Math.min(decoded.width - 1, Math.round(ux)));
          const sy = Math.max(0, Math.min(decoded.height - 1, Math.round(uy)));
          const sOff = (sy * decoded.width + sx) * 4;
          const dOff = (y * w + x) * 3;
          out[dOff] = Math.max(0, Math.min(255, decoded.rgba[sOff] + 14));
          out[dOff + 1] = Math.max(0, Math.min(255, decoded.rgba[sOff + 1] - 8));
          out[dOff + 2] = Math.max(0, Math.min(255, decoded.rgba[sOff + 2] - 15));
        }
      }
      return [
        uint8ArrayToDataUrl(encodeCompressedPng(out, w, h, 3, 2), "image/png"),
      ];
    });

    let seq = 1500;
    hoisted.placeImageToSelection.mockImplementation(
      async (
        imageUrl: string,
        _bounds: unknown,
        _name: string,
        _feather: number,
        _docId: number,
        _maskMode: string,
        _reveal: unknown,
        _defer: boolean,
        finalize?: (id: number) => Promise<void>,
        opts?: {
          prepareBeforeModal?: (p: {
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
        const parsed = parseDataUrl(imageUrl)!;
        const media = inspectImageBytes(parsed.bytes, parsed.mimeType);
        await opts?.prepareBeforeModal?.({
          bytes: parsed.bytes,
          media,
          documentBounds: { width: targetW, height: targetH },
        });
        opts?.onModalEntered?.({
          executionContext: { mockModal: true },
          markSelectionCleared: vi.fn(),
        });
        const id = ++seq;
        await finalize?.(id);
        return id;
      },
    );

    const res = await runOutpaintGeneration({
      modelId: "kie-gpt-image-2-6",
      mode: "strip",
      controls: { resolution: "2K" },
      expansion,
      sdkGenerationBridge: sdkBridge,
    });

    expect(res.status).toBe("completed");
    expect(res.plan.effectiveMode).toBe("strip");
    const stripJobs = res.plan.stages[0];
    expect(stripJobs.some((j) => j.id === "s0-left-0")).toBe(true);
    expect(stripJobs.some((j) => j.id === "s0-right-0")).toBe(true);

    const alignLogs = getDiagnosticEntries().filter(
      (e) => e.cat === "align" && e.event === "outpaint_global",
    );
    const colorLogs = getDiagnosticEntries().filter(
      (e) => e.cat === "color" && e.event === "outpaint_global",
    );
    expect(alignLogs.length).toBe(stripJobs.length);
    for (const entry of alignLogs) {
      expect(entry.detail?.success, JSON.stringify(entry)).toBe(true);
      expect(entry.detail?.applied, JSON.stringify(entry)).toBe(true);
      expect(entry.detail?.coverageGuard, JSON.stringify(entry)).not.toBe(
        "coverage_guard_rejected",
      );
      expect(typeof entry.detail?.dx).toBe("number");
      expect(typeof entry.detail?.dy).toBe("number");
      expect(typeof entry.detail?.scaleX).toBe("number");
      expect(typeof entry.detail?.scaleY).toBe("number");
      expect(typeof entry.detail?.requiredBoost).toBe("number");
    }
    expect(hoisted.transformLayerByRegistration).toHaveBeenCalledTimes(
      stripJobs.length,
    );
    for (const entry of colorLogs) {
      expect(entry.detail?.accepted, JSON.stringify(entry)).toBe(true);
    }
    expect(hoisted.applyPhotometricAdjustment).toHaveBeenCalledTimes(
      stripJobs.length,
    );
  });

  it("falls back to captureStablePlacedLayerFrame in finalizeBeforeCommit when pre-modal decode returns null", async () => {
    const origW = 240;
    const origH = 180;
    const expansion = { left: 0, right: 60, top: 0, bottom: 0 };
    const targetW = 300;
    const targetH = 180;

    hoisted.queryOutpaintCanvasContext.mockResolvedValue({
      documentId: 101,
      documentName: "WebpFallback.psd",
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
      previousBounds: { left: 0, top: 0, right: origW, bottom: origH, width: origW, height: origH },
      expandedBounds: { left: 0, top: 0, right: targetW, bottom: targetH, width: targetW, height: targetH },
      originalRectInExpanded: { left: 0, top: 0, right: origW, bottom: origH, width: origW, height: origH },
      expansion,
      expanded: true,
    });

    const origRgb = makeTexturedRgb(origW, origH);
    const canvasRgb = new Uint8Array(targetW * targetH * 3).fill(255);
    for (let y = 0; y < origH; y += 1) {
      for (let x = 0; x < origW; x += 1) {
        const s = (y * origW + x) * 3;
        const d = (y * targetW + x) * 3;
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

    // Return synthetic undecodable WebP bytes so decodeImageToRgba returns null in prepareBeforeModal.
    const fakeWebpDataUrl =
      "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
    const sdkBridge = createMockSdkBridge(async () => [fakeWebpDataUrl]);

    // Fallback captureStablePlacedLayerFrame returns shifted + tinted placed pixels over docRegion!
    hoisted.captureStablePlacedLayerFrame.mockImplementation(
      async (
        _docId: number,
        _layerId: number,
        _bounds: { width: number; height: number },
        width: number,
        height: number,
      ) => {
        const data = new Uint8Array(width * height * 3);
        for (let y = 0; y < height; y += 1) {
          for (let x = 0; x < width; x += 1) {
            const sx = Math.max(0, Math.min(targetW - 1, Math.round((x / width) * targetW) + 3));
            const sy = Math.max(0, Math.min(targetH - 1, Math.round((y / height) * targetH) - 2));
            const sOff = (sy * targetW + sx) * 3;
            const dOff = (y * width + x) * 3;
            data[dOff] = Math.max(0, Math.min(255, canvasRgb[sOff] + 15));
            data[dOff + 1] = Math.max(0, Math.min(255, canvasRgb[sOff + 1] - 10));
            data[dOff + 2] = Math.max(0, Math.min(255, canvasRgb[sOff + 2] - 14));
          }
        }
        return {
          frame: { width, height, components: 3, data },
          attempts: 2,
          stable: true,
          sampledDifference: 0,
        };
      },
    );

    hoisted.placeImageToSelection.mockImplementation(
      async (
        imageUrl: string,
        _bounds: unknown,
        _name: string,
        _feather: number,
        _docId: number,
        _maskMode: string,
        _reveal: unknown,
        _defer: boolean,
        finalize?: (id: number) => Promise<void>,
        opts?: {
          prepareBeforeModal?: (p: {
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
        const parsed = parseDataUrl(imageUrl)!;
        const media = inspectImageBytes(parsed.bytes, parsed.mimeType);
        await opts?.prepareBeforeModal?.({
          bytes: parsed.bytes,
          media,
          documentBounds: { width: targetW, height: targetH },
        });
        opts?.onModalEntered?.({
          executionContext: { mockModal: true },
          markSelectionCleared: vi.fn(),
        });
        await finalize?.(1601);
        return 1601;
      },
    );

    const res = await runOutpaintGeneration({
      modelId: "kie-gpt-image-2-6",
      mode: "whole",
      expansion,
      sdkGenerationBridge: sdkBridge,
    });

    expect(res.status).toBe("completed");
    const fallbackLog = getDiagnosticEntries().find(
      (e) => e.cat === "align" && e.event === "outpaint_decode_fallback",
    );
    expect(fallbackLog?.detail?.reason).toBe("decode_image_returned_null");
    expect(hoisted.captureStablePlacedLayerFrame).toHaveBeenCalledTimes(1);
    expect(hoisted.transformLayerByRegistration).toHaveBeenCalledTimes(1);
    expect(hoisted.applyPhotometricAdjustment).toHaveBeenCalledTimes(1);
  });

  it("fires onTaskCreated synchronously after expand + createTask, guards captures via captureMutex, and enforces providerConcurrencyScheduler limits", async () => {
    const origW = 2400;
    const origH = 1600;
    // Left + right expansion creates 2 concurrent strips in Stage 0
    const expansion = { left: 600, right: 600, top: 0, bottom: 0 };
    const targetW = origW + expansion.left + expansion.right; // 3600
    const targetH = origH;

    hoisted.queryOutpaintCanvasContext.mockResolvedValue({
      documentId: 101,
      documentName: "ScheduledStrips.psd",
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
      previousBounds: { left: 0, top: 0, right: origW, bottom: origH, width: origW, height: origH },
      expandedBounds: { left: 0, top: 0, right: targetW, bottom: targetH, width: targetW, height: targetH },
      originalRectInExpanded: { left: 600, top: 0, right: 3000, bottom: origH, width: origW, height: origH },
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

    // Restrict KIE concurrency to 1 to verify scheduler strictly enforces per-provider cap
    providerConcurrencyScheduler.setProviderLimit("kie", 1);

    let inFlight = 0;
    let peakInFlight = 0;
    let generateStarted = false;
    let onTaskCreatedObservedBeforeGenerate = false;
    let receivedInfo: {
      taskId: string;
      effectiveMode: "whole" | "strip";
      totalCalls: number;
    } | null = null;
    const capturedPayloads: Array<Record<string, unknown>> = [];

    const captureMutex = new AsyncMutex();
    const mutexSpy = vi.spyOn(captureMutex, "runExclusive");

    const tinyPng = uint8ArrayToDataUrl(
      encodeCompressedPng(new Uint8Array(16 * 16 * 3).fill(120), 16, 16, 3, 1),
      "image/png",
    );
    const sdkBridge = createMockSdkBridge(async (req) => {
      generateStarted = true;
      capturedPayloads.push(req.payload);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return [tinyPng];
    });

    let seq = 1200;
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
        const id = ++seq;
        await finalize?.(id);
        return id;
      },
    );

    const res = await runOutpaintGeneration({
      modelId: "kie-nano-banana-3",
      mode: "strip",
      controls: {
        resolution: "1K",
        modelParams: { nbBackground: "transparent" },
      },
      expansion,
      captureMutex,
      onTaskCreated: (info) => {
        expect(hoisted.expandCanvasForOutpaint).toHaveBeenCalledTimes(1);
        onTaskCreatedObservedBeforeGenerate = !generateStarted;
        receivedInfo = info;
      },
      sdkGenerationBridge: sdkBridge,
    });

    expect(res.status).toBe("completed");
    expect(onTaskCreatedObservedBeforeGenerate).toBe(true);
    expect(receivedInfo).toEqual({
      taskId: res.taskId,
      effectiveMode: "strip",
      totalCalls: res.plan.totalCalls,
    });
    expect(res.plan.totalCalls).toBe(2);
    // Scheduler enforced limit=1 strictly across all concurrent strips
    expect(peakInFlight).toBe(1);
    // Forced opaque background for nbBackground model as well
    expect(
      (capturedPayloads[0]?._sdkParams as Record<string, unknown>)
        ?.kieNanoBanana3Background,
    ).toBe("opaque");
    // captureMutex wrapped expandCanvasForOutpaint + every strip capture
    expect(mutexSpy.mock.calls.length).toBeGreaterThanOrEqual(
      1 + res.plan.totalCalls,
    );
  });

  it("refreshes live artboard coordinates before placement and pins placed outpaint layers to targetArtboardId", async () => {
    const expansion = { top: 200, right: 0, bottom: 200, left: 0 };
    hoisted.queryOutpaintCanvasContext.mockResolvedValue({
      documentId: 101,
      documentName: "MultiArtboard.psd",
      width: 2400,
      height: 1200,
      resolution: 72,
      isArtboard: true,
      activeArtboardId: 50,
      activeArtboardName: "画板 1",
      activeArtboardRect: {
        left: 0,
        top: 0,
        right: 800,
        bottom: 600,
        width: 800,
        height: 600,
      },
      workingWidth: 800,
      workingHeight: 600,
      historyCount: 1,
    });
    // Simulate uncompacted post-edit coordinates returned right after editArtboardEvent
    hoisted.expandCanvasForOutpaint.mockResolvedValue({
      documentId: 101,
      isArtboard: true,
      artboardId: 50,
      previousBounds: {
        left: 0,
        top: 0,
        right: 800,
        bottom: 600,
        width: 800,
        height: 600,
      },
      expandedBounds: {
        left: 400,
        top: 300,
        right: 1200,
        bottom: 1300,
        width: 800,
        height: 1000,
      },
      originalRectInExpanded: {
        left: 400,
        top: 500,
        right: 1200,
        bottom: 1100,
        width: 800,
        height: 600,
      },
      expansion,
      expanded: true,
    });
    // First refresh (before capture) returns compacted origin (0, 0); second refresh (before placement) confirms (0, 0)
    hoisted.queryArtboardContext.mockResolvedValue({
      isArtboardDocument: true,
      artboards: [
        {
          id: 50,
          name: "画板 1",
          index: 0,
          isActive: true,
          bounds: {
            left: 0,
            top: 0,
            right: 800,
            bottom: 1000,
            width: 800,
            height: 1000,
          },
        },
      ],
      activeArtboard: {
        id: 50,
        name: "画板 1",
        index: 0,
        isActive: true,
        bounds: {
          left: 0,
          top: 0,
          right: 800,
          bottom: 1000,
          width: 800,
          height: 1000,
        },
      },
    });
    hoisted.readCompositePixelsResilient.mockImplementation(
      async (
        _docId: number,
        bounds: { left: number; top: number; right: number; bottom: number; width: number; height: number },
        targetSize?: { width: number; height: number } | null,
      ) => ({
        width: targetSize?.width ?? bounds.width,
        height: targetSize?.height ?? bounds.height,
        components: 3,
        data: new Uint8Array((targetSize?.width ?? bounds.width) * (targetSize?.height ?? bounds.height) * 3).fill(128),
        sourceBounds: { ...bounds },
        level: 0,
        strategy: "direct",
      }),
    );

    const tinyPng = uint8ArrayToDataUrl(
      encodeCompressedPng(new Uint8Array(16 * 16 * 3).fill(90), 16, 16, 3, 1),
      "image/png",
    );
    const sdkBridge = createMockSdkBridge(async () => [tinyPng]);

    let capturedTargetArtboardId: number | null | undefined;
    let capturedPlacementBounds: { left: number; top: number; width: number; height: number } | null = null;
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
        revealOptions?: { targetArtboardId?: number | null },
      ) => {
        capturedPlacementBounds = bounds;
        capturedTargetArtboardId = revealOptions?.targetArtboardId;
        await finalize?.(777);
        return 777;
      },
    );

    const res = await runOutpaintGeneration({
      modelId: "kie-nano-banana-3",
      mode: "whole",
      expansion,
      sdkGenerationBridge: sdkBridge,
    });

    expect(res.status).toBe("completed");
    expect(capturedTargetArtboardId).toBe(50);
    // Live compacted origin (0, 0) replaced stale uncompacted origin (400, 300)
    expect(capturedPlacementBounds).not.toBeNull();
    expect(capturedPlacementBounds!.left).toBeLessThanOrEqual(0);
    expect(capturedPlacementBounds!.top).toBeLessThanOrEqual(0);
    expect(hoisted.writeOutpaintInwardMaskInModal).toHaveBeenCalledWith(
      expect.objectContaining({
        layerId: 777,
        bounds: expect.objectContaining({ left: 0, top: 0, width: 800, height: 1000 }),
      }),
    );
  });

  it("executes kind='outpaint' and edit-capable kind='image' extension models via runOutpaintGeneration without SDK bindings", async () => {
    const received: Array<{
      modelId: string;
      task: string;
      isEditMode: boolean;
      hasImage: boolean;
      promptLen: number;
    }> = [];
    const tinyPng = uint8ArrayToDataUrl(
      encodeCompressedPng(new Uint8Array(16 * 16 * 3).fill(110), 16, 16, 3, 1),
      "image/png",
    );
    const bridge: ExtensionDesktopBridge = {
      async call(method: string, ...args: unknown[]) {
        if (method === "DesktopHost.ExtListLoaded") {
          return {
            revision: "rev-out-1",
            extensions: [
              {
                id: "ext-out",
                installDir: "/ext/ext-out",
                hasWebSession: false,
                config: { resultUrl: tinyPng },
                manifest: {
                  schemaVersion: 1,
                  id: "ext-out",
                  name: "扩展扩图",
                  version: "1.0.0",
                  entry: "connector.js",
                  contributes: {
                    provider: { id: "ext-out", name: "扩展扩图" },
                    models: [
                      {
                        id: "vendor/outpainter:v1",
                        name: "Ext Outpainter",
                        kind: "outpaint",
                      },
                      {
                        id: "vendor/editor:v1",
                        name: "Ext Editor",
                        kind: "image",
                        capabilities: ["generate", "edit"],
                      },
                    ],
                  },
                },
                code: `
                  export async function generateImage(ctx, req) {
                    await ctx.http.fetch("https://ext.example.com/outpaint", {
                      method: "POST",
                      body: {
                        modelId: req.modelId,
                        task: req.task,
                        isEditMode: req.isEditMode,
                        hasImage: Array.isArray(req.inputImages) && req.inputImages[0]?.startsWith("data:image/png;base64,"),
                        promptLen: String(req.prompt || "").length,
                      },
                    });
                    return [ctx.config.resultUrl];
                  }
                `,
              },
            ],
          } as never;
        }
        if (method === "DesktopHost.ExtFetch") {
          received.push(
            JSON.parse(String((args[0] as { bodyText: string }).bodyText)),
          );
          return {
            status: 200,
            statusText: "200 OK",
            headers: {},
            bodyText: "{}",
            isBinary: false,
          } as never;
        }
        return null as never;
      },
    };

    try {
      await hydrateExtensions(bridge);
      const expansion = { top: 0, right: 200, bottom: 0, left: 0 };
      hoisted.queryOutpaintCanvasContext.mockResolvedValue({
        documentId: 101,
        documentName: "Canvas.psd",
        width: 800,
        height: 600,
        resolution: 72,
        isArtboard: false,
        activeArtboardId: null,
        activeArtboardRect: null,
        workingWidth: 800,
        workingHeight: 600,
      });
      hoisted.expandCanvasForOutpaint.mockResolvedValue({
        documentId: 101,
        isArtboard: false,
        expandedBounds: {
          left: 0,
          top: 0,
          right: 1000,
          bottom: 600,
          width: 1000,
          height: 600,
        },
        originalRectInExpanded: {
          left: 0,
          top: 0,
          right: 800,
          bottom: 600,
          width: 800,
          height: 600,
        },
        expansion,
        expanded: true,
      });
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
          targetSize?: { width: number; height: number } | null,
        ) => ({
          width: targetSize?.width ?? bounds.width,
          height: targetSize?.height ?? bounds.height,
          components: 3,
          data: new Uint8Array(
            (targetSize?.width ?? bounds.width) *
              (targetSize?.height ?? bounds.height) *
              3,
          ).fill(120),
          sourceBounds: { ...bounds },
          level: 0,
          strategy: "direct",
        }),
      );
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
          await finalize?.(888);
          return 888;
        },
      );

      const sdkBridge = createMockSdkBridge(async () => {
        throw new Error("SDK bridge must not be called for extension models");
      });

      const outpaintRes = await runOutpaintGeneration({
        modelId: "ext:ext-out:vendor/outpainter:v1",
        mode: "whole",
        expansion,
        sdkGenerationBridge: sdkBridge,
      });
      expect(outpaintRes.status).toBe("completed");
      expect(outpaintRes.placedLayerIds).toEqual([888]);
      expect(outpaintRes.resultUrls).toEqual([tinyPng]);

      const editRes = await runOutpaintGeneration({
        modelId: "ext:ext-out:vendor/editor:v1",
        mode: "whole",
        expansion,
        sdkGenerationBridge: sdkBridge,
      });
      expect(editRes.status).toBe("completed");

      expect(received).toEqual([
        {
          modelId: "vendor/outpainter:v1",
          task: "outpaint",
          isEditMode: true,
          hasImage: true,
          promptLen: expect.any(Number),
        },
        {
          modelId: "vendor/editor:v1",
          task: "image",
          isEditMode: true,
          hasImage: true,
          promptLen: expect.any(Number),
        },
      ]);
      expect(received[0].promptLen).toBeGreaterThan(0);
    } finally {
      clearLoadedExtensions();
    }
  });
});
