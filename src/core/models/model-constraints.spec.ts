import { beforeEach, describe, expect, it, vi } from "vitest";

const { getSelectionBounds, getSelectionCapture, getDocumentSize } = vi.hoisted(() => ({
  getSelectionBounds: vi.fn(),
  getSelectionCapture: vi.fn(),
  getDocumentSize: vi.fn(),
}));

vi.mock("../../globals", () => ({
  uxp: {
    storage: {
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      secureStorage: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
      localFileSystem: {},
      formats: { binary: Symbol("binary"), utf8: Symbol("utf8") },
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
  setSelection: vi.fn(),
  selectAll: vi.fn(),
  clearSelection: vi.fn(),
}));
vi.mock("../../photoshop/queries/registration", () => ({
  captureActiveRegistrationReference: vi.fn(async () => null),
}));

import { MODELS } from "../../models";
import { getManifestEntryById } from "../../infrastructure/ai-sdk/model-manifest";
import {
  getEffectiveModelSettings,
  resolveEffectiveResolution,
  validateReferenceImageCount,
} from "./model-channel";
import { collectModelOptions, runGeneration } from "../use-cases/run-generation";
import { collectInputImages } from "../../models/shared/provider-model";
import { fitRatioSelectionBounds } from "../../shared/utils/size";
import type { SdkGenerationBridge } from "../../infrastructure/ai-sdk";

function createMockBridge(generateSpy: ReturnType<typeof vi.fn>) {
  return {
    supports: () => true,
    assertCanSubmit: vi.fn(async () => undefined),
    generate: generateSpy,
    generateDetailed: vi.fn(),
    dispose: vi.fn(),
  } as unknown as SdkGenerationBridge;
}

describe("model constraints and reference limits", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSelectionBounds.mockResolvedValue({
      top: 0, left: 0, right: 1024, bottom: 1024, width: 1024, height: 1024,
    });
    getDocumentSize.mockReturnValue({ width: 1024, height: 1024 });
    getSelectionCapture.mockResolvedValue({
      base64: "https://images.fixture/selection.png",
      registrationReference: null,
    });
  });

  it("aligns reference-image limits with SDK inputLimits across all registered models", () => {
    expect(MODELS.length).toBeGreaterThan(0);
    const mismatches: string[] = [];
    for (const model of MODELS) {
      const entry = getManifestEntryById(model.id)!;
      const sdkLimits =
        typeof entry.sdkModel.inputLimits === "function"
          ? entry.sdkModel.inputLimits({})
          : entry.sdkModel.inputLimits;
      const sdkMax = sdkLimits?.images?.max ?? 0;
      const edit = getEffectiveModelSettings(model, undefined, true);
      const gen = getEffectiveModelSettings(model, undefined, false);
      const editTotal = edit.refImagesEnabled ? edit.maxRefImages + 1 : model.capabilities.edit !== false ? 1 : 0;
      const genTotal = gen.refImagesEnabled ? gen.maxRefImages : 0;
      if (sdkMax > 0 && editTotal > sdkMax) mismatches.push(`${model.id}: edit (${editTotal}) > ${sdkMax}`);
      if (sdkMax > 0 && genTotal > sdkMax) mismatches.push(`${model.id}: gen (${genTotal}) > ${sdkMax}`);
    }
    expect(mismatches).toEqual([]);
  });

  it("blocks over-limit reference images before capture without silent truncation and enforces selection-first order", async () => {
    const highLimit = MODELS.find((m) => m.id === "kie-gpt-image-2")!;
    const lowLimit = MODELS.find((m) => m.id === "kie-qwen-image-3-0")!;
    const tenRefs = Array.from({ length: 10 }, (_, i) => `https://images.fixture/ref-${i + 1}.png`);

    expect(validateReferenceImageCount(highLimit, 10, true).valid).toBe(true);
    expect(validateReferenceImageCount(lowLimit, 10, true)).toEqual({
      valid: false, enabled: true, count: 10, maxAllowed: 2, excess: 8,
    });
    expect(validateReferenceImageCount(lowLimit, 10, false)).toEqual({
      valid: false, enabled: true, count: 10, maxAllowed: 3, excess: 7,
    });

    const generateSpy = vi.fn(
      async (_input: { payload: Record<string, unknown> }) => [
        "https://result.fixture/out.png",
      ],
    );
    const mockBridge = createMockBridge(generateSpy);

    for (const [isEditMode, pattern] of [[true, /10.*2/], [false, /10.*3/]] as const) {
      await expect(
        runGeneration({
          model: lowLimit, prompt: "keep subject", referenceImages: tenRefs,
          isEditMode, snapRatio: false, sdkGenerationBridge: mockBridge,
        }),
      ).rejects.toThrow(pattern);
    }
    expect(getSelectionBounds).not.toHaveBeenCalled();
    expect(getSelectionCapture).not.toHaveBeenCalled();
    expect(generateSpy).not.toHaveBeenCalled();

    expect(() =>
      collectInputImages({
        prompt: "x", width: 1024, height: 1024, isEditMode: true,
        selectionImage: "https://images.fixture/selection.png", referenceImages: tenRefs,
      }, 3),
    ).toThrow(/Too many input images/);

    await runGeneration({
      model: lowLimit, prompt: "edit with 2 refs", referenceImages: tenRefs.slice(0, 2),
      isEditMode: true, snapRatio: false, sdkGenerationBridge: mockBridge,
    });
    expect(generateSpy.mock.calls[0][0].payload._imagesToUpload).toEqual([
      "https://images.fixture/selection.png", tenRefs[0], tenRefs[1],
    ]);

    generateSpy.mockClear();
    getSelectionCapture.mockClear();
    await runGeneration({
      model: lowLimit, prompt: "generate with 3 refs", referenceImages: tenRefs.slice(0, 3),
      isEditMode: false, snapRatio: false, sdkGenerationBridge: mockBridge,
    });
    expect(getSelectionCapture).not.toHaveBeenCalled();
    expect(generateSpy.mock.calls[0][0].payload._imagesToUpload).toEqual(tenRefs.slice(0, 3));
  });

  it("keeps non-integer ratio selection fitting and submitted request ratio aligned (19.5:9)", async () => {
    const grok = MODELS.find((m) => m.id === "apimart-grok-imagine-2-0")!;
    getSelectionBounds.mockResolvedValue(fitRatioSelectionBounds("19.5:9", 1000, 1000)!);
    getDocumentSize.mockReturnValue({ width: 1000, height: 1000 });
    const generateSpy = vi.fn(
      async (_input: { payload: Record<string, unknown> }) => [
        "https://result.fixture/grok.png",
      ],
    );

    await runGeneration({
      model: grok, prompt: "panoramic wallpaper",
      controls: { channel: "official", resolution: "2K" },
      isEditMode: false, snapRatio: false, sdkGenerationBridge: createMockBridge(generateSpy),
    });
    expect(generateSpy.mock.calls[0][0].payload).toMatchObject({ aspect_ratio: "19.5:9", resolution: "2k" });
  });

  it("coerces stale resolutions when switching channels or models", () => {
    const wan = MODELS.find((m) => m.id === "apimart-wan-2-7-image")!;
    const wanSettings = getEffectiveModelSettings(wan, undefined, false);
    expect(wanSettings.resolutionOptions).toEqual(["1K", "2K"]);
    expect(resolveEffectiveResolution(wanSettings, "4K")).toBe("2K");
    expect(collectModelOptions(wan, { resolution: "4K" }, false, false).resolution).toBe("2K");

    const grok = MODELS.find((m) => m.id === "apimart-grok-imagine-2-0")!;
    const ext = getEffectiveModelSettings(grok, "ext", false);
    const official = getEffectiveModelSettings(grok, "official", false);
    expect(ext.refImagesEnabled).toBe(false);
    expect(ext.maxRefImages).toBe(0);
    expect(official.refImagesEnabled).toBe(true);
    expect(official.maxRefImages).toBeGreaterThan(0);
    expect(validateReferenceImageCount(grok, 1, false, "standard")).toMatchObject({
      valid: true,
      enabled: true,
      maxAllowed: 3,
    });
  });
});
