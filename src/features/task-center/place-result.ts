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
  REGISTRATION_ROTATION_ENABLED,
  resolveRegistrationQuality,
  resizeRegistrationFrameToMaxEdge,
  type RegistrationResult,
} from "../../core/registration";
import { autoAlignPlacedResult } from "./auto-align-result";
import {
  applyPhotometricAdjustment,
  deletePhotometricAdjustments,
} from "../../photoshop/commands/photometric";
import {
  getCurrentPlacementSettings,
  placementSettingsKey,
} from "./placement-settings";
import { applyVerifiedSelectiveComposite } from "./selective-composite";

interface PlacementPatch {
  layerId?: number | null;
  selectedUrl?: string | null;
  clearPendingPlacement?: boolean;
  registrationStatus?: RegistrationPlacementStatus | null;
  registrationResult?: RegistrationResult | null;
  photometricAdjustmentLayerIds?: number[];
  lastPlacementSettingsKey?: string | null;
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
  const currentSettings =
    task.tabType === "edit" ? getCurrentPlacementSettings() : null;
  const currentSettingsKey = currentSettings
    ? placementSettingsKey(currentSettings)
    : null;
  if (
    stillExists &&
    url === task.currentSelectedUrl &&
    (!currentSettingsKey ||
      task.lastPlacementSettingsKey === currentSettingsKey)
  ) {
    return;
  }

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
    currentSettings?.registrationQuality,
  );
  const registrationReference = task.registrationReference
    ? resizeRegistrationFrameToMaxEdge(
        task.registrationReference,
        registrationProfile.frameMaxEdge,
      )
    : null;

  let registrationStatus: RegistrationPlacementStatus | null = shouldAutoAlign
    ? "unavailable"
    : null;
  let registrationResult: RegistrationResult | null = null;
  let photometricAdjustmentLayerIds: number[] = [];
  const finalizeAlignedPlacement =
    shouldAutoAlign && registrationReference && task.selectionBounds
      ? async (placedLayerId: number) => {
          try {
            console.log("[Registration] Placement settings", {
              source: "current-settings",
              quality: currentSettings!.registrationQuality,
              capturedQuality: task.registrationQuality,
              requestedFrameMaxEdge: registrationProfile.frameMaxEdge,
              storedReference: {
                width: task.registrationReference!.width,
                height: task.registrationReference!.height,
              },
              effectiveReference: {
                width: registrationReference.width,
                height: registrationReference.height,
              },
              referenceCapped:
                Math.max(
                  task.registrationReference!.width,
                  task.registrationReference!.height,
                ) < registrationProfile.frameMaxEdge,
              featureMaxEdge: registrationProfile.featureMaxEdge,
              rotationEnabled: REGISTRATION_ROTATION_ENABLED,
              postPlacementVerificationEnabled:
                currentSettings!.postPlacementVerificationEnabled,
              localDeformationAlignmentEnabled:
                currentSettings!.localDeformationAlignmentEnabled,
              selectiveCompositeEnabled:
                currentSettings!.selectiveCompositeEnabled,
              forceRegistrationResult: currentSettings!.forceRegistrationResult,
              photometricCorrectionEnabled:
                currentSettings!.photometricCorrectionEnabled,
              forcePhotometricCorrection:
                currentSettings!.forcePhotometricCorrection,
              photometricCorrectionScope:
                currentSettings!.photometricCorrectionScope,
            });
            registrationResult = await autoAlignPlacedResult(
              task.documentId,
              placedLayerId,
              task.selectionBounds!,
              registrationReference,
              {
                forceApplyResult: currentSettings!.forceRegistrationResult,
                verifyAfterApply:
                  currentSettings!.postPlacementVerificationEnabled,
                localDeformationEnabled:
                  currentSettings!.localDeformationAlignmentEnabled,
                selectiveCompositeEnabled:
                  currentSettings!.selectiveCompositeEnabled,
                photometricScope: currentSettings!.photometricCorrectionScope,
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
          let selectiveCompositeApplied = false;
          if (
            currentSettings!.selectiveCompositeEnabled &&
            registrationResult
          ) {
            try {
              const selective = await applyVerifiedSelectiveComposite(
                task.documentId,
                placedLayerId,
                task.selectionBounds!,
                registrationReference,
                registrationResult,
              );
              selectiveCompositeApplied = selective.applied;
            } catch (error) {
              console.warn(
                "[Registration] Selective composite unavailable:",
                error,
              );
            }
          }
          if (!selectiveCompositeApplied) {
            await applyPlacementMask(
              placedLayerId,
              task.selectionBounds!,
              feather,
              task.maskMode,
              task.documentId,
            );
          }
          if (currentSettings!.photometricCorrectionEnabled) {
            const photometric = registrationResult?.photometric;
            const skipReason = !registrationResult
              ? "registration-unavailable"
              : !registrationResult.success
                ? "geometry-rejected"
                : registrationResult.diagnostics.forced
                  ? "forced-geometry-is-not-safe-for-color-fitting"
                  : registrationResult.diagnostics.captureStable === false
                    ? "capture-unstable"
                    : !photometric
                      ? "photometric-model-unavailable"
                      : !photometric.accepted &&
                          !currentSettings!.forcePhotometricCorrection
                        ? (photometric.rejectionReason ??
                          "photometric-validation-rejected")
                        : null;
            if (skipReason) {
              console.log("[Registration] Photometric correction", {
                applied: false,
                reason: skipReason,
              });
            } else if (photometric) {
              try {
                const adjustmentLayerId = await applyPhotometricAdjustment(
                  placedLayerId,
                  photometric,
                  task.documentId,
                  currentSettings!.forcePhotometricCorrection,
                );
                if (adjustmentLayerId != null) {
                  photometricAdjustmentLayerIds = [adjustmentLayerId];
                }
                console.log("[Registration] Photometric correction", {
                  applied: adjustmentLayerId != null,
                  forced:
                    !photometric.accepted &&
                    currentSettings!.forcePhotometricCorrection,
                  kind: photometric.kind,
                  excludedFraction: photometric.excludedFraction,
                  validationImprovement: photometric.validationImprovement,
                });
              } catch (error) {
                console.warn(
                  "[Registration] Photometric adjustment unavailable:",
                  error,
                );
              }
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
    lastPlacementSettingsKey: newId ? currentSettingsKey : undefined,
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
