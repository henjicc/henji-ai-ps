import { ModelManager } from "../../../core/models/model-manager";
import type { CreateControls } from "../../../features/create/use-cases/run-create-generation";
import { resumeGenerationTask } from "../../../features/task-center/generation-lifecycle";
import {
  placeResultForTask,
  placeResultToNewArtboard,
  spreadAllResultsToArtboards,
} from "../../../features/task-center/place-result";
import { placeToolTaskResult } from "../../../features/task-center/place-tool-result";
import {
  copyTaskParameters,
  saveTaskResult,
} from "../../../features/task-center/result-actions";
import { ensureTaskAssets } from "../../../features/task-center/task-assets";
import { t } from "../../../i18n";
import { deleteLayerIfExists } from "../../../photoshop/commands/erase-mask";
import {
  isLayerVisible,
  setLayerVisibility,
} from "../../../photoshop/commands/layer";
import { restoreSelection } from "../../../photoshop/commands/selection";
import type { UpscaleDestination } from "../../../photoshop/commands/upscale-result";
import { app } from "../../../photoshop/host";
import { useHistoryHealth } from "../../../store/history-health";
import { persistTaskHistoryImmediately } from "../../../store/task-persistence";
import {
  TAB_CREATE,
  TASK_STATUS_RUNNING,
  activateDocument,
  initializeTaskHistoryPersistence,
  useTaskStore,
} from "../../../store/task-store";
import type {
  CancelManyTasksRpcArgs,
  CancelManyTasksRpcResult,
  PlaceToolResultArgs,
  SerializedTaskReferenceImage,
} from "../../protocol";
import { connectedWebViews, emitToast, sendTo } from "../connection";
import { resolvePreviewUrl } from "../serializers";
import { notifyCanvasStateChanged } from "../snapshot";
import type { RpcHandlers } from "./types";

let applyTaskSeq = 0;

export const tasksRpcHandlers: RpcHandlers = {
  "tasks.placeToNewArtboard": async (args) => {
    const taskId = String(args?.taskId ?? "");
    if (!taskId || !useTaskStore.getState().tasks[taskId]) return null;
    await ensureTaskAssets(taskId);
    const task = useTaskStore.getState().tasks[taskId];
    if (!task) return null;
    const idx = Number(args?.urlIndex ?? 0);
    const url = task.resultUrls[idx];
    if (!url) return null;
    try {
      const placed = await placeResultToNewArtboard(
        task,
        url,
        useTaskStore.getState().updatePlacement,
      );
      if (placed.exceedsPsdWarning) {
        emitToast(t("toast_artboard_psd_limit_warn"), "info", "ai-gen-panel");
      }
      return {
        artboardId: placed.artboardId,
        artboardName: placed.artboardName,
        exceedsPsdWarning: placed.exceedsPsdWarning,
      };
    } finally {
      notifyCanvasStateChanged();
    }
  },
  "tasks.spreadToArtboards": async (args) => {
    const taskId = String(args?.taskId ?? "");
    if (!taskId || !useTaskStore.getState().tasks[taskId]) return null;
    await ensureTaskAssets(taskId);
    const task = useTaskStore.getState().tasks[taskId];
    if (!task) return null;
    try {
      const placedList = await spreadAllResultsToArtboards(
        task,
        useTaskStore.getState().updatePlacement,
      );
      const anyWarning = placedList.some((p) => p.exceedsPsdWarning);
      if (anyWarning) {
        emitToast(t("toast_artboard_psd_limit_warn"), "info", "ai-gen-panel");
      } else if (placedList.length > 0) {
        emitToast(
          t("toast_artboard_spread_done", { count: placedList.length }),
          "success",
          "ai-gen-panel",
        );
      }
      return { count: placedList.length, exceedsPsdWarning: anyWarning };
    } finally {
      notifyCanvasStateChanged();
    }
  },
  "tasks.placeResult": async (args) => {
    const taskId = String(args?.taskId ?? "");
    if (!taskId || !useTaskStore.getState().tasks[taskId]) return null;
    await ensureTaskAssets(taskId);
    const task = useTaskStore.getState().tasks[taskId];
    if (!task) return null;
    const idx = Number(args?.urlIndex ?? 0);
    const url = task.resultUrls[idx];
    if (!url) return null;
    try {
      await placeResultForTask(
        task,
        url,
        useTaskStore.getState().updatePlacement,
      );
      return null;
    } finally {
      notifyCanvasStateChanged();
    }
  },
  "tasks.placeToolResult": async (args) => {
    const input = (args ?? {}) as Partial<PlaceToolResultArgs>;
    const taskId = String(input.taskId ?? "");
    const destination = input.destination as UpscaleDestination | undefined;
    const urlIndex =
      typeof input.urlIndex === "number" &&
      Number.isInteger(input.urlIndex) &&
      input.urlIndex >= 0
        ? input.urlIndex
        : undefined;
    try {
      await placeToolTaskResult(taskId, {
        ...(destination ? { destination } : {}),
        ...(urlIndex !== undefined ? { urlIndex } : {}),
      });
      return null;
    } finally {
      notifyCanvasStateChanged();
    }
  },
  "tasks.saveResult": async (args) => {
    await saveTaskResult(String(args?.taskId ?? ""), Number(args?.index ?? 0));
    return null;
  },
  "tasks.copyParameters": async (args) => {
    await copyTaskParameters(String(args?.taskId ?? ""));
    emitToast(t("toast_parameters_copied"), "success", "ai-gen-panel");
    return null;
  },
  "tasks.applyParameters": async (args) => {
    const taskId = String(args?.taskId ?? "");
    let task = useTaskStore.getState().tasks[taskId];
    if (!task || task.tabType !== TAB_CREATE) {
      return { applied: false, selectionRestored: false, layerHidden: false };
    }
    const model = ModelManager.getModel(task.modelId);
    if (!model) {
      emitToast(t("toast_model_unavailable"), "error", "ai-gen-panel");
      return { applied: false, selectionRestored: false, layerHidden: false };
    }
    const aiGenWebView = connectedWebViews.get("ai-gen-panel");
    if (!aiGenWebView) {
      return { applied: false, selectionRestored: false, layerHidden: false };
    }

    if (task.deferredHistory) {
      try {
        task = await ensureTaskAssets(taskId);
      } catch (error) {
        console.warn(
          "[WebViewBridge] Failed to load deferred task assets on apply:",
          error,
        );
        task = useTaskStore.getState().tasks[taskId] ?? task;
      }
    }

    let selectionRestored = false;
    let layerHidden = false;
    const targetDoc = task.isOpen
      ? (app.documents.find((candidate) => candidate.id === task.documentId) ??
        null)
      : null;
    if (targetDoc) {
      const allowArtboardGrowth =
        task.outputDestination === "new-artboard" ||
        task.sourceArtboardId != null;
      const expectedSize =
        !allowArtboardGrowth &&
        task.documentWidth !== undefined &&
        task.documentHeight !== undefined
          ? { width: task.documentWidth, height: task.documentHeight }
          : undefined;
      const sizeMatches =
        !expectedSize ||
        (targetDoc.width === expectedSize.width &&
          targetDoc.height === expectedSize.height);

      if (sizeMatches) {
        if (app.activeDocument?.id !== targetDoc.id) {
          try {
            await activateDocument(targetDoc.id);
            useTaskStore.getState().refreshActiveDocument();
          } catch (error) {
            console.warn(
              "[WebViewBridge] Failed to activate target document on apply:",
              error,
            );
          }
        }

        const restoreBounds =
          task.originalSelectionBounds ?? task.selectionBounds;
        if (task.hadUserSelection && restoreBounds) {
          try {
            await restoreSelection(
              restoreBounds,
              task.selectionMask ?? null,
              targetDoc.id,
              expectedSize,
            );
            selectionRestored = true;
          } catch (error) {
            console.warn(
              "[WebViewBridge] Failed to restore selection on apply:",
              error,
            );
          }
        }

        // Anti-stacking: temporarily hide visible current-canvas result layer (never delete)
        // so Reference Slot 1 refreshes to the clean original canvas selection.
        if (
          task.lastPlacedLayerId != null &&
          task.outputDestination !== "new-artboard" &&
          task.outputDestination !== "new-document" &&
          task.lastPlacedArtboardId == null &&
          isLayerVisible(task.lastPlacedLayerId, targetDoc.id)
        ) {
          try {
            layerHidden = await setLayerVisibility(
              task.lastPlacedLayerId,
              false,
              targetDoc.id,
            );
          } catch (error) {
            console.warn(
              "[WebViewBridge] Failed to hide result layer on apply:",
              error,
            );
          }
        }

        if (selectionRestored || layerHidden) {
          notifyCanvasStateChanged();
        }
      }
    }

    let resolvedRefImages: SerializedTaskReferenceImage[] | undefined;
    if (Array.isArray(task.referenceImages)) {
      const resolved = await Promise.all(
        task.referenceImages.map(async (ref) => {
          const url = await resolvePreviewUrl(ref.url);
          if (!url) return null;
          return {
            url,
            ...(ref.name ? { name: ref.name } : {}),
            ...(ref.layerId != null ? { layerId: ref.layerId } : {}),
            ...(ref.artboardId != null ? { artboardId: ref.artboardId } : {}),
            ...(ref.artboardDocumentId != null
              ? { artboardDocumentId: ref.artboardDocumentId }
              : {}),
          };
        }),
      );
      resolvedRefImages = resolved.filter(
        (item): item is SerializedTaskReferenceImage => item !== null,
      );
    }

    sendTo(aiGenWebView, {
      kind: "apply-task-params",
      payload: {
        seq: ++applyTaskSeq,
        tabType: TAB_CREATE,
        attachCanvas: Boolean(task.attachCanvas),
        modelId: task.modelId,
        prompt: task.prompt,
        controls: (task.generationOptions ?? {}) as CreateControls,
        maskMode: task.maskMode,
        feather: task.feather,
        outputAspectRatio: task.outputAspectRatio,
        outputDestination: task.outputDestination,
        followSelection: task.followSelection,
        includeFullCanvasRef: task.includeFullCanvasRef,
        ...(resolvedRefImages !== undefined
          ? { referenceImages: resolvedRefImages }
          : {}),
        ...(targetDoc ? { targetDocumentId: targetDoc.id } : {}),
      },
    });

    const toastKey =
      selectionRestored && layerHidden
        ? "toast_parameters_selection_hidden_applied"
        : selectionRestored
          ? "toast_parameters_selection_applied"
          : layerHidden
            ? "toast_parameters_hidden_applied"
            : "toast_parameters_applied";
    emitToast(t(toastKey), "success");
    return { applied: true, selectionRestored, layerHidden };
  },
  "tasks.resume": async (args) => {
    await resumeGenerationTask(String(args?.taskId ?? ""));
    return null;
  },
  "tasks.bindToCurrent": async (args) => {
    const activeDocId = useTaskStore.getState().activeDocumentId;
    if (activeDocId == null) return null;
    useTaskStore
      .getState()
      .bindTaskToDocument(String(args?.taskId ?? ""), activeDocId);
    return null;
  },
  "tasks.loadAssets": async (args) => {
    await ensureTaskAssets(String(args?.taskId ?? ""));
    return null;
  },
  "tasks.switchDocument": async (args) => {
    await activateDocument(Number(args?.documentId));
    return null;
  },
  "tasks.clearFinished": async () => {
    const state = useTaskStore.getState();
    const finished = Object.values(state.tasks).filter(
      (task) => task.status !== TASK_STATUS_RUNNING,
    );
    for (const task of finished) {
      if (task.tabType === "erase" && task.eraseStencilLayerId != null) {
        deleteLayerIfExists(task.eraseStencilLayerId, task.documentId).catch(
          () => {},
        );
      }
      state.clearTask(task.taskId);
    }
    return null;
  },
  "tasks.cancelMany": async (args) => {
    const input = (args ?? {}) as Partial<CancelManyTasksRpcArgs>;
    const rawIds = Array.isArray(input.taskIds) ? input.taskIds : [];
    const uniqueIds = new Set(
      rawIds.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      ),
    );
    const state = useTaskStore.getState();
    let cancelledCount = 0;
    for (const taskId of uniqueIds) {
      const task = state.tasks[taskId];
      if (!task || task.status !== TASK_STATUS_RUNNING) continue;
      state.cancelTask(taskId);
      cancelledCount += 1;
      if (task.tabType === "erase" && task.eraseStencilLayerId != null) {
        deleteLayerIfExists(task.eraseStencilLayerId, task.documentId).catch(
          () => {},
        );
      }
    }
    const result: CancelManyTasksRpcResult = { cancelledCount };
    return result;
  },
  "tasks.dismiss": async (args) => {
    const state = useTaskStore.getState();
    const task = state.tasks[String(args?.taskId ?? "")];
    if (!task) return null;
    const discardEraseStencil = () => {
      if (task.tabType === "erase" && task.eraseStencilLayerId != null) {
        deleteLayerIfExists(task.eraseStencilLayerId, task.documentId).catch(
          () => {},
        );
      }
    };
    if (task.status === TASK_STATUS_RUNNING) {
      state.cancelTask(task.taskId);
      discardEraseStencil();
    } else {
      discardEraseStencil();
      state.clearTask(task.taskId);
    }
    return null;
  },
  "tasks.retryHistory": async () => {
    const issue = useHistoryHealth.getState().issue;
    if (issue === "restore") {
      await initializeTaskHistoryPersistence();
    } else {
      await persistTaskHistoryImmediately(useTaskStore.getState().tasks);
    }
    return null;
  },
};
