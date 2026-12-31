import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  persistCheckpoint: vi.fn(),
  autoPlaceIfActive: vi.fn(),
  createTask: vi.fn(),
  prepareTask: vi.fn(),
  checkpointTask: vi.fn(),
  setEraseStencilLayerId: vi.fn(),
  completeTask: vi.fn(),
  failTask: vi.fn(),
  cancelTask: vi.fn(),
  eraseExit: vi.fn(),
  tasks: {} as Record<string, Record<string, unknown>>,
  cancelledIds: new Set<string>(),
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
  getHiddenModels: () => [],
}));

vi.mock("../../../../infrastructure/ai-sdk/generation-client", () => ({
  getDefaultSdkGenerationBridge: () => ({
    supports: () => true,
    generate: mocks.generate,
  }),
}));

vi.mock("../../../../store/task-persistence", () => ({
  persistTaskCheckpointImmediately: mocks.persistCheckpoint,
}));

vi.mock("../../../../store/task-store", () => ({
  useTaskStore: {
    getState: () => ({
      tasks: mocks.tasks,
      createTask: mocks.createTask,
      prepareTask: mocks.prepareTask,
      checkpointTask: mocks.checkpointTask,
      setEraseStencilLayerId: mocks.setEraseStencilLayerId,
      completeTask: mocks.completeTask,
      failTask: mocks.failTask,
      cancelTask: mocks.cancelTask,
    }),
  },
  getCurrentDocumentContext: () => ({
    documentId: 10,
    documentName: "DocA.psd",
    documentWidth: 1000,
    documentHeight: 1000,
  }),
  isTaskCancellationRequested: (taskId: string) =>
    mocks.cancelledIds.has(taskId),
  releaseTaskCancellationRequest: (taskId: string) => {
    mocks.cancelledIds.delete(taskId);
  },
  TASK_STATUS_RUNNING: "running",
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
      prevForegroundColor: { rgb: { red: 10, green: 20, blue: 30 } },
      prevToolId: "moveTool",
      startDrawing: vi.fn(),
      startAdjustingSelection: vi.fn(),
      setBusy: vi.fn(),
      exit: mocks.eraseExit,
    }),
  },
}));

vi.mock("../../../task-center/place-result", () => ({
  autoPlaceIfActive: mocks.autoPlaceIfActive,
}));

import {
  clearLoadedExtensions,
  hydrateExtensions,
  type ExtensionDesktopBridge,
} from "../../../../infrastructure/extensions/runtime";
import {
  confirmErase,
  confirmSelectionAdjustment,
  enterEraseDrawing,
  eraseFromExistingSelection,
  startSelectionAdjustment,
} from "./run-image-erase";

describe("erase provider & credential precheck (1.3)", () => {
  afterEach(() => {
    clearLoadedExtensions();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tasks = {};
    mocks.cancelledIds.clear();
    mocks.enabled.mockReturnValue(true);
    mocks.key.mockResolvedValue("fal-key");
    mocks.deleteLayerIfExists.mockResolvedValue(undefined);
    mocks.restorePreviousToolState.mockResolvedValue(undefined);
    mocks.showAlert.mockResolvedValue(undefined);
    mocks.persistCheckpoint.mockResolvedValue(undefined);
    mocks.autoPlaceIfActive.mockResolvedValue(undefined);
    mocks.createTask.mockImplementation((input: Record<string, unknown>) => {
      const task = {
        taskId: "erase-task-1",
        documentId: input.documentId ?? 10,
        documentWidth: 1000,
        documentHeight: 1000,
        status: "running",
        eraseStencilLayerId: null,
      };
      mocks.tasks[task.taskId] = task;
      return task;
    });
    mocks.prepareTask.mockImplementation(
      (taskId: string, bounds: unknown, _ref: unknown, eraseMask: unknown) => {
        if (mocks.tasks[taskId]) {
          mocks.tasks[taskId].selectionBounds = bounds;
          mocks.tasks[taskId].eraseMask = eraseMask;
        }
      },
    );
    mocks.checkpointTask.mockImplementation(
      (taskId: string, checkpoint: unknown) => {
        if (mocks.tasks[taskId]) {
          mocks.tasks[taskId].checkpoint = checkpoint;
        }
      },
    );
    mocks.setEraseStencilLayerId.mockImplementation(
      (taskId: string, layerId: number) => {
        if (mocks.tasks[taskId]) {
          mocks.tasks[taskId].eraseStencilLayerId = layerId;
        }
      },
    );
    mocks.completeTask.mockImplementation((taskId: string) => {
      if (mocks.tasks[taskId]) {
        mocks.tasks[taskId].status = "completed";
        mocks.tasks[taskId].checkpoint = undefined;
      }
    });
    mocks.failTask.mockImplementation((taskId: string, msg: string) => {
      if (mocks.tasks[taskId]) {
        mocks.tasks[taskId].status = "failed";
        mocks.tasks[taskId].errorMessage = msg;
      }
    });
    mocks.cancelTask.mockImplementation((taskId: string) => {
      mocks.cancelledIds.add(taskId);
      if (mocks.tasks[taskId]) {
        mocks.tasks[taskId].status = "cancelled";
      }
    });
    const sampleRevealMask = {
      width: 2,
      height: 2,
      bounds: { left: 10, top: 10, width: 20, height: 20 },
      documentWidth: 1000,
      documentHeight: 1000,
      expandPixels: 4,
      data: new Uint8Array([0, 128, 255, 255]),
    };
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
      revealMask: sampleRevealMask,
    });
    mocks.captureEraseInputs.mockResolvedValue({
      image: "data:image/png;base64,AAAA",
      mask: "data:image/png;base64,BBBB",
      region: { left: 0, top: 0, width: 100, height: 100 },
      stencilLayerId: 9,
      revealMask: sampleRevealMask,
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

  it("prepares bounds + reveal mask before submission and forwards onPending checkpoint in both drawing and selection erase paths (3.3)", async () => {
    const checkpoint = {
      sdkModelId: "fal-bria-eraser",
      taskId: "https://queue.fal.run/fal-ai/bria/eraser/requests/req-1/status",
      params: {},
      providerId: "fal",
    };
    mocks.generate.mockImplementation(async (input: { onPending?: (cp: typeof checkpoint) => Promise<void> }) => {
      // Bounds and reveal mask must already be stored on the task before remote submission.
      expect(mocks.prepareTask).toHaveBeenCalled();
      expect(mocks.tasks["erase-task-1"].selectionBounds).toEqual({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      });
      expect(mocks.tasks["erase-task-1"].eraseMask).toBeDefined();
      await input.onPending?.(checkpoint);
      return ["https://result.example/erased.png"];
    });

    await confirmErase();
    expect(mocks.checkpointTask).toHaveBeenCalledWith("erase-task-1", checkpoint);
    expect(mocks.persistCheckpoint).toHaveBeenCalledTimes(1);
    expect(mocks.restorePreviousToolState).toHaveBeenCalledWith(
      { rgb: { red: 10, green: 20, blue: 30 } },
      "moveTool",
    );
    expect(mocks.eraseExit).toHaveBeenCalledTimes(1);
    expect(mocks.tasks["erase-task-1"].eraseMask).toBeDefined();

    vi.clearAllMocks();
    mocks.tasks = {};
    mocks.enabled.mockReturnValue(true);
    mocks.key.mockResolvedValue("fal-key");

    await eraseFromExistingSelection("fal-bria-eraser");
    expect(mocks.prepareTask).toHaveBeenCalledTimes(1);
    expect(mocks.checkpointTask).toHaveBeenCalledWith("erase-task-1", checkpoint);
    expect(mocks.persistCheckpoint).toHaveBeenCalledTimes(1);
    expect(mocks.tasks["erase-task-1"].eraseMask).toBeDefined();
  });

  it("restores tool/color and cleans only owned temporary layers on capture interruption or cancellation (3.3)", async () => {
    mocks.captureEraseInputs.mockRejectedValueOnce(new Error("erase_no_paint"));

    await confirmErase();

    expect(mocks.restorePreviousToolState).toHaveBeenCalledWith(
      { rgb: { red: 10, green: 20, blue: 30 } },
      "moveTool",
    );
    expect(mocks.eraseExit).toHaveBeenCalledOnce();
    expect(mocks.deleteLayerIfExists).toHaveBeenCalledWith(5, 10);
    expect(mocks.deleteLayerIfExists).toHaveBeenCalledTimes(1);
    expect(mocks.failTask).toHaveBeenCalledWith(
      "erase-task-1",
      expect.stringContaining("涂抹"),
    );

    vi.clearAllMocks();
    mocks.tasks = {};
    mocks.enabled.mockReturnValue(true);
    mocks.key.mockResolvedValue("fal-key");
    mocks.generate.mockImplementationOnce(async () => {
      mocks.cancelTask("erase-task-1");
      return ["https://result.example/late.png"];
    });

    await eraseFromExistingSelection("fal-bria-eraser");

    expect(mocks.completeTask).not.toHaveBeenCalled();
    expect(mocks.autoPlaceIfActive).not.toHaveBeenCalled();
    expect(mocks.deleteLayerIfExists).toHaveBeenCalledWith(9, 10);
    expect(mocks.deleteLayerIfExists).toHaveBeenCalledTimes(1);
  });

  it("executes an extension erase model via eraseFromExistingSelection with task='erase' and white-erase maskImage", async () => {
    mocks.enabled.mockReturnValue(false);
    mocks.key.mockResolvedValue("");
    const received: unknown[] = [];
    const bridge: ExtensionDesktopBridge = {
      async call(method: string, ...args: unknown[]) {
        if (method === "DesktopHost.ExtListLoaded") {
          return {
            revision: "rev-erase-1",
            extensions: [
              {
                id: "ext-erase",
                installDir: "/ext/ext-erase",
                hasWebSession: false,
                config: {},
                manifest: {
                  schemaVersion: 1,
                  id: "ext-erase",
                  name: "扩展擦除",
                  version: "1.0.0",
                  entry: "connector.js",
                  contributes: {
                    provider: { id: "ext-erase", name: "扩展擦除" },
                    models: [
                      {
                        id: "vendor/cleaner:v1",
                        name: "Cleaner v1",
                        kind: "erase",
                      },
                    ],
                  },
                },
                code: `
                  export async function generateImage(ctx, req) {
                    await ctx.http.fetch("https://ext.example.com/erase", {
                      method: "POST",
                      body: {
                        modelId: req.modelId,
                        task: req.task,
                        inputImages: req.inputImages,
                        maskImage: req.maskImage,
                      },
                    });
                    return ["https://result.example/ext-erased.png"];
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
    await hydrateExtensions(bridge);

    await eraseFromExistingSelection("ext:ext-erase:vendor/cleaner:v1");

    expect(mocks.key).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.completeTask).toHaveBeenCalledWith(
      "erase-task-1",
      ["https://result.example/ext-erased.png"],
      { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 },
      null,
    );
    expect(received).toEqual([
      {
        modelId: "vendor/cleaner:v1",
        task: "erase",
        inputImages: ["data:image/png;base64,AAAA"],
        maskImage: "data:image/png;base64,BBBB",
      },
    ]);
  });
});
