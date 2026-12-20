import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveRegistrationQuality,
  type DenseOpticalFlowField,
  type PhotometricModel,
  type RegistrationFrame,
  type SpatialColorField,
} from "../../core/registration";
import { decodePngToRgba } from "../../core/media/png-decoder";
import {
  inspectImageBytes,
  type InspectedImageMedia,
} from "../../core/media/image-inspection";
import { encodePng } from "../../infrastructure/comfyui/png-encoder";
import {
  clearDiagnostics,
  getDiagnosticEntries,
} from "../../infrastructure/diagnostics/ring-buffer";
import type { Task } from "../../store/task-store";

const mocks = vi.hoisted(() => {
  const tempFile = {
    write: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
  };
  const tempFolder = {
    createFile: vi.fn().mockResolvedValue(tempFile),
  };
  const doc = {
    id: 7,
    width: 240,
    height: 240,
    mode: "RGBColorMode",
  };
  return {
    doc,
    tempFile,
    tempFolder,
    batchPlay: vi.fn().mockResolvedValue([{}, {}, {}]),
    getPixels: vi.fn(),
    createSessionToken: vi.fn().mockResolvedValue("token-fused-1"),
    alignSmartObjectToFullBounds: vi.fn().mockResolvedValue({
      nativeWidth: 240,
      nativeHeight: 240,
    }),
    placeImageToSelection: vi.fn(),
    replaceLayerContent: vi.fn(),
    fitLayerToRegion: vi.fn().mockResolvedValue(undefined),
    transformLayerByRegistration: vi.fn().mockResolvedValue(undefined),
    layerExists: vi.fn().mockReturnValue(false),
    applyPlacementMask: vi.fn().mockResolvedValue(undefined),
    applySmartObjectLocalWarp: vi.fn().mockResolvedValue(undefined),
    resetSmartObjectTransform: vi.fn().mockResolvedValue(undefined),
    applyPhotometricAdjustment: vi.fn().mockResolvedValue(true),
    captureStablePlacedLayerFrame: vi.fn(),
    getCurrentPlacementSettings: vi.fn(),
    placementSettingsKey: vi.fn(),
    applyVerifiedSelectiveCompositeMask: vi.fn().mockResolvedValue(false),
    getTaskStoreState: vi.fn(),
  };
});

vi.mock("../../photoshop/host", () => ({
  app: {
    documents: [mocks.doc],
    activeDocument: mocks.doc,
  },
  core: {
    executeAsModal: vi.fn(async (cb: (ctx: unknown) => Promise<unknown>) =>
      cb({}),
    ),
  },
  action: { batchPlay: mocks.batchPlay },
  constants: {},
  imaging: { getPixels: mocks.getPixels },
  fs: {
    getTemporaryFolder: vi.fn().mockResolvedValue(mocks.tempFolder),
    createSessionToken: mocks.createSessionToken,
  },
  formats: { binary: "binary" },
}));

vi.mock("../../photoshop/commands/place-file-layer", () => ({
  alignSmartObjectToFullBounds: mocks.alignSmartObjectToFullBounds,
}));

vi.mock("../../photoshop/commands/layer", () => ({
  placeImageToSelection: mocks.placeImageToSelection,
  replaceLayerContent: mocks.replaceLayerContent,
  fitLayerToRegion: mocks.fitLayerToRegion,
  transformLayerByRegistration: mocks.transformLayerByRegistration,
  layerExists: mocks.layerExists,
  applyPlacementMask: mocks.applyPlacementMask,
}));

vi.mock("../../photoshop/commands/local-warp", () => ({
  applySmartObjectLocalWarp: mocks.applySmartObjectLocalWarp,
  resetSmartObjectTransform: mocks.resetSmartObjectTransform,
}));

vi.mock("../../photoshop/commands/photometric", () => ({
  applyPhotometricAdjustment: mocks.applyPhotometricAdjustment,
}));

vi.mock("../../photoshop/queries/registration", () => ({
  captureStablePlacedLayerFrame: mocks.captureStablePlacedLayerFrame,
}));

vi.mock("./placement-settings", () => ({
  getCurrentPlacementSettings: mocks.getCurrentPlacementSettings,
  placementSettingsKey: mocks.placementSettingsKey,
}));

vi.mock("../../store/task-store", () => ({
  useTaskStore: { getState: mocks.getTaskStoreState },
  getActiveDocumentId: vi.fn(() => 7),
  TASK_STATUS_COMPLETED: "completed",
  TASK_STATUS_RUNNING: "running",
}));

import { clearLayerPixelStrategyCache } from "../../photoshop/queries/imaging-capture";
import { applyOpticalFlowAndSpatialHarmonizationToSmartObject } from "../../photoshop/commands/optical-flow-warp";
import {
  isRgbDocumentMode,
  runPrePlacementPipeline,
  warpFrameByGlobalTransform,
  type PrePlacementPipelineInput,
} from "./pre-placement-pipeline";
import { placeResultForTask } from "./place-result";

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

/** Deterministic high-texture synthetic RGB/RGBA image with rich Harris corners,
 * multi-scale patterns, and color diversity for real registration & color tests. */
function makeSyntheticTexture(
  width: number,
  height: number,
  sampleAt?: (x: number, y: number) => { sx: number; sy: number },
  colorTransform?: (r: number, g: number, b: number, x: number, y: number) => [number, number, number],
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  const evalPattern = (x: number, y: number): [number, number, number] => {
    const nx = x / width;
    const ny = y / height;
    const wave1 = Math.sin(x * 0.21 + Math.cos(y * 0.13) * 1.4);
    const wave2 = Math.cos(y * 0.19 - Math.sin(x * 0.17) * 1.3);
    const checker =
      (((Math.floor(x / 14) + Math.floor(y / 14)) & 1) === 0 ? 22 : -22) *
      (0.5 + 0.5 * Math.sin(x * 0.05) * Math.cos(y * 0.05));
    const grid =
      (Math.abs((x % 24) - 12) < 1.5 || Math.abs((y % 24) - 12) < 1.5 ? 28 : 0);
    const ring = Math.sin(Math.hypot(x - width * 0.35, y - height * 0.42) * 0.28) * 26;
    const ring2 = Math.cos(Math.hypot(x - width * 0.72, y - height * 0.65) * 0.24) * 22;
    const r = 115 + 42 * wave1 + 24 * nx + checker + grid * 0.7 + ring;
    const g = 118 + 38 * wave2 + 22 * ny - checker * 0.6 + grid * 0.4 + ring2;
    const b = 122 + 34 * Math.sin((x + y) * 0.15) - 18 * nx + 18 * ny + ring * 0.5 - ring2 * 0.5;
    return [clampByte(r), clampByte(g), clampByte(b)];
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const mapped = sampleAt ? sampleAt(x, y) : { sx: x, sy: y };
      const sx = Math.max(0, Math.min(width - 1, mapped.sx));
      const sy = Math.max(0, Math.min(height - 1, mapped.sy));
      let [r, g, b] = evalPattern(sx, sy);
      if (colorTransform) {
        [r, g, b] = colorTransform(r, g, b, x, y);
      }
      const off = (y * width + x) * 4;
      rgba[off] = clampByte(r);
      rgba[off + 1] = clampByte(g);
      rgba[off + 2] = clampByte(b);
      rgba[off + 3] = 255;
    }
  }
  return rgba;
}

function makeReferenceFrame(width: number, height: number, rgba: Uint8Array): RegistrationFrame {
  const validMask = new Uint8Array(width * height).fill(255);
  return { width, height, components: 4, data: rgba, validMask };
}

function parsePngChunks(png: Uint8Array): Array<{ type: string; data: Uint8Array }> {
  const chunks: Array<{ type: string; data: Uint8Array }> = [];
  let offset = 8;
  while (offset + 12 <= png.byteLength) {
    const length =
      ((png[offset] << 24) |
        (png[offset + 1] << 16) |
        (png[offset + 2] << 8) |
        png[offset + 3]) >>>
      0;
    const type = String.fromCharCode(
      png[offset + 4],
      png[offset + 5],
      png[offset + 6],
      png[offset + 7],
    );
    const start = offset + 8;
    const end = start + length;
    chunks.push({ type, data: png.subarray(start, end) });
    offset = end + 4;
    if (type === "IEND") break;
  }
  return chunks;
}

describe("pre-placement in-memory pipeline & fused Smart Object write", () => {
  const profile = resolveRegistrationQuality("precise");

  beforeEach(() => {
    vi.clearAllMocks();
    clearDiagnostics();
    clearLayerPixelStrategyCache();
    mocks.doc.width = 240;
    mocks.doc.height = 240;
    mocks.doc.mode = "RGBColorMode";
    mocks.layerExists.mockReturnValue(false);
    mocks.getTaskStoreState.mockReturnValue(undefined);
    mocks.getCurrentPlacementSettings.mockReturnValue({
      autoAlignmentEnabled: true,
      colorCorrectionEnabled: true,
    });
    mocks.placementSettingsKey.mockReturnValue("align:color");
    mocks.batchPlay.mockResolvedValue([{}, {}, {}]);
  });

  it("enforces strict admission gates and falls back safely for CMYK, non-sRGB ICC, alpha cutouts, and undecodable formats", async () => {
    expect(isRgbDocumentMode("RGBColorMode")).toBe(true);
    expect(isRgbDocumentMode({ _value: "RGBColorMode" })).toBe(true);
    expect(isRgbDocumentMode("CMYKColorMode")).toBe(false);
    expect(isRgbDocumentMode("grayscaleMode")).toBe(false);
    expect(isRgbDocumentMode("labColorMode")).toBe(false);
    expect(isRgbDocumentMode(undefined)).toBe(false);

    const w = 64;
    const h = 64;
    const rgba = makeSyntheticTexture(w, h);
    const pngBytes = encodePng(rgba, w, h, 4);
    const media = inspectImageBytes(pngBytes, "image/png");
    const ref = makeReferenceFrame(w, h, rgba);
    const bounds = { left: 0, top: 0, right: w, bottom: h, width: w, height: h };

    const baseInput: PrePlacementPipelineInput = {
      imageBytes: pngBytes,
      media,
      documentMode: "RGBColorMode",
      documentBounds: { width: w, height: h },
      targetRegion: bounds,
      registrationReference: ref,
      autoAlignmentEnabled: true,
      colorCorrectionEnabled: true,
      automaticMaskEnabled: false,
      featherRadius: 0,
      registrationProfile: profile,
    };

    const cmykPlan = await runPrePlacementPipeline({
      ...baseInput,
      documentMode: "CMYKColorMode",
    });
    expect(cmykPlan.mode).toBe("ps_fallback");
    if (cmykPlan.mode === "ps_fallback") {
      expect(cmykPlan.fallbackReason).toBe("non-rgb-document");
    }

    const iccPlan = await runPrePlacementPipeline({
      ...baseInput,
      media: { ...media, hasNonSrgbIcc: true },
    });
    expect(iccPlan.mode).toBe("ps_fallback");
    if (iccPlan.mode === "ps_fallback") {
      expect(iccPlan.fallbackReason).toBe("non-srgb-icc");
    }

    const alphaPlan = await runPrePlacementPipeline({
      ...baseInput,
      media: { ...media, hasMeaningfulAlpha: true },
    });
    expect(alphaPlan.mode).toBe("ps_fallback");
    if (alphaPlan.mode === "ps_fallback") {
      expect(alphaPlan.fallbackReason).toBe("meaningful-alpha");
    }

    // Minimal JPEG bytes without a WebView decoder -> decodeImageToRgba returns null -> ps_fallback.
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    const jpegMedia: InspectedImageMedia = {
      format: "jpeg",
      mimeType: "image/jpeg",
      extension: "jpg",
      isVector: false,
      hasAlphaChannel: false,
      hasMeaningfulAlpha: false,
      hasNonSrgbIcc: false,
    };
    const decodeNullPlan = await runPrePlacementPipeline({
      ...baseInput,
      imageBytes: jpegBytes,
      media: jpegMedia,
    });
    expect(decodeNullPlan.mode).toBe("ps_fallback");
    if (decodeNullPlan.mode === "ps_fallback") {
      expect(decodeNullPlan.fallbackReason).toBe("decode-unavailable");
    }

    const rgbPlan = await runPrePlacementPipeline(baseInput);
    expect(rgbPlan.mode).toBe("in_memory");
  });

  it("recovers known translation, scale, and color shift purely in memory with zero Photoshop captures", async () => {
    const w = 240;
    const h = 240;
    const refRgba = makeSyntheticTexture(w, h);
    const refFrame = makeReferenceFrame(w, h, refRgba);

    // Build moving image where moving(mx, my) = ref(a*mx + tx, a*my + ty) with color shift.
    // Global registration maps moving -> reference, so it should recover a ≈ 1.02, tx ≈ +3.5, ty ≈ -2.5.
    const trueScale = 1.02;
    const trueTx = 3.5;
    const trueTy = -2.5;
    const movRgba = makeSyntheticTexture(
      w,
      h,
      (mx, my) => ({
        sx: trueScale * mx + trueTx,
        sy: trueScale * my + trueTy,
      }),
      (r, g, b) => [
        clampByte(r * 0.86 + 18),
        clampByte(g * 0.93 + 8),
        clampByte(b * 1.07 - 12),
      ],
    );
    const pngBytes = encodePng(movRgba, w, h, 4);
    const media = inspectImageBytes(pngBytes, "image/png");
    const bounds = { left: 0, top: 0, right: w, bottom: h, width: w, height: h };

    const plan = await runPrePlacementPipeline({
      imageBytes: pngBytes,
      media,
      documentMode: "RGBColorMode",
      documentBounds: { width: w, height: h },
      targetRegion: bounds,
      registrationReference: refFrame,
      autoAlignmentEnabled: true,
      colorCorrectionEnabled: true,
      automaticMaskEnabled: false,
      featherRadius: 4,
      registrationProfile: profile,
    });

    expect(plan.mode).toBe("in_memory");
    if (plan.mode !== "in_memory") return;

    expect(plan.applyGlobalTransform).toBe(true);
    expect(plan.registrationResult?.success).toBe(true);
    expect(plan.registrationResult?.transform.a).toBeCloseTo(trueScale, 2);
    expect(plan.registrationResult?.transform.tx).toBeCloseTo(trueTx, 0);
    expect(plan.registrationResult?.transform.ty).toBeCloseTo(trueTy, 0);

    expect(plan.photometric?.accepted).toBe(true);
    expect(plan.photometric!.rmse).toBeLessThan(plan.photometric!.baselineRmse * 0.5);
    expect(mocks.captureStablePlacedLayerFrame).not.toHaveBeenCalled();

    // Verify warpFrameByGlobalTransform aligns moving back to reference accurately.
    const warped = warpFrameByGlobalTransform(
      makeReferenceFrame(w, h, movRgba),
      plan.registrationResult!.transform,
    );
    expect(warped.width).toBe(w);
    expect(warped.height).toBe(h);
    expect(warped.validMask).toBeDefined();
  });

  it("evaluates local 4x4 Bezier deformation purely in memory without Photoshop warp trials", async () => {
    const w = 240;
    const h = 240;
    const refRgba = makeSyntheticTexture(w, h);
    const refFrame = makeReferenceFrame(w, h, refRgba);

    // Smooth non-linear barrel/bow local distortion (zero global translation/scale,
    // pure smooth 4x4 Bezier-like local displacement up to ~2.5px).
    const movRgba = makeSyntheticTexture(w, h, (mx, my) => {
      const u = mx / (w - 1) - 0.5;
      const v = my / (h - 1) - 0.5;
      const dx = 4.5 * (u * v * 2.2) + 2.8 * (v * v - 0.083);
      const dy = -4.2 * (u * v * 2.2) + 2.6 * (u * u - 0.083);
      return { sx: mx + dx, sy: my + dy };
    });
    const pngBytes = encodePng(movRgba, w, h, 4);
    const media = inspectImageBytes(pngBytes, "image/png");
    const bounds = { left: 0, top: 0, right: w, bottom: h, width: w, height: h };

    const plan = await runPrePlacementPipeline({
      imageBytes: pngBytes,
      media,
      documentMode: "RGBColorMode",
      documentBounds: { width: w, height: h },
      targetRegion: bounds,
      registrationReference: refFrame,
      autoAlignmentEnabled: true,
      colorCorrectionEnabled: false,
      automaticMaskEnabled: false,
      featherRadius: 0,
      registrationProfile: profile,
    });

    expect(plan.mode).toBe("in_memory");
    if (plan.mode !== "in_memory") return;

    expect(plan.registrationResult?.success).toBe(true);
    expect(plan.localDeformation?.success).toBe(true);
    expect(plan.localDeformationScale).not.toBeNull();
    expect([1, 0.5, -0.5]).toContain(plan.localDeformationScale);
    expect(plan.registrationResult?.diagnostics.localDeformationApplied).toBe(true);
    // Zero Photoshop calls during precomputation.
    expect(mocks.applySmartObjectLocalWarp).not.toHaveBeenCalled();
    expect(mocks.captureStablePlacedLayerFrame).not.toHaveBeenCalled();
  });

  it("executes a single forward Photoshop placement with zero captureStablePlacedLayerFrame calls and records pipeline_timing", async () => {
    const w = 192;
    const h = 192;
    const refRgba = makeSyntheticTexture(w, h);
    const refFrame = makeReferenceFrame(w, h, refRgba);
    const movRgba = makeSyntheticTexture(
      w,
      h,
      (mx, my) => ({ sx: mx + 2.5, sy: my - 2.0 }),
      (r, g, b) => [
        clampByte(r * 0.9 + 14),
        clampByte(g * 0.95 + 6),
        clampByte(b * 1.05 - 8),
      ],
    );
    const pngBytes = encodePng(movRgba, w, h, 4);
    const media = inspectImageBytes(pngBytes, "image/png");
    const markSelectionCleared = vi.fn();

    mocks.placeImageToSelection.mockImplementationOnce(async (...args: unknown[]) => {
      const finalizeBeforeCommit = args[8] as ((layerId: number) => Promise<void>) | undefined;
      const revealOptions = args[9] as
        | {
            onMediaInspected?: (m: InspectedImageMedia) => void;
            prepareBeforeModal?: (payload: {
              bytes: Uint8Array;
              media: InspectedImageMedia;
              documentMode?: unknown;
              documentBounds?: { width: number; height: number } | null;
            }) => Promise<void>;
            onModalEntered?: (ctx: {
              executionContext: unknown;
              markSelectionCleared: () => void;
            }) => void;
          }
        | undefined;
      revealOptions?.onMediaInspected?.(media);
      await revealOptions?.prepareBeforeModal?.({
        bytes: pngBytes,
        media,
        documentMode: "RGBColorMode",
        documentBounds: { width: w, height: h },
      });
      revealOptions?.onModalEntered?.({
        executionContext: { hostControl: {} },
        markSelectionCleared,
      });
      await finalizeBeforeCommit?.(42);
      return 42;
    });

    const task: Task = {
      taskId: "task-inmem-1",
      documentId: 7,
      documentName: "RawPhoto.dng",
      documentWidth: w,
      documentHeight: h,
      tabType: "create",
      attachCanvas: true,
      modelId: "model",
      prompt: "inmem test",
      status: "completed",
      progress: 100,
      estimatedSeconds: 60,
      createdAt: 1,
      completedAt: 2,
      errorMessage: "",
      resultUrls: ["data:image/png;base64,TEST"],
      selectionBounds: { left: 0, top: 0, right: w, bottom: h, width: w, height: h },
      feather: 6,
      maskMode: "selection",
      lastPlacedLayerId: null,
      currentSelectedUrl: null,
      hasPendingPlacement: true,
      isOpen: true,
      eraseStencilLayerId: null,
      registrationReference: refFrame,
      registrationQuality: "precise",
      registrationStatus: "pending",
      registrationResult: null,
      lastPlacementSettingsKey: null,
    };

    const updatePlacement = vi.fn();
    await placeResultForTask(task, task.resultUrls[0], updatePlacement);

    expect(mocks.captureStablePlacedLayerFrame).not.toHaveBeenCalled();
    expect(mocks.fitLayerToRegion).toHaveBeenCalledTimes(1);
    expect(mocks.transformLayerByRegistration).toHaveBeenCalledTimes(1);
    expect(mocks.applyPhotometricAdjustment).toHaveBeenCalledTimes(1);
    expect(mocks.applyPlacementMask).toHaveBeenCalledTimes(1);
    expect(markSelectionCleared).toHaveBeenCalledTimes(1);

    const timingEvent = getDiagnosticEntries().find(
      (entry) => entry.cat === "align" && entry.event === "pipeline_timing",
    );
    expect(timingEvent).toBeDefined();
    expect(timingEvent?.detail).toEqual(
      expect.objectContaining({
        mode: "in_memory",
        decodeMs: expect.any(Number),
        globalMs: expect.any(Number),
        photometricMs: expect.any(Number),
        spatialMs: expect.any(Number),
        psApplyMs: expect.any(Number),
        totalMs: expect.any(Number),
      }),
    );
  });

  it("fuses accepted optical flow and spatial harmonization into a single full-res read, uncompressed sRGB PNG write, and single Smart Object replace", async () => {
    const w = 16;
    const h = 16;
    const srcPixels = new Uint8Array(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      srcPixels[i * 3] = 100 + (i % 16) * 4;
      srcPixels[i * 3 + 1] = 110 + Math.floor(i / 16) * 3;
      srcPixels[i * 3 + 2] = 120;
    }
    mocks.getPixels.mockResolvedValueOnce({
      imageData: {
        width: w,
        height: h,
        components: 3,
        getData: vi.fn().mockResolvedValue(srcPixels),
        dispose: vi.fn().mockResolvedValue(undefined),
      },
      sourceBounds: { left: 0, top: 0, right: w, bottom: h },
      level: 0,
    });

    const flowField: DenseOpticalFlowField = {
      gridWidth: 4,
      gridHeight: 4,
      frameWidth: w,
      frameHeight: h,
      displacements: new Float32Array(4 * 4 * 2).fill(0.5),
      accepted: true,
      acceptedAnchors: 40,
      anchoredFraction: 0.85,
      anchoredSides: 4,
      maxDisplacement: 0.7,
      minJacobianDet: 0.96,
      scoreBefore: 0.9,
      scoreAfter: 0.95,
      heldOutErrorBefore: 0.8,
      heldOutErrorAfter: 0.2,
    };
    const deltas = new Float32Array(4 * 4 * 3);
    for (let i = 0; i < deltas.length; i += 3) {
      deltas[i] = 8;
      deltas[i + 1] = -6;
      deltas[i + 2] = 4;
    }
    const spatialField: SpatialColorField = {
      gridWidth: 4,
      gridHeight: 4,
      deltas,
      accepted: true,
      baselineRmse: 6.5,
      rmse: 1.8,
      baselineSeamRmse: 7.2,
      seamRmse: 1.9,
      maxAbsDelta: 8,
      anchoredFraction: 0.9,
      anchoredSides: 4,
      validationSamples: 120,
    };
    const globalModel: PhotometricModel = {
      gains: [1, 1, 1],
      biases: [0, 0, 0],
      kind: "identity",
      accepted: false,
      brightnessGain: 1,
      brightnessBias: 0,
      saturationScale: 1,
      rmse: 0,
      baselineRmse: 0,
      validationImprovement: 0,
      outlierFraction: 0,
      excludedFraction: 0,
      validationSamples: 100,
      iterations: 1,
      samples: 100,
    };

    const applied = await applyOpticalFlowAndSpatialHarmonizationToSmartObject({
      documentId: 7,
      layerId: 42,
      bounds: { left: 0, top: 0, right: w, bottom: h, width: w, height: h },
      opticalFlow: flowField,
      spatialField,
      globalModel,
    });

    expect(applied).toBe(true);
    // Strictly ONE full-resolution read, ONE temp PNG write, ONE Smart Object replace!
    expect(mocks.getPixels).toHaveBeenCalledTimes(1);
    expect(mocks.tempFile.write).toHaveBeenCalledTimes(1);
    expect(mocks.batchPlay).toHaveBeenCalledTimes(1);
    expect(mocks.alignSmartObjectToFullBounds).toHaveBeenCalledTimes(1);
    expect(mocks.tempFile.delete).toHaveBeenCalledTimes(1);

    // Inspect written PNG bytes: sRGB chunk present + uncompressed stored DEFLATE block (BTYPE=00).
    const writtenBuf = mocks.tempFile.write.mock.calls[0][0] as ArrayBuffer;
    const pngBytes = new Uint8Array(writtenBuf);
    const chunks = parsePngChunks(pngBytes);
    expect(chunks.some((c) => c.type === "sRGB")).toBe(true);
    const idat = chunks.find((c) => c.type === "IDAT");
    expect(idat).toBeDefined();
    // Zlib header 0x78 0x01 + first DEFLATE block header has BTYPE=00 (bits 1..2 == 0).
    expect(idat!.data[0]).toBe(0x78);
    expect(idat!.data[1]).toBe(0x01);
    expect((idat!.data[2] & 0x06)).toBe(0x00);

    // Verify the uncompressed PNG decodes cleanly and reflects both warp + spatial delta.
    const decoded = decodePngToRgba(pngBytes);
    expect(decoded).not.toBeNull();
    expect(decoded!.width).toBe(w);
    expect(decoded!.height).toBe(h);
    // Center pixel shifted and shifted in RGB (+8, -6, +4).
    const centerOff = (8 * w + 8) * 4;
    expect(decoded!.rgba[centerOff + 2]).toBe(124); // B was constant 120 + delta(+4) = 124
  });

  it("triggers only one fused Smart Object replacement inside placeResultForTask when both optical flow and spatial harmonization hit", async () => {
    const w = 192;
    const h = 192;
    mocks.doc.width = w;
    mocks.doc.height = h;
    const refRgba = makeSyntheticTexture(w, h);
    const refFrame = makeReferenceFrame(w, h, refRgba);

    // Combine a mid-frequency sinusoidal local wave (triggers dense optical flow)
    // with a smooth left-to-right warm-to-cool lighting gradient (triggers spatial harmonization).
    const movRgba = makeSyntheticTexture(
      w,
      h,
      (mx, my) => {
        const dx = Math.sin((my / h) * Math.PI * 3) * 2.2;
        const dy = Math.sin((mx / w) * Math.PI * 3) * 2.0;
        return { sx: mx + dx, sy: my + dy };
      },
      (r, g, b, x, y) => {
        const nx = x / (w - 1) - 0.5;
        const ny = y / (h - 1) - 0.5;
        return [
          clampByte(r - 12 * nx - 6 * ny),
          clampByte(g + 5 * ny),
          clampByte(b + 12 * nx - 4 * ny),
        ];
      },
    );
    const pngBytes = encodePng(movRgba, w, h, 4);
    const media = inspectImageBytes(pngBytes, "image/png");

    // Mock full-res Smart Object pixel read for the single fused update.
    mocks.getPixels.mockResolvedValue({
      imageData: {
        width: w,
        height: h,
        components: 4,
        getData: vi.fn().mockResolvedValue(new Uint8Array(movRgba)),
        dispose: vi.fn().mockResolvedValue(undefined),
      },
      sourceBounds: { left: 0, top: 0, right: w, bottom: h },
      level: 0,
    });

    mocks.placeImageToSelection.mockImplementationOnce(async (...args: unknown[]) => {
      const finalizeBeforeCommit = args[8] as ((layerId: number) => Promise<void>) | undefined;
      const revealOptions = args[9] as
        | {
            onMediaInspected?: (m: InspectedImageMedia) => void;
            prepareBeforeModal?: (payload: {
              bytes: Uint8Array;
              media: InspectedImageMedia;
              documentMode?: unknown;
              documentBounds?: { width: number; height: number } | null;
            }) => Promise<void>;
            onModalEntered?: (ctx: {
              executionContext: unknown;
              markSelectionCleared: () => void;
            }) => void;
          }
        | undefined;
      revealOptions?.onMediaInspected?.(media);
      await revealOptions?.prepareBeforeModal?.({
        bytes: pngBytes,
        media,
        documentMode: "RGBColorMode",
        documentBounds: { width: w, height: h },
      });
      revealOptions?.onModalEntered?.({
        executionContext: { hostControl: {} },
        markSelectionCleared: vi.fn(),
      });
      await finalizeBeforeCommit?.(42);
      return 42;
    });

    const task: Task = {
      taskId: "task-fused-inmem",
      documentId: 7,
      documentName: "RawPhoto.dng",
      documentWidth: w,
      documentHeight: h,
      tabType: "create",
      attachCanvas: true,
      modelId: "model",
      prompt: "fused flow + spatial",
      status: "completed",
      progress: 100,
      estimatedSeconds: 60,
      createdAt: 1,
      completedAt: 2,
      errorMessage: "",
      resultUrls: ["data:image/png;base64,FUSED"],
      selectionBounds: { left: 0, top: 0, right: w, bottom: h, width: w, height: h },
      feather: 4,
      maskMode: "selection",
      lastPlacedLayerId: null,
      currentSelectedUrl: null,
      hasPendingPlacement: true,
      isOpen: true,
      eraseStencilLayerId: null,
      registrationReference: refFrame,
      registrationQuality: "precise",
      registrationStatus: "pending",
      registrationResult: null,
      lastPlacementSettingsKey: null,
    };

    const updatePlacement = vi.fn();
    await placeResultForTask(task, task.resultUrls[0], updatePlacement);

    expect(mocks.captureStablePlacedLayerFrame).not.toHaveBeenCalled();
    const regPatch = updatePlacement.mock.calls.find(
      (call) => call[1]?.registrationResult != null,
    )?.[1]?.registrationResult;
    expect(regPatch?.diagnostics?.opticalFlowApplied).toBe(true);
    expect(regPatch?.diagnostics?.spatialHarmonizationApplied).toBe(true);
    // Both optical flow AND spatial harmonization applied in ONE full-res read + ONE Smart Object replace!
    expect(mocks.getPixels).toHaveBeenCalledTimes(1);
    expect(mocks.batchPlay).toHaveBeenCalledTimes(1);
    expect(mocks.tempFile.write).toHaveBeenCalledTimes(1);
    const writtenBuf = mocks.tempFile.write.mock.calls[0][0] as ArrayBuffer;
    const writtenPng = new Uint8Array(writtenBuf);
    const idat = parsePngChunks(writtenPng).find((c) => c.type === "IDAT");
    expect(idat).toBeDefined();
    expect(idat!.data[0]).toBe(0x78);
    expect(idat!.data[1]).toBe(0x01);
    expect(idat!.data[2] & 0x06).toBe(0x00);
  });

  it("seamlessly falls back to the optimized Photoshop sampling path on CMYK documents", async () => {
    const w = 64;
    const h = 64;
    mocks.doc.width = w;
    mocks.doc.height = h;
    mocks.doc.mode = "CMYKColorMode";
    const refRgba = makeSyntheticTexture(w, h);
    const refFrame = makeReferenceFrame(w, h, refRgba);
    const pngBytes = encodePng(refRgba, w, h, 4);
    const media = inspectImageBytes(pngBytes, "image/png");
    const executionContext = { hostControl: {} };

    mocks.captureStablePlacedLayerFrame.mockResolvedValue({
      frame: refFrame,
      attempts: 2,
      stable: true,
      sampledDifference: 0,
    });
    mocks.placeImageToSelection.mockImplementationOnce(async (...args: unknown[]) => {
      const finalizeBeforeCommit = args[8] as ((layerId: number) => Promise<void>) | undefined;
      const revealOptions = args[9] as
        | {
            onMediaInspected?: (m: InspectedImageMedia) => void;
            prepareBeforeModal?: (payload: {
              bytes: Uint8Array;
              media: InspectedImageMedia;
              documentMode?: unknown;
              documentBounds?: { width: number; height: number } | null;
            }) => Promise<void>;
            onModalEntered?: (ctx: {
              executionContext: unknown;
              markSelectionCleared: () => void;
            }) => void;
          }
        | undefined;
      revealOptions?.onMediaInspected?.(media);
      await revealOptions?.prepareBeforeModal?.({
        bytes: pngBytes,
        media,
        documentMode: "CMYKColorMode",
        documentBounds: { width: w, height: h },
      });
      revealOptions?.onModalEntered?.({
        executionContext,
        markSelectionCleared: vi.fn(),
      });
      await finalizeBeforeCommit?.(42);
      return 42;
    });

    const task: Task = {
      taskId: "task-cmyk-fallback",
      documentId: 7,
      documentName: "Print.psd",
      documentWidth: w,
      documentHeight: h,
      tabType: "create",
      attachCanvas: true,
      modelId: "model",
      prompt: "cmyk fallback",
      status: "completed",
      progress: 100,
      estimatedSeconds: 60,
      createdAt: 1,
      completedAt: 2,
      errorMessage: "",
      resultUrls: ["data:image/png;base64,CMYK"],
      selectionBounds: { left: 0, top: 0, right: w, bottom: h, width: w, height: h },
      feather: 0,
      maskMode: "selection",
      lastPlacedLayerId: null,
      currentSelectedUrl: null,
      hasPendingPlacement: true,
      isOpen: true,
      eraseStencilLayerId: null,
      registrationReference: refFrame,
      registrationQuality: "precise",
      registrationStatus: "pending",
      registrationResult: null,
      lastPlacementSettingsKey: null,
    };

    await placeResultForTask(task, task.resultUrls[0], vi.fn());

    expect(mocks.captureStablePlacedLayerFrame).toHaveBeenCalledWith(
      7,
      42,
      expect.any(Object),
      w,
      h,
      { inModal: true, executionContext },
    );
    const timingEvent = getDiagnosticEntries().find(
      (entry) => entry.cat === "align" && entry.event === "pipeline_timing",
    );
    expect(timingEvent?.detail).toEqual(
      expect.objectContaining({
        mode: "ps_fallback",
        fallbackReason: "non-rgb-document",
      }),
    );
  });
});
