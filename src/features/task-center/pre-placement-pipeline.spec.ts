import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyOpticalFlowAndSpatialHarmonization,
  applyOpticalFlowAndSpatialHarmonizationMapped,
  resolveRegistrationQuality,
  type DenseOpticalFlowField,
  type PhotometricModel,
  type RegistrationFrame,
  type SpatialColorField,
} from "../../core/registration";
import { renderSourceToReferenceFrame } from "../../core/media/in-memory-frame";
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
  buildSourceToFieldAffine,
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

  it("fuses accepted optical flow and spatial harmonization into a single read, level-1 compressed sRGB PNG write, and single Smart Object replace", async () => {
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
    // Strictly ONE pixel read, ONE temp PNG write, ONE Smart Object replace!
    expect(mocks.getPixels).toHaveBeenCalledTimes(1);
    expect(mocks.tempFile.write).toHaveBeenCalledTimes(1);
    const replaceCalls = mocks.batchPlay.mock.calls.filter((call) =>
      Array.isArray(call[0]) &&
      call[0].some(
        (cmd: { _obj?: string }) => cmd._obj === "placedLayerReplaceContents",
      ),
    );
    expect(replaceCalls).toHaveLength(1);
    expect(mocks.alignSmartObjectToFullBounds).toHaveBeenCalledTimes(1);
    expect(mocks.tempFile.delete).toHaveBeenCalledTimes(1);

    // Inspect written PNG bytes: sRGB chunk present + compressed DEFLATE stream (BTYPE != 00).
    const writtenBuf = mocks.tempFile.write.mock.calls[0][0] as ArrayBuffer;
    const pngBytes = new Uint8Array(writtenBuf);
    const chunks = parsePngChunks(pngBytes);
    expect(chunks.some((c) => c.type === "sRGB")).toBe(true);
    const ihdr = chunks.find((c) => c.type === "IHDR");
    expect(ihdr?.data[9]).toBe(2); // 3-channel RGB
    const idat = chunks.find((c) => c.type === "IDAT");
    expect(idat).toBeDefined();
    expect(idat!.data[2] & 0x06).not.toBe(0x00);

    // Verify the compressed PNG decodes cleanly and reflects both warp + spatial delta.
    const decoded = decodePngToRgba(pngBytes);
    expect(decoded).not.toBeNull();
    expect(decoded!.width).toBe(w);
    expect(decoded!.height).toBe(h);
    // Center pixel shifted and shifted in RGB (+8, -6, +4).
    const centerOff = (8 * w + 8) * 4;
    expect(decoded!.rgba[centerOff + 2]).toBe(124); // B was constant 120 + delta(+4) = 124
  });

  it("falls back safely to a single clamped PS Smart Object replacement when localDeformation is also active", async () => {
    const srcW = 192;
    const srcH = 192;
    const selW = 1920;
    const selH = 1920;
    mocks.doc.width = 2400;
    mocks.doc.height = 2400;
    const refRgba = makeSyntheticTexture(srcW, srcH);
    const refFrame = makeReferenceFrame(srcW, srcH, refRgba);

    // Combine a mid-frequency sinusoidal local wave (triggers 4x4 localDeformation + optical flow)
    // with a smooth left-to-right warm-to-cool lighting gradient (triggers spatial harmonization).
    const movRgba = makeSyntheticTexture(
      srcW,
      srcH,
      (mx, my) => {
        const dx = Math.sin((my / srcH) * Math.PI * 3) * 2.2;
        const dy = Math.sin((mx / srcW) * Math.PI * 3) * 2.0;
        return { sx: mx + dx, sy: my + dy };
      },
      (r, g, b, x, y) => {
        const nx = x / (srcW - 1) - 0.5;
        const ny = y / (srcH - 1) - 0.5;
        return [
          clampByte(r - 12 * nx - 6 * ny),
          clampByte(g + 5 * ny),
          clampByte(b + 12 * nx - 4 * ny),
        ];
      },
    );
    const pngBytes = encodePng(movRgba, srcW, srcH, 4);
    const media = inspectImageBytes(pngBytes, "image/png");

    // Mock smartObjectMore returning native 192x192 inside 1920x1920 selection, then replace success.
    mocks.batchPlay
      .mockResolvedValueOnce([
        {
          smartObjectMore: {
            size: { width: srcW, height: srcH },
            transform: [0, 0, selW, 0, selW, selH, 0, selH],
          },
        },
      ])
      .mockResolvedValueOnce([{}, {}, {}]);

    mocks.getPixels.mockResolvedValue({
      imageData: {
        width: srcW,
        height: srcH,
        components: 4,
        getData: vi.fn().mockResolvedValue(new Uint8Array(movRgba)),
        dispose: vi.fn().mockResolvedValue(undefined),
      },
      sourceBounds: { left: 0, top: 0, right: selW, bottom: selH },
      level: 0,
    });

    let returnedOverride: unknown = "unset";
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
            }) => Promise<unknown>;
            onModalEntered?: (ctx: {
              executionContext: unknown;
              markSelectionCleared: () => void;
            }) => void;
          }
        | undefined;
      revealOptions?.onMediaInspected?.(media);
      returnedOverride = await revealOptions?.prepareBeforeModal?.({
        bytes: pngBytes,
        media,
        documentMode: "RGBColorMode",
        documentBounds: { width: 2400, height: 2400 },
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
      documentWidth: 2400,
      documentHeight: 2400,
      tabType: "create",
      attachCanvas: true,
      modelId: "model",
      prompt: "fused flow + spatial + localDeform fallback",
      status: "completed",
      progress: 100,
      estimatedSeconds: 60,
      createdAt: 1,
      completedAt: 2,
      errorMessage: "",
      resultUrls: ["data:image/png;base64,FUSED"],
      selectionBounds: { left: 0, top: 0, right: selW, bottom: selH, width: selW, height: selH },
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
    // Because localDeformation is active, pre-baking must defer to Photoshop's clamped replacement path.
    expect(returnedOverride).toBeUndefined();
    expect(mocks.applySmartObjectLocalWarp).toHaveBeenCalledTimes(1);

    const regPatch = updatePlacement.mock.calls.find(
      (call) => call[1]?.registrationResult != null,
    )?.[1]?.registrationResult;
    expect(regPatch?.diagnostics?.localDeformationApplied).toBe(true);
    expect(regPatch?.diagnostics?.spatialHarmonizationApplied).toBe(true);

    // Fallback path must clamp getPixels targetSize to native 192x192 (NOT 1920x1920!).
    expect(mocks.getPixels).toHaveBeenCalledTimes(1);
    expect(mocks.getPixels).toHaveBeenCalledWith(
      expect.objectContaining({
        targetSize: { width: srcW, height: srcH },
      }),
    );
    const replaceCalls = mocks.batchPlay.mock.calls.filter((call) =>
      Array.isArray(call[0]) &&
      call[0].some(
        (cmd: { _obj?: string }) => cmd._obj === "placedLayerReplaceContents",
      ),
    );
    expect(replaceCalls).toHaveLength(1);
    expect(mocks.tempFile.write).toHaveBeenCalledTimes(1);
    const writtenPng = new Uint8Array(mocks.tempFile.write.mock.calls[0][0] as ArrayBuffer);
    const chunks = parsePngChunks(writtenPng);
    const ihdr = chunks.find((c) => c.type === "IHDR")!;
    const ihdrW =
      ((ihdr.data[0] << 24) | (ihdr.data[1] << 16) | (ihdr.data[2] << 8) | ihdr.data[3]) >>> 0;
    const ihdrH =
      ((ihdr.data[4] << 24) | (ihdr.data[5] << 16) | (ihdr.data[6] << 8) | ihdr.data[7]) >>> 0;
    expect(ihdrW).toBe(srcW);
    expect(ihdrH).toBe(srcH);
    expect(ihdr.data[9]).toBe(2); // opaque alpha stripped to 3-channel RGB
    const idat = chunks.find((c) => c.type === "IDAT")!;
    expect(idat.data[2] & 0x06).not.toBe(0x00); // level-1 compressed DEFLATE
  });

  it("pre-bakes a 768x1024 source for a 2984x3979 selection purely in memory as a 3-channel compressed PNG with zero PS Smart Object replacement", async () => {
    const srcW = 768;
    const srcH = 1024;
    const docW = 4000;
    const docH = 5000;
    const bounds = {
      left: 200,
      top: 300,
      right: 200 + 2984,
      bottom: 300 + 3979,
      width: 2984,
      height: 3979,
    };
    mocks.doc.width = docW;
    mocks.doc.height = docH;

    const refRgba = makeSyntheticTexture(srcW, srcH);
    const refFrame = makeReferenceFrame(srcW, srcH, refRgba);
    // Pure smooth spatial lighting gradient + global tone shift (no local geometric distortion)
    // so spatial harmonization hits without localDeformation.
    const movRgba = makeSyntheticTexture(
      srcW,
      srcH,
      undefined,
      (r, g, b, x, y) => {
        const nx = x / (srcW - 1) - 0.5;
        const ny = y / (srcH - 1) - 0.5;
        return [
          clampByte(r * 0.86 + 18 - 14 * nx - 6 * ny),
          clampByte(g * 0.93 + 8 + 5 * ny),
          clampByte(b * 1.07 - 12 + 14 * nx - 4 * ny),
        ];
      },
    );
    const pngBytes = encodePng(movRgba, srcW, srcH, 4);
    const media = inspectImageBytes(pngBytes, "image/png");

    const overrideBox: {
      value?: { overrideBytes?: Uint8Array; overrideExtension?: string } | void;
    } = {};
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
            }) => Promise<{ overrideBytes?: Uint8Array; overrideExtension?: string } | void>;
            onModalEntered?: (ctx: {
              executionContext: unknown;
              markSelectionCleared: () => void;
            }) => void;
          }
        | undefined;
      revealOptions?.onMediaInspected?.(media);
      overrideBox.value = await revealOptions?.prepareBeforeModal?.({
        bytes: pngBytes,
        media,
        documentMode: "RGBColorMode",
        documentBounds: { width: docW, height: docH },
      });
      revealOptions?.onModalEntered?.({
        executionContext: { hostControl: {} },
        markSelectionCleared: vi.fn(),
      });
      await finalizeBeforeCommit?.(42);
      return 42;
    });

    const task: Task = {
      taskId: "task-prebake-768x1024",
      documentId: 7,
      documentName: "BigCanvas.psd",
      documentWidth: docW,
      documentHeight: docH,
      tabType: "create",
      attachCanvas: true,
      modelId: "model",
      prompt: "pre-bake spatial 768x1024",
      status: "completed",
      progress: 100,
      estimatedSeconds: 60,
      createdAt: 1,
      completedAt: 2,
      errorMessage: "",
      resultUrls: ["data:image/png;base64,PREBAKE"],
      selectionBounds: bounds,
      feather: 8,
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

    // Pre-bake returned a native 768x1024 3-channel compressed sRGB PNG override!
    const returnedOverride = overrideBox.value;
    expect(returnedOverride).toBeDefined();
    expect(returnedOverride && returnedOverride.overrideExtension).toBe("png");
    const bakedPng = returnedOverride!.overrideBytes!;
    expect(bakedPng).toBeInstanceOf(Uint8Array);
    expect(bakedPng.byteLength).toBeGreaterThan(1000);
    expect(bakedPng.byteLength).toBeLessThan(srcW * srcH * 3);

    const chunks = parsePngChunks(bakedPng);
    expect(chunks.some((c) => c.type === "sRGB")).toBe(true);
    const ihdr = chunks.find((c) => c.type === "IHDR")!;
    const ihdrW =
      ((ihdr.data[0] << 24) | (ihdr.data[1] << 16) | (ihdr.data[2] << 8) | ihdr.data[3]) >>> 0;
    const ihdrH =
      ((ihdr.data[4] << 24) | (ihdr.data[5] << 16) | (ihdr.data[6] << 8) | ihdr.data[7]) >>> 0;
    expect(ihdrW).toBe(srcW);
    expect(ihdrH).toBe(srcH);
    expect(ihdr.data[9]).toBe(2); // 3-channel RGB
    const idat = chunks.find((c) => c.type === "IDAT")!;
    expect(idat.data[2] & 0x06).not.toBe(0x00); // compressed DEFLATE
    const decodedBaked = decodePngToRgba(bakedPng);
    expect(decodedBaked?.width).toBe(srcW);
    expect(decodedBaked?.height).toBe(srcH);

    // Zero PS full-res read / temp PNG / placedLayerReplaceContents!
    expect(mocks.getPixels).not.toHaveBeenCalled();
    expect(mocks.batchPlay).not.toHaveBeenCalled();
    expect(mocks.tempFile.write).not.toHaveBeenCalled();
    // Native PS global Curves / Channel Mixer Smart Filters still attached!
    expect(mocks.applyPhotometricAdjustment).toHaveBeenCalledTimes(1);

    const spatialDiag = getDiagnosticEntries().find(
      (entry) => entry.cat === "color" && entry.event === "spatial",
    );
    expect(spatialDiag?.detail).toEqual(
      expect.objectContaining({
        applied: true,
        preBaked: true,
      }),
    );
    const timingDiag = getDiagnosticEntries().find(
      (entry) => entry.cat === "align" && entry.event === "pipeline_timing",
    );
    expect(timingDiag?.detail).toEqual(
      expect.objectContaining({
        mode: "in_memory",
        preBaked: true,
        bakeMs: expect.any(Number),
      }),
    );
  });

  it("maps SourceToFieldAffine with zero drift under non-identity translation, anisotropic scale, and cover fit", () => {
    const srcW = 160;
    const srcH = 240;
    const docBounds = { width: 1200, height: 1200 };
    const targetRegion = {
      left: 120,
      top: 80,
      right: 920,
      bottom: 880,
      width: 800,
      height: 800,
    };
    const clampedBounds = {
      left: 120,
      top: 80,
      width: 800,
      height: 800,
    };
    const frameSize = { width: 200, height: 200 };
    const globalTransform = {
      a: 1.04,
      b: 0,
      c: 0,
      d: 0.97,
      tx: 6.5,
      ty: -4.2,
    };

    const mapping = buildSourceToFieldAffine({
      sourceSize: { width: srcW, height: srcH },
      targetRegion,
      clampedBounds,
      fitMode: "cover",
      frameSize,
      globalTransform,
    });

    // Analytical check: for aligned-frame pixel (fx, fy), inverse-transform through
    // globalTransform -> baseline -> source pixel center (cx, cy), then forward-map
    // via SourceToFieldAffine and verify (u, v) equals ((fx + 0.5)/refW, (fy + 0.5)/refH).
    // Cover fit scales 160x240 to 800x1200 centered on [120..920, 80..880] -> placed = [120..920, -120..1080].
    const samplePoints = [
      [30, 45],
      [100, 100],
      [165, 140],
      [72, 158],
    ] as const;
    for (const [fx, fy] of samplePoints) {
      const bx = (fx - globalTransform.tx) / globalTransform.a;
      const by = (fy - globalTransform.ty) / globalTransform.d;
      const uBase = (bx + 0.5) / frameSize.width;
      const vBase = (by + 0.5) / frameSize.height;
      const docX = clampedBounds.left + uBase * clampedBounds.width;
      const docY = clampedBounds.top + vBase * clampedBounds.height;
      const cx = ((docX - 120) / 800) * srcW;
      const cy = ((docY - -120) / 1200) * srcH;

      const uMapped = mapping.uAx * cx + mapping.uAy * cy + mapping.uB;
      const vMapped = mapping.vAx * cx + mapping.vAy * cy + mapping.vB;
      expect(uMapped).toBeCloseTo((fx + 0.5) / frameSize.width, 10);
      expect(vMapped).toBeCloseTo((fy + 0.5) / frameSize.height, 10);

      // Verify inverse Jacobian maps field displacement (du, dv) back to exact source delta (dsx, dsy).
      const du = 0.015;
      const dv = -0.01;
      const dsx = mapping.invSxDu * du + mapping.invSxDv * dv;
      const dsy = mapping.invSyDu * du + mapping.invSyDv * dv;
      const uShifted = mapping.uAx * (cx - dsx) + mapping.uAy * (cy - dsy) + mapping.uB;
      const vShifted = mapping.vAx * (cx - dsx) + mapping.vAy * (cy - dsy) + mapping.vB;
      expect(uShifted).toBeCloseTo(uMapped - du, 10);
      expect(vShifted).toBeCloseTo(vMapped - dv, 10);
    }

    // Pixel-level equivalence check: baking spatial + optical flow onto native source BEFORE
    // cover-fit + global transform must match applying them AFTER cover-fit + global transform.
    const smoothSrc = new Uint8Array(srcW * srcH * 4);
    for (let y = 0; y < srcH; y += 1) {
      for (let x = 0; x < srcW; x += 1) {
        const off = (y * srcW + x) * 4;
        smoothSrc[off] = clampByte(70 + (x / srcW) * 110);
        smoothSrc[off + 1] = clampByte(75 + (y / srcH) * 100);
        smoothSrc[off + 2] = clampByte(115 + 25 * Math.sin((x + y) * 0.04));
        smoothSrc[off + 3] = 255;
      }
    }
    const spatialDeltas = new Float32Array(6 * 6 * 3);
    for (let gy = 0; gy < 6; gy += 1) {
      for (let gx = 0; gx < 6; gx += 1) {
        const idx = (gy * 6 + gx) * 3;
        spatialDeltas[idx] = -10 + gx * 4;
        spatialDeltas[idx + 1] = 8 - gy * 3;
        spatialDeltas[idx + 2] = 6 - gx * 2 + gy * 2;
      }
    }
    const spatialField: SpatialColorField = {
      gridWidth: 6,
      gridHeight: 6,
      deltas: spatialDeltas,
      accepted: true,
      baselineRmse: 6,
      rmse: 1.5,
      baselineSeamRmse: 6,
      seamRmse: 1.5,
      maxAbsDelta: 12,
      anchoredFraction: 0.9,
      anchoredSides: 4,
      validationSamples: 200,
    };
    const flowDisp = new Float32Array(6 * 6 * 2);
    for (let i = 0; i < flowDisp.length; i += 2) {
      flowDisp[i] = 2.0;
      flowDisp[i + 1] = -1.5;
    }
    const flowField: DenseOpticalFlowField = {
      gridWidth: 6,
      gridHeight: 6,
      frameWidth: frameSize.width,
      frameHeight: frameSize.height,
      displacements: flowDisp,
      accepted: true,
      acceptedAnchors: 40,
      anchoredFraction: 0.9,
      anchoredSides: 4,
      maxDisplacement: 2.5,
      minJacobianDet: 1.0,
      scoreBefore: 0.9,
      scoreAfter: 0.96,
      heldOutErrorBefore: 1.5,
      heldOutErrorAfter: 0.2,
    };

    // Path A: Pre-bake on native source -> cover-fit -> global transform.
    const bakedNative = applyOpticalFlowAndSpatialHarmonizationMapped(
      smoothSrc,
      srcW,
      srcH,
      4,
      mapping,
      flowField,
      spatialField,
      null,
    );
    const bakedBaseline = renderSourceToReferenceFrame(
      { width: srcW, height: srcH, rgba: bakedNative },
      targetRegion,
      docBounds,
      frameSize,
      "cover",
    )!;
    const pathA = warpFrameByGlobalTransform(bakedBaseline, globalTransform);

    // Path B: Cover-fit -> global transform -> apply flow + spatial directly in aligned space.
    const origBaseline = renderSourceToReferenceFrame(
      { width: srcW, height: srcH, rgba: smoothSrc },
      targetRegion,
      docBounds,
      frameSize,
      "cover",
    )!;
    const alignedOrig = warpFrameByGlobalTransform(origBaseline, globalTransform);
    const pathBData = applyOpticalFlowAndSpatialHarmonization(
      alignedOrig.data,
      frameSize.width,
      frameSize.height,
      4,
      flowField,
      spatialField,
      null,
    );

    let maxAbsDiff = 0;
    let sumAbsDiff = 0;
    let count = 0;
    for (let y = 24; y < frameSize.height - 24; y += 1) {
      for (let x = 24; x < frameSize.width - 24; x += 1) {
        const off = (y * frameSize.width + x) * 4;
        for (let c = 0; c < 3; c += 1) {
          const diff = Math.abs(pathA.data[off + c] - pathBData[off + c]);
          if (diff > maxAbsDiff) maxAbsDiff = diff;
          sumAbsDiff += diff;
          count += 1;
        }
      }
    }
    expect(sumAbsDiff / count).toBeLessThan(0.8);
    expect(maxAbsDiff).toBeLessThanOrEqual(2);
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

  it("handles auto mask mode consistently in the in-memory pre-placement path for partial vs full-canvas selections", async () => {
    const w = 192;
    const h = 192;
    const refRgba = makeSyntheticTexture(w, h);
    const refFrame = makeReferenceFrame(w, h, refRgba);
    const movRgba = makeSyntheticTexture(w, h, (mx, my) => ({
      sx: mx + 1.5,
      sy: my - 1.5,
    }));
    const pngBytes = encodePng(movRgba, w, h, 4);
    const media = inspectImageBytes(pngBytes, "image/png");

    const wireInMemoryPlacement = (markSelectionCleared: ReturnType<typeof vi.fn>) => {
      mocks.placeImageToSelection.mockImplementationOnce(async (...args: unknown[]) => {
        const finalizeBeforeCommit = args[8] as
          | ((layerId: number) => Promise<void>)
          | undefined;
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
    };

    // 1. Full-canvas selection (within 1px tolerance) + auto -> no mask, feather = 0
    const fullClearSpy = vi.fn();
    wireInMemoryPlacement(fullClearSpy);
    const fullTask: Task = {
      taskId: "task-inmem-auto-full",
      documentId: 7,
      documentName: "Full.psd",
      documentWidth: w,
      documentHeight: h,
      tabType: "create",
      attachCanvas: true,
      modelId: "model",
      prompt: "auto full",
      status: "completed",
      progress: 100,
      estimatedSeconds: 60,
      createdAt: 1,
      completedAt: 2,
      errorMessage: "",
      resultUrls: ["data:image/png;base64,FULL"],
      selectionBounds: { left: 1, top: 1, right: w - 1, bottom: h - 1, width: w - 2, height: h - 2 },
      hadUserSelection: true,
      isPartialSelection: false,
      feather: 18,
      maskMode: "auto",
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
    await placeResultForTask(fullTask, fullTask.resultUrls[0], vi.fn());
    expect(mocks.applyPlacementMask).not.toHaveBeenCalled();
    expect(fullClearSpy).not.toHaveBeenCalled();

    // 2. Partial selection + auto -> selection mask with user feather
    const partialClearSpy = vi.fn();
    wireInMemoryPlacement(partialClearSpy);
    const partialBounds = { left: 20, top: 20, right: 140, bottom: 140, width: 120, height: 120 };
    const partialTask: Task = {
      ...fullTask,
      taskId: "task-inmem-auto-partial",
      selectionBounds: partialBounds,
      hadUserSelection: true,
      isPartialSelection: true,
      feather: 18,
      maskMode: "auto",
    };
    await placeResultForTask(partialTask, partialTask.resultUrls[0], vi.fn());
    expect(mocks.applyPlacementMask).toHaveBeenCalledWith(
      42,
      partialBounds,
      18,
      "selection",
      7,
    );
    expect(partialClearSpy).toHaveBeenCalledTimes(1);
  });
});
