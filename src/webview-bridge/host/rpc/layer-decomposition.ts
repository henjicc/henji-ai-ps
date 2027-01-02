import { psCaptureMutex } from "../../../core/use-cases/run-generation";
import { placeToolTaskResult } from "../../../features/task-center/place-tool-result";
import { runToolTask } from "../../../features/task-center/run-tool-task";
import { getLayerDecompositionModels } from "../../../features/tools/layer-decomposition/models";
import {
  type DecompositionResult,
  runLayerDecomposition,
} from "../../../features/tools/layer-decomposition/use-cases/run-layer-decomposition";
import { t } from "../../../i18n";
import { sanitizeLogValue } from "../../../infrastructure/ai-sdk/logger";
import { getToolParams, saveToolParams } from "../../../infrastructure/storage";
import { isTaskCancellationRequested } from "../../../store/task-store";
import type {
  LayerDecompRunArgs,
  LayerDecompRunRpcResult,
} from "../../protocol";
import { emitToast } from "../connection";
import { hostSession } from "../session";
import {
  getAvailableLayerDecompositionModels,
  notifyCanvasStateChanged,
  scheduleSnapshotBroadcast,
} from "../snapshot";
import { isCancellationError } from "./cancellation";
import type { RpcHandlers } from "./types";

let lastLayerResult: (DecompositionResult & { taskId: string }) | null = null;

function setLastLayerResult(
  next: (DecompositionResult & { taskId: string }) | null,
): void {
  lastLayerResult = next;
  const hasRetry = Boolean(next);
  if (hostSession.layerDecompHasRetry !== hasRetry) {
    hostSession.layerDecompHasRetry = hasRetry;
    scheduleSnapshotBroadcast();
  }
}

export const layerDecompositionRpcHandlers: RpcHandlers = {
  "layerDecomp.getInit": async () => {
    const models = await getAvailableLayerDecompositionModels();
    const saved = getToolParams("layer-decomposition").modelId;
    const modelId =
      typeof saved === "string" && models.some((m) => m.id === saved)
        ? saved
        : (models[0]?.id ?? "");
    return { modelId, hasRetry: Boolean(lastLayerResult) };
  },
  "layerDecomp.selectModel": async (args) => {
    const modelId = String(args?.modelId ?? "");
    saveToolParams("layer-decomposition", {
      ...getToolParams("layer-decomposition"),
      modelId,
    });
    return null;
  },
  "layerDecomp.run": async (args) => {
    const input = args as LayerDecompRunArgs;
    if (input.retry) {
      const retryTarget = lastLayerResult;
      if (!retryTarget?.taskId) {
        const empty: LayerDecompRunRpcResult = {
          taskId: null,
          message: "",
          hasRetry: false,
        };
        return empty;
      }
      try {
        const placed = await placeToolTaskResult(retryTarget.taskId, {
          isCancelled: () => isTaskCancellationRequested(retryTarget.taskId),
        });
        if (lastLayerResult?.taskId === retryTarget.taskId) {
          setLastLayerResult(null);
        }
        const count =
          placed?.kind === "layer-decomposition"
            ? placed.count
            : retryTarget.stack.outputs.length;
        const res: LayerDecompRunRpcResult = {
          taskId: retryTarget.taskId,
          message: t("layer_decomposition_done", { count: String(count) }),
          hasRetry: Boolean(lastLayerResult),
        };
        return res;
      } finally {
        notifyCanvasStateChanged();
      }
    }

    const model = getLayerDecompositionModels().find(
      (m) => m.id === input.modelId,
    );
    if (!model) {
      const empty: LayerDecompRunRpcResult = {
        taskId: null,
        message: "",
        hasRetry: Boolean(lastLayerResult),
      };
      return empty;
    }

    setLastLayerResult(null);
    let createdTaskId: string | null = null;
    let currentOutput: (DecompositionResult & { taskId: string }) | null = null;
    let activeStage: "capture" | "generate" | "import" = "capture";
    let readySettled = false;
    let resolveReady!: (value: LayerDecompRunRpcResult) => void;
    const readyPromise = new Promise<LayerDecompRunRpcResult>((resolve) => {
      resolveReady = (value) => {
        if (readySettled) return;
        readySettled = true;
        resolve(value);
      };
    });

    const detachedLayer = runToolTask({
      kind: "layer-decomposition",
      parameters: { size: input.size },
      modelId: model.id,
      providerId: model.providerId,
      prompt: input.prompt || t("tool_layer_decomposition"),
      captureMutex: psCaptureMutex,
      onTaskCreated: (taskId) => {
        createdTaskId = taskId;
      },
      onReadyToDetach: (taskId) => {
        createdTaskId = taskId;
        resolveReady({ taskId, hasRetry: false });
      },
      generate: (context) =>
        runLayerDecomposition({
          modelId: model.id,
          size: input.size,
          prompt: input.prompt,
          requestId: context.requestId,
          targetDocument: context.targetDocument,
          isCancelled: context.isCancelled,
          onPending: context.onPending,
          onStage: (stage) => {
            activeStage = stage;
          },
          onCaptured: (source) =>
            context.onCaptured({
              kind: "layer-decomposition",
              source,
            }),
        }),
      result: (out) => ({
        urls: out.stack.outputs.map((layer) => layer.url),
        metadata: { kind: "layer-decomposition", ...out },
      }),
    });

    void detachedLayer
      .then(async (output) => {
        currentOutput = output;
        resolveReady({ taskId: output.taskId, hasRetry: false });
        activeStage = "import";
        const placed = await placeToolTaskResult(output.taskId, {
          isCancelled: () => isTaskCancellationRequested(output.taskId),
          trigger: "auto",
        });
        if (lastLayerResult?.taskId === output.taskId) {
          setLastLayerResult(null);
        }
        const count =
          placed?.kind === "layer-decomposition"
            ? placed.count
            : output.stack.outputs.length;
        emitToast(
          t("layer_decomposition_done", { count: String(count) }),
          "success",
        );
      })
      .catch((error) => {
        const cancelled = isCancellationError(error, {
          taskId: createdTaskId,
        });
        if (!cancelled && currentOutput) {
          setLastLayerResult(currentOutput);
        }
        if (!cancelled) {
          console.error(
            "[LayerDecomposition]",
            sanitizeLogValue({
              modelId: input.modelId,
              taskId: createdTaskId,
              stage: activeStage,
              error,
            }),
          );
          const errMsg =
            error instanceof Error
              ? `${t(`layer_decomposition_failed_${activeStage}`)} ${error.message}`
              : String(error);
          emitToast(errMsg, "error");
          resolveReady({
            taskId: createdTaskId,
            message: errMsg,
            hasRetry: Boolean(lastLayerResult),
          });
          return;
        }
        resolveReady({
          taskId: createdTaskId,
          message: t("layer_decomposition_cancelled"),
          hasRetry: Boolean(lastLayerResult),
        });
      })
      .finally(() => {
        notifyCanvasStateChanged();
      });

    return await readyPromise;
  },
};
