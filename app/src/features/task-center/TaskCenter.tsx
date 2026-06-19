import { Trash2, ArrowLeftRight } from "lucide-react";
import { app } from "../../photoshop/host";
import { ModelManager } from "../../core/models/model-manager";
import { t } from "../../i18n";
import { UXPIcon } from "../../shared/components/UXPIcon";
import {
  useTaskStore,
  getTasksSorted,
  activateDocument,
  TASK_STATUS_RUNNING,
  TASK_STATUS_COMPLETED,
  TASK_STATUS_FAILED,
  type TaskStatus,
} from "../../store/task-store";
import { placeResultForTask } from "./place-result";

const STATUS_KEY: Record<TaskStatus, string> = {
  running: "task_status_running",
  completed: "task_status_completed",
  failed: "task_status_failed",
  cancelled: "task_status_cancelled",
};

/** Cross-document task list: progress, results (place on click), switch, clear. */
export const TaskCenter = () => {
  const tasks = useTaskStore((s) => s.tasks);
  const activeDocumentId = useTaskStore((s) => s.activeDocumentId);
  const clearTask = useTaskStore((s) => s.clearTask);
  const cancelTask = useTaskStore((s) => s.cancelTask);
  const updatePlacement = useTaskStore((s) => s.updatePlacement);

  const list = getTasksSorted(tasks);
  if (list.length === 0) return null;

  const running = list.filter((x) => x.status === TASK_STATUS_RUNNING).length;
  const pending = list.filter(
    (x) => x.status === TASK_STATUS_COMPLETED && x.hasPendingPlacement,
  ).length;
  const summary =
    running > 0
      ? pending > 0
        ? t("task_summary_pending", { running, pending })
        : t("task_summary_running", { running })
      : t("task_summary_idle", { total: list.length });

  return (
    <div
      className="panel"
      style={{ borderTop: "1px solid var(--uxp-host-border-color)" }}
    >
      <sp-label>{summary}</sp-label>

      {list.map((task) => (
        <div
          key={task.taskId}
          style={{
            border: "1px solid var(--uxp-host-border-color)",
            borderRadius: "4px",
            padding: "8px",
          }}
        >
          <div
            style={{ display: "flex", justifyContent: "space-between", gap: "6px" }}
          >
            <sp-body>
              {t(STATUS_KEY[task.status])} ·{" "}
              {ModelManager.getModel(task.modelId)?.name || task.modelId}
            </sp-body>
            <span style={{ display: "inline-flex", gap: "10px" }}>
              {task.isOpen && task.documentId !== activeDocumentId && (
                <span
                  style={{ cursor: "pointer", display: "inline-flex" }}
                  title={t("btn_switch_document")}
                  onClick={() => activateDocument(task.documentId).catch(() => {})}
                >
                  <UXPIcon icon={ArrowLeftRight} size={14} />
                </span>
              )}
              <span
                style={{ cursor: "pointer", display: "inline-flex" }}
                title={t("btn_clear_task")}
                onClick={() => clearTask(task.taskId)}
              >
                <UXPIcon icon={Trash2} size={14} />
              </span>
            </span>
          </div>

          <sp-body style={{ opacity: 0.6, fontSize: "11px" }}>
            {task.documentName}
            {task.prompt ? ` · ${task.prompt.slice(0, 40)}` : ""}
          </sp-body>

          {task.status === TASK_STATUS_RUNNING && (
            <div
              style={{ display: "flex", alignItems: "center", gap: "8px", marginTop: "4px" }}
            >
              <div
                style={{
                  flex: 1,
                  height: "4px",
                  background: "#3a3a3a",
                  borderRadius: "2px",
                }}
              >
                <div
                  style={{
                    width: `${task.progress}%`,
                    height: "100%",
                    background: "#23db53",
                    borderRadius: "2px",
                  }}
                />
              </div>
              <sp-action-button onClick={() => cancelTask(task.taskId)}>
                {t("btn_cancel_generate")}
              </sp-action-button>
            </div>
          )}

          {task.status === TASK_STATUS_FAILED && task.errorMessage && (
            <sp-body style={{ color: "#e34850", fontSize: "11px" }}>
              {task.errorMessage}
            </sp-body>
          )}

          {task.status === TASK_STATUS_COMPLETED && task.resultUrls.length > 0 && (
            <div
              style={{ display: "flex", flexWrap: "wrap", gap: "4px", marginTop: "4px" }}
            >
              {task.resultUrls.map((url, i) => (
                <img
                  key={i}
                  src={url}
                  onClick={() =>
                    placeResultForTask(task, url, updatePlacement).catch((e) =>
                      app.showAlert(
                        t("error_place_failed") +
                          ": " +
                          (e instanceof Error ? e.message : String(e)),
                      ),
                    )
                  }
                  style={{
                    width: "54px",
                    height: "54px",
                    objectFit: "contain",
                    cursor: "pointer",
                    border:
                      url === task.currentSelectedUrl
                        ? "2px solid #2680eb"
                        : "2px solid transparent",
                  }}
                />
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
};
