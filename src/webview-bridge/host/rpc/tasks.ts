import { ModelManager } from "../../../core/models/model-manager";
import {
  buildPlacementFailureTraceOptions,
  extractSafeTaskParams,
  sanitizeDiagnosticText,
} from "../../../core/types/task-diagnostic";
import type { CreateControls } from "../../../features/create/use-cases/run-create-generation";
import { getLastComfyTelemetrySnapshot } from "../../../infrastructure/comfyui/runtime";
import { getDiagnosticEntries } from "../../../infrastructure/diagnostics/ring-buffer";
import { useTaskLiveStore } from "../../../store/task-live-store";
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
  recordTaskTrace,
  useTaskStore,
} from "../../../store/task-store";
import type {
  CancelManyTasksRpcArgs,
  CancelManyTasksRpcResult,
  PlaceToolResultArgs,
  SerializedTaskReferenceImage,
  TaskDiagnosticContextResult,
} from "../../protocol";
import { connectedWebViews, emitToast, sendTo } from "../connection";
import { resolvePreviewUrl } from "../serializers";
import { notifyCanvasStateChanged } from "../snapshot";
import type { RpcHandlers } from "./types";

let applyTaskSeq = 0;

async function ensureTaskAssetsForPlacement(
  taskId: string,
  action: string,
): Promise<void> {
  const start = Date.now();
  try {
    await ensureTaskAssets(taskId);
  } catch (error) {
    recordTaskTrace(
      taskId,
      "place",
      buildPlacementFailureTraceOptions(action, error, Date.now() - start),
    );
    throw error;
  }
}

export const tasksRpcHandlers: RpcHandlers = {
  "tasks.placeToNewArtboard": async (args) => {
    const taskId = String(args?.taskId ?? "");
    if (!taskId || !useTaskStore.getState().tasks[taskId]) return null;
    await ensureTaskAssetsForPlacement(taskId, "new_artboard");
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
    await ensureTaskAssetsForPlacement(taskId, "spread_artboards");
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
    await ensureTaskAssetsForPlacement(taskId, "manual");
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
  "tasks.getDiagnosticContext": async (args) => {
    const taskId = String(args?.taskId ?? "").trim();
    if (!taskId) return null;
    const task = useTaskStore.getState().tasks[taskId];
    if (!task) return null;

    const model = ModelManager.getModel(task.modelId);
    const inferredProviderId =
      task.diagnostics?.providerId ||
      model?.providerId ||
      (task.modelId.startsWith("comfyui:")
        ? "comfyui"
        : task.modelId.startsWith("runninghub:")
          ? "runninghub"
          : task.modelId.startsWith("ext:")
            ? task.modelId.split(":").slice(0, 2).join(":")
            : task.modelId.split("-")[0] || "unknown");
    const providerName = model?.provider || inferredProviderId;

    const rawLive =
      task.status === TASK_STATUS_RUNNING
        ? useTaskLiveStore.getState().byTaskId[taskId]
        : undefined;
    const liveState = rawLive
      ? {
          ...(rawLive.phase ? { phase: rawLive.phase } : {}),
          ...(rawLive.stage ? { stage: rawLive.stage } : {}),
          ...(rawLive.progress !== undefined
            ? { progress: rawLive.progress }
            : {}),
          ...(rawLive.queuePosition !== undefined
            ? { queuePosition: rawLive.queuePosition }
            : {}),
          ...(rawLive.currentNodeTitle
            ? { currentNodeTitle: rawLive.currentNodeTitle }
            : {}),
          ...(rawLive.step !== undefined ? { step: rawLive.step } : {}),
          ...(rawLive.maxSteps !== undefined
            ? { maxSteps: rawLive.maxSteps }
            : {}),
          ...(rawLive.providerId ? { providerId: rawLive.providerId } : {}),
          ...(rawLive.activeSlots !== undefined
            ? { activeSlots: rawLive.activeSlots }
            : {}),
          ...(rawLive.queuedSlots !== undefined
            ? { queuedSlots: rawLive.queuedSlots }
            : {}),
          ...(rawLive.completedCount !== undefined
            ? { completedCount: rawLive.completedCount }
            : {}),
          ...(rawLive.failedCount !== undefined
            ? { failedCount: rawLive.failedCount }
            : {}),
          ...(rawLive.targetCount !== undefined
            ? { targetCount: rawLive.targetCount }
            : {}),
        }
      : undefined;

    const rawNeg =
      typeof task.generationOptions?.negativePrompt === "string"
        ? task.generationOptions.negativePrompt
        : "";
    const bounds = task.originalSelectionBounds ?? task.selectionBounds;
    const isComfy =
      inferredProviderId === "comfyui" ||
      task.modelId.startsWith("comfyui:") ||
      task.toolResult?.kind === "comfyui-outputs" ||
      task.checkpoint?.engine === "comfyui";

    const diagnostics = task.diagnostics ? { ...task.diagnostics } : undefined;
    if (diagnostics) {
      if (
        !diagnostics.outputWidth &&
        task.toolResult?.kind === "comfyui-outputs"
      ) {
        const firstOut = task.toolResult.outputs.find(
          (o) => typeof o.width === "number" && o.width > 0,
        );
        if (firstOut?.width) diagnostics.outputWidth = firstOut.width;
        if (firstOut?.height) diagnostics.outputHeight = firstOut.height;
      }
      if (
        !diagnostics.outputWidth &&
        task.toolResult?.kind === "layer-decomposition"
      ) {
        const firstLayer = task.toolResult.stack?.outputs?.[0];
        if (firstLayer?.width) diagnostics.outputWidth = firstLayer.width;
        if (firstLayer?.height) diagnostics.outputHeight = firstLayer.height;
      }
      if (!diagnostics.comfyPromptId && task.checkpoint?.engine === "comfyui") {
        diagnostics.comfyPromptId = task.checkpoint.taskId;
      }
      if (
        !diagnostics.providerSite &&
        task.checkpoint?.engine === "runninghub" &&
        (task.checkpoint.params?.site === "cn" ||
          task.checkpoint.params?.site === "intl")
      ) {
        diagnostics.providerSite = task.checkpoint.params.site;
      }
      if (!diagnostics.providerTaskId && task.checkpoint?.taskId) {
        diagnostics.providerTaskId = task.checkpoint.taskId;
      }
    }

    const windowStart = task.createdAt - 5_000;
    const windowEnd = (task.completedAt ?? Date.now()) + 15_000;
    const ringEntries = getDiagnosticEntries()
      .filter((entry) => {
        const ts = Date.parse(entry.ts);
        return Number.isFinite(ts) && ts >= windowStart && ts <= windowEnd;
      })
      .slice(-30);

    const result: TaskDiagnosticContextResult = {
      taskId: task.taskId,
      tabType: task.tabType,
      ...(task.attachCanvas !== undefined
        ? { attachCanvas: task.attachCanvas }
        : {}),
      modelId: task.modelId,
      ...(model?.name ? { modelName: model.name } : {}),
      providerId: inferredProviderId,
      ...(providerName ? { providerName } : {}),
      status: task.status,
      ...(task.stage ? { stage: task.stage } : {}),
      progress: task.progress,
      createdAt: task.createdAt,
      completedAt: task.completedAt,
      ...(task.interrupted ? { interrupted: true } : {}),
      hasCheckpoint: Boolean(task.checkpoint),
      ...(task.checkpoint
        ? { checkpointEngine: task.checkpoint.engine ?? "sdk" }
        : {}),
      targetCount: task.targetCount ?? 1,
      failedSubtasks: task.failedSubtasks ?? 0,
      resultCount: task.resultUrls.length,
      promptChars: typeof task.prompt === "string" ? task.prompt.length : 0,
      ...(rawNeg ? { negativePromptChars: rawNeg.length } : {}),
      safeParams: extractSafeTaskParams(task.generationOptions),
      ...(liveState ? { liveState } : {}),
      ...(task.toolResult?.kind ? { toolResultKind: task.toolResult.kind } : {}),
      errorMessage: sanitizeDiagnosticText(task.errorMessage || "", 800, true),
      ...(typeof task.documentWidth === "number"
        ? { documentWidth: task.documentWidth }
        : {}),
      ...(typeof task.documentHeight === "number"
        ? { documentHeight: task.documentHeight }
        : {}),
      ...(bounds
        ? {
            selectionWidth: Math.round(bounds.width),
            selectionHeight: Math.round(bounds.height),
          }
        : {}),
      ...(task.outputDestination
        ? { outputDestination: task.outputDestination }
        : {}),
      ...(task.outputAspectRatio
        ? { outputAspectRatio: task.outputAspectRatio }
        : {}),
      ...(task.maskMode ? { maskMode: task.maskMode } : {}),
      ...(Number.isFinite(task.feather) ? { feather: task.feather } : {}),
      hasTrace: Boolean(diagnostics && diagnostics.events.length > 0),
      ...(diagnostics ? { diagnostics } : {}),
      ...(isComfy ? { comfySummary: getLastComfyTelemetrySnapshot() } : {}),
      ...(ringEntries.length > 0 ? { ringEntries } : {}),
    };
    return result;
  },
};
