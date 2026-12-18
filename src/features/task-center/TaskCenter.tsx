import { useState, type KeyboardEvent } from "react";
import {
  ArrowLeftRight,
  ChevronRight,
  Copy,
  Download,
  ListChecks,
  X,
} from "lucide-react";
import { app } from "../../photoshop/host";
import { deleteLayerIfExists } from "../../photoshop/commands/erase-mask";
import { t } from "../../i18n";
import { UXPIcon } from "../../shared/components/UXPIcon";
import {
  useTaskStore,
  getTasksSorted,
  getTaskSummary,
  activateDocument,
  TASK_STATUS_RUNNING,
  TASK_STATUS_COMPLETED,
  TASK_STATUS_FAILED,
  type Task,
  type TaskStatus,
} from "../../store/task-store";
import { placeResultForTask } from "./place-result";
import { HistoryStatus } from "./HistoryStatus";
import { resumeGenerationTask } from "./generation-lifecycle";
import { placeToolTaskResult } from "./place-tool-result";
import { ensureTaskAssets } from "./task-assets";
import { saveTaskResult, copyTaskParameters } from "./result-actions";
import { TaskProgress } from "./TaskProgress";
import { taskErrorHint } from "./task-error";

type TaskFilter = "all" | "current";

const STATUS_KEY: Record<TaskStatus, string> = {
  running: "task_status_running",
  completed: "task_status_completed",
  failed: "task_status_failed",
  cancelled: "task_status_cancelled",
};

function resolveStatusLabel(task: Task): string {
  return t(STATUS_KEY[task.status]);
}

function taskSummaryText(tasks: Record<string, Task>): string {
  const summary = getTaskSummary(tasks);
  if (summary.running > 0) {
    return t("task_summary_running", { count: summary.running });
  }
  return t("task_summary_completed", { count: summary.completed });
}

function TaskRow({ task }: { task: Task }) {
  const [loadingAssets, setLoadingAssets] = useState(false);
  const activeDocumentId = useTaskStore((s) => s.activeDocumentId);
  const clearTask = useTaskStore((s) => s.clearTask);
  const cancelTask = useTaskStore((s) => s.cancelTask);
  const updatePlacement = useTaskStore((s) => s.updatePlacement);

  const dismiss = () => {
    const discardEraseStencil = () => {
      if (task.tabType === "erase" && task.eraseStencilLayerId != null) {
        deleteLayerIfExists(task.eraseStencilLayerId, task.documentId).catch(
          () => {},
        );
      }
    };
    if (task.status === TASK_STATUS_RUNNING) {
      cancelTask(task.taskId);
      discardEraseStencil();
      return;
    }
    discardEraseStencil();
    clearTask(task.taskId);
  };

  const runActionWithKeyboard = (
    event: KeyboardEvent<HTMLSpanElement>,
    action: () => void,
  ) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    action();
  };

  const hasSecondaryActions = Boolean(
    (task.checkpoint && task.status !== TASK_STATUS_RUNNING) ||
      (!task.isOpen && task.status !== TASK_STATUS_RUNNING) ||
      (task.deferredHistory && task.resultUrls.length > 0),
  );

  const copyParams = () => {
    void copyTaskParameters(task.taskId).catch((error) =>
      app.showAlert(String(error)),
    );
  };

  return (
    <article className="task-item">
      <div className="task-item-heading">
        <div className="task-item-title-wrap">
          <div className="task-item-title">
            <span className={`task-status-label task-status-${task.status}`}>
              {resolveStatusLabel(task)}
            </span>
            {task.prompt && (
              <span className="task-inline-prompt"> · {task.prompt}</span>
            )}
          </div>
        </div>
        <div className="task-item-actions">
          <span
            className="task-icon-button"
            role="button"
            tabIndex={0}
            title={t("task_copy_parameters")}
            onClick={copyParams}
            onKeyDown={(event) => runActionWithKeyboard(event, copyParams)}
          >
            <UXPIcon icon={Copy} size={13} />
          </span>
          {task.isOpen && task.documentId !== activeDocumentId && (
            <span
              className="task-icon-button"
              role="button"
              tabIndex={0}
              title={t("btn_switch_document")}
              onClick={() =>
                activateDocument(task.documentId).catch((error) =>
                  app.showAlert(
                    `${t("error_switch_document_failed")}: ${error instanceof Error ? error.message : String(error)}`,
                  ),
                )
              }
              onKeyDown={(event) =>
                runActionWithKeyboard(event, () => {
                  void activateDocument(task.documentId).catch((error) =>
                    app.showAlert(
                      `${t("error_switch_document_failed")}: ${error instanceof Error ? error.message : String(error)}`,
                    ),
                  );
                })
              }
            >
              <UXPIcon icon={ArrowLeftRight} size={13} />
            </span>
          )}
          <span
            className={`task-icon-button${task.status === TASK_STATUS_RUNNING ? " task-icon-danger" : ""}`}
            role="button"
            tabIndex={0}
            title={
              task.status === TASK_STATUS_RUNNING
                ? t("btn_cancel_generate")
                : t("btn_clear_task")
            }
            onClick={dismiss}
            onKeyDown={(event) => runActionWithKeyboard(event, dismiss)}
          >
            <UXPIcon icon={X} size={13} />
          </span>
        </div>
      </div>

      {task.status === TASK_STATUS_RUNNING && <TaskProgress task={task} />}

      {task.status === TASK_STATUS_FAILED && task.errorMessage && (
        <div className="task-error">
          <div>{task.errorMessage}</div>
          <div className="task-error-hint">
            {t(taskErrorHint(task.errorMessage))}
          </div>
        </div>
      )}
      {task.interrupted && (
        <div className="task-interrupted-note">
          {t(
            task.checkpoint
              ? "task_interrupted_query"
              : "task_interrupted_unknown",
          )}
        </div>
      )}
      {hasSecondaryActions && (
        <div className="task-item-action-row">
          {task.checkpoint && task.status !== TASK_STATUS_RUNNING && (
            <sp-action-button
              size="s"
              onClick={() =>
                void resumeGenerationTask(task.taskId).catch((error) =>
                  app.showAlert(String(error)),
                )
              }
            >
              {t("task_resume_query")}
            </sp-action-button>
          )}
          {!task.isOpen && task.status !== TASK_STATUS_RUNNING && (
            <sp-action-button
              size="s"
              disabled={activeDocumentId == null}
              onClick={() => {
                if (activeDocumentId == null) return;
                try {
                  useTaskStore
                    .getState()
                    .bindTaskToDocument(task.taskId, activeDocumentId);
                } catch (error) {
                  void app.showAlert(
                    error instanceof Error ? error.message : String(error),
                  );
                }
              }}
            >
              {t("task_bind_current")}
            </sp-action-button>
          )}
          {task.deferredHistory && task.resultUrls.length > 0 && (
            <sp-action-button
              size="s"
              disabled={loadingAssets}
              onClick={() => {
                setLoadingAssets(true);
                void ensureTaskAssets(task.taskId)
                  .catch((error) => app.showAlert(String(error)))
                  .finally(() => setLoadingAssets(false));
              }}
            >
              {t("task_load_results")}
            </sp-action-button>
          )}
        </div>
      )}
      {!task.deferredHistory &&
        task.status === TASK_STATUS_COMPLETED &&
        task.resultUrls.length > 0 && (
          <>
            {task.toolResult && (
              <div className="task-item-action-row">
                <sp-action-button
                  size="s"
                  disabled={
                    task.toolResult.kind === "comfyui-outputs" && !task.isOpen
                  }
                  onClick={() =>
                    void placeToolTaskResult(
                      task.taskId,
                      task.toolResult?.kind === "upscale"
                        ? "new-document"
                        : undefined,
                    ).catch((error) => app.showAlert(String(error)))
                  }
                >
                  {t(
                    task.toolResult.kind === "upscale"
                      ? "upscale_new_document"
                      : task.toolResult.kind === "comfyui-outputs"
                        ? "comfy_place_outputs"
                        : "task_import_layers",
                  )}
                </sp-action-button>
                {task.toolResult.kind === "upscale" && (
                  <sp-action-button
                    size="s"
                    disabled={!task.isOpen}
                    onClick={() =>
                      void placeToolTaskResult(
                        task.taskId,
                        "fit-original",
                      ).catch((error) => app.showAlert(String(error)))
                    }
                  >
                    {t("upscale_fit_original")}
                  </sp-action-button>
                )}
              </div>
            )}
            <div className="task-results">
              {task.resultUrls.map((url, index) => (
                <div className="task-result-card" key={url + index}>
                  <img
                    src={url}
                    alt={t("task_result_alt", { index: index + 1 })}
                    className={
                      "task-result-thumbnail" +
                      (url === task.currentSelectedUrl ? " selected" : "")
                    }
                    onClick={() =>
                      (task.toolResult
                        ? placeToolTaskResult(task.taskId)
                        : placeResultForTask(task, url, updatePlacement)
                      ).catch((error) =>
                        app.showAlert(
                          `${t("error_place_failed")}: ${error instanceof Error ? error.message : String(error)}`,
                        ),
                      )
                    }
                  />
                  {url && (
                    <span
                      className="task-icon-button task-result-save"
                      role="button"
                      tabIndex={0}
                      title={t("task_save_result")}
                      onClick={() =>
                        void saveTaskResult(task.taskId, index).catch((error) =>
                          app.showAlert(String(error)),
                        )
                      }
                      onKeyDown={(event) =>
                        runActionWithKeyboard(event, () => {
                          void saveTaskResult(task.taskId, index).catch(
                            (error) => app.showAlert(String(error)),
                          );
                        })
                      }
                    >
                      <UXPIcon icon={Download} size={12} />
                    </span>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
    </article>
  );
}

function groupTasks(tasks: Task[], activeDocumentId: number | null): Task[][] {
  const groups = new Map<number, Task[]>();
  tasks.forEach((task) => {
    groups.set(task.documentId, [...(groups.get(task.documentId) ?? []), task]);
  });
  return [...groups.values()].sort((a, b) => {
    if (a[0]?.documentId === activeDocumentId) return -1;
    if (b[0]?.documentId === activeDocumentId) return 1;
    return (b[0]?.createdAt ?? 0) - (a[0]?.createdAt ?? 0);
  });
}

/** Full cross-document task manager, rendered in its own UXP panel. */
export function TaskCenter() {
  const [filter, setFilter] = useState<TaskFilter>("all");
  const tasks = useTaskStore((s) => s.tasks);
  const activeDocumentId = useTaskStore((s) => s.activeDocumentId);
  const list = getTasksSorted(tasks);
  const visible =
    filter === "current"
      ? list.filter((task) => task.documentId === activeDocumentId)
      : list;
  const groups = groupTasks(visible, activeDocumentId);
  const selectFilterWithKeyboard = (
    event: KeyboardEvent<HTMLDivElement>,
    nextFilter: TaskFilter,
  ) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    setFilter(nextFilter);
  };

  return (
    <section className="task-center-panel-root">
      <nav
        className="tab-header task-filter"
        role="tablist"
        aria-label={t("task_filter_label")}
      >
        <div
          className={`sp-tab task-filter-tab${filter === "all" ? " selected" : ""}`}
          role="tab"
          tabIndex={0}
          aria-selected={filter === "all"}
          onClick={() => setFilter("all")}
          onKeyDown={(event) => selectFilterWithKeyboard(event, "all")}
        >
          <sp-label>{t("task_filter_all")}</sp-label>
        </div>
        <div
          className={`sp-tab task-filter-tab${filter === "current" ? " selected" : ""}`}
          role="tab"
          tabIndex={activeDocumentId == null ? -1 : 0}
          aria-selected={filter === "current"}
          aria-disabled={activeDocumentId == null}
          onClick={() => {
            if (activeDocumentId != null) setFilter("current");
          }}
          onKeyDown={(event) => {
            if (activeDocumentId != null) {
              selectFilterWithKeyboard(event, "current");
            }
          }}
        >
          <sp-label>{t("task_filter_current")}</sp-label>
        </div>
      </nav>
      <HistoryStatus />

      <div className="task-center-scroll">
        {groups.length === 0 ? (
          <div className="task-empty-state">
            <UXPIcon icon={ListChecks} size={24} color="#8d8d8d" />
            <div className="task-empty-title">{t("task_empty_title")}</div>
            <div className="task-empty-desc">{t("task_empty_description")}</div>
          </div>
        ) : (
          groups.map((group) => (
            <section className="task-document-group" key={group[0].documentId}>
              <div
                className={`task-document-heading${group[0].documentId === activeDocumentId ? " current" : ""}`}
              >
                <span>{group[0].documentName}</span>
                {group[0].documentId !== activeDocumentId && (
                  <span>
                    {group[0].isOpen
                      ? t("task_document_open")
                      : t("task_status_doc_closed")}
                  </span>
                )}
              </div>
              <div className="task-document-list">
                {group.map((task) => (
                  <TaskRow key={task.taskId} task={task} />
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </section>
  );
}

/** Fixed-height summary in the creation panel. */
export function TaskStatusBar({ onOpen }: { onOpen: () => void }) {
  const tasks = useTaskStore((s) => s.tasks);
  if (Object.keys(tasks).length === 0) return null;

  return (
    <button
      className="task-status-bar"
      title={t("task_quick_view_hint")}
      onClick={onOpen}
    >
      <UXPIcon icon={ListChecks} size={14} />
      <span className="task-status-summary">{taskSummaryText(tasks)}</span>
      <span className="task-status-separator" aria-hidden="true">
        ·
      </span>
      <span className="task-status-action">{t("task_open_hint")}</span>
      <UXPIcon icon={ChevronRight} size={13} />
    </button>
  );
}
