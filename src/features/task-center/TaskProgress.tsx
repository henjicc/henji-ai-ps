import { useEffect, useState } from "react";
import type { ComfyLiveTaskState } from "../../core/types/comfyui";
import type { Task } from "../../store/task-store";
import { useTaskLiveStore } from "../../store/task-live-store";
import { t } from "../../i18n";

function formatLiveStageLabel(
  task: Task,
  live: ComfyLiveTaskState | undefined,
): string {
  if (!live) {
    return t(
      task.checkpoint
        ? "task_stage_poll"
        : task.stage === "generate"
          ? "task_stage_generate"
          : "task_stage_capture",
    );
  }

  if (live.phase === "uploading") {
    return t("comfy_stage_uploading");
  }
  if (live.phase === "downloading") {
    return t("comfy_stage_downloading");
  }
  if (live.phase === "queued") {
    if (live.queuePosition != null && live.queuePosition > 0) {
      return t("comfy_stage_queued_pos", { pos: live.queuePosition });
    }
    return t("comfy_stage_queued");
  }

  const baseLabel = live.currentNodeTitle || t("comfy_stage_executing");
  if (
    live.step != null &&
    live.maxSteps != null &&
    live.maxSteps > 0
  ) {
    return `${baseLabel} (${live.step}/${live.maxSteps})`;
  }
  return baseLabel;
}

/** Providers do not expose a consistent percentage; show actual stage, live steps/preview when available, and elapsed time. */
export function TaskProgress({ task }: { task: Task }) {
  const [now, setNow] = useState(Date.now);
  const live = useTaskLiveStore((s) => s.byTaskId[task.taskId]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const hasStepProgress =
    live?.step != null && live?.maxSteps != null && live.maxSteps > 0;
  const percent = hasStepProgress
    ? Math.min(100, Math.max(0, Math.round((live!.step! / live!.maxSteps!) * 100)))
    : null;

  return (
    <div role="status">
      <div className="task-progress-row">
        <span>{formatLiveStageLabel(task, live)}</span>
        <span>
          {t("task_elapsed", {
            seconds: Math.max(0, Math.floor((now - task.createdAt) / 1000)),
          })}
        </span>
      </div>
      {percent !== null && (
        <div className="task-progress-row">
          <div className="task-progress-track">
            <div
              className="task-progress-value"
              style={{ width: `${percent}%` }}
            />
          </div>
          <span>
            {live!.step}/{live!.maxSteps}
          </span>
        </div>
      )}
      {live?.previewUrl && (
        <div style={{ marginTop: "6px" }}>
          <img
            src={live.previewUrl}
            alt={t("comfy_live_preview_alt")}
            style={{
              maxWidth: "96px",
              maxHeight: "96px",
              objectFit: "contain",
              borderRadius: "3px",
              display: "block",
            }}
          />
        </div>
      )}
    </div>
  );
}
