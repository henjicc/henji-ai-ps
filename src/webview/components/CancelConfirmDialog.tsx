import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import type { CancelManyTasksRpcResult } from "../../webview-bridge/protocol";
import { rpc, showToast } from "../../webview-bridge/client";
import { t } from "../../i18n";
import { PsButton } from "./ui";

export interface CancelConfirmDialogProps {
  open: boolean;
  taskIds: string[];
  onClose: () => void;
}

export function CancelConfirmDialog({
  open,
  taskIds,
  onClose,
}: CancelConfirmDialogProps) {
  const titleId = useId();
  const [cancelling, setCancelling] = useState(false);

  // Auto-dismiss if all targeted tasks finish before the user confirms.
  useEffect(() => {
    if (open && taskIds.length === 0 && !cancelling) {
      onClose();
    }
  }, [cancelling, onClose, open, taskIds.length]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || cancelling) return;
      if (document.querySelector(".ps-lightbox-backdrop")) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cancelling, onClose, open]);

  if (!open || taskIds.length === 0) return null;

  const message =
    taskIds.length === 1
      ? t("dialog_cancel_tasks_single")
      : t("dialog_cancel_tasks_multi", { count: taskIds.length });

  const handleConfirm = async () => {
    if (cancelling || taskIds.length === 0) return;
    setCancelling(true);
    try {
      await rpc<CancelManyTasksRpcResult>("tasks.cancelMany", { taskIds });
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : String(error),
        "error",
      );
    } finally {
      setCancelling(false);
      onClose();
    }
  };

  return createPortal(
    <div
      className="ps-dialog-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={() => {
        if (!cancelling) onClose();
      }}
    >
      <div
        className="ps-dialog-card"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="ps-dialog-title" id={titleId}>
          {t("dialog_cancel_tasks_title")}
        </div>
        <div className="ps-dialog-body">{message}</div>
        <div className="ps-dialog-actions">
          <PsButton
            variant="secondary"
            size="sm"
            disabled={cancelling}
            onClick={onClose}
          >
            {t("btn_keep_running")}
          </PsButton>
          <PsButton
            variant="danger"
            size="sm"
            disabled={cancelling}
            onClick={() => void handleConfirm()}
          >
            {t("btn_confirm_cancel_tasks")}
          </PsButton>
        </div>
      </div>
    </div>,
    document.body,
  );
}
