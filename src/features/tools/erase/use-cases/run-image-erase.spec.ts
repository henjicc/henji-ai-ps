import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enabled: vi.fn(),
  key: vi.fn(),
  enterEraseMode: vi.fn(),
  captureEraseInputs: vi.fn(),
  captureEraseInputsFromSelection: vi.fn(),
  createStencilFromSelection: vi.fn(),
  applySelectionAdjustment: vi.fn(),
  deleteLayerIfExists: vi.fn(),
  restorePreviousToolState: vi.fn(),
  getSelectionBounds: vi.fn(),
  generate: vi.fn(),
  showAlert: vi.fn(),
}));

vi.mock("../../../../photoshop/host", () => ({
  app: { showAlert: mocks.showAlert },
}));

vi.mock("../../../../photoshop/commands/erase-mask", () => ({
  enterEraseMode: mocks.enterEraseMode,
  captureEraseInputs: mocks.captureEraseInputs,
  captureEraseInputsFromSelection: mocks.captureEraseInputsFromSelection,
  createStencilFromSelection: mocks.createStencilFromSelection,
  applySelectionAdjustment: mocks.applySelectionAdjustment,
  deleteLayerIfExists: mocks.deleteLayerIfExists,
  restorePreviousToolState: mocks.restorePreviousToolState,
}));

vi.mock("../../../../photoshop/queries/selection", () => ({
  getSelectionBounds: mocks.getSelectionBounds,
}));

vi.mock("../../../../infrastructure/storage", () => ({
  isProviderEnabled: mocks.enabled,
  getApiKey: mocks.key,
  getProviderConfig: (id: string) => ({ id, name: "fal", userVisible: true }),
}));

vi.mock("../../../../infrastructure/ai-sdk/generation-client", () => ({
  getDefaultSdkGenerationBridge: () => ({
    supports: () => true,
    generate: mocks.generate,
  }),
}));

vi.mock("../../../../store/task-store", () => ({
  useTaskStore: {
    getState: () => ({
      tasks: {},
      createTask: vi.fn(() => ({ taskId: "erase-task-1" })),
      setEraseStencilLayerId: vi.fn(),
      completeTask: vi.fn(),
      failTask: vi.fn(),
    }),
  },
  getCurrentDocumentContext: () => ({
    documentId: 10,
    documentName: "DocA.psd",
    documentWidth: 1000,
    documentHeight: 1000,
  }),
  isTaskCancellationRequested: () => false,
  releaseTaskCancellationRequest: vi.fn(),
  TASK_STATUS_COMPLETED: "completed",
}));

vi.mock("../../../../store/erase-store", () => ({
  useEraseStore: {
    getState: () => ({
      modelId: "fal-bria-eraser",
      modelOptions: {},
      documentId: 10,
      documentName: "DocA.psd",
      documentWidth: 1000,
      documentHeight: 1000,
      redLayerId: 5,
      baseStencilLayerId: 6,
      prevForegroundColor: null,
      prevToolId: null,
      startDrawing: vi.fn(),
      startAdjustingSelection: vi.fn(),
      setBusy: vi.fn(),
      exit: vi.fn(),
    }),
  },
}));

vi.mock("../../../task-center/place-result", () => ({
  autoPlaceIfActive: vi.fn(),
}));

import {
  confirmErase,
  confirmSelectionAdjustment,
  enterEraseDrawing,
  eraseFromExistingSelection,
  startSelectionAdjustment,
} from "./run-image-erase";

describe("erase provider & credential precheck (1.3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enabled.mockReturnValue(true);
    mocks.key.mockResolvedValue("fal-key");
    mocks.deleteLayerIfExists.mockResolvedValue(undefined);
    mocks.restorePreviousToolState.mockResolvedValue(undefined);
    mocks.showAlert.mockResolvedValue(undefined);
    mocks.getSelectionBounds.mockResolvedValue({
      top: 0,
      left: 0,
      right: 100,
      bottom: 100,
      width: 100,
      height: 100,
    });
    mocks.captureEraseInputsFromSelection.mockResolvedValue({
      image: "data:image/png;base64,AAAA",
      mask: "data:image/png;base64,BBBB",
      region: { left: 0, top: 0, width: 100, height: 100 },
      stencilLayerId: 9,
    });
    mocks.generate.mockResolvedValue(["https://result.example/erased.png"]);
  });

  it("blocks drawing mode before mutating layers when provider is disabled or key is missing", async () => {
    mocks.enabled.mockReturnValue(false);
    await expect(enterEraseDrawing("fal-bria-eraser")).rejects.toThrow(
      "供应商已关闭",
    );
    expect(mocks.enterEraseMode).not.toHaveBeenCalled();

    mocks.enabled.mockReturnValue(true);
    mocks.key.mockResolvedValue(null);
    await expect(enterEraseDrawing("fal-bria-eraser")).rejects.toThrow(
      "API Key",
    );
    expect(mocks.enterEraseMode).not.toHaveBeenCalled();
  });

  it("blocks selection adjustment before reading selection or creating stencil when disabled", async () => {
    mocks.enabled.mockReturnValue(false);
    await expect(startSelectionAdjustment("fal-bria-eraser")).rejects.toThrow(
      "供应商已关闭",
    );
    expect(mocks.getSelectionBounds).not.toHaveBeenCalled();
    expect(mocks.createStencilFromSelection).not.toHaveBeenCalled();
  });

  it("re-checks provider availability after erase capture before uploading/submitting", async () => {
    mocks.captureEraseInputsFromSelection.mockImplementationOnce(async () => {
      mocks.enabled.mockReturnValue(false);
      return {
        image: "data:image/png;base64,AAAA",
        mask: "data:image/png;base64,BBBB",
        region: { left: 0, top: 0, width: 100, height: 100 },
        stencilLayerId: 9,
      };
    });

    await eraseFromExistingSelection("fal-bria-eraser");
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.showAlert).toHaveBeenCalledWith(
      expect.stringContaining("供应商已关闭"),
    );
  });

  it("pins document A target across async key read in drawing and selection-adjustment erase flows", async () => {
    mocks.enterEraseMode.mockResolvedValue({
      layerId: 5,
      prevForegroundColor: null,
      prevToolId: null,
    });
    mocks.captureEraseInputs.mockResolvedValue({
      image: "data:image/png;base64,AAAA",
      mask: "data:image/png;base64,BBBB",
      region: { left: 0, top: 0, width: 100, height: 100 },
      stencilLayerId: 9,
    });

    await enterEraseDrawing("fal-bria-eraser");
    expect(mocks.enterEraseMode).toHaveBeenCalledWith(
      expect.any(String),
      { documentId: 10, width: 1000, height: 1000 },
    );

    await confirmErase();
    expect(mocks.captureEraseInputs).toHaveBeenCalledWith(
      5,
      "erase-task-1",
      { documentId: 10, width: 1000, height: 1000 },
    );

    await confirmSelectionAdjustment();
    expect(mocks.deleteLayerIfExists).toHaveBeenCalledWith(6, 10);
    expect(mocks.getSelectionBounds).toHaveBeenCalledWith(10, {
      width: 1000,
      height: 1000,
    });
    expect(mocks.captureEraseInputsFromSelection).toHaveBeenCalledWith(
      "erase-task-1",
      { documentId: 10, width: 1000, height: 1000 },
    );
  });
});
