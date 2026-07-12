import { X, ArrowLeftRight } from "lucide-react";
import { app } from "../../photoshop/host";
import { ModelManager } from "../../core/models/model-manager";
import { getEraseModel } from "../../models/erase";
import { deleteLayerIfExists } from "../../photoshop/commands/erase-mask";
import { t } from "../../i18n";
import { UXPIcon } from "../../shared/components/UXPIcon";
import {
  useTaskStore,
  getTasksSorted,
  activateDocument,
  TASK_STATUS_RUNNING,
  TASK_STATUS_COMPLETED,
  TASK_STATUS_FAILED,
  type Task,
  type TaskStatus,
} from "../../store/task-store";
import { placeResultForTask } from "./place-result";

function resolveModelName(task: Task): string {
  if (task.tabType === "erase") {
    return getEraseModel(task.modelId)?.name || task.modelId;
  }
  return ModelManager.getModel(task.modelId)?.name || task.modelId;
}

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

  return (
    <div
      className="panel"
      style={{ borderTop: "1px solid var(--uxp-host-border-color)" }}
    >
      {list.map((task) => (
        <div
          key={task.taskId}
          style={{
            border: "1px solid var(--uxp-host-border-color)",
            borderRadius: "4px",
            padding: "3px 6px",
            display: "flex",
            alignItems: "center",
            gap: "6px",
          }}
        >
          {/* status dot */}
          <span
            style={{
              width: 6,
              height: 6,
              borderRadius: "50%",
              flexShrink: 0,
              background:
                task.status === TASK_STATUS_RUNNING
                  ? "#23db53"
                  : task.status === TASK_STATUS_COMPLETED
                    ? "#2680eb"
                    : task.status === TASK_STATUS_FAILED
                      ? "#e34850"
                      : "#888",
            }}
          />

          {/* status · model */}
          <span
            style={{
              fontSize: "11px",
              flexShrink: 0,
              whiteSpace: "nowrap",
              color: "var(--uxp-host-text-color)",
            }}
          >
            {t(STATUS_KEY[task.status])} · {resolveModelName(task)}
          </span>

          {/* doc · prompt — truncates */}
          <span
            style={{
              fontSize: "11px",
              opacity: 0.6,
              flex: 1,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              minWidth: 0,
              color: "var(--uxp-host-text-color)",
            }}
          >
            {task.documentName}
            {task.prompt ? ` · ${task.prompt}` : ""}
          </span>

          {/* inline progress bar (running) */}
          {task.status === TASK_STATUS_RUNNING && (
            <div
              style={{
                width: 48,
                height: 3,
                background: "#3a3a3a",
                borderRadius: 2,
                flexShrink: 0,
              }}
            >
              <div
                style={{
                  width: `${task.progress}%`,
                  height: "100%",
                  background: "#23db53",
                  borderRadius: 2,
                }}
              />
            </div>
          )}

          {/* error message (failed) */}
          {task.status === TASK_STATUS_FAILED && task.errorMessage && (
            <span
              style={{
                fontSize: "11px",
                color: "#e34850",
                flexShrink: 0,
                maxWidth: 120,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {task.errorMessage}
            </span>
          )}

          {task.registrationStatus && task.registrationStatus !== "pending" && (
            <span
              title={
                task.registrationResult
                  ? JSON.stringify(task.registrationResult.diagnostics)
                  : task.registrationStatus
              }
              style={{
                fontSize: "10px",
                color:
                  task.registrationStatus === "applied" ? "#23db53" : "#e6a23c",
                flexShrink: 0,
                whiteSpace: "nowrap",
              }}
            >
              align {task.registrationStatus}
              {task.registrationResult?.success
                ? ` · ${task.registrationResult.diagnostics.acceptanceMode ?? "global"} ${task.registrationResult.confidence.toFixed(2)}`
                : ""}
            </span>
          )}

          {/* thumbnails (completed) */}
          {task.status === TASK_STATUS_COMPLETED &&
            task.resultUrls.length > 0 && (
              <div style={{ display: "flex", gap: "3px", flexShrink: 0 }}>
                {task.resultUrls.map((url, i) => (
                  <img
                    key={i}
                    src={url}
                    onClick={() =>
                      placeResultForTask(task, url, updatePlacement).catch(
                        (e) =>
                          app.showAlert(
                            t("error_place_failed") +
                              ": " +
                              (e instanceof Error ? e.message : String(e)),
                          ),
                      )
                    }
                    style={{
                      width: 28,
                      height: 28,
                      objectFit: "contain",
                      cursor: "pointer",
                      border:
                        url === task.currentSelectedUrl
                          ? "1px solid #2680eb"
                          : "1px solid transparent",
                    }}
                  />
                ))}
              </div>
            )}

          {/* switch document */}
          {task.isOpen && task.documentId !== activeDocumentId && (
            <span
              style={{
                cursor: "pointer",
                display: "inline-flex",
                flexShrink: 0,
              }}
              title={t("btn_switch_document")}
              onClick={() => activateDocument(task.documentId).catch(() => {})}
            >
              <UXPIcon icon={ArrowLeftRight} size={12} />
            </span>
          )}

          {/* dismiss: cancel+clear when running, clear otherwise */}
          <span
            style={{ cursor: "pointer", display: "inline-flex", flexShrink: 0 }}
            title={
              task.status === TASK_STATUS_RUNNING
                ? t("btn_cancel_generate")
                : t("btn_clear_task")
            }
            onClick={() => {
              if (task.status === TASK_STATUS_RUNNING) {
                cancelTask(task.taskId);
              }
              if (
                task.tabType === "erase" &&
                task.eraseStencilLayerId != null
              ) {
                deleteLayerIfExists(
                  task.eraseStencilLayerId,
                  task.documentId,
                ).catch(() => {});
              }
              clearTask(task.taskId);
            }}
          >
            <UXPIcon
              icon={X}
              size={12}
              color={
                task.status === TASK_STATUS_RUNNING ? "#e34850" : undefined
              }
            />
          </span>
        </div>
      ))}
    </div>
  );
};
