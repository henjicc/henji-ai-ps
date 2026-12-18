import { useEffect, useRef, useState } from "react";
import {
  ArrowLeftRight,
  ChevronRight,
  Copy,
  CornerUpLeft,
  Download,
  Eye,
  ListChecks,
  Maximize2,
  X,
} from "lucide-react";
import { t } from "../../i18n";
import { taskErrorHint } from "../../features/task-center/task-error";
import type { TaskStatus } from "../../store/task-store";
import type {
  HostSnapshot,
  SerializedTask,
} from "../../webview-bridge/protocol";
import { rpc, showToast, useHostBridge } from "../../webview-bridge/client";
import { PsButton, PsLightbox, PsToastHost } from "../components/ui";

const STATUS_KEY: Record<TaskStatus, string> = {
  running: "task_status_running",
  completed: "task_status_completed",
  failed: "task_status_failed",
  cancelled: "task_status_cancelled",
};

function TaskProgressView({ task }: { task: SerializedTask }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);

  const elapsed = Math.max(0, Math.floor((now - task.createdAt) / 1000));
  const est = Math.max(10, task.estimatedSeconds || 60);
  const progress =
    task.stage === "capture"
      ? 5
      : Math.min(95, Math.max(task.progress, Math.round((elapsed / est) * 90)));

  return (
    <div className="ps-progress-row">
      <div className="ps-progress-track">
        <div className="ps-progress-fill" style={{ width: `${progress}%` }} />
      </div>
      <span>{progress}%</span>
    </div>
  );
}

function TaskRowView({
  task,
  activeDocumentId,
  onOpenPreview,
}: {
  task: SerializedTask;
  activeDocumentId: number | null;
  onOpenPreview: (task: SerializedTask, index: number) => void;
}) {
  const [loadingAssets, setLoadingAssets] = useState(false);
  const [comparing, setComparing] = useState(false);
  const comparingRef = useRef(false);

  const endCompare = () => {
    if (!comparingRef.current) return;
    comparingRef.current = false;
    setComparing(false);
    void rpc("tasks.setResultVisible", {
      taskId: task.taskId,
      visible: true,
    }).catch(() => {});
  };

  useEffect(
    () => () => endCompare(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const safeCall = (method: string, args?: unknown, errorPrefix?: string) => {
    void rpc(method, args).catch((error) => {
      const msg = error instanceof Error ? error.message : String(error);
      showToast(errorPrefix ? `${errorPrefix}: ${msg}` : msg, "error");
    });
  };

  const hasSecondaryActions = Boolean(
    (task.hasCheckpoint && task.status !== "running") ||
      (!task.isOpen && task.status !== "running") ||
      (task.deferredHistory && task.resultUrls.length > 0),
  );

  return (
    <article className="ps-task-item">
      <div className="ps-task-header">
        <div className="ps-task-title">
          <span className={`ps-task-status-${task.status}`}>
            {t(STATUS_KEY[task.status])}
          </span>
          {task.prompt && (
            <span className="ps-task-prompt"> · {task.prompt}</span>
          )}
        </div>
        <div className="ps-task-actions">
          {task.hasPlacedLayer && task.isOpen && task.status === "completed" && (
            <button
              type="button"
              className={`ps-btn ps-btn-quiet${comparing ? " ps-btn-compare-active" : ""}`}
              title={t("task_hold_compare")}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                comparingRef.current = true;
                setComparing(true);
                void rpc("tasks.setResultVisible", {
                  taskId: task.taskId,
                  visible: false,
                }).catch(() => {
                  comparingRef.current = false;
                  setComparing(false);
                });
              }}
              onPointerUp={(e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
                endCompare();
                e.currentTarget.blur();
              }}
              onPointerCancel={endCompare}
              onLostPointerCapture={endCompare}
            >
              <Eye size={13} />
            </button>
          )}
          {(task.tabType === "edit" || task.tabType === "generate") && (
            <PsButton
              variant="quiet"
              title={t("task_apply_parameters")}
              onClick={() =>
                safeCall("tasks.applyParameters", { taskId: task.taskId })
              }
            >
              <CornerUpLeft size={13} />
            </PsButton>
          )}
          <PsButton
            variant="quiet"
            title={t("task_copy_parameters")}
            onClick={() =>
              safeCall("tasks.copyParameters", { taskId: task.taskId })
            }
          >
            <Copy size={13} />
          </PsButton>
          {task.isOpen && task.documentId !== activeDocumentId && (
            <PsButton
              variant="quiet"
              title={t("btn_switch_document")}
              onClick={() =>
                safeCall(
                  "tasks.switchDocument",
                  { documentId: task.documentId },
                  t("error_switch_document_failed"),
                )
              }
            >
              <ArrowLeftRight size={13} />
            </PsButton>
          )}
          <PsButton
            variant="quiet"
            className={
              task.status === "running" ? "ps-btn-danger-icon" : ""
            }
            title={
              task.status === "running"
                ? t("btn_cancel_generate")
                : t("btn_clear_task")
            }
            onClick={() => safeCall("tasks.dismiss", { taskId: task.taskId })}
          >
            <X size={13} />
          </PsButton>
        </div>
      </div>

      {task.status === "running" && <TaskProgressView task={task} />}

      {task.status === "failed" && task.errorMessage && (
        <div className="ps-task-error">
          <div>{task.errorMessage}</div>
          <div className="ps-task-error-hint">
            {t(taskErrorHint(task.errorMessage))}
          </div>
        </div>
      )}

      {task.interrupted && (
        <p className="ps-hint" style={{ marginTop: "6px" }}>
          {t(
            task.hasCheckpoint
              ? "task_interrupted_query"
              : "task_interrupted_unknown",
          )}
        </p>
      )}

      {hasSecondaryActions && (
        <div className="ps-task-action-row">
          {task.hasCheckpoint && task.status !== "running" && (
            <PsButton
              variant="secondary"
              size="sm"
              onClick={() => safeCall("tasks.resume", { taskId: task.taskId })}
            >
              {t("task_resume_query")}
            </PsButton>
          )}
          {!task.isOpen && task.status !== "running" && (
            <PsButton
              variant="secondary"
              size="sm"
              disabled={activeDocumentId == null}
              onClick={() =>
                safeCall("tasks.bindToCurrent", { taskId: task.taskId })
              }
            >
              {t("task_bind_current")}
            </PsButton>
          )}
          {task.deferredHistory && task.resultUrls.length > 0 && (
            <PsButton
              variant="secondary"
              size="sm"
              disabled={loadingAssets}
              onClick={() => {
                setLoadingAssets(true);
                void rpc("tasks.loadAssets", { taskId: task.taskId })
                  .catch((error) =>
                    showToast(
                      error instanceof Error ? error.message : String(error),
                      "error",
                    ),
                  )
                  .finally(() => setLoadingAssets(false));
              }}
            >
              {t("task_load_results")}
            </PsButton>
          )}
        </div>
      )}

      {!task.deferredHistory &&
        task.status === "completed" &&
        task.resultUrls.length > 0 && (
          <>
            {task.toolResultKind && (
              <div className="ps-task-action-row">
                <PsButton
                  variant="secondary"
                  size="sm"
                  disabled={
                    task.toolResultKind === "comfyui-outputs" && !task.isOpen
                  }
                  onClick={() =>
                    safeCall("tasks.placeToolResult", {
                      taskId: task.taskId,
                      destination:
                        task.toolResultKind === "upscale"
                          ? "new-document"
                          : undefined,
                    })
                  }
                >
                  {t(
                    task.toolResultKind === "upscale"
                      ? "upscale_new_document"
                      : task.toolResultKind === "comfyui-outputs"
                        ? "comfy_place_outputs"
                        : "task_import_layers",
                  )}
                </PsButton>
                {task.toolResultKind === "upscale" && (
                  <PsButton
                    variant="secondary"
                    size="sm"
                    disabled={!task.isOpen}
                    onClick={() =>
                      safeCall("tasks.placeToolResult", {
                        taskId: task.taskId,
                        destination: "fit-original",
                      })
                    }
                  >
                    {t("upscale_fit_original")}
                  </PsButton>
                )}
              </div>
            )}

            <div className="ps-task-results">
              {task.resultUrls.map((url, index) => (
                <div className="ps-task-thumb-card" key={`${task.taskId}_${index}`}>
                  <div className="ps-task-thumb-wrap">
                    <img
                      src={url}
                      alt={t("task_result_alt", { index: index + 1 })}
                      className={`ps-task-thumb${index === task.currentSelectedIndex ? " selected" : ""}`}
                      onClick={() =>
                        task.toolResultKind
                          ? safeCall(
                              "tasks.placeToolResult",
                              { taskId: task.taskId },
                              t("error_place_failed"),
                            )
                          : safeCall(
                              "tasks.placeResult",
                              { taskId: task.taskId, urlIndex: index },
                              t("error_place_failed"),
                            )
                      }
                      onDoubleClick={() => {
                        if (url) onOpenPreview(task, index);
                      }}
                    />
                    {url && (
                      <button
                        type="button"
                        className="ps-task-thumb-zoom"
                        title={t("task_preview_result")}
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenPreview(task, index);
                        }}
                      >
                        <Maximize2 size={10} />
                      </button>
                    )}
                  </div>
                  {url && (
                    <PsButton
                      variant="quiet"
                      title={t("task_save_result")}
                      onClick={() =>
                        safeCall("tasks.saveResult", {
                          taskId: task.taskId,
                          index,
                        })
                      }
                    >
                      <Download size={12} />
                    </PsButton>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
    </article>
  );
}

function groupTasks(
  tasks: SerializedTask[],
  activeDocumentId: number | null,
): SerializedTask[][] {
  const groups = new Map<number, SerializedTask[]>();
  for (const task of tasks) {
    const list = groups.get(task.documentId) ?? [];
    list.push(task);
    groups.set(task.documentId, list);
  }
  return [...groups.values()].sort((a, b) => {
    if (a[0]?.documentId === activeDocumentId) return -1;
    if (b[0]?.documentId === activeDocumentId) return 1;
    return (b[0]?.createdAt ?? 0) - (a[0]?.createdAt ?? 0);
  });
}

export function TaskCenterApp() {
  const snapshot = useHostBridge((s) => s.snapshot);
  const [filter, setFilter] = useState<"all" | "current">("all");
  const [retrying, setRetrying] = useState(false);
  const [preview, setPreview] = useState<{
    taskId: string;
    index: number;
  } | null>(null);

  if (!snapshot) {
    return <div className="ps-shell" />;
  }

  const previewTask = preview
    ? snapshot.tasks.find((item) => item.taskId === preview.taskId) ?? null
    : null;
  const previewImages = previewTask
    ? previewTask.resultUrls.filter(Boolean)
    : [];

  const visible =
    filter === "current"
      ? snapshot.tasks.filter((task) => task.documentId === snapshot.activeDocumentId)
      : snapshot.tasks;
  const groups = groupTasks(visible, snapshot.activeDocumentId);
  const issue = snapshot.historyHealth.issue;

  const retryHistory = async () => {
    setRetrying(true);
    try {
      await rpc("tasks.retryHistory");
    } catch {
      // Host reports updated issue state via snapshot.
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="ps-shell">
      <nav className="ps-tab-bar" role="tablist" aria-label={t("task_filter_label")}>
        <button
          type="button"
          role="tab"
          aria-selected={filter === "all"}
          className={`ps-tab${filter === "all" ? " active" : ""}`}
          onClick={() => setFilter("all")}
        >
          {t("task_filter_all")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filter === "current"}
          disabled={snapshot.activeDocumentId == null}
          className={`ps-tab${filter === "current" ? " active" : ""}`}
          onClick={() => setFilter("current")}
        >
          {t("task_filter_current")}
        </button>
      </nav>

      {issue && (
        <div className="ps-history-banner" role="status">
          <span className="ps-history-banner-text">
            {t(`history_issue_${issue}`)}
          </span>
          <PsButton
            variant="secondary"
            size="sm"
            disabled={retrying}
            onClick={() => void retryHistory()}
          >
            {t("history_retry")}
          </PsButton>
        </div>
      )}

      <div className="ps-scroll">
        {groups.length === 0 ? (
          <div className="ps-empty-state">
            <ListChecks size={24} color="var(--ps-text-subtle)" />
            <div className="ps-empty-title">{t("task_empty_title")}</div>
            <div className="ps-empty-desc">{t("task_empty_description")}</div>
          </div>
        ) : (
          groups.map((group) => (
            <section className="ps-doc-group" key={group[0].documentId}>
              <div
                className={`ps-doc-heading${group[0].documentId === snapshot.activeDocumentId ? " current" : ""}`}
              >
                <span className="ps-doc-name">{group[0].documentName}</span>
                {group[0].documentId !== snapshot.activeDocumentId && (
                  <span>
                    {group[0].isOpen
                      ? t("task_document_open")
                      : t("task_status_doc_closed")}
                  </span>
                )}
              </div>
              {group.map((task) => (
                <TaskRowView
                  key={task.taskId}
                  task={task}
                  activeDocumentId={snapshot.activeDocumentId}
                  onOpenPreview={(target, index) =>
                    setPreview({ taskId: target.taskId, index })
                  }
                />
              ))}
            </section>
          ))
        )}
      </div>

      {previewTask && preview && previewImages.length > 0 && (
        <PsLightbox
          images={previewTask.resultUrls}
          index={preview.index}
          onIndexChange={(nextIndex) =>
            setPreview({ taskId: previewTask.taskId, index: nextIndex })
          }
          onClose={() => setPreview(null)}
          renderActions={(idx) => (
            <>
              <PsButton
                variant="primary"
                size="sm"
                onClick={() => {
                  const method = previewTask.toolResultKind
                    ? "tasks.placeToolResult"
                    : "tasks.placeResult";
                  const args = previewTask.toolResultKind
                    ? { taskId: previewTask.taskId }
                    : { taskId: previewTask.taskId, urlIndex: idx };
                  void rpc(method, args).catch((error) =>
                    showToast(
                      `${t("error_place_failed")}: ${error instanceof Error ? error.message : String(error)}`,
                      "error",
                    ),
                  );
                }}
              >
                {t("btn_place_to_canvas")}
              </PsButton>
              <PsButton
                variant="secondary"
                size="sm"
                onClick={() =>
                  void rpc("tasks.saveResult", {
                    taskId: previewTask.taskId,
                    index: idx,
                  }).catch((error) =>
                    showToast(
                      error instanceof Error ? error.message : String(error),
                      "error",
                    ),
                  )
                }
              >
                <Download size={12} />
                {t("task_save_result")}
              </PsButton>
            </>
          )}
        />
      )}

      <PsToastHost />
    </div>
  );
}

export function TaskStatusBarView({ snapshot }: { snapshot: HostSnapshot }) {
  if (snapshot.tasks.length === 0) return null;
  const running = snapshot.tasks.filter(
    (item) => item.status === "running",
  ).length;
  const completed = snapshot.tasks.filter(
    (item) => item.status === "completed",
  ).length;
  const summary =
    running > 0
      ? t("task_summary_running", { count: running })
      : t("task_summary_completed", { count: completed });

  return (
    <button
      type="button"
      className="ps-status-bar"
      title={t("task_quick_view_hint")}
      onClick={() => void rpc("app.openTaskCenter")}
    >
      <ListChecks size={14} />
      <span className="ps-status-summary">{summary}</span>
      <span style={{ opacity: 0.5 }}>·</span>
      <span className="ps-status-action">{t("task_open_hint")}</span>
      <ChevronRight size={13} />
    </button>
  );
}
