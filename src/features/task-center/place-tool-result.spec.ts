import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task } from "../../store/task-store";

const mocks = vi.hoisted(() => ({
  placeUpscaleResult: vi.fn(),
  importLayerStack: vi.fn(),
  placeComfyTaskResult: vi.fn(),
  ensureTaskAssets: vi.fn(),
}));

vi.mock("../../photoshop/host", () => ({
  app: {
    activeDocument: { id: 1, name: "Doc.psd", width: 200, height: 100 },
    documents: [{ id: 1, name: "Doc.psd", width: 200, height: 100 }],
  },
  core: {},
}));
vi.mock("../../store/task-persistence", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../store/task-persistence")>();
  return {
    ...actual,
    scheduleTaskHistoryPersistence: vi.fn(),
    persistTaskCheckpointImmediately: vi.fn(),
    persistTaskHistoryImmediately: vi.fn(),
    clearPersistedTaskHistory: vi.fn(),
    loadPersistedTaskHistory: vi.fn(),
    loadDeferredHistoryAssets: vi.fn(),
    selectPersistableTaskHistory: vi.fn(),
    getPersistedResultMeta: vi.fn(),
  };
});
vi.mock("../../infrastructure/storage", () => ({
  getTaskHistoryPersistenceEnabled: () => false,
  getTaskHistoryRetentionHours: () => 24,
}));
vi.mock("../../photoshop/commands/upscale-result", () => ({
  placeUpscaleResult: mocks.placeUpscaleResult,
}));
vi.mock("../../photoshop/commands/layer-stack", () => ({
  importLayerStack: mocks.importLayerStack,
}));
vi.mock("./place-result", async () => {
  const { AsyncMutex } = await import(
    "../../core/scheduler/provider-concurrency"
  );
  return {
    globalPlacementChain: new AsyncMutex(),
    placeComfyTaskResult: mocks.placeComfyTaskResult,
  };
});
vi.mock("./task-assets", () => ({
  ensureTaskAssets: mocks.ensureTaskAssets,
}));

import { useTaskStore } from "../../store/task-store";
import { placeToolTaskResult } from "./place-tool-result";

function seedTask(task: Task): void {
  useTaskStore.setState({
    tasks: { [task.taskId]: task },
    sessions: {},
    activeDocumentId: task.documentId,
  });
  mocks.ensureTaskAssets.mockImplementation(
    async (id: string) => useTaskStore.getState().tasks[id],
  );
}

function makeToolTask(patch: Partial<Task>): Task {
  return {
    taskId: "tool-1",
    documentId: 1,
    documentName: "Doc.psd",
    documentWidth: 200,
    documentHeight: 100,
    tabType: "upscale",
    modelId: "fal-ai-topaz-image-upscale",
    prompt: "Topaz",
    status: "completed",
    progress: 100,
    estimatedSeconds: 60,
    createdAt: Date.now(),
    completedAt: Date.now(),
    errorMessage: "",
    resultUrls: ["https://result.example/up.png"],
    selectionBounds: null,
    feather: 0,
    maskMode: "none",
    lastPlacedLayerId: null,
    currentSelectedUrl: "https://result.example/up.png",
    hasPendingPlacement: true,
    isOpen: true,
    eraseStencilLayerId: null,
    registrationReference: null,
    registrationQuality: "precise",
    registrationStatus: null,
    registrationResult: null,
    lastPlacementSettingsKey: null,
    ...patch,
  };
}

describe("placeToolTaskResult unified mutex import (3.2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useTaskStore.setState({ tasks: {}, sessions: {}, activeDocumentId: 1 });
  });

  it("deduplicates concurrent panel auto-import and TaskCenter click into a single host write", async () => {
    seedTask(
      makeToolTask({
        toolResult: {
          kind: "upscale",
          source: { documentId: 1, name: "Doc.psd", width: 200, height: 100 },
          name: "Topaz",
          destination: "new-document",
        },
      }),
    );

    let releaseImport: ((value: { width: number; height: number }) => void) | undefined;
    mocks.placeUpscaleResult.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseImport = resolve;
        }),
    );

    const panelCall = placeToolTaskResult("tool-1", { destination: "new-document" });
    const taskCenterCall = placeToolTaskResult("tool-1", "new-document");
    await vi.waitFor(() => expect(releaseImport).toBeTypeOf("function"));

    releaseImport?.({ width: 400, height: 200 });
    const [r1, r2] = await Promise.all([panelCall, taskCenterCall]);

    expect(mocks.placeUpscaleResult).toHaveBeenCalledTimes(1);
    expect(r1).toEqual({ kind: "upscale", width: 400, height: 200 });
    expect(r2).toEqual({ kind: "upscale", width: 400, height: 200 });
    expect(useTaskStore.getState().tasks["tool-1"].hasPendingPlacement).toBe(false);
  });

  it("keeps hasPendingPlacement true on failure, retries without regenerating, and serializes distinct upscale destinations", async () => {
    seedTask(
      makeToolTask({
        toolResult: {
          kind: "upscale",
          source: { documentId: 1, name: "Doc.psd", width: 200, height: 100 },
          name: "Topaz",
          destination: "new-document",
        },
      }),
    );

    mocks.placeUpscaleResult.mockRejectedValueOnce(new Error("import failed"));
    await expect(
      placeToolTaskResult("tool-1", "new-document"),
    ).rejects.toThrow("import failed");
    expect(useTaskStore.getState().tasks["tool-1"].hasPendingPlacement).toBe(true);

    // Now invoke both destinations concurrently: must serialize sequentially.
    const order: string[] = [];
    let releaseFirst: ((value: { width: number; height: number }) => void) | undefined;
    mocks.placeUpscaleResult
      .mockImplementationOnce((_u, _s, dest: string) => {
        order.push(`start:${dest}`);
        return new Promise((resolve) => {
          releaseFirst = (val) => {
            order.push(`end:${dest}`);
            resolve(val);
          };
        });
      })
      .mockImplementationOnce(async (_u, _s, dest: string) => {
        order.push(`start:${dest}`);
        order.push(`end:${dest}`);
        return { width: 200, height: 100 };
      });

    const first = placeToolTaskResult("tool-1", "new-document");
    const second = placeToolTaskResult("tool-1", "fit-original");
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf("function"));
    expect(order).toEqual(["start:new-document"]);

    releaseFirst?.({ width: 400, height: 200 });
    await Promise.all([first, second]);

    expect(order).toEqual([
      "start:new-document",
      "end:new-document",
      "start:fit-original",
      "end:fit-original",
    ]);
    expect(useTaskStore.getState().tasks["tool-1"].hasPendingPlacement).toBe(false);
  });

  it("imports layer decomposition preserving exact layer order and cached URLs", async () => {
    seedTask(
      makeToolTask({
        taskId: "layer-1",
        tabType: "layer-decomposition",
        resultUrls: ["blob:layer-0", "blob:layer-1"],
        toolResult: {
          kind: "layer-decomposition",
          source: {
            documentId: 1,
            width: 200,
            height: 100,
            inputWidth: 200,
            inputHeight: 100,
          },
          stack: {
            kind: "layer-stack",
            version: 1,
            primary: {
              version: 1,
              role: "base",
              zIndex: 0,
              url: "https://remote/0.png",
              width: 200,
              height: 100,
              format: "png",
              sourceOutputIndex: 0,
            },
            metadata: {
              colorSpace: "srgb",
              alphaMode: "straight",
              compositeOperation: "source-over",
              order: "bottom-to-top",
            },
            outputs: [
              {
                version: 1,
                role: "base",
                zIndex: 0,
                url: "https://remote/0.png",
                width: 200,
                height: 100,
                format: "png",
                sourceOutputIndex: 0,
              },
              {
                version: 1,
                role: "content",
                zIndex: 1,
                name: "Title",
                url: "https://remote/1.png",
                width: 100,
                height: 50,
                format: "png",
                sourceOutputIndex: 0,
              },
            ],
          },
        },
      }),
    );

    mocks.importLayerStack.mockResolvedValueOnce(undefined);
    const outcome = await placeToolTaskResult("layer-1");
    expect(outcome).toEqual({ kind: "layer-decomposition", count: 2 });
    const passedStack = mocks.importLayerStack.mock.calls[0][0];
    expect(passedStack.outputs.map((l: { zIndex: number; url: string }) => [l.zIndex, l.url])).toEqual([
      [0, "blob:layer-0"],
      [1, "blob:layer-1"],
    ]);
    expect(useTaskStore.getState().tasks["layer-1"].hasPendingPlacement).toBe(false);
  });

  it("places ComfyUI multi-semantic outputs via placeToolTaskResult", async () => {
    seedTask(
      makeToolTask({
        taskId: "comfy-1",
        tabType: "create",
        attachCanvas: true,
        modelId: "comfyui:cutout",
        resultUrls: ["data:image/png;base64,CUTOUT"],
        toolResult: {
          kind: "comfyui-outputs",
          workflowId: "cutout",
          workflowName: "Cutout",
          source: { documentId: 1, width: 200, height: 100 },
          outputs: [
            { nodeId: "5", resultIndex: 0, role: "rgba_cutout", layerName: "Cutout" },
          ],
        },
      }),
    );

    mocks.placeComfyTaskResult.mockResolvedValueOnce({
      documentId: 1,
      placed: [{ index: 0, role: "rgba_cutout", layerId: 12 }],
      primaryLayerId: 12,
    });

    const outcome = await placeToolTaskResult("comfy-1");
    expect(outcome).toEqual({ kind: "comfyui-outputs", count: 1 });
    expect(mocks.placeComfyTaskResult).toHaveBeenCalledOnce();
  });

  it("forwards urlIndex for ComfyUI batch in-place replacement even while running", async () => {
    seedTask(
      makeToolTask({
        taskId: "comfy-batch-1",
        tabType: "create",
        attachCanvas: false,
        status: "running",
        modelId: "comfyui:flux",
        lastPlacedLayerId: 77,
        resultUrls: [
          "data:image/png;base64,ONE",
          "data:image/png;base64,TWO",
          "data:image/png;base64,THREE",
        ],
        toolResult: {
          kind: "comfyui-outputs",
          workflowId: "flux",
          workflowName: "Flux",
          source: { documentId: 1, width: 200, height: 100 },
          outputs: [
            { nodeId: "5", resultIndex: 0, role: "generated_layer" },
            { nodeId: "5", resultIndex: 1, role: "generated_layer" },
            { nodeId: "5", resultIndex: 2, role: "generated_layer" },
          ],
        },
      }),
    );

    mocks.placeComfyTaskResult.mockResolvedValueOnce({
      documentId: 1,
      placed: [{ index: 2, role: "generated_layer", layerId: 88 }],
      primaryLayerId: 88,
    });

    const outcome = await placeToolTaskResult("comfy-batch-1", { urlIndex: 2 });
    expect(outcome).toEqual({ kind: "comfyui-outputs", count: 1 });
    expect(mocks.placeComfyTaskResult).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "comfy-batch-1",
        lastPlacedLayerId: 77,
      }),
      expect.any(Function),
      expect.objectContaining({
        selectedUrl: "data:image/png;base64,THREE",
        urlIndex: 2,
        skipTrace: true,
      }),
    );
  });

  it("records auto tool placement failure without retry while preserving completed task status, then marks manual retry", async () => {
    seedTask(
      makeToolTask({
        taskId: "tool-fail-1",
        status: "completed",
        hasPendingPlacement: true,
        toolResult: {
          kind: "upscale",
          source: { documentId: 1, name: "Doc.psd", width: 200, height: 100 },
          name: "Topaz",
          destination: "new-document",
        },
      }),
    );
    mocks.placeUpscaleResult.mockRejectedValueOnce(new Error("未连接 Photoshop"));

    await expect(
      placeToolTaskResult("tool-fail-1", {
        destination: "new-document",
        trigger: "auto",
      }),
    ).rejects.toThrow("未连接 Photoshop");

    const failedTask = useTaskStore.getState().tasks["tool-fail-1"];
    expect(failedTask.status).toBe("completed");
    expect(failedTask.diagnostics?.lastPlacementStatus).toBe("failed");
    expect(failedTask.diagnostics?.lastPlacementError).toContain("未连接 Photoshop");
    expect(failedTask.diagnostics?.lastPlacementStack).toBeTruthy();
    expect(
      failedTask.diagnostics?.events.map((e) => `${e.stage}:${e.detail}`),
    ).toEqual(["place:auto_upscale:start", "place:auto_upscale:failed"]);

    mocks.placeUpscaleResult.mockResolvedValueOnce({ width: 400, height: 200 });
    await placeToolTaskResult("tool-fail-1", { destination: "new-document" });

    const retriedTask = useTaskStore.getState().tasks["tool-fail-1"];
    expect(retriedTask.diagnostics?.lastPlacementStatus).toBe("succeeded");
    expect(retriedTask.diagnostics?.lastPlacementError).toBeUndefined();
    expect(
      retriedTask.diagnostics?.events.map((e) => `${e.stage}:${e.detail}`),
    ).toEqual([
      "place:auto_upscale:start",
      "place:auto_upscale:failed",
      "retry:place_tool",
      "place:upscale:start",
      "place:upscale:ok",
    ]);
  });
});
