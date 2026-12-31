import { psCaptureMutex } from "../../../core/use-cases/run-generation";
import {
  cancelErase,
  cancelSelectionAdjustment,
  confirmErase,
  confirmSelectionAdjustment,
  enterEraseDrawing,
  startSelectionAdjustment,
} from "../../../features/tools/erase/use-cases/run-image-erase";
import { t } from "../../../i18n";
import { sanitizeLogValue } from "../../../infrastructure/ai-sdk/logger";
import { setEraseModelId } from "../../../infrastructure/storage";
import { getEraseModels } from "../../../models/erase";
import { applySelectionAdjustment } from "../../../photoshop/commands/erase-mask";
import { useEraseStore } from "../../../store/erase-store";
import { useTaskStore } from "../../../store/task-store";
import type {
  EraseConfirmDrawingRpcArgs,
  EraseConfirmRpcResult,
  EraseConfirmSelectionRpcArgs,
} from "../../protocol";
import { emitToast } from "../connection";
import {
  notifyCanvasStateChanged,
  scheduleSnapshotBroadcast,
} from "../snapshot";
import type { RpcHandlers } from "./types";

export const eraseRpcHandlers: RpcHandlers = {
  "erase.setModelId": async (args) => {
    const requestedId = String(args?.modelId ?? "");
    const available = getEraseModels();
    if (!requestedId || !available.some((m) => m.id === requestedId)) {
      return null;
    }
    setEraseModelId(requestedId);
    scheduleSnapshotBroadcast();
    return null;
  },
  "erase.startDrawing": async (args) => {
    await enterEraseDrawing(
      String(args?.modelId ?? ""),
      (args?.options ?? {}) as Record<string, string>,
    );
    return null;
  },
  "erase.startSelectionAdjust": async (args) => {
    await startSelectionAdjustment(
      String(args?.modelId ?? ""),
      (args?.options ?? {}) as Record<string, string>,
    );
    return null;
  },
  "erase.adjustSelection": async (args) => {
    const s = useEraseStore.getState();
    if (s.baseStencilLayerId == null || s.documentId == null) return null;
    const target =
      s.documentWidth != null && s.documentHeight != null
        ? {
            documentId: s.documentId,
            width: s.documentWidth,
            height: s.documentHeight,
          }
        : s.documentId;
    await applySelectionAdjustment(
      s.baseStencilLayerId,
      Number(args?.size ?? 0),
      Number(args?.smooth ?? 0),
      target,
    );
    return null;
  },
  "erase.confirmDrawing": async (args) => {
    const input = (args ?? {}) as EraseConfirmDrawingRpcArgs;
    let createdTaskId: string | null = null;
    let readySettled = false;
    let resolveReady!: (value: EraseConfirmRpcResult) => void;
    let rejectReady!: (reason?: unknown) => void;
    const readyPromise = new Promise<EraseConfirmRpcResult>(
      (resolve, reject) => {
        resolveReady = (value) => {
          if (readySettled) return;
          readySettled = true;
          resolve(value);
        };
        rejectReady = (reason) => {
          if (readySettled) return;
          readySettled = true;
          reject(reason);
        };
      },
    );

    const detachedErase = confirmErase({
      count: input.count,
      captureMutex: psCaptureMutex,
      onTaskCreated: (taskId) => {
        createdTaskId = taskId;
      },
      onCaptureComplete: () => {
        resolveReady({ taskId: createdTaskId });
      },
      onGenerationError: (msg) => {
        emitToast(`${t("error_erase_failed")}: ${msg}`, "error");
      },
      onPlacementError: (msg) => {
        emitToast(`${t("error_place_failed")}: ${msg}`, "error");
      },
    });

    void detachedErase
      .then(() => {
        resolveReady({ taskId: createdTaskId });
      })
      .catch((error) => {
        if (!readySettled) {
          rejectReady(error);
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        console.error(
          "[Erase]",
          sanitizeLogValue({ taskId: createdTaskId, error }),
        );
        if (createdTaskId) {
          useTaskStore.getState().failTask(createdTaskId, msg);
        }
        emitToast(`${t("error_erase_failed")}: ${msg}`, "error");
      })
      .finally(() => {
        notifyCanvasStateChanged();
      });

    return await readyPromise;
  },
  "erase.cancelDrawing": async () => {
    await cancelErase();
    return null;
  },
  "erase.confirmSelectionAdjust": async (args) => {
    const input = (args ?? {}) as EraseConfirmSelectionRpcArgs;
    let createdTaskId: string | null = null;
    let readySettled = false;
    let resolveReady!: (value: EraseConfirmRpcResult) => void;
    let rejectReady!: (reason?: unknown) => void;
    const readyPromise = new Promise<EraseConfirmRpcResult>(
      (resolve, reject) => {
        resolveReady = (value) => {
          if (readySettled) return;
          readySettled = true;
          resolve(value);
        };
        rejectReady = (reason) => {
          if (readySettled) return;
          readySettled = true;
          reject(reason);
        };
      },
    );

    const detachedErase = confirmSelectionAdjustment({
      count: input.count,
      captureMutex: psCaptureMutex,
      onTaskCreated: (taskId) => {
        createdTaskId = taskId;
      },
      onCaptureComplete: () => {
        resolveReady({ taskId: createdTaskId });
      },
      onGenerationError: (msg) => {
        emitToast(`${t("error_erase_failed")}: ${msg}`, "error");
      },
      onPlacementError: (msg) => {
        emitToast(`${t("error_place_failed")}: ${msg}`, "error");
      },
    });

    void detachedErase
      .then(() => {
        resolveReady({ taskId: createdTaskId });
      })
      .catch((error) => {
        if (!readySettled) {
          rejectReady(error);
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        console.error(
          "[Erase]",
          sanitizeLogValue({ taskId: createdTaskId, error }),
        );
        if (createdTaskId) {
          useTaskStore.getState().failTask(createdTaskId, msg);
        }
        emitToast(`${t("error_erase_failed")}: ${msg}`, "error");
      })
      .finally(() => {
        notifyCanvasStateChanged();
      });

    return await readyPromise;
  },
  "erase.cancelSelectionAdjust": async () => {
    await cancelSelectionAdjustment();
    return null;
  },
};
