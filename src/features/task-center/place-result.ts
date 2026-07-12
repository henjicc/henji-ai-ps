import {
  placeImageToSelection,
  replaceLayerContent,
  layerExists,
  applyPlacementMask,
} from "../../photoshop/commands/layer";
import {
  useTaskStore,
  getActiveDocumentId,
  TASK_STATUS_COMPLETED,
  TASK_STATUS_RUNNING,
} from "../../store/task-store";
import type { RegistrationPlacementStatus, Task } from "../../store/task-store";
import {
  resolveRegistrationQuality,
  type RegistrationResult,
} from "../../core/registration";
import { autoAlignPlacedResult } from "./auto-align-result";
import {
  applyPhotometricAdjustment,
  deletePhotometricAdjustments,
} from "../../photoshop/commands/photometric";

interface PlacementPatch {
  layerId?: number | null;
  selectedUrl?: string | null;
  clearPendingPlacement?: boolean;
  registrationStatus?: RegistrationPlacementStatus | null;
  registrationResult?: RegistrationResult | null;
  photometricAdjustmentLayerIds?: number[];
}

/**
 * Place a result URL into the task's document/selection, replacing the existing
 * placed layer when re-selecting. Mirrors the original results.js behavior, but
 * targets the task's own document (no need to switch first).
 */
export async function placeResultForTask(
  task: Task,
  url: string,
  updatePlacement: (taskId: string, patch: PlacementPatch) => void,
): Promise<void> {
  const layerId = task.lastPlacedLayerId;
  const stillExists = layerId ? layerExists(layerId, task.documentId) : false;
  if (stillExists && url === task.currentSelectedUrl) return;

  if (task.tabType === "erase") {
    const newId = await placeImageToSelection(
      url,
      task.selectionBounds,
      task.prompt,
      task.feather,
      task.documentId,
      "none",
      task.eraseStencilLayerId,
    );
    updatePlacement(task.taskId, {
      layerId: newId,
      selectedUrl: url,
      clearPendingPlacement: true,
    });
    return;
  }

  const feather = task.maskMode === "selection" ? task.feather : 0;
  const shouldAutoAlign = Boolean(
    task.tabType === "edit" &&
    task.registrationReference &&
    task.selectionBounds,
  );
  const registrationProfile = resolveRegistrationQuality(
    task.registrationQuality,
  );

  let registrationStatus: RegistrationPlacementStatus | null = shouldAutoAlign
    ? "unavailable"
    : null;
  let registrationResult: RegistrationResult | null = null;
  let photometricAdjustmentLayerIds: number[] = [];
  const finalizeAlignedPlacement =
    shouldAutoAlign && task.registrationReference && task.selectionBounds
      ? async (placedLayerId: number) => {
          try {
            console.log("[Registration] Quality profile", {
              quality: registrationProfile.quality,
              frameMaxEdge: registrationProfile.frameMaxEdge,
              featureMaxEdge: registrationProfile.featureMaxEdge,
            });
            registrationResult = await autoAlignPlacedResult(
              task.documentId,
              placedLayerId,
              task.selectionBounds!,
              task.registrationReference!,
              {
                forceApplyResult: task.forceRegistrationResult,
                photometricScope: task.photometricCorrectionScope,
                featureMaxEdge: registrationProfile.featureMaxEdge,
                maxKeypoints: registrationProfile.maxKeypoints,
                ransacIterations: registrationProfile.ransacIterations,
                enableAnisotropicRefinement:
                  registrationProfile.enableAnisotropicRefinement,
                refinementSchedule: registrationProfile.refinementSchedule,
              },
            );
            registrationStatus = registrationResult
              ? registrationResult.success
                ? "applied"
                : "rejected"
              : "unavailable";
          } catch (error) {
            registrationStatus = "error";
            console.warn(
              "[Registration] Auto alignment failed; using legacy placement:",
              error,
            );
          }
          await applyPlacementMask(
            placedLayerId,
            task.selectionBounds!,
            feather,
            task.maskMode,
            task.documentId,
          );
          if (
            task.photometricCorrectionEnabled &&
            registrationResult?.success &&
            !registrationResult.diagnostics.forced &&
            registrationResult.diagnostics.captureStable !== false &&
            registrationResult.photometric?.accepted
          ) {
            try {
              const adjustmentLayerId = await applyPhotometricAdjustment(
                placedLayerId,
                registrationResult.photometric,
                task.documentId,
              );
              if (adjustmentLayerId != null) {
                photometricAdjustmentLayerIds = [adjustmentLayerId];
              }
              console.log("[Registration] Photometric correction", {
                applied: adjustmentLayerId != null,
                kind: registrationResult.photometric.kind,
                excludedFraction:
                  registrationResult.photometric.excludedFraction,
                validationImprovement:
                  registrationResult.photometric.validationImprovement,
              });
            } catch (error) {
              console.warn(
                "[Registration] Photometric adjustment unavailable:",
                error,
              );
            }
          }
        }
      : undefined;

  let newId: number | null;
  if (stillExists && layerId) {
    newId = await replaceLayerContent(
      layerId,
      url,
      task.selectionBounds,
      task.prompt,
      feather,
      task.documentId,
      shouldAutoAlign ? "none" : task.maskMode,
      shouldAutoAlign,
      finalizeAlignedPlacement,
    );
  } else {
    newId = await placeImageToSelection(
      url,
      task.selectionBounds,
      task.prompt,
      feather,
      task.documentId,
      shouldAutoAlign ? "none" : task.maskMode,
      undefined,
      shouldAutoAlign,
      finalizeAlignedPlacement,
    );
  }

  if (newId && task.photometricAdjustmentLayerIds.length) {
    try {
      await deletePhotometricAdjustments(
        task.photometricAdjustmentLayerIds,
        task.documentId,
      );
    } catch (error) {
      console.warn(
        "[Registration] Could not remove previous photometric adjustment:",
        error,
      );
    }
  }

  if (shouldAutoAlign && newId) {
    updatePlacement(task.taskId, {
      registrationStatus,
      registrationResult,
      photometricAdjustmentLayerIds,
    });
  }

  updatePlacement(task.taskId, {
    layerId: newId,
    selectedUrl: url,
    clearPendingPlacement: true,
  });
}

/**
 * 任务完成后，若当前激活文档仍是该任务所属文档，自动放置第一张结果。
 * 不满足条件时静默跳过，不抛错。
 */
export async function autoPlaceIfActive(taskId: string): Promise<void> {
  const store = useTaskStore.getState();
  const task = store.tasks[taskId];
  if (!task) return;
  if (task.status !== TASK_STATUS_COMPLETED) return;
  if (!task.resultUrls.length) return;
  if (getActiveDocumentId() !== task.documentId) return;

  // 同一文档还有其他任务在运行时，不自动放置，让用户从任务面板手动选择
  const otherRunning = Object.values(store.tasks).some(
    (t) =>
      t.taskId !== taskId &&
      t.documentId === task.documentId &&
      t.status === TASK_STATUS_RUNNING,
  );
  if (otherRunning) return;

  await placeResultForTask(task, task.resultUrls[0], store.updatePlacement);
}
