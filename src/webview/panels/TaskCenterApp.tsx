import { NO_DOCUMENT_ID } from "../../core/types/artboard";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ArrowLeftRight,
  ArrowUpRight,
  ChevronRight,
  Copy,
  CornerUpLeft,
  Download,
  Eraser,
  Expand,
  FileImage,
  ImageOff,
  ImagePlus,
  Layers,
  LayoutGrid,
  Link2,
  ListChecks,
  Maximize2,
  RotateCw,
  SquarePlus,
  X,
} from "lucide-react";
import { t } from "../../i18n";
import { taskErrorHint } from "../../features/task-center/task-error";
import type { TabType, TaskStatus } from "../../store/task-store";
import type {
  HostSnapshot,
  SerializedTask,
} from "../../webview-bridge/protocol";
import { rpc, showToast } from "../../webview-bridge/client";
import { PsButton, PsLightbox, PsSpinner, PsTooltip } from "../components/ui";
import { ComfyTelemetryStrip } from "../components/ComfyTelemetryStrip";
import { isSvgUrlHint } from "../../core/media/svg-sanitize";
import {
  computeLiveTaskProgress,
  getTaskTypeBadge,
  isTaskQueuedOnly,
  type TaskBadgeSummary,
  type TaskTypeBadgeIcon,
} from "../utils/taskBadge";
import {
  canBindTaskToCurrentDocument,
  createPendingKeyTracker,
  formatTaskTimestamp,
  shouldAutoLoadTaskAssets,
  thumbPlacementKey,
  toolPlacementKey,
} from "../utils/taskTime";

const STATUS_KEY: Record<TaskStatus, string> = {
  running: "task_status_running",
  completed: "task_status_completed",
  failed: "task_status_failed",
  cancelled: "task_status_cancelled",
};

function renderTaskTypeIcon(icon: TaskTypeBadgeIcon) {
  switch (icon) {
    case "expand":
      return <Expand size={10} aria-hidden="true" />;
    case "eraser":
      return <Eraser size={10} aria-hidden="true" />;
    case "upscale":
      return <ArrowUpRight size={10} aria-hidden="true" />;
    case "layers":
      return <Layers size={10} aria-hidden="true" />;
  }
}

function TaskTypeBadge({ tabType }: { tabType: TabType }) {
  const badge = getTaskTypeBadge(tabType);
  if (!badge) return null;
  return (
    <span className={`ps-task-type-badge ${badge.tabType}`}>
      {renderTaskTypeIcon(badge.icon)}
      <span>{t(badge.labelKey)}</span>
    </span>
  );
}

/** Tracks background asset hydration state across tab switches & snapshot refreshes. */
const autoLoadStatus = new Map<string, "loading" | "error">();

/** Tracks in-flight canvas placements across tab switches, snapshot updates, and Lightbox. */
const placementTracker = createPendingKeyTracker();

function runTrackedPlacement(
  key: string,
  method: string,
  args: unknown,
  errorPrefix: string,
): void {
  placementTracker.run(
    key,
    () => rpc(method, args),
    (error) => {
      const msg = error instanceof Error ? error.message : String(error);
      showToast(`${errorPrefix}: ${msg}`, "error");
    },
  );
}

function formatTaskLiveStageLabel(task: SerializedTask): string | null {
  if (task.stage === "capture") {
    return t("task_stage_capture");
  }
  const live = task.liveState;
  const targetCount = Math.max(1, live?.targetCount ?? task.targetCount ?? 1);

  if (isTaskQueuedOnly(task)) {
    const pos = live?.queuePosition;
    const queuedBase =
      typeof pos === "number" && pos > 1
        ? t("status_queued_pos", { pos: String(pos) })
        : t("status_queued");
    if (targetCount > 1) {
      const completed =
        typeof live?.completedCount === "number"
          ? live.completedCount
          : Math.min(targetCount, task.resultUrls.length);
      if (completed > 0) {
        return `${queuedBase} · ${completed}/${targetCount}`;
      }
    }
    return queuedBase;
  }

  if (targetCount > 1) {
    const completed =
      typeof live?.completedCount === "number"
        ? live.completedCount
        : Math.min(targetCount, task.resultUrls.length);
    const activeSlots =
      typeof live?.activeSlots === "number" ? live.activeSlots : 0;
    const queuedSlots =
      typeof live?.queuedSlots === "number" ? live.queuedSlots : 0;
    if (activeSlots > 0 && queuedSlots > 0) {
      return t("status_concurrent_queued_progress", {
        active: activeSlots,
        queued: queuedSlots,
        done: completed,
        total: targetCount,
      });
    }
    if (activeSlots > 0) {
      return t("status_concurrent_progress", {
        active: activeSlots,
        done: completed,
        total: targetCount,
      });
    }
    return `${completed}/${targetCount}`;
  }

  if (!live) {
    return task.modelId.startsWith("comfyui:") ? t("comfy_stage_queued") : null;
  }

  if (live.stage) {
    if (live.stage === "queued") {
      return live.queuePosition && live.queuePosition > 1
        ? t("status_queued_pos", { pos: String(live.queuePosition) })
        : t("status_queued");
    }
    const baseLabel = t(`comfy_stage_${live.stage}`);
    if (
      typeof live.step === "number" &&
      typeof live.maxSteps === "number" &&
      live.maxSteps > 0
    ) {
      return `${baseLabel} ${live.step}/${live.maxSteps}`;
    }
    return baseLabel;
  }

  if (task.modelId.startsWith("comfyui:") && live.phase) {
    if (live.phase === "queued") {
      return live.queuePosition && live.queuePosition > 1
        ? t("status_queued_pos", { pos: String(live.queuePosition) })
        : t("status_queued");
    }
    return t(`comfy_stage_${live.phase}`);
  }

  return null;
}

function TaskProgressView({
  task,
  active,
}: {
  task: SerializedTask;
  active: boolean;
}) {
  const targetCount = Math.max(
    1,
    task.liveState?.targetCount ?? task.targetCount ?? 1,
  );
  const queuedOnly = isTaskQueuedOnly(task);
  const hasDiscreteProgress =
    task.stage === "capture" ||
    task.modelId.startsWith("comfyui:") ||
    typeof task.liveState?.progress === "number" ||
    targetCount > 1 ||
    queuedOnly;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || hasDiscreteProgress) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [active, hasDiscreteProgress]);

  const progress = computeLiveTaskProgress(task, now);
  const liveLabel = formatTaskLiveStageLabel(task);
  const metaText =
    liveLabel && (queuedOnly || targetCount > 1)
      ? liveLabel
      : liveLabel
        ? `${liveLabel} · ${progress}%`
        : `${progress}%`;

  return (
    <div className="ps-progress-row">
      <div className="ps-progress-track">
        <div className="ps-progress-fill" style={{ width: `${progress}%` }} />
      </div>
      <span className="ps-progress-meta">{metaText}</span>
    </div>
  );
}

function sameArray<T>(a: readonly T[] | undefined, b: readonly T[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isSameSerializedTask(a: SerializedTask, b: SerializedTask): boolean {
  if (a === b) return true;
  if (
    a.taskId !== b.taskId ||
    a.documentId !== b.documentId ||
    a.documentName !== b.documentName ||
    a.tabType !== b.tabType ||
    a.attachCanvas !== b.attachCanvas ||
    a.modelId !== b.modelId ||
    a.prompt !== b.prompt ||
    a.status !== b.status ||
    a.stage !== b.stage ||
    a.progress !== b.progress ||
    a.estimatedSeconds !== b.estimatedSeconds ||
    a.createdAt !== b.createdAt ||
    a.completedAt !== b.completedAt ||
    a.errorMessage !== b.errorMessage ||
    a.thumbnailsReady !== b.thumbnailsReady ||
    a.currentSelectedIndex !== b.currentSelectedIndex ||
    a.hasPlacedLayer !== b.hasPlacedLayer ||
    a.hasPendingPlacement !== b.hasPendingPlacement ||
    a.isOpen !== b.isOpen ||
    a.canPlace !== b.canPlace ||
    a.deferredHistory !== b.deferredHistory ||
    a.interrupted !== b.interrupted ||
    a.hasCheckpoint !== b.hasCheckpoint ||
    a.toolResultKind !== b.toolResultKind ||
    a.canPlaceToArtboard !== b.canPlaceToArtboard ||
    a.targetCount !== b.targetCount ||
    a.failedSubtasks !== b.failedSubtasks
  ) {
    return false;
  }
  if (
    !sameArray(a.resultUrls, b.resultUrls) ||
    !sameArray(a.fullResultUrls, b.fullResultUrls) ||
    !sameArray(a.resultIsSvg, b.resultIsSvg)
  ) {
    return false;
  }
  const la = a.liveState;
  const lb = b.liveState;
  if (la === lb) return true;
  if (!la || !lb) return false;
  return (
    la.phase === lb.phase &&
    la.stage === lb.stage &&
    la.progress === lb.progress &&
    la.queuePosition === lb.queuePosition &&
    la.currentNodeTitle === lb.currentNodeTitle &&
    la.step === lb.step &&
    la.maxSteps === lb.maxSteps &&
    la.providerId === lb.providerId &&
    la.activeSlots === lb.activeSlots &&
    la.queuedSlots === lb.queuedSlots &&
    la.completedCount === lb.completedCount &&
    la.failedCount === lb.failedCount &&
    la.targetCount === lb.targetCount
  );
}

interface TaskRowViewProps {
  task: SerializedTask;
  active: boolean;
  language: string;
  activeDocumentId: number | null;
  onOpenPreview: (task: SerializedTask, index: number) => void;
  onUseAsReference: (url: string, name?: string) => void;
}

const TaskRowView = memo(function TaskRowView({
  task,
  active,
  activeDocumentId,
  onOpenPreview,
  onUseAsReference,
}: TaskRowViewProps) {
  const rowRef = useRef<HTMLElement>(null);
  const needsAutoLoad = shouldAutoLoadTaskAssets(task);
  const [assetLoadState, setAssetLoadState] = useState<
    "idle" | "loading" | "error"
  >(() =>
    needsAutoLoad ? (autoLoadStatus.get(task.taskId) ?? "idle") : "idle",
  );
  const [brokenIndices, setBrokenIndices] = useState<Record<number, boolean>>(
    {},
  );
  const resultUrlsKey = task.resultUrls.join("|");
  useEffect(() => {
    setBrokenIndices({});
  }, [resultUrlsKey]);
  const activePlacements = useSyncExternalStore(
    placementTracker.subscribe,
    placementTracker.getSnapshot,
    placementTracker.getSnapshot,
  );
  const spreadKey = toolPlacementKey(task.taskId, "spread-artboards");
  const isSpreadingArtboards = activePlacements.has(spreadKey);
  const primaryToolAction =
    task.toolResultKind === "upscale" ? "new-document" : "default";
  const primaryToolKey = toolPlacementKey(task.taskId, primaryToolAction);
  const fitOriginalKey = toolPlacementKey(task.taskId, "fit-original");
  const newArtboardKey = toolPlacementKey(task.taskId, "new-artboard");
  const isPlacingPrimaryTool = activePlacements.has(primaryToolKey);
  const isPlacingFitOriginal = activePlacements.has(fitOriginalKey);
  const isPlacingNewArtboard = activePlacements.has(newArtboardKey);

  // Automatically hydrate deferred local history thumbnails when scrolled near viewport.
  useEffect(() => {
    if (!needsAutoLoad) {
      autoLoadStatus.delete(task.taskId);
      setAssetLoadState("idle");
      return;
    }
    const existing = autoLoadStatus.get(task.taskId);
    if (existing) {
      setAssetLoadState(existing);
      return;
    }

    let cancelled = false;
    const startLoad = () => {
      if (cancelled || autoLoadStatus.has(task.taskId)) return;
      autoLoadStatus.set(task.taskId, "loading");
      setAssetLoadState("loading");
      void rpc("tasks.loadAssets", { taskId: task.taskId })
        .then(() => {
          autoLoadStatus.delete(task.taskId);
        })
        .catch(() => {
          autoLoadStatus.set(task.taskId, "error");
          if (!cancelled) setAssetLoadState("error");
        });
    };

    const node = rowRef.current;
    if (typeof IntersectionObserver !== "function" || !node) {
      startLoad();
      return () => {
        cancelled = true;
      };
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          startLoad();
        }
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(node);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [needsAutoLoad, task.taskId]);

  const safeCall = (method: string, args?: unknown, errorPrefix?: string) => {
    void rpc(method, args).catch((error) => {
      const msg = error instanceof Error ? error.message : String(error);
      showToast(errorPrefix ? `${errorPrefix}: ${msg}` : msg, "error");
    });
  };

  const retryAssetLoad = () => {
    autoLoadStatus.set(task.taskId, "loading");
    setAssetLoadState("loading");
    void rpc("tasks.loadAssets", { taskId: task.taskId })
      .then(() => {
        autoLoadStatus.delete(task.taskId);
      })
      .catch((error) => {
        autoLoadStatus.set(task.taskId, "error");
        setAssetLoadState("error");
        showToast(
          error instanceof Error ? error.message : String(error),
          "error",
        );
      });
  };

  const canResume = task.hasCheckpoint && task.status !== "running";
  const canBindCurrent = canBindTaskToCurrentDocument(task);
  const errorHintKey =
    task.status === "failed" && task.errorMessage
      ? taskErrorHint(task.errorMessage)
      : null;
  const timeLabel = formatTaskTimestamp(task.createdAt);
  const useContainFit = task.toolResultKind === "layer-decomposition";
  const targetCount = Math.max(1, task.targetCount ?? 1);
  const remainingSkeletonCount =
    task.status === "running"
      ? Math.max(0, targetCount - task.resultUrls.length)
      : 0;
  const showResultsSection =
    (!task.deferredHistory || Boolean(task.thumbnailsReady)) &&
    (task.resultUrls.length > 0 ||
      (task.status === "running" && targetCount > 1));
  const showPartialFailedBadge =
    (task.status === "completed" || task.status === "cancelled") &&
    (task.failedSubtasks ?? 0) > 0;

  return (
    <article ref={rowRef} className="ps-task-item">
      <div className="ps-task-header">
        <div className="ps-task-title">
          <span
            className={`ps-task-dot ${task.status}`}
            aria-hidden="true"
          />
          <TaskTypeBadge tabType={task.tabType} />
          <span className={`ps-task-status-${task.status}`}>
            {t(STATUS_KEY[task.status])}
          </span>
          {showPartialFailedBadge && (
            <span className="ps-task-partial-failed">
              {t("status_partial_failed", { count: task.failedSubtasks ?? 0 })}
            </span>
          )}
          {task.prompt && (
            <span className="ps-task-prompt"> · {task.prompt}</span>
          )}
        </div>
        {timeLabel && <span className="ps-task-time">{timeLabel}</span>}
        <div className="ps-task-actions">
          {task.tabType === "create" && (
            <PsButton
              variant="quiet"
              className="ps-task-icon-btn"
              tooltip={t("task_apply_parameters")}
              onClick={() =>
                safeCall("tasks.applyParameters", { taskId: task.taskId })
              }
            >
              <CornerUpLeft size={12} />
            </PsButton>
          )}
          <PsButton
            variant="quiet"
            className="ps-task-icon-btn"
            tooltip={t("task_copy_parameters")}
            onClick={() =>
              safeCall("tasks.copyParameters", { taskId: task.taskId })
            }
          >
            <Copy size={12} />
          </PsButton>
          {task.isOpen && task.documentId !== activeDocumentId && (
            <PsButton
              variant="quiet"
              className="ps-task-icon-btn"
              tooltip={t("btn_switch_document")}
              onClick={() =>
                safeCall(
                  "tasks.switchDocument",
                  { documentId: task.documentId },
                  t("error_switch_document_failed"),
                )
              }
            >
              <ArrowLeftRight size={12} />
            </PsButton>
          )}
          <PsButton
            variant="quiet"
            className={`ps-task-icon-btn${
              task.status === "running" ? " ps-btn-danger-icon" : ""
            }`}
            tooltip={
              task.status === "running"
                ? t("btn_cancel_generate")
                : t("btn_clear_task")
            }
            onClick={() => safeCall("tasks.dismiss", { taskId: task.taskId })}
          >
            <X size={12} />
          </PsButton>
        </div>
      </div>

      {task.status === "running" && <TaskProgressView task={task} active={active} />}

      {task.status === "failed" && task.errorMessage && (
        <div className="ps-task-error">
          <div>{task.errorMessage}</div>
          {errorHintKey && (
            <div className="ps-task-error-hint">{t(errorHintKey)}</div>
          )}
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

      {needsAutoLoad && assetLoadState !== "error" && (
        <div
          className="ps-task-results"
          aria-busy="true"
          aria-label={t("task_load_results")}
        >
          {task.resultUrls.map((_, index) => (
            <div
              className="ps-task-thumb-skeleton"
              key={`${task.taskId}_skel_${index}`}
            />
          ))}
        </div>
      )}

      {needsAutoLoad && assetLoadState === "error" && (
        <div className="ps-task-action-row">
          <PsButton variant="secondary" size="sm" onClick={retryAssetLoad}>
            <RotateCw size={11} />
            {t("task_load_results")}
          </PsButton>
        </div>
      )}

      {showResultsSection && (
          <>
            {task.toolResultKind && task.resultUrls.length > 0 && (
              <div className="ps-task-action-row">
                <PsButton
                  variant="secondary"
                  size="sm"
                  disabled={
                    isPlacingPrimaryTool ||
                    (task.toolResultKind !== "upscale" && !task.canPlace)
                  }
                  onClick={() =>
                    runTrackedPlacement(
                      primaryToolKey,
                      "tasks.placeToolResult",
                      {
                        taskId: task.taskId,
                        destination:
                          task.toolResultKind === "upscale"
                            ? "new-document"
                            : undefined,
                      },
                      t("error_place_failed"),
                    )
                  }
                >
                  {isPlacingPrimaryTool && <PsSpinner size={11} />}
                  {t(
                    task.toolResultKind === "upscale"
                      ? "upscale_new_document"
                      : task.toolResultKind === "comfyui-outputs"
                        ? "comfy_place_outputs"
                        : "task_import_layers",
                  )}
                </PsButton>
                {task.toolResultKind === "upscale" && (
                  <>
                    <PsButton
                      variant="secondary"
                      size="sm"
                      disabled={!task.isOpen || isPlacingFitOriginal}
                      onClick={() =>
                        runTrackedPlacement(
                          fitOriginalKey,
                          "tasks.placeToolResult",
                          {
                            taskId: task.taskId,
                            destination: "fit-original",
                          },
                          t("error_place_failed"),
                        )
                      }
                    >
                      {isPlacingFitOriginal && <PsSpinner size={11} />}
                      {t("upscale_fit_original")}
                    </PsButton>
                    <PsButton
                      variant="secondary"
                      size="sm"
                      disabled={!task.isOpen || isPlacingNewArtboard}
                      onClick={() =>
                        runTrackedPlacement(
                          newArtboardKey,
                          "tasks.placeToolResult",
                          {
                            taskId: task.taskId,
                            destination: "new-artboard",
                          },
                          t("error_place_failed"),
                        )
                      }
                    >
                      {isPlacingNewArtboard && <PsSpinner size={11} />}
                      {t("dest_new_artboard")}
                    </PsButton>
                  </>
                )}
              </div>
            )}

            {task.canPlaceToArtboard &&
              task.isOpen &&
              task.resultUrls.length >= 2 && (
                <div className="ps-task-action-row">
                  <PsButton
                    variant="secondary"
                    size="sm"
                    disabled={isSpreadingArtboards}
                    onClick={() =>
                      runTrackedPlacement(
                        spreadKey,
                        "tasks.spreadToArtboards",
                        { taskId: task.taskId },
                        t("error_place_failed"),
                      )
                    }
                  >
                    {isSpreadingArtboards ? (
                      <PsSpinner size={11} />
                    ) : (
                      <LayoutGrid size={11} />
                    )}
                    {t("task_spread_artboards")}
                  </PsButton>
                </div>
              )}

            <div className="ps-task-results">
              {task.resultUrls.map((url, index) => {
                const isBroken = !url || Boolean(brokenIndices[index]);
                const isSelected =
                  task.canPlace && index === task.currentSelectedIndex;
                const isSvg = Boolean(
                  task.resultIsSvg?.[index] || (url && isSvgUrlHint(url)),
                );
                const thumbContain = useContainFit || isSvg;
                const thumbKey = thumbPlacementKey(task.taskId, index);
                const isPlacingThumb = activePlacements.has(thumbKey);
                return (
                  <div
                    className={`ps-task-thumb-card${isPlacingThumb ? " placing" : ""}`}
                    key={`${task.taskId}_${index}`}
                  >
                    <div
                      className="ps-task-thumb-wrap"
                      aria-busy={isPlacingThumb || undefined}
                    >
                      {isBroken ? (
                        <div className="ps-task-thumb-broken">
                          <ImageOff size={16} />
                        </div>
                      ) : (
                        <img
                          src={url}
                          alt={t("task_result_alt", { index: index + 1 })}
                          loading="lazy"
                          decoding="async"
                          className={`ps-task-thumb${thumbContain ? " contain" : ""}${isSelected ? " selected" : ""}`}
                          onError={() => {
                            setBrokenIndices((prev) => ({
                              ...prev,
                              [index]: true,
                            }));
                            // Self-heal mismatched/corrupted local cache (e.g. HTTP 409 from /local-asset)
                            // by triggering deferred history hydration once.
                            if (
                              task.deferredHistory &&
                              task.thumbnailsReady &&
                              !autoLoadStatus.has(task.taskId)
                            ) {
                              autoLoadStatus.set(task.taskId, "loading");
                              void rpc("tasks.loadAssets", {
                                taskId: task.taskId,
                              })
                                .then(() => {
                                  autoLoadStatus.delete(task.taskId);
                                })
                                .catch(() => {
                                  autoLoadStatus.set(task.taskId, "error");
                                });
                            }
                          }}
                          onClick={() => {
                            if (isPlacingThumb) return;
                            if (!task.canPlace) {
                              onOpenPreview(task, index);
                              return;
                            }
                            if (task.toolResultKind === "comfyui-outputs") {
                              runTrackedPlacement(
                                thumbKey,
                                "tasks.placeToolResult",
                                { taskId: task.taskId, urlIndex: index },
                                t("error_place_failed"),
                              );
                            } else if (task.toolResultKind) {
                              runTrackedPlacement(
                                thumbKey,
                                "tasks.placeToolResult",
                                { taskId: task.taskId },
                                t("error_place_failed"),
                              );
                            } else {
                              runTrackedPlacement(
                                thumbKey,
                                "tasks.placeResult",
                                { taskId: task.taskId, urlIndex: index },
                                t("error_place_failed"),
                              );
                            }
                          }}
                          onDoubleClick={() => {
                            if (!isPlacingThumb && url) {
                              onOpenPreview(task, index);
                            }
                          }}
                        />
                      )}
                      {isPlacingThumb && (
                        <div
                          className="ps-task-thumb-placing"
                          role="status"
                          aria-live="polite"
                          aria-label={t("progress_placing_generated_image")}
                        >
                          <PsSpinner size={20} strokeWidth={2} />
                        </div>
                      )}
                      {!isBroken && (
                        <PsTooltip
                          content={t("task_preview_result")}
                          style={{
                            position: "absolute",
                            right: 3,
                            bottom: 3,
                            width: 18,
                            height: 18,
                          }}
                        >
                          <button
                            type="button"
                            className="ps-task-thumb-zoom"
                            style={{ right: 0, bottom: 0 }}
                            aria-label={t("task_preview_result")}
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenPreview(task, index);
                            }}
                          >
                            <Maximize2 size={10} />
                          </button>
                        </PsTooltip>
                      )}
                    </div>
                    {!isBroken && (
                      <div className="ps-task-thumb-actions">
                        {task.isOpen && task.canPlaceToArtboard && (
                          <PsButton
                            variant="quiet"
                            className="ps-task-thumb-btn"
                            disabled={isPlacingThumb || isSpreadingArtboards}
                            tooltip={t("task_place_new_artboard")}
                            onClick={() =>
                              runTrackedPlacement(
                                thumbKey,
                                "tasks.placeToNewArtboard",
                                {
                                  taskId: task.taskId,
                                  urlIndex: index,
                                },
                                t("error_place_failed"),
                              )
                            }
                          >
                            <SquarePlus size={12} />
                          </PsButton>
                        )}
                        {!isSvg && (
                          <PsButton
                            variant="quiet"
                            className="ps-task-thumb-btn"
                            tooltip={t("task_use_as_ref")}
                            onClick={() =>
                              onUseAsReference(
                                task.fullResultUrls?.[index] ?? url,
                                t("task_result_alt", { index: index + 1 }),
                              )
                            }
                          >
                            <ImagePlus size={12} />
                          </PsButton>
                        )}
                        <PsButton
                          variant="quiet"
                          className="ps-task-thumb-btn"
                          tooltip={t("task_save_result")}
                          onClick={() =>
                            safeCall("tasks.saveResult", {
                              taskId: task.taskId,
                              index,
                            })
                          }
                        >
                          <Download size={12} />
                        </PsButton>
                      </div>
                    )}
                  </div>
                );
              })}
              {remainingSkeletonCount > 0 &&
                Array.from({ length: remainingSkeletonCount }, (_, i) => (
                  <div
                    className="ps-task-thumb-card"
                    key={`${task.taskId}_pending_${i}`}
                  >
                    <div
                      className="ps-task-thumb-skeleton"
                      aria-hidden="true"
                    />
                  </div>
                ))}
            </div>
          </>
        )}

      {(canResume || canBindCurrent) && (
        <div className="ps-task-action-row">
          {canResume && (
            <PsButton
              variant="secondary"
              size="sm"
              onClick={() => safeCall("tasks.resume", { taskId: task.taskId })}
            >
              {t("task_resume_query")}
            </PsButton>
          )}
          {canBindCurrent && (
            <PsButton
              variant="secondary"
              size="sm"
              disabled={activeDocumentId == null}
              onClick={() =>
                safeCall("tasks.bindToCurrent", { taskId: task.taskId })
              }
            >
              <Link2 size={11} />
              {t("task_bind_current")}
            </PsButton>
          )}
        </div>
      )}
    </article>
  );
}, (prev, next) =>
  prev.active === next.active &&
  prev.language === next.language &&
  prev.activeDocumentId === next.activeDocumentId &&
  prev.onOpenPreview === next.onOpenPreview &&
  prev.onUseAsReference === next.onUseAsReference &&
  isSameSerializedTask(prev.task, next.task),
);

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

export function TasksTabView({
  snapshot,
  active = true,
  onUseAsReference,
}: {
  snapshot: HostSnapshot;
  active?: boolean;
  onUseAsReference: (url: string, name?: string) => void;
}) {
  const [filter, setFilter] = useState<"all" | "current">("all");
  const [retrying, setRetrying] = useState(false);
  const [preview, setPreview] = useState<{
    taskId: string;
    index: number;
  } | null>(null);
  const activePlacements = useSyncExternalStore(
    placementTracker.subscribe,
    placementTracker.getSnapshot,
    placementTracker.getSnapshot,
  );
  const handleOpenPreview = useCallback(
    (target: SerializedTask, index: number) => {
      setPreview({ taskId: target.taskId, index });
    },
    [],
  );

  const previewTask = preview
    ? snapshot.tasks.find((item) => item.taskId === preview.taskId) ?? null
    : null;
  const previewImages = previewTask
    ? previewTask.resultUrls.filter(Boolean)
    : [];

  const effectiveFilter =
    snapshot.activeDocumentId == null ? "all" : filter;
  const groups = useMemo(() => {
    const visible =
      effectiveFilter === "current" && snapshot.activeDocumentId != null
        ? snapshot.tasks.filter(
            (task) => task.documentId === snapshot.activeDocumentId,
          )
        : snapshot.tasks;
    return groupTasks(visible, snapshot.activeDocumentId);
  }, [effectiveFilter, snapshot.activeDocumentId, snapshot.tasks]);
  const hasFinished = snapshot.tasks.some((task) => task.status !== "running");
  const hasRunningComfyTask = snapshot.tasks.some(
    (task) => task.status === "running" && task.modelId.startsWith("comfyui:"),
  );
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
      <div className="ps-subtab-strip">
        <div
          className="ps-subtab-group"
          role="tablist"
          aria-label={t("task_filter_label")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={effectiveFilter === "all"}
            className={`ps-subtab${effectiveFilter === "all" ? " active" : ""}`}
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              setFilter("all");
            }}
          >
            <span>{t("task_filter_all")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveFilter === "current"}
            disabled={snapshot.activeDocumentId == null}
            className={`ps-subtab${effectiveFilter === "current" ? " active" : ""}`}
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              setFilter("current");
            }}
          >
            <span>{t("task_filter_current")}</span>
          </button>
        </div>

        {hasFinished && (
          <button
            type="button"
            className="ps-task-clear-link"
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              void rpc("tasks.clearFinished").catch(() => {});
            }}
          >
            {t("task_clear_finished")}
          </button>
        )}
      </div>

      {hasRunningComfyTask &&
        snapshot.settings.showComfyTelemetry &&
        snapshot.settings.comfyConfig.enabled && (
          <ComfyTelemetryStrip active={active} fastPoll />
        )}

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
          groups.map((group) => {
            const isCurrent =
              group[0].documentId === snapshot.activeDocumentId;
            return (
              <section className="ps-doc-group" key={group[0].documentId}>
                <div
                  className={`ps-doc-heading${isCurrent ? " current" : ""}`}
                >
                  <span className="ps-doc-title-wrap">
                    <FileImage size={11} className="ps-doc-icon" />
                    <span className="ps-doc-name">{group[0].documentName}</span>
                  </span>
                  <span className="ps-doc-state">
                    {isCurrent
                      ? t("task_document_current")
                      : group[0].isOpen
                        ? t("task_document_open")
                        : group[0].documentId === NO_DOCUMENT_ID
                          ? null
                          : t("task_status_doc_closed")}
                  </span>
                </div>
                {group.map((task) => (
                  <TaskRowView
                    key={task.taskId}
                    task={task}
                    active={active}
                    language={snapshot.settings.language}
                    activeDocumentId={snapshot.activeDocumentId}
                    onOpenPreview={handleOpenPreview}
                    onUseAsReference={onUseAsReference}
                  />
                ))}
              </section>
            );
          })
        )}
      </div>

      {previewTask && preview && previewImages.length > 0 && (
        <PsLightbox
          images={
            previewTask.fullResultUrls?.length
              ? previewTask.fullResultUrls
              : previewTask.resultUrls
          }
          index={preview.index}
          onIndexChange={(nextIndex) =>
            setPreview({ taskId: previewTask.taskId, index: nextIndex })
          }
          onClose={() => setPreview(null)}
          renderActions={(idx) => {
            const isUpscaleTool = previewTask.toolResultKind === "upscale";
            const isNonComfyTool =
              Boolean(previewTask.toolResultKind) &&
              previewTask.toolResultKind !== "comfyui-outputs";
            const lightboxPlaceKey = isNonComfyTool
              ? toolPlacementKey(
                  previewTask.taskId,
                  isUpscaleTool ? "new-document" : "default",
                )
              : thumbPlacementKey(previewTask.taskId, idx);
            const isLightboxPlacing = activePlacements.has(lightboxPlaceKey);
            const canPlaceInLightbox = isUpscaleTool
              ? true
              : previewTask.canPlace;
            return (
              <>
                {canPlaceInLightbox ? (
                  <PsButton
                    variant="primary"
                    size="sm"
                    disabled={isLightboxPlacing}
                    onClick={() => {
                      const method = previewTask.toolResultKind
                        ? "tasks.placeToolResult"
                        : "tasks.placeResult";
                      const args = isNonComfyTool
                        ? {
                            taskId: previewTask.taskId,
                            destination: isUpscaleTool
                              ? "new-document"
                              : undefined,
                          }
                        : { taskId: previewTask.taskId, urlIndex: idx };
                      runTrackedPlacement(
                        lightboxPlaceKey,
                        method,
                        args,
                        t("error_place_failed"),
                      );
                    }}
                  >
                    {isLightboxPlacing && <PsSpinner size={12} />}
                    {t(isLightboxPlacing ? "btn_placing" : "btn_place_to_canvas")}
                  </PsButton>
                ) : (
                canBindTaskToCurrentDocument(previewTask) &&
                  snapshot.activeDocumentId != null && (
                  <PsButton
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      void rpc("tasks.bindToCurrent", {
                        taskId: previewTask.taskId,
                      }).catch((error) =>
                        showToast(
                          error instanceof Error
                            ? error.message
                            : String(error),
                          "error",
                        ),
                      )
                    }
                  >
                    <Link2 size={12} />
                    {t("task_bind_current")}
                  </PsButton>
                )
              )}
              {previewTask.resultUrls[idx] &&
                !previewTask.resultIsSvg?.[idx] &&
                !isSvgUrlHint(previewTask.resultUrls[idx]) && (
                <PsButton
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const url =
                      previewTask.fullResultUrls?.[idx] ??
                      previewTask.resultUrls[idx];
                    if (!url) return;
                    setPreview(null);
                    onUseAsReference(
                      url,
                      t("task_result_alt", { index: idx + 1 }),
                    );
                  }}
                >
                  <ImagePlus size={12} />
                  {t("task_use_as_ref")}
                </PsButton>
              )}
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
            );
          }}
        />
      )}
    </div>
  );
}

/**
 * Slim on-demand live task bar docked at the bottom of non-Tasks tabs.
 * Hidden completely when idle (0 running, 0 unread completed/failed).
 */
export function TaskMiniDockView({
  summary,
  onOpenTasks,
  onDismiss,
}: {
  summary: TaskBadgeSummary;
  onOpenTasks: () => void;
  onDismiss: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const isRunning = summary.badgeKind === "running";

  useEffect(() => {
    if (!isRunning) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [isRunning]);

  if (summary.badgeKind === "none") return null;

  if (summary.badgeKind === "running" && summary.primaryRunningTask) {
    const primaryTask = summary.primaryRunningTask;
    const runningTaskId = primaryTask.taskId;
    const progress = computeLiveTaskProgress(primaryTask, now);
    const liveLabel = formatTaskLiveStageLabel(primaryTask);
    const primaryTargetCount = Math.max(
      1,
      primaryTask.liveState?.targetCount ?? primaryTask.targetCount ?? 1,
    );
    const primaryQueuedOnly = isTaskQueuedOnly(primaryTask);
    const stageText =
      summary.runningCount === 1
        ? liveLabel && (primaryQueuedOnly || primaryTargetCount > 1)
          ? liveLabel
          : `${
              liveLabel ??
              t(
                primaryTask.stage === "capture"
                  ? "task_stage_capture"
                  : primaryTask.tabType === "outpaint"
                    ? "outpaint_btn_running"
                    : "task_stage_generate",
              )
            } ${progress}%`
        : summary.queuedTaskCount > 0 && summary.activeTaskCount > 0
          ? t("task_mini_running_queued", {
              running: summary.activeTaskCount,
              queued: summary.queuedTaskCount,
            })
          : summary.queuedTaskCount > 0 && summary.activeTaskCount === 0
            ? t("task_mini_queued_only", { count: summary.queuedTaskCount })
            : `${t("task_summary_running", { count: summary.runningCount })} ${progress}%`;

    return (
      <div className="ps-mini-dock" role="status">
        <div
          className="ps-mini-dock-progress"
          style={{ width: `${progress}%` }}
        />
        <button
          type="button"
          className="ps-mini-dock-main"
          onClick={onOpenTasks}
        >
          <PsSpinner
            size={12}
            strokeWidth={1.5}
            className="ps-mini-dock-spinner"
          />
          <span className="ps-mini-dock-text">{stageText}</span>
          <ChevronRight size={13} className="ps-mini-dock-link" />
        </button>
        {summary.runningCount === 1 && (
          <PsTooltip
            content={t("btn_cancel_generate")}
            style={{ flexShrink: 0 }}
          >
            <button
              type="button"
              className="ps-mini-dock-close ps-btn-danger-icon"
              aria-label={t("btn_cancel_generate")}
              onClick={(e) => {
                e.stopPropagation();
                if (e.detail > 0) e.currentTarget.blur();
                void rpc("tasks.dismiss", { taskId: runningTaskId }).catch(
                  (error) =>
                    showToast(
                      error instanceof Error ? error.message : String(error),
                      "error",
                    ),
                );
              }}
            >
              <X size={12} />
            </button>
          </PsTooltip>
        )}
      </div>
    );
  }

  if (summary.badgeKind === "failed") {
    return (
      <div className="ps-mini-dock failed" role="status">
        <button
          type="button"
          className="ps-mini-dock-main"
          onClick={onOpenTasks}
        >
          <span className="ps-mini-dock-dot failed" />
          <span className="ps-mini-dock-text">
            {t("task_mini_failed", { count: summary.unreadFailedCount })}
          </span>
          <ChevronRight size={13} className="ps-mini-dock-link" />
        </button>
        <button
          type="button"
          className="ps-mini-dock-close"
          aria-label={t("btn_close")}
          onClick={onDismiss}
        >
          <X size={12} />
        </button>
      </div>
    );
  }

  const thumbUrl = summary.highlightTask?.resultUrls[0];
  const doneLabel =
    summary.unreadCompletedCount === 1
      ? t("task_mini_completed_one")
      : t("task_summary_completed", { count: summary.unreadCompletedCount });

  return (
    <div className="ps-mini-dock completed" role="status">
      <button
        type="button"
        className="ps-mini-dock-main"
        onClick={onOpenTasks}
      >
        {thumbUrl ? (
          <img src={thumbUrl} alt="" className="ps-mini-dock-thumb" />
        ) : (
          <span className="ps-mini-dock-dot completed" />
        )}
        <span className="ps-mini-dock-text">{doneLabel}</span>
        <ChevronRight size={13} className="ps-mini-dock-link" />
      </button>
      <button
        type="button"
        className="ps-mini-dock-close"
        aria-label={t("btn_close")}
        onClick={onDismiss}
      >
        <X size={12} />
      </button>
    </div>
  );
}
