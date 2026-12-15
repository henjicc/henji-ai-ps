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
import { applyPhotometricAdjustment } from "../../photoshop/commands/photometric";
import {
  getCurrentPlacementSettings,
  placementSettingsKey,
} from "./placement-settings";
import {
  applyVerifiedSelectiveCompositeMask,
  detectVerifiedSelectiveComposite,
} from "./selective-composite";
import { isValidEraseRevealMask } from "../../tools/erase/geometry";

interface PlacementPatch {
  layerId?: number | null;
  selectedUrl?: string | null;
  clearPendingPlacement?: boolean;
  registrationStatus?: RegistrationPlacementStatus | null;
  registrationResult?: RegistrationResult | null;
  lastPlacementSettingsKey?: string | null;
  eraseStencilLayerId?: number | null;
}

const placementQueues = new Map<string, Promise<void>>();
const inFlightPlacements = new Map<
  string,
  { key: string; promise: Promise<void> }
>();

function placementRequestKey(task: Task, url: string): string {
  const settingsKey =
    task.tabType === "edit"
      ? placementSettingsKey(getCurrentPlacementSettings())
      : "";
  return `${url}\u0000${settingsKey}`;
}

/**
 * Place a result URL into the task's document/selection, replacing the existing
 * placed layer when re-selecting. Mirrors the original results.js behavior, but
 * targets the task's own document (no need to switch first).
 */
async function executeResultPlacement(
  task: Task,
  url: string,
  updatePlacement: (taskId: string, patch: PlacementPatch) => void,
): Promise<void> {
  if (!task.isOpen) throw new Error("Please associate this task with an open document first");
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
    if (!task.selectionBounds) {
      throw new Error("Erase placement bounds are missing");
    }
    const hasLiveStencil =
      task.eraseStencilLayerId != null &&
      layerExists(task.eraseStencilLayerId, task.documentId);
    const revealMask = isValidEraseRevealMask(task.eraseMask)
      ? task.eraseMask
      : null;
    if (!hasLiveStencil && !revealMask) {
      throw new Error(
        "Erase reveal mask is missing or corrupted; original document was not modified",
      );
    }
    const revealFromLayerId = hasLiveStencil ? task.eraseStencilLayerId : null;
    const newId =
      stillExists && layerId
        ? await replaceLayerContent(
            layerId,
            url,
            task.selectionBounds,
            task.prompt,
            task.feather,
            task.documentId,
            "none",
            false,
            undefined,
            {
              revealFromLayerId,
              revealMask,
              requireRevealMask: true,
            },
          )
        : await placeImageToSelection(
            url,
            task.selectionBounds,
            task.prompt,
            task.feather,
            task.documentId,
            "none",
            revealFromLayerId,
            false,
            undefined,
            {
              revealMask,
              requireRevealMask: true,
            },
          );
    if (newId == null) {
      throw new Error("Failed to place generated image");
    }
    updatePlacement(task.taskId, {
      layerId: newId,
      selectedUrl: url,
      clearPendingPlacement: true,
      ...(hasLiveStencil ? { eraseStencilLayerId: null } : {}),
    });
    return;
  }

  const feather =
    task.maskMode === "selection" || task.maskMode === "auto"
      ? task.feather
      : 0;
  const fallbackMaskMode =
    task.maskMode === "auto" ? "selection" : task.maskMode;
  const automaticMaskEnabled = task.maskMode === "auto";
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
  const finalizeAlignedPlacement =
    shouldAutoAlign && registrationReference && task.selectionBounds
      ? async (placedLayerId: number) => {
          try {
            console.log("[Registration] Placement settings", {
              quality: currentSettings!.registrationQuality,
              reference: `${registrationReference.width}x${registrationReference.height}`,
              enabled: [
                currentSettings!.localDeformationAlignmentEnabled
                  ? "local-warp"
                  : null,
                currentSettings!.postPlacementVerificationEnabled
                  ? "post-verify"
                  : null,
                automaticMaskEnabled ? "automatic-mask" : null,
                currentSettings!.photometricCorrectionEnabled
                  ? `photometric:${currentSettings!.photometricCorrectionScope}`
                  : null,
                currentSettings!.forceRegistrationResult
                  ? "force-geometry"
                  : null,
                currentSettings!.forcePhotometricCorrection
                  ? "force-photometric"
                  : null,
              ].filter(Boolean),
              rotationEnabled: REGISTRATION_ROTATION_ENABLED,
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
                automaticMaskEnabled,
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
          let automaticMask = null;
          if (automaticMaskEnabled && registrationResult) {
            try {
              automaticMask = await detectVerifiedSelectiveComposite(
                task.documentId,
                placedLayerId,
                task.selectionBounds!,
                registrationReference,
                registrationResult,
                feather,
              );
            } catch (error) {
              console.warn(
                "[Registration] Selective composite unavailable:",
                error,
              );
            }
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
                const applied = await applyPhotometricAdjustment(
                  placedLayerId,
                  photometric,
                  task.documentId,
                  currentSettings!.forcePhotometricCorrection,
                );
                console.log("[Registration] Photometric correction", {
                  applied,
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
          let automaticMaskApplied = false;
          if (automaticMask) {
            try {
              automaticMaskApplied = await applyVerifiedSelectiveCompositeMask(
                placedLayerId,
                task.selectionBounds!,
                automaticMask,
                task.documentId,
                feather,
              );
            } catch (error) {
              console.warn(
                "[Registration] Automatic mask write failed; using selection mask:",
                error,
              );
            }
          }
          if (!automaticMaskApplied) {
            await applyPlacementMask(
              placedLayerId,
              task.selectionBounds!,
              feather,
              fallbackMaskMode,
              task.documentId,
            );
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
      shouldAutoAlign ? "none" : fallbackMaskMode,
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
      shouldAutoAlign ? "none" : fallbackMaskMode,
      undefined,
      shouldAutoAlign,
      finalizeAlignedPlacement,
    );
  }
  if (newId == null) {
    throw new Error("Failed to place generated image");
  }

  if (shouldAutoAlign) {
    updatePlacement(task.taskId, {
      registrationStatus,
      registrationResult,
    });
  }

  updatePlacement(task.taskId, {
    layerId: newId,
    selectedUrl: url,
    clearPendingPlacement: true,
    lastPlacementSettingsKey: currentSettingsKey,
  });
}

/** Serialize placement per task so auto-place and rapid result clicks cannot
 * create competing layers from the same stale task snapshot. */
export function placeResultForTask(
  task: Task,
  url: string,
  updatePlacement: (taskId: string, patch: PlacementPatch) => void,
): Promise<void> {
  const requestKey = placementRequestKey(task, url);
  const active = inFlightPlacements.get(task.taskId);
  if (active && active.key === requestKey) {
    return active.promise;
  }

  const previous = placementQueues.get(task.taskId) ?? Promise.resolve();
  const queued = previous.catch(() => undefined).then(() => {
    const state = useTaskStore.getState?.();
    if (state && !state.tasks[task.taskId]) return;
    const current = state?.tasks[task.taskId] ?? task;
    return executeResultPlacement(current, url, updatePlacement);
  });
  const tracked = queued.finally(() => {
    if (inFlightPlacements.get(task.taskId)?.promise === tracked) {
      inFlightPlacements.delete(task.taskId);
    }
    if (placementQueues.get(task.taskId) === tracked) {
      placementQueues.delete(task.taskId);
    }
  });
  inFlightPlacements.set(task.taskId, { key: requestKey, promise: tracked });
  placementQueues.set(task.taskId, tracked);
  return tracked;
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
